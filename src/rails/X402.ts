import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http"
import { type FacilitatorConfig, HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server"
import type { Network, PaymentPayload } from "@x402/core/types"
import { ExactEvmScheme } from "@x402/evm/exact/server"
import { Cause, Clock, Duration, Effect, type Layer, Option, Ref, Schema, String as Str } from "effect"

import { Carrier, Monetization, type Offer, type Price, type Rail, Refused } from "../Monetization.ts"

export interface X402Options {
  /** The address paid. */
  readonly recipient: string
  /** The EVM chain, as CAIP-2: `"eip155:8453"` (Base), `"eip155:84532"` (Base Sepolia). */
  readonly network: Network
  /** The facilitator that verifies and settles: `{ url }`, with `createAuthHeaders` where it needs credentials. */
  readonly facilitator: FacilitatorConfig
  /** How long a signed payment stays valid; 300 by default. */
  readonly maxTimeoutSeconds?: number | undefined
}

export const PAYMENT_META = "x402/payment"

export const RESPONSE_META = "x402/payment-response"

/** Where a paid resource is, and what it is. */
const ResourceInfo = Schema.Struct({
  url: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  mimeType: Schema.optionalKey(Schema.String),
  serviceName: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  iconUrl: Schema.optionalKey(Schema.String)
})

/** The offer a payer took: one of a challenge's `accepts`. */
const PaymentRequirements = Schema.Struct({
  scheme: Schema.NonEmptyString,
  /** CAIP-2: `eip155:8453`. */
  network: Schema.TemplateLiteral([Schema.String, ":", Schema.String]),
  asset: Schema.NonEmptyString,
  /** In the asset's base units. */
  amount: Schema.NonEmptyString,
  payTo: Schema.NonEmptyString,
  maxTimeoutSeconds: Schema.Finite.check(Schema.isGreaterThan(0)),
  extra: Schema.Record(Schema.String, Schema.Unknown)
})

/**
 * x402 v2's PaymentPayload, as `_meta["x402/payment"]` carries it. Only its shape is checked here: the scheme's
 * `payload` (the signature) and everything it commits to are the facilitator's to verify.
 */
const Payload = Schema.Struct({
  x402Version: Schema.Literal(2),
  resource: Schema.optionalKey(ResourceInfo),
  accepted: PaymentRequirements,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  extensions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

/** A facilitator's message can carry a whole contract trace; its start says what went wrong. */
const brief = (message: string) => Str.slice(0, 140)(Str.replace(/\s+/g, " ")(message))

/** A facilitator call. Its failure isn't the payer's, so it is logged and is a defect. */
const call = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
    Effect.tapError((error) => Effect.logError("effect-monetization: x402 facilitator call failed", error.cause)),
    Effect.orDie
  )

const make = Effect.fnUntraced(function* (options: X402Options) {
  const start = Effect.suspend(() => {
    const server = new x402ResourceServer(new HTTPFacilitatorClient(options.facilitator)).register(
      options.network,
      new ExactEvmScheme()
    )

    // Reads what the facilitator supports.
    return Effect.as(
      call(() => server.initialize()),
      server
    )
  })

  const cache = yield* Ref.make(Option.none<{ readonly server: x402ResourceServer; readonly until: number }>())

  // Started by the call that needs it, in its own request: on workerd a fetch only resolves for the request that made
  // it, so a start begun with the layer, or in another request, can leave this one waiting forever. Only a finished
  // start is shared, for a day; until one finishes, each call starts its own, and a failed start isn't kept.
  const started = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cached = yield* Ref.get(cache)

    if (Option.isSome(cached) && cached.value.until > now) return cached.value.server
    const server = yield* start

    yield* Ref.set(cache, Option.some({ server, until: now + Duration.toMillis(Duration.days(1)) }))

    return server
  })

  const requirements = (server: x402ResourceServer, price: Price) =>
    call(() =>
      server.buildPaymentRequirements({
        scheme: "exact",
        payTo: options.recipient,
        price: `$${price.amount}`,
        network: options.network,
        maxTimeoutSeconds: options.maxTimeoutSeconds ?? 300
      })
    )

  const resourceUrl = Carrier.$match({ Http: ({ url }) => url.href, Mcp: ({ tool }) => `mcp://tool/${tool}` })

  const offer = Effect.fn("X402.offer")(function* (price: Price, carrier: Carrier, reason: string) {
    const server = yield* started
    const accepts = yield* requirements(server, price)

    const required = yield* call(() =>
      server.createPaymentRequiredResponse(
        accepts,
        { url: resourceUrl(carrier), description: price.description ?? "", mimeType: "application/json" },
        reason
      )
    )

    // Over MCP it sits under `x402`, beside MPP's challenges, as x402's MCP client reads a -32042 error's data.
    return Carrier.$match(carrier, {
      Http: (): Offer => ({ headers: { "payment-required": encodePaymentRequiredHeader(required) }, data: required }),
      Mcp: (): Offer => ({ headers: {}, data: { x402: required } })
    })
  })

  /** The carrier's payment payload, or `None`. */
  const payloadOf = Carrier.$match({
    Http: ({ headers }) => {
      const signature = headers.get("payment-signature")

      return signature === null
        ? Effect.succeed(Option.none<PaymentPayload>())
        : Effect.try({
            try: () => Option.some(decodePaymentSignatureHeader(signature)),
            catch: () => Refused.make({ reason: "x402: the PAYMENT-SIGNATURE header is malformed." })
          })
    },
    Mcp: ({ meta }) =>
      meta[PAYMENT_META] === undefined
        ? Effect.succeed(Option.none<PaymentPayload>())
        : Effect.mapBoth(Schema.decodeUnknownEffect(Payload)(meta[PAYMENT_META]), {
            onSuccess: (payload): Option.Option<PaymentPayload> => Option.some(payload),
            onFailure: () => Refused.make({ reason: "x402: the payment payload is malformed." })
          })
  })

  const settle = Effect.fn("X402.settle")(function* (price: Price, carrier: Carrier) {
    const carried = yield* payloadOf(carrier)

    if (Option.isNone(carried)) return Option.none()
    const payload = carried.value
    const server = yield* started
    const accepts = yield* requirements(server, price)
    const matched = server.findMatchingRequirements(accepts, payload)

    if (matched === undefined) {
      return yield* Refused.make({ reason: "x402: the payment doesn't match this price or recipient." })
    }

    const verified = yield* call(() => server.verifyPayment(payload, matched))

    if (!verified.isValid) {
      return yield* Refused.make({
        reason: `x402: ${brief(verified.invalidMessage ?? verified.invalidReason ?? "invalid")}`
      })
    }

    const settled = yield* call(() => server.settlePayment(payload, matched))

    if (!settled.success) {
      return yield* Refused.make({
        reason: `x402: ${brief(settled.errorMessage ?? settled.errorReason ?? "not settled")}`
      })
    }

    return Option.some({
      rail: "x402",
      reference: settled.transaction,
      payer: settled.payer ?? verified.payer ?? null,
      headers: { "payment-response": encodePaymentResponseHeader(settled) },
      meta: { [RESPONSE_META]: settled }
    })
  })

  return { name: "x402", offer, settle } satisfies Rail
})

/**
 * Opens the x402 rail (https://x402.org): USDC on an EVM chain by the `exact` scheme, verified and settled by a
 * facilitator. Over HTTP the challenge is the `PAYMENT-REQUIRED` header (and the 402's body), the credential
 * `PAYMENT-SIGNATURE` and the receipt `PAYMENT-RESPONSE`; over MCP they are the payment error's `data.x402`,
 * `_meta["x402/payment"]` and `_meta["x402/payment-response"]`. A price's `externalId`, `expires` and `meta` aren't bound into the payment.
 */
export const layer = (options: X402Options): Layer.Layer<never, never, Monetization> => Monetization.rail(make(options))
