import { Cause, Effect, type Layer, Option, Predicate, Record, Schema, SchemaGetter, String as Str } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

import { Carrier, Monetization, type Offer, type Pending, type Price, type Rail, Refused } from "../Monetization.ts"
import { ASSETS } from "./x402Assets.ts"

/** An EVM chain a dollar price can be charged on, as CAIP-2. */
export type Network = keyof typeof ASSETS

/** What a facilitator is asked to do. */
export type FacilitatorOperation = "verify" | "settle"

/** The service that verifies and settles payments: `POST {url}/verify` and `POST {url}/settle`. */
export interface Facilitator {
  readonly url: string
  /**
   * The headers of one call, for a facilitator that needs credentials. It runs per call, as a credential can be
   * signed for the one operation and expire in minutes (Coinbase CDP's JWT).
   */
  readonly headers?: ((operation: FacilitatorOperation) => Effect.Effect<Readonly<Record<string, string>>>) | undefined
}

export interface X402Options {
  /** The address paid. */
  readonly recipient: string
  /** The EVM chain, as CAIP-2: `"eip155:8453"` (Base), `"eip155:84532"` (Base Sepolia). */
  readonly network: Network
  /** The facilitator that verifies and settles. An unpaid call's challenge is made without it. */
  readonly facilitator: Facilitator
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
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  iconUrl: Schema.optionalKey(Schema.String)
})

/** One way to pay: a challenge offers them as `accepts`, and a payment names the one it took as `accepted`. */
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

interface PaymentRequirements extends Schema.Schema.Type<typeof PaymentRequirements> {}

const Extensions = Schema.Record(Schema.String, Schema.Unknown)

/** x402 v2's challenge: the `PAYMENT-REQUIRED` header, the 402's body, and an MCP payment error's `data.x402`. */
const PaymentRequired = Schema.Struct({
  x402Version: Schema.Literal(2),
  /** Why a payment is asked for: the reason the last one was refused, when one was. */
  error: Schema.optionalKey(Schema.String),
  resource: ResourceInfo,
  accepts: Schema.Array(PaymentRequirements),
  extensions: Schema.optionalKey(Extensions)
})

/**
 * x402 v2's PaymentPayload, as `PAYMENT-SIGNATURE` and `_meta["x402/payment"]` carry it. Only its shape is checked
 * here: the scheme's `payload` (the signature) and everything it commits to are the facilitator's to verify.
 */
const PaymentPayload = Schema.Struct({
  x402Version: Schema.Literal(2),
  resource: Schema.optionalKey(ResourceInfo),
  accepted: PaymentRequirements,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  extensions: Schema.optionalKey(Extensions)
})

interface PaymentPayload extends Schema.Schema.Type<typeof PaymentPayload> {}

/** A field a facilitator may leave out or send as `null`; either way it is absent once decoded. */
const absentOr = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema)).pipe(
    Schema.decodeTo(Schema.optionalKey(Schema.toType(schema)), {
      decode: SchemaGetter.transformOptional(Option.filter(Predicate.isNotNull)),
      encode: SchemaGetter.passthrough()
    })
  )

/** A facilitator's answer to `/verify`. */
const VerifyResponse = Schema.Struct({
  isValid: Schema.Boolean,
  invalidReason: absentOr(Schema.String),
  invalidMessage: absentOr(Schema.String),
  payer: absentOr(Schema.String)
})

/** A facilitator's answer to `/settle`, which is also the payer's receipt. */
const SettleResponse = Schema.Struct({
  success: Schema.Boolean,
  errorReason: absentOr(Schema.String),
  errorMessage: absentOr(Schema.String),
  payer: absentOr(Schema.String),
  /** The payment's transaction hash; empty when it didn't settle. */
  transaction: Schema.String,
  network: Schema.String,
  /** What was settled, in base units, by schemes that can settle less than was authorised. */
  amount: absentOr(Schema.String),
  extensions: absentOr(Extensions),
  extra: absentOr(Schema.Record(Schema.String, Schema.Unknown))
})

/** How x402's HTTP headers carry a value: its JSON, base64-encoded. */
const header = <S extends Schema.Top>(schema: S) =>
  Schema.StringFromBase64.pipe(Schema.decodeTo(Schema.fromJsonString(schema)))

const RequiredHeader = header(PaymentRequired)

