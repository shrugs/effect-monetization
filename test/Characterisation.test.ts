/**
 * Pins what every adapter (a hand-routed Request, HttpApi, MCP) answers over both rails, against a fake facilitator
 * and fake MPP methods, as a snapshot of each scenario: its answer, the payment events and facilitator calls it
 * caused, and the levels of what it logged. Failure modes this covers:
 * - what a payer is sent changes: a challenge, a refusal's reason, a receipt, or the header or `_meta` key it is in;
 * - what a facilitator is sent changes, or it is asked more or fewer times;
 * - a payment is validated or taken at another moment: before a refusal, twice, or although nothing settled it;
 * - a failure that isn't the payer's becomes a 402, or a refusal becomes a defect;
 * - the two rails, or the two ways to charge (before the work, or after it), drift apart.
 *
 * Time and mppx's challenge nonces are fixed, so a run is deterministic.
 */
import {
  Array as Arr,
  Cause,
  Context,
  DateTime,
  Effect,
  Equal,
  Exit,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Option,
  Path,
  Record,
  Redacted,
  Result,
  Schema,
  String as Str
} from "effect"
import { McpProtocol, McpSchema, McpServer } from "effect/ai"
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Challenge, Credential, Errors, Mcp as MppMcp, Method, Receipt, z } from "mppx"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { challenge, pay, stamp, verify } from "../src/fetch.ts"
import { Charge, Payment } from "../src/http-api.ts"
import { Carrier, Monetization, Paid, PaymentRequired, type Price, Verified } from "../src/index.ts"
import { paywall } from "../src/mcp.ts"
import { Mpp } from "../src/mpp.ts"
import { X402 } from "../src/x402.ts"

vi.useFakeTimers({ toFake: ["Date"] })

vi.setSystemTime("2026-01-01T00:00:00Z")

// mppx draws each challenge's nonce from here.
vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
  if (array instanceof Uint8Array) array.fill(1)

  return array
})

type Json = Schema.Json

const JsonText = Schema.fromJsonString(Schema.Json)

const UnknownText = Schema.fromJsonString(Schema.Unknown)

/** How x402's HTTP headers carry a value: its JSON, base64-encoded. */
const Base64Json = Schema.StringFromBase64.pipe(Schema.decodeTo(JsonText))

// The codecs run as effects from this file's promise code: a value one can't read rejects, failing the scenario.

const toJson = (value: Json) => Effect.runPromise(Schema.encodeEffect(JsonText)(value))

const fromJson = (text: string) => Effect.runPromise(Schema.decodeEffect(JsonText)(text))

const toHeader = (value: Json) => Effect.runPromise(Schema.encodeEffect(Base64Json)(value))

const fromHeader = (header: string | null) => Effect.runPromise(Schema.decodeEffect(Base64Json)(header ?? ""))

/** The first way to pay an x402 challenge offers. */
const X402Required = Schema.Struct({ accepts: Schema.NonEmptyArray(Schema.Record(Schema.String, Schema.Json)) })

const acceptedOf = (required: Json) =>
  Effect.runPromise(Schema.decodeUnknownEffect(X402Required)(required).pipe(Effect.map(({ accepts }) => accepts[0])))

// ── fakes ─────────────────────────────────────────────────────────────────────

/** A facilitator's answer, made anew each time it is given. */
type Answer = () => Response

const said =
  (status: number, value: Json): Answer =>
  () =>
    Response.json(value, { status })

/** An answer that isn't JSON. */
const garbled =
  (status: number, body: string): Answer =>
  () =>
    new Response(body, { status })

const TX = "0x8e61f19d451b99adbb05deaf8536c674e3a01da170b76fceadf10101c6a3ee75"

const PAYER = "0xA91Cb5367DD45d8DE8957a3564E94f00C6C9c32B"

const NOT_FOUND = garbled(404, "")

const VALID = said(200, { isValid: true, payer: PAYER })

const SETTLEMENT = { success: true, transaction: TX, network: "eip155:84532", payer: PAYER }

const SETTLED = said(200, SETTLEMENT)

/** What a scenario sets up, and what it then saw. */
const world = {
  /** What the fake MPP methods and the handlers did, in order. */
  events: Arr.empty<string>(),
  /** Levels of what was logged. */
  logs: Arr.empty<string>(),
  /** What the facilitator was asked. */
  calls: Arr.empty<Json>(),
  /** The fake MPP methods refuse to settle. */
  failSettlement: false,
  /** The fake MPP method sends its payment and never learns whether it landed. */
  unknownSettlement: false,
  /** The facilitator's next answers to `/verify` and to `/settle`; once they run out, it takes the payment. */
  verify: Arr.empty<Answer>(),
  settle: Arr.empty<Answer>()
}

const reset = () => {
  world.events = []
  world.logs = []
  world.calls = []
  world.failSettlement = false
  world.unknownSettlement = false
  world.verify = []
  world.settle = []
}

const facilitator = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  const operation = Arr.lastNonEmpty(Str.split("/")(new URL(request.url).pathname))

  world.calls.push({
    url: request.url,
    authorization: request.headers.get("authorization"),
    body: await fromJson(await request.text())
  })

  const queued = operation === "verify" ? world.verify.shift() : world.settle.shift()
  const answer = queued ?? { verify: VALID, settle: SETTLED }[operation] ?? NOT_FOUND

  return answer()
}

