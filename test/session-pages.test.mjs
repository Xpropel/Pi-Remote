import test from "node:test"
import assert from "node:assert/strict"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"

import { isResultFrame } from "../protocol/personal.mts"
import protocol from "../protocol/v5.json" with { type: "json" }

const readIndex = peer => async (params = {}) => {
  const op = Object.hasOwn(params, "query") ? "sessions.search" : "sessions.list"
  const reply = await peer.request(op, { deviceId: "pc", ...params })
  assert.ok(isResultFrame(reply), "typed " + op + " result")
  assert.equal(reply.op, op)
  assert.ok(reply.id)
  return reply.ok ? reply.data : reply.error
}

async function setup(t, count = 257, options = {}) {
  const fixture = await openDataRelay(options)
  t.after(fixture.close)
  const rows = sessionRows(count)
  fixture.populate(rows, 1)
  const viewer = await fixture.connect()
  return { ...fixture, rows, viewer, query: readIndex(viewer) }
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
  assert.equal(unchanged.kind, "unchanged")
  assert.equal(unchanged.nextCursor, first.nextCursor)
  assert.equal(unchanged.total, first.total)
  assert.ok(!("sessions" in unchanged))
  const next = await readIndex(await connect())({ cursor: first.nextCursor, limit: 3 })
  assert.equal(next.kind, "page")
  assert.equal(next.sessions.length, 3)
  assert.equal(next.truncated, true)
  assert.deepEqual(next.sessions[0].lastModel, rows[200].lastModel)
})

test("pending removal does not consume a page slot for either viewer", async t => {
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
  assert.deepEqual((await readIndex(await connect())()).sessions.map(r => r.id), [rows[1].id, rows[3].id])
  assert.equal(cleanup.finish("pc", ids, "admin"), true)
  assert.equal((await query({ cursor: after.nextCursor })).code, "stale_cursor")
  assert.equal((await query()).total, 5)
})

test("only a committed change invalidates the cached order, including removals, platform and live ownership", async t => {
  const { rows, relay, query } = await setup(t, 5)
  const { index, rooms } = relay
  const first = await query({ limit: 2 })
  const sorted = index.sessionRevision("admin", "pc")
  const update = row => index.applyManifest("admin", "pc", { sessions: [row], updatedAt: 100001 })
  assert.equal(update(rows[1]).written, 0)
  assert.equal(index.sessionRevision("admin", "pc"), sorted)
  assert.ok((await query({ ifRevision: first.revision })).kind === "unchanged")
  assert.equal(update({ ...rows[4], updatedAt: 100001, name: "Moved" }).written, 1)
  assert.notEqual(index.sessionRevision("admin", "pc"), sorted)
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
  const { populate, relay, rows, query, viewer } = await setup(t, 5)
  populate(rows, 0, "phone")
  await viewer.call("roster.get")
  populate([{ id: "private", name: "other account" }], 0, "pc", "other")
  assert.equal((await query({ limit: 1, accountId: "other" })).code, "bad_args")
  const first = await query({ limit: 1 })
  assert.equal(first.sessions[0].id, rows[0].id)
  assert.equal((await query({ deviceId: "phone", cursor: first.nextCursor })).code, "stale_cursor")
  assert.equal((await query({ deviceId: "absent" })).code, "no_device")
  for (const invalid of [{ limit: null }, { limit: -1 }, { limit: 201 }, { limit: "30" }, { limit: 1.1 }, { cursor: "" },
    { cursor: {} }, { cursor: first.nextCursor, ifRevision: first.revision }, { ifRevision: 123 }]) {
    const error = await query(invalid)
    assert.equal(error.code, "bad_args")
    assert.equal(error.retryable, false)
  }
  const get = relay.index.getDeviceRow
  relay.index.getDeviceRow = () => { throw new Error("do not expose disk path") }
  const failure = await query()
  relay.index.getDeviceRow = get
  assert.equal(failure.code, "server_error")
  assert.equal(failure.retryable, true)
  assert.ok(!("deviceId" in failure))
  assert.doesNotMatch(failure.message, /disk path/)
  assert.equal((await query()).total, 5)
})

