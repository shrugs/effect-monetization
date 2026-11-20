import { Array, Context, Record, String } from "effect"
import { HttpApi, type HttpApiGroup, OpenApi } from "effect/http-api"
import { generate, type ServiceInfo } from "mppx/discovery"
import { Mppx } from "mppx/server"

import { Charge } from "../adapters/HttpApi.ts"
import { chargeHandler, chargeRequest } from "../rails/mppx.ts"

type Operation = { "x-payment-info"?: unknown; responses?: OpenApi.OpenAPISpecResponses }

/** The parts of the document `OpenApi.fromApi` generates that `annotate` reads and writes. */
type Spec = { paths?: Record<string, Record<string, Operation> | undefined>; "x-service-info"?: unknown }

/**
 * Annotates `api` with an `OpenApi.Transform` that documents payment for every endpoint annotated with `Charge`:
 * `x-payment-info` (built by mppx's discovery generator, so amounts are in base units) and a 402 response, plus
 * `x-service-info` at the root. `methods` are the payment methods given to `Mpp.layer`.
 *
 * `const Api = MppOpenApi.annotate(HttpApi.make("api").add(...), { methods })`
 */
export const annotate = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  options: { readonly methods: Mppx.Methods; readonly serviceInfo?: ServiceInfo | undefined }
): HttpApi.HttpApi<Id, Groups> =>
  api.annotate(OpenApi.Transform, (spec: Spec): Spec => {
    // Discovery needs no secret, but mppx requires one to build its handlers.
    const secretKey = Array.map(Array.fromIterable(crypto.getRandomValues(new Uint8Array(32))), (byte) =>
      String.padStart(2, "0")(byte.toString(16))
    )

    const charge = chargeHandler(
      Mppx.create({ methods: options.methods, realm: "discovery", secretKey: Array.join(secretKey, "") })
    )

    const routes: Array<{ handler: ReturnType<typeof charge>; method: string; path: string }> = []
    HttpApi.reflect(api, {
      onGroup() {},
      onEndpoint({ endpoint }) {
        const price = Context.getOrUndefined(endpoint.annotations, Charge)

        if (price === undefined) return
        routes.push({
          handler: charge(chargeRequest(price)),
          method: endpoint.method,
          path: String.replace(/:(\w+)\??/g, "{$1}")(endpoint.path)
        })
      }
    })

    // SAFETY: `generate` returns an OpenAPI document whose `paths` map each path to its operations by method.
    const discovery = generate(
      { methods: options.methods.flat(), realm: "discovery" },
      { routes, serviceInfo: options.serviceInfo }
    ) as { paths: Record<string, Record<string, Operation>>; "x-service-info"?: unknown }

    for (const [path, operations] of Record.toEntries(discovery.paths)) {
      for (const [method, operation] of Record.toEntries(operations)) {
        const target = spec.paths?.[path]?.[method]

        if (target === undefined) continue
        target["x-payment-info"] = operation["x-payment-info"]
        target.responses ??= {}
        target.responses["402"] ??= { description: "Payment Required" }
      }
    }

    if (discovery["x-service-info"] !== undefined) spec["x-service-info"] = discovery["x-service-info"]

    return spec
  })