const chargeMethod = <const Name extends string>(name: Name) =>
  Method.from({
    name,
    intent: "charge",
    schema: {
      credential: { payload: z.object({ token: z.string() }) },
      request: z.pipe(
        z.looseObject({
          amount: z.string(),
          currency: z.string(),
          decimals: z.number(),
          recipient: z.optional(z.string()),
          description: z.optional(z.string())
        }),
        z.transform(({ amount, decimals, ...rest }) => {
          const [whole, fraction = ""] = Str.split(amount, ".")

          return {
            ...rest,
            amount: BigInt(whole + Str.slice(0, decimals)(Str.padEnd(decimals, "0")(fraction))).toString()
          }
        })
      )
    }
  })

const receiptOf = (method: string, reference: string) =>
  Receipt.from({ method, reference, status: "success", timestamp: DateTime.formatIso(DateTime.nowUnsafe()) })

const defaults = { currency: "usd", decimals: 6, recipient: "acct_1" }

/** Validates before it settles, as Tempo does: "good" is valid, "crash" an infrastructure failure, the rest rejected. */
const testMethod = Method.toServer(chargeMethod("test"), {
  defaults,
  validate: async ({ credential, request }) => {
    world.events.push("validate")

    if (credential.payload.token === "crash") throw new Error("rpc timeout")

    if (credential.payload.token !== "good") throw new Errors.VerificationFailedError({ reason: "bad token" })

    return { challenge: credential.challenge, credential, details: {}, intent: "charge", method: "test", request }
  },
  broadcast: async () => {
    world.events.push("broadcast")

    if (world.failSettlement) throw new Errors.VerificationFailedError({ reason: "insufficient funds" })

    if (world.unknownSettlement) {
      throw new Errors.BroadcastOutcomeUnknownError({ cause: new Error("rpc timeout"), transactionHash: "0x1234" })
    }

    return receiptOf("test", "tx-1")
  }
})

/** Can't validate without charging, as a card can't, and isn't offered under $0.50. */
const cardMethod = Method.toServer(chargeMethod("card"), {
  defaults,
  canOffer: ({ request }) => BigInt(request.amount) >= 500_000n,
  broadcast: async () => {
    world.events.push("card-verify")

    if (world.failSettlement) throw new Errors.VerificationFailedError({ reason: "card declined" })

    return receiptOf("card", "pi_1")
  }
})

const mppRail = (requiresAuth: boolean) =>
  Mpp.layer({
    methods: [testMethod, cardMethod],
    realm: "test.local",
    secretKey: Redacted.make(Str.repeat(32)("s")),
    requiresAuth
  })

const X402Rail = X402.layer({
  recipient: "0x62De3aB20Ee5Ec1c912967a99f14cC8e549dEddb",
  network: "eip155:84532",
  facilitator: {
    url: "http://facilitator.test/x/",
    headers: (operation) => Effect.succeed({ authorization: `Bearer ${operation}` })
  }
}).pipe(
  Layer.provide(FetchHttpClient.layer),
  // SAFETY: FetchHttpClient only calls its fetch; bun's `fetch.preconnect`, which this lacks, is never read.
  Layer.provide(Layer.succeed(FetchHttpClient.Fetch, facilitator as typeof fetch))
)

/** `rails` opened on a `Monetization`, logging to `world.logs`. */
const opened = <E>(rails: Layer.Layer<never, E, Monetization>) =>
  rails.pipe(
    Layer.provideMerge(Monetization.layer),
    Layer.provide(Logger.layer([Logger.make(({ logLevel }) => void world.logs.push(logLevel))]))
  )

const BothRails = opened(Layer.mergeAll(mppRail(false), X402Rail))

// ── describing what happened ──────────────────────────────────────────────────

/** A 402's body, as far as its headers repeat it. */
const Challenged = Schema.Struct({ data: Schema.Record(Schema.String, Schema.Json) })

const Challenges = Schema.Array(Schema.String)

/**
 * A header as a snapshot records it. A 402 says its challenges again in its headers, so a header that agrees with
 * `data`, the body's, is recorded as a note that it does, and one that doesn't in full.
 */
const describeHeader = async (
  name: string,
  value: string,
  data: Option.Option<Readonly<Record<string, Json>>>
): Promise<Json> => {
  if (name === "payment-response") return fromHeader(value)

  if (name === "payment-required") {
    const decoded = await fromHeader(value)
    const same = Option.exists(data, (said) => Equal.equals(decoded, Record.remove(said, "challenges")))

    return same ? "‹the body's data, less its challenges›" : decoded
  }

  const same =
    name === "www-authenticate" &&
    data.pipe(
      Option.flatMap((said) => Schema.decodeUnknownOption(Challenges)(said["challenges"])),
      Option.exists((challenges) => Arr.join(challenges, ", ") === value)
    )

  return same ? "‹the body's challenges›" : value
}

