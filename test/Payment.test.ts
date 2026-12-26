/**
 * Failure modes this covers:
 * - an unpriced endpoint is charged, or rejected for lacking a credential;
 * - a priced endpoint runs without a credential, or answers 402 without a usable `WWW-Authenticate` challenge;
 * - an invalid credential (bad payload, forged challenge, another route's challenge) is accepted;
 * - the handler runs before the payment is taken, or although settlement failed;
 * - a paid response, a failed one included (the handler failed or answered non-2xx), carries no `Payment-Receipt`;
 * - an infrastructure failure (not a `PaymentError`) during validation or settlement is blamed on the client as a 402
 *   instead of a 5xx, or lets the handler run;
 * - a credential whose payload does not match the method's schema is a 5xx instead of a 402;
 * - the client disconnects mid-settlement and the interrupt abandons the broadcast, so the payment can land with
 *   nothing observing it (no receipt, no error): settlement must run to completion before the interrupt takes effect;
 * - an infrastructure failure is not logged at error level when the server's HTTP logger is off;
 * - the OpenAPI document lacks `x-payment-info` (in base units) or the 402 response on priced operations;
 * - a method with its own price is offered, or documented, at the default amount (or the others at its amount);
 * - a credential settles at another method's amount: the cheaper method's credential is accepted for the dearer
 *   one, relabelled or not, or a method's credential is checked against the default amount instead of its own;
 * - per-method prices bypass a method's `canOffer`, or one method dropping out withdraws the others;
 * - a price with an amount for a method the rail doesn't have fails, or changes what the others are charged;
 * - `Mpp.MethodKey` accepts a key that is none of the methods', or refuses one that is;
 * - a price without per-method amounts is offered or settled differently than before;
 * - the receipt doesn't say which method paid;
 * - a malformed amount (`"1e3"`, `"-1"`, `"Infinity"`, `"1."`), the default or a method's own, is offered or charged
 *   instead of failing with an error that names it;
 * - an amount with more decimals than an asset holds is truncated (x402) or rounded (an MPP method) instead of failing;
 * - trailing zeros past the asset's decimals (`"1.5000000"`) are refused although the amount is exact;
 * - `"$5"` compiles as an amount;
 * - a payment that may still land is answered with a challenge, so the client pays twice, or without mppx's problem, so
 *   its client doesn't send the credential again;
 * - `Payment` added to one endpoint, not the API, doesn't charge it, or charges the API's other endpoints.
 */
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Cause,
  DateTime,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Redacted,
  Schema,
  String as Str
} from "effect"
import {
  Etag,
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpPlatform,
  HttpRouter,
  HttpServerResponse
} from "effect/http"
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiClient,
  HttpApiEndpoint,
  HttpApiError,
  HttpApiGroup,
  OpenApi
} from "effect/http-api"
import { Challenge, Credential, Errors, Method, Receipt, z } from "mppx"
import { Mppx as MppxClient } from "mppx/client"

import { Charge, Payment } from "../src/http-api.ts"
import { type Amount, Carrier, Monetization, PaymentRequired, type Price } from "../src/index.ts"
import { MppOpenApi } from "../src/mpp-openapi.ts"
import { Mpp } from "../src/mpp.ts"
import { X402 } from "../src/x402.ts"

/** A deterministic charge method: the credential payload is `{ token }`, and "good" is the only valid token. */
const chargeMethod = <const Name extends string>(name: Name) =>
  Method.from({
    name,
    intent: "charge",
    schema: {
      credential: { payload: z.object({ token: z.string() }) },
      request: z.pipe(
        // Loose, so an option that is not mppx's would show up in the challenge and in `x-payment-info`.
        z.looseObject({
          amount: z.string(),
          currency: z.string(),
          decimals: z.number(),
          recipient: z.optional(z.string()),
          description: z.optional(z.string())
        }),
        z.transform(({ amount, decimals, ...rest }) => {
          const [whole, fraction = ""] = Str.split(amount, ".")

          return {
            ...rest,
            amount: BigInt(whole + Str.slice(0, decimals)(Str.padEnd(decimals, "0")(fraction))).toString()
          }
        })
      )
    }
  })

const testCharge = chargeMethod("test")

