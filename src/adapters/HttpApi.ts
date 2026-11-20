import { Context, Effect, Layer, Option, Record, Schema } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiMiddleware, HttpApiSchema } from "effect/http-api"

import { Carrier, Monetization, Paid, PaymentRequired, type Price, type Receipt } from "../Monetization.ts"

/** Endpoint annotation that puts a price on it: `HttpApiEndpoint.post(...).annotate(Charge, { amount: "0.002" })`. */
export class Charge extends Context.Service<Charge, Price>()("effect-monetization/adapters/HttpApi/Charge") {}

const defined = (headers: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Record.filter(headers, (value) => value !== undefined)

/** `PaymentRequired` as a 402 with each rail's challenge header; the error of `Payment`. */
export const PaymentRequiredResponse = PaymentRequired.pipe(
  HttpApiSchema.encodeToWithHeaders(
    {
      body: Schema.Struct({
        message: Schema.String,
        data: Schema.Record(Schema.String, Schema.Json)
      }).annotate({ httpApiStatus: 402 }),
      headers: {
        "www-authenticate": Schema.optionalKey(Schema.String),
        "payment-required": Schema.optionalKey(Schema.String)
      }
    },
    {
      decode: ({ body, headers }) =>
        PaymentRequired.make({ message: body.message, data: body.data, headers: defined(headers) }),
      encode: (error) => ({
        body: { message: error.message, data: error.data },
        headers: defined({
          "www-authenticate": error.headers["www-authenticate"],
          "payment-required": error.headers["payment-required"]
        })
      })
    }
  )
)

const stamp = (response: HttpServerResponse.HttpServerResponse, receipt: Receipt) => {
  const cacheControl = response.headers["cache-control"]

  return HttpServerResponse.setHeaders(response, {
    ...receipt.headers,
    // Receipts are per client.
    "cache-control":
      cacheControl === undefined
        ? "private"
        : /\bprivate\b/i.test(cacheControl)
          ? cacheControl
          : `${cacheControl}, private`
  })
}

/**
 * Charges every endpoint annotated with `Charge`; others pass through. The payment is taken before the handler runs,
 * which reads it as `Paid`, so the client pays even if the handler then fails; every response, a failure included,
 * carries the receipt. Without a valid credential the handler doesn't run and the client gets a `PaymentRequired`;
 * any other payment failure is a 5xx.
 */
export class Payment extends HttpApiMiddleware.Service<Payment>()("effect-monetization/adapters/HttpApi/Payment", {
  error: PaymentRequiredResponse
}) {
  static readonly make = Effect.gen(function* () {
    const monetization = yield* Monetization

    return Payment.of((httpEffect, { endpoint }) => {
      const price = Context.getOrUndefined(endpoint.annotations, Charge)

      if (price === undefined) return httpEffect

      return Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest

        const url =
          request.source instanceof Request
            ? new URL(request.source.url)
            : Option.getOrThrow(HttpServerRequest.toURL(request))

        const carrier = Carrier.Http({ method: request.method, url, headers: new Headers(request.headers) })

        const receipt = yield* monetization.pay(price, carrier)

        // The payment is taken, so whatever is answered carries the receipt, a failure included.
        yield* HttpEffect.appendPreResponseHandler((_, response) => Effect.succeed(stamp(response, receipt)))

        return yield* Effect.provideService(httpEffect, Paid, receipt)
      })
    })
  })

  static readonly layer = Layer.effect(this, this.make)
}
