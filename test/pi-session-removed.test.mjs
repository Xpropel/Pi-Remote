// P9 B (§4.7 web / §4.9 tests): local cleanup for session_removed. Pure helpers live in
// ui/src/relay/sessionRemoved.ts (frame validation, removing from list/roster/archive/drafts,
// fallback target selection). The last tests assert useRelay wiring via source checks.
// Node >=22.18 strips TS types natively so relative .ts imports load directly.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import {
  SESSION_REMOVED_MAX_IDS,
  archiveKeysOf,
  createPurgedSessionTable,
  fallbackSessionOf,
  parseSessionRemoved,
  purgedIdsOf,
  rememberPurgedSessions,
  removalTargetOf,
  withoutPurgedSessions,
  withoutRemovedDrafts,
  withoutRemovedRooms,
  withoutRemovedSessions,
} from "../ui/src/relay/sessionRemoved.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

const room = (id, extra = {}) => ({ id, label: null, name: null, firstMessage: null, cwd: `/w/${id}`, online: true, busy: false, viewers: 1, lastActivity: 1, deviceId: "mac", ...extra })
const session = (id, extra = {}) => ({ id, updatedAt: 1, ...extra })

describe("parseSessionRemoved: frame validation", () => {
  test("valid frame: non-empty deviceId, deduplicated ids preserving order", () => {
    assert.deepEqual(parseSessionRemoved({ deviceId: "mac", ids: ["s1", "s2", "s1"] }), { deviceId: "mac", ids: ["s1", "s2"] })
    assert.deepEqual(parseSessionRemoved({ deviceId: " mac ", ids: ["s1"] }), { deviceId: "mac", ids: ["s1"] }, "trims deviceId")
  })
  test("includes dotted room IDs accepted by relay but excludes standalone path segments", () => {
    assert.deepEqual(parseSessionRemoved({ deviceId: "mac", ids: [".", "..", "reports.rev2", "../test"] }),
      { deviceId: "mac", ids: ["reports.rev2"] })
  })
  test("invalid frame dropped entirely: missing deviceId, no valid ids, or non-array ids", () => {
    assert.equal(parseSessionRemoved({ ids: ["s1"] }), null)
    assert.equal(parseSessionRemoved({ deviceId: "", ids: ["s1"] }), null)
    assert.equal(parseSessionRemoved({ deviceId: 42, ids: ["s1"] }), null)
    assert.equal(parseSessionRemoved({ deviceId: "mac" }), null)
    assert.equal(parseSessionRemoved({ deviceId: "mac", ids: [] }), null)
    assert.equal(parseSessionRemoved({ deviceId: "mac", ids: ["", 7, "has space", "bad/id"] }), null, "all ids invalid")
  })
  test("skips invalid id entries while keeping valid ones; caps at SESSION_REMOVED_MAX_IDS", () => {
    const parsed = parseSessionRemoved({ deviceId: "mac", ids: ["ok", 7, "", "has space", "also-ok"] })
    assert.deepEqual(parsed, { deviceId: "mac", ids: ["ok", "also-ok"] })
    assert.equal(SESSION_REMOVED_MAX_IDS, 200)
    const many = Array.from({ length: 250 }, (_, k) => `s${k}`)
    assert.equal(parseSessionRemoved({ deviceId: "mac", ids: many }).ids.length, 200)
  })
})

describe("withoutRemovedSessions: remove from session list", () => {
  test("removes deleted ids preserving order; returns same reference when unchanged", () => {
    const list = [session("s1"), session("s2"), session("s3")]
    assert.deepEqual(withoutRemovedSessions(list, new Set(["s2"])).map((x) => x.id), ["s1", "s3"])
    assert.equal(withoutRemovedSessions(list, new Set(["nope"])), list)
    assert.equal(withoutRemovedSessions(list, new Set()), list)
    assert.equal(withoutRemovedSessions(undefined, new Set(["s1"])), undefined)
  })
})

