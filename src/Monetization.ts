import { Array, Context, Data, Effect, Layer, Option, Order, Record, Schema, type Scope } from "effect"

export type JsonObject = Schema.JsonObject

const JsonObjectText = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

const UnknownText = Schema.fromJsonString(Schema.Unknown)

/** `value` as plain JSON: payment SDKs leave `undefined` fields in, which MCP's encoder refuses. */
const plain = <A>(value: A): Effect.Effect<JsonObject> =>
  Schema.encodeEffect(UnknownText)(value).pipe(Effect.flatMap(Schema.decodeEffect(JsonObjectText)), Effect.orDie)

/** What a call costs, in US dollars (`amount: "0.002"`). Each rail charges it in its own dollar stablecoin. */
export interface Price<Key extends string = string> {
  readonly amount: string
  readonly description?: string | undefined
  /**
   * MPP payment methods charged their own amount, by mppx's `"<name>/<intent>"` (`{ "stripe/charge": { amount:
   * "51.45" } }`). Every other method, and x402, is charged `amount`; a method the rail doesn't have is ignored, so
   * `Key` (`Mpp.MethodKey`) is what catches a misspelt one.
   */
  readonly methods?:
    Readonly<Partial<Record<Key, { readonly amount: string; readonly description?: string | undefined }>>> | undefined
  /** The merchant's id for what is bought (an order, a quote), bound into the payment where the rail can. */
  readonly externalId?: string | undefined
  /** ISO 8601 time after which the offer is no longer honoured, where the rail can bind one. */
  readonly expires?: string | undefined
  readonly meta?: Readonly<Record<string, string>> | undefined
}

/** Where a call's payment travels: HTTP headers, or the `_meta` of an MCP tool call. */
export type Carrier = Data.TaggedEnum<{
  Http: { readonly method: string; readonly url: URL; readonly headers: Headers }
  /** `meta` is the call's `_meta` as it was sent; `host` is the MCP server's hostname. */
  Mcp: { readonly tool: string; readonly meta: Readonly<Record<string, unknown>>; readonly host: string }
}>

export const Carrier = Data.taggedEnum<Carrier>()

/**
 * One rail's part of a payment challenge: HTTP response headers, and fields of the 402's data. `data` can be what a
 * payment SDK returned: `Monetization` makes it plain JSON.
 */
export interface Offer {
  readonly headers: Readonly<Record<string, string>>
  readonly data: Readonly<Record<string, unknown>>
}

/** A settled payment. `headers` (over HTTP) or `meta` (an MCP result's `_meta`) carry the rail's receipt to the payer. */
export interface Receipt {
  readonly rail: string
  /** What paid on the rail: the name of mppx's payment method (`"tempo"`, `"stripe"`), and `"x402"` on x402. */
  readonly method: string
  /** The payment's id on the rail: a transaction hash, or the method's own id (a Stripe PaymentIntent). */
  readonly reference: string
  /** The paying address, when the rail names one. */
  readonly payer: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly meta: JsonObject
}

/** What a rail settled: a `Receipt` whose `meta` `Monetization` has yet to make plain JSON. */
export interface Settlement extends Omit<Receipt, "meta"> {
  readonly meta: Readonly<Record<string, unknown>>
}

/** A rail turned a credential down; `reason` is for the payer. */
export class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()("Refused", {
  reason: Schema.String
}) {}

/** A credential a rail has checked and not yet taken: nothing is charged until `settle` runs. */
export interface Pending {
  /** Takes the payment. It can still be refused (a token spent elsewhere meanwhile, a card declined). */
  readonly settle: Effect.Effect<Settlement, Refused>
}

/** A payment protocol. Rails register with `Monetization`; each reads only its own credential off a carrier. */
export interface Rail {
  /** Orders the rails: they are offered, and their credentials read, by name. */
  readonly name: string
  /** This rail's challenge for `price`; `reason` says why a credential was just refused. */
  readonly offer: (price: Price, carrier: Carrier, reason: string) => Effect.Effect<Offer>
  /**
   * Checks the carrier's credential without taking the payment or changing any payment state; `None` when it
   * carries none for this rail.
   */
  readonly verify: (price: Price, carrier: Carrier) => Effect.Effect<Option.Option<Pending>, Refused>
  /** Takes the payment the carrier's credential makes, in one step; `None` when it carries none for this rail. */
  readonly settle: (price: Price, carrier: Carrier) => Effect.Effect<Option.Option<Settlement>, Refused>
}

/**
 * Pay with one of the offers and retry. `headers` and `data` merge every open rail's challenge; `refusedBy` names
 * the rail that turned a carried credential down, for the reason in `message`, and is `null` when none was carried.
 */
export class PaymentRequired extends Schema.TaggedError<PaymentRequired, { readonly brand: unique symbol }>()(
  "PaymentRequired",
  {
    message: Schema.String,
    refusedBy: Schema.NullOr(Schema.String),
    headers: Schema.Record(Schema.String, Schema.String),
    data: Schema.Record(Schema.String, Schema.Json)
  },
  { httpApiStatus: 402 }
) {}

/** The payment taken for the current call, for its handler to read. */
export class Paid extends Context.Service<Paid, Receipt>()("effect-monetization/Monetization/Paid") {}

