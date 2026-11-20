import { Array, Cause, Config, Effect, Layer, Option, Record, Redacted, String as Str } from "effect"
import { Challenge, Credential, Errors, Mcp, Receipt } from "mppx"
import { Mppx, type Transport } from "mppx/server"

import { chargeHandler, chargeRequest } from "../internal.ts"
import { Carrier, Monetization, type Offer, plain, type Price, type Rail, Refused } from "../Monetization.ts"
import type * as Monetized from "../Monetization.ts"

/** `Mppx.create` options; the secret key comes as a `Redacted` or a `Config` of one. */
export type MppOptions = Omit<Mppx.create.Config<Mppx.Methods, Transport.Http>, "secretKey" | "transport"> & {
  readonly secretKey: Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string>>
}

/** The payer a credential names (`did:pkh:eip155:<chain>:<address>`), as its address. */
const payerOf = (source: string | undefined) =>
  source === undefined ? null : Array.lastNonEmpty(Str.split(":")(source))

const make = Effect.fnUntraced(function* (options: MppOptions) {
  const { secretKey, ...config } = options
  const secret = Config.isConfig(secretKey) ? yield* secretKey : secretKey
  const mppx = Mppx.create({ ...config, secretKey: Redacted.value(secret) })
  const charge = chargeHandler(mppx)
  const methods = options.methods.flat()
  const credentialHeader = options.requiresAuth === true ? "payment-authorization" : "authorization"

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

  const challenges = (price: Price, carrier: Carrier) => {
    const { method, url, scope } = route(carrier)

    // Without its undefined fields: mppx reads a present `expires` as the offer's, even when it is undefined.
    const handler = charge(
      Record.filter(
        { ...chargeRequest(price), scope, expires: price.expires, meta: price.meta },
        (value) => value !== undefined
      )
    )

    // Without a credential, mppx answers one challenge per offered method.
    return Effect.promise(() => handler(new Request(url, { method }))).pipe(
      Effect.flatMap((result) =>
        result.status === 402
          ? Effect.succeed(Challenge.deserializeList(result.challenge.headers.get("www-authenticate") ?? ""))
          : Effect.die(new Error("effect-monetization: mppx granted access without a credential"))
      )
    )
  }

  const offer = (price: Price, carrier: Carrier): Effect.Effect<Offer> =>
    Effect.flatMap(challenges(price, carrier), (offered) =>
      Carrier.$match(carrier, {
        Http: () => {
          const serialized = Array.map(offered, Challenge.serialize)

          // Several challenges share one header, comma-separated (RFC 9110 §11.6.1), as mppx merges them.
          return Effect.succeed({
            headers: { "www-authenticate": Array.join(serialized, ", ") },
            data: { challenges: serialized }
          })
        },
        Mcp: () => Effect.map(plain({ httpStatus: 402, challenges: offered }), (data) => ({ headers: {}, data }))
      })
    )

  /** The carrier's serialized credential, or `None`. */
  const credentialOf = Carrier.$match({
    Http: ({ headers }) =>
      Effect.succeed(Option.fromNullishOr(Credential.extractPaymentScheme(headers.get(credentialHeader) ?? ""))),
    Mcp: ({ meta }) => {
      const credential = meta[Mcp.credentialMetaKey]

      return credential === undefined
        ? Effect.succeed(Option.none<string>())
        : Effect.try({
            // SAFETY: `serialize` throws on anything that isn't a credential, and mppx verifies what it serialized.
            try: () => Option.some(Credential.serialize(credential as Credential.Credential)),
            catch: () => Refused.make({ reason: "Malformed payment credential" })
          })
    }
  })

  const settle = Effect.fn("Mpp.settle")(function* (price: Price, carrier: Carrier) {
    const serialized = yield* credentialOf(carrier)

    if (Option.isNone(serialized)) return Option.none()
    const credential = serialized.value
    const { method, url, headers, scope } = route(carrier)

    const verifyOptions: Mppx.VerifyCredentialOptions = {
      scope,
      // The request fields the challenge is bound to; mppx also picks the method by them.
      request: Record.filter({ amount: price.amount, externalId: price.externalId }, (value) => value !== undefined),
      capturedRequest: { headers, method, url },
      meta: price.meta
    }

    // A rejected credential is a `PaymentError`, so a refusal; anything else (an RPC failure, a bug) is logged and
    // is a defect, so a 5xx.
    const call = <A>(f: () => Promise<A>) =>
      Effect.tryPromise({
        try: f,
        catch: (cause) => (cause instanceof Errors.PaymentError ? cause : new Cause.UnknownError(cause))
      }).pipe(
        Effect.catch((error) =>
          error instanceof Errors.PaymentError
            ? Effect.fail(Refused.make({ reason: error.message }))
            : Effect.logError("effect-monetization: payment verification failed", error.cause).pipe(
                Effect.andThen(Effect.die(error.cause))
              )
        )
      )

    const parsed = yield* Effect.try({
      try: () => Credential.deserialize(credential),
      catch: () => Refused.make({ reason: "Malformed payment credential" })
    })

    const receiptOf = (receipt: Receipt.Receipt) =>
      Effect.map(plain({ ...receipt, challengeId: parsed.challenge.id }), (carried): Monetized.Receipt => ({
        rail: "mpp",
        reference: receipt.reference,
        payer: payerOf(parsed.source),
        headers: { "payment-receipt": Receipt.serialize(receipt) },
        meta: { [Mcp.receiptMetaKey]: carried }
      }))

    const matching = Array.filter(
      methods,
      (method) => method.name === parsed.challenge.method && method.intent === parsed.challenge.intent
    )

    // mppx rethrows a payload schema error as is, not as a `PaymentError`, so check the payload here.
    if (Array.some(matching, (method) => method.schema.credential.payload.safeParse(parsed.payload).success !== true)) {
      return yield* Refused.make({ reason: new Errors.InvalidPayloadError().message })
    }

    const receipt = yield* call(() => mppx.broadcastCredential(credential, verifyOptions))

    return yield* Effect.asSome(receiptOf(receipt))
  })

  return { name: "mpp", offer, settle } satisfies Rail
})

/**
 * Opens the MPP rail (https://mpp.dev) with mppx's payment methods: `Mpp.layer({ methods: [tempo.charge({ … })],
 * secretKey })`. Over HTTP the challenge is `WWW-Authenticate: Payment …`, the credential `Authorization: Payment …`
 * (`Payment-Authorization` with `requiresAuth`) and the receipt `Payment-Receipt`; over MCP they are the 402's
 * `challenges`, `_meta["org.paymentauth/credential"]` and `_meta["org.paymentauth/receipt"]`.
 */
export const layer = (options: MppOptions): Layer.Layer<never, Config.ConfigError, Monetization> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const monetization = yield* Monetization

      const rail = yield* make(options)

      yield* monetization.register(rail)
    })
  )