const describeResponse = async (response: Response) => {
  const text = await response.text()
  const body = Option.getOrElse(Schema.decodeOption(JsonText)(text), (): Json => text)
  const data = Option.map(Schema.decodeUnknownOption(Challenged)(body), (challenged) => challenged.data)

  const headers = await Promise.all(
    Arr.map(Arr.fromIterable(response.headers), async ([name, value]): Promise<[string, Json]> => [
      name,
      await describeHeader(name, value, data)
    ])
  )

  return { status: response.status, headers: Record.fromEntries(headers), body }
}

/** How an effect ended: its value, the `PaymentRequired` it failed with, or the defect it died with. */
const outcome = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.match(exit, {
    onSuccess: (success) => ({ success }),
    onFailure: (cause) => {
      const error = Cause.squash(cause)

      if (Schema.is(PaymentRequired)(error)) {
        const { message, refusedBy, headers, data } = error

        return { required: { message, refusedBy, headers, data } }
      }

      return { defect: error instanceof Error ? `${error.name}: ${error.message}` : "not an Error" }
    }
  })

const scenario = <A>(name: string, run: () => Promise<A>) =>
  it(name, async () => {
    reset()
    const result = await run()

    expect({ result, events: world.events, calls: world.calls, logs: world.logs }).toMatchSnapshot()
  })

/**
 * The values most scenarios repeat (the challenges at the usual price, what the facilitator is then asked), by name.
 * A snapshot records a value equal to one as `‹its name›`, and "the standard values" pins each once, in full: a
 * scenario's value that drifts from the standard one no longer equals it, and is recorded in full again.
 */
const standard = {
  values: Arr.empty<readonly [name: string, value: Json]>(),
  /** How many of `values` snapshots abbreviate: all of them, but for the scenario pinning them. */
  abbreviated: Number.POSITIVE_INFINITY
}

const standardNameOf = <A>(value: A) =>
  Arr.findFirst(Arr.take(standard.values, standard.abbreviated), ([, known]) => Equal.equals(value, known))

expect.addSnapshotSerializer({
  test: (value) => Option.isSome(standardNameOf(value)),
  serialize: (value) => Option.match(standardNameOf(value), { onNone: () => "", onSome: ([name]) => `‹${name}›` })
})

// ── paying ────────────────────────────────────────────────────────────────────

/** A 402's challenges: MPP's, and the first way to pay x402's. */
interface Offered {
  readonly mpp: ReadonlyArray<Challenge.Challenge>
  readonly x402: Readonly<Record<string, Json>>
}

const mppCredential = (offered: Offered, method: string, token: string | number = "good") =>
  Credential.from({
    challenge: Option.getOrThrow(Arr.findFirst(offered.mpp, (offer) => offer.method === method)),
    payload: { token }
  })

/** An MPP credential as `Authorization` carries it. */
const authorization = (offered: Offered, method: string, token: string | number = "good") =>
  Credential.serialize(mppCredential(offered, method, token))

const x402Payload = (accepted: Readonly<Record<string, Json>>, extra: Readonly<Record<string, Json>> = {}) => ({
  x402Version: 2,
  accepted,
  payload: { signature: "0x" },
  ...extra
})

/** An x402 payment as `PAYMENT-SIGNATURE` carries it. The fake facilitator takes any signature. */
const signature = (offered: Offered, extra: Readonly<Record<string, Json>> = {}) =>
  toHeader(x402Payload(offered.x402, extra))

// ── the hand-routed Request adapter, and the core ─────────────────────────────

const runtime = ManagedRuntime.make(BothRails)

afterAll(() => runtime.dispose())

const price: Price = { amount: "0.002" }

const dollar: Price = { amount: "1" }

const orderRequest = (headers: Readonly<Record<string, string>>) =>
  new Request("http://test.local/orders/1", { method: "POST", headers })

/** Pays `asked` with `headers`, as a route would: the receipt and stamped response, or the 402. */
const viaFetch = (asked: Price, headers: Readonly<Record<string, string>> = {}, cacheControl = "") =>
  runtime.runPromise(
    pay(asked, orderRequest(headers)).pipe(
      Effect.map((receipt) => {
        const response = Response.json({ ok: true })

        if (cacheControl !== "") response.headers.set("cache-control", cacheControl)

        return { receipt, refusedBy: null, response: stamp(response, receipt) }
      }),
      Effect.catchTag("PaymentRequired", (error) =>
        Effect.succeed({ receipt: null, refusedBy: error.refusedBy, response: challenge(error) })
      ),
      Effect.flatMap(({ response, ...rest }) =>
        Effect.map(
          Effect.promise(() => describeResponse(response)),
          (described) => ({ ...rest, response: described })
        )
      ),
      Effect.exit,
      Effect.map(outcome)
    )
  )

const challenges = async (asked: Price = price): Promise<Offered> => {
  const required = await runtime.runPromise(Effect.flip(pay(asked, orderRequest({}))))

  return {
    mpp: Challenge.deserializeList(required.headers["www-authenticate"] ?? ""),
    x402: await acceptedOf(required.data)
  }
}

scenario("fetch: unpaid", () => viaFetch({ amount: "0.002", description: "An order" }))