test("byte-limited pages advance from the first unsent UTF-8 row, with a terminal error for an indivisible row", async t => {
  const { relay, query, rows, connect } = await setup(t, 27, { viewerMaxBufferBytes: 4800 })
  relay.index.applyManifest("admin", "pc", { sessions: rows.map(r => ({ ...r, name: "你好".repeat(128) })), updatedAt: 100001 })
  const old = await readIndex(await connect())()
  assert.equal(old.kind, "page")
  assert.equal(old.truncated, true)
  assert.ok(old.sessions.length > 0 && Buffer.byteLength(JSON.stringify(old)) <= 4800)
  const seen = []
  let cursor
  do {
    const page = await query({ cursor })
    assert.equal(page.kind, "page")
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
  assert.equal(oversize.retryable, false)
})

test("a burst above the viewer budget returns a correlated read delay without weakening the limit", async t => {
  const { connect, populate, close } = await openDataRelay({ rateBurst: 1, ratePerSec: 2 })
  t.after(close)
  populate(sessionRows(5))
  const viewer = await connect(["room.delta", "session.pages"])
  const busy = await readIndex(viewer)()
  assert.equal(busy.code, "rate_limited")
  assert.ok(Number.isInteger(busy.retryAfterMs) && busy.retryAfterMs > 0 && busy.retryAfterMs <= 500)
  for (const [op, params] of [["usage.get", { deviceId: "pc" }], ["roster.get", {}]]) {
    const result = await viewer.request(op, params)
    assert.ok(isResultFrame(result))
    assert.equal(result.error.code, "rate_limited")
    assert.ok(result.error.retryAfterMs > 0)
  }
  const burst = await readIndex(await connect())()
  assert.equal(burst.code, "rate_limited")
  assert.ok(burst.retryAfterMs > 0)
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
  const query = readIndex(await connect(activeCaps))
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
  assert.ok((await query({ ifRevision: changed.revision, loaded: updated.length })).kind === "unchanged")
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
  const openA = await readIndex(a)({ limit: 50 })
  const openB = await readIndex(b)({ limit: 200 })
  const moreB = await readIndex(b)({ cursor: openB.nextCursor })
  const full = [...openB.sessions, ...moreB.sessions]
  const update = { ...rows.at(-1), updatedAt: 100010 }
  const inserted = { ...rows.at(-1), id: "inserted", path: "/sessions/added.jsonl", updatedAt: 100010 }
  relay.index.applyManifest("admin", "pc", { updatedAt: 100010, sessions: [update, inserted] })
  relay.rooms.peek(rows[0].id).online = false
  const [partial, complete] = await Promise.all([
    readIndex(a)({ ifRevision: openA.revision, loaded: 50, limit: 50 }),
    readIndex(b)({ ifRevision: openB.revision, loaded: full.length }),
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
  assert.deepEqual((await readIndex(a)({ cursor: partial.nextCursor, limit: 11 })).sessions, all.slice(50, 61))
  assert.ok(relay.rooms.cleanup.begin("admin", "pc", [inserted.id]))
  const filtered = await readIndex(a)({ ifRevision: partial.revision, loaded: 50 })
  assert.deepEqual(mergeChanges(head, filtered), all.slice(1, 51))
  assert.ok(relay.rooms.cleanup.finish("pc", [inserted.id], "admin"))
  const restored = await readIndex(a)({ ifRevision: filtered.revision, loaded: 50 })
  assert.deepEqual(mergeChanges(all.slice(1, 51), restored), head)
})

test("changes require a served prefix in the same account and computer and small bounded edits", async t => {
  const { relay, connect, viewer, rows, populate } = await setup(t, 204)
  populate(rows, 0, "another")
  const query = readIndex(await connect(activeCaps))
  const base = await query()
  assert.equal((await query({ loaded: 10 })).code, "bad_args")
  assert.equal((await query({ ifRevision: base.revision, loaded: 0 })).code, "bad_args")
  const other = await query({ ifRevision: base.revision, loaded: 200, deviceId: "another" })
  assert.ok(other.sessions && !other.changes)
  const publish = (sessions, updatedAt) => relay.index.applyManifest("admin", "pc", { sessions, updatedAt })
  publish([{ ...rows[0], name: "Renamed" }], 100010)
  const unserved = await query({ ifRevision: base.revision, loaded: 204 })
  assert.ok(unserved.sessions && !unserved.changes)
  const peer = await readIndex(viewer)({ ifRevision: base.revision, loaded: 200 })
  assert.equal(peer.kind, "changes")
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

test("revalidation and a distant search cursor cannot establish a list prefix that was never served", async t => {
  const { relay, query, rows } = await setup(t, 110)
  const base = await query({ limit: 3 })
  const history = relay.rooms.sessionChanges
  const matches = await query({ query: "notes", limit: 40 })
  const distant = await query({ cursor: matches.nextCursor, limit: 1 })
  assert.equal(distant.sessions[0].id, rows[40].id)
  assert.equal(history.count, 3)
  for (const limit of [3, 100]) {
    const result = await query({ limit, ifRevision: base.revision, loaded: 90 })
    assert.equal(result.kind, "unchanged")
    assert.equal(history.count, 3)
  }
  assert.ok(relay.index.applyManifest("admin", "pc", { sessions: [{ ...rows[0], name: "Updated" }] }).ok)
  const fallback = await query({ limit: 3, ifRevision: base.revision, loaded: 90 })
  assert.equal(fallback.kind, "page")
  const served = await query({ limit: 3, ifRevision: base.revision, loaded: 3 })
  assert.deepEqual(mergeChanges(base.sessions, served), fallback.sessions)
})

test("two viewers refreshing different depths read each new identity from SQLite only once", async t => {
  const { relay, query, rows, connect } = await setup(t, 121)
  const peer = readIndex(await connect(activeCaps))
  const base = await query()
  const edited = { ...rows[40], name: "Moved", updatedAt: 150000 }
  assert.ok(relay.index.applyManifest("admin", "pc", { sessions: [edited] }).ok)
  const tags = t.mock.method(relay.index.sessionCatalog("admin", "pc"), "tags")
  const refresh = (read, loaded) => read({ ifRevision: base.revision, loaded })
  const first = await refresh(query, 50)
  const full = await refresh(peer, rows.length)
  const shorter = await refresh(query, 20)
  const expected = mergeChanges(base.sessions, full)
  assert.equal(expected[0].id, edited.id)
  assert.deepEqual(mergeChanges(base.sessions.slice(0, 50), first), expected.slice(0, 50))
  assert.deepEqual(mergeChanges(base.sessions.slice(0, 20), shorter), expected.slice(0, 20))
  assert.deepEqual(tags.mock.calls.map(call => call.arguments.slice(0, 2)), [[0, 50], [50, 71]])
  assert.equal(relay.rooms.sessionChanges.count, 2 * rows.length)
})

test("interrupted pages and over-budget changes never extend retained history beyond the reply", async t => {
  const { relay, query, rows } = await setup(t, 14, { viewerMaxBufferBytes: 4800 })
  const history = relay.rooms.sessionChanges
  const first = await query({ limit: 7 })
  const store = relay.index.sessionCatalog("admin", "pc")
  const read = store.tags
  const blocked = t.mock.method(store, "tags", function* (...args) {
    for (const row of read.apply(this, args)) {
      yield row
      throw new Error("interrupted catalog read")
    }
  })
  assert.equal((await query({ cursor: first.nextCursor })).code, "server_error")
  blocked.mock.restore()
  assert.equal(history.windows.get(first.revision).items.length, first.sessions.length)
  const last = await query({ cursor: first.nextCursor })
  assert.equal(last.nextCursor, null)
  assert.equal(history.count, rows.length)
  const edit = { ...rows.at(-1), name: "字".repeat(2000) }
  assert.ok(relay.index.applyManifest("admin", "pc", { sessions: [edit] }).ok)
  const fallback = await query({ limit: 7, ifRevision: first.revision, loaded: rows.length })
  assert.equal(fallback.kind, "page")
  assert.equal(history.windows.get(fallback.revision).items.length, fallback.sessions.length)
  assert.equal(history.count, rows.length + fallback.sessions.length)
})

test("only paged readers near the connection budget receive a bounded refill hint", async t => {
  const { sessionList } = await import("../relay/sessionPages.js")
  const { relay } = await setup(t, 7)
  const config = { ...relay.cfg, rateBurst: 60, ratePerSec: 20 }
  const query = (tokens, overrides, frame) => sessionList({ id: "probe", op: "sessions.list", params: { deviceId: "pc", limit: 2, ...frame } }, {
    accountId: "admin", index: relay.index, rooms: relay.rooms, config, tokens, ...overrides,
  })
  const first = query(3)
  assert.equal(first.sessions.length, 2)
  assert.ok(!("nextReadAfterMs" in first))
  const next = query(2, {}, { cursor: first.nextCursor })
  assert.equal(next.nextReadAfterMs, 50)
  assert.equal(next.sessions.length, 2)
  const cached = query(2.5, {}, { ifRevision: first.revision })
  assert.equal(cached.nextReadAfterMs, 25)
  assert.equal(cached.kind, "unchanged")
  assert.equal(query(0, { config: { ...config, ratePerSec: 1 } }).nextReadAfterMs, 1000)
  assert.equal(query(0, { config: { ...config, rateBurst: 1 } }).nextReadAfterMs, 50)
})

const searchCaps = [...activeCaps, "session.search"]
test("a targeted search crosses 63 pages without growing the browser's normal session window", async t => {
  const { rows, relay, connect, populate, viewer } = await setup(t, 6301)
  populate([{ id: "foreign", name: "Notes for session 6300" }], 0, "pc", "another-account")
  const query = readIndex(await connect(searchCaps))
  const first = await query({ limit: 100 })
  const request = { cursor: first.nextCursor, query: "  NOTES FOR SESSION 6300 " }
  assert.equal((await query({ ...request, accountId: "another-account" })).code, "bad_args")
  const found = await query(request)
  assert.equal(found.revision, first.revision)
  assert.equal(found.truncated, false)
  assert.equal(found.nextCursor, null)
  assert.deepEqual(found.sessions.map(r => r.id), [rows.at(-1).id])
  assert.ok(!("query" in found))
  assert.ok(Buffer.byteLength(JSON.stringify(found)) < 800)
  assert.equal(relay.rooms.sessionChanges.count, 100)
  assert.equal((await query({ cursor: first.nextCursor, limit: 100 })).sessions[0].id, rows[100].id)
  assert.deepEqual((await readIndex(viewer)(request)).sessions, found.sessions)
  assert.deepEqual((await readIndex(await connect([]))(request)).sessions, found.sessions)
  for (const invalid of [{ query: null }, { query: "  " }, { query: "x".repeat(101) }, { limit: 41 },
    { ifRevision: first.revision, cursor: undefined }, { loaded: 10 }, { cursor: "bad" }]) {
    const bad = await query({ ...request, ...invalid })
    assert.equal(bad.code, "bad_args")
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
  const query = readIndex(await connect(searchCaps))
  const search = (text, cursor) => query({ query: text, cursor })
  assert.deepEqual((await search("RU5W")).sessions, [])
  assert.deepEqual((await search("file-not-present")).sessions, [])
  assert.ok((await search("/WORK/PROJECT-2")).sessions.length)
  assert.equal((await search("review THE latest")).sessions[0].id, rows[1].id)
  assert.ok(relay.rooms.cleanup.begin("admin", "pc", [rows[4].id]))
  const ids = []
  let cursor
  do {
    const reply = await search("资料 [A.*]", cursor)
    assert.equal(reply.deviceId, "pc")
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

test("sparse searches advance across empty pages and deep matches resume at count and byte limits", async t => {
  const offset = 3 * protocol.limits.sessionScanMax
  const { connect, rows } = await setup(t, offset + 20, { viewerMaxBufferBytes: 4600 })
  const query = readIndex(await connect(searchCaps))
  const frame = { query: rows.at(-1).name }
  let cursor
  for (let i = 0; i < 3; i++) {
    const empty = await query({ ...frame, cursor })
    assert.deepEqual(empty.sessions, [])
    assert.equal(empty.truncated, true)
    assert.ok(empty.nextCursor)
    cursor = empty.nextCursor
  }
  const end = await query({ ...frame, cursor })
  assert.equal(end.sessions[0].id, rows.at(-1).id)
  assert.equal(end.nextCursor, null)
  const dense = await query({ query: "notes", cursor, limit: 3 })
  assert.equal(dense.sessions.length, 3)
  const ids = dense.sessions.map(row => row.id)
  let next = await query({ query: "notes", cursor: dense.nextCursor })
  assert.ok(next.nextCursor)
  for (;;) {
    assert.ok(next.sessions.length > 0)
    ids.push(...next.sessions.map(row => row.id))
    assert.ok(ids.length <= 20)
    if (!next.nextCursor) break
    next = await query({ query: "notes", cursor: next.nextCursor })
  }
  assert.deepEqual(ids, rows.slice(offset).map(row => row.id))
})

test("the search work limit advances across large unmatched previews without skipping the first hit", async t => {
  const { relay, connect } = await setup(t, 0)
  const rows = sessionRows(6).map((row, i) => ({
    ...row, firstMessage: i === 5 ? "Final phrase" : "a".repeat(1024 * 1024),
  }))
  assert.ok(relay.index.applyManifest("admin", "pc", { updatedAt: 100002, sessions: rows }).ok)
  const query = readIndex(await connect(searchCaps))
  const find = { query: "Final phrase" }
  const first = await query(find)
  assert.deepEqual(first.sessions, [])
  assert.ok(first.nextCursor)
  const final = await query({ ...find, cursor: first.nextCursor })
  assert.deepEqual(final.sessions.map(s => s.id), [rows[5].id])
  assert.equal(final.nextCursor, null)
})

test("search and partial edits read live rows in result order and discard a wide edit before loading bodies", async t => {
  const { relay, rows, query } = await setup(t, 360)
  const catalog = relay.index.sessionCatalog("admin", "pc")
  const point = t.mock.method(catalog, "read")
  const run = t.mock.method(catalog, "sql")
  const first = await query()
  const found = await query({ query: "notes" })
  assert.deepEqual(found.sessions, first.sessions.slice(0, 40))
  const count = point.mock.callCount()
  point.mock.resetCalls()
  const amend = (items, title) => {
    const sessions = items.map((row, i) => ({ ...row, name: title + i, updatedAt: 100100 + Math.floor(i / 3) }))
    assert.ok(relay.index.applyManifest("admin", "pc", { sessions }).ok)
    run.mock.resetCalls()
  }
  amend(rows.slice(0, 38), "Changed ")
  const update = await query({ ifRevision: first.revision, loaded: first.sessions.length })
  assert.equal(update.kind, "changes")
  assert.equal(update.changes.upsert.length, 38)
  const small = point.mock.callCount()
  const current = await query()
  assert.deepEqual(mergeChanges(first.sessions, update), current.sessions)
  assert.deepEqual((await query({ query: "changed" })).sessions, current.sessions.slice(0, 38))
  point.mock.resetCalls()
  amend(rows.slice(0, 105), "Replacement ")
  const replaced = await query({ ifRevision: current.revision, loaded: current.sessions.length })
  assert.equal(replaced.kind, "page")
  assert.deepEqual(replaced.sessions, (await query()).sessions)
  assert.deepEqual([count, small, point.mock.callCount()], [0, 0, 0])
  assert.equal(run.mock.calls.filter(({ arguments: [sql] }) => sql.includes("json_each")).length, 0)
})

test("a narrow reply stops decoding oversized change sets and searches at the first unserved row", async t => {
  const { query, relay, rows } = await setup(t, 36, { viewerMaxBufferBytes: 4600 })
  const base = await query()
  const prior = [...base.sessions]
  let cursor = base.nextCursor
  while (cursor) {
    const more = await query({ cursor })
    prior.push(...more.sessions)
    cursor = more.nextCursor
  }
  const catalog = relay.index.sessionCatalog("admin", "pc")
  const changed = rows.slice(4, 30).map(row => ({ ...row, name: "修改" + "字".repeat(700) }))
  assert.ok(relay.index.applyManifest("admin", "pc", { sessions: changed }).ok)
  const read = catalog.readLive
  const visited = []
  t.mock.method(catalog, "readLive", function* (ids) {
    for (const row of read.call(this, ids)) {
      visited.push(row.id)
      yield row
    }
  })
  const fresh = await query({ ifRevision: base.revision, loaded: prior.length })
  assert.equal(fresh.kind, "page")
  assert.deepEqual(visited, changed.slice(0, 2).map(row => row.id))
  visited.length = 0
  const first = await query({ query: "修改" })
  assert.equal(first.sessions.length, 1)
  assert.deepEqual(visited, changed.slice(0, 2).map(row => row.id))
  const next = await query({ query: "修改", cursor: first.nextCursor })
  assert.equal(next.sessions[0].id, changed[1].id)
  assert.deepEqual(visited.slice(2), changed.slice(1, 3).map(row => row.id))
  const original = catalog.read(changed[0].id)
  const stamp = catalog.sql("UPDATE terms SET modified=? WHERE id=?")
  stamp.run(original.updatedAt + 500, original.id)
  assert.equal((await query({ query: "修改" })).code, "server_error")
  stamp.run(original.updatedAt, original.id)
  assert.deepEqual((await query({ query: "修改" })).sessions, first.sessions)
})