const makeLedger = () => ({
  events: Array.of<string>(),
  failSettlement: false,
  crashSettlement: false,
  /** How many of the next broadcasts are sent without learning whether they landed. */
  unknownSettlements: 0,
  /** Levels of what was logged while serving. */
  logs: Array.of<string>(),
  /** What the validating method's broadcast waits for before settling. */
  pending: Promise.resolve()
})

type Ledger = ReturnType<typeof makeLedger>

/** "good" is valid, "crash" is an infrastructure failure, anything else is rejected. */
const check = (ledger: Ledger, token: string) => {
  ledger.events.push("validate")

  if (token === "crash") throw new Error("rpc timeout")

  if (token !== "good") throw new Errors.VerificationFailedError({ reason: "bad token" })
}

const settle = (ledger: Ledger) => {
  ledger.events.push("broadcast")

  if (ledger.crashSettlement) throw new Error("rpc timeout")

  if (ledger.unknownSettlements > 0) {
    ledger.unknownSettlements--
    throw new Errors.BroadcastOutcomeUnknownError({ cause: new Error("rpc timeout"), transactionHash: "0x1234" })
  }

  if (ledger.failSettlement) throw new Errors.VerificationFailedError({ reason: "insufficient funds" })

  return Receipt.from({
    method: "test",
    reference: "tx-1",
    status: "success",
    timestamp: DateTime.formatIso(DateTime.nowUnsafe())
  })
}

const defaults = { currency: "usd", decimals: 6, recipient: "acct_1" }

const validatingMethod = (ledger: Ledger) =>
  Method.toServer(testCharge, {
    defaults,
    validate: async ({ credential, request }) => {
      check(ledger, credential.payload.token)

      return { challenge: credential.challenge, credential, details: {}, intent: "charge", method: "test", request }
    },
    // mppx runs `validate` again before `broadcast`.
    broadcast: async () => {
      await ledger.pending

      return settle(ledger)
    }
  })

/** A second method, as a card is: not offered under $0.50, and settled as the "card" payment `pi_1`. */
const cardMethod = Method.toServer(chargeMethod("card"), {
  defaults,
  canOffer: ({ request }) => BigInt(request.amount) >= 500_000n,
  broadcast: async () =>
    Receipt.from({
      method: "card",
      reference: "pi_1",
      status: "success",
      timestamp: DateTime.formatIso(DateTime.nowUnsafe())
    })
})

const Ok = Schema.Struct({ ok: Schema.Boolean })

const Api = HttpApi.make("test")
  .add(
    HttpApiGroup.make("tools")
      .add(HttpApiEndpoint.get("free", "/free", { success: Ok }))
      .add(HttpApiEndpoint.post("paid", "/paid", { success: Ok }).annotate(Charge, { amount: "0.002" }))
      .add(HttpApiEndpoint.post("other", "/other", { success: Ok }).annotate(Charge, { amount: "0.002" }))
      .add(
        HttpApiEndpoint.post("missing", "/missing", { success: Ok, error: HttpApiError.NotFound }).annotate(Charge, {
          amount: "0.002"
        })
      )
      .add(HttpApiEndpoint.post("refuse", "/refuse", { success: Ok }).annotate(Charge, { amount: "0.002" }))
      .add(
        HttpApiEndpoint.get("item", "/items/:id", { params: { id: Schema.String }, success: Ok }).annotate(Charge, {
          amount: "1.5",
          description: "One item"
        })
      )
  )
  .middleware(Payment)

/** What `HttpApiBuilder.layer` needs to serve an OpenAPI document; unused here. */
const PlatformServices = Layer.mergeAll(Path.layer, Etag.layerWeak, HttpPlatform.layer).pipe(
  Layer.provideMerge(FileSystem.layerNoop({}))
)