scenario("fetch: unpaid, price bound with externalId, expires and meta", () =>
  viaFetch({ amount: "1.5", externalId: "order_1", expires: "2026-01-02T00:00:00.000Z", meta: { a: "b" } })
)

scenario("fetch: unpaid, per-method prices", () =>
  viaFetch({
    amount: "1",
    description: "An order",
    methods: { "card/charge": { amount: "1.5", description: "By card" } }
  })
)

for (const amount of ["1", "0.0000019", "007.5", "abc", "-1", "1."]) {
  // SAFETY: deliberately not checked as an `Amount`, as an amount read at runtime isn't: these probe the runtime check.
  scenario(`fetch: unpaid at amount ${amount}`, () => viaFetch({ amount } as Price))
}

scenario("fetch: mpp paid", async () => viaFetch(price, { authorization: authorization(await challenges(), "test") }))

scenario("fetch: mpp paid by card, cache-control kept", async () => [
  await viaFetch(dollar, { authorization: authorization(await challenges(dollar), "card") }, "public, max-age=60"),
  await viaFetch(dollar, { authorization: authorization(await challenges(dollar), "card") }, "Private, max-age=60")
])

scenario("fetch: mpp bad token", async () =>
  viaFetch(price, { authorization: authorization(await challenges(), "test", "bad") })
)

scenario("fetch: mpp crash", async () =>
  viaFetch(price, { authorization: authorization(await challenges(), "test", "crash") })
)

scenario("fetch: mpp bad payload", async () =>
  viaFetch(price, { authorization: authorization(await challenges(), "test", 1) })
)

scenario("fetch: mpp malformed", () => viaFetch(price, { authorization: "Payment not-a-credential" }))

scenario("fetch: mpp other scheme ignored", () => viaFetch(price, { authorization: "Bearer app-token" }))

scenario("fetch: mpp settlement refused", async () => {
  const credential = authorization(await challenges(), "test")

  world.failSettlement = true

  return viaFetch(price, { authorization: credential })
})

scenario("fetch: mpp credential at another price", async () =>
  viaFetch({ amount: "0.003" }, { authorization: authorization(await challenges(), "test") })
)

scenario("fetch: x402 paid", async () => viaFetch(price, { "payment-signature": await signature(await challenges()) }))

scenario("fetch: x402 paid, payload with resource, extensions and unknown keys", async () => {
  const offered = await challenges()

  return viaFetch(price, {
    "payment-signature": await signature(offered, {
      resource: { url: "http://test.local/orders/1", description: "d", tags: ["a"], iconUrl: "i", other: 1 },
      extensions: { bazaar: { a: 1 } },
      unknown: true,
      accepted: { ...offered.x402, extra: { name: "USDC", version: "2", more: 1 }, unknown: 1 }
    })
  })
})

scenario("fetch: x402 malformed header", () => viaFetch(price, { "payment-signature": "!!!" }))

scenario("fetch: x402 wrong shape", async () =>
  viaFetch(price, { "payment-signature": await toHeader({ x402Version: 1 }) })
)

scenario("fetch: x402 bad resource shape", async () =>
  viaFetch(price, { "payment-signature": await signature(await challenges(), { resource: { url: "" } }) })
)

const others: ReadonlyArray<readonly [field: string, value: Json]> = [
  ["amount", "1"],
  ["payTo", "0x0"],
  ["asset", "0x0"],
  ["network", "eip155:1"],
  ["scheme", "upto"],
  ["maxTimeoutSeconds", 60],
  ["extra", {}]
]

for (const [field, value] of others) {
  scenario(`fetch: x402 payment for another ${field}`, async () => {
    const offered = await challenges()

    return viaFetch(price, {
      "payment-signature": await signature(offered, { accepted: { ...offered.x402, [field]: value } })
    })
  })
}

/** Pays over x402 after `prepare` has queued the facilitator's answers. */
const x402Paid = async (prepare: () => void) => {
  const paid = await signature(await challenges())

  prepare()

  return viaFetch(price, { "payment-signature": paid })
}

scenario("fetch: x402 verify invalid, with a message", () =>
  x402Paid(() => {
    const invalidMessage = `a   long\n\n message ${Str.repeat(200)("x")}`

    world.verify = [said(200, { isValid: false, invalidReason: "bad_sig", invalidMessage })]
  })
)

scenario("fetch: x402 verify invalid, reason only, nulls", () =>
  x402Paid(() => {
    world.verify = [
      said(200, { isValid: false, invalidReason: "insufficient_funds", invalidMessage: null, payer: null })
    ]
  })
)

scenario("fetch: x402 verify invalid, nothing said", () =>
  x402Paid(() => {
    world.verify = [said(200, { isValid: false })]
  })
)

scenario("fetch: x402 verify refused with a 400", () =>
  x402Paid(() => {
    world.verify = [said(400, { isValid: false, invalidReason: "nope" })]
  })
)

scenario("fetch: x402 facilitator down on verify", () =>
  x402Paid(() => {
    world.verify = [garbled(500, "upstream   exploded")]
  })
)

scenario("fetch: x402 facilitator answers nonsense with a 200", () =>
  x402Paid(() => {
    world.verify = [said(200, { hello: "world" })]
  })
)

