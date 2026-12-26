import test from "node:test"
import assert from "node:assert/strict"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"

async function setup(t, count = 257, options = {}) {
  const fixture = await openDataRelay(options)
  t.after(fixture.close)
  const rows = sessionRows(count)
  fixture.populate(rows, 1)
  const viewer = await fixture.connect(["session.pages"])
  return { ...fixture, rows, viewer, query: viewer.query }
}

test("viewer pages traverse every tied row once and revalidate without a payload", async t => {
  const { rows, viewer, query, connect } = await setup(t, 431)
  assert.ok(viewer.auth.caps.includes("session.pages"))
  const first = await query()
  assert.equal(first.total, 431)
  assert.equal(first.sessions.length, 200)
  assert.equal(first.sessions[0].online, true)
  assert.equal(first.sessions[1].online, false)
  assert.equal(first.sessions[1].lastThinkingLevel, "high")
  assert.deepEqual(first.sessions[1].lastModel, rows[1].lastModel)
  const ids = first.sessions.map(row => row.id)
  let page = first
  while (page.truncated) {
    const { nextCursor } = page
    assert.equal(typeof nextCursor, "string")
    page = await query({ cursor: nextCursor, limit: 23 })
    assert.equal(page.revision, first.revision)
    assert.ok(page.sessions.length > 0 && page.sessions.length <= 23)
    ids.push(...page.sessions.map(row => row.id))
    assert.ok(ids.length <= rows.length)
  }
  assert.equal(page.nextCursor, null)
  assert.deepEqual(ids, rows.map(row => row.id))
  const unchanged = await query({ ifRevision: first.revision })
  assert.equal(unchanged.unchanged, true)
  assert.equal(unchanged.nextCursor, first.nextCursor)
  assert.equal(unchanged.total, first.total)
  assert.ok(!("sessions" in unchanged))
  const legacy = await connect()
  const old = await legacy.query({ cursor: first.nextCursor, limit: 3 })
  assert.deepEqual(Object.keys(old).sort(), ["deviceId", "id", "sessions", "truncated", "type"])
  assert.equal(old.sessions.length, 200)
  assert.equal(old.truncated, true)
  assert.ok(!("lastModel" in old.sessions[0]))
})

test("pending removal does not consume a page slot, even with the old protocol", async t => {
  const { rows, relay, query, connect } = await setup(t, 5, { maxSessionsListed: 2 })
  const before = await query()
  const ids = [rows[0].id, rows[2].id]
  const cleanup = relay.rooms.cleanup
  assert.equal(cleanup.begin("admin", "pc", ids), true)
  const stale = await query({ cursor: before.nextCursor })
  assert.equal(stale.code, "stale_cursor")
  assert.equal(stale.retryable, true)
  const after = await query({ ifRevision: before.revision })
  assert.equal(after.total, 3)
  assert.deepEqual(after.sessions.map(r => r.id), [rows[1].id, rows[3].id])
  assert.deepEqual((await (await connect()).query()).sessions.map(r => r.id), [rows[1].id, rows[3].id])
  assert.equal(cleanup.finish("pc", ids, "admin"), true)
  assert.equal((await query({ cursor: after.nextCursor })).code, "stale_cursor")
  assert.equal((await query()).total, 5)
})

test("only a committed change invalidates the cached order, including removals, platform and live ownership", async t => {
  const { rows, relay, query } = await setup(t, 5)
  const { index, rooms } = relay
  const first = await query({ limit: 2 })
  const sorted = index.orderedSessions("admin", "pc")
  assert.ok(Object.isFrozen(sorted))
  const update = row => index.applyManifest("admin", "pc", { sessions: [row], updatedAt: 100001 })
  assert.equal(update(rows[1]).written, 0)
  assert.equal(index.orderedSessions("admin", "pc"), sorted)
  assert.ok((await query({ ifRevision: first.revision })).unchanged)
  assert.equal(update({ ...rows[4], updatedAt: 100001, name: "Moved" }).written, 1)
  assert.notEqual(index.orderedSessions("admin", "pc"), sorted)
  assert.equal((await query({ cursor: first.nextCursor })).code, "stale_cursor")
  const moved = await query({ ifRevision: first.revision, limit: 2 })
  assert.equal(moved.sessions[0].name, "Moved")
  assert.equal(index.forgetSession("admin", "pc", rows[4].id, 100002), true)
  assert.equal((await query({ cursor: moved.nextCursor })).code, "stale_cursor")
  const removed = await query({ limit: 2 })
  assert.equal(removed.total, 4)
  rooms.peek(rows[0].id).deviceId = "other"
  const offline = await query({ ifRevision: removed.revision })
  assert.equal(offline.sessions[0].online, false)
  index.upsertDevice("admin", { id: "pc", platform: "windows", updatedAt: 100003 })
  assert.notEqual((await query({ ifRevision: offline.revision })).revision, offline.revision)
  index.release()
  assert.equal((await query({ cursor: removed.nextCursor })).code, "stale_cursor")
  assert.deepEqual((await query()).sessions.map(row => row.id), rows.slice(0, 4).map(row => row.id))
})

