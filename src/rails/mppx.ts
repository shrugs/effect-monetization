import type { Mppx } from "mppx/server"

import { defined } from "../internal.ts"
import type { Price } from "../Monetization.ts"

/** `options` are a charge's: its request fields, and `scope`, `expires` and `meta`. */
type ChargeHandler = (
  options: Readonly<Record<string, string | Readonly<Record<string, string>>>>
) => (input: Request) => Promise<{ readonly status: 402; readonly challenge: Response } | { readonly status: 200 }>

/** The `charge` intent handler of an mppx instance (several charge methods are composed into one). */
export const chargeHandler = (mppx: Mppx.Mppx): ChargeHandler => {
  // SAFETY: mppx adds a `charge` handler with this signature when a method has the charge intent (composing several),
  // and `Mppx.Mppx` cannot name it for an arbitrary `Methods`; its absence is checked below.
  const charge = (mppx as { charge?: ChargeHandler }).charge

  if (charge === undefined) throw new Error("effect-monetization: no payment method with the charge intent")

  return charge
}

/** The fields of `price` that are mppx's `charge` request, without the undefined ones so method defaults apply. */
export const chargeRequest = (price: Price): Record<string, string> =>
  defined({ amount: price.amount, description: price.description, externalId: price.externalId })
