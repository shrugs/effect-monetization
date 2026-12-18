// One app paid three ways, over MPP (Tempo testnet, and a card or Link by Stripe SPT) or x402 (USDC on Base Sepolia):
//   GET  /fortune       an HttpApi endpoint
//   POST /oracle        an HttpApi endpoint whose handler reads the payment
//   POST /orders/:id    a hand-routed Request, priced per order
//   POST /mcp           an MCP server whose `order` tool is priced from its arguments
// Run: `MPP_SECRET_KEY=$(openssl rand -hex 32) bun examples/server.ts`, then `npx mppx validate http://localhost:8787`
// (with a funded testnet account, e.g. `MPPX_PRIVATE_KEY`). `bun run e2e` pays every route over both rails.
// Set `STRIPE_SECRET_KEY` and `STRIPE_NETWORK_ID` (your Stripe profile, `profile_test_…`) to also take Shared Payment
// Tokens, at Stripe's minimum charge.
import { Array, Config, Context, Effect, FileSystem, Layer, Option, Path, Schema, String as Str } from "effect"
import { McpProtocol, McpSchema, McpServer } from "effect/ai"
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Store, stripe, tempo } from "mppx/server"

import { challenge, pay, stamp } from "../src/fetch.ts"
import { Charge, Payment } from "../src/http-api.ts"
import { Monetization, Paid, type Price } from "../src/index.ts"
import { paywall } from "../src/mcp.ts"
import { MppOpenApi } from "../src/mpp-openapi.ts"
import { Mpp } from "../src/mpp.ts"
import { X402 } from "../src/x402.ts"

/** Paid on both rails; any address works on a testnet. */
const RECIPIENT = "0x62De3aB20Ee5Ec1c912967a99f14cC8e549dEddb"

const { STRIPE_SECRET_KEY, STRIPE_NETWORK_ID } = process.env

/** Stripe's SPT method, when the environment names a Stripe account. */
const cards =
  STRIPE_SECRET_KEY === undefined || STRIPE_NETWORK_ID === undefined
    ? []
    : [
        stripe.charge({
          secretKey: STRIPE_SECRET_KEY,
          networkId: STRIPE_NETWORK_ID,
          paymentMethodTypes: ["card", "link"],
          currency: "usd",
          decimals: 2
        })
      ]

const methods = (recipient: `0x${string}`) => [
  tempo.charge({ testnet: true, recipient, store: Store.memory() }),
  ...cards
]

/** Stripe's minimum charge: a card pays this, a Tempo wallet or x402 a price's `amount`. */
const byCard: Price<Mpp.MethodKey<ReturnType<typeof methods>>>["methods"] = { "stripe/charge": { amount: "0.50" } }

/** x402.org's facilitator, which settles testnet payments for anyone. */
const X402_ORG: X402.Facilitator = { url: "https://x402.org/facilitator" }

/** The one configuration step: a layer per rail the app accepts. Leave one out and the app doesn't offer it. */
const payments = (recipient: `0x${string}`, facilitator: X402.Facilitator) =>
  Layer.mergeAll(
    Mpp.layer({ methods: methods(recipient), secretKey: Config.Redacted("MPP_SECRET_KEY") }),
    X402.layer({ recipient, network: "eip155:84532", facilitator }).pipe(Layer.provide(FetchHttpClient.layer))
  ).pipe(Layer.provideMerge(Monetization.layer))

// ── HttpApi ───────────────────────────────────────────────────────────────────

const BaseApi = HttpApi.make("example")
  .add(
    HttpApiGroup.make("fortune")
      .add(
        HttpApiEndpoint.get("fortune", "/fortune", { success: Schema.Struct({ fortune: Schema.String }) })
          .annotate(Charge, { amount: "0.001", description: "A fortune", methods: byCard })
          .annotate(OpenApi.Summary, "A fortune")
      )
      .add(
        HttpApiEndpoint.post("oracle", "/oracle", {
          success: Schema.Struct({ answer: Schema.String, payment: Schema.String })
        }).annotate(Charge, { amount: "0.001", description: "An answer", methods: byCard })
      )
      .add(HttpApiEndpoint.get("health", "/health", { success: Schema.Literal("ok") }))
  )
  .middleware(Payment)
  .annotate(OpenApi.Title, "effect-monetization example")

