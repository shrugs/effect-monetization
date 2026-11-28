// Pays the example app (examples/server.ts) for real, on testnets: every adapter (HttpApi, a hand-routed Request,
// an MCP tool) over each rail (MPP on Tempo's testnet, x402 with USDC on Base Sepolia), and
// checks each payment's transaction on its chain. x402 is settled by x402.org's facilitator, and once more by
// Coinbase CDP's, which needs a CDP API key (`COINBASE_API_KEY_ID`, `COINBASE_API_KEY_SECRET`). MPP's Stripe method is
// paid once in Stripe's test mode, by a Shared Payment Token (SPT) for a test card, minted with a test-mode secret key
// (`STRIPE_SECRET_KEY`) of an account with SPT preview access. Run: `bun run e2e`.
//
// MPP is paid by a fresh account funded from Tempo's faucet. x402 is paid by the wallet whose key is in 1Password
// (`X402_PAYER_KEY`, .env.e2e); it needs Base Sepolia USDC (https://faucet.circle.com) and pays itself, so its
// balance lasts. Coinbase CDP's facilitator refuses a payment to its own payer, so the one it settles ($0.001 a run)
// goes to a second testnet wallet (`X402_RECIPIENT_KEY`), which can send it back.
//
// Artifacts in .e2e/: summary.md (each payment's transaction) and results.json (vitest's report).
import { mkdir, writeFile } from "node:fs/promises"

import { x402Client } from "@x402/core/client"
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http"
import type { PaymentPayload } from "@x402/core/types"
import { toClientEvmSigner } from "@x402/evm"
import { ExactEvmScheme } from "@x402/evm/exact/client"
import { Config, Effect, Layer, ManagedRuntime, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Challenge, Credential, Mcp, Receipt } from "mppx"
import { Mppx, stripe as stripePayer, tempo } from "mppx/client"
import { Store, stripe, tempo as tempoMethod } from "mppx/server"
import { createPublicClient, erc20Abi, formatUnits, type Hex, http, isHex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { baseSepolia, tempoModerato } from "viem/chains"
import { Actions } from "viem/tempo"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { serve } from "../examples/server.ts"
import { challenge, pay, stamp } from "../src/fetch.ts"
import { Monetization, type Price } from "../src/index.ts"
import { Mpp } from "../src/mpp.ts"
import { X402 } from "../src/x402.ts"
import { facilitator as cdpFacilitator } from "./cdp.ts"

const BASE = "http://localhost"

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"

/** Five x402 payments of $0.001. */
const NEEDED = 5_000n

const key = process.env.X402_PAYER_KEY

if (key === undefined || !isHex(key)) {
  throw new Error("X402_PAYER_KEY isn't set: run `bun run e2e`, which reads it from 1Password")
}

const cdpKey = { id: process.env.COINBASE_API_KEY_ID, secret: process.env.COINBASE_API_KEY_SECRET }

if (cdpKey.id === undefined || cdpKey.secret === undefined) {
  throw new Error("COINBASE_API_KEY_ID and COINBASE_API_KEY_SECRET aren't set: run `bun run e2e`")
}

const recipientKey = process.env.X402_RECIPIENT_KEY

if (recipientKey === undefined || !isHex(recipientKey)) {
  throw new Error("X402_RECIPIENT_KEY isn't set: run `bun run e2e`, which reads it from 1Password")
}

const stripeKey = process.env.STRIPE_SECRET_KEY

if (stripeKey === undefined || !/^[rs]k_test_/.test(stripeKey)) {
  throw new Error("STRIPE_SECRET_KEY isn't a test-mode key: run `bun run e2e`, which reads it from 1Password")
}

const x402Payer = privateKeyToAccount(key)

const x402Recipient = privateKeyToAccount(recipientKey)

const mppPayer = privateKeyToAccount(generatePrivateKey())

const { handler, dispose } = serve(x402Payer.address)

/** The app, called as `fetch` would call it. */
const app = (input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init))

