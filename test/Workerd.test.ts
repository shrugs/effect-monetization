/**
 * Failure modes this covers, on workerd (Cloudflare Workers), where a fetch only resolves for the request that made it:
 * - the x402 rail starts against its facilitator in the request that built the layer, and a later request that waits
 *   on that start hangs once the first has answered;
 * - a request waits on an x402 start still in flight in another request;
 * - a finished start isn't reused, so every call asks the facilitator again.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { Miniflare } from "miniflare"
import { build } from "rolldown"

const SUPPORTED = { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }], extensions: [], signers: {} }

/** The worker's outbound fetches. `/supported` answers like x402.org's facilitator, but slowly, so a start outlives the
 * request that began it. */
const makeFacilitator = () => {
  const facilitator = {
    starts: 0,
    fetch: (request: Request) => {
      if (new URL(request.url).pathname !== "/supported") return Promise.resolve(new Response(null, { status: 404 }))
      facilitator.starts++

      return Effect.runPromise(Effect.as(Effect.sleep("500 millis"), Response.json(SUPPORTED)))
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
        modules: true,
        script: bundle.output[0].code,
        compatibilityDate: "2026-01-01",
        compatibilityFlags: ["nodejs_compat"],
        bindings: { FACILITATOR: "http://facilitator.test" },
        outboundService: facilitator.fetch
      })
    }),
    (mf) => Effect.promise(() => mf.dispose())
  )

const unpaid = (mf: Miniflare) =>
  Effect.promise(async () => {
    const response = await mf.dispatchFetch("http://worker/pay")

    return { status: response.status, challenged: response.headers.get("payment-required") !== null }
  })

const challenged = { status: 402, challenged: true }

describe("workerd", () => {
  it.live(
    "answers unpaid calls with x402's 402 in requests after the one that built the layer",
    () =>
      Effect.gen(function* () {
        const facilitator = makeFacilitator()
        const mf = yield* worker(facilitator)

        const warm = yield* Effect.promise(async () => (await mf.dispatchFetch("http://worker/warm")).text())

        assert.strictEqual(warm, "warm")

        const together = yield* Effect.all([unpaid(mf), unpaid(mf)], { concurrency: 2 })

        assert.deepStrictEqual(together, [challenged, challenged])

        const starts = facilitator.starts
        const later = yield* unpaid(mf)

        assert.deepStrictEqual(later, challenged)
        assert.strictEqual(facilitator.starts, starts)
      }).pipe(Effect.scoped),
    60_000
  )
})
