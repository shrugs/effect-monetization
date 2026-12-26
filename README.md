# effect-monetization

[![CI](https://github.com/shrugs/effect-monetization/actions/workflows/ci.yml/badge.svg)](https://github.com/shrugs/effect-monetization/actions/workflows/ci.yml)

Charge for [Effect](https://effect.website) `HttpApi` endpoints, MCP tools and plain `Request`s over [MPP](https://mpp.dev) (the Machine Payments Protocol) and [x402](https://x402.org). Provide a layer per protocol; an unpaid call is answered with every protocol's challenge at once, and the payer uses whichever it speaks. Effect v4.

```sh
bun add effect-monetization effect
bun add mppx viem   # for MPP
```

## Rails

`Monetization.layer` holds the payment rails an app accepts (MPP, x402). Each rail's layer opens it; leave one out and the app doesn't offer it.

```ts
import { Config, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Monetization } from "effect-monetization"
import { Mpp } from "effect-monetization/mpp"
import { X402 } from "effect-monetization/x402"
import { tempo } from "mppx/server"

const Payments = Layer.mergeAll(
  Mpp.layer({ methods: [tempo.charge({ recipient: "0x…" })], secretKey: Config.Redacted("MPP_SECRET_KEY") }),
  X402.layer({ recipient: "0x…", network: "eip155:8453", facilitator: { url: "https://…" } }).pipe(
    Layer.provide(FetchHttpClient.layer)
  )
).pipe(Layer.provideMerge(Monetization.layer))
```

- `Mpp.layer` takes the options of mppx's `Mppx.create`, except `transport` (it is always HTTP), and `secretKey` is a `Redacted` or a `Config` of one. Its methods are mppx's: `tempo.charge` for a Tempo wallet, `stripe.spt` for a card or Link wallet paying by a Stripe [Shared Payment Token](#shared-payment-tokens).
- `X402.layer` charges a network's dollar stablecoin (USDC on most) by x402's `exact` scheme on an EVM chain. It needs no x402 package: the facilitator verifies and settles over Effect's `HttpClient`, so provide one (`FetchHttpClient.layer`).
- For a facilitator that needs credentials (Coinbase CDP's, for Base mainnet), `facilitator.headers` is an Effect of each call's headers: `(operation) => Effect.succeed({ authorization: "Bearer …" })`. `e2e/cdp.ts` shows CDP's: its URL and the JWT it wants signed for each call.

## Prices

A price is in US dollars, and each rail charges it in its own dollar stablecoin:

```ts
const price: Price = { amount: "0.002", description: "One render", externalId: "order_1", expires, meta }
```

An amount is a decimal string (`Amount`), so it converts exactly to each asset's base units. One that isn't a plain decimal (`"1e3"`), or has more decimals than an asset holds (6 for USDC, 2 for a card), fails as a defect instead of being rounded.

MPP binds `externalId`, `expires` and `meta` into its challenge. x402 has nowhere to put them, so it charges the amount only.

An MPP method that costs more to settle can have its own amount (and description), keyed by mppx's `"<name>/<intent>"`. Here a card pays $51.45, and a Tempo wallet or x402 pays $49.95:

```ts
import { Layer } from "effect"
import { Monetization, Paid, type Price } from "effect-monetization"
import { Mpp } from "effect-monetization/mpp"
import { stripe, tempo } from "mppx/server"

const methods = [
  tempo.charge({ recipient: "0x…" }),
  stripe.spt({
    secretKey: "sk_…",
    networkId: "profile_…",
    paymentMethodTypes: ["card", "link"],
    currency: "usd",
    decimals: 2
  })
]

const Payments = Mpp.layer({ methods, secretKey }).pipe(Layer.provideMerge(Monetization.layer))

// Typed by the methods, so a misspelt key doesn't compile.
const price: Price<Mpp.MethodKey<typeof methods>> = {
  amount: "49.95",
  methods: { "stripe/charge": { amount: "51.45", description: "Order, by card" } }
}

// In the paid handler:
const paid = yield* Paid
paid.method // "stripe", "tempo", or "x402" on the x402 rail
```

Each method's challenge carries its own amount, and a credential is verified at the amount of the method it pays with. A method's `canOffer` (Stripe's minimum charge) sees its own amount, so a method under its minimum is left out and the rest are still offered. An amount for a method the rail doesn't have is ignored, so one price serves an environment without that method.

### Shared Payment Tokens

`stripe.spt` is paid by a Stripe [Shared Payment Token](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens) (SPT): the payer's wallet (Link, through [`link-cli mpp pay`](https://docs.stripe.com/payments/machine/mpp), or any agent that issues SPTs) grants your Stripe profile a token for the challenge's amount and sends it as the credential. Settling it creates a PaymentIntent, whose id is `Paid.reference`; `Paid.payer` is `null`, since an SPT doesn't name its payer.

- `networkId` is your [Stripe profile](https://dashboard.stripe.com/profiles)'s id, which the payer grants the token to: `profile_…`, or `profile_test_…` in a sandbox.
- `paymentMethodTypes` are what the token may be funded by: `"card"`, `"link"`.
- SPTs are a Stripe preview, so the account needs access to them.

## HttpApi endpoints

Put a price on an endpoint with the `Charge` annotation and add the `Payment` middleware.

```ts
import { Charge, Payment } from "effect-monetization/http-api"

const Api = HttpApi.make("api")
  .add(
    HttpApiGroup.make("tools").add(
      HttpApiEndpoint.post("render", "/render", { success: Schema.String }).annotate(Charge, { amount: "0.002" })
    )
  )
  .middleware(Payment)

const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(ToolsLive),
  Layer.provide(Payment.layer),
  Layer.provide(Payments)
)
```

Endpoints without `Charge` pass through. A request without a credential gets a 402 `PaymentRequired`: MPP's challenges in `WWW-Authenticate`, x402's in `PAYMENT-REQUIRED`, and both in the JSON body's `data`.

`Payment` takes the payment before the handler runs:

1. Without a valid credential the handler doesn't run: a 402 with fresh challenges and, for a refused credential, the reason.
2. The payment is settled. A failure that isn't the payer's (an RPC error, say) is a 5xx, unless the payment [may still land](#unknown-outcomes).
3. The handler runs and reads the payment as `Paid`. Its `reference` is the transaction, `payer` the paying address and `method` what paid: mppx's method name (such as `"tempo"` or `"stripe"`), or `"x402"` on x402.
4. The response carries the receipt (`Payment-Receipt` or `PAYMENT-RESPONSE`), whatever the handler answered.

The client pays even if the handler then fails, so a paid handler should fail rarely and refund when it does.

`MppOpenApi.annotate(Api, { methods })` from `effect-monetization/mpp-openapi` documents MPP's `x-payment-info` and the 402 on every priced operation.

### Unknown outcomes

An MPP payment can be sent without the server learning whether it landed (Tempo's RPC times out, say). As mppx's own server does, every adapter then answers a 402 with no challenge on any rail, so nobody is invited to pay twice, and a `payment-outcome-unknown` problem: the body, as `application/problem+json`, over HTTP, and the error data's `problem` over MCP. mppx's clients send the same credential again, which settles the same payment. In your code it is a `PaymentRequired` whose `data` has a `problem`.

## MCP tools

`paywall` is `McpServer` middleware. It works the price out from the call and, like `Payment`, takes the payment before the handler runs:

```ts
import { Paid } from "effect-monetization"
import { paywall } from "effect-monetization/mcp"

const OrderPaywall = paywall(({ payload }) =>
  Schema.decodeUnknownOption(OrderCall)(payload).pipe(
    Option.map((call) => priceOf(call.arguments)),
    Effect.succeed
  )
)

// Provide OrderPaywall.layer to the tool's registration; in its handler:
const paid = yield* Effect.serviceOption(Paid) // None when the call wasn't priced
return McpSchema.CallToolResult.make({ content, _meta: Option.getOrUndefined(paid)?.meta })
```

An unpaid call fails with JSON-RPC error `-32042` (`-32043` when its MPP credential was refused), as MPP's MCP transport has it. Its error data is `{ httpStatus: 402, challenges, x402 }`: MPP's challenges and x402's `PaymentRequired`. A refused x402 payment is answered as x402's MCP transport has it: a tool result with `isError`, its `PaymentRequired` (the reason in `error`) as `structuredContent` and as JSON text. Both are what mppx's own MPP-and-x402 server sends, and both mppx's and x402's MCP clients pay them.

Credentials come in `_meta["x402/payment"]` or `_meta["org.paymentauth/credential"]`; `receipt.meta` holds the matching receipt key for the result's `_meta`.

Returning `None` from the price function charges nothing and runs the handler, so a call that shouldn't be paid for (bad arguments, something already bought) gets the handler's own answer.

### Settling after the work

For work that should be paid for only if it succeeds, pass `{ settleAfter: true }`. The payment is verified before the handler runs and taken only when the handler settles it:

```ts
import { Verified } from "effect-monetization"

const MintPaywall = paywall(priceOfCall, { settleAfter: true })

// In the handler:
const verified = yield* Verified
const art = yield* render // fails: answer isError without settling, and nothing is charged
const receipt = yield* verified.settle
return McpSchema.CallToolResult.make({ content: art, _meta: receipt.meta })
```

A handler that answers `isError` without settling charges nothing; one that answers otherwise without settling is a defect. A `settle` the rail refuses (a credential spent elsewhere meanwhile, a card declined) answers the call as unpaid, with fresh challenges.

Verifying changes no payment state: x402 asks the facilitator's `/verify` and `settle` its `/settle`; MPP validates with mppx's `validateCredential`, which writes no replay marker and broadcasts nothing, and `settle` broadcasts. A method mppx can't validate without paying (Stripe's SPT) is only decoded and schema-checked before `settle`, which charges it.

## Plain Requests

For a route you dispatch yourself:

```ts
import { challenge, pay, stamp } from "effect-monetization/fetch"

const response = yield* pay(price, request).pipe(
  Effect.map((receipt) => stamp(Response.json({ paid: receipt.reference }), receipt)),
  Effect.catchTag("PaymentRequired", (error) => error.pipe(challenge, Effect.succeed))
)
```

`pay` takes the payment before your work, as the other adapters do; `challenge` is the 402 for a request that didn't pay.

`verify` checks the payment without taking it, for work paid for only if it succeeds:

```ts
const verified = yield* verify(price, request)
const body = yield* work // fails: nothing is charged
const receipt = yield* verified.settle // a refusal here is a PaymentRequired: answer its challenge
return stamp(new Response(body), receipt)
```

## Notes

- Runs on Workers, Bun and Node. mppx's server imports `node:util`, so Cloudflare Workers need the `nodejs_compat` flag.
- `examples/server.ts` serves all three adapters over both rails on testnets, and takes Stripe SPTs when `STRIPE_SECRET_KEY` and `STRIPE_NETWORK_ID` are set.
- `bun run e2e` pays that example for real, on Tempo's testnet and Base Sepolia, and writes each transaction to `.e2e/summary.md`. x402 is settled by x402.org's facilitator and once by Coinbase CDP's, and MPP's Stripe method is paid once in Stripe's test mode, by an SPT for a test card. It reads the x402 payer's key, a CDP API key and a Stripe test-mode secret key from 1Password (`.env.e2e`); that wallet needs Base Sepolia USDC from https://faucet.circle.com.

## TODO

- Usage-based pricing: charge what the work cost, up to a maximum. On x402, the `upto` scheme (x402.org's facilitator on Base Sepolia; Coinbase CDP's on Base, Polygon, Arbitrum and Solana): the challenge needs the facilitator's address from its `/supported`, `settle` takes the amount used, and the payer approves Permit2 once. On MPP, Tempo sessions (a prepaid payment channel, charged during the work), which need channel state and a settlement schedule. Stripe's method only charges a fixed amount.

## License

MIT
