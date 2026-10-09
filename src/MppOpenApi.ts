import { Context } from "effect"
import { HttpApi, type HttpApiGroup } from "effect/http-api"
import { generate, type ServiceInfo } from "mppx/discovery"
import { Mppx } from "mppx/server"
import { Charge, chargeHandler, defined } from "./Mpp.ts"

/**
 * An `OpenApi.Transform` that documents payment for every endpoint annotated with `Charge`: `x-payment-info` (built by
 * mppx's discovery generator, so amounts are in base units) and a 402 response, plus `x-service-info` at the root.
 * `methods` are the payment methods given to `Mpp.layer`.
 *
 * `HttpApi.make("api").add(...).annotate(OpenApi.Transform, MppOpenApi.transform(api, { methods }))`
 */
type Operation = Record<string, unknown> & { responses?: Record<string, unknown> }

export const transform =
  <Id extends string, Groups extends HttpApiGroup.Constraint>(
    api: HttpApi.HttpApi<Id, Groups>,
    options: { readonly methods: Mppx.Methods; readonly serviceInfo?: ServiceInfo | undefined }
  ) =>
  (spec: Record<string, unknown>): Record<string, unknown> => {
    // Discovery needs no secret, but mppx requires one to build its handlers.
    const secretKey = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, "0")
    )
    const charge = chargeHandler(
      Mppx.create({ methods: options.methods, realm: "discovery", secretKey: secretKey.join("") })
    )
    const routes: Array<{ handler: ReturnType<typeof charge>; method: string; path: string }> = []
    HttpApi.reflect(api, {
      onGroup() {},
      onEndpoint({ endpoint }) {
        const price = Context.getOrUndefined(endpoint.annotations, Charge)
        if (price === undefined) return
        routes.push({
          handler: charge(defined({ ...price })),
          method: endpoint.method,
          path: endpoint.path.replace(/:(\w+)\??/g, "{$1}")
        })
      }
    })
    const discovery = generate(
      { methods: options.methods.flat(), realm: "discovery" },
      { routes, ...(options.serviceInfo !== undefined && { serviceInfo: options.serviceInfo }) }
    ) as { paths: Record<string, Record<string, Record<string, unknown>>>; "x-service-info"?: unknown }

    const paths = spec.paths as Record<string, Record<string, Operation> | undefined>
    for (const [path, operations] of Object.entries(discovery.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        const target = paths[path]?.[method]
        if (target === undefined) continue
        target["x-payment-info"] = operation["x-payment-info"]
        target.responses ??= {}
        target.responses["402"] ??= { description: "Payment Required" }
      }
    }
    if (discovery["x-service-info"] !== undefined) spec["x-service-info"] = discovery["x-service-info"]
    return spec
  }