scenario("fetch: x402 facilitator answers text with a 200", () =>
  x402Paid(() => {
    world.verify = [garbled(200, "not json")]
  })
)

const unsettled = (errorReason: string, transaction: string) =>
  said(200, { success: false, errorReason, transaction, network: "eip155:84532" })

scenario("fetch: x402 settle fails", () =>
  x402Paid(() => {
    world.settle = [unsettled("nonce_used", "")]
  })
)

scenario("fetch: x402 settle fails with a 400 and a message", () =>
  x402Paid(() => {
    world.settle = [
      said(400, {
        success: false,
        errorReason: "x",
        errorMessage: "reverted",
        transaction: "",
        network: "n",
        payer: null
      })
    ]
  })
)

scenario("fetch: x402 facilitator down on settle", () =>
  x402Paid(() => {
    world.settle = [garbled(502, "<html>bad gateway</html>")]
  })
)

scenario("fetch: x402 settlement pending, then settled", () =>
  x402Paid(() => {
    world.settle = [unsettled("settlement_pending", TX)]
  })
)

scenario("fetch: x402 settlement pending, then still pending", () =>
  x402Paid(() => {
    world.settle = [unsettled("settlement_pending", TX), unsettled("settlement_pending", TX)]
  })
)

scenario("fetch: x402 settlement pending without a transaction", () =>
  x402Paid(() => {
    world.settle = [unsettled("settlement_pending", "")]
  })
)

scenario("fetch: x402 settled with every field, payer only from verify", () =>
  x402Paid(() => {
    world.settle = [
      said(200, {
        success: true,
        transaction: TX,
        network: "n",
        payer: null,
        amount: "2000",
        extensions: { a: 1 },
        extra: { b: 2 },
        errorReason: null,
        more: 1
      })
    ]
  })
)

scenario("fetch: x402 settled, no payer anywhere", () =>
  x402Paid(() => {
    world.verify = [said(200, { isValid: true })]
    world.settle = [said(200, { success: true, transaction: TX, network: "n" })]
  })
)

scenario("fetch: both credentials carried", async () => {
  const offered = await challenges()

  return viaFetch(price, {
    authorization: authorization(offered, "test"),
    "payment-signature": await signature(offered)
  })
})

scenario("fetch: bad mpp credential beside a good x402 one", async () => {
  const offered = await challenges()

  return viaFetch(price, {
    authorization: authorization(offered, "test", "bad"),
    "payment-signature": await signature(offered)
  })
})

// ── verify, then settle ───────────────────────────────────────────────────────

type Step = "settle" | "refuse"

/** Verifies `asked` with `headers`, then runs the verification's `settle` once per step; a "refuse" step is refused. */
const verifying = (headers: Readonly<Record<string, string>>, steps: ReadonlyArray<Step>, asked: Price = price) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const verified = yield* verify(asked, orderRequest(headers))
      const afterVerify = { events: Arr.copy(world.events), calls: Arr.copy(world.calls) }

      const settles = yield* Effect.forEach(
        steps,
        (step) =>
          Effect.suspend(() => {
            world.failSettlement = step === "refuse"

            if (step === "refuse") world.settle = [unsettled("nonce_used", "")]

            return verified.settle.pipe(Effect.exit, Effect.map(outcome))
          }),
        { concurrency: 1 }
      )

      return { rail: verified.rail, afterVerify, settles }
    }).pipe(Effect.exit, Effect.map(outcome))
  )

const sequences: ReadonlyArray<ReadonlyArray<Step>> = [[], ["settle"], ["settle", "settle"], ["refuse", "settle"]]

for (const steps of sequences) {
  const then = steps.length === 0 ? "nothing" : Arr.join(steps, ", ")

  scenario(`verify: mpp test, then ${then}`, async () =>
    verifying({ authorization: authorization(await challenges(), "test") }, steps)
  )

  scenario(`verify: mpp card, then ${then}`, async () =>
    verifying({ authorization: authorization(await challenges(dollar), "card") }, steps, dollar)
  )

  scenario(`verify: x402, then ${then}`, async () =>
    verifying({ "payment-signature": await signature(await challenges()) }, steps)
  )
}

scenario("verify: unpaid", () => verifying({}, []))

scenario("verify: mpp bad token", async () =>
  verifying({ authorization: authorization(await challenges(), "test", "bad") }, ["settle"])
)

scenario("verify: mpp crash", async () =>
  verifying({ authorization: authorization(await challenges(), "test", "crash") }, ["settle"])
)

scenario("verify: x402 invalid", async () => {
  const paid = await signature(await challenges())

  world.verify = [said(200, { isValid: false, invalidReason: "bad_sig" })]

  return verifying({ "payment-signature": paid }, ["settle"])
})

// ── one rail alone, and none ──────────────────────────────────────────────────

/** Pays `price` on `rails` alone, over `carrier`. */
const alone = async <E>(rails: Layer.Layer<never, E, Monetization>, carriers: ReadonlyArray<Carrier>) => {
  const only = rails.pipe(opened, ManagedRuntime.make)

  const results = await only.runPromise(
    Effect.forEach(
      carriers,
      (carrier) =>
        Monetization.use((monetization) => monetization.pay(price, carrier)).pipe(Effect.exit, Effect.map(outcome)),
      { concurrency: 1 }
    )
  )

  await only.dispose()

  return results
}

