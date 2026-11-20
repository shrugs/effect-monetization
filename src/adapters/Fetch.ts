import { Effect, Record } from "effect"

import { Carrier, Monetization, type PaymentRequired, type Price, type Receipt } from "../Monetization.ts"

/** `response` with the receipt's headers, marked private: receipts are per client. */
export const stamp = (response: Response, receipt: Receipt): Response => {
  const headers = new Headers(response.headers)
  const cacheControl = headers.get("cache-control")

  for (const [name, value] of Record.toEntries(receipt.headers)) headers.set(name, value)

  if (cacheControl === null) headers.set("cache-control", "private")
  else if (!/\bprivate\b/i.test(cacheControl)) headers.set("cache-control", `${cacheControl}, private`)

  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** The 402 that answers an unpaid request: each rail's challenge header, and the challenges as JSON. */
export const challenge = (error: PaymentRequired): Response =>
  Response.json(
    { message: error.message, data: error.data },
    { status: 402, headers: { ...error.headers, "cache-control": "no-store" } }
  )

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
