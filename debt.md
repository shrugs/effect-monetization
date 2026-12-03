# Debt

## x402 asks the facilitator twice per paid call

For `Monetization.pay`, the x402 rail (src/rails/X402.ts) asks the facilitator to verify (POST `/verify`) and then,
with nothing in between, to settle (POST `/settle`). x402 splits the two so a server can do its work between them; `pay` settles before
the handler runs, so there the verify only adds a facilitator round-trip to every paid x402 call. (`verify` and
`settleAfter` do work between them, as x402 intends.)

Dropping it means asking for `/settle` alone and refusing on `!settled.success`, which the code already does; the
payer then comes from `settled.payer` only.

It stays because nothing in the x402 spec obliges a facilitator's `/settle` to verify the payment again, and the
refusal a payer reads comes from `/verify` (`invalidMessage`).

Tried against both facilitators in use (2026-12-02), with a payment from an unfunded wallet sent to `/settle` alone:

- Coinbase CDP's refuses it with HTTP 400 and a body without `transaction`, which reads the same as `/verify`'s:
  `contract call failed: unable to call contract: execution reverted`.
- x402.org's refuses it, but says less: `transferWithAuthorization reverted. Contract Call: …`, where `/verify` gives
  the revert's reason (`ERC20: transfer amount exceeds balance`).

So dropping it costs x402.org's payers the reason they were refused.