const httpCarrier = (headers: Readonly<Record<string, string>>) =>
  Carrier.Http({ method: "POST", url: new URL("http://test.local/orders/1"), headers: new Headers(headers) })

const mcpCarrier = Carrier.Mcp({ tool: "order", meta: {}, host: "test.local" })

scenario("mpp: alone, requiresAuth reads Payment-Authorization", async () => {
  const credential = authorization(await challenges(), "test")

  return alone(mppRail(true), [
    httpCarrier({}),
    httpCarrier({ authorization: credential }),
    httpCarrier({ "payment-authorization": credential })
  ])
})

scenario("x402: alone", () => alone(X402Rail, [httpCarrier({}), mcpCarrier]))

scenario("no rails", () => alone(Layer.empty, [httpCarrier({}), mcpCarrier]))

// ── HttpApi ───────────────────────────────────────────────────────────────────

const Answered = Schema.Struct({ paid: Schema.String })

const Api = HttpApi.make("test")
  .add(
    HttpApiGroup.make("tools")
      .add(HttpApiEndpoint.get("free", "/free", { success: Answered }))
      .add(
        HttpApiEndpoint.post("paid", "/paid", { success: Answered }).annotate(Charge, {
          amount: "0.002",
          description: "Paid"
        })
      )
      .add(HttpApiEndpoint.post("cached", "/cached", { success: Answered }).annotate(Charge, { amount: "0.002" }))
  )
  .middleware(Payment)

/** Answers with the payment it reads as `Paid`, or "" without one. */
const answered = Paid.pipe(
  Effect.serviceOption,
  Effect.map((paid) => {
    world.events.push("handler")

    return {
      paid: Option.match(paid, {
        onNone: () => "",
        onSome: (receipt) => `${receipt.rail} ${receipt.method} ${receipt.reference} ${receipt.payer}`
      })
    }
  })
)

const ToolsLive = HttpApiBuilder.group(Api, "tools", (handlers) =>
  handlers
    .handle("free", () => answered)
    .handle("paid", () => answered)
    .handle("cached", () =>
      Effect.sync(() => {
        world.events.push("handler")

        return HttpServerResponse.jsonUnsafe({ paid: "" }, { status: 409, headers: { "cache-control": "max-age=1" } })
      })
    )
)

/** What `HttpApiBuilder.layer` and `McpServer.layerHttp` need to serve; unused here. */
const Platform = Layer.mergeAll(Path.layer, Etag.layerWeak, HttpPlatform.layer).pipe(
  Layer.provideMerge(FileSystem.layerNoop({}))
)

const api = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api).pipe(
    Layer.provide(ToolsLive),
    Layer.provide(Payment.layer),
    Layer.provide(BothRails),
    Layer.provide(Platform)
  ),
  { disableLogger: true }
)

afterAll(() => api.dispose())

const viaApi = (path: string, headers: Readonly<Record<string, string>> = {}, method = "POST") =>
  api.handler(new Request(`http://test.local${path}`, { method, headers })).then(describeResponse)

const apiChallenges = async (path: string): Promise<Offered> => {
  const unpaid = await api.handler(new Request(`http://test.local${path}`, { method: "POST" }))

  return {
    mpp: Challenge.deserializeList(unpaid.headers.get("www-authenticate") ?? ""),
    x402: await acceptedOf(await fromHeader(unpaid.headers.get("payment-required")))
  }
}

scenario("api: free", () => viaApi("/free", {}, "GET"))

scenario("api: unpaid", () => viaApi("/paid"))

scenario("api: mpp paid", async () =>
  viaApi("/paid", { authorization: authorization(await apiChallenges("/paid"), "test") })
)

scenario("api: mpp bad token", async () =>
  viaApi("/paid", { authorization: authorization(await apiChallenges("/paid"), "test", "bad") })
)

scenario("api: mpp crash", async () =>
  viaApi("/paid", { authorization: authorization(await apiChallenges("/paid"), "test", "crash") })
)

scenario("api: mpp credential for another route", async () =>
  viaApi("/cached", { authorization: authorization(await apiChallenges("/paid"), "test") })
)

scenario("api: x402 paid", async () =>
  viaApi("/paid", { "payment-signature": await signature(await apiChallenges("/paid")) })
)

scenario("api: x402 paid, handler answers 409 with cache-control", async () =>
  viaApi("/cached", { "payment-signature": await signature(await apiChallenges("/cached")) })
)

scenario("api: x402 payment for another route", async () =>
  viaApi("/cached", { "payment-signature": await signature(await apiChallenges("/paid")) })
)

scenario("api: x402 malformed", () => viaApi("/paid", { "payment-signature": "!!!" }))

// ── MCP ───────────────────────────────────────────────────────────────────────

/** A call's arguments: `id` is what is bought, and `mode` what the `mint` handler does. */
const Arguments = Schema.Struct({ id: Schema.optionalKey(Schema.String), mode: Schema.optionalKey(Schema.String) })

