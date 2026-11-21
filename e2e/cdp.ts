// Coinbase CDP's x402 facilitator (https://docs.cdp.coinbase.com/x402), as `X402.layer`'s `facilitator`. Each call
// carries its own JWT: CDP binds one to a method, host and path, and it lasts two minutes.
import { Clock, Effect, Layer, Redacted, Schema } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import { Jwk, Jwt } from "effect/jose"

import type { X402 } from "../src/x402.ts"

const HOST = "api.cdp.coinbase.com"

const ROUTE = "/platform/v2/x402"

const Claims = Schema.Struct({
  iss: Schema.Literal("cdp"),
  sub: Schema.String,
  nbf: Schema.Finite,
  exp: Schema.Finite,
  /** The one request the token is for: `POST api.cdp.coinbase.com/platform/v2/x402/verify`. */
  uri: Schema.String
})

const Signing = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/**
 * CDP's facilitator, authenticated by a CDP API key: its id, and its Ed25519 secret as CDP issues it (base64 of the
 * 32-byte seed followed by the 32-byte public key).
 */
export const facilitator = (key: {
  readonly id: string
  readonly secret: Redacted.Redacted<string>
}): X402.Facilitator => ({
  url: `https://${HOST}${ROUTE}`,
  headers: (operation) =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom
      const bytes = yield* Schema.decodeEffect(Schema.Uint8ArrayFromBase64)(Redacted.value(key.secret))
      const base64Url = Schema.encodeEffect(Schema.Uint8ArrayFromBase64Url)

      const signer = yield* Jwk.importPrivate(
        Redacted.make({
          kty: "OKP" as const,
          crv: "Ed25519" as const,
          d: yield* base64Url(bytes.slice(0, 32)),
          x: yield* base64Url(bytes.slice(32))
        }),
        "EdDSA"
      )

      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)

      const jwt = yield* Jwt.sign(
        Claims,
        { iss: "cdp", sub: key.id, nbf: now, exp: now + 120, uri: `POST ${HOST}${ROUTE}/${operation}` },
        signer,
        { kid: key.id, typ: "JWT", nonce: yield* base64Url(yield* random.randomBytes(16)) }
      )

      return { authorization: `Bearer ${Redacted.value(jwt)}` }
    }).pipe(Effect.provide(Signing), Effect.orDie)
})
