import { Context, Effect, Layer } from "effect"
import { HttpApiMiddleware } from "effect/http-api"

import { Charge, Mpp, PaymentRequiredResponse } from "./Mpp.ts"

/**
 * Charges every endpoint annotated with `Charge`; others pass through. The credential is validated before the handler
 * runs and settled only when the handler returns a 2xx response, so failed requests cost nothing. If settlement is
 * rejected, the result is dropped and the client gets a `PaymentRequired`; any other failure is a 5xx. An endpoint
 * with `settle: "before"` is settled before its handler runs and stays paid if the handler fails; every response to it carries the receipt.
 */
export class Payment extends HttpApiMiddleware.Service<Payment>()("effect-mppx/Payment", {
  error: PaymentRequiredResponse
}) {
  static readonly make = Effect.gen(function* () {
    const mpp = yield* Mpp

    return Payment.of((httpEffect, { endpoint }) => {
      const price = Context.getOrUndefined(endpoint.annotations, Charge)

      if (price === undefined) return httpEffect

      return Effect.gen(function* () {
        const authorized = yield* mpp.authorize(price, { scope: `${endpoint.method} ${endpoint.path}` })
        const response = yield* httpEffect

        return response.status >= 200 && response.status < 300 ? yield* authorized.settle(response) : response
      })
    })
  })

  static readonly layer = Layer.effect(this, this.make)
}
