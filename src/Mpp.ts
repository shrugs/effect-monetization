import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { Challenge, Credential, Errors, Receipt } from "mppx"
import { Mppx, type Transport } from "mppx/server"

/** The price of an endpoint, as passed to mppx's `charge` intent. `amount` is in human units (e.g. `"0.002"`). */
export interface ChargeOptions {
  readonly amount: string
  readonly description?: string
  readonly currency?: string
  readonly recipient?: string
}

/** Endpoint annotation that puts a price on it: `HttpApiEndpoint.post(...).annotate(Charge, { amount: "0.002" })`. */
export class Charge extends Context.Service<Charge, ChargeOptions>()("effect-mppx/Charge") {}

/** 402: pay with one of `challenges` (also sent as the `WWW-Authenticate` header) and retry. */
export class PaymentRequired extends Schema.TaggedError<PaymentRequired>()(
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
      encode: (error) => ({ body: error, headers: { "www-authenticate": error.challenges.join(", ") } })
    }
  )
)

/** A request whose credential passed validation. `settle` takes the payment and adds the `Payment-Receipt` header. */
export interface Authorized {
  readonly settle: (
    response: HttpServerResponse.HttpServerResponse
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, PaymentRequired>
}

/** `Mppx.create` options (HTTP transport); the secret key comes as a `Redacted` or a `Config` of one. */
export type MppOptions = Omit<Mppx.create.Config<Mppx.Methods, Transport.Http>, "secretKey" | "transport"> & {
  readonly secretKey: Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string>>
}

/** Whether the request carries a payment credential (`Authorization: Payment …` or `Payment-Authorization`). */
export const hasCredential = (request: HttpServerRequest.HttpServerRequest): boolean =>
  request.headers["payment-authorization"] !== undefined ||
  (request.headers.authorization !== undefined &&
    Credential.extractPaymentScheme(request.headers.authorization) !== null)

type ChargeHandler = (
  options: Record<string, string>
) => (input: Request) => Promise<{ readonly status: 402; readonly challenge: Response } | { readonly status: 200 }>

/** The `charge` intent handler of an mppx instance (several charge methods are composed into one). */
export const chargeHandler = (mppx: object): ChargeHandler => {
  const charge = (mppx as { charge?: ChargeHandler }).charge
  if (charge === undefined) throw new Error("effect-mppx: no payment method with the charge intent")
  return charge
}

/** `options` without its undefined fields, so they don't override method defaults. */
export const defined = (options: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(options).filter((entry): entry is [string, string] => entry[1] !== undefined))

const reason = (cause: unknown) =>
  cause instanceof Errors.PaymentError ? cause.message : "the payment credential could not be verified"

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
  const mppx = Mppx.create({ ...config, secretKey: Redacted.value(secret) }) as Mppx.Mppx
  const charge = chargeHandler(mppx)
  const methods = options.methods.flat()
  const credentialHeader = options.requiresAuth ? "payment-authorization" : "authorization"

  /**
   * Checks the request's credential against `price` without taking the payment. No credential, or one that fails
   * validation, is a `PaymentRequired` with fresh challenges. Methods that cannot validate without settling (mppx
   * `stripe`, for instance) are settled here, before the handler runs; `settle` then only adds the receipt.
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
    const handler = charge(defined({ ...route, description: price.description, scope: options?.scope }))
    const bare = new Headers(request.headers)
    bare.delete(credentialHeader)

    /** What mppx answers this request without a credential: one challenge per offered method. */
    const paymentRequired = (message: string) =>
      Effect.promise(() => handler(new Request(url, { method: request.method, headers: bare }))).pipe(
        Effect.flatMap((result) =>
          result.status === 402
            ? Effect.fail(
                new PaymentRequired({
                  message,
                  challenges: Challenge.deserializeList(result.challenge.headers.get("www-authenticate") ?? "").map(
                    Challenge.serialize
                  )
                })
              )
            : Effect.die(new Error("effect-mppx: mppx granted access without a credential"))
        )
      )

    const header = request.headers[credentialHeader]
    const credential = header === undefined ? null : Credential.extractPaymentScheme(header)
    if (credential === null) return yield* paymentRequired("Payment required")

    const verifyOptions: Mppx.VerifyCredentialOptions = {
      ...(options?.scope !== undefined && { scope: options.scope }),
      request: route,
      capturedRequest: { headers: new Headers(request.headers), method: request.method, url }
    }
    // A rejected credential is a `PaymentError`; anything else (an RPC failure, a bug) is logged with its cause.
    const call = <A>(f: () => Promise<A>) =>
      Effect.tryPromise(f).pipe(
        Effect.catch(({ cause }) =>
          (cause instanceof Errors.PaymentError
            ? Effect.void
            : Effect.logWarning("effect-mppx: payment verification failed", cause)
          ).pipe(Effect.andThen(paymentRequired(reason(cause))))
        )
      )
    const broadcast = call(() => mppx.broadcastCredential(credential, verifyOptions))

    const parsed = yield* Effect.try({
      try: () => Credential.deserialize(credential),
      catch: () => "Malformed payment credential"
    }).pipe(Effect.catch(paymentRequired))
    const validates = methods
      .filter((method) => method.name === parsed.challenge.method && method.intent === parsed.challenge.intent)
      .every((method) => method.validate !== undefined)

    if (!validates) {
      const receipt = yield* broadcast
      return { settle: (response) => Effect.succeed(withReceipt(response, receipt)) } satisfies Authorized
    }
    yield* call(() => mppx.validateCredential(credential, verifyOptions))
    return {
      settle: (response) => Effect.map(broadcast, (receipt) => withReceipt(response, receipt))
    } satisfies Authorized
  })

  return { mppx, authorize }
})

/** An mppx payment server (HTTP transport). */
export class Mpp extends Context.Service<
  Mpp,
  {
    /** The underlying mppx server. */
    readonly mppx: Mppx.Mppx
    /**
     * Validates the request's payment credential for `price` (no side effects). Settle-after-success: run the work,
     * then `settle` the response only if it succeeded; settlement failure is a `PaymentRequired`.
     */
    readonly authorize: (
      price: ChargeOptions,
      options?: { readonly scope?: string | undefined }
    ) => Effect.Effect<Authorized, PaymentRequired, HttpServerRequest.HttpServerRequest>
  }
>()("effect-mppx/Mpp") {
  static readonly layer = (options: MppOptions): Layer.Layer<Mpp, Config.ConfigError> =>
    Layer.effect(Mpp, make(options))
}
