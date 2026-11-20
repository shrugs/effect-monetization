import { Predicate, Record } from "effect"

/** `fields` without the undefined ones. */
export const defined = <A>(fields: Readonly<Record<string, A | undefined>>): Record<string, A> =>
  Record.filter(fields, Predicate.isNotUndefined)
