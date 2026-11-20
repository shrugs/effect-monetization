# effect-mppx

[![CI](https://github.com/shrugs/effect-mppx/actions/workflows/ci.yml/badge.svg)](https://github.com/shrugs/effect-mppx/actions/workflows/ci.yml)

Charge for [Effect](https://effect.website) `HttpApi` endpoints with [MPP](https://mpp.dev) (the Machine Payments Protocol), built on the [`mppx`](https://github.com/wevm/mppx) server SDK. Effect v4.

```sh
bun add effect-mppx effect mppx viem
```

## Usage

Put a price on an endpoint with the `Charge` annotation, add the `Payment` middleware, and provide `Mpp.layer` with your mppx payment methods.

```ts
import { Config, Effect, Layer, Schema } from "effect"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { tempo } from "mppx/server"
import { Charge, Mpp, MppOpenApi, Payment } from "effect-mppx"

const methods = [tempo.charge({ recipient: "0x…" })]

const BaseApi = HttpApi.make("api")
  .add(
    HttpApiGroup.make("tools").add(
      HttpApiEndpoint.post("render", "/render", { success: Schema.String }).annotate(Charge, {
        amount: "0.002",
        description: "One render"
      })
    )
  )
  .middleware(Payment)

// x-payment-info and a 402 response on every priced operation in /openapi.json
export const Api = MppOpenApi.annotate(BaseApi, { methods })

const ApiLive = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide(ToolsLive),
  Layer.provide(Payment.layer),
  Layer.provide(Mpp.layer({ methods, secretKey: Config.Redacted("MPP_SECRET_KEY") }))
)
```

`Mpp.layer` takes the options of mppx's `Mppx.create` (HTTP transport), except that `secretKey` is a `Redacted` or a `Config` of one. Endpoints without `Charge` pass through `Payment` untouched. A request without a credential gets a 402 `PaymentRequired`: the challenges go in `WWW-Authenticate` (several methods or currencies are comma-separated in one header) and in the JSON body.

For other policies (charging by request size, waiving the charge for some callers), use the primitive the middleware is built on:

```ts
const mpp = yield* Mpp
const authorized = yield* mpp.authorize({ amount: "0.01" }) // PaymentRequired if there is no valid credential
const response = yield* doTheWork
return yield* authorized.settle(response) // takes the payment, adds Payment-Receipt
```

`mpp.hasCredential(request)` says whether a request carries a payment credential in the header `authorize` reads: `Payment-Authorization` with `requiresAuth`, `Authorization: Payment …` otherwise. Declare `PaymentRequiredResponse` as the error of your own middleware to get the same 402 with headers.

## Settle after success

mppx's own adapters settle the payment before your handler runs. `Payment` validates first and settles last:

1. The credential is checked with mppx's `validateCredential`, which does not move money or record anything. An invalid one is a 402 with a fresh challenge and the reason.
2. The handler runs.
3. Only a 2xx response is settled (`broadcastCredential`) and gets a `Payment-Receipt`. Anything else, including a typed error, is returned as is and costs nothing; the credential stays unused, so the client can retry with it.
4. If settlement is rejected, the result is dropped and the client gets a 402. Any other failure (an RPC error, say) is a 5xx, at validation too.

Validation and settlement are bound to the same route: both pass mppx the endpoint's scope (`POST /render`), price and request, so a credential issued for one endpoint is rejected on another.

The cost of this order: a client can pass validation, have the handler run, and then fail settlement (a drained balance, or many concurrent requests on one credential). It gets no result, but the work was done and its side effects happened. That is fine for cheap, idempotent endpoints.

For expensive or side-effecting endpoints, take the payment before the handler runs:

```ts
HttpApiEndpoint.post("render", "/render", { success: Schema.String }).annotate(Charge, {
  amount: "0.002",
  settle: "before"
})
```

The credential is then settled up front and the handler runs only if settlement succeeded. The client pays even if the handler then fails or answers non-2xx; every response to a payment taken up front, a failure included, carries the `Payment-Receipt`. `settle` is not passed to mppx, so the challenge and `x-payment-info` are the same either way.

Methods without a non-mutating `validate` (mppx's `stripe` charge, for one) cannot be checked without settling, so they are settled before the handler runs, as mppx does it.

A challenge expires after 5 minutes, so a handler that runs past the credential's expiry fails settlement and its result is dropped.

## Notes

- Runs on Workers, Bun and Node. mppx's server imports `node:util`, so Cloudflare Workers need the `nodejs_compat` flag.
- `examples/server.ts` serves a paid endpoint on Tempo testnet. A real testnet payment through it works (`npx mppx http://localhost:8787/fortune --network testnet`).

## License

MIT
