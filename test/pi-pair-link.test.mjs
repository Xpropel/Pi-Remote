// Personal QR linking, typed review, lifetime, error mapping and cancellation.
import test from "node:test"
import assert from "node:assert/strict"

const { QueryClient } = await import("../ui/src/relay/data/queryClient.ts")
const { isQueryFrame, isMutationFrame } = await import("../ui/src/relay/data/contract.generated.ts")
const {
  isPairCodeShape,
  normalizePairCodeInput,
  pairCodeFromHash,
  pairHashHit,
  pairLinkError,
  pairLinkExpired,
  pairLinkRemainMs,
  localReview,
  takePairLinkFromLocation,
} = await import("../ui/src/relay/pairLink.ts")
const { ADMIN_TOKEN_COPY, RelayError } = await import("../ui/src/relay/devices.ts")

const scope = { ifAccountId: "admin", ifBoot: "original" }
const review = {
  accountId: scope.ifAccountId, boot: scope.ifBoot, pairRef: crypto.randomUUID(), serverTime: 400,
  name: "Laptop", platform: "linux", expiresAt: 12_400, checkDigits: "47",
}
const params = { ...scope, code: "K7Q4MX2P" }

test("review accepts a code without credentials and approval names only the reviewed registration", () => {
  const read = { type: "query", id: "q", op: "pairings.lookup", params }
  const approve = { type: "mutation", op: "pairings.approve", id: "w", idempotencyKey: crypto.randomUUID(),
    params: { ...scope, ifPairRef: review.pairRef }, adminToken: "test" }
  assert.ok(isQueryFrame(read))
  assert.equal(isQueryFrame({ ...read, adminToken: "test" }), false)
  assert.equal(isQueryFrame({ ...read, params: { ...params, code: "bad" } }), false)
  assert.ok(isMutationFrame(approve))
  assert.equal(isMutationFrame({ ...approve, params }), false)
  assert.equal(isMutationFrame({ ...approve, params: { ...approve.params, deviceId: "other" } }), false)
})

test("code normalization: case-insensitive, ignores hyphens and spaces; rejects wrong length or alphabet", () => {
  assert.equal(normalizePairCodeInput("K7Q4MX2P"), "K7Q4MX2P")
  assert.equal(normalizePairCodeInput("k7q4-mx2p"), "K7Q4MX2P")
  assert.equal(normalizePairCodeInput(" K7Q4 MX2P "), "K7Q4MX2P")
  assert.equal(normalizePairCodeInput("K7Q4MX2"), "")
  assert.equal(normalizePairCodeInput("K7Q4MX2PP"), "")
  // Alphabet omits ambiguous characters: 0 / 1 / I / O are invalid
  assert.equal(normalizePairCodeInput("K7Q4MX20"), "")
  assert.equal(normalizePairCodeInput("IIIIIIII"), "")
  assert.equal(normalizePairCodeInput(12345678), "")
  assert.equal(normalizePairCodeInput(null), "")
  assert.equal(isPairCodeShape("k7q4-mx2p"), true)
  assert.equal(isPairCodeShape("nope"), false)
})

test("hash detection: matches only the pair key; route hashes do not match", () => {
  assert.equal(pairHashHit("#pair=K7Q4MX2P"), true)
  assert.equal(pairHashHit("#pair="), true)
  assert.equal(pairHashHit("#/live"), false)
  assert.equal(pairHashHit("#/pair=K7Q4MX2P"), false)
  assert.equal(pairHashHit("#other=1"), false)
  assert.equal(pairHashHit(""), false)
  assert.equal(pairHashHit("#"), false)
})

test("hash extraction: accepts bare or hyphenated/lowercase codes, returns null for invalid values", () => {
  assert.equal(pairCodeFromHash("#pair=K7Q4MX2P"), "K7Q4MX2P")
  assert.equal(pairCodeFromHash("#pair=k7q4-mx2p"), "K7Q4MX2P")
  assert.equal(pairCodeFromHash("#pair=SHORT"), null)
  assert.equal(pairCodeFromHash("#pair="), null)
  assert.equal(pairCodeFromHash("#/live"), null)
  assert.equal(pairCodeFromHash("#x=1&pair=K7Q4MX2P"), "K7Q4MX2P")
})