describe("withoutRemovedRooms: remove from roster", () => {
  test("removes only offline rooms on this device; keeps online rooms and same id on other devices", () => {
    const rooms = [
      room("s1", { online: false }),
      room("s2", { online: false, deviceId: "linux" }),
      room("s1", { online: true }),
      room("keep", { online: false }),
    ]
    assert.deepEqual(withoutRemovedRooms(rooms, "mac", new Set(["s1"])).map((r) => `${r.id}:${r.online}:${r.deviceId}`), [
      "s2:false:linux",
      "s1:true:mac",
      "keep:false:mac",
    ])
    assert.equal(withoutRemovedRooms(rooms, "mac", new Set(["nope"])), rooms, "returns same array when nothing removed")
    assert.equal(withoutRemovedRooms([], "mac", new Set(["s1"])).length, 0)
  })
})

describe("archiveKeysOf + withoutRemovedDrafts: archive keys and drafts", () => {
  test("archive key format matches useRelay archivesRef (`${deviceId}\\n${id}`)", () => {
    assert.deepEqual(archiveKeysOf("mac", ["s1", "s2"]), ["mac\ns1", "mac\ns2"])
  })
  test("drafts table drops deleted room entries; returns same reference when unchanged", () => {
    const table = { s1: { text: "draft for s1", at: 1 }, s2: { text: "kept draft", at: 2 } }
    assert.deepEqual(withoutRemovedDrafts(table, new Set(["s1"])), { s2: { text: "kept draft", at: 2 } })
    assert.equal(withoutRemovedDrafts(table, new Set(["nope"])), table)
    assert.equal(withoutRemovedDrafts({}, new Set(["s1"])).constructor, Object)
  })
})

describe("fallbackSessionOf: target session when current session is deleted", () => {
  test("prefers latest session that still has a room; else first listed row; else null", () => {
    const sessions = [session("gone"), session("recent-ended"), session("older-online"), session("oldest")]
    // Latest = list order: recent-ended has no room, older-online has a room -> pick older-online
    assert.equal(fallbackSessionOf(sessions, new Set(["older-online"]), new Set(["gone"])), "older-online")
    // No rooms left: fall back to first row
    assert.equal(fallbackSessionOf(sessions, new Set(), new Set(["gone"])), "recent-ended")
    // All deleted
    assert.equal(fallbackSessionOf(sessions, new Set(["older-online"]), new Set(["gone", "recent-ended", "older-online", "oldest"])), null)
    assert.equal(fallbackSessionOf(undefined, new Set(), new Set(["x"])), null)
  })
})

describe("removalTargetOf: destination after current session is deleted (switch / new-session)", () => {
  test("switches when another session exists on device; enters new-session when none remain", () => {
    const sessions = [session("gone"), session("ended"), session("online"), session("older")]
    assert.deepEqual(removalTargetOf(sessions, new Set(["online"]), new Set(["gone"])), { kind: "switch", id: "online" })
    assert.deepEqual(removalTargetOf(sessions, new Set(), new Set(["gone"])), { kind: "switch", id: "ended" }, "picks first row when no rooms exist")
    assert.deepEqual(removalTargetOf([session("gone")], new Set(), new Set(["gone"])), { kind: "new-session" })
    assert.deepEqual(removalTargetOf([], new Set(["x"]), new Set()), { kind: "new-session" })
    assert.deepEqual(removalTargetOf(undefined, new Set(), new Set(["x"])), { kind: "new-session" })
  })
})

