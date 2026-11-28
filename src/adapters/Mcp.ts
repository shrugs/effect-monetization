import { Effect, Option, Schema } from "effect"
import { McpSchema, McpServer } from "effect/ai"

import { Carrier, Monetization, Paid, type PaymentRequired, type Price, Verified } from "../Monetization.ts"

const JsonText = Schema.fromJsonString(Schema.Json)

/**
 * The JSON-RPC error an unpaid call fails with: -32042, or -32043 when its MPP credential was refused, as MPP's MCP
 * transport has it. Its data carries every open rail's challenge, as mppx's MPP-and-x402 server sends it and both
 * protocols' MCP clients pay it: `{ httpStatus: 402, challenges, x402 }`, with MPP's challenges and x402's
 * PaymentRequired.
 */
export class McpPaymentRequired extends Schema.Error<McpPaymentRequired, { readonly brand: unique symbol }>(
  "McpPaymentRequired"
)({
  ...McpSchema.McpErrorBase.fields,
  code: Schema.Literals([-32042, -32043])
}) {}

/**
 * The answer to a call whose x402 payment was refused, as `@x402/mcp` (and so mppx) sends it, x402's MCP transport
 * spec has it, and x402's client reads it: a tool result with `isError`, carrying x402's PaymentRequired, with the
 * reason in its `error`, as `structuredContent` and as JSON text.
 */
const x402Refusal = Effect.fnUntraced(function* (required: Schema.Json) {
  const text = yield* Effect.orDie(Schema.encodeEffect(JsonText)(required))

  return McpSchema.CallToolResult.make({
    isError: true,
    structuredContent: required,
    content: [{ type: "text", text }]
  })
})

/** How a call that didn't pay is answered: x402's refusal as a tool result, anything else as `McpPaymentRequired`. */
const unpaid = Effect.fnUntraced(function* (error: PaymentRequired) {
  const x402 = error.data["x402"]

  if (error.refusedBy === "x402" && x402 !== undefined) {
    const result = yield* x402Refusal(x402)

    // SAFETY: a middleware's result is opaque only so it can't be read or swapped by accident; McpServer answers a
    // tools/call with whatever CallToolResult its middleware succeeds with, which is the answer x402 asks for here.
    return result as never
  }

  return yield* McpPaymentRequired.make({
    code: error.refusedBy === null ? -32042 : -32043,
    message: error.message,
    data: { httpStatus: 402, ...error.data }
  })
})

/** Whether a `settleAfter` handler settled its payment, or the rail refused it. */
interface Settling {
  settled: boolean
  refused: PaymentRequired | undefined
}

/** Options of `paywall`. */
export interface PaywallOptions {
  /**
   * Settle only after the work: the payment is verified before the handler runs, which reads it as `Verified` and runs
   * its `settle` once its work has succeeded, putting the receipt's `meta` in its result's `_meta`. A handler that
   * answers `isError` without settling charges nothing; one that answers otherwise without settling is a defect. A
   * `settle` the rail refuses answers the call as an unpaid one, whatever the handler then does.
   */
  readonly settleAfter?: boolean | undefined
}

/**
 * MCP middleware that charges the tool calls it wraps. `price` is worked out from the call (`payload` holds its
 * parameters); `None` charges nothing and runs the handler, which is how a call that shouldn't be paid for (bad
 * arguments, something already bought) gets its own answer. An unpaid call fails with `McpPaymentRequired`, and one
 * whose x402 payment was refused is answered with x402's `isError` result. A paid one is settled before the handler
 * runs, which reads the payment as `Paid` and puts the receipt's `meta` in its result's `_meta`; with `settleAfter`,
 * it is settled by the handler once its work succeeds.
 */
export const paywall = (
  price: (call: McpServer.MiddlewareOptions) => Effect.Effect<Option.Option<Price>>,
  options: PaywallOptions = {}
) =>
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

          if (options.settleAfter !== true) {
            return yield* Effect.matchEffect(monetization.pay(asked.value, carrier), {
              onSuccess: (receipt) => Effect.provideService(effect, Paid, receipt),
              onFailure: unpaid
            })
          }

          const verification = yield* Effect.catch(monetization.verify(asked.value, carrier), unpaid)
          const state: Settling = { settled: false, refused: undefined }

          const settle = verification.settle.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                state.settled = true
              })
            ),
            Effect.tapError((error) =>
              Effect.sync(() => {
                state.refused = error
              })
            )
          )

          // Whether the handler answers or fails, a settle the rail refused answers the call as unpaid.
          const exit = yield* Effect.exit(Effect.provideService(effect, Verified, { ...verification, settle }))

          if (state.refused !== undefined) return yield* unpaid(state.refused)
          const result = yield* exit

          // SAFETY: the middleware's result is the handler's CallToolResult, opaque only so it isn't swapped by accident.
          if (!state.settled && (result as { readonly isError?: boolean }).isError !== true) {
            return yield* Effect.die(
              new Error(`effect-monetization: ${call.target} answered without settling its payment`)
            )
          }

          return result
        })
    })
  )