/** x402 alone, settled by Coinbase CDP's facilitator. CDP refuses a payment to its own payer, so this one has another recipient. */
const cdp = ManagedRuntime.make(
  X402.layer({
    recipient: x402Recipient.address,
    network: "eip155:84532",
    facilitator: cdpFacilitator({ id: cdpKey.id, secret: Redacted.make(cdpKey.secret) })
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provideMerge(Monetization.layer))
)

/** A hand-routed Request paid through `cdp`. */
const cdpApp = (init?: RequestInit) =>
  cdp.runPromise(
    pay({ amount: "0.001", description: "Settled by CDP" }, new Request(`${BASE}/cdp`, init)).pipe(
      Effect.map((receipt) => stamp(Response.json({ payment: receipt.reference }), receipt)),
      Effect.catchTag("PaymentRequired", (error) => Effect.succeed(challenge(error)))
    )
  )

// ── Stripe ────────────────────────────────────────────────────────────────────

const STRIPE = "https://api.stripe.com/v1"

/** The Stripe API version that has SPTs, which are in preview. */
const STRIPE_VERSION = "2026-07-29.preview"

const stripeHeaders = { authorization: `Basic ${btoa(`${stripeKey}:`)}`, "stripe-version": STRIPE_VERSION }

const stripeMethods = [
  tempoMethod.charge({ testnet: true, recipient: x402Payer.address, store: Store.memory() }),
  stripe.charge({
    secretKey: stripeKey,
    // The test helper grants its token to the key's own account, so the profile the challenge names isn't read.
    networkId: "internal",
    paymentMethodTypes: ["card"],
    currency: "usd",
    decimals: 2
  })
]

/** Under Stripe's minimum charge on Tempo, and at it by card. */
const stripePrice: Price<Mpp.MethodKey<typeof stripeMethods>> = {
  amount: "0.001",
  description: "Paid by SPT",
  methods: { "stripe/charge": { amount: "0.50" } }
}

/** MPP alone, with Stripe's method beside Tempo's. */
const spt = ManagedRuntime.make(
  Mpp.layer({ methods: stripeMethods, secretKey: Config.Redacted("MPP_SECRET_KEY") }).pipe(
    Layer.provideMerge(Monetization.layer)
  )
)

/** A hand-routed Request paid through `spt`. */
const sptApp = (input: string | URL | Request, init?: RequestInit) =>
  spt.runPromise(
    pay(stripePrice, new Request(input, init)).pipe(
      Effect.map((receipt) => stamp(Response.json({ payment: receipt.reference, method: receipt.method }), receipt)),
      Effect.catchTag("PaymentRequired", (error) => Effect.succeed(challenge(error)))
    )
  )

const Minted = Schema.Struct({ id: Schema.String })

const PaymentIntent = Schema.Struct({ status: Schema.String, amount: Schema.Number, currency: Schema.String })

/** Pays Stripe challenges with an SPT for Stripe's test Visa, minted by its test helper as the paying agent's wallet would. */
const stripeClient = Mppx.create({
  methods: [
    stripePayer.charge({
      paymentMethod: "pm_card_visa",
      createToken: async ({ amount, currency, expiresAt, paymentMethod }) => {
        const response = await fetch(`${STRIPE}/test_helpers/shared_payment/granted_tokens`, {
          method: "POST",
          headers: stripeHeaders,
          body: new URLSearchParams({
            payment_method: paymentMethod ?? "",
            "usage_limits[currency]": currency,
            "usage_limits[max_amount]": amount,
            "usage_limits[expires_at]": String(expiresAt)
          })
        })

        expect(response.status, await response.clone().text()).toBe(200)

        return Schema.decodeUnknownSync(Minted)(await response.json()).id
      }
    })
  ],
  polyfill: false,
  fetch: Object.assign(sptApp, { preconnect: fetch.preconnect })
})

const base = createPublicClient({ chain: baseSepolia, transport: http() })

const tempoChain = createPublicClient({ chain: tempoModerato, transport: http() })

/** What summary.md lists: each payment's transaction. */
const payments: Array<string> = []

// ── payers ────────────────────────────────────────────────────────────────────

const mpp = Mppx.create({
  methods: [tempo({ account: mppPayer })],
  polyfill: false,
  fetch: Object.assign(app, { preconnect: fetch.preconnect })
})

const mppCharge = tempo.charge({ account: mppPayer })

const x402From = (account: ReturnType<typeof privateKeyToAccount>) =>
  x402Client.fromConfig({
    schemes: [{ network: "eip155:84532", client: new ExactEvmScheme(toClientEvmSigner(account)) }]
  })

const x402 = x402From(x402Payer)

/** The transaction an MPP receipt names, once it has succeeded on Tempo. */
const onTempo = async (route: string, reference: string) => {
  expect(isHex(reference), `receipt reference ${reference}`).toBe(true)
  // SAFETY: checked above to be hex; a receipt's reference is the payment's transaction hash.
  const mined = await tempoChain.waitForTransactionReceipt({ hash: reference as Hex })

  expect(mined.status).toBe("success")
  payments.push(`${route}, MPP: ${reference} (Tempo testnet, block ${mined.blockNumber})`)
}

/** The transaction an x402 receipt names, once it has succeeded on Base Sepolia. */
const onBase = async (route: string, transaction: string) => {
  expect(isHex(transaction), `x402 transaction ${transaction}`).toBe(true)
  // SAFETY: checked above to be hex; x402's settle response names the payment's transaction hash.
  const mined = await base.waitForTransactionReceipt({ hash: transaction as Hex })

  expect(mined.status).toBe("success")
  payments.push(`${route}, x402: https://sepolia.basescan.org/tx/${transaction} (block ${mined.blockNumber})`)
}

// ── MCP ───────────────────────────────────────────────────────────────────────

const RpcMessage = Schema.Struct({
  result: Schema.optionalKey(
    Schema.Struct({
      isError: Schema.optionalKey(Schema.Boolean),
      structuredContent: Schema.optionalKey(Schema.Unknown),
      content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
      _meta: Schema.optionalKey(
        Schema.Struct({
          [Mcp.receiptMetaKey]: Schema.optionalKey(Schema.Struct({ reference: Schema.String })),
          [X402.RESPONSE_META]: Schema.optionalKey(Schema.Struct({ transaction: Schema.String }))
        })
      )
    })
  ),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.Struct({
        httpStatus: Schema.Literal(402),
        challenges: Schema.Array(Schema.Unknown),
        x402: Schema.Struct({ accepts: Schema.Array(Schema.Unknown) })
      })
    })
  )
})