describe("useRelay session_removed reduction (same pure function chain)", () => {
  test("single frame clears list/roster/archive/drafts and switches to nearest session on same device", () => {
    const frame = parseSessionRemoved({ deviceId: "mac", ids: ["gone", "gone2"] })
    assert.ok(frame)
    const gone = new Set(frame.ids)
    const sessions = [session("gone"), session("keep"), session("gone2"), session("older")]
    const rooms = [room("gone", { online: false }), room("gone2", { online: false }), room("keep", { online: true })]
    const archives = new Map(archiveKeysOf("mac", ["gone", "keep"]).map((k) => [k, { id: "x" }]))
    const drafts = { gone: { text: "half written", at: 1 }, keep: { text: "keep", at: 2 } }
    const keptSessions = withoutRemovedSessions(sessions, gone)
    const keptRooms = withoutRemovedRooms(rooms, frame.deviceId, gone)
    for (const key of archiveKeysOf(frame.deviceId, frame.ids)) archives.delete(key)
    const keptDrafts = withoutRemovedDrafts(drafts, gone)
    assert.deepEqual(keptSessions.map((x) => x.id), ["keep", "older"])
    assert.deepEqual(keptRooms.map((x) => x.id), ["keep"], "deleted offline rooms removed; online room stays")
    assert.deepEqual([...archives.keys()], ["mac\nkeep"], "deleted archive removed; other kept")
    assert.deepEqual(Object.keys(keptDrafts), ["keep"], "deleted draft removed")
    const target = removalTargetOf(keptSessions, new Set(keptRooms.map((r) => r.id)), gone)
    assert.deepEqual(target, { kind: "switch", id: "keep" })
    assert.deepEqual(removalTargetOf([], new Set(), gone), { kind: "new-session" })
  })
})

/* ---------------- B1: in-flight get_sessions vs session_removed full-table race ---------------- */

describe("B1 rememberPurgedSessions / purgedIdsOf: tracks purged sessions", () => {
  test("tracks ids per device; idempotent, pure, returns original table when unchanged", () => {
    const table0 = createPurgedSessionTable()
    const table1 = rememberPurgedSessions(table0, "mac", ["gone", "gone2"])
    assert.deepEqual([...purgedIdsOf(table1, "mac")], ["gone", "gone2"])
    assert.equal(table0.size, 0, "input not mutated")
    assert.equal(rememberPurgedSessions(table1, "mac", ["gone"]), table1, "no new ids -> same table")
    assert.equal(rememberPurgedSessions(table1, "mac", []), table1)
    assert.equal(rememberPurgedSessions(table1, "", ["x"]), table1)
    assert.equal(purgedIdsOf(table1, "linux"), undefined, "absent on other device")
    assert.equal(purgedIdsOf(table1, "linux"), undefined)
    assert.equal(purgedIdsOf(rememberPurgedSessions(table0, " mac ", ["x"]), "mac").has("x"), true, "trims deviceId")
  })
  test("devices are isolated; later frames only append to their own device", () => {
    let table = createPurgedSessionTable()
    table = rememberPurgedSessions(table, "mac", ["s1"])
    table = rememberPurgedSessions(table, "linux", ["s1"])
    table = rememberPurgedSessions(table, "mac", ["s2"])
    assert.deepEqual([...purgedIdsOf(table, "mac")], ["s1", "s2"])
    assert.deepEqual([...purgedIdsOf(table, "linux")], ["s1"])
  })
})