test("takePairLinkFromLocation: clears hash and returns code on hit; leaves hash untouched on miss", () => {
  const calls = []
  const hist = { replaceState: (data, unused, url) => calls.push(url) }
  const hit = takePairLinkFromLocation({ hash: "#pair=K7Q4MX2P", pathname: "/", search: "" }, hist)
  assert.deepEqual(hit, { code: "K7Q4MX2P" })
  assert.deepEqual(calls, ["/"])

  calls.length = 0
  const empty = takePairLinkFromLocation({ hash: "#pair=", pathname: "/m", search: "?a=1" }, hist)
  assert.deepEqual(empty, { code: null })
  assert.deepEqual(calls, ["/m?a=1"])

  calls.length = 0
  const miss = takePairLinkFromLocation({ hash: "#/live", pathname: "/", search: "" }, hist)
  assert.equal(miss, null)
  assert.deepEqual(calls, [])
})

test("review lifetime is conservative across local and server clock differences", () => {
  for (const started of [5, 1_999_000_000_000]) {
    const local = localReview(review, started)
    assert.equal(pairLinkRemainMs(local.expiresAt, started + 500), 11_500)
    assert.equal(pairLinkExpired(local.expiresAt, started + 12_000), true)
    assert.ok(Object.isFrozen(local))
  }
})

test("expiry check: remaining <= 0 counts as expired", () => {
  assert.equal(pairLinkRemainMs(1000, 400), 600)
  assert.equal(pairLinkRemainMs(1000, 1000), 0)
  assert.equal(pairLinkExpired(1000, 999), false)
  assert.equal(pairLinkExpired(1000, 1000), true)
  assert.equal(pairLinkExpired(1000, 1500), true)
})

test("error mapping: known codes map to explicit kinds, unknown codes fall back to generic text", () => {
  assert.equal(pairLinkError(new RelayError("pair_invalid", "Invalid pairing code")).kind, "invalid")
  assert.equal(pairLinkError(new RelayError("pair_expired", "Pairing code expired. Please generate a new one")).kind, "expired")
  const admin = pairLinkError(new RelayError("admin_required", "x"))
  assert.equal(admin.kind, "admin")
  assert.equal(admin.text, ADMIN_TOKEN_COPY.invalid)
  assert.equal(pairLinkError(new RelayError("device_mismatch", "x")).kind, "mismatch")
  assert.equal(pairLinkError(new RelayError("unknown_operation", "x")).kind, "unsupported")
  assert.equal(pairLinkError(new RelayError("offline", "x")).kind, "offline")
  assert.equal(pairLinkError(new RelayError("result_unknown", "x")).kind, "unknown-result")
  const timeout = pairLinkError(new RelayError("timeout", "x"))
  assert.equal(timeout.kind, "generic")
  assert.equal(timeout.text, "No response from local device; please try again")
  assert.deepEqual(pairLinkError(new Error("boom")), { kind: "generic", text: "boom" })
})

test("a pairing lookup rejects stale or incomplete results and cannot reappear after cancellation", async () => {
  const client = new QueryClient()
  const frames = []
  const ws = { readyState: 1, send: wire => frames.push(JSON.parse(wire)) }
  client.connect(ws, { acceptsFrame: () => true }, () => assert.fail("the review must not request administrator credentials"))
  const reply = (request, data) => client.receive(ws, { type: "result", op: request.op, id: request.id, ok: true, data })
  for (const change of [{ checkDigits: "4" }, { platform: "" }, { boot: "prior" }, { name: "" }, { accountId: "another" },
    { serverTime: review.expiresAt }, { pairRef: "unbound" }, { boxPub: "alone" }, { deviceToken: "not allowed" }]) {
    const read = client.query("pairings.lookup", params)
    reply(frames.at(-1), { ...review, ...change })
    await assert.rejects(read, { code: "invalid_response" })
  }
  const owner = new AbortController()
  const first = client.query("pairings.lookup", params, { signal: owner.signal })
  const previous = frames.at(-1)
  owner.abort()
  await assert.rejects(first, { name: "AbortError" })
  const next = client.query("pairings.lookup", params)
  reply(previous, { ...review, name: "Unrelated" })
  assert.equal(client.size, 1)
  reply(frames.at(-1), review)
  assert.deepEqual(await next, review)
  assert.equal(client.size, 0)
  assert.ok(frames.every(f => f.type === "query" && f.op === "pairings.lookup" && !("adminToken" in f)))
})