interface Arguments extends Schema.Schema.Type<typeof Arguments> {}

const Call = Schema.Struct({ arguments: Arguments })

/** Priced by its `id`; a call without one isn't charged. */
const priceOfCall = ({ payload }: McpServer.MiddlewareOptions) =>
  Schema.decodeUnknownOption(Call)(payload).pipe(
    Option.flatMap((call) =>
      Option.map(Option.fromUndefinedOr(call.arguments.id), (id): Price => ({
        amount: "0.002",
        description: `Order ${id}`,
        externalId: id
      }))
    ),
    Effect.succeed
  )

const text = (value: string) => [{ type: "text" as const, text: value }]

const tool = (name: string, handle: (payload: Arguments) => Effect.Effect<McpSchema.CallToolResult>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer

      yield* server.addTool({
        tool: McpSchema.Tool.make({
          name,
          description: name,
          inputSchema: { type: "object", properties: { id: { type: "string" }, mode: { type: "string" } } }
        }),
        annotations: Context.empty(),
        // The paywall's layer put its middleware in this context; it runs around the handler.
        services: yield* Effect.context<never>(),
        handle
      })
    })
  )

/** Paid before the work: answers with the payment it reads as `Paid`. */
const OrderTool = tool("order", () =>
  Paid.pipe(
    Effect.serviceOption,
    Effect.map((paid) => {
      world.events.push("handler")

      return Option.match(paid, {
        onNone: () => McpSchema.CallToolResult.make({ content: text("unpriced"), isError: true }),
        onSome: ({ rail, method, reference, payer, meta }) =>
          McpSchema.CallToolResult.make({
            content: text("ordered"),
            structuredContent: { rail, method, reference, payer },
            _meta: meta
          })
      })
    })
  )
).pipe(Layer.provide(paywall(priceOfCall).layer))

/** Paid after the work: what it does with its `Verified` payment is the call's `mode`. */
const MintTool = tool("mint", ({ mode = "settle" }) =>
  Effect.gen(function* () {
    world.events.push("handler")
    const verified = yield* Effect.serviceOption(Verified)

    if (Option.isNone(verified)) return McpSchema.CallToolResult.make({ content: text("unpriced"), isError: true })

    if (mode === "error") return McpSchema.CallToolResult.make({ content: text("the work failed"), isError: true })

    if (mode === "forget") return McpSchema.CallToolResult.make({ content: text("answered without settling") })

    if (mode === "die") return yield* Effect.die(new Error("handler broke"))
    const settled = yield* Effect.result(verified.value.settle)

    if (Result.isFailure(settled)) {
      return mode === "swallow"
        ? McpSchema.CallToolResult.make({ content: text("swallowed the refusal") })
        : yield* Effect.die(settled.failure)
    }

    world.events.push("settled")

    if (mode === "twice") yield* Effect.orDie(verified.value.settle)

    if (mode === "settle-then-error") {
      return McpSchema.CallToolResult.make({ content: text("settled, then failed"), isError: true })
    }

    return McpSchema.CallToolResult.make({
      content: text(`minted on ${verified.value.rail}`),
      _meta: settled.success.meta
    })
  })
).pipe(Layer.provide(paywall(priceOfCall, { settleAfter: true }).layer))

const mcp = HttpRouter.toWebHandler(
  Layer.mergeAll(OrderTool, MintTool).pipe(
    Layer.provide(
      McpServer.layerHttp({ name: "test", version: "0.0.0", path: "/mcp", protocols: [McpProtocol.v2026_07_28] })
    ),
    Layer.provide(BothRails),
    Layer.provide(Platform)
  ),
  { disableLogger: true }
)

afterAll(() => mcp.dispose())