describe("B1 withoutPurgedSessions: filters purged rows before applying fetched list", () => {
  test("removes purged rows preserving order; keeps reference when nothing matches", () => {
    const list = [session("gone"), session("keep"), session("gone2")]
    assert.deepEqual(withoutPurgedSessions(list, new Set(["gone", "gone2"])).map((x) => x.id), ["keep"])
    assert.equal(withoutPurgedSessions(list, new Set(["nope"])), list, "no match -> same array (skips setState)")
    assert.equal(withoutPurgedSessions(list, new Set()), list)
    assert.equal(withoutPurgedSessions(list, undefined), list)
    assert.equal(withoutPurgedSessions(undefined, new Set(["gone"])), undefined)
    assert.equal(withoutPurgedSessions([], new Set(["gone"])).length, 0)
  })

  test("B1 ordering: request sent -> session_removed arrives -> response lands: purged row stays filtered", () => {
    const fetched = [session("target"), session("keep-a"), session("keep-b")]
    const purged = rememberPurgedSessions(createPurgedSessionTable(), "mac", ["target"])
    const landed = withoutPurgedSessions(fetched, purgedIdsOf(purged, "mac"))
    assert.deepEqual(landed.map((x) => x.id), ["keep-a", "keep-b"], "target must not reappear")
    assert.deepEqual(withoutPurgedSessions(fetched, purgedIdsOf(purged, "mac")).map((x) => x.id), ["keep-a", "keep-b"])
  })

  test("B1 ordering (reverse): snapshot lands first, delete frame arrives later -> removed cleanly", () => {
    const fetched = [session("target"), session("keep")]
    const purgedBefore = createPurgedSessionTable()
    const landed = withoutPurgedSessions(fetched, purgedIdsOf(purgedBefore, "mac"))
    assert.equal(landed, fetched, "accepted initially before delete frame arrives")
    const afterFrame = withoutRemovedSessions(landed, new Set(["target"]))
    assert.deepEqual(afterFrame.map((x) => x.id), ["keep"])
  })

  test("same session id on another device is unaffected (purged map is per device)", () => {
    const purged = rememberPurgedSessions(createPurgedSessionTable(), "mac", ["s1"])
    const linuxSnapshot = [session("s1"), session("s2")]
    assert.deepEqual(withoutPurgedSessions(linuxSnapshot, purgedIdsOf(purged, "linux")), linuxSnapshot)
  })
})

describe("B1 wiring (source check): purged set filters get_sessions landing", () => {
  test("useRelay: initializes ref, records on session_removed, filters on loadSessions and upsertSessionRow", () => {
    const src = read("relay/useRelay.ts")
    assert.match(src, /const purgedSessionsRef = useRef\(createPurgedSessionTable\(\)\)/)
    const removedAt = src.indexOf('if (type === "session_removed") {')
    assert.ok(removedAt > 0)
    const branch = src.slice(removedAt, src.indexOf('if (type === "error")', removedAt))
    assert.match(
      branch,
      /purgedSessionsRef\.current = rememberPurgedSessions\(purgedSessionsRef\.current, removed\.deviceId, removed\.ids\)/,
      "record purged list before clearing list/roster/archives",
    )
    const loadAt = src.indexOf("const loadSessions = useCallback(")
    const load = src.slice(loadAt, src.indexOf("const clearPending = useCallback(", loadAt))
    assert.match(load, /withoutPurgedSessions\(fetched, purgedIdsOf\(purgedSessionsRef\.current, deviceId\)\)/, "filter before committing full list")
    const fetchedAt = load.indexOf("const fetched = withoutDeletedSessions")
    const setAt = load.indexOf("setSessionsByDevice")
    assert.ok(fetchedAt > 0 && setAt > fetchedAt, "filter before calling setSessionsByDevice")
    assert.match(load, /tickets\.isCurrent\(deviceId, ticket\)/, "per-device request generation guard preserved")
    const upsertAt = src.indexOf("const upsertSessionRow = useCallback(")
    const upsert = src.slice(upsertAt, src.indexOf("// Extension emits incremental manifest", upsertAt))
    assert.match(upsert, /if \(purgedIdsOf\(purgedSessionsRef\.current, deviceId\)\?\.has\(row\.id\)\) return/, "late rename/fork response must not resurrect purged row")
  })
})

