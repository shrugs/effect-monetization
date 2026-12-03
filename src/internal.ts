import { Predicate, Record, String as Str } from "effect"

import type { PaymentRequired } from "./index.ts"

/** `fields` without the undefined ones. */
export const defined = <A>(fields: Readonly<Record<string, A | undefined>>): Record<string, A> =>
  Record.filter(fields, Predicate.isNotUndefined)

/** How many decimals a dollar amount has, trailing zeros not counted; `undefined` when it isn't a plain decimal. */
export const decimalsOf = (amount: string): number | undefined => {
  const match = /^\d+(?:\.(\d+))?$/.exec(amount)

  return match === null ? undefined : Str.replace(/0+$/, "")(match[1] ?? "").length
}

/** `cacheControl` marked private: a response that carries a receipt is for one client. */
export const privateCacheControl = (cacheControl: string | null | undefined): string => {
  if (cacheControl === null || cacheControl === undefined) return "private"

  return /\bprivate\b/i.test(cacheControl) ? cacheControl : `${cacheControl}, private`
}

/** The 402 that answers `error` over HTTP: its JSON body, and every rail's challenge header. Never cached. */
export const challengeOf = (error: PaymentRequired) => ({
  body: { message: error.message, refusedBy: error.refusedBy, data: error.data },
  init: { status: 402, headers: { ...error.headers, "cache-control": "no-store" } }
})
