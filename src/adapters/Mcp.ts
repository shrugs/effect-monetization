import { Effect, Option, Schema } from "effect"
import { McpSchema, McpServer } from "effect/ai"

import { Carrier, Monetization, Paid, type Price } from "../Monetization.ts"

/**
 * JSON-RPC error 402, which both protocols' MCP transports answer an unpaid call with. Its data merges every open
 * rail's challenge: x402's PaymentRequired (`x402Version`, `resource`, `accepts`) and MPP's `challenges`.
 */
export class McpPaymentRequired extends Schema.Error<McpPaymentRequired, { readonly brand: unique symbol }>(
  "McpPaymentRequired"
)({
  ...McpSchema.McpErrorBase.fields,
  code: Schema.tag(402)
}) {}

/**
 * MCP middleware that charges the tool calls it wraps. `price` is worked out from the call (`payload` holds its
 * parameters); `None` charges nothing and runs the handler, which is how a call that shouldn't be paid for (bad
 * arguments, something already bought) gets its own answer. An unpaid call fails with JSON-RPC 402. A paid one is
 * settled before the handler runs, which reads the payment as `Paid` and puts the receipt's `meta` in its result's
 * `_meta`.
 */
export const paywall = (price: (call: McpServer.MiddlewareOptions) => Effect.Effect<Option.Option<Price>>) =>
  McpServer.middleware()(
    Effect.gen(function* () {
      const monetization = yield* Monetization

      return (effect, call) =>
        Effect.gen(function* () {
          if (call.method !== "tools/call") return yield* effect
          const asked = yield* price(call)

          if (Option.isNone(asked)) return yield* effect

          const carrier = Carrier.Mcp({
            tool: call.target,
            meta: call.requestContext.requestMetadata ?? {},
            host: call.headers.host ?? "localhost"
          })

          const receipt = yield* Effect.mapError(monetization.pay(asked.value, carrier), (error) =>
            McpPaymentRequired.make({ code: 402, message: error.message, data: error.data })
          )

          return yield* Effect.provideService(effect, Paid, receipt)
        })
    })
  )