const Api = MppOpenApi.annotate(BaseApi, {
  methods: methods(RECIPIENT),
  serviceInfo: { categories: ["developer-tools"] }
})

const FortuneLive = HttpApiBuilder.group(Api, "fortune", (handlers) =>
  handlers
    .handle("fortune", () => Effect.succeed({ fortune: "You will deliver what was paid for." }))
    .handle("oracle", () =>
      // The payment is taken before the handler runs, so it is here to record.
      Paid.pipe(
        Effect.serviceOption,
        Effect.map((paid) => ({
          answer: "Yes.",
          payment: Option.match(paid, { onNone: () => "", onSome: (receipt) => receipt.reference })
        }))
      )
    )
    .handle("health", () => Effect.succeed("ok" as const))
)

const ApiRoutes = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide(FortuneLive),
  Layer.provide(Payment.layer)
)

// ── A hand-routed Request ─────────────────────────────────────────────────────

const orderPrice = (id: string): Price => ({
  amount: "0.001",
  description: `Order ${id}`,
  externalId: id,
  methods: byCard
})

const OrderRoute = HttpRouter.add("POST", "/orders/:id", (served) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.toWeb(served)
    const id = Array.lastNonEmpty(Str.split("/")(new URL(request.url).pathname))

    return yield* pay(orderPrice(id), request).pipe(
      Effect.map((receipt) =>
        stamp(
          Response.json({ order: id, rail: receipt.rail, payment: receipt.reference, payer: receipt.payer }),
          receipt
        )
      ),
      Effect.catchTag("PaymentRequired", (error) => error.pipe(challenge, Effect.succeed)),
      Effect.map(HttpServerResponse.fromWeb)
    )
  })
)

// ── MCP ───────────────────────────────────────────────────────────────────────

const OrderCall = Schema.Struct({ arguments: Schema.Struct({ id: Schema.String }) })

/** Priced from the call's arguments; a call without an order id isn't charged, and the handler refuses it. */
const OrderPaywall = paywall(({ payload }) =>
  Schema.decodeUnknownOption(OrderCall)(payload).pipe(
    Option.map((call) => orderPrice(call.arguments.id)),
    Effect.succeed
  )
)

const OrderTool = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer

    yield* server.addTool({
      tool: McpSchema.Tool.make({
        name: "order",
        description: "Places an order, paid over MPP or x402. Unpaid, it fails with JSON-RPC error -32042.",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
      }),
      annotations: Context.empty(),
      // The paywall's layer put its middleware in this context; it runs around the handler.
      services: yield* Effect.context<never>(),
      handle: () =>
        Paid.pipe(
          Effect.serviceOption,
          Effect.map((paid) =>
            Option.match(paid, {
              onNone: () =>
                McpSchema.CallToolResult.make({
                  content: [{ type: "text", text: "order needs an id." }],
                  isError: true
                }),
              onSome: (receipt) =>
                McpSchema.CallToolResult.make({
                  content: [{ type: "text", text: `Ordered; paid ${receipt.reference}.` }],
                  structuredContent: { rail: receipt.rail, payment: receipt.reference, payer: receipt.payer },
                  _meta: receipt.meta
                })
            })
          )
        )
    })
  })
).pipe(Layer.provide(OrderPaywall.layer))

const McpRoutes = OrderTool.pipe(
  Layer.provide(
    McpServer.layerHttp({
      name: "effect-monetization example",
      version: "0.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28]
    })
  )
)

/** The app as a web handler, paid to `recipient`; `facilitator` settles its x402 payments. */
export const serve = (recipient: `0x${string}`, facilitator: X402.Facilitator = X402_ORG) => {
  const Payments = payments(recipient, facilitator)

  return HttpRouter.toWebHandler(
    // A route's handler reads its services per request, so the hand-routed one is given `Monetization` there too.
    Layer.mergeAll(ApiRoutes, OrderRoute.pipe(HttpRouter.provideRequest(Payments)), McpRoutes).pipe(
      Layer.provide(Payments),
      Layer.provide(
        Layer.mergeAll(Path.layer, Etag.layerWeak, HttpPlatform.layer).pipe(
          Layer.provideMerge(FileSystem.layerNoop({}))
        )
      )
    )
  )
}

const { handler } = serve(RECIPIENT)

export default { port: 8787, fetch: (request: Request) => handler(request) }