test("cursors are device-scoped, the socket owns the account and query failures stay correlated", async t => {
  const { populate, relay, rows, query } = await setup(t, 5)
  populate(rows, 0, "phone")
  populate([{ id: "private", name: "other account" }], 0, "pc", "other")
  const first = await query({ limit: 1, accountId: "other" })
  assert.equal(first.sessions[0].id, rows[0].id)
  assert.equal((await query({ deviceId: "phone", cursor: first.nextCursor })).code, "stale_cursor")
  assert.equal((await query({ deviceId: "absent" })).code, "no_device")
  for (const invalid of [{ limit: null }, { limit: -1 }, { limit: 201 }, { limit: "30" }, { limit: 1.1 }, { cursor: "" },
    { cursor: {} }, { cursor: first.nextCursor, ifRevision: first.revision }, { ifRevision: 123 }]) {
    const error = await query(invalid)
    assert.equal(error.code, "bad_args")
    assert.equal(error.deviceId, "pc")
    assert.ok(error.id)
  }
  const get = relay.index.getDeviceRow
  relay.index.getDeviceRow = () => { throw new Error("do not expose disk path") }
  const failure = await query()
  relay.index.getDeviceRow = get
  assert.equal(failure.type, "error")
  assert.equal(failure.code, "server_error")
  assert.equal(failure.retryable, true)
  assert.equal(failure.deviceId, "pc")
  assert.doesNotMatch(failure.message, /disk path/)
  assert.equal((await query()).total, 5)
})

test("byte-limited pages advance from the first unsent UTF-8 row, with a terminal error for an indivisible row", async t => {
  const { relay, query, rows, connect } = await setup(t, 27, { viewerMaxBufferBytes: 4800 })
  relay.index.applyManifest("admin", "pc", { sessions: rows.map(r => ({ ...r, name: "你好".repeat(128) })), updatedAt: 100001 })
  const old = await (await connect()).query()
  assert.equal(old.type, "session_list")
  assert.equal(old.truncated, true)
  assert.ok(old.sessions.length > 0 && Buffer.byteLength(JSON.stringify(old)) <= 4800)
  const seen = []
  let cursor
  do {
    const page = await query({ cursor })
    assert.equal(page.type, "session_list")
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4800)
    assert.ok(page.sessions.length > 0 && page.sessions.length < rows.length)
    seen.push(...page.sessions.map(row => row.id))
    assert.ok(seen.length <= rows.length)
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(seen, rows.map(row => row.id))
  relay.index.applyManifest("admin", "pc", { sessions: [{ ...rows[0], name: "太长".repeat(1500) }], updatedAt: 100002 })
  const oversize = await query()
  assert.equal(oversize.code, "payload_too_large")
  assert.equal(oversize.deviceId, "pc")
})

test("a burst above the viewer budget returns a correlated read delay without weakening the limit", async t => {
  const { connect, populate, close } = await openDataRelay({ rateBurst: 1, ratePerSec: 2 })
  t.after(close)
  populate(sessionRows(5))
  const viewer = await connect(["room.delta", "session.pages"])
  const busy = await viewer.query()
  assert.equal(busy.code, "rate_limited")
  assert.equal(busy.deviceId, "pc")
  assert.ok(Number.isInteger(busy.retryAfterMs) && busy.retryAfterMs > 0 && busy.retryAfterMs <= 500)
  viewer.send({ type: "usage_get", requestId: "activity", deviceId: "pc" })
  const usage = await viewer.next(msg => msg.id === "activity")
  assert.equal(usage.code, "rate_limited")
  assert.equal(usage.deviceId, "pc")
  viewer.send({ type: "list_rooms", id: "reload" })
  const retry = await viewer.next(msg => msg.id === "reload")
  assert.equal(retry.code, "rate_limited")
  await new Promise(resolve => setTimeout(resolve, retry.retryAfterMs + 10))
  viewer.send({ type: "list_rooms", id: "reload" })
  assert.equal((await viewer.next(msg => msg.id === "reload")).type, "room_list")
  const old = await connect()
  const legacy = await old.query()
  assert.equal(legacy.code, "rate_limited")
  assert.ok(!("retryAfterMs" in legacy))
})

