import test from "node:test"
import assert from "node:assert/strict"
import {
  rememberHidden, hiddenKey, clearHidden, hiddenFor, withoutDeletedRooms, readDeletedSessions,
} from "../ui/src/relay/deletedSessions.ts"
import {
  sessionChecks, createPurgedSessionTable, purgedIdsOf, restoreSessions, rememberPurgedSessions,
} from "../ui/src/relay/sessionRemoved.ts"
import { sessionDraftKey } from "../ui/src/relay/drafts.ts"
import { sameTarget, relayStorageId } from "../ui/src/relay/sessionTarget.ts"
import {
  EMPTY_OUTBOX, nextReplay, outboxReducer, parseOutbox, serializeOutbox, outboxOf,
} from "../ui/src/pi/model/outbox.ts"
import {
  emptySidebarLocalState, ownedSidebarScope, adoptSidebarScope, sidebarStorageScope,
  toggleSidebarArchive, toggleSidebarPin, clearSidebarSessions, parseSidebarLocalState,
  serializeSidebarLocalState, sidebarBindings, setSidebarFolderCollapsed,
} from "../ui/src/pi/sidebar/storage.ts"
import { effectiveSidebarArchivesOf } from "../ui/src/pi/model/settingsHost.ts"
import { indexSessions, sessionForTarget } from "../ui/src/pi/model/sidebarSource.ts"

const owner = { deviceId: "pc", accountId: "personal", relayId: "ws://127.0.0.1:7515/" }
const elsewhere = { ...owner, relayId: "ws://127.0.0.1:7516/" }
const laptop = { ...owner, deviceId: "laptop" }
const fresh = { ...owner, clearedAt: 519 }
const roomId = "project_notes"
const now = Date.now()
const day = 86400000
function storage() {
  const data = new Map()
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
}

test("local hiding stays with the device and server and can be reversed without affecting another copy", () => {
  const s = storage()
  for (const t of [owner, elsewhere, laptop]) assert.ok(rememberHidden(s, roomId, t))
  assert.equal(clearHidden(s, owner), 1)
  const deleted = readDeletedSessions(s, Date.now())
  assert.equal(hiddenFor(deleted, owner).has(roomId), false)
  assert.equal(hiddenFor(deleted, elsewhere).has(roomId), true)
  assert.equal(hiddenFor(deleted, laptop).has(roomId), true)
  const rows = [owner, laptop].map(target => ({ ...target, id: roomId, online: false }))
  assert.deepEqual(withoutDeletedRooms(rows, deleted, null, owner), [rows[0]])
  assert.equal(clearHidden(s, laptop, ["other"]), 0)
  assert.equal(clearHidden(s, laptop, [roomId]), 1)
  assert.equal(readDeletedSessions(s, now).size, 1)
  assert.equal(rememberHidden({ ...s, setItem() { throw Error("full") } }, "again", owner), null)
  assert.equal(rememberHidden(null, "x", owner), null)
})

test("archive migration is one-time, display name collisions never bind a second server", () => {
  const a = ownedSidebarScope(owner, "pc")
  const b = ownedSidebarScope(elsewhere, "pc")
  const legacy = sidebarStorageScope("Home", "pc")
  let state = toggleSidebarPin(emptySidebarLocalState(), legacy, "pc::other")
  state = toggleSidebarArchive(state, legacy, "pc::project_notes")
  state = setSidebarFolderCollapsed(state, legacy, "projects", false)
  state = adoptSidebarScope(state, legacy, a)
  state = adoptSidebarScope(state, legacy, b)
  assert.ok(!state.scopes[legacy] && !state.scopes[b])
  assert.deepEqual(sidebarBindings(state, owner).sort(), [hiddenKey(roomId, owner), hiddenKey("other", owner)].sort())
  assert.deepEqual(sidebarBindings(state, elsewhere), [])
  state = toggleSidebarArchive(state, b, "pc::project_notes")
  state = clearSidebarSessions(state, owner, "pc", [roomId])
  assert.deepEqual(state.scopes[a].archives, [])
  assert.deepEqual(state.scopes[b].archives, ["pc::project_notes"])
  assert.deepEqual(state.scopes[a].pins, ["pc::other"])
  assert.equal(state.scopes[a].folders.projects, false)
})