const handler = (ledger: Ledger) => {
  const ToolsLive = HttpApiBuilder.group(Api, "tools", (handlers) =>
    handlers
      .handle("free", () => Effect.succeed({ ok: true }))
      .handle("paid", () =>
        Effect.sync(() => {
          ledger.events.push("handler")

          return { ok: true }
        })
      )
      .handle("other", () => Effect.succeed({ ok: true }))
      .handle("missing", () =>
        Effect.suspend(() => {
          ledger.events.push("handler")

          return Effect.fail(HttpApiError.NotFound.make({}))
        })
      )
      .handle("refuse", () =>
        Effect.sync(() => {
          ledger.events.push("handler")

          return HttpServerResponse.text("no", { status: 409 })
        })
      )
      .handle("item", () => Effect.succeed({ ok: true }))
  )

  return HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(ToolsLive),
      Layer.provide(Payment.layer),
      Layer.provide(
        Mpp.layer({
          methods: [validatingMethod(ledger)],
          realm: "test.local",
          secretKey: Redacted.make(Str.repeat(32)("s"))
        }).pipe(Layer.provideMerge(Monetization.layer))
      ),
      Layer.provide(PlatformServices),
      Layer.provide(Logger.layer([Logger.make(({ logLevel }) => void ledger.logs.push(logLevel))]))
    ),
    { disableLogger: true }
  )
}

const withServer = <A>(
  use: (fetch: (path: string, init?: RequestInit) => Promise<Response>, ledger: Ledger) => Promise<A>
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const ledger = makeLedger()

      return { ledger, web: handler(ledger) }
    }),
    ({ ledger, web }) =>
      Effect.promise(() =>
        use((path, init = { method: "POST" }) => web.handler(new Request(`http://test.local${path}`, init)), ledger)
      ),
    ({ web }) => Effect.promise(() => web.dispose())
  )

/** Pays the first challenge of a 402 with `token`. */
const pay = (response: Response, token: string) => {
  const challenge = Challenge.fromResponse(response)

  return Credential.serialize(Credential.from({ challenge, payload: { token } }))
}

const paid = (fetch: (path: string, init?: RequestInit) => Promise<Response>, path: string, token: string) =>
  fetch(path).then((challenge) => fetch(path, { method: "POST", headers: { authorization: pay(challenge, token) } }))

