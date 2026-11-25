import { Array, Result } from "effect"
import type { Mppx } from "mppx/server"

import { defined } from "../internal.ts"
import type { Price } from "../Monetization.ts"

type Options = Readonly<Record<string, string | Readonly<Record<string, string>>>>

type Handler = (
  input: Request
) => Promise<{ readonly status: 402; readonly challenge: Response } | { readonly status: 200 }>

/**
 * The fields of `price` that are mppx's `charge` request for the method `key` (all of them without one), which `price.methods` can
 * give its own amount and description. Without the undefined ones, so method defaults apply.
 */
export const chargeRequest = (price: Price, key?: string): Record<string, string> => {
  const own = key === undefined ? undefined : price.methods?.[key]

  return defined({
    amount: own?.amount ?? price.amount,
    description: own?.description ?? price.description,
    externalId: price.externalId
  })
}

/**
 * The handler of an mppx instance that offers `price` on every charge method, each at its own amount. `options` are
 * the charge's `scope`, `expires` and `meta`.
 */
export const chargeHandler = (mppx: Mppx.Mppx) => {
  // SAFETY: mppx adds a `charge` handler with this signature when a method has the charge intent (composing several),
  // and `Mppx.Mppx` cannot name it for an arbitrary `Methods`; its absence is checked below.
  const charge = (mppx as { charge?: (options: Options) => Handler }).charge

  // SAFETY: `compose` takes each configured method's key with its options, which `Mppx.Mppx` types by its `Methods`.
  const compose = (entries: ReadonlyArray<readonly [key: string, options: Options]>) =>
    (mppx.compose as (...entries: ReadonlyArray<readonly [key: string, options: Options]>) => Handler)(...entries)

  // SAFETY: the configured methods, flattened; for an arbitrary `Methods` their type is `never`.
  const methods = mppx.methods as ReadonlyArray<{ readonly name: string; readonly intent: string }>

  if (charge === undefined) throw new Error("effect-monetization: no payment method with the charge intent")

  // mppx's key for a method is `"<name>/<intent>"`.
  const keys = Array.dedupe(
    Array.filterMap(methods, ({ name, intent }) =>
      intent === "charge" ? Result.succeed(`${name}/${intent}`) : Result.failVoid
    )
  )

  return (price: Price, options: Options = {}): Handler => {
    // Every method at the one amount is mppx's own `charge`.
    if (price.methods === undefined) return charge({ ...chargeRequest(price), ...options })

    return compose(Array.map(keys, (key) => [key, { ...chargeRequest(price, key), ...options }] as const))
  }
}
