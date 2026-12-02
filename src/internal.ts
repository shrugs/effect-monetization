import { Predicate, Record } from "effect"

import type { PaymentRequired } from "./index.ts"

/** `fields` without the undefined ones. */
export const defined = <A>(fields: Readonly<Record<string, A | undefined>>): Record<string, A> =>
  Record.filter(fields, Predicate.isNotUndefined)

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
