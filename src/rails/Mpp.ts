import { Array, Cause, Config, Effect, type Layer, Option, Redacted, Schema, String as Str } from "effect"
import { Challenge, Credential, Errors, Mcp, Receipt } from "mppx"
import { Mppx, type Transport } from "mppx/server"

import {
  Carrier,
  Monetization,
  type Offer,
  OutcomeUnknown,
  type Pending,
  type Price,
  type Rail,
  Refused
} from "../index.ts"
import { decimalsOf, defined } from "../internal.ts"
import { chargeHandler, chargeRequest } from "./mppx.ts"

/** `Mppx.create` options; the secret key comes as a `Redacted` or a `Config` of one. */
export type MppOptions = Omit<Mppx.create.Config<Mppx.Methods, Transport.Http>, "secretKey" | "transport"> & {
  readonly secretKey: Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string>>
}

type KeyOf<Method> = Method extends {
  readonly name: infer Name extends string
  readonly intent: infer Intent extends string
}
  ? `${Name}/${Intent}`
  : never

/**
 * The keys `Price.methods` can have for `methods`, mppx's `"<name>/<intent>"` of each:
 * `Price<Mpp.MethodKey<typeof methods>>`.
 */
export type MethodKey<Methods extends Mppx.Methods> = KeyOf<
  Methods[number] extends infer Method ? (Method extends ReadonlyArray<infer Inner> ? Inner : Method) : never
>

/** The payer a credential names (`did:pkh:eip155:<chain>:<address>`), as its address. */
const payerOf = (source: string | undefined) =>
  source === undefined ? null : Array.lastNonEmpty(Str.split(":")(source))

const malformed = () => Refused.make({ reason: "Malformed payment credential" })

