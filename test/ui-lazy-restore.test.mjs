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
  id: "sess-seq-200",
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

test("parseLazySelection: serialize round-trip preserves display fields and synthetic room label matches selection", () => {
  const parsed = parseLazySelection(serializeLazySelection(fullSelection))
  assert.deepEqual(parsed, fullSelection)
  // Feed restored selection into lazyRoomFromRow: title fallback chain (title -> firstMessage -> cwd) matches in-memory selection.
  assert.equal(lazyRoomFromRow(parsed).label, lazyRoomFromRow(fullSelection).label)
  assert.equal(lazyRoomFromRow(parsed).deviceId, "dev-b")
  assert.equal(LAZY_SESSION_STORAGE_KEY, "pi_lazy_session")
})

test("parseLazySelection: corrupt payloads always restore as null (never guess or throw)", () => {
  assert.equal(parseLazySelection(null), null)
  assert.equal(parseLazySelection(""), null)
  assert.equal(parseLazySelection("{broken"), null)
  assert.equal(parseLazySelection("[]"), null)
  assert.equal(parseLazySelection("42"), null)
  assert.equal(parseLazySelection(JSON.stringify({ deviceId: "dev-b" })), null, "missing id")
  assert.equal(parseLazySelection(JSON.stringify({ id: "sess-1" })), null, "missing deviceId")
  assert.equal(parseLazySelection(JSON.stringify({ id: "", deviceId: "dev-b" })), null, "empty id")
  assert.equal(parseLazySelection(JSON.stringify({ id: "sess-1", deviceId: "" })), null, "empty deviceId")
})

test("parseLazySelection: mistyped fields fall back to neutral values instead of leaking dirty data into UI", () => {
  const parsed = parseLazySelection(
    JSON.stringify({
      id: "sess-1",
      deviceId: "dev-a",
      title: 42,
      firstMessage: "First message",
      cwd: "/work/demo",
      online: "yes",
      busy: 1,
      viewers: "3",
      messageCount: Number.NaN,
      updatedAt: "yesterday",
      openable: "true",
      enc: "yes",
      encReason: "not-a-reason",
      parentLabel: 7,
    }),
  )
  assert.deepEqual(parsed, {
    id: "sess-1",
    deviceId: "dev-a",
    title: "",
    firstMessage: "First message",
    cwd: "/work/demo",
    online: false,
    busy: false,
    viewers: 0,
    messageCount: 0,
    updatedAt: 0,
    openable: false,
  })
  // When title is invalid, falls back to firstMessage just like sidebar rows.
  assert.equal(lazyRoomFromRow(parsed).label, "First message")
})

test("parseLazySelection: valid optional fields (enc / encReason / parentLabel) are preserved", () => {
  const parsed = parseLazySelection(
    JSON.stringify({ id: "sess-2", deviceId: "dev-a", title: "t", cwd: "/w", enc: true, encReason: "sealed", parentLabel: "Source session" }),
  )
  assert.equal(parsed.enc, true)
  assert.equal(parsed.encReason, "sealed")
  assert.equal(parsed.parentLabel, "Source session")
})

const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")

test("useRelay wiring: setLazySelection is the single writer (persists on select, removes on clear)", () => {
  assert.match(
    relay,
    /if \(selection\) safeStore\.session\.set\(LAZY_SESSION_STORAGE_KEY, serializeLazySelection\(selection\)\)\s*\n\s*else safeStore\.session\.remove\(LAZY_SESSION_STORAGE_KEY\)/,
    "setLazySelection must keep the sessionStorage copy in sync",
  )
})

test("useRelay wiring: clearRoom removes both pi_room and the unloaded selection storage key", () => {
  const at = relay.indexOf("function clearRoom()")
  const body = relay.slice(at, at + 2400)
  assert.match(body, /safeStore\.session\.remove\("pi_room"\)/)
  assert.match(body, /safeStore\.session\.remove\(LAZY_SESSION_STORAGE_KEY\)/)
})

test("useRelay wiring: reload restore falls back roomId to stored unloaded session id, suppressed when pi_room is present", () => {
  assert.match(
    relay,
    /useState\(\(\) => safeStore\.session\.get\("pi_room"\) \|\| readStoredLazySelection\(\)\?\.id \|\| ""\)/,
    "roomId initial value: pi_room -> stored unloaded session -> empty",
  )
  assert.match(
    relay,
    /useState<LazySelection \| null>\(\(\) =>\s*\n?\s*safeStore\.session\.get\("pi_room"\) \? null : readStoredLazySelection\(\),\s*\n?\s*\)/,
    "lazySession initial state restores from storage unless pi_room is present",
  )
  assert.match(
    relay,
    /useRef<LazySelection \| null>\(safeStore\.session\.get\("pi_room"\) \? null : readStoredLazySelection\(\)\)/,
    "lazySessionRef restores from the same source as state (the lazy branch of auth_result reads the ref)",
  )
})

test("useRelay wiring: restored draft owner and initial draft point to the unloaded session", () => {
  assert.match(
    relay,
    /draftOwnerRef = useRef\(safeStore\.session\.get\("pi_room"\) \|\| readStoredLazySelection\(\)\?\.id \|\| ""\)/,
    "initial draftOwnerRef falls back to unloaded session id so debounced saves write to the right slot",
  )
  assert.match(
    relay,
    /if \(safeStore\.session\.get\("pi_room"\)\) return ""\s*\n\s*const lazy = readStoredLazySelection\(\)\s*\n\s*return lazy \? readRoomDraft\(lazy\.id\) : ""/,
    "when pi_room is absent, initial draft loads from the unloaded session's persisted slot (never woken by subscribe)",
  )
})

test("useRelay wiring: restored device becomes initial selected device (applyRoster can still correct it)", () => {
  assert.match(
    relay,
    /safeStore\.session\.get\("pi_room"\) \? null : readStoredLazySelection\(\)\?\.deviceId \?\? null/,
    "initial selectedDeviceId takes deviceId from the stored selection",
  )
})

test("useRelay wiring: requests get_session_archive on demand when a lazy session has no cached archive", () => {
  const fetchSrc = readFileSync(new URL("../ui/src/relay/useRelayArchiveFetch.ts", import.meta.url), "utf8")
  assert.match(relay, /import \{ useRelayArchiveFetch \} from "\.\/useRelayArchiveFetch"/)
  assert.match(relay, /useRelayArchiveFetch\(\{ authed, lazySession, devices, archiveTick, archivesRef, archiveRequestedRef, runDeviceCommand \}\)/)
  assert.match(
    fetchSrc,
    /runDeviceCommand\(selected\.deviceId, "get_session_archive", \{ sessionId: selected\.id \}\)/,
    "missing archive is fetched from the device by sessionId",
  )
  assert.match(fetchSrc, /archiveRequestedRef\.current\.add\(key\)/, "one request per open")
  assert.match(relay, /archiveRequestedRef\.current\.clear\(\)/, "logout clears requested keys")
})

test("useRelay wiring: auth_result lazy branch does not subscribe to another room and marks device online when online", () => {
  const at = relay.indexOf("if (lazySessionRef.current) {")
  const body = relay.slice(at, relay.indexOf("} else if (!deviceModeRef.current) {", at))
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