/** The credential a tool call carries in its `_meta`. */
interface CallMeta {
  readonly [Mcp.credentialMetaKey]?: Credential.Credential
  readonly [X402.PAYMENT_META]?: PaymentPayload
}

const callTool = async (id: string | undefined, meta: CallMeta = {}) => {
  const response = await app(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "order"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "order",
        arguments: { id },
        _meta: {
          ...meta,
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "0" }
        }
      }
    })
  })

  const raw: unknown = await response.json()

  return { raw, message: Schema.decodeUnknownSync(RpcMessage)(raw) }
}

/** The -32042 an unpaid `order` call fails with: its x402 half parsed, its MPP challenges as sent. */
const mcpChallenge = async (id: string) => {
  const { raw, message } = await callTool(id)

  expect(message.error?.code).toBe(-32042)

  const { error } = Schema.decodeUnknownSync(
    Schema.Struct({ error: Schema.Struct({ data: Schema.Struct({ x402: Schema.Json }) }) })
  )(raw)

  // x402's own parser for a PaymentRequired, which reads it as the PAYMENT-REQUIRED header carries it: base64 JSON.
  const required = decodePaymentRequiredHeader(Buffer.from(JSON.stringify(error.data.x402)).toString("base64"))

  return { message: message.error?.message ?? "", required, challenges: message.error?.data.challenges ?? [] }
}

// ── the run ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await mkdir(".e2e", { recursive: true })
  await Actions.faucet.fundSync(tempoChain, { account: mppPayer })
})

