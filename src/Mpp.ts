import { Array, Cause, Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { Challenge, Credential, Errors, Receipt } from "mppx"
import { Mppx, type Transport } from "mppx/server"

import { chargeHandler, chargeRequest, defined } from "./internal.ts"

/**
 * The price of an endpoint, as passed to mppx's `charge` intent. `amount` is in human units (e.g. `"0.002"`).
 * `settle` is not passed to mppx: `"after"` (default) settles after the work succeeded, `"before"` takes the payment
 * up front, so the client pays even if the work then fails.
 */
export interface ChargeOptions {
  readonly amount: string
  readonly description?: string
  readonly currency?: string
  readonly recipient?: string
  readonly settle?: "before" | "after"
}

/** Endpoint annotation that puts a price on it: `HttpApiEndpoint.post(...).annotate(Charge, { amount: "0.002" })`; add `settle: "before"` to take the payment before the handler runs. */
export class Charge extends Context.Service<Charge, ChargeOptions>()("effect-mppx/Mpp/Charge") {}

/** 402: pay with one of `challenges` (also sent as the `WWW-Authenticate` header) and retry. */
export class PaymentRequired extends Schema.TaggedError<PaymentRequired, { readonly brand: unique symbol }>()(
  "PaymentRequired",
  { message: Schema.String, challenges: Schema.Array(Schema.String) },
  { httpApiStatus: 402 }
) {}

/** `PaymentRequired` with its challenges in `WWW-Authenticate`; declare this as a middleware's or endpoint's error. */
export const PaymentRequiredResponse = PaymentRequired.pipe(
  HttpApiSchema.encodeToWithHeaders(
    { body: PaymentRequired, headers: { "www-authenticate": Schema.String } },
    {
      decode: ({ body }) => body,
      // Several challenges share one header, comma-separated (RFC 9110 §11.6.1), as mppx merges them.
      encode: (error) => ({ body: error, headers: { "www-authenticate": Array.join(error.challenges, ", ") } })
    }
  )
)

/** A request whose credential passed validation. `settle` takes the payment and adds the `Payment-Receipt` header, unless both happened up front. */
export interface Authorized {
  readonly settle: (
    response: HttpServerResponse.HttpServerResponse
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, PaymentRequired>
}

/** `Mppx.create` options (HTTP transport); the secret key comes as a `Redacted` or a `Config` of one. */
export type MppOptions = Omit<Mppx.create.Config<Mppx.Methods, Transport.Http>, "secretKey" | "transport"> & {
  readonly secretKey: Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string>>
}

const withReceipt = (response: HttpServerResponse.HttpServerResponse, receipt: Receipt.Receipt) => {
  const cacheControl = response.headers["cache-control"]

  return HttpServerResponse.setHeaders(response, {
    "payment-receipt": Receipt.serialize(receipt),
    // Receipts are per client, as in mppx's own adapters.
    "cache-control":
      cacheControl === undefined
        ? "private"
        : /\bprivate\b/i.test(cacheControl)
          ? cacheControl
          : `${cacheControl}, private`
  })
}

const make = Effect.fnUntraced(function* (options: MppOptions) {
  const { secretKey, ...config } = options
  const secret = Config.isConfig(secretKey) ? yield* secretKey : secretKey
  const mppx = Mppx.create({ ...config, secretKey: Redacted.value(secret) })
  const charge = chargeHandler(mppx)
  const methods = options.methods.flat()
  const credentialHeader = options.requiresAuth === true ? "payment-authorization" : "authorization"

  /** The `Payment …` credential in the configured header, or `null`. */
  const credentialOf = (request: HttpServerRequest.HttpServerRequest) => {
    const header = request.headers[credentialHeader]

    return header === undefined ? null : Credential.extractPaymentScheme(header)
  }

  /**
   * Checks the request's credential against `price` without taking the payment. No credential, or one that fails
   * validation, is a `PaymentRequired` with fresh challenges. With `settle: "before"`, and for methods that cannot
   * validate without settling (mppx `stripe`, for instance), the payment is settled here, before the handler runs,
   * and every response to the request carries the receipt; `settle` then does nothing.
   */
  const authorize = Effect.fn("Mpp.authorize")(function* (
    price: ChargeOptions,
    options?: { readonly scope?: string | undefined }
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest

    // The realm defaults to this URL's hostname, so prefer the runtime's own Request over one rebuilt from headers.
    const url =
      request.source instanceof Request
        ? new URL(request.source.url)
        : Option.getOrThrow(HttpServerRequest.toURL(request))

    const route = defined({ amount: price.amount, currency: price.currency, recipient: price.recipient })
    const handler = charge(defined({ ...chargeRequest(price), scope: options?.scope }))
    const bare = new Headers(request.headers)
    bare.delete(credentialHeader)

    /** What mppx answers this request without a credential: one challenge per offered method. */
    const paymentRequired = (message: string) =>
      Effect.promise(() => handler(new Request(url, { method: request.method, headers: bare }))).pipe(
        Effect.flatMap((result) =>
          result.status === 402
            ? Effect.fail(
                PaymentRequired.make({
                  message,
                  challenges: Array.map(
                    Challenge.deserializeList(result.challenge.headers.get("www-authenticate") ?? ""),
                    Challenge.serialize
                  )
                })
              )
            : Effect.die(new Error("effect-mppx: mppx granted access without a credential"))
        )
      )

    const credential = credentialOf(request)

    if (credential === null) return yield* paymentRequired("Payment required")

    const verifyOptions: Mppx.VerifyCredentialOptions = {
      scope: options?.scope,
      request: route,
      capturedRequest: { headers: new Headers(request.headers), method: request.method, url }
    }

    // A rejected credential is a `PaymentError`, so a 402; anything else (an RPC failure, a bug) is logged and is a
    // defect, so a 5xx.
    const call = <A>(f: () => Promise<A>) =>
      Effect.tryPromise({
        try: f,
        catch: (cause) => (cause instanceof Errors.PaymentError ? cause : new Cause.UnknownError(cause))
      }).pipe(
        Effect.catch((error) =>
          error instanceof Errors.PaymentError
            ? paymentRequired(error.message)
            : Effect.logError("effect-mppx: payment verification failed", error.cause).pipe(
                Effect.andThen(Effect.die(error.cause))
              )
        )
      )

    // Uninterruptible: once started, the payment may land, so a client disconnect must not abandon it.
    const broadcast = Effect.uninterruptible(call(() => mppx.broadcastCredential(credential, verifyOptions)))

    const parsed = yield* Effect.try({
      try: () => Credential.deserialize(credential),
      catch: () => "Malformed payment credential"
    }).pipe(Effect.catch(paymentRequired))

    const matching = Array.filter(
      methods,
      (method) => method.name === parsed.challenge.method && method.intent === parsed.challenge.intent
    )

    // mppx rethrows a payload schema error as is, not as a `PaymentError`, so check the payload here.
    if (Array.some(matching, (method) => method.schema.credential.payload.safeParse(parsed.payload).success !== true)) {
      return yield* paymentRequired(new Errors.InvalidPayloadError().message)
    }

    const validates = Array.every(matching, (method) => method.validate !== undefined)

    if (!validates || price.settle === "before") {
      const receipt = yield* broadcast
      // The payment is taken, so whatever is answered carries the receipt, a failure included.
      yield* HttpEffect.appendPreResponseHandler((_, response) => Effect.succeed(withReceipt(response, receipt)))

      return { settle: Effect.succeed } satisfies Authorized
    }

    yield* call(() => mppx.validateCredential(credential, verifyOptions))

    return {
      settle: (response) => Effect.map(broadcast, (receipt) => withReceipt(response, receipt))
    } satisfies Authorized
  })

  const hasCredential = (request: HttpServerRequest.HttpServerRequest) => credentialOf(request) !== null

  return { mppx, authorize, hasCredential }
})

/** An mppx payment server (HTTP transport). */
export class Mpp extends Context.Service<
  Mpp,
  {
    /** The underlying mppx server. */
    readonly mppx: Mppx.Mppx
    /**
     * Validates the request's payment credential for `price` (no side effects). Settle-after-success: run the work,
     * then `settle` the response only if it succeeded. With `settle: "before"` (or a method that cannot validate) the
     * payment is taken here instead, whatever the work then does, and every response carries the receipt. A rejected credential is a `PaymentRequired`; any
     * other failure (an RPC error, a bug) is a defect, so a 5xx. Settlement is uninterruptible.
     */
    readonly authorize: (
      price: ChargeOptions,
      options?: { readonly scope?: string | undefined }
    ) => Effect.Effect<Authorized, PaymentRequired, HttpServerRequest.HttpServerRequest>
    /** Whether the request carries a payment credential in the header `authorize` reads (`Payment-Authorization` with `requiresAuth`, `Authorization` otherwise). */
    readonly hasCredential: (request: HttpServerRequest.HttpServerRequest) => boolean
  }
>()("effect-mppx/Mpp") {
  static readonly make = make

  static readonly layer = (options: MppOptions): Layer.Layer<Mpp, Config.ConfigError> =>
    Layer.effect(this, this.make(options))
}