const make = Effect.fnUntraced(function* (options: MppOptions) {
  const { secretKey, ...config } = options
  const secret = Config.isConfig(secretKey) ? yield* secretKey : secretKey
  const mppx = Mppx.create({ ...config, secretKey: Redacted.value(secret) })
  const charge = chargeHandler(mppx)
  const methods = options.methods.flat()
  const credentialHeader = options.requiresAuth === true ? "payment-authorization" : "authorization"

  /** Dies on an amount a charge method can't take exactly: more decimals than its currency has. mppx would round it. */
  const exact = (price: Price) => {
    const charged = Array.flatMap(methods, (method) => {
      const key = `${method.name}/${method.intent}`
      const decimals = Schema.decodeUnknownOption(Schema.Int)(method.defaults?.decimals)

      return method.intent === "charge" && Option.isSome(decimals)
        ? [{ key, decimals: decimals.value, amount: chargeRequest(price, key)["amount"] ?? price.amount }]
        : []
    })

    return Option.match(
      Array.findFirst(charged, ({ amount, decimals }) => (decimalsOf(amount) ?? 0) > decimals),
      {
        onNone: () => Effect.void,
        onSome: ({ key, amount, decimals }) =>
          Effect.die(new Error(`mpp: "${amount}" has more decimals than ${key}'s currency, which has ${decimals}`))
      }
    )
  }

  /** The request mppx binds a challenge to. An MCP tool call is bound as a POST to the tool on the server's host. */
  const route = Carrier.$match({
    Http: ({ method, url, headers }) => ({ method, url, headers, scope: `${method} ${url.pathname}` }),
    Mcp: ({ tool, host }) => ({
      method: "POST",
      url: new URL(`https://${host}/tools/${tool}`),
      headers: new Headers(),
      scope: `tools/call ${tool}`
    })
  })

  const offer = Effect.fnUntraced(function* (price: Price, carrier: Carrier) {
    yield* exact(price)
    const { method, url, scope } = route(carrier)

    // Without its undefined fields: mppx reads a present `expires` as the offer's, even when it is undefined.
    const handler = charge(price, defined({ scope, expires: price.expires, meta: price.meta }))

    // Without a credential, mppx answers one challenge per offered method.
    const result = yield* Effect.promise(() => handler(new Request(url, { method })))

    if (result.status !== 402) {
      return yield* Effect.die(new Error("effect-monetization: mppx granted access without a credential"))
    }

    const offered = Challenge.deserializeList(result.challenge.headers.get("www-authenticate") ?? "")
    const serialized = Array.map(offered, Challenge.serialize)

    // Over HTTP, several challenges share one header, comma-separated (RFC 9110 §11.6.1), as mppx merges them.
    return Carrier.$match(carrier, {
      Http: (): Offer => ({
        headers: { "www-authenticate": Array.join(serialized, ", ") },
        data: { challenges: serialized }
      }),
      Mcp: (): Offer => ({ headers: {}, data: { challenges: offered } })
    })
  })

  /** The carrier's serialized credential, or `None`. */
  const credentialOf = Carrier.$match({
    Http: ({ headers }) =>
      Effect.succeed(Option.fromNullishOr(Credential.extractPaymentScheme(headers.get(credentialHeader) ?? ""))),
    Mcp: ({ meta }) =>
      Effect.try({
        try: () =>
          Option.map(Option.fromUndefinedOr(meta[Mcp.credentialMetaKey]), (credential) =>
            // SAFETY: `serialize` throws on anything that isn't a credential, and mppx verifies what it serialized.
            Credential.serialize(credential as Credential.Credential)
          ),
        catch: malformed
      })
  })

  // A rejected credential is a `PaymentError`, so a refusal; anything else (an RPC failure, a bug, a payment that may
  // still land) is logged.
  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        cause instanceof Errors.PaymentError && !(cause instanceof Errors.PaymentOutcomeUnknownError)
          ? Refused.make({ reason: cause.message })
          : new Cause.UnknownError(cause)
    }).pipe(
      Effect.tapErrorTag("UnknownError", (error) =>
        Effect.logError("effect-monetization: payment verification failed", error.cause)
      )
    )

  /**
   * What a failure to settle `credential` is: a defect, so a 5xx, unless the payment was sent and may still land. That
   * is answered as mppx's own server does, with its problem and no challenge.
   */
  const unsettled = (credential: string, { challenge }: Credential.Credential, { cause }: Cause.UnknownError) => {
    const unknown =
      cause instanceof Errors.BroadcastOutcomeUnknownError
        ? new Errors.PaymentOutcomeUnknownError({
            cause,
            challenge,
            credential,
            transactionHash: cause.transactionHash
          })
        : cause

    return unknown instanceof Errors.PaymentOutcomeUnknownError
      ? Effect.fail(
          OutcomeUnknown.make({
            reason: unknown.message,
            data: { challenges: [], problem: unknown.toProblemDetails(challenge.id) }
          })
        )
      : Effect.die(cause)
  }

  const verify = Effect.fn("Mpp.verify")(function* (price: Price, carrier: Carrier, settling: boolean) {
    yield* exact(price)
    const serialized = yield* credentialOf(carrier)

    if (Option.isNone(serialized)) return Option.none<Pending>()
    const credential = serialized.value
    const { method, url, headers, scope } = route(carrier)
    const parsed = yield* Effect.try({ try: () => Credential.deserialize(credential), catch: malformed })

    // mppx verifies with the method the credential's challenge names, so the amount is that method's own.
    const { amount, externalId } = chargeRequest(price, `${parsed.challenge.method}/${parsed.challenge.intent}`)

    const verifyOptions: Mppx.VerifyCredentialOptions = {
      scope,
      // The request fields the challenge is bound to.
      request: defined({ amount, externalId }),
      capturedRequest: { headers, method, url },
      meta: price.meta
    }

    const matching = Array.filter(
      methods,
      (method) => method.name === parsed.challenge.method && method.intent === parsed.challenge.intent
    )

    // mppx rethrows a payload schema error as is, not as a `PaymentError`, so check the payload here.
    if (Array.some(matching, (method) => method.schema.credential.payload.safeParse(parsed.payload).success !== true)) {
      return yield* Refused.make({ reason: new Errors.InvalidPayloadError().message })
    }

    // mppx validates a credential without spending it or writing replay state, where the method can (Tempo); a method
    // that can't (Stripe's SPT, which only charges) is checked when it settles. Settling validates again.
    if (!settling && Array.some(matching, (method) => method.validate !== undefined)) {
      yield* attempt(() => mppx.validateCredential(credential, verifyOptions)).pipe(
        Effect.catchTag("UnknownError", (error) => Effect.die(error.cause))
      )
    }

    const settle = attempt(() => mppx.broadcastCredential(credential, verifyOptions)).pipe(
      Effect.catchTag("UnknownError", (error) => unsettled(credential, parsed, error)),
      Effect.map((receipt) => ({
        rail: "mpp",
        method: receipt.method,
        reference: receipt.reference,
        payer: payerOf(parsed.source),
        headers: { "payment-receipt": Receipt.serialize(receipt) },
        meta: { [Mcp.receiptMetaKey]: { ...receipt, challengeId: parsed.challenge.id } }
      })),
      Effect.withSpan("Mpp.settle")
    )

    return Option.some<Pending>({ settle })
  })

  return { name: "mpp", offer, verify } satisfies Rail
})

/**
 * Opens the MPP rail (https://mpp.dev) with mppx's payment methods: `Mpp.layer({ methods: [tempo.charge({ … })],
 * secretKey })`. Over HTTP the challenge is `WWW-Authenticate: Payment …`, the credential `Authorization: Payment …`
 * (`Payment-Authorization` with `requiresAuth`) and the receipt `Payment-Receipt`; over MCP they are the 402's
 * `challenges`, `_meta["org.paymentauth/credential"]` and `_meta["org.paymentauth/receipt"]`.
 */
export const layer = (options: MppOptions): Layer.Layer<never, Config.ConfigError, Monetization> =>
  Monetization.rail(make(options))
