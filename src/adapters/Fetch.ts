import { Effect, Record } from "effect"

import { Carrier, Monetization, type PaymentRequired, type Price, type Receipt } from "../Monetization.ts"
import { challengeOf, privateCacheControl } from "./internal.ts"

/** `response` with the receipt's headers, marked private: receipts are per client. */
export const stamp = (response: Response, receipt: Receipt): Response => {
  const headers = new Headers(response.headers)

  for (const [name, value] of Record.toEntries(receipt.headers)) headers.set(name, value)

  headers.set("cache-control", privateCacheControl(headers.get("cache-control")))

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** The 402 that answers an unpaid request: each rail's challenge header, and the challenges as JSON. */
export const challenge = (error: PaymentRequired): Response => {
  const { body, headers } = challengeOf(error)

  return Response.json(body, { status: 402, headers })
}

/**
 * Takes the payment a hand-routed `Request` carries for `price`, before the work: `stamp` the response with the
 * receipt once the work is done. Without a valid credential it fails with `PaymentRequired`; answer `challenge` of it.
 */
export const pay = Effect.fn("Fetch.pay")(function* (price: Price, request: Request) {
  const monetization = yield* Monetization

  return yield* monetization.pay(
    price,
    Carrier.Http({ method: request.method, url: new URL(request.url), headers: request.headers })
  )
})

/**
 * Verifies the payment a hand-routed `Request` carries for `price` without taking it, for work that should be paid
 * for only if it succeeds: do the work, then run the verification's `settle` and `stamp` the response with its receipt.
 * Never settled, nothing is charged. Fails as `pay` does, and `settle` can still fail with a fresh `PaymentRequired`.
 */
export const verify = Effect.fn("Fetch.verify")(function* (price: Price, request: Request) {
  const monetization = yield* Monetization

  return yield* monetization.verify(
    price,
    Carrier.Http({ method: request.method, url: new URL(request.url), headers: request.headers })
  )
})
