// C-D1 regression: selection state for an unloaded (stored) session must survive reload/shell swap.
// Pure functions test lazySession serialization/parsing; useRelay wiring uses source assertions
// (no browser, no React; Node strips TS types natively to import .ts directly).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  LAZY_SESSION_STORAGE_KEY,
  lazyRoomFromRow,
  lazySendCryptoBlocked,
  parseLazySelection,
  serializeLazySelection,
} from "../ui/src/relay/lazySession.ts"

const fullSelection = {
  id: "sess-seq-200", accountId: "test", accessRevision: "a".repeat(32), clearedAt: 14,
  deviceId: "dev-b",
  title: "Run seq 1 200 with bash and sum the total",
  firstMessage: "Run seq 1 200 with bash",
  path: "/home/u/.pi/sessions/sess-seq-200.jsonl",
  cwd: "/home/u/demo2",
  online: false,
  busy: false,
  viewers: 0,
  messageCount: 12,
  updatedAt: 1730000000000,
  openable: false,
}

const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
const raw = serializeLazySelection(fullSelection, "login", "relay")
const address = parseLazySelection(raw)
test("reload keeps only a login-bound location, never a preview or path", () => {
  assert.equal(LAZY_SESSION_STORAGE_KEY, "pi_lazy_session")
  assert.deepEqual(JSON.parse(raw), {
    id: "sess-seq-200", accountId: "test", deviceId: "dev-b", loginId: "login",
    accessRevision: "a".repeat(32), clearedAt: 14, relayId: "relay",
  })
  assert.deepEqual(address, JSON.parse(raw))
  const live = lazyRoomFromRow(fullSelection)
  assert.equal(live.label, fullSelection.title)
  assert.equal(live.deviceId, fullSelection.deviceId)
  assert.equal(live.accessRevision, fullSelection.accessRevision)
  assert.equal(live.clearedAt, fullSelection.clearedAt)
})

test("unbound old records, bad identities, paths, invalid revisions or generations never restore", () => {
  for (const value of [null, "", "{", "[]", "null", JSON.stringify(fullSelection)]) assert.equal(parseLazySelection(value), null)
  for (const field of Object.keys(address)) {
    assert.equal(parseLazySelection(JSON.stringify({ ...address, [field]: undefined })), null)
    assert.equal(parseLazySelection(JSON.stringify({ ...address, [field]: "" })), null)
  }
  for (const patch of [
    { id: "home/path" }, { id: ".." }, { id: "." }, { id: "with space" }, { id: "a".repeat(129) },
    { accessRevision: "A".repeat(32) }, { accessRevision: "a".repeat(31) }, { accessRevision: "a".repeat(33) },
    { clearedAt: -1 }, { clearedAt: 1.2 }, { clearedAt: Number.MAX_SAFE_INTEGER + 1 },
  ]) assert.equal(parseLazySelection(JSON.stringify({ ...address, ...patch })), null)
  assert.deepEqual(parseLazySelection(JSON.stringify({ ...address, title: "Old title", firstMessage: "secret" })), address)
})

test("first generation uses clearedAt zero, and fresh metadata stays out of storage after a title change", () => {
  const first = serializeLazySelection({ ...fullSelection, clearedAt: undefined }, "login", "relay")
  assert.equal(parseLazySelection(first).clearedAt, 0)
  const edited = { ...fullSelection, title: "Fresh", parentLabel: "New", enc: true, lastModel: { modelId: "model" } }
  assert.equal(serializeLazySelection(edited, "login", "relay"), raw)
})

test("useRelay wiring: clearRoom removes both pi_room and the unloaded selection storage key", () => {
  const at = relay.indexOf("function clearRoom()")
  const body = relay.slice(at, at + 2400)
  assert.match(body, /safeStore\.session\.remove\("pi_room"\)/)
  assert.match(body, /safeStore\.session\.remove\(LAZY_SESSION_STORAGE_KEY\)/)
})

test("useRelay wiring: auth_result lazy branch does not subscribe to another room and marks device online when online", () => {
  const at = relay.indexOf("if (lazySessionRef.current) {")
  const end = relay.indexOf("} else if (", at)
  assert.ok(at >= 0 && end > at, "the preview branch has an explicit end")
  const body = relay.slice(at, end)
  assert.match(body, /if \(lazyDevice\?\.online\)\s*(?:\{[\s\S]*?setOnline\(true\)[\s\S]*?\}|setOnline\(true\))/)
  assert.doesNotMatch(body, /subscribeRef\.current/, "lazy branch must not subscribe to any room")
})

// D-2 regression: when a viewer without an identity (token mode) claims an encrypted stored session,
// the relay rejects subscribe with crypto_required and never sends subscribed/snapshot, so lazy send never sees room-ready.
// Fix: when the rejection matches a pending lazy send, fail immediately with the real reason instead of waiting for timeout.
const mkSend = (phase, sessionId = "sess-enc") => ({ token: 7, sessionId, deviceId: "dev-b", phase, text: "hi", image: null, cid: "cid-1" })

test("D-2 lazySendCryptoBlocked: returns true only when matching this room and not yet submitted", () => {
  assert.equal(lazySendCryptoBlocked(null, "sess-enc"), false)
  assert.equal(lazySendCryptoBlocked(mkSend("starting"), "sess-enc"), true)
  assert.equal(lazySendCryptoBlocked(mkSend("waiting"), "sess-enc"), true)
  // Already submitted (past room-ready): a subscribe rejection only affects viewing and must not kill an already-sent message.
  assert.equal(lazySendCryptoBlocked(mkSend("sending"), "sess-enc"), false)
  // Rejections for other rooms do not affect this queue.
  assert.equal(lazySendCryptoBlocked(mkSend("waiting"), "sess-other"), false)
  assert.equal(lazySendCryptoBlocked(mkSend("waiting", "sess-other"), "sess-enc"), false)
  // Missing room id (error frame lacked room): do not guess.
  assert.equal(lazySendCryptoBlocked(mkSend("waiting"), ""), false)
})

test("D-2 useRelay wiring: crypto_required branch immediately fails matching pending lazy send with real reason", () => {
  const at = relay.indexOf('if (code === "crypto_required")')
  assert.ok(at > 0, "crypto_required branch exists")
  const body = relay.slice(at, relay.indexOf('if (type === "usage_state")', at))
  assert.match(body, /lazySendCryptoBlocked\(lazySendRef\.current, roomId\)/)
  assert.match(body, /failLazySendRef\.current\(t\("This session is encrypted\. Enable viewer identity in Settings before sending again\."\)/)
  // Room-level crypto status recording stays before the fail action (viewer surface unaffected).
  assert.ok(body.indexOf("noteRoomCryptoStatus") < body.indexOf("lazySendCryptoBlocked"))
})