describe("wiring (source check)", () => {
  test("useRelay: handles session_removed before room filter, clears all five stores, switches/notifies on current delete", () => {
    const src = read("relay/useRelay.ts")
    const at = src.indexOf('if (type === "session_removed") {')
    assert.ok(at > 0, "has session_removed branch")
    const branch = src.slice(at, src.indexOf('if (type === "error")', at))
    assert.match(branch, /const removed = parseSessionRemoved\(msg\)/)
    assert.match(branch, /setSessionsByDevice\(\(prev\) => \(\{ \.\.\.prev, \[removed\.deviceId\]: keptSessions as SessionEntry\[\] \}\)\)/)
    assert.match(branch, /const keptRooms = withoutRemovedRooms\(roomsRef\.current, removed\.deviceId, gone\)/)
    assert.match(branch, /for \(const key of archiveKeysOf\(removed\.deviceId, removed\.ids\)\) archivesRef\.current\.delete\(key\)/)
    assert.match(branch, /purgeSessionDrafts\(removed\.ids, owner, gone\)/)
    assert.match(branch, /purgeOutbox\(removed, gone, undefined, owner\?\.accountId\)/)
    assert.match(branch, /const target = removalTargetOf\(known, knownRoomIds, gone\)/)
    assert.match(branch, /if \(target\.kind === "switch"\) subscribeRef\.current\(target\.id, true\)/)
    assert.match(branch, /else setPurgedRoom\(\{ deviceId: removed\.deviceId, id: current \|\| lazy, at: Date\.now\(\) \}\)/)
    const clear = branch.lastIndexOf('setDraft("")')
    assert.ok(clear >= 0 && clear < branch.indexOf("subscribeRef.current(target.id"), "fallback session keeps its restored draft")
    assert.match(branch, /draftHydratedRef\.current = false/, "disable draft sync before clearing so deleted draft is not written back")
    assert.match(branch, /setNotice\(\{ text: t\("This session has been deleted"\), tone: "warn" \}\)/)
    const filterAt = src.indexOf("if (msg.room && msg.room !== roomRef.current) return", at)
    assert.ok(filterAt > at, "account-level frame must be handled before room filter")
  })
  test("useRelay exposes one-shot purgedRoom signal (state + return object) for new-session transition", () => {
    const src = read("relay/useRelay.ts")
    assert.match(src, /const \[purgedRoom, setPurgedRoom\] = useState<\{ deviceId: string; id: string; at: number \} \| null>\(null\)/)
    assert.match(src, /^    purgedRoom,$/m, "Relay return object includes purgedRoom")
  })
  test("PiAppBody: observes purgedRoom, calls act.newSession() once per timestamp when roomId is cleared in session view", () => {
    const src = read("pi/containers/PiAppBody.tsx")
    assert.match(src, /const \{ relay, ui, act \} = app/)
    assert.match(src, /const purge = relay\.purgedRoom/)
    assert.match(src, /if \(!purge \|\| purge\.at === handledPurgeAt\.current\) return/)
    assert.match(src, /if \(relay\.roomId\) return/, "wait for next effect until roomId clears")
    assert.match(src, /if \(ui\.view !== "session"\) return/)
    assert.match(src, /handledPurgeAt\.current = purge\.at/)
    assert.match(src, /act\.newSession\(\)/)
    assert.match(src, /\[relay\.purgedRoom, relay\.roomId, ui\.view, act\]/, "re-evaluate on signal / room / view changes")
  })
  test("useRelay: mirrors sessionsByDevice into a ref; purge path skips localStorage hidden list (D6)", () => {
    const src = read("relay/useRelay.ts")
    assert.match(src, /const sessionsByDeviceRef = useRef\(sessionsByDevice\)/)
    assert.match(src, /sessionsByDeviceRef\.current = sessionsByDevice/)
    const at = src.indexOf("const deleteSession = useCallback(")
    const fn = src.slice(at, src.indexOf("\n  )\n", at))
    assert.match(fn, /if \(hasCap\(serverRef\.current, "session\.purge"\)\)/)
    assert.match(fn, /const args = \{ sessionId: id, expectedClearedAt: clearedAt \|\| 0, .*requireTrash: true/)
    assert.match(fn, /channel\.deviceCommand\(target, "delete_session", args,/)
    assert.doesNotMatch(fn, /rememberDeletedSession\(/, "D6: when session.purge is supported, wait for session_removed instead of writing local hidden table")
  })
})
