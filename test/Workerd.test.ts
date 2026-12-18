/**
 * Failure modes this covers, on workerd (Cloudflare Workers), where a fetch only resolves for the request that made it
 * and Node's APIs are missing:
 * - the x402 rail, or Effect's fetch `HttpClient` under it, doesn't load or run there;
 * - an unpaid request waits on the facilitator, or on anything the request that built the layer began, instead of
 *   being answered with x402's 402 at once;
 * - a paying request's `/verify` and `/settle` hang or fail when the layer was built in an earlier request;
 * - requests paying at the same time share a facilitator call, so one of them waits forever;
 * - a paid response carries no `PAYMENT-RESPONSE` receipt, or one x402's clients can't read as base64 JSON.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Match, Order, Schema } from "effect"
import { Miniflare, type Request, Response } from "miniflare"
import { build } from "rolldown"

const TRANSACTION = "0x8e61f19d451b99adbb05deaf8536c674e3a01da170b76fceadf10101c6a3ee75"

const PAYER = "0xA91Cb5367DD45d8DE8957a3564E94f00C6C9c32B"

/** How x402's HTTP headers carry a value: its JSON, base64-encoded. */
const Header = Schema.StringFromBase64.pipe(Schema.decodeTo(Schema.fromJsonString(Schema.Unknown)))

const Challenge = Schema.Struct({ accepts: Schema.NonEmptyArray(Schema.Json) })

const Receipt = Schema.Struct({ success: Schema.Boolean, transaction: Schema.String, payer: Schema.String })

/** The worker's outbound fetches: a facilitator that takes any payment, slowly, as a real one's round-trip is. */
const makeFacilitator = () => {
  const facilitator = {
    calls: Arr.empty<string>(),
    fetch: (request: Request) => {
      const { pathname } = new URL(request.url)

      facilitator.calls.push(`${request.method} ${pathname}`)

      const answer = Match.value(pathname).pipe(
        Match.when("/verify", () => Response.json({ isValid: true, payer: PAYER })),
        Match.when("/settle", () =>
          Response.json({ success: true, transaction: TRANSACTION, network: "eip155:84532", payer: PAYER })
        ),
        Match.orElse(() => new Response(null, { status: 404 }))
      )

      return Effect.runPromise(Effect.sleep("200 millis").pipe(Effect.as(answer)))
    }
  }

  return facilitator
}

const worker = (facilitator: ReturnType<typeof makeFacilitator>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const bundle = await build({
        input: new URL("./workerd/worker.ts", import.meta.url).pathname,
        platform: "browser",
        write: false,
        output: { format: "esm" }
      })

      return new Miniflare({
        workers: [
          {
            config: {
              name: "worker",
              compatibilityDate: "2026-01-01",
              manifest: {
                mainModule: "worker.js",
                modules: { "worker.js": { type: "esm", contents: bundle.output[0].code } }
              },
              env: { FACILITATOR: { type: "text", value: "http://facilitator.test" } }
            },
            dev: { outboundService: { type: "fetcher", handler: facilitator.fetch } }
          }
        ]
      })
    }),
    (mf) => Effect.promise(() => mf.dispose())
  )

/** An unpaid request's answer: its status, and the first offer of its `PAYMENT-REQUIRED` challenge. */
const unpaid = Effect.fnUntraced(function* (mf: Miniflare) {
  const response = yield* Effect.promise(() => mf.dispatchFetch("http://worker/pay"))
  const challenge = yield* Schema.decodeUnknownEffect(Header)(response.headers.get("payment-required"))
  const { accepts } = yield* Schema.decodeUnknownEffect(Challenge)(challenge)

  return { status: response.status, offer: accepts[0] }
})

/** A request paying `offer`: its status, and its `PAYMENT-RESPONSE` receipt. The facilitator here takes any signature. */
const paid = Effect.fnUntraced(function* (mf: Miniflare, offer: Schema.Json) {
  const signature = yield* Schema.encodeEffect(Header)({
    x402Version: 2,
    accepted: offer,
    payload: { signature: "0x" }
  })

  const response = yield* Effect.promise(() =>
    mf.dispatchFetch("http://worker/pay", { headers: { "payment-signature": signature } })
  )

  const receipt = yield* Schema.decodeUnknownEffect(Header)(response.headers.get("payment-response"))

  return { status: response.status, receipt: yield* Schema.decodeUnknownEffect(Receipt)(receipt) }
})

const settled = { status: 200, receipt: { success: true, transaction: TRANSACTION, payer: PAYER } }

describe("workerd", () => {
  it.live(
    "challenges and takes x402 payments in requests after the one that built the layer",
    () =>
      Effect.gen(function* () {
        const facilitator = makeFacilitator()
        const mf = yield* worker(facilitator)

        const warm = yield* Effect.promise(async () => (await mf.dispatchFetch("http://worker/warm")).text())

        assert.strictEqual(warm, "warm")

        const { status, offer } = yield* unpaid(mf)

        assert.strictEqual(status, 402)
        assert.deepStrictEqual(facilitator.calls, [])

        const together = yield* Effect.all([paid(mf, offer), paid(mf, offer)], { concurrency: 2 })

        assert.deepStrictEqual(together, [settled, settled])

        assert.deepStrictEqual(Arr.sort(facilitator.calls, Order.String), [
          "POST /settle",
          "POST /settle",
          "POST /verify",
          "POST /verify"
        ])
      }).pipe(Effect.scoped),
    60_000
  )
})
