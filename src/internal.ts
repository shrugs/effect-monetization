import { Record } from "effect"
import type { Mppx } from "mppx/server"

import type { ChargeOptions } from "./Mpp.ts"

type ChargeHandler = (
  options: Record<string, string>
) => (input: Request) => Promise<{ readonly status: 402; readonly challenge: Response } | { readonly status: 200 }>

/** The `charge` intent handler of an mppx instance (several charge methods are composed into one). */
export const chargeHandler = (mppx: Mppx.Mppx): ChargeHandler => {
  // SAFETY: mppx adds a `charge` handler with this signature when a method has the charge intent (composing several),
  // and `Mppx.Mppx` cannot name it for an arbitrary `Methods`; its absence is checked below.
  const charge = (mppx as { charge?: ChargeHandler }).charge

  if (charge === undefined) throw new Error("effect-mppx: no payment method with the charge intent")

  return charge
}

/** `options` without its undefined fields, so they don't override method defaults. */
export const defined = (options: Record<string, string | undefined>): Record<string, string> =>
  Record.filter(options, (value) => value !== undefined)

/** The fields of `price` that are mppx's `charge` options; anything else in `ChargeOptions` stays out of mppx. */
export const chargeRequest = (price: ChargeOptions): Record<string, string> =>
  defined({
    amount: price.amount,
    currency: price.currency,
    recipient: price.recipient,
    description: price.description
  })