const activeCaps = ["session.pages", "session.changes"]
function mergeChanges(rows, result) {
  const { removed, upsert, baseCount } = result.changes
  assert.equal(baseCount, rows.length)
  const changed = new Set([...removed, ...upsert.map(item => item.session.id)])
  assert.equal(changed.size, removed.length + upsert.length)
  const next = rows.filter(item => !changed.has(item.id))
  let previous = -1
  for (const { index, session } of upsert) {
    assert.ok(index > previous && index <= next.length)
    previous = index
    next.splice(index, 0, session)
  }
  return next
}

test("a change to one of 6301 indexed sessions costs one small read, without retaining any old metadata", async t => {
  const { relay, rows, connect } = await setup(t, 6301)
  const { query } = await connect(activeCaps)
  let page = await query()
  const loaded = [...page.sessions]
  while (page.nextCursor) {
    page = await query({ cursor: page.nextCursor })
    loaded.push(...page.sessions)
  }
  assert.equal(loaded.length, 6301)
  const last = rows.at(-1)
  const saved = relay.index.applyManifest("admin", "pc", {
    sessions: [{ ...last, name: "New title", updatedAt: 200_000 }], updatedAt: 200_000,
  })
  assert.ok(saved.libraryChanged)
  const changed = await query({ ifRevision: page.revision, loaded: loaded.length })
  assert.equal(changed.changes.baseRevision, page.revision)
  assert.equal(changed.changes.upsert.length, 1)
  assert.equal(changed.changes.upsert[0].index, 0)
  assert.equal(changed.changes.upsert[0].session.name, "New title")
  assert.equal(changed.truncated, false)
  assert.equal(changed.nextCursor, null)
  assert.ok(!("sessions" in changed))
  assert.ok(Buffer.byteLength(JSON.stringify(changed)) < 1200)
  const updated = mergeChanges(loaded, changed)
  assert.deepEqual(updated.map(r => r.id), relay.index.orderedSessions("admin", "pc").map(r => r.id))
  assert.ok((await query({ ifRevision: changed.revision, loaded: updated.length })).unchanged)
  assert.equal(relay.index.forgetSession("admin", "pc", last.id, 200001), true)
  const removed = await query({ ifRevision: changed.revision, loaded: updated.length })
  assert.deepEqual(removed.changes.removed, [last.id])
  assert.equal(removed.changes.upsert.length, 0)
  assert.equal(mergeChanges(updated, removed).length, 6300)
  for (const window of relay.rooms.sessionChanges.windows.values()) {
    assert.doesNotMatch(JSON.stringify(window), /New title|\/work\/|Review the latest/)
  }
})

test("different viewer depths stay consistent across inserts, boundary moves, online changes, cleanup and continuation", async t => {
  const { relay, connect, rows } = await setup(t, 284)
  const a = await connect(activeCaps)
  const b = await connect(activeCaps)
  const openA = await a.query({ limit: 50 })
  const openB = await b.query({ limit: 200 })
  const moreB = await b.query({ cursor: openB.nextCursor })
  const full = [...openB.sessions, ...moreB.sessions]
  const update = { ...rows.at(-1), updatedAt: 100010 }
  const inserted = { ...rows.at(-1), id: "inserted", path: "/sessions/added.jsonl", updatedAt: 100010 }
  relay.index.applyManifest("admin", "pc", { updatedAt: 100010, sessions: [update, inserted] })
  relay.rooms.peek(rows[0].id).online = false
  const [partial, complete] = await Promise.all([
    a.query({ ifRevision: openA.revision, loaded: 50, limit: 50 }),
    b.query({ ifRevision: openB.revision, loaded: full.length }),
  ])
  assert.equal(partial.revision, complete.revision)
  assert.equal(complete.nextCursor, null)
  assert.equal(partial.changes.removed.length, 2)
  assert.notEqual(partial.nextCursor, null)
  assert.deepEqual(complete.changes.removed, [])
  const head = mergeChanges(openA.sessions, partial)
  const all = mergeChanges(full, complete)
  assert.equal(head.length, 50)
  assert.equal(all.length, 285)
  assert.equal(head[2].online, false)
  assert.deepEqual(head, all.slice(0, 50))
  assert.deepEqual((await a.query({ cursor: partial.nextCursor, limit: 11 })).sessions, all.slice(50, 61))
  assert.ok(relay.rooms.cleanup.begin("admin", "pc", [inserted.id]))
  const filtered = await a.query({ ifRevision: partial.revision, loaded: 50 })
  assert.deepEqual(mergeChanges(head, filtered), all.slice(1, 51))
  assert.ok(relay.rooms.cleanup.finish("pc", [inserted.id], "admin"))
  const restored = await a.query({ ifRevision: filtered.revision, loaded: 50 })
  assert.deepEqual(mergeChanges(all.slice(1, 51), restored), head)
})

