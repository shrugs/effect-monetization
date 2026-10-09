import { Context, Effect, Layer } from "effect"
import { HttpApiMiddleware } from "effect/http-api"
import { Charge, Mpp, PaymentRequiredResponse } from "./Mpp.ts"

/**
 * Charges every endpoint annotated with `Charge`; others pass through. The credential is validated before the handler
 * runs and settled only when the handler returns a 2xx response, so failed requests cost nothing. If settlement fails,
 * the result is dropped and the client gets a `PaymentRequired`.
 */
export class Payment extends HttpApiMiddleware.Service<Payment>()("effect-mppx/Payment", {
  error: PaymentRequiredResponse
}) {
  static readonly layer = Layer.effect(
    Payment,
    Effect.gen(function* () {
      const mpp = yield* Mpp
      return (httpEffect, { endpoint }) => {
        const price = Context.getOrUndefined(endpoint.annotations, Charge)
        if (price === undefined) return httpEffect
        return Effect.gen(function* () {
          const authorized = yield* mpp.authorize(price, { scope: `${endpoint.method} ${endpoint.path}` })
          const response = yield* httpEffect
          return response.status >= 200 && response.status < 300 ? yield* authorized.settle(response) : response
        })
      }
    })
  )
}