afterAll(async () => {
  await dispose()
  await cdp.dispose()
  await spt.dispose()

  await writeFile(
    ".e2e/summary.md",
    [
      `# effect-monetization e2e, ${new Date().toISOString()}`,
      "",
      `x402 payer ${x402Payer.address}, CDP recipient ${x402Recipient.address} (Base Sepolia); MPP payer ${mppPayer.address} (Tempo testnet).`,
      "",
      ...payments.map((line) => `- ${line}`),
      ""
    ].join("\n")
  )
})

describe("the example app", () => {
  it("has an x402 payer holding Base Sepolia USDC", async () => {
    const balance = await base.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [x402Payer.address]
    })

    expect(
      balance,
      `${x402Payer.address} holds ${formatUnits(balance, 6)} USDC: fund it at https://faucet.circle.com`
    ).toBeGreaterThanOrEqual(NEEDED)
  })

  it("serves an unpriced endpoint for free", async () => {
    const response = await app(`${BASE}/health`)

    expect(response.status).toBe(200)
  })

  it("answers an unpaid request 402 with both rails' challenges", async () => {
    const response = await app(`${BASE}/fortune`)

    expect(response.status).toBe(402)
    const challenge = Challenge.fromResponseList(response)[0]
    const offer = decodePaymentRequiredHeader(response.headers.get("payment-required") ?? "").accepts[0]

    expect(challenge).toMatchObject({ method: "tempo", intent: "charge" })
    expect(offer).toMatchObject({ network: "eip155:84532", amount: "1000", payTo: x402Payer.address })
  })
})

describe.each([
  { route: "HttpApi endpoint", path: "/fortune", method: "GET" },
  { route: "HttpApi endpoint that reads its payment", path: "/oracle", method: "POST" },
  { route: "hand-routed Request", path: `/orders/e2e-${Date.now()}`, method: "POST" }
])("$route", ({ route, path, method }) => {
  const url = `${BASE}${path}`

  it("is paid over MPP", async () => {
    const response = await mpp.fetch(url, { method })

    expect(response.status, await response.clone().text()).toBe(200)
    await onTempo(route, Receipt.fromResponse(response).reference)
  })

  it("is paid over x402", async () => {
    const unpaid = await app(url, { method })

    expect(unpaid.status).toBe(402)
    const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "")
    const payload = await x402.createPaymentPayload(required)
    const response = await app(url, { method, headers: { "payment-signature": encodePaymentSignatureHeader(payload) } })

    expect(response.status, await response.clone().text()).toBe(200)
    const settled = decodePaymentResponseHeader(response.headers.get("payment-response") ?? "")

    expect(settled.success).toBe(true)
    await onBase(route, settled.transaction)
  })
})

describe("hand-routed Request settled by Coinbase CDP's facilitator", () => {
  const signatureFor = async (payer: ReturnType<typeof x402From>) => {
    const unpaid = await cdpApp()

    expect(unpaid.status).toBe(402)
    const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required") ?? "")

    return encodePaymentSignatureHeader(await payer.createPaymentPayload(required))
  }

  it("is paid over x402", async () => {
    const response = await cdpApp({ headers: { "payment-signature": await signatureFor(x402) } })

    expect(response.status, await response.clone().text()).toBe(200)
    const settled = decodePaymentResponseHeader(response.headers.get("payment-response") ?? "")

    expect(settled.success).toBe(true)
    await onBase("hand-routed Request, settled by Coinbase CDP", settled.transaction)
  })

  it("refuses a payment from an unfunded wallet with the reason and a fresh challenge", async () => {
    const broke = x402From(privateKeyToAccount(generatePrivateKey()))
    const response = await cdpApp({ headers: { "payment-signature": await signatureFor(broke) } })

    expect(response.status, await response.clone().text()).toBe(402)
    const refusal = decodePaymentRequiredHeader(response.headers.get("payment-required") ?? "")

    expect(refusal.error).toMatch(/^x402: /)
    expect(refusal.accepts.length).toBeGreaterThan(0)
  })
})

