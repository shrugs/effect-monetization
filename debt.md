# Debt

## x402 asks the facilitator twice per paid call

`X402.settle` (src/rails/X402.ts) calls `server.verifyPayment` (POST `/verify`) and then, with nothing in between,
`server.settlePayment` (POST `/settle`). x402 splits the two so a server can do its work between them; this library
settles before the handler runs, so the verify only adds a facilitator round-trip to every paid x402 call.

Dropping it means calling `settlePayment` alone and refusing on `!settled.success`, which the code already does; the
payer then comes from `settled.payer` only.

It stays because nothing in the x402 spec obliges a facilitator's `/settle` to verify the payment again, and the
refusal a payer reads comes from `/verify` (`invalidMessage`). Before removing it, confirm for each facilitator in use
(x402.org's, Coinbase CDP's) that `/settle` rejects an invalid payment and says why.