/** A JSON-RPC request to the MCP server, answered with the response's body. */
const rpc = async (
  method: string,
  headers: Readonly<Record<string, string>>,
  params: Readonly<Record<string, Json>>
) => {
  const response = await mcp.handler(
    new Request("http://test.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...headers
      },
      body: await toJson({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

  return fromJson(await response.text())
}

const call = (name: string, args: Arguments, meta: Readonly<Record<string, Json>> = {}) =>
  rpc(
    "tools/call",
    { "mcp-name": name },
    {
      name,
      arguments: args,
      _meta: {
        ...meta,
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" }
      }
    }
  )

/** The error an unpaid call fails with, as far as it is read here. */
const Unpaid = Schema.Struct({
  error: Schema.Struct({ data: Schema.Struct({ challenges: Schema.Array(Schema.Json), x402: Schema.Json }) })
})

const mcpChallenges = async (name: string, args: Arguments): Promise<Offered> => {
  const unpaid = await Effect.runPromise(Schema.decodeUnknownEffect(Unpaid)(await call(name, args)))
  const { challenges: offered, x402 } = unpaid.error.data

  return { mpp: Arr.map(offered, (offer) => Challenge.Schema.parse(offer)), x402: await acceptedOf(x402) }
}

/** A call's `_meta` paying over MPP, with the credential as mppx's MCP client sends it. */
const mcpMpp = async (name: string, args: Arguments, token = "good") => {
  const credential = mppCredential(await mcpChallenges(name, args), "test", token)

  // Through JSON text, which drops the `undefined` fields mppx leaves in.
  return {
    [MppMcp.credentialMetaKey]: await fromJson(await Effect.runPromise(Schema.encodeEffect(UnknownText)(credential)))
  }
}

/** A call's `_meta` paying over x402. */
const mcpX402 = async (name: string, args: Arguments) => ({
  [X402.PAYMENT_META]: x402Payload((await mcpChallenges(name, args)).x402)
})

const order: Arguments = { id: "1" }

scenario("mcp: tools/list is free", () => rpc("tools/list", {}, {}))

scenario("mcp: unpaid", () => call("order", order))

scenario("mcp: unpriced", () => call("order", {}))

scenario("mcp: mpp paid", async () => call("order", order, await mcpMpp("order", order)))

scenario("mcp: mpp bad token", async () => call("order", order, await mcpMpp("order", order, "bad")))

scenario("mcp: mpp credential for another order", async () => call("order", { id: "2" }, await mcpMpp("order", order)))

scenario("mcp: mpp credential for another tool", async () => call("order", order, await mcpMpp("mint", order)))

scenario("mcp: mpp malformed credential", () => call("order", order, { [MppMcp.credentialMetaKey]: { nope: 1 } }))

scenario("mcp: mpp outcome unknown", async () => {
  const meta = await mcpMpp("order", order)

  world.unknownSettlement = true

  return call("order", order, meta)
})

scenario("mcp settleAfter: mpp outcome unknown", async () => {
  const meta = await mcpMpp("mint", order)

  world.unknownSettlement = true

  return call("mint", order, meta)
})

scenario("mcp: x402 paid", async () => call("order", order, await mcpX402("order", order)))

scenario("mcp: x402 malformed", () => call("order", order, { [X402.PAYMENT_META]: { x402Version: 1 } }))

scenario("mcp: x402 refused", async () => {
  const meta = await mcpX402("order", order)

  world.verify = [said(200, { isValid: false, invalidReason: "insufficient_funds" })]

  return call("order", order, meta)
})

for (const mode of ["settle", "twice", "error", "forget", "die", "settle-then-error", "swallow"]) {
  const mint: Arguments = { id: "1", mode }

  scenario(`mcp settleAfter: mpp, handler ${mode}`, async () => call("mint", mint, await mcpMpp("mint", mint)))

  scenario(`mcp settleAfter: x402, handler ${mode}`, async () => call("mint", mint, await mcpX402("mint", mint)))

  scenario(`mcp settleAfter: mpp settle refused, handler ${mode}`, async () => {
    const meta = await mcpMpp("mint", mint)

    world.failSettlement = true

    return call("mint", mint, meta)
  })

  scenario(`mcp settleAfter: x402 settle refused, handler ${mode}`, async () => {
    const meta = await mcpX402("mint", mint)

    world.settle = [unsettled("nonce_used", "")]

    return call("mint", mint, meta)
  })
}

scenario("mcp settleAfter: unpaid", () => call("mint", order))

scenario("mcp settleAfter: unpriced", () => call("mint", {}))

scenario("mcp settleAfter: mpp bad token", async () => call("mint", order, await mcpMpp("mint", order, "bad")))

scenario("mcp settleAfter: x402 refused at verify", async () => {
  const meta = await mcpX402("mint", order)

  world.verify = [said(200, { isValid: false, invalidReason: "insufficient_funds" })]

  return call("mint", order, meta)
})

// ── the standard values ───────────────────────────────────────────────────────

const standardise = (name: string, values: ReadonlyArray<Json>) => {
  for (const [index, value] of values.entries()) {
    if (Option.isNone(standardNameOf(value))) {
      standard.values.push([values.length === 1 ? name : `${name}, ${index + 1} of ${values.length}`, value])
    }
  }
}

beforeAll(async () => {
  const { x402: requirement } = await challenges()
  const required = await runtime.runPromise(Effect.flip(pay(price, orderRequest({}))))
  const unpaidOrder = await Effect.runPromise(Schema.decodeUnknownEffect(Unpaid)(await call("order", order)))
  const unpaidMint = await Effect.runPromise(Schema.decodeUnknownEffect(Unpaid)(await call("mint", order)))

  standardise("x402 requirement", [requirement])
  standardise("x402 facilitator request", [
    { x402Version: 2, paymentPayload: x402Payload(requirement), paymentRequirements: requirement }
  ])
  standardise("x402 settlement", [SETTLEMENT])
  standardise(
    "mpp challenge",
    await Effect.runPromise(Schema.decodeUnknownEffect(Schema.Array(Schema.Json))(required.data["challenges"]))
  )
  standardise("x402 resource", [required.data["resource"] ?? null])
  standardise("mpp challenge for order 1 over MCP", unpaidOrder.error.data.challenges)
  standardise("mpp challenge for mint 1 over MCP", unpaidMint.error.data.challenges)
  reset()
})

it("the standard values", () => {
  for (const [index, [name, value]] of standard.values.entries()) {
    standard.abbreviated = index
    expect(value).toMatchSnapshot(name)
  }

  standard.abbreviated = Number.POSITIVE_INFINITY
})