describe("hand-routed Request with MPP's Stripe method", () => {
  const url = `${BASE}/spt`

  it("offers Tempo and Stripe each at its own amount", async () => {
    const response = await sptApp(url)

    expect(response.status).toBe(402)

    // Tempo offers a challenge per currency it takes.
    const offered = Challenge.fromResponseList(response).map(({ method, request }) => [method, request.amount])

    expect(Object.fromEntries(offered)).toEqual({ tempo: "1000", stripe: "50" })
  })

  it("is paid by a Shared Payment Token", async () => {
    const response = await stripeClient.fetch(url)

    expect(response.status, await response.clone().text()).toBe(200)
    const receipt = Receipt.fromResponse(response)

    expect(receipt.method).toBe("stripe")
    expect(await response.json()).toEqual({ payment: receipt.reference, method: "stripe" })

    // The receipt's reference is the PaymentIntent the SPT paid.
    const intent = await fetch(`${STRIPE}/payment_intents/${receipt.reference}`, { headers: stripeHeaders })

    expect(Schema.decodeUnknownSync(PaymentIntent)(await intent.json())).toEqual({
      status: "succeeded",
      amount: 50,
      currency: "usd"
    })

    payments.push(
      `hand-routed Request, MPP by Stripe SPT: https://dashboard.stripe.com/test/payments/${receipt.reference}`
    )
  })
})

describe("MCP tool", () => {
  const route = "MCP tool"

  it("fails an unpaid call with JSON-RPC -32042 offering both rails", async () => {
    const { required, challenges } = await mcpChallenge("mcp-unpaid")

    expect(required.accepts[0]).toMatchObject({ network: "eip155:84532", amount: "1000" })
    expect(challenges.length).toBeGreaterThan(0)
  })

  it("is paid over MPP", async () => {
    const { challenges } = await mcpChallenge("mcp-mpp")
    const challenge = Challenge.from(Challenge.Schema.parse(challenges[0]), { methods: [mppCharge] })
    const credential = Credential.deserialize(await mppCharge.createCredential({ challenge, context: {} }))
    const { raw, message } = await callTool("mcp-mpp", { [Mcp.credentialMetaKey]: credential })
    const reference = message.result?._meta?.[Mcp.receiptMetaKey]?.reference ?? ""

    expect(message.result?.isError, JSON.stringify(raw)).not.toBe(true)
    expect(message.result?.structuredContent).toMatchObject({ rail: "mpp", payment: reference })
    await onTempo(route, reference)
  })

  it("is paid over x402", async () => {
    const { required } = await mcpChallenge("mcp-x402")
    const payload = await x402.createPaymentPayload(required)
    const { raw, message } = await callTool("mcp-x402", { [X402.PAYMENT_META]: payload })
    const transaction = message.result?._meta?.[X402.RESPONSE_META]?.transaction ?? ""

    expect(message.result?.isError, JSON.stringify(raw)).not.toBe(true)
    expect(message.result?.structuredContent).toMatchObject({ rail: "x402", payment: transaction })
    await onBase(route, transaction)
  })

  it("refuses a payment from an unfunded wallet as x402's isError result, with the reason and a fresh challenge", async () => {
    const { required } = await mcpChallenge("mcp-broke")
    const broke = x402From(privateKeyToAccount(generatePrivateKey()))

    const { raw, message } = await callTool("mcp-broke", {
      [X402.PAYMENT_META]: await broke.createPaymentPayload(required)
    })

    expect(message.result?.isError, JSON.stringify(raw)).toBe(true)

    // x402's own parser for a PaymentRequired, which reads it as the PAYMENT-REQUIRED header carries it: base64 JSON.
    const refusal = decodePaymentRequiredHeader(
      Buffer.from(JSON.stringify(message.result?.structuredContent)).toString("base64")
    )

    expect(refusal.error).toMatch(/^x402: /)
    expect(refusal.accepts.length).toBeGreaterThan(0)
    expect(JSON.parse(message.result?.content[0]?.text ?? "null")).toEqual(message.result?.structuredContent)
  })

  it("doesn't charge a call its price function doesn't price", async () => {
    const { message } = await callTool(undefined)

    expect(message.result?.isError).toBe(true)
  })
})
