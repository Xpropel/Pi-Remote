// Minimal regression tests for UI low-risk items 1-13 (container/relay drafts, outbox, attention):
// 1) expired purged-session signal does not reopen New Session; 2) error boundary stays dark; 6) New Session draft uses shared store;
// (3-5 targeted removed Claude/Codex skins)
// 7) resync timer tracks room; 8) cross-tab draft sync wiring; 9) outbox replay claim ownership;
// 10) capped grow-only sets (including terminalHistoryIds); 11) duplicate message_start dedupe;
// 12) main effect unmount clears timers; 13) queue-sync avoids scanning transcript every frame.
// Pure functions imported directly; wiring asserted via source (node --test strips .ts natively).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { capGrowingSet } from "../ui/src/relay/relayHelpers.ts"
import { changedQueueEchoes } from "../ui/src/relay/remoteQueue.ts"
import { LOCAL_ECHO_CIDS_MAX } from "../ui/src/relay/relayTypes.ts"
import { purgeSignalDecision } from "../ui/src/pi/containers/purgeSignal.ts"
import { variantFallbackTheme } from "../ui/src/pi/variants/fallback.ts"
import { DRAFTS_STORAGE_KEY, newSessionDraftOf, setNewSessionDraft, subscribeNewSessionDraft } from "../ui/src/relay/drafts.ts"
import {
  EMPTY_OUTBOX,
  newOutboxOwner,
  outboxClaimedBy,
  outboxOf,
  outboxReducer,
  parseOutbox,
  serializeOutbox,
} from "../ui/src/pi/model/outbox.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

/* ------------------------------------------------------------------ 1. purged session signal */