test("changes require both capabilities, a known account and device prefix, and small bounded edits", async t => {
  const { relay, connect, viewer, rows, populate } = await setup(t, 204)
  populate(rows, 0, "another")
  const { query } = await connect(activeCaps)
  const base = await query()
  assert.equal((await query({ loaded: 10 })).code, "bad_args")
  assert.equal((await query({ ifRevision: base.revision, loaded: 0 })).code, "bad_args")
  const other = await query({ ifRevision: base.revision, loaded: 200, deviceId: "another" })
  assert.ok(other.sessions && !other.changes)
  const publish = (sessions, updatedAt) => relay.index.applyManifest("admin", "pc", { sessions, updatedAt })
  publish([{ ...rows[0], name: "Renamed" }], 100010)
  const unserved = await query({ ifRevision: base.revision, loaded: 204 })
  assert.ok(unserved.sessions && !unserved.changes)
  const legacy = await viewer.query({ ifRevision: base.revision, loaded: 200 })
  assert.ok(legacy.sessions && !legacy.changes)
  publish(rows.slice(0, 102).map(row => ({ ...row, name: "Many updates" })), 100020)
  const many = await query({ ifRevision: unserved.revision, loaded: 200 })
  assert.ok(many.sessions && !many.changes)
  for (let i = 0; i < 38; i++) {
    publish([{ ...rows[3], name: "Version " + i }], 100021 + i)
    await query()
  }
  assert.ok(relay.rooms.sessionChanges.windows.size <= 32)
  const evicted = await query({ ifRevision: many.revision, loaded: 200 })
  assert.ok(evicted.sessions && !evicted.changes)
})

test("only paged readers near the connection budget receive a bounded refill hint", async t => {
  const { sessionList } = await import("../relay/sessionPages.js")
  const { relay } = await setup(t, 7)
  const config = { ...relay.cfg, rateBurst: 60, ratePerSec: 20 }
  const query = (tokens, overrides, frame) => sessionList({ id: "probe", deviceId: "pc", limit: 2, ...frame }, {
    accountId: "admin", index: relay.index, rooms: relay.rooms, paged: true, config, tokens, ...overrides,
  })
  const first = query(3)
  assert.equal(first.sessions.length, 2)
  assert.ok(!("nextReadAfterMs" in first))
  const next = query(2, {}, { cursor: first.nextCursor })
  assert.equal(next.nextReadAfterMs, 50)
  assert.equal(next.sessions.length, 2)
  const cached = query(2.5, {}, { ifRevision: first.revision })
  assert.equal(cached.nextReadAfterMs, 25)
  assert.equal(cached.unchanged, true)
  assert.equal(query(0, { config: { ...config, ratePerSec: 1 } }).nextReadAfterMs, 1000)
  assert.equal(query(0, { config: { ...config, rateBurst: 1 } }).nextReadAfterMs, 50)
  assert.ok(!("nextReadAfterMs" in query(0, { paged: false })))
})

