/**
 * Failure modes this covers:
 * - an unpriced endpoint is charged, or rejected for lacking a credential;
 * - a priced endpoint runs without a credential, or answers 402 without a usable `WWW-Authenticate` challenge;
 * - an invalid credential (bad payload, forged challenge, another route's challenge) is accepted;
 * - a valid credential is rejected because validation and settlement are separate calls (scope/opaque/realm drift);
 * - the payment is settled before the handler runs, or when the handler fails (4xx);
 * - the result is returned although settlement failed, or without a `Payment-Receipt`;
 * - a method that cannot validate without settling (no `validate`) breaks instead of settling up front;
 * - a `settle: "before"` endpoint runs the handler before the payment is taken, runs it although settlement failed,
 *   or returns no `Payment-Receipt`; one without `settle` stops validating first;
 * - `settle` leaks into mppx's charge options, changing the challenge or `x-payment-info`;
 * - an infrastructure failure (not a `PaymentError`) during validation or settlement is blamed on the client as a 402
 *   instead of a 5xx, or lets the handler run;
 * - a credential whose payload does not match the method's schema is a 5xx instead of a 402;
 * - the client disconnects mid-settlement and the interrupt abandons the broadcast, so the payment can land with
 *   nothing observing it (no receipt, no error): settlement must run to completion before the interrupt takes effect;
 * - `hasCredential` looks at a different header than `authorize` (`Authorization` vs `Payment-Authorization`);
 * - a payment taken before the handler ran gets no `Payment-Receipt` because the handler failed or answered non-2xx;
 * - an infrastructure failure is not logged at error level when the server's HTTP logger is off;
 * - the OpenAPI document lacks `x-payment-info` (in base units) or the 402 response on priced operations.
 */
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, FileSystem, Layer, Logger, Path, Redacted, Schema, String as Str } from "effect"
import { Etag, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/http-api"
import { Challenge, Credential, Errors, Method, Receipt, z } from "mppx"

import { Charge, Mpp, MppOpenApi, Payment } from "../src/index.ts"

/** A deterministic charge method: the credential payload is `{ token }`, and "good" is the only valid token. */
const testCharge = Method.from({
  name: "test",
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

        return { ...rest, amount: BigInt(whole + Str.padEnd(decimals, "0")(fraction)).toString() }
      })
    )
  }
})

const makeLedger = () => ({
  events: Array.of<string>(),
  failSettlement: false,
  crashSettlement: false,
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

/** Like mppx's stripe charge: only `verify`, which settles. */
const verifyOnlyMethod = (ledger: Ledger) =>
  Method.toServer(testCharge, {
    defaults,
    verify: async ({ credential }) => {
      check(ledger, credential.payload.token)

      return settle(ledger)
    }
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
        HttpApiEndpoint.post("upfront", "/upfront", { success: Ok }).annotate(Charge, {
          amount: "0.002",
          settle: "before"
        })
      )
      .add(
        HttpApiEndpoint.post("upfrontMissing", "/upfront-missing", {
          success: Ok,
          error: HttpApiError.NotFound
        }).annotate(Charge, { amount: "0.002", settle: "before" })
      )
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

const handler = (ledger: Ledger, method: typeof validatingMethod = validatingMethod) => {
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
      .handle("upfront", () =>
        Effect.sync(() => {
          ledger.events.push("handler")

          return { ok: true }
        })
      )
      .handle("upfrontMissing", () =>
        Effect.suspend(() => {
          ledger.events.push("handler")

          return Effect.fail(HttpApiError.NotFound.make({}))
        })
      )
      .handle("item", () => Effect.succeed({ ok: true }))
  )

  return HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(ToolsLive),
      Layer.provide(Payment.layer),
      Layer.provide(
        Mpp.layer({ methods: [method(ledger)], realm: "test.local", secretKey: Redacted.make(Str.repeat(32)("s")) })
      ),
      Layer.provide(PlatformServices),
      Layer.provide(Logger.layer([Logger.make(({ logLevel }) => void ledger.logs.push(logLevel))]))
    ),
    { disableLogger: true }
  )
}