describe("1) purged session signal: stale signals are consumed without reopening New Session", () => {
  const purge = { id: "gone", at: 10 }
  const decision = (patch = {}) => purgeSignalDecision({ purge, handledAt: 0, roomId: "", view: "session", ...patch })

  test("primary case: roomId cleared while in session view -> navigate", () => {
    assert.equal(decision(), "navigate")
  })
  test("user already left session view (settings / new) -> consume", () => {
    assert.equal(decision({ view: "settings" }), "consume")
    assert.equal(decision({ view: "new" }), "consume")
  })
  test("user switched to another room -> consume; still on purged room -> wait for clearRoom", () => {
    assert.equal(decision({ roomId: "other" }), "consume")
    assert.equal(decision({ roomId: "gone" }), "wait")
  })
  test("no new signal / already handled -> idle", () => {
    assert.equal(purgeSignalDecision({ purge: null, handledAt: 0, roomId: "", view: "session" }), "idle")
    assert.equal(decision({ handledAt: 10 }), "idle")
  })
  test("PiAppBody consumes stale signal before running navigation effect", () => {
    const src = read("ui/src/pi/containers/PiAppBody.tsx")
    assert.match(src, /purgeSignalDecision\(/)
    assert.match(src, /if \(decision === "consume"\) handledPurgeAt\.current = purge\.at/)
    assert.match(src, /if \(!purge \|\| purge\.at === handledPurgeAt\.current\) return/)
    assert.match(src, /if \(relay\.roomId\) return/)
    assert.match(src, /if \(ui\.view !== "session"\) return/)
    // Consume effect must be declared before navigation effect (runs in declaration order)
    assert.ok(src.indexOf("purgeSignalDecision(") < src.indexOf("act.newSession()"))
  })
})

/* ------------------------------------------------------------------ 2. loading / error boundary theme */

describe("2) error boundary: stays dark in dark mode", () => {
  const doc = (theme) => ({ documentElement: { getAttribute: (name) => (name === "data-pi-theme" ? theme : null) } })
  const storage = (value) => ({ getItem: (key) => (key === "pi_remote_pi_prefs" ? value : null) })

  test("prefers <html data-pi-theme> (still readable while root unmounts)", () => {
    assert.equal(variantFallbackTheme(doc("dark"), null, false), "dark")
    assert.equal(variantFallbackTheme(doc("light"), storage(JSON.stringify({ v: 1, theme: "dark" })), true), "light")
  })
  test("falls back to prefs (new key -> legacy key -> system) when attribute is cleared", () => {
    assert.equal(variantFallbackTheme(doc(null), storage(JSON.stringify({ v: 1, theme: "dark" })), false), "dark")
    assert.equal(variantFallbackTheme(doc(null), storage("{bad json"), true), "dark", "bad JSON follows system")
    assert.equal(variantFallbackTheme(doc(null), storage("null"), false), "light")
    const legacy = { getItem: (key) => (key === "pi-remote.theme" ? "dark" : null) }
    assert.equal(variantFallbackTheme(doc(null), legacy, false), "dark", "legacy theme key still migrates")
  })
  test("error screen root sets data-pi-root + data-pi-theme", () => {
    const boundary = read("ui/src/pi/PiVariantBoundary.tsx")
    assert.match(boundary, /data-pi-root=""/)
    assert.match(boundary, /data-pi-theme=\{theme\}/)
    assert.match(boundary, /variantFallbackTheme\(\)/)
  })
})

/* ------------------------------------------------------------------ 6. New Session draft */

describe("6) New Session unsent draft uses shared store", () => {
  test("shared store: read / write / subscribe / functional update / dedupe same value", () => {
    setNewSessionDraft("")
    let hits = 0
    const off = subscribeNewSessionDraft(() => {
      hits += 1
    })
    setNewSessionDraft("First message for new session")
    assert.equal(newSessionDraftOf(), "First message for new session")
    assert.equal(hits, 1)
    setNewSessionDraft("First message for new session")
    assert.equal(hits, 1, "unchanged value does not notify")
    setNewSessionDraft((prev) => `${prev} + extra`)
    assert.equal(newSessionDraftOf(), "First message for new session + extra")
    assert.equal(hits, 2)
    off()
    setNewSessionDraft("")
    assert.equal(hits, 2, "no notifications after unsubscribe")
  })
  test("NewSessionContainer reads shared draft from @/relay/drafts", () => {
    for (const file of ["ui/src/pi/containers/NewSessionContainer.tsx"]) {
      const src = read(file)
      assert.match(src, /from "@\/relay\/drafts"/, `${file} must import shared draft store`)
      assert.match(src, /useSyncExternalStore\(subscribeNewSessionDraft, newSessionDraftOf, newSessionDraftOf\)/, `${file} must use shared snapshot`)
      assert.doesNotMatch(src, /const \[draft, setDraft\] = useState/, `${file} must not keep local draft state`)
    }
  })
})

/* ------------------------------------------------------------------ 7. resync room tag */

describe("7) resync timer tracks room id so switching rooms does not subscribe wrong room", () => {
  const src = read("ui/src/relay/useRelay.ts")
  test("pendingResync records room; sendResync verifies room is still current", () => {
    assert.match(src, /const pendingResyncRef = useRef<\{ since: boolean; room: string \} \| null>\(null\)/)
    assert.match(src, /const sendResync = useCallback\(\(since: boolean, room: string = roomRef\.current\) => \{/)
    assert.match(src, /if \(!id \|\| roomRef\.current !== id\) return/)
    assert.match(src, /pendingResyncRef\.current = \{ since, room: id \}/)
  })
  test("timer callback, auth_result flush, and room-switch reset all check room id", () => {
    assert.match(src, /if \(roomRef\.current !== room\) return\s*\n\s*sendResync\(since, room\)/)
    assert.match(src, /sendResync\(pendingResync\.since, pendingResync\.room\)/)
    assert.match(src, /pendingResyncRef\.current && pendingResyncRef\.current\.room !== id/)
    assert.match(src, /resyncTimerRef\.current = null\s*\n\s*\}\s*\n\s*pendingResyncRef\.current = null\s*\n\s*resyncAtRef\.current = 0/)
  })
})

/* ------------------------------------------------------------------ 8. cross-tab drafts (P12 verified) */

describe("8) cross-tab draft sync wiring remains intact", () => {
  const src = read("ui/src/relay/useRelayDrafts.ts")
  test("storage event syncs draft key with baseline reconciliation", () => {
    assert.match(src, /window\.addEventListener\("storage", onStorage\)/)
    assert.match(src, /event\.key === DRAFTS_STORAGE_KEY/)
    assert.match(src, /roomDraftFromRaw\(event\.newValue, key\)/)
    assert.match(src, /reconcileRemoteDraft\(draftRef\.current, draftBaseRef\.current, remote\)/)
  })
  test("draft storage key unchanged", () => {
    assert.equal(DRAFTS_STORAGE_KEY, "pi_remote_drafts_v1")
  })
})

/* ------------------------------------------------------------------ 9. outbox claim ownership */

describe("9) outbox replay claim distinguishes owner tabs", () => {
  const enqueue = outboxReducer(EMPTY_OUTBOX, { type: "enqueue", roomId: "r1", cid: "c1", dedupeKey: "d1", text: "Queued item", at: 1 })
  const claimedA = outboxReducer(enqueue, { type: "replay", roomId: "r1", cid: "c1", owner: "tab-A" })
  const entryOf = (state) => outboxOf(state, "r1")[0]

  test("replay writes claim and identifies owner", () => {
    assert.equal(entryOf(claimedA).status, "replaying")
    assert.equal(entryOf(claimedA).claim, "tab-A")
    assert.equal(outboxClaimedBy(claimedA, "r1", "c1", "tab-A"), true)
    assert.equal(outboxClaimedBy(claimedA, "r1", "c1", "tab-B"), false)
  })
  test("other tabs cannot re-claim or mutate via sent/fail/requeue", () => {
    assert.equal(outboxReducer(claimedA, { type: "replay", roomId: "r1", cid: "c1", owner: "tab-B" }), claimedA)
    assert.equal(outboxReducer(claimedA, { type: "handoff", at: 500, roomId: "r1", cid: "c1", owner: "tab-B" }), claimedA)
    assert.equal(outboxReducer(claimedA, { type: "fail", roomId: "r1", cid: "c1", error: "x", owner: "tab-B" }), claimedA)
    assert.equal(outboxReducer(claimedA, { type: "requeue", roomId: "r1", cid: "c1", owner: "tab-B" }), claimedA)
  })
  test("owner outcome applies normally; recover clears claim", () => {
    const sent = outboxReducer(claimedA, { type: "handoff", at: 500, roomId: "r1", cid: "c1", owner: "tab-A" })
    assert.equal(entryOf(sent).status, "awaiting")
    assert.equal(entryOf(outboxReducer(sent, { type: "delivered", roomId: "r1", cid: "c1" })), undefined)
    const recovered = outboxReducer(claimedA, { type: "recover", error: "Page closed during replay" })
    assert.equal(entryOf(recovered).status, "failed")
    assert.equal(entryOf(recovered).claim, undefined)
    assert.equal(entryOf(recovered).unknown, true)
  })
  test("persistence preserves claim; legacy format without claim still parses", () => {
    const roundtrip = parseOutbox(serializeOutbox(claimedA))
    assert.equal(entryOf(roundtrip).claim, "tab-A")
    const legacy = parseOutbox(JSON.stringify({ v: 1, rooms: { r1: [{ cid: "c1", dedupeKey: "d1", text: "Legacy entry", at: 1, status: "replaying" }] } }))
    assert.equal(entryOf(legacy).status, "replaying")
    assert.equal(entryOf(legacy).claim, undefined)
  })
  test("newOutboxOwner generates distinct ids per call", () => {
    const a = newOutboxOwner()
    const b = newOutboxOwner()
    assert.ok(a && b && a !== b)
  })
})

/* ------------------------------------------------------------------ 10. capped grow-only sets */

describe("10) grow-only registries are capped (including terminalHistoryIds)", () => {
  const src = read("ui/src/relay/useRelay.ts")
  test("terminalHistoryIds and suppressStartedRooms evict oldest and session switches retain no ID registry", () => {
    assert.match(src, /capGrowingSet\(terminalHistoryIdsRef\.current, TERMINAL_HISTORY_IDS_MAX\)/)
    assert.doesNotMatch(src, /knownRoomIds\.current|KNOWN_ROOM_IDS_MAX/)
    assert.match(src, /capGrowingSet\(suppressStartedRoomsRef\.current, SUPPRESSED_STARTED_ROOMS_MAX\)/)
    const ids = new Set(["earliest", "next", "third", "latest"])
    capGrowingSet(ids, 2)
    assert.deepEqual([...ids], ["third", "latest"])
  })
  test("resolvedArmingAt is cleaned up on start cancel / timeout", () => {
    // Only exception: roster resolved (keepResolved) before ack arrives; see pi-s3-cards round 6
    assert.match(src, /const at = pendingWatchRef\.current\[deviceId\]\?\.at \?\? armingRef\.current\[deviceId\]\?\.at\s*\n\s*if \(at !== undefined && !\(keepResolved && armingRef\.current\[deviceId\]\?\.at === at\)\) resolvedArmingAt\.current\.delete\(at\)/)
    assert.match(src, /resolvedArmingAt\.current\.delete\(pending\.at\)/)
  })
  test("purge fences are scoped to a connection and verified device restoration", () => {
    const library = read("ui/src/relay/data/sessionLibrary.ts")
    assert.match(src, /library\.invalidate\(\{ deviceId, ids: \[\.\.\.obsoleteRows\] \}, true\)/)
    assert.match(library, /this\.purged = restored \? restoreSessions\(this\.purged, change\) : rememberPurgedSessions/)
    assert.match(library, /this\.purged = createPurgedSessionTable\(\)/)
  })
})

/* ------------------------------------------------------------------ 11. duplicate message_start */

describe("11) duplicate message_start does not create ghost bubbles", () => {
  const src = read("ui/src/relay/useRelay.ts")
  test("message_start passes messageStartSeen before dispatch", () => {
    assert.match(src, /const started = \(event\.message \|\| \{\}\) as AgentMessage\s*\n(?:\s*\/\/[^\n]*\n)+\s*if \(started\.role === "assistant" && messageStartSeen\(started\)\) break\s*\n\s*dispatch\(\{ type: "message-start", message: started \}\)/)
  })
  test("dedupes by timestamp + model (keeps latest 50), cleared on room switch", () => {
    assert.match(src, /const lastMessageStartsRef = useRef<Array<\{ stamp: number; model: string; at: number \}>>\(\[\]\)/)
    assert.match(src, /recent\.some\(\(entry\) => entry\.stamp === stamp && entry\.model === model/)
    assert.match(src, /if \(recent\.length > 50\) recent\.splice\(0, recent\.length - 50\)/)
    assert.match(src, /lastMessageStartsRef\.current = \[\]/)
  })
})

/* ------------------------------------------------------------------ 12. main effect unmount */

describe("12) main effect clears timers on unmount", () => {
  const src = read("ui/src/relay/useRelay.ts")
  test("cleanup clears lazy send / send ack / session refresh timers", () => {
    const at = src.indexOf("const stopHeartbeat = watchRelayHeartbeat(")
    const cleanup = src.slice(src.indexOf("return () => {", at), src.indexOf("}, [dataClient,", at))
    for (const end of ["clearLazyTimers()", "clearSendAckTimer()", "rosterRef.current?.dispose()"]) {
      assert.ok(cleanup.includes(end), end)
    }
    for (const service of ["dataClient", "profiles", "models", "mcp", "checks", "library"]) {
      assert.ok(cleanup.includes(service + ".disconnect()"), service)
    }
  })
  test("a scheduled library refresh disappears on disconnect and reset", async t => {
    const { SessionLibrary } = await import("../ui/src/relay/data/sessionLibrary.ts")
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const calls = []
    const library = new SessionLibrary(async (op, params) => {
      calls.push(params)
      return { deviceId: "pc", kind: "page", sessions: [], total: 0, nextCursor: null, truncated: false, revision: "r".repeat(16) }
    })
    for (const exit of ["disconnect", "reset"]) {
      library.connect({ accountId: "admin", relayId: "home", loginId: "one" }, new Map())
      library.roster([{ id: "pc", online: true, sessionAccess: "all", accessRevision: "a".repeat(32) }], "pc")
      await new Promise(resolve => setImmediate(resolve))
      library.schedule("pc")
      library[exit]()
      t.mock.timers.tick(1000)
    }
    assert.equal(calls.length, 2)
  })
})

/* ------------------------------------------------------------------ 13. queue-sync scan guard */

describe("13) queue-sync dispatches only when matching local optimistic bubble exists", () => {
  const src = read("ui/src/relay/useRelay.ts")
  test("events, refreshes and confirmed edits share one guarded dispatch", () => {
    assert.match(src, /changedQueueEchoes\(items, localEchoCidsRef\.current, lastQueueSyncRef\.current\)/)
    assert.match(src, /if \(updates\.length\) dispatch\(\{ type: "queue-sync", items: updates/)
    assert.equal((src.match(/dispatch\(\{ type: "queue-sync"/g) ?? []).length, 1)
    assert.equal((src.match(/syncQueueEchoes\(next\.items\)/g) ?? []).length, 2)
    assert.match(src, /if \(saved\) syncQueueEchoes\(\[saved\]\)/)
  })
  test("unchanged and foreign rows do not trigger work, but a full text for the same preview does", () => {
    const seen = new Map()
    const local = new Set(["mine"])
    const preview = { id: "queued", cid: "mine", text: "same", textHash: "v1", truncated: true, status: "pending" }
    const other = { ...preview, cid: "theirs" }
    const changed = (...items) => changedQueueEchoes(items, local, seen)
    assert.deepEqual(changed(other, { ...preview, cid: undefined }), [])
    assert.equal(seen.size, 0)
    assert.deepEqual(changed(other, preview), [preview])
    assert.deepEqual(changed({ ...preview }, other), [])
    const saved = { ...preview, text: "same" + "🌱".repeat(200_000), truncated: false }
    assert.deepEqual(changed(saved), [saved])
    assert.ok(JSON.stringify([...seen]).length < 256, "version checks do not retain a long body")
    assert.deepEqual(changed(preview, saved), [])
    const edit = { ...preview, textHash: "v2" }
    assert.deepEqual(changed(edit), [edit])
    const failure = { ...edit, status: "failed", error: "stopped" }
    assert.deepEqual(changed(failure), [failure])
    assert.deepEqual(changed(failure), [])
  })
  test("unversioned text still updates and the last seen set stays bounded across a long session", () => {
    const seen = new Map()
    for (let i = 0; i <= LOCAL_ECHO_CIDS_MAX; i++) {
      const cid = "local-" + i
      const item = { id: cid, cid, text: "one", status: "pending" }
      const change = entry => changedQueueEchoes([entry], new Set([cid]), seen)
      assert.equal(change(item).length, 1)
      assert.equal(change(item).length, 0)
      assert.equal(change({ ...item, text: "two" }).length, 1)
    }
    assert.equal(seen.size, LOCAL_ECHO_CIDS_MAX)
    assert.equal(seen.has("local-0"), false)
  })
  test("every echo bubble cid is recorded (send / replay / lazy / queued)", () => {
    assert.equal((src.match(/noteLocalEchoCid\(/g) ?? []).length >= 4, true)
  })
})
