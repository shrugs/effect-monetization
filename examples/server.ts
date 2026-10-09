// A paid endpoint on Tempo testnet. Run: `MPP_SECRET_KEY=$(openssl rand -hex 32) bun examples/server.ts`,
// then `npx mppx validate http://localhost:8787` (with a funded testnet account, e.g. `MPPX_PRIVATE_KEY`).
import { Config, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { Etag, HttpPlatform, HttpRouter } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { tempo } from "mppx/server"
import { Charge, Mpp, MppOpenApi, Payment } from "../src/index.ts"

const methods = [tempo.charge({ testnet: true, recipient: "0x62De3aB20Ee5Ec1c912967a99f14cC8e549dEddb" })]

const BaseApi = HttpApi.make("example")
  .add(
    HttpApiGroup.make("fortune")
      .add(
        HttpApiEndpoint.get("fortune", "/fortune", { success: Schema.Struct({ fortune: Schema.String }) })
          .annotate(Charge, { amount: "0.01", description: "A fortune" })
          .annotate(OpenApi.Summary, "A fortune")
      )
      .add(HttpApiEndpoint.get("health", "/health", { success: Schema.Literal("ok") }))
  )
  .middleware(Payment)
  .annotate(OpenApi.Title, "effect-mppx example")

const Api = BaseApi.annotate(
  OpenApi.Transform,
  MppOpenApi.transform(BaseApi, { methods, serviceInfo: { categories: ["developer-tools"] } })
)

const FortuneLive = HttpApiBuilder.group(Api, "fortune", (handlers) =>
  handlers
    .handle("fortune", () => Effect.succeed({ fortune: "You will be paid after you deliver." }))
    .handle("health", () => Effect.succeed("ok" as const))
)

const { handler } = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
    Layer.provide(FortuneLive),
    Layer.provide(Payment.layer),
    Layer.provide(Mpp.layer({ methods, secretKey: Config.Redacted("MPP_SECRET_KEY") })),
    Layer.provide(
      Layer.mergeAll(Path.layer, Etag.layerWeak, HttpPlatform.layer).pipe(Layer.provideMerge(FileSystem.layerNoop({})))
    )
  )
)

export default { port: 8787, fetch: (request: Request) => handler(request) }