const withServer = <A>(
  use: (fetch: (path: string, init?: RequestInit) => Promise<Response>, ledger: Ledger) => Promise<A>,
  method?: typeof validatingMethod
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const ledger = makeLedger()

      return { ledger, web: handler(ledger, method) }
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
      assert.strictEqual(body._tag, "PaymentRequired")
      assert.deepStrictEqual(body.challenges, [response.headers.get("www-authenticate")])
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

  it.effect("settles a valid credential after the handler and returns a receipt", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual(await response.json(), { ok: true })
      const receipt = Receipt.fromResponse(response)
      assert.strictEqual(receipt.reference, "tx-1")
      assert.strictEqual(response.headers.get("cache-control"), "private")
      assert.deepStrictEqual(ledger.events, ["validate", "handler", "validate", "broadcast"])
    })
  )

  it.effect("does not settle when the handler fails with an error", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/missing", "good")
      assert.strictEqual(response.status, 404)
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "handler"])
    })
  )

  it.effect("does not settle when the handler answers 4xx", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/refuse", "good")
      assert.strictEqual(response.status, 409)
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "handler"])
    })
  )

  it.effect("drops the result when settlement fails", () =>
    withServer(async (fetch, ledger) => {
      ledger.failSettlement = true
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 402)
      const body = await response.json()
      assert.strictEqual(body._tag, "PaymentRequired")
      assert.include(body.message, "insufficient funds")
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "handler", "validate", "broadcast"])
    })
  )

  it.effect("settles up front with a method that cannot validate", () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 200)
      assert.strictEqual(Receipt.fromResponse(response).reference, "tx-1")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler"])
    }, verifyOnlyMethod)
  )

  it.effect('settles a settle: "before" endpoint before the handler and returns a receipt', () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/upfront", "good")
      assert.strictEqual(response.status, 200)
      assert.strictEqual(Receipt.fromResponse(response).reference, "tx-1")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler"])
    })
  )

  it.effect('does not run the handler of a settle: "before" endpoint when settlement fails', () =>
    withServer(async (fetch, ledger) => {
      ledger.failSettlement = true
      const response = await paid(fetch, "/upfront", "good")
      assert.strictEqual(response.status, 402)
      assert.include((await response.json()).message, "insufficient funds")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast"])
    })
  )

  it.effect('keeps the payment of a settle: "before" endpoint when its handler fails (intended)', () =>
    withServer(async (fetch, ledger) => {
      const response = await paid(fetch, "/upfront-missing", "good")
      assert.strictEqual(response.status, 404)
      assert.strictEqual(Receipt.fromResponse(response).reference, "tx-1")
      assert.deepStrictEqual(ledger.events, ["validate", "broadcast", "handler"])
    })
  )

  it.effect("returns a receipt with every response to a payment settled up front", () =>
    withServer(async (fetch) => {
      const failed = await paid(fetch, "/missing", "good")
      assert.strictEqual(failed.status, 404)
      assert.strictEqual(Receipt.fromResponse(failed).reference, "tx-1")
      const refused = await paid(fetch, "/refuse", "good")
      assert.strictEqual(refused.status, 409)
      assert.strictEqual(Receipt.fromResponse(refused).reference, "tx-1")
      assert.strictEqual(refused.headers.get("cache-control"), "private")
    }, verifyOnlyMethod)
  )

  it.effect('challenges a settle: "before" endpoint as one without it', () =>
    withServer(async (fetch) => {
      const upfront = Challenge.fromResponse(await fetch("/upfront"))
      const after = Challenge.fromResponse(await fetch("/paid"))
      assert.deepStrictEqual(upfront.request, after.request)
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

  it.effect("answers 5xx, not 402, when settlement breaks", () =>
    withServer(async (fetch, ledger) => {
      ledger.crashSettlement = true
      const response = await paid(fetch, "/paid", "good")
      assert.strictEqual(response.status, 500)
      assert.isNull(response.headers.get("payment-receipt"))
      assert.deepStrictEqual(ledger.events, ["validate", "handler", "validate", "broadcast"])
      assert.deepStrictEqual(ledger.logs, ["Error"])
    })
  )

  it.live("finishes settlement before an interrupt takes effect", () => {
    const ledger = makeLedger()
    const { promise, resolve: release } = Promise.withResolvers<void>()

    ledger.pending = promise
    const tick = Effect.sleep("10 millis")

    return Effect.gen(function* () {
      const mpp = yield* Mpp

      const authorize = (headers: Record<string, string>) =>
        mpp
          .authorize({ amount: "0.002" })
          .pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request("http://test.local/paid", { method: "POST", headers }))
            )
          )

      const [header = ""] = (yield* Effect.flip(authorize({}))).challenges
      const credential = Credential.from({ challenge: Challenge.deserialize(header), payload: { token: "good" } })
      const authorized = yield* authorize({ authorization: Credential.serialize(credential) })

      const settling = yield* Effect.forkChild(authorized.settle(HttpServerResponse.empty()))
      yield* tick

      // The broadcast is now waiting on `pending`; the interrupt must wait for it.
      const interrupting = yield* Effect.forkChild(
        Effect.andThen(
          Fiber.interrupt(settling),
          Effect.sync(() => ledger.events.push("interrupted"))
        )
      )

      yield* tick
      release()
      yield* Fiber.join(interrupting)
      assert.deepStrictEqual(ledger.events, ["validate", "validate", "broadcast", "interrupted"])
    }).pipe(
      Effect.provide(
        Mpp.layer({
          methods: [validatingMethod(ledger)],
          realm: "test.local",
          secretKey: Redacted.make(Str.repeat(32)("s"))
        })
      )
    )
  })

  it.effect("detects a credential only in the header authorize reads", () =>
    Effect.gen(function* () {
      const has = (requiresAuth: boolean, headers: Record<string, string>) =>
        Effect.gen(function* () {
          const mpp = yield* Mpp

          return mpp.hasCredential(HttpServerRequest.fromWeb(new Request("http://test.local/paid", { headers })))
        }).pipe(
          Effect.provide(
            Mpp.layer({
              methods: [validatingMethod(makeLedger())],
              requiresAuth,
              secretKey: Redacted.make(Str.repeat(32)("s"))
            })
          )
        )

      const mixed = yield* has(false, { authorization: "Bearer app, Payment abc" })
      const bearerOnly = yield* has(false, { authorization: "Bearer app" })
      const paymentHeader = yield* has(false, { "payment-authorization": "Payment abc" })
      const paymentHeaderRequiresAuth = yield* has(true, { "payment-authorization": "Payment abc" })
      const authorizationRequiresAuth = yield* has(true, { authorization: "Payment abc" })
      assert.isTrue(mixed)
      assert.isFalse(bearerOnly)
      assert.isFalse(paymentHeader)
      assert.isTrue(paymentHeaderRequiresAuth)
      assert.isFalse(authorizationRequiresAuth)
    })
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
      const spec = yield* Schema.decodeUnknownEffect(DocumentedSpec)(
        OpenApi.fromApi(
          MppOpenApi.annotate(Api, {
            methods: [validatingMethod(makeLedger())],
            serviceInfo: { categories: ["test"] }
          })
        )
      )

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
      assert.deepStrictEqual(
        spec.paths["/upfront"]?.post?.["x-payment-info"],
        spec.paths["/paid"]?.post?.["x-payment-info"]
      )
      assert.property(spec.paths["/paid"]?.post?.responses, "402")
      assert.notProperty(spec.paths["/free"]?.get, "x-payment-info")
      assert.deepStrictEqual(spec["x-service-info"], { categories: ["test"] })
    })
  )
})