const searchCaps = [...activeCaps, "session.search"]
test("a targeted search crosses 63 pages without growing the browser's normal session window", async t => {
  const { rows, relay, connect, populate, viewer } = await setup(t, 6301)
  populate([{ id: "foreign", name: "Notes for session 6300" }], 0, "pc", "another-account")
  const { query } = await connect(searchCaps)
  const first = await query({ limit: 100 })
  const request = { type: "search_sessions", cursor: first.nextCursor, query: "  NOTES FOR SESSION 6300 " }
  const found = await query({ ...request, accountId: "another-account" })
  assert.equal(found.type, "session_matches")
  assert.equal(found.revision, first.revision)
  assert.equal(found.truncated, false)
  assert.equal(found.nextCursor, null)
  assert.deepEqual(found.sessions.map(r => r.id), [rows.at(-1).id])
  assert.ok(!("query" in found))
  assert.ok(Buffer.byteLength(JSON.stringify(found)) < 800)
  assert.equal(relay.rooms.sessionChanges.count, 100)
  assert.equal((await query({ cursor: first.nextCursor, limit: 100 })).sessions[0].id, rows[100].id)
  assert.equal((await viewer.query(request)).code, "unsupported")
  assert.equal((await (await connect(["session.search"])).query(request)).code, "unsupported")
  for (const invalid of [{ query: null }, { query: "  " }, { query: "x".repeat(101) }, { limit: 41 },
    { ifRevision: first.revision, cursor: undefined }, { loaded: 10 }, { cursor: "bad" }]) {
    const bad = await query({ ...request, ...invalid })
    assert.equal(bad.code, "bad_args")
    assert.equal(bad.deviceId, "pc")
  }
  relay.index.applyManifest("admin", "pc", { updatedAt: 100001, sessions: [{ ...rows[0], name: "Changed" }] })
  assert.equal((await query(request)).code, "stale_cursor")
  assert.equal((await query({ ...request, cursor: undefined })).sessions.length, 1)
})

test("metadata search respects cleanup, sealed previews, Unicode and transport-sized continuations", async t => {
  const { relay, connect, populate } = await setup(t, 0, { viewerMaxBufferBytes: 4100 })
  const rows = sessionRows(43).map((r, i) => ({
    ...r, name: i === 0 ? "Other" : "资料 [a.*] ".repeat(42),
    ...(i === 0 ? { firstMessage: null, firstMessageEnc: { enc: 1, ct: "RU5W" } } : {}),
  }))
  populate(rows)
  const { query } = await connect(searchCaps)
  const search = (text, cursor) => query({ type: "search_sessions", query: text, cursor })
  assert.deepEqual((await search("RU5W")).sessions, [])
  assert.deepEqual((await search("file-not-present")).sessions, [])
  assert.ok((await search("/WORK/PROJECT-2")).sessions.length)
  assert.equal((await search("review THE latest")).sessions[0].id, rows[1].id)
  assert.ok(relay.rooms.cleanup.begin("admin", "pc", [rows[4].id]))
  const ids = []
  let cursor
  do {
    const reply = await search("资料 [A.*]", cursor)
    assert.equal(reply.type, "session_matches")
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 4100)
    assert.ok(reply.sessions.length > 0)
    ids.push(...reply.sessions.map(s => s.id))
    assert.ok(ids.length <= rows.length)
    cursor = reply.nextCursor
  } while (cursor)
  assert.deepEqual(ids, rows.slice(1).filter(row => row !== rows[4]).map(row => row.id))
  assert.equal(relay.rooms.sessionChanges.count, 0)
  assert.ok(relay.rooms.cleanup.finish("pc", [rows[4].id], "admin"))
})

test("a sparse search advances through a bounded empty page", async t => {
  const { connect, rows } = await setup(t, 8200)
  const { query } = await connect(searchCaps)
  const frame = { type: "search_sessions", query: "Notes for session 8199" }
  const first = await query(frame)
  assert.deepEqual(first.sessions, [])
  assert.equal(first.truncated, true)
  assert.ok(first.nextCursor)
  const end = await query({ ...frame, cursor: first.nextCursor })
  assert.equal(end.sessions[0].id, rows.at(-1).id)
  assert.equal(end.nextCursor, null)
})

test("the search work limit advances across large unmatched previews without skipping the first hit", async t => {
  const { relay, connect } = await setup(t, 0)
  const rows = sessionRows(6).map((row, i) => ({
    ...row, firstMessage: i === 5 ? "Final phrase" : "a".repeat(1024 * 1024),
  }))
  assert.ok(relay.index.applyManifest("admin", "pc", { updatedAt: 100002, sessions: rows }).ok)
  const { query } = await connect(searchCaps)
  const find = { type: "search_sessions", query: "Final phrase" }
  const first = await query(find)
  assert.deepEqual(first.sessions, [])
  assert.ok(first.nextCursor)
  const final = await query({ ...find, cursor: first.nextCursor })
  assert.deepEqual(final.sessions.map(s => s.id), [rows[5].id])
  assert.equal(final.nextCursor, null)
})