test("manual unarchive resets the local automatic archive clock without editing the Pi row", () => {
  const key = "pc::project_notes", scope = ownedSidebarScope(owner, "pc")
  const updatedAt = now - 14 * day
  const input = { sessions: [{ key, updatedAt }], autoArchive: "7d", now, manualArchives: [] }
  assert.deepEqual(effectiveSidebarArchivesOf(input), [key])
  const state = toggleSidebarArchive(emptySidebarLocalState(), scope, key, now, true)
  const roundTrip = parseSidebarLocalState(serializeSidebarLocalState(state)).scopes[scope]
  assert.deepEqual(roundTrip.archives, [])
  assert.deepEqual(effectiveSidebarArchivesOf({ ...input, ...roundTrip }), [])
  assert.deepEqual(effectiveSidebarArchivesOf({ ...input, ...roundTrip, now: now + 8 * day }), [key])
  assert.equal(input.sessions[0].updatedAt, updatedAt)
})

test("old tabs cannot replay a pre-removal prompt to a restored file with the same id", () => {
  let state = EMPTY_OUTBOX
  const keys = []
  for (const [i, target] of [owner, fresh, elsewhere, laptop].entries()) {
    state = outboxReducer(state, {
      type: "enqueue", roomId, target, cid: "item-" + i, dedupeKey: "key-" + i, text: "private " + i, at: now,
    })
    keys.push(sessionDraftKey(roomId, target))
  }
  state = parseOutbox(serializeOutbox(state))
  assert.equal(new Set(keys).size, 4)
  assert.equal(sameTarget(owner, fresh), false)
  assert.equal(nextReplay(state, roomId, fresh).cid, "item-1")
  assert.equal(nextReplay(state, roomId, { ...fresh, clearedAt: 932 }), null)
  const gone = { type: "purge", target: owner, roomIds: new Set([roomId]) }
  state = outboxReducer(state, { ...gone, retainFrom: new Map([[roomId, fresh.clearedAt]]) })
  assert.equal(outboxOf(state, roomId).length, 3)
  assert.equal(nextReplay(state, roomId, owner), null)
  assert.equal(nextReplay(state, roomId, fresh).cid, "item-1")
  state = outboxReducer(state, gone)
  assert.deepEqual(outboxOf(state, roomId).map(row => row.cid), ["item-2","item-3"])
})

test("reconnect checks deduplicate ids, split at 200 and never carry local text, paths or credentials", () => {
  const keys = Array.from({ length: 410 }, (_, i) => sessionDraftKey("s_" + i, owner))
  keys.push(sessionDraftKey("s_0", fresh), sessionDraftKey("other", elsewhere), sessionDraftKey("ignored", { ...owner, accountId: "another" }))
  const frames = sessionChecks(keys, { byRoom: { x: [{ ...owner, roomId: "s_0", text: "secret" }] } }, owner.relayId, owner.accountId)
  assert.deepEqual(frames.map(f => f.ids.length), [200, 200, 10])
  assert.equal(new Set(frames.flatMap(f => f.ids)).size, 410)
  assert.ok(frames.every(frame => Object.keys(frame).sort().join() === "deviceId,ids"))
  assert.doesNotMatch(JSON.stringify(frames), /secret|other|ignored|127\.0\.0\.1/)
  assert.equal(relayStorageId("wss://example.org/relay?ticket=discard#auth"), "wss://example.org/relay")
})

test("verified restoration lifts only the corresponding device and session fence", () => {
  let table = rememberPurgedSessions(createPurgedSessionTable(), "pc", [roomId, "other"])
  table = rememberPurgedSessions(table, "laptop", [roomId])
  table = restoreSessions(table, { deviceId: "pc", ids: [roomId] })
  assert.deepEqual([...purgedIdsOf(table, "pc")], ["other"])
  assert.deepEqual([...purgedIdsOf(table, "laptop")], [roomId])
})

test("session lookup distinguishes ids sharing the same underscore suffix", () => {
  const items = ["design_notes", "project_notes"].map((id, i) => ({ id, path: "/work/1655_" + id + ".jsonl", deviceId: "pc-" + i }))
  const index = indexSessions(items)
  for (const row of items) {
    assert.equal(sessionForTarget(index, { roomId: row.id, deviceId: row.deviceId }), row)
    assert.equal(sessionForTarget(index, { roomId: row.id, deviceId: "other" }), undefined)
  }
})
