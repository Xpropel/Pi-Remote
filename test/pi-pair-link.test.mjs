// Pure-logic tests for QR device pairing links (qr-pairing) on the web client.
// Covers pair_lookup / pair_approve frame builders, #pair= hash parsing & clearing,
// code normalization, pair_lookup response sanitization, expiry checks, and
// error-code -> landing page handling (relay/pairLink.ts + relay/protocol.ts).
import { readFileSync } from "node:fs"
import test from "node:test"
import assert from "node:assert/strict"

const { pairApproveFrame, pairCreateFrame, pairLookupFrame } = await import("../ui/src/relay/protocol.ts")
const {
  isPairCodeShape,
  normalizePairCodeInput,
  pairCodeFromHash,
  pairHashHit,
  pairLinkError,
  pairLinkExpired,
  pairLinkRemainMs,
  parsePairLookup,
  takePairLinkFromLocation,
} = await import("../ui/src/relay/pairLink.ts")
const { ADMIN_TOKEN_COPY, RelayError } = await import("../ui/src/relay/devices.ts")

test("frame builders: pair_lookup carries only code, pair_approve carries code and admin token, pair_create unchanged", () => {
  assert.deepEqual(pairLookupFrame("K7Q4MX2P"), { type: "pair_lookup", code: "K7Q4MX2P" })
  assert.deepEqual(pairApproveFrame("K7Q4MX2P", "adm"), { type: "pair_approve", code: "K7Q4MX2P", adminToken: "adm" })
  assert.deepEqual(pairCreateFrame("adm"), { type: "pair_create", adminToken: "adm" })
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

test("parsePairLookup: requires complete metadata; defaults name/platform permissively", () => {
  assert.deepEqual(parsePairLookup({ name: "Workstation", platform: "windows", expiresAt: 123456, checkDigits: "47" }), {
    name: "Workstation",
    platform: "windows",
    expiresAt: 123456,
    checkDigits: "47",
  })
  assert.deepEqual(parsePairLookup({ expiresAt: 5, checkDigits: " 09 " }), { name: "", platform: "", expiresAt: 5, checkDigits: "09" })
  for (const bad of [{ checkDigits: "47" }, { expiresAt: 5, checkDigits: "x" }, { expiresAt: 5, checkDigits: "123" }, { expiresAt: 5 }, { expiresAt: "5", checkDigits: "47" }, null, "x"]) {
    assert.throws(
      () => parsePairLookup(bad),
      (e) => e instanceof RelayError && e.code === "server_error",
    )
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
  assert.equal(pairLinkError(new RelayError("unknown_type", "x")).kind, "unsupported")
  assert.equal(pairLinkError(new RelayError("offline", "x")).kind, "offline")
  assert.equal(pairLinkError(new RelayError("result_unknown", "x")).kind, "unknown-result")
  const timeout = pairLinkError(new RelayError("timeout", "x"))
  assert.equal(timeout.kind, "generic")
  assert.equal(timeout.text, "No response from local device; please try again")
  assert.deepEqual(pairLinkError(new Error("boom")), { kind: "generic", text: "boom" })
})

test("pair links use the relay's dedicated query result with the same cancellation path as session queries", () => {
  const ops = readFileSync(new URL("../ui/src/relay/useRelayConnectionOps.ts", import.meta.url), "utf8")
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(ops, /await sendQuery\(pairLookupFrame\(code\)\)/)
  assert.doesNotMatch(ops, /channel\.raw\(pairLookupFrame/)
  assert.match(relay, /type === "pair_lookup_result"\) \{\s*settleQuery\(typeof msg.id/)
})
