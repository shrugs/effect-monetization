import { Array, Context, Data, Effect, Layer, Option, Schema } from "effect"

export type Json = Schema.Json

export type JsonObject = Schema.JsonObject

const JsonObjectText = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

const UnknownText = Schema.fromJsonString(Schema.Unknown)

/** `value` as plain JSON: payment SDKs leave `undefined` fields in, which MCP's encoder refuses. */
export const plain = <A>(value: A): Effect.Effect<JsonObject> =>
  Schema.encodeEffect(UnknownText)(value).pipe(Effect.flatMap(Schema.decodeEffect(JsonObjectText)), Effect.orDie)

/** What a call costs, in US dollars (`amount: "0.002"`). Each rail charges it in its own dollar stablecoin. */
export interface Price {
  readonly amount: string
  readonly description?: string | undefined
  /** The merchant's id for what is bought (an order, a quote), bound into the payment where the rail can. */
  readonly externalId?: string | undefined
  /** ISO 8601 time after which the offer is no longer honoured, where the rail can bind one. */
  readonly expires?: string | undefined
  readonly meta?: Readonly<Record<string, string>> | undefined
}

/** Where a call's payment travels: HTTP headers, or the `_meta` of an MCP tool call. */
export type Carrier = Data.TaggedEnum<{
  Http: { readonly method: string; readonly url: URL; readonly headers: Headers }
  /** `host` is the MCP server's hostname. */
  Mcp: { readonly tool: string; readonly meta: JsonObject; readonly host: string }
}>

export const Carrier = Data.taggedEnum<Carrier>()

/** One rail's part of a payment challenge: HTTP response headers, and fields of the 402's data. */
export interface Offer {
  readonly headers: Readonly<Record<string, string>>
  readonly data: JsonObject
}

/** A settled payment. `headers` (over HTTP) or `meta` (an MCP result's `_meta`) carry the rail's receipt to the payer. */
export interface Receipt {
  readonly rail: string
  /** The payment's id on the rail: a transaction hash. */
  readonly reference: string
  /** The paying address, when the rail names one. */
  readonly payer: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly meta: JsonObject
}

/** A rail turned a credential down; `reason` is for the payer. */
export class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()("Refused", {
  reason: Schema.String
}) {}

/** A payment protocol. Rails register with `Monetization`; each reads only its own credential off a carrier. */
export interface Rail {
  readonly name: string
  /** This rail's challenge for `price`; `reason` says why a credential was just refused. */
  readonly offer: (price: Price, carrier: Carrier, reason: string) => Effect.Effect<Offer>
  /** Takes the payment the carrier's credential makes; `None` when it carries none for this rail. */
  readonly settle: (price: Price, carrier: Carrier) => Effect.Effect<Option.Option<Receipt>, Refused>
}

/** Pay with one of the offers and retry. `headers` and `data` merge every open rail's challenge. */
export class PaymentRequired extends Schema.TaggedError<PaymentRequired, { readonly brand: unique symbol }>()(
  "PaymentRequired",
  {
    message: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    data: Schema.Record(Schema.String, Schema.Json)
  },
  { httpApiStatus: 402 }
) {}

/** The payment taken for the current call, for its handler to read. */
export class Paid extends Context.Service<Paid, Receipt>()("effect-monetization/Monetization/Paid") {}

const make = Effect.sync(() => {
  const rails = Array.empty<Rail>()

  const required = Effect.fnUntraced(function* (price: Price, carrier: Carrier, reason: Option.Option<string>) {
    const message = Option.getOrElse(reason, () => "Payment required")

    const offers = yield* Effect.forEach(rails, (rail) => rail.offer(price, carrier, message), {
      concurrency: "unbounded"
    })

    return PaymentRequired.make({
      message,
      headers: Object.assign({}, ...Array.map(offers, (offer) => offer.headers)),
      data: Object.assign({}, ...Array.map(offers, (offer) => offer.data))
    })
  })

  const refuse = (price: Price, carrier: Carrier) => (refused: Refused) =>
    Effect.flatMap(required(price, carrier, Option.some(refused.reason)), Effect.fail)

  const pay = Effect.fn("Monetization.pay")(function* (price: Price, carrier: Carrier) {
    for (const rail of rails) {
      // Uninterruptible: once started, the payment may land, so a client disconnect must not abandon it.
      const receipt = yield* rail
        .settle(price, carrier)
        .pipe(Effect.catch(refuse(price, carrier)), Effect.uninterruptible)

      if (Option.isSome(receipt)) return receipt.value
    }

    return yield* Effect.flatMap(required(price, carrier, Option.none()), Effect.fail)
  })

  return {
    register: (rail: Rail) => Effect.sync(() => void rails.push(rail)),
    pay
  }
})

/**
 * The payment rails an app accepts. Provide it once, with a layer per rail (`Mpp.layer`, `X402.layer`): a call can
 * then be paid over any of them, and an unpaid call is answered with every rail's challenge at once.
 */
export class Monetization extends Context.Service<
  Monetization,
  {
    /** Opens a rail. Rails are offered, and their credentials read, in the order they registered. */
    readonly register: (rail: Rail) => Effect.Effect<void>
    /**
     * Takes the payment the carrier's credential makes for `price`, before the work it pays for. No credential, or
     * one a rail refuses, is a `PaymentRequired` with fresh challenges. A failure that isn't the payer's (an RPC
     * error, a bug) is a defect.
     */
    readonly pay: (price: Price, carrier: Carrier) => Effect.Effect<Receipt, PaymentRequired>
  }
>()("effect-monetization/Monetization") {
  static readonly make = make

  static readonly layer = Layer.effect(this, this.make)
}
