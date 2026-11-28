import { Array, Cause, Config, Effect, type Layer, Option, Redacted, String as Str } from "effect"
import { Challenge, Credential, Errors, Mcp, Receipt } from "mppx"
import { Mppx, type Transport } from "mppx/server"

import { defined } from "../internal.ts"
import { Carrier, Monetization, type Offer, type Pending, type Price, type Rail, Refused } from "../Monetization.ts"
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
    const options = defined({ scope, expires: price.expires, meta: price.meta })

    // Without a credential, mppx answers one challenge per offered method.
    return Effect.sync(() => charge(price, options)).pipe(
      Effect.flatMap((handler) => Effect.promise(() => handler(new Request(url, { method })))),
      Effect.flatMap((result) =>
        result.status === 402
          ? Effect.succeed(Challenge.deserializeList(result.challenge.headers.get("www-authenticate") ?? ""))
          : Effect.die(new Error("effect-monetization: mppx granted access without a credential"))
      )
    )
  }

  const offer = (price: Price, carrier: Carrier): Effect.Effect<Offer> =>
    Effect.map(challenges(price, carrier), (offered) =>
      Carrier.$match(carrier, {
        Http: () => {
          const serialized = Array.map(offered, Challenge.serialize)

          // Several challenges share one header, comma-separated (RFC 9110 §11.6.1), as mppx merges them.
          return { headers: { "www-authenticate": Array.join(serialized, ", ") }, data: { challenges: serialized } }
        },
        Mcp: () => ({ headers: {}, data: { challenges: offered } })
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

  /** The carrier's credential, checked; with `validate`, also by mppx where its method can (which `broadcast` does again). */
  const prepare = Effect.fn("Mpp.verify")(function* (price: Price, carrier: Carrier, validate: boolean) {
    const serialized = yield* credentialOf(carrier)

    if (Option.isNone(serialized)) return Option.none<Pending>()
    const credential = serialized.value
    const { method, url, headers, scope } = route(carrier)

    const parsed = yield* Effect.try({
      try: () => Credential.deserialize(credential),
      catch: () => Refused.make({ reason: "Malformed payment credential" })
    })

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

    // A rejected credential is a `PaymentError`, so a refusal; anything else (an RPC failure, a bug) is logged and
    // is a defect, so a 5xx.
    const attempt = <A>(what: string, run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) =>
          cause instanceof Errors.PaymentError ? Refused.make({ reason: cause.message }) : new Cause.UnknownError(cause)
      }).pipe(
        Effect.catchTag("UnknownError", (error) =>
          Effect.logError(`effect-monetization: payment ${what} failed`, error.cause).pipe(
            Effect.andThen(Effect.die(error.cause))
          )
        )
      )

    // mppx validates a credential without spending it or writing replay state, where the method can (Tempo); a method
    // that can't (Stripe's SPT, which only charges) is checked when it settles.
    if (validate && Array.some(matching, (method) => method.validate !== undefined)) {
      yield* attempt("verification", () => mppx.validateCredential(credential, verifyOptions))
    }

    const settle = attempt("verification", () => mppx.broadcastCredential(credential, verifyOptions)).pipe(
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

  const verify = (price: Price, carrier: Carrier) => prepare(price, carrier, true)

  const settle = (price: Price, carrier: Carrier) =>
    Effect.flatMap(
      prepare(price, carrier, false),
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (pending) => Effect.asSome(pending.settle)
      })
    )

  return { name: "mpp", offer, verify, settle } satisfies Rail
})

/**
 * Opens the MPP rail (https://mpp.dev) with mppx's payment methods: `Mpp.layer({ methods: [tempo.charge({ … })],
 * secretKey })`. Over HTTP the challenge is `WWW-Authenticate: Payment …`, the credential `Authorization: Payment …`
 * (`Payment-Authorization` with `requiresAuth`) and the receipt `Payment-Receipt`; over MCP they are the 402's
 * `challenges`, `_meta["org.paymentauth/credential"]` and `_meta["org.paymentauth/receipt"]`.
 */
export const layer = (options: MppOptions): Layer.Layer<never, Config.ConfigError, Monetization> =>
  Monetization.rail(make(options))
