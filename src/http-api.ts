import { Context, Effect, Layer, Option, Schema } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiMiddleware, HttpApiSchema } from "effect/http-api"

import { Carrier, Monetization, Paid, PaymentRequired, type Price } from "./index.ts"
import { challengeOf, defined, privateCacheControl } from "./internal.ts"

/** Endpoint annotation that puts a price on it: `HttpApiEndpoint.post(...).annotate(Charge, { amount: "0.002" })`. */
export class Charge extends Context.Service<Charge, Price>()("effect-monetization/http-api/Charge") {}

/**
 * `PaymentRequired` as generated clients and OpenAPI see it; the error of `Payment`. A client decodes the two rails'
 * challenge headers named here; every rail's challenge is also in `data`.
 */
export const PaymentRequiredResponse = PaymentRequired.pipe(
  HttpApiSchema.encodeToWithHeaders(
    {
      body: Schema.Struct({
        message: Schema.String,
        refusedBy: Schema.NullOr(Schema.String),
        data: Schema.Record(Schema.String, Schema.Json)
      }).annotate({ httpApiStatus: 402 }),
      headers: {
        "www-authenticate": Schema.optionalKey(Schema.String),
        "payment-required": Schema.optionalKey(Schema.String)
      }
    },
    {
      decode: ({ body, headers }) => PaymentRequired.make({ ...body, headers: defined(headers) }),
      encode: (error) => ({
        body: challengeOf(error).body,
        headers: defined({
          "www-authenticate": error.headers["www-authenticate"],
          "payment-required": error.headers["payment-required"]
        })
      })
    }
  )
)

/**
 * Charges every endpoint annotated with `Charge`; others pass through. The payment is taken before the handler runs,
 * which reads it as `Paid`, so the client pays even if the handler then fails; every response, a failure included,
 * carries the receipt. Without a valid credential the handler doesn't run and the client gets a `PaymentRequired`;
 * any other payment failure is a 5xx.
 */
export class Payment extends HttpApiMiddleware.Service<Payment>()("effect-monetization/http-api/Payment", {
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

        return yield* Effect.matchEffect(monetization.pay(price, carrier), {
          // The 402 itself, with every rail's challenge header.
          onFailure: (error) => {
            const { body, init } = challengeOf(error)

            return Effect.succeed(HttpServerResponse.jsonUnsafe(body, init))
          },
          // The payment is taken, so whatever is answered carries the receipt, a failure included.
          onSuccess: (receipt) =>
            Effect.andThen(
              HttpEffect.appendPreResponseHandler((_, response) =>
                response.pipe(
                  HttpServerResponse.setHeaders({
                    ...receipt.headers,
                    "cache-control": privateCacheControl(response.headers["cache-control"])
                  }),
                  Effect.succeed
                )
              ),
              Effect.provideService(httpEffect, Paid, receipt)
            )
        })
      })
    })
  })

  static readonly layer = Layer.effect(this, this.make)
}