const SignatureHeader = header(PaymentPayload)

const ResponseHeader = header(SettleResponse)

/**
 * A dollar amount (`"0.002"`) in a token's base units, by its digits: `"2000"` at 6 decimals. Digits past the
 * token's precision are dropped. An amount that isn't a plain decimal is the merchant's mistake, and a defect.
 */
const baseUnits = (amount: string, decimals: number) => {
  if (!/^\d+(\.\d+)?$/.test(amount)) return Effect.die(new Error(`x402: "${amount}" isn't a dollar amount`))
  const [whole, fraction = ""] = Str.split(amount, ".")
  const digits = whole + Str.slice(0, decimals)(Str.padEnd(decimals, "0")(fraction))

  return Effect.succeed(Str.replace(/^0+(?=\d)/, "")(digits))
}

/**
 * Whether a payment's `accepted` is the offer `required`: the same in every field, with at least the offer's
 * `extra`. These are `x402ResourceServer.findMatchingRequirements`' rules.
 */
const accepts = (required: PaymentRequirements, accepted: PaymentRequirements) =>
  required.scheme === accepted.scheme &&
  required.network === accepted.network &&
  required.asset === accepted.asset &&
  required.amount === accepted.amount &&
  required.payTo === accepted.payTo &&
  required.maxTimeoutSeconds === accepted.maxTimeoutSeconds &&
  Record.isSubrecord(required.extra, accepted.extra)

/** A facilitator's message can carry a whole contract trace; its start says what went wrong. */
const brief = (message: string) => Str.slice(0, 140)(Str.replace(/\s+/g, " ")(message))

