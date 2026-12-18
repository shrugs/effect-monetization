// A Worker that builds its payments layer once per isolate, in the first request, as an app on workerd does. `/warm`
// builds it and takes a moment, as a request doing I/O does, so the requests that pay come after the one that built it.
import { Effect, Layer, ManagedRuntime } from "effect"
import { FetchHttpClient } from "effect/http"

import { challenge, pay, stamp } from "../../src/fetch.ts"
import { Monetization } from "../../src/index.ts"
import { X402 } from "../../src/x402.ts"

let runtime: ManagedRuntime.ManagedRuntime<Monetization, never> | undefined

const runtimeFor = (facilitator: string) =>
  (runtime ??= ManagedRuntime.make(
    X402.layer({
      recipient: "0x62De3aB20Ee5Ec1c912967a99f14cC8e549dEddb",
      network: "eip155:84532",
      facilitator: { url: facilitator }
    }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provideMerge(Monetization.layer))
  ))

export default {
  fetch: (request: Request, env: { FACILITATOR: string }) => {
    const app = runtimeFor(env.FACILITATOR)

    return new URL(request.url).pathname === "/warm"
      ? app.runPromise(Effect.as(Effect.sleep("50 millis"), new Response("warm")))
      : app.runPromise(
          pay({ amount: "0.001" }, request).pipe(
            Effect.map((receipt) => stamp(new Response("paid"), receipt)),
            Effect.catchTag("PaymentRequired", (error) => error.pipe(challenge, Effect.succeed))
          )
        )
  }
}