describe("Payment", () => {
  it.effect("passes unpriced endpoints through", () =>
    withServer(async (fetch, ledger) => {
      const response = await fetch("/free", { method: "GET" })
      assert.strictEqual(response.status, 200)
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, [])
    })
  )

  it.effect("answers 402 with WWW-Authenticate when there is no credential", () =>
    withServer(async (fetch, ledger) => {
      const response = await fetch("/paid", {
        method: "POST",
        headers: { authorization: "Bearer app-token" }
      })

      assert.strictEqual(response.status, 402)
      const challenge = Challenge.fromResponse(response)
      assert.strictEqual(challenge.method, "test")
      assert.strictEqual(challenge.intent, "charge")
      assert.strictEqual(challenge.realm, "test.local")
      assert.strictEqual(challenge.request.amount, "2000")
      assert.strictEqual(challenge.request.recipient, "acct_1")
      const body = await response.json()
      assert.deepStrictEqual(body.data.challenges, [response.headers.get("www-authenticate")])
      assert.deepStrictEqual(ledger.events, [])
    })
  )

  it.effect("rejects an invalid credential with a fresh challenge and the reason", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/paid", "bad")
      assert.strictEqual(response.status, 402)
      assert.include((await response.json()).message, "bad token")
      assert.doesNotThrow(() => Challenge.fromResponse(response))
      assert.deepStrictEqual(ledger.events, ["validate"])
    })
  )

  it.effect("rejects a forged credential", () =>
    withServer(async (fetch, ledger) => {
      const challenge = Challenge.fromResponse(await fetch("/paid"))

      const forged = Credential.serialize(
        Credential.from({
          challenge: { ...challenge, request: { ...challenge.request, amount: "1" } },
          payload: { token: "good" }
        })
      )

      const response = await fetch("/paid", { method: "POST", headers: { authorization: forged } })
      assert.strictEqual(response.status, 402)
      assert.deepStrictEqual(ledger.events, [])
    })
  )

  it.effect("rejects a credential issued for another route at the same price", () =>
    withServer(async (fetch, ledger) => {
      const credential = pay(await fetch("/other"), "good")
      const response = await fetch("/paid", { method: "POST", headers: { authorization: credential } })
      assert.strictEqual(response.status, 402)
      assert.include((await response.json()).message, "scope")
      assert.deepStrictEqual(ledger.events, [])
    })
  )

  it.effect("takes the payment before the handler and returns a receipt", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual(await response.json(), { ok: true })
      const receipt = Receipt.fromResponse(response)
      assert.strictEqual(receipt.reference, "tx-1")
      assert.strictEqual(response.headers.get("cache-control"), "private")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler"])
    })
  )

  it.effect("does not run the handler when settlement is refused", () =>
    withServer(async (fetch, ledger) => {
      ledger.failSettlement = true
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 402)
      assert.include((await response.json()).message, "insufficient funds")
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast"])
    })
  )

  it.effect("keeps the payment, and returns its receipt, when the handler fails or answers non-2xx", () =>
    withServer(async (fetch, ledger) => {
      const failed = await paid(fetch, "/missing", "good")
      assert.strictEqual(failed.status, 404)
      assert.strictEqual(Receipt.fromResponse(failed).reference, "tx-1")
      const refused = await paid(fetch, "/refuse", "good")
      assert.strictEqual(refused.status, 409)
      assert.strictEqual(Receipt.fromResponse(refused).reference, "tx-1")
      assert.strictEqual(refused.headers.get("cache-control"), "private")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler", "validate", "broadcast", "handler"])
    })
  )

  it.effect("rejects a malformed credential", () =>
    withServer(async (fetch, ledger) => {
      const garbage = await fetch("/paid", { method: "POST", headers: { authorization: "Payment not-a-credential" } })
      assert.strictEqual(garbage.status, 402)
      const challenge = Challenge.fromResponse(await fetch("/paid"))
      const badPayload = Credential.serialize(Credential.from({ challenge, payload: { token: 1 } }))
      const response = await fetch("/paid", { method: "POST", headers: { authorization: badPayload } })
      assert.strictEqual(response.status, 402)
      assert.doesNotThrow(() => Challenge.fromResponse(response))
      assert.deepStrictEqual(ledger.events, [])
    })
  )

  it.effect("answers 5xx without running the handler when validation breaks", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/paid", "crash")
      assert.strictEqual(response.status, 500)
      assert.deepStrictEqual(ledger.events, ["validate"])
      assert.deepStrictEqual(ledger.logs, ["Error"])
    })
  )

  it.effect("answers 5xx, not 402, without running the handler when settlement breaks", () =>
    withServer(async (fetch, ledger) => {
      ledger.crashSettlement = true
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 500)
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast"])
      assert.deepStrictEqual(ledger.logs, ["Error"])
    })
  )

  it.effect("answers a payment that may still land with mppx's problem and no challenge", () =>
    withServer(async (fetch, ledger) => {
      ledger.unknownSettlements = 1
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 402)
      assert.strictEqual(response.headers.get("content-type"), "application/problem+json")
      assert.strictEqual(response.headers.get("cache-control"), "no-store")
      assert.isNull(response.headers.get("www-authenticate"))
      const body = await response.json()
      assert.strictEqual(body.type, "https://paymentauth.org/problems/payment-outcome-unknown")
      assert.strictEqual(body.status, 402)
      assert.deepStrictEqual(body.data.challenges, [])
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast"])
      assert.deepStrictEqual(ledger.logs, ["Error"])
    })
  )

  it.effect("is sent the same credential again by mppx's client when the outcome is unknown", () =>
    withServer(async (fetch, ledger) => {
      ledger.unknownSettlements = 1
      const sent = Array.of<string | null>()
      let created = 0

      const client = MppxClient.create({
        methods: [
          Method.toClient(testCharge, {
            createCredential: async ({ challenge }) => {
              created++

              return Credential.serialize(Credential.from({ challenge, payload: { token: "good" } }))
            }
          })
        ],
        polyfill: false,
        requireHttps: false,
        fetch: Object.assign(
          (input: RequestInfo | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            sent.push(request.headers.get("authorization"))

            return fetch(new URL(request.url).pathname, { method: request.method, headers: request.headers })
          },
          { preconnect: globalThis.fetch.preconnect }
        )
      })

      const response = await client.fetch("http://test.local/paid", { method: "POST" })
      assert.strictEqual(response.status, 200)
      assert.strictEqual(Receipt.fromResponse(response).reference, "tx-1")
      assert.strictEqual(created, 1)
      assert.strictEqual(sent.length, 3)
      assert.isNotNull(sent[1])
      assert.strictEqual(sent[1], sent[2])
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "validate", "broadcast", "handler"])
    })
  )

  it.effect("is a PaymentRequired to a generated client, unpaid or with an unknown outcome", () =>
    withServer(async (fetch, ledger) => {
      ledger.unknownSettlements = 1
      const authorization = pay(await fetch("/paid"), "good")

      const required = (headers: Record<string, string>) =>
        HttpApiClient.make(Api, {
          baseUrl: "http://test.local",
          transformClient: HttpClient.mapRequest(HttpClientRequest.setHeaders(headers))
        }).pipe(
          Effect.flatMap((client) => Effect.flip(client.tools.paid())),
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(
            FetchHttpClient.Fetch,
            // SAFETY: FetchHttpClient only calls its fetch; bun's `fetch.preconnect`, which this lacks, is never read.
            ((input: RequestInfo | URL, init?: RequestInit) =>
              fetch(new URL(new Request(input, init).url).pathname, init)) as typeof globalThis.fetch
          ),
          Effect.runPromise
        )

      const unpaid = await required({})
      assert.instanceOf(unpaid, PaymentRequired)
      assert.property(unpaid.headers, "www-authenticate")
      const unknown = await required({ authorization })
      assert.instanceOf(unknown, PaymentRequired)
      assert.strictEqual(unknown.refusedBy, "mpp")
      assert.deepStrictEqual(unknown.headers, {})
      assert.property(unknown.data, "problem")
    })
  )

  it.live("finishes settlement before an interrupt takes effect", () => {
    const ledger = makeLedger()
    const { promise, resolve: release } = Promise.withResolvers<void>()

    ledger.pending = promise
    const tick = Effect.sleep("10 millis")

    return Effect.gen(function* () {
      const monetization = yield* Monetization

      const pay = (headers: Record<string, string>) =>
        monetization.pay(
          { amount: "0.002" },
          Carrier.Http({ method: "POST", url: new URL("http://test.local/paid"), headers: new Headers(headers) })
        )

      const header = (yield* Effect.flip(pay({}))).headers["www-authenticate"] ?? ""
      const credential = Credential.from({ challenge: Challenge.deserialize(header), payload: { token: "good" } })
      const settling = yield* Effect.forkChild(pay({ authorization: Credential.serialize(credential) }))
      yield* tick

      // The broadcast is now waiting on `pending`; the interrupt must wait for it.
      const interrupting = yield* settling.pipe(
        Fiber.interrupt,
        Effect.andThen(Effect.sync(() => ledger.events.push("interrupted"))),
        Effect.forkChild
      )

      yield* tick
      release()
      yield* Fiber.join(interrupting)
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "interrupted"])
    }).pipe(
      Effect.provide(
        Mpp.layer({
          methods: [validatingMethod(ledger)],
          realm: "test.local",
          secretKey: Redacted.make(Str.repeat(32)("s"))
        }).pipe(Layer.provideMerge(Monetization.layer))
      )
    )
  })
})

