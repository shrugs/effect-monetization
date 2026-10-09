/**
 * Failure modes this covers:
 * - an unpriced endpoint is charged, or rejected for lacking a credential;
 * - a priced endpoint runs without a credential, or answers 402 without a usable `WWW-Authenticate` challenge;
 * - an invalid credential (bad payload, forged challenge, another route's challenge) is accepted;
 * - a valid credential is rejected because validation and settlement are separate calls (scope/opaque/realm drift);
 * - the payment is settled before the handler runs, or when the handler fails (4xx);
 * - the result is returned although settlement failed, or without a `Payment-Receipt`;
 * - a method that cannot validate without settling (no `validate`) breaks instead of settling up front;
 * - the OpenAPI document lacks `x-payment-info` (in base units) or the 402 response on priced operations.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Redacted, Schema } from "effect"
import { Etag, HttpPlatform, HttpRouter, HttpServerResponse } from "effect/http"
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
      z.object({
        amount: z.string(),
        currency: z.string(),
        decimals: z.number(),
        recipient: z.optional(z.string()),
        description: z.optional(z.string())
      }),
      z.transform(({ amount, decimals, ...rest }) => {
        const [whole = "0", fraction = ""] = amount.split(".")
        return { ...rest, amount: BigInt(whole + fraction.padEnd(decimals, "0")).toString() }
      })
    )
  }
})

const makeLedger = () => ({ events: [] as Array<string>, failSettlement: false })
type Ledger = ReturnType<typeof makeLedger>

const check = (ledger: Ledger, token: string) => {
  ledger.events.push("validate")
  if (token !== "good") throw new Errors.VerificationFailedError({ reason: "bad token" })
}

const settle = (ledger: Ledger) => {
  ledger.events.push("broadcast")
  if (ledger.failSettlement) throw new Errors.VerificationFailedError({ reason: "insufficient funds" })
  return Receipt.from({ method: "test", reference: "tx-1", status: "success", timestamp: new Date().toISOString() })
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
    broadcast: async () => settle(ledger)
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
          return Effect.fail(new HttpApiError.NotFound())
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
        Mpp.layer({ methods: [method(ledger)], realm: "test.local", secretKey: Redacted.make("s".repeat(32)) })
      ),
      Layer.provide(PlatformServices)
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
})

describe("MppOpenApi", () => {
  it("documents priced operations", () => {
    const spec = OpenApi.fromApi(
      Api.annotate(
        OpenApi.Transform,
        MppOpenApi.transform(Api, {
          methods: [validatingMethod(makeLedger())],
          serviceInfo: { categories: ["test"] }
        })
      )
    ) as unknown as {
      paths: Record<string, Record<string, Record<string, Record<string, unknown>>>>
      "x-service-info": unknown
    }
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
})