/** A payment verified and not yet taken. Until `settle` runs, nothing is charged on any rail. */
export interface Verification {
  /** The rail whose credential was verified. */
  readonly rail: string
  /**
   * Takes the payment, once: running it again answers the same receipt. A rail that refuses it now fails it with a
   * `PaymentRequired` with fresh challenges, as an unpaid call is.
   */
  readonly settle: Effect.Effect<Receipt, PaymentRequired>
}

/** The verified, unsettled payment of a call charged with `settleAfter`, for its handler to settle once its work succeeds. */
export class Verified extends Context.Service<Verified, Verification>()("effect-monetization/Monetization/Verified") {}

const byName = Order.mapInput(Order.String, (rail: Rail) => rail.name)

/** The rails' records as one. A key two rails set is an error, logged; the later rail's value is kept. */
const merged = Effect.fnUntraced(function* <A>(what: string, records: ReadonlyArray<Readonly<Record<string, A>>>) {
  const keys = Array.flatMap(records, Record.keys)
  const shared = Array.dedupe(Array.filter(keys, (key, index) => keys.indexOf(key) !== index))

  if (shared.length > 0) {
    yield* Effect.logError(`effect-monetization: two rails set the same ${what}`).pipe(
      Effect.annotateLogs({ keys: shared })
    )
  }

  return Array.reduce(records, Record.empty<string, A>(), (all, record) => ({ ...all, ...record }))
})

const carried = (settlement: Settlement) =>
  Effect.map(plain(settlement.meta), (meta): Receipt => ({ ...settlement, meta }))

const make = Effect.sync(() => {
  // Kept by name, so which rail goes first doesn't depend on the order their layers were built in.
  let rails = Array.empty<Rail>()

  /** Fails with every rail's challenge; `refusal` says which rail just refused a credential, and why. */
  const required = Effect.fnUntraced(function* (
    price: Price,
    carrier: Carrier,
    refusal?: { readonly rail: string; readonly reason: string }
  ) {
    const message = refusal?.reason ?? "Payment required"

    const offers = yield* Effect.forEach(rails, (rail) => rail.offer(price, carrier, message), {
      concurrency: "unbounded"
    })

    const headers = yield* merged(
      "challenge header",
      Array.map(offers, (offer) => offer.headers)
    )

    const data = yield* merged(
      "challenge data key",
      Array.map(offers, (offer) => offer.data)
    )

    return yield* PaymentRequired.make({ message, refusedBy: refusal?.rail ?? null, headers, data: yield* plain(data) })
  })

  const verify = Effect.fn("Monetization.verify")(function* (price: Price, carrier: Carrier) {
    for (const rail of rails) {
      const refusedBy = (refused: Refused) => required(price, carrier, { rail: rail.name, reason: refused.reason })
      const pending = yield* Effect.catch(rail.verify(price, carrier), refusedBy)

      if (Option.isSome(pending)) {
        const settle = pending.value.settle.pipe(
          Effect.catch(refusedBy),
          Effect.flatMap(carried),
          // Once started, the payment may land, so a client disconnect must not abandon it.
          Effect.uninterruptible
        )

        return { rail: rail.name, settle: yield* Effect.cached(settle) } satisfies Verification
      }
    }

    return yield* required(price, carrier)
  })

  const pay = Effect.fn("Monetization.pay")(function* (price: Price, carrier: Carrier) {
    for (const rail of rails) {
      // Uninterruptible: once started, the payment may land, so a client disconnect must not abandon it.
      const settled = yield* rail.settle(price, carrier).pipe(
        Effect.catch((refused) => required(price, carrier, { rail: rail.name, reason: refused.reason })),
        Effect.uninterruptible
      )

      if (Option.isSome(settled)) return yield* carried(settled.value)
    }

    return yield* required(price, carrier)
  })

  return {
    register: (rail: Rail) =>
      Effect.sync(() => {
        rails = Array.sort(Array.append(rails, rail), byName)
      }),
    verify,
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
    /** Opens a rail. Rails are offered, and their credentials read, in the order of their names. */
    readonly register: (rail: Rail) => Effect.Effect<void>
    /**
     * Takes the payment the carrier's credential makes for `price`, before the work it pays for. No credential, or
     * one a rail refuses, is a `PaymentRequired` with fresh challenges. A failure that isn't the payer's (an RPC
     * error, a bug) is a defect.
     */
    readonly pay: (price: Price, carrier: Carrier) => Effect.Effect<Receipt, PaymentRequired>
    /**
     * Verifies the carrier's credential for `price` without taking the payment, for work that should be paid for only
     * if it succeeds: run the work, then `settle`. Fails as `pay` does; a verification never settled charges nothing.
     */
    readonly verify: (price: Price, carrier: Carrier) => Effect.Effect<Verification, PaymentRequired>
  }
>()("effect-monetization/Monetization") {
  static readonly make = make

  static readonly layer = Layer.effect(this, this.make)

  /** The layer that opens the rail `make` builds. */
  static readonly rail = <E, R>(
    make: Effect.Effect<Rail, E, R>
  ): Layer.Layer<never, E, Exclude<R, Scope.Scope> | Monetization> =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const monetization = yield* Monetization

        const rail = yield* make

        yield* monetization.register(rail)
      })
    )
}