/** Asks for `/order` at `price` over a rail with the "test" and "card" methods, paying with `authorization`. */
const order = (price: Price, authorization?: string) =>
  Effect.gen(function* () {
    const monetization = yield* Monetization

    return yield* monetization.pay(
      price,
      Carrier.Http({
        method: "POST",
        url: new URL("http://test.local/order"),
        headers: new Headers(authorization === undefined ? {} : { authorization })
      })
    )
  })

/** The unpaid `/order`'s challenges at `price`. */
const offered = (price: Price) =>
  order(price).pipe(
    Effect.flip,
    Effect.map((required) => Challenge.deserializeList(required.headers["www-authenticate"] ?? ""))
  )

const amounts = (challenges: ReadonlyArray<Challenge.Challenge>) =>
  Arr.map(challenges, (challenge) => [challenge.method, challenge.request["amount"]])

/** A valid credential for the challenge of `method`. */
const credentialFor = (challenges: ReadonlyArray<Challenge.Challenge>, method: string) =>
  Credential.serialize(
    Credential.from({
      challenge: Option.getOrThrow(Arr.findFirst(challenges, (challenge) => challenge.method === method)),
      payload: { token: "good" }
    })
  )

/** MPP's challenges as an MCP 402's data carries them. */
const McpChallenges = Schema.Array(
  Schema.Struct({ method: Schema.String, request: Schema.Struct({ amount: Schema.String }) })
)

const TwoMethods = Mpp.layer({
  methods: [validatingMethod(makeLedger()), cardMethod],
  realm: "test.local",
  secretKey: Redacted.make(Str.repeat(32)("s"))
}).pipe(Layer.provideMerge(Monetization.layer))