const make = Effect.fnUntraced(function* (options: X402Options) {
  const client = yield* HttpClient.HttpClient
  const token = ASSETS[options.network]
  const facilitator = Str.replace(/\/+$/, "")(options.facilitator.url)

  /** Asks the facilitator. Its failure (not a payment it turns down) isn't the payer's, so it is logged and is a defect. */
  const ask = <S extends Schema.Top>(
    operation: FacilitatorOperation,
    answer: S,
    payload: PaymentPayload,
    requirements: PaymentRequirements
  ) =>
    Effect.gen(function* () {
      const headers = options.facilitator.headers === undefined ? {} : yield* options.facilitator.headers(operation)

      const response = yield* HttpClientRequest.post(`${facilitator}/${operation}`).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyJsonUnsafe({
          x402Version: payload.x402Version,
          paymentPayload: payload,
          paymentRequirements: requirements
        }),
        client.execute
      )

      if (response.status >= 200 && response.status < 300) {
        return yield* HttpClientResponse.schemaBodyJson(answer)(response)
      }

      const body = yield* response.text

      // A facilitator may turn a payment down with an error status and its usual answer as the body (Coinbase
      // CDP's does, with 400). Any other error body is the facilitator failing.
      return yield* Schema.decodeEffect(Schema.fromJsonString(answer))(body).pipe(
        Effect.mapError((cause) => new Cause.UnknownError({ status: response.status, body: brief(body), cause }))
      )
    }).pipe(
      // A settle that times out may still have landed.
      Effect.timeout("90 seconds"),
      Effect.tapError((error) => Effect.logError(`effect-monetization: x402 facilitator ${operation} failed`, error)),
      Effect.orDie,
      Effect.withSpan(`X402.${operation}`)
    )

  /** The one way to pay `price`: the network's token to the recipient, by the `exact` scheme. */
  const requirementsOf = (price: Price) =>
    Effect.map(baseUnits(price.amount, token.decimals), (amount): PaymentRequirements => ({
      scheme: "exact",
      network: options.network,
      asset: token.asset,
      amount,
      payTo: options.recipient,
      maxTimeoutSeconds: options.maxTimeoutSeconds ?? 300,
      extra: token.extra
    }))

  const resourceUrl = Carrier.$match({ Http: ({ url }) => url.href, Mcp: ({ tool }) => `mcp://tool/${tool}` })

  const offer = Effect.fn("X402.offer")(function* (price: Price, carrier: Carrier, reason: string) {
    const required = PaymentRequired.make({
      x402Version: 2,
      error: reason,
      resource: { url: resourceUrl(carrier), description: price.description ?? "", mimeType: "application/json" },
      accepts: [yield* requirementsOf(price)]
    })

    // Over MCP it sits under `x402`, beside MPP's challenges, as x402's MCP client reads a -32042 error's data.
    return yield* Carrier.$match(carrier, {
      Http: () =>
        Effect.map(Effect.orDie(Schema.encodeEffect(RequiredHeader)(required)), (encoded): Offer => ({
          headers: { "payment-required": encoded },
          data: required
        })),
      Mcp: () => Effect.succeed<Offer>({ headers: {}, data: { x402: required } })
    })
  })

  /** The carrier's payment payload, or `None`. */
  const payloadOf = Carrier.$match({
    Http: ({ headers }) => {
      const signature = headers.get("payment-signature")

      return signature === null
        ? Effect.succeed(Option.none<PaymentPayload>())
        : Effect.mapBoth(Schema.decodeEffect(SignatureHeader)(signature), {
            onSuccess: (payload): Option.Option<PaymentPayload> => Option.some(payload),
            onFailure: () => Refused.make({ reason: "x402: the PAYMENT-SIGNATURE header is malformed." })
          })
    },
    Mcp: ({ meta }) =>
      meta[PAYMENT_META] === undefined
        ? Effect.succeed(Option.none<PaymentPayload>())
        : Effect.mapBoth(Schema.decodeUnknownEffect(PaymentPayload)(meta[PAYMENT_META]), {
            onSuccess: (payload): Option.Option<PaymentPayload> => Option.some(payload),
            onFailure: () => Refused.make({ reason: "x402: the payment payload is malformed." })
          })
  })

  /** The facilitator's `/verify`; the payment is taken only by the `/settle` of the `Pending` it answers. */
  const verify = Effect.fn("X402.verify")(function* (price: Price, carrier: Carrier) {
    const carried = yield* payloadOf(carrier)

    if (Option.isNone(carried)) return Option.none<Pending>()
    const payload = carried.value
    const requirements = yield* requirementsOf(price)

    if (!accepts(requirements, payload.accepted)) {
      return yield* Refused.make({ reason: "x402: the payment doesn't match this price or recipient." })
    }

    const verified = yield* ask("verify", VerifyResponse, payload, requirements)

    if (!verified.isValid) {
      return yield* Refused.make({
        reason: `x402: ${brief(verified.invalidMessage ?? verified.invalidReason ?? "invalid")}`
      })
    }

    const settle = Effect.gen(function* () {
      const first = yield* ask("settle", SettleResponse, payload, requirements)

      // A payment that was broadcast and hasn't landed is asked after once more, as x402's server does: the
      // facilitator answers for that transaction, and doesn't send another.
      const pending = !first.success && first.errorReason === "settlement_pending" && first.transaction !== ""
      const settled = pending ? yield* ask("settle", SettleResponse, payload, requirements) : first

      if (!settled.success) {
        return yield* Refused.make({
          reason: `x402: ${brief(settled.errorMessage ?? settled.errorReason ?? "not settled")}`
        })
      }

      return {
        rail: "x402",
        method: "x402",
        reference: settled.transaction,
        payer: settled.payer ?? verified.payer ?? null,
        headers: { "payment-response": yield* Effect.orDie(Schema.encodeEffect(ResponseHeader)(settled)) },
        meta: { [RESPONSE_META]: settled }
      }
    }).pipe(Effect.withSpan("X402.settle"))

    return Option.some<Pending>({ settle })
  })

  const settle = (price: Price, carrier: Carrier) =>
    Effect.flatMap(
      verify(price, carrier),
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (pending) => Effect.asSome(pending.settle)
      })
    )

  return { name: "x402", offer, verify, settle } satisfies Rail
})

/**
 * Opens the x402 rail (https://x402.org): a network's dollar stablecoin (USDC on most) by the `exact` scheme,
 * verified and settled by a facilitator, which is asked over `HttpClient`. Over HTTP the challenge is the
 * `PAYMENT-REQUIRED` header (and the 402's body), the credential `PAYMENT-SIGNATURE` and the receipt
 * `PAYMENT-RESPONSE`; over MCP they are the payment error's `data.x402`, `_meta["x402/payment"]` and
 * `_meta["x402/payment-response"]`. A price's `externalId`, `expires` and `meta` aren't bound into the payment.
 */
export const layer = (options: X402Options): Layer.Layer<never, never, Monetization | HttpClient.HttpClient> =>
  Monetization.rail(make(options))