const perMethod: Price = { amount: "1", methods: { "card/charge": { amount: "1.5", description: "By card" } } }

describe("Per-method prices", () => {
  it.effect("offers each method at its own amount and description", () =>
    Effect.gen(function* () {
      const challenges = yield* offered({ ...perMethod, description: "An order" })
      assert.deepStrictEqual(amounts(challenges), [
        ["test", "1000000"],
        ["card", "1500000"]
      ])
      assert.deepStrictEqual(
        Arr.map(challenges, (challenge) => challenge.description),
        ["An order", "By card"]
      )
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("settles each method's credential at its own amount, and says which method paid", () =>
    Effect.gen(function* () {
      const challenges = yield* offered(perMethod)
      const card = yield* order(perMethod, credentialFor(challenges, "card"))
      assert.deepStrictEqual([card.rail, card.method, card.reference], ["mpp", "card", "pi_1"])
      const test = yield* order(perMethod, credentialFor(challenges, "test"))
      assert.deepStrictEqual([test.rail, test.method, test.reference], ["mpp", "test", "tx-1"])
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("refuses a credential at an amount that is another method's", () =>
    Effect.gen(function* () {
      const challenges = yield* offered(perMethod)
      const cheap = Option.getOrThrow(Arr.findFirst(challenges, (challenge) => challenge.method === "test"))

      // The cheaper method's challenge relabelled as the dearer method's.
      const relabelled = Credential.serialize(
        Credential.from({ challenge: { ...cheap, method: "card" }, payload: { token: "good" } })
      )

      assert.strictEqual((yield* Effect.flip(order(perMethod, relabelled))).refusedBy, "mpp")

      // The amounts swapped: each credential's amount is now the other method's, and neither is its own.
      const swapped: Price = { amount: "1.5", methods: { "card/charge": { amount: "1" } } }

      for (const method of ["test", "card"]) {
        const refused = yield* Effect.flip(order(swapped, credentialFor(challenges, method)))
        assert.strictEqual(refused.refusedBy, "mpp")
        assert.include(refused.message, "amount")
      }
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("drops a method under its minimum and still offers the others, on both carriers", () =>
    Effect.gen(function* () {
      const monetization = yield* Monetization
      const call = Carrier.Mcp({ tool: "order", meta: {}, host: "test.local" })

      const overMcp = (price: Price) =>
        Effect.flip(monetization.pay(price, call)).pipe(
          Effect.flatMap((required) => Schema.decodeUnknownEffect(McpChallenges)(required.data["challenges"])),
          Effect.map(Arr.map((challenge) => [challenge.method, challenge.request.amount]))
        )

      const cents: Price = { amount: "0.01", methods: { "card/charge": { amount: "0.02" } } }
      const onlyTest = [["test", "10000"]]
      const overHttp = yield* offered(cents)
      const overMcpToo = yield* overMcp(cents)
      assert.deepStrictEqual(amounts(overHttp), onlyTest)
      assert.deepStrictEqual(overMcpToo, onlyTest)

      // A wallet price under the card's minimum doesn't withdraw a card price over it.
      const sandbox: Price = { amount: "0.01", methods: { "card/charge": { amount: "1.5" } } }

      const both = [
        ["test", "10000"],
        ["card", "1500000"]
      ]

      const sandboxOverHttp = yield* offered(sandbox)
      const sandboxOverMcp = yield* overMcp(sandbox)
      assert.deepStrictEqual(amounts(sandboxOverHttp), both)
      assert.deepStrictEqual(sandboxOverMcp, both)
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("charges every method the one amount when a price has no per-method amounts", () =>
    Effect.gen(function* () {
      const price: Price = { amount: "1" }
      const challenges = yield* offered(price)
      assert.deepStrictEqual(amounts(challenges), [
        ["test", "1000000"],
        ["card", "1000000"]
      ])
      const receipt = yield* order(price, credentialFor(challenges, "card"))
      assert.strictEqual(receipt.method, "card")
      const underMinimum = yield* offered({ amount: "0.01" })
      assert.deepStrictEqual(amounts(underMinimum), [["test", "10000"]])
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("ignores an amount for a method the rail doesn't have", () =>
    Effect.gen(function* () {
      const methods = [validatingMethod(makeLedger()), cardMethod]

      const typed: Price<Mpp.MethodKey<typeof methods>> = {
        amount: "1",
        methods: {
          "card/charge": { amount: "1.5" },
          "test/charge": { amount: "2" },
          // @ts-expect-error: "wire/charge" is none of the methods' keys.
          "wire/charge": { amount: "9" }
        }
      }

      const challenges = yield* offered(typed)
      assert.deepStrictEqual(amounts(challenges), [
        ["test", "2000000"],
        ["card", "1500000"]
      ])
    }).pipe(Effect.provide(TwoMethods))
  )
})

/** The defect `price` fails `/order` with: a mistake in the price, not the payer's. */
const defectOf = (price: Price) =>
  order(price).pipe(
    Effect.exit,
    Effect.map((exit) => {
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause), `${price.amount} was charged or refused`)

      return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : ""
    })
  )

/** x402 alone, with USDC (6 decimals). Offering asks no facilitator. */
const X402Only = X402.layer({
  recipient: "0x62De3aB20Ee5Ec1c912967a99f14cC8e549dEddb",
  network: "eip155:84532",
  facilitator: { url: "http://facilitator.test" }
}).pipe(Layer.provide(FetchHttpClient.layer), Layer.provideMerge(Monetization.layer))

/** The `PAYMENT-REQUIRED` header: base64 of x402's JSON challenge. */
const X402Offer = Schema.StringFromBase64.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(Schema.Struct({ accepts: Schema.Tuple([Schema.Struct({ amount: Schema.String })]) }))
  )
)

describe("Amounts", () => {
  it.effect("fails, naming it, on an amount that isn't a plain decimal, the default or a method's own", () =>
    Effect.gen(function* () {
      for (const amount of ["1e3", "-1", "Infinity", "1."]) {
        // SAFETY: deliberately not checked as an `Amount`, as an amount read at runtime isn't: these probe the runtime check.
        const malformed = amount as Amount
        const asDefault = yield* defectOf({ amount: malformed })
        const asMethods = yield* defectOf({ amount: "1", methods: { "card/charge": { amount: malformed } } })

        assert.include(asDefault, `"${amount}"`)
        assert.include(asMethods, `"${amount}"`)
      }
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("fails on more decimals than an MPP method takes, and takes trailing zeros", () =>
    Effect.gen(function* () {
      const asDefault = yield* defectOf({ amount: "0.0000001" })
      const asMethods = yield* defectOf({ amount: "1", methods: { "card/charge": { amount: "1.0000001" } } })
      const challenges = yield* offered({ amount: "1.5000000" })

      assert.include(asDefault, `"0.0000001"`)
      assert.include(asMethods, "card/charge")
      assert.deepStrictEqual(amounts(challenges), [
        ["test", "1500000"],
        ["card", "1500000"]
      ])
    }).pipe(Effect.provide(TwoMethods))
  )

  it.effect("fails on more decimals than x402's token takes, and takes trailing zeros", () =>
    Effect.gen(function* () {
      const defect = yield* defectOf({ amount: "0.0000001" })
      const required = yield* Effect.flip(order({ amount: "1.5000000" }))
      const offer = yield* Schema.decodeUnknownEffect(X402Offer)(required.headers["payment-required"])

      assert.include(defect, `"0.0000001"`)
      assert.strictEqual(offer.accepts[0].amount, "1500000")
    }).pipe(Effect.provide(X402Only))
  )

  it("doesn't compile an amount that isn't a number", () => {
    // @ts-expect-error: "$5" isn't a number.
    const price: Price = { amount: "$5" }

    assert.strictEqual(price.amount, "$5")
  })
})

/** `Payment` on one endpoint only, as `HttpApiEndpoint.post(...).annotate(Charge, ...).middleware(Payment)`. */
const EndpointApi = HttpApi.make("endpoint").add(
  HttpApiGroup.make("tools")
    .add(
      HttpApiEndpoint.post("render", "/render", { success: Ok }).annotate(Charge, { amount: "97" }).middleware(Payment)
    )
    .add(HttpApiEndpoint.post("other", "/other", { success: Ok }).annotate(Charge, { amount: "97" }))
)

const endpointHandler = (ledger: Ledger) =>
  HttpRouter.toWebHandler(
    HttpApiBuilder.layer(EndpointApi).pipe(
      Layer.provide(
        HttpApiBuilder.group(EndpointApi, "tools", (handlers) =>
          handlers
            .handle("render", () =>
              Effect.sync(() => {
                ledger.events.push("handler")

                return { ok: true }
              })
            )
            .handle("other", () => Effect.succeed({ ok: true }))
        )
      ),
      Layer.provide(Payment.layer),
      Layer.provide(
        Mpp.layer({
          methods: [validatingMethod(ledger)],
          realm: "test.local",
          secretKey: Redacted.make(Str.repeat(32)("s"))
        }).pipe(Layer.provideMerge(Monetization.layer))
      ),
      Layer.provide(PlatformServices)
    ),
    { disableLogger: true }
  )

describe("Payment on one endpoint", () => {
  it.effect("charges that endpoint, and only it", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const ledger = makeLedger()

        return { ledger, web: endpointHandler(ledger) }
      }),
      ({ ledger, web }) =>
        Effect.promise(async () => {
          const fetch = (path: string, init: RequestInit = { method: "POST" }) =>
            web.handler(new Request(`http://test.local${path}`, init))

          const unpaid = await fetch("/render")
          const challenge = Challenge.fromResponse(unpaid)
          const response = await paid(fetch, "/render", "good")
          const other = await fetch("/other")

          assert.strictEqual(unpaid.status, 402)
          assert.strictEqual(challenge.request["amount"], "97000000")
          assert.strictEqual(response.status, 200)
          assert.isNotNull(response.headers.get("payment-receipt"))
          assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler"])
          assert.strictEqual(other.status, 200)
        }),
      ({ web }) => Effect.promise(() => web.dispose())
    )
  )
})

/** The parts of the OpenAPI document asserted on below; `fromApi`'s type has no extension keys. */
const DocumentedOperation = Schema.Struct({
  responses: Schema.Record(Schema.String, Schema.Unknown),
  "x-payment-info": Schema.optional(Schema.Unknown)
})

const DocumentedSpec = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Struct({ get: Schema.optional(DocumentedOperation), post: Schema.optional(DocumentedOperation) })
  ),
  "x-service-info": Schema.Unknown
})

describe("MppOpenApi", () => {
  it.effect("documents priced operations", () =>
    Effect.gen(function* () {
      const spec = yield* MppOpenApi.annotate(Api, {
        methods: [validatingMethod(makeLedger())],
        serviceInfo: { categories: ["test"] }
      }).pipe(OpenApi.fromApi, Schema.decodeUnknownEffect(DocumentedSpec))

      assert.deepStrictEqual(spec.paths["/paid"]?.post?.["x-payment-info"], {
        offers: [{ amount: "2000", currency: "usd", intent: "charge", method: "test", recipient: "acct_1" }]
      })
      assert.deepStrictEqual(spec.paths["/items/{id}"]?.get?.["x-payment-info"], {
        offers: [
          {
            amount: "1500000",
            currency: "usd",
            description: "One item",
            intent: "charge",
            method: "test",
            recipient: "acct_1"
          }
        ]
      })
      assert.property(spec.paths["/paid"]?.post?.responses, "402")
      assert.notProperty(spec.paths["/free"]?.get, "x-payment-info")
      assert.deepStrictEqual(spec["x-service-info"], { categories: ["test"] })
    })
  )

  it.effect("documents each method's own amount", () =>
    Effect.gen(function* () {
      const Orders = HttpApi.make("orders").add(
        HttpApiGroup.make("orders").add(
          HttpApiEndpoint.post("order", "/order", { success: Ok }).annotate(Charge, perMethod)
        )
      )

      const spec = yield* MppOpenApi.annotate(Orders, {
        methods: [validatingMethod(makeLedger()), cardMethod],
        serviceInfo: { categories: ["test"] }
      }).pipe(OpenApi.fromApi, Schema.decodeUnknownEffect(DocumentedSpec))

      assert.deepStrictEqual(spec.paths["/order"]?.post?.["x-payment-info"], {
        offers: [
          { amount: "1000000", currency: "usd", intent: "charge", method: "test", recipient: "acct_1" },
          {
            amount: "1500000",
            currency: "usd",
            description: "By card",
            intent: "charge",
            method: "card",
            recipient: "acct_1"
          }
        ]
      })
    })
  )
})
