import assert from "node:assert/strict"
import { getEventListeners, once } from "node:events"
import { setImmediate as flush } from "node:timers/promises"
import test from "node:test"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { holdCatalogCommit, publisher } from "./helpers/catalog.cjs"
import { CommandChannel } from "../ui/src/relay/commands.ts"
import { indexSessions, sessionForTarget } from "../ui/src/pi/model/sidebarSource.ts"
import { RelayError } from "../ui/src/relay/devices.ts"
import { RelayActions } from "../ui/src/relay/relayActions.ts"
import { markReminder, parseInboxEntries } from "../ui/src/relay/inbox.ts"
import { ScheduleClient } from "../ui/src/relay/data/schedules.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { SessionLibrary } from "../ui/src/relay/data/sessionLibrary.ts"
import { SessionChecks } from "../ui/src/relay/data/sessionChecks.ts"
import { isQueryFrame, isCancelFrame } from "../ui/src/relay/data/contract.generated.ts"
import { RosterSync, applyRosterUpdate } from "../ui/src/relay/rosterSync.ts"
import { viewerHandshake, authFrame } from "../ui/src/relay/protocol.ts"
import { resolveLazySessionWithCache } from "../ui/src/relay/relayHelpers.ts"
import { lazyRoomFromRow } from "../ui/src/relay/lazySession.ts"
import { SessionPreview } from "../ui/src/relay/sessionPreview.ts"
import { archiveView } from "../ui/src/relay/sessionArchive.ts"
import { readSessionWindow, readSessionMatches, redactWindow } from "../ui/src/relay/sessionPages.ts"
import { USAGE_VIEWER_TIMEOUT_MS } from "../ui/src/pi/usage/types.ts"
import { piUsageEmptySnapshot } from "../ui/src/pi/usage/validate.ts"
import {
  deleteSttProvider, fetchSttConfig, readCachedSttConfig, saveSttConfig, subscribeSttConfigChange,
  testSttProvider, transcribeAudioViaRelay,
} from "../ui/src/relay/stt.ts"

function socket() {
  return { readyState: 1, sent: [], send(text) { this.sent.push(JSON.parse(text)) } }
}
function transport() {
  const ws = socket()
  const client = new QueryClient()
  const channel = new CommandChannel()
  client.connect(ws, channel)
  const reply = ({ id, op }, data, extra) => client.receive(ws, { type: "result", id, op, ok: true, data, ...extra })
  const fail = ({ id, op }, code, extra = {}) => client.receive(ws, {
    type: "result", id, op, ok: false, error: { code, message: "Read failed", retryable: true, ...extra },
  })
  return { ws, channel, client, query: client.query, reply, fail }
}
const codeIs = code => error => error.code === code
const rejected = (promise, code) => assert.rejects(promise, codeIs(code))
const A = "a".repeat(16), B = "b".repeat(16), C = "c".repeat(16)
const accessRevision = "a".repeat(32)
const device = { id: "d", sessionAccess: "all", accessRevision, name: "Desk", online: true }
const owner = { accountId: "admin", loginId: "user1", relayId: "ws://127.0.0.1/" }
const room = id => ({ id, deviceId: "d", accountId: owner.accountId, online: true, busy: false, cwd: "/work" })
const roster = rosterRev => ({
  rosterRev, cleanupPending: false, devices: [device], rooms: [room("chat")], inbox: [{ key: "turn:chat:9" }],
})
const row = (id, name = "test") => ({
  id, name, fileRevision: "sample", firstMessage: null, cwd: "/work", path: "/files/" + id + ".jsonl", parentSession: null,
  updatedAt: 10, messageCount: 1, sizeBytes: 100, active: false, online: false,
})
function page(revision, total, start, count, deviceId = "d") {
  const end = Math.min(start + count, total)
  return {
    kind: "page", deviceId, revision, total, truncated: end < total, nextCursor: end < total ? revision + "." + end : null,
    sessions: Array.from({ length: end - start }, (_, idx) => row("s" + (start + idx), revision)),
  }
}
function unchanged(revision, total, count) {
  const { sessions: _omitted, ...meta } = page(revision, total, 0, count)
  return { ...meta, kind: "unchanged" }
}
function changeSet(baseCount, total, removed, upsert, loaded = total) {
  return {
    kind: "changes", deviceId: "d", revision: B, total, truncated: loaded < total,
    nextCursor: loaded < total ? B + "." + loaded : null,
    changes: { baseRevision: A, baseCount, removed, upsert },
  }
}
function readWindow(query, cached, mode = "refresh", signal = new AbortController().signal) {
  return readSessionWindow(query, { cached, accessRevision, deviceId: "d", mode, signal })
}

test("authentication requires v5 and a complete single-account roster before the connection is live", () => {
  const auth = { type: "auth_result", ok: true, proto: 5, auth: "token", requireAdminForCommands: false, boot: "test", accountId: owner.accountId, caps: [], ...roster(1) }
  assert.deepEqual(viewerHandshake(auth).roster, roster(1))
  assert.equal(viewerHandshake(auth).server.transcriptPersistence, undefined)
  for (const transcriptPersistence of [true, false]) {
    assert.equal(viewerHandshake({ ...auth, transcriptPersistence }).server.transcriptPersistence, transcriptPersistence)
  }
  assert.equal(viewerHandshake({ ...auth, transcriptPersistence: "false" }), null)
  assert.equal(viewerHandshake(auth, "key"), null)
  assert.equal(viewerHandshake({ ...auth, auth: "key" }, "token"), null)
  const key = { ...auth, auth: "key", viewerId: "viewer-key", viewerAdmin: true, requireAdminForCommands: true }
  assert.equal(viewerHandshake(key, "key").server.requireAdminForCommands, true)
  assert.equal(viewerHandshake(key, "key").server.viewerAdmin, true)
  assert.equal(viewerHandshake({ ...key, viewerAdmin: false }, "key").server.viewerAdmin, false)
  for (const patch of [{ viewerId: "" }, { viewerId: "a b" }, { viewerAdmin: "true" }, { viewerAdmin: undefined }]) {
    assert.equal(viewerHandshake({ ...key, ...patch }, "key"), null)
  }
  for (const patch of [{ viewerId: "viewer-key" }, { viewerAdmin: true }, { viewerAdmin: false }]) {
    assert.equal(viewerHandshake({ ...auth, ...patch }, "token"), null)
  }
  const viewer = authFrame("synthetic")
  assert.equal(viewer.proto, 5)
  assert.ok(!viewer.caps.some(cap => cap.startsWith("session.") || cap === "usage.cancel" || cap === "room.delta"))
  for (const patch of [
    { auth: "shared" }, { auth: undefined }, { requireAdminForCommands: undefined }, { requireAdminForCommands: "false" },
    { proto: 4 }, { proto: 6 }, { proto: undefined }, { accountId: "" }, { boot: "  " }, { caps: [1] },
    { inbox: undefined }, { devices: undefined }, { rooms: null }, { rosterRev: 0 }, { cleanupPending: null },
    { rooms: [room("same"), room("same")] }, { rooms: [{ ...room("x"), accountId: "other" }] },
    { devices: [device, device] }, { devices: [{ ...device, accountId: "other" }] },
    { inbox: [{ key: "same" }, { key: "same" }] },
  ]) assert.equal(viewerHandshake({ ...auth, ...patch }), null)
})

test("query results require a matching op, strict envelope, complete rows and a matching nested device", async () => {
  const { ws, client, query, reply } = transport()
  for (const [data, extra] of [
    [page(A, 1, 0, 1), { op: "sessions.search" }],
    [page(A, 1, 0, 1), { ok: "true" }],
    [page(A, 1, 0, 1), { error: "also an error" }],
    [page(A, 1, 0, 1, "other")],
    [{ ...page(A, 1, 0, 1), sessions: [{ id: "partial" }] }],
    [{ ...page(A, 1, 0, 1), sessions: [{ ...row("one"), deleted: false }] }],
    [{ ...page(A, 1, 0, 1), kind: "unchanged" }],
    [{ ...page(A, 1, 0, 1), deviceId: undefined }],
  ]) {
    const task = query("sessions.list", { accessRevision, deviceId: "d" })
    const call = ws.sent.at(-1)
    assert.ok(isQueryFrame(call))
    reply(call, data, extra)
    await rejected(task, "invalid_response")
    assert.equal(client.size, 0)
  }
  const task = query("usage.get", { accessRevision, deviceId: "d" })
  reply(ws.sent.at(-1), {
    deviceId: "d", available: true, snapshotId: "b".repeat(32), receivedAt: 1, stale: false, snapshot: piUsageEmptySnapshot({ deviceId: "other" }),
  })
  await rejected(task, "invalid_response")
  assert.equal(client.size, 0)
})

test("usage acknowledgements must match an explicitly conditional read and never satisfy a forced scan", async () => {
  const { ws, query, reply, client } = transport()
  const snapshotId = "2".repeat(32)
  const current = { deviceId: "d", accessRevision, ifSnapshotId: snapshotId }
  const same = { deviceId: "d", available: true, receivedAt: 1, stale: false, snapshotId, unchanged: true }
  for (const params of [{ deviceId: "d", accessRevision }, { ...current, force: true },
    { ...current, ifSnapshotId: "3".repeat(32) }]) {
    const task = query("usage.get", params)
    reply(ws.sent.at(-1), same)
    await rejected(task, "invalid_response")
  }
  const check = query("usage.get", current)
  reply(ws.sent.at(-1), same)
  assert.deepEqual(await check, same)
  assert.equal(client.size, 0)
})

test("actions cannot accidentally share, repeat or complete from a read result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ws, channel } = transport()
  const actions = new RelayActions()
  const input = { type: "dialog_answer", room: "chat", dialogId: "pending", action: "allow" }
  const send = body => actions.send(ws, channel, body)
  for (const response of [
    { type: "ack" }, { type: "ack", ok: "true" }, { type: "ack", ok: true, room: "elsewhere" },
    { type: "result", op: "sessions.list", ok: true, data: page(A, 1, 0, 1) },
  ]) {
    const task = send(input)
    const id = ws.sent.at(-1).id
    actions.settle(id, { id, ...response }, null)
    await rejected(task, "result_unknown")
  }
  const first = send(input), second = send(input)
  const [a, b] = ws.sent.slice(-2)
  assert.notEqual(a.id, b.id)
  actions.settle(b.id, { type: "ack", room: input.room, id: b.id, ok: true }, null)
  actions.settle(a.id, null, new RelayError("dialog_gone", "gone"))
  actions.settle(a.id, { type: "ack", id: a.id, ok: true }, null)
  await rejected(first, "dialog_gone")
  assert.equal((await second).ok, true)
  const write = send(input)
  actions.reject()
  await rejected(write, "result_unknown")
  const timeout = send(input)
  t.mock.timers.tick(10_000)
  await rejected(timeout, "result_unknown")
  assert.equal(actions.size, 0)
})

test("local errors release timers, readers and slots without sending malformed input", async () => {
  const { ws, client, channel, query } = transport()
  const controller = new AbortController()
  const signal = controller.signal
  const input = { accessRevision, deviceId: "d" }
  await assert.rejects(query("sessions.list", input, { signal: AbortSignal.abort() }), { name: "AbortError" })
  ws.readyState = 3
  await rejected(query("sessions.list", input), "offline")
  ws.readyState = 1
  const cycle = { ...input }
  cycle.self = cycle
  await rejected(query("sessions.list", cycle), "bad_args")
  await rejected(query("sessions.preview", input), "bad_args")
  await rejected(query("sessions.list", { ...input, limit: 0 }), "bad_args")
  channel.connected("boot", true, 1)
  await rejected(query("sessions.list", input, { signal }), "payload_too_large")
  channel.connected("boot")
  assert.equal(ws.sent.length, 0)
  ws.send = () => { throw new Error("closed") }
  await rejected(query("sessions.list", input, { signal }), "offline")
  assert.equal(client.size, 0)
  assert.equal(getEventListeners(signal, "abort").length, 0)
})

test("identical reads share only on their original socket, with force and cancellation scoped per reader", async () => {
  const { ws, client, channel, query, reply } = transport()
  const a = new AbortController(), b = new AbortController()
  const first = query("usage.get", { accessRevision, deviceId: "d" }, { signal: a.signal })
  const second = query("usage.get", { accessRevision, force: false, deviceId: "d" }, { signal: b.signal })
  const force = query("usage.get", { accessRevision, force: true, deviceId: "d" })
  const other = query("usage.get", { accessRevision, deviceId: "other" })
  assert.equal(ws.sent.length, 3)
  a.abort()
  await assert.rejects(first, { name: "AbortError" })
  assert.equal(ws.sent.length, 3)
  b.abort()
  await assert.rejects(second, { name: "AbortError" })
  assert.deepEqual(ws.sent[3], { type: "cancel", op: "usage.get", id: ws.sent[0].id })
  assert.ok(isCancelFrame(ws.sent[3]))
  reply(ws.sent[1], { available: false, reason: "no_data", deviceId: "d" })
  assert.equal((await force).reason, "no_data")
  const next = socket()
  client.connect(next, channel)
  await rejected(other, "offline")
  const fresh = query("usage.get", { accessRevision, deviceId: "d" })
  const body = { available: false, reason: "device_offline", deviceId: "d" }
  reply(next.sent[0], body)
  assert.equal(client.size, 1)
  client.receive(next, { type: "result", op: "usage.get", id: next.sent[0].id, ok: true, data: body })
  assert.deepEqual(await fresh, body)
  assert.equal(client.size, 0)
  assert.equal(getEventListeners(b.signal, "abort").length, 0)
})

test("deadlines include throttled time and cancel unfinished host scans exactly once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ws, query, client, fail } = transport()
  const slow = query("usage.get", { accessRevision, deviceId: "d" })
  const throttled = query("sessions.list", { accessRevision, deviceId: "d" })
  fail(ws.sent[1], "rate_limited", { retryAfterMs: 500 })
  t.mock.timers.tick(USAGE_VIEWER_TIMEOUT_MS)
  await rejected(slow, "timeout")
  assert.deepEqual(ws.sent.at(-1), { type: "cancel", op: "usage.get", id: ws.sent[0].id })
  t.mock.timers.tick(1000)
  await rejected(throttled, "timeout")
  assert.equal(client.size, 0)
})

for (const [op, args, result, hostWait] of [
  ["sessions.searchContent", { query: "report" }, {
    revision: A, totalFiles: 1, scannedFiles: 1, partialFiles: 0, skippedFiles: 0,
    nextCursor: null, truncated: false, results: [],
  }, 12_000],
  ["sessions.export", { sessionId: "report", fileRevision: "r1", clearedAt: 0 }, {
    sessionId: "report", fileRevision: "r1", format: "text", bytes: 2, chars: 2, text: "ok",
  }, 20_000],
]) {
  test(op + " leaves time for the relay file inspection before the computer's reply", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { ws, query, client, reply } = transport()
    const input = { deviceId: "d", accessRevision, ...args }
    const read = query(op, input)
    const completion = read.then(value => value, error => error.code)
    const request = ws.sent[0]
    // Both consecutive stages are within their own deadlines.
    t.mock.timers.tick(9_500)
    t.mock.timers.tick(hostWait - 5_000)
    assert.equal(ws.sent.length, 1, "the viewer must not cancel a valid reply")
    const response = { deviceId: "d", ...result }
    reply(request, response)
    assert.deepEqual(await completion, response)
    assert.equal(client.size, 0)
    t.mock.timers.tick(15_000)
    assert.equal(ws.sent.length, 1)
  })

  test(op + " withdraws a stalled read exactly once with and without a relay inspection", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { ws, query, client } = transport()
    for (const inspected of [true, false]) {
      const extra = op === "sessions.export" ? { binding: accessRevision } : { query: { enc: 1, ct: "fixture" } }
      const input = { deviceId: "d", accessRevision, ...args, ...(!inspected && extra) }
      const stalled = rejected(query(op, input), "timeout")
      const request = ws.sent.at(-1)
      assert.equal(request.type, "query")
      t.mock.timers.tick(hostWait + 2_000 + (inspected ? 10_000 : 0) - 1)
      assert.equal(ws.sent.at(-1), request)
      t.mock.timers.tick(1)
      await stalled
      assert.deepEqual(ws.sent.at(-1), { type: "cancel", op, id: request.id })
      assert.equal(client.size, 0)
    }
    assert.equal(ws.sent.length, 4)
  })
}

test("bounded background slots leave foreground room and queued readers promote and cancel independently", async () => {
  const { query, ws, client, reply } = transport()
  const tasks = ["a","b","c","d"].map(deviceId => query("sessions.check", { accessRevision, deviceId, ids: ["x"] }, { background: true }))
  assert.equal(ws.sent.length, 2)
  const controller = new AbortController()
  const shared = query("sessions.check", { accessRevision, ids: ["x"], deviceId: "d" }, { signal: controller.signal })
  assert.equal(ws.sent[2].params.deviceId, "d")
  const search = query("sessions.search", { accessRevision, deviceId: "d", query: "term" })
  assert.equal(ws.sent[3].op, "sessions.search")
  const abandoned = query("usage.get", { accessRevision, deviceId: "c" }, { signal: controller.signal })
  controller.abort()
  await Promise.all([shared, abandoned].map(p => assert.rejects(p, { name: "AbortError" })))
  reply(ws.sent[3], { deviceId: "d", revision: A, nextCursor: null, truncated: false, sessions: [] })
  assert.equal((await search).sessions.length, 0)
  for (const i of [0,1,2,4]) {
    const request = ws.sent[i]
    reply(request, { accessRevision, deviceId: request.params.deviceId, removed: [], restored: [], pending: [] })
  }
  await Promise.all(tasks)
  assert.equal(ws.sent.length, 5, "a queued abort has no wire request to cancel")
  assert.equal(client.size, 0)
})

test("retry backoff has a fresh correlation id, retains the original cursor and cannot survive reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, client, channel, fail, reply } = transport()
  const params = { accessRevision, deviceId: "d", cursor: A + ".100" }
  const limited = query("sessions.list", params)
  for (let i = 0; i < 3; i++) {
    fail(ws.sent[i], "rate_limited", { retryAfterMs: 17 })
    if (i === 2) break
    t.mock.timers.tick(17)
    assert.equal(ws.sent.length, i + 1)
    t.mock.timers.tick(25)
    assert.equal(ws.sent.length, i + 2)
    reply(ws.sent[i], page(A, 200, 100, 100))
  }
  await rejected(limited, "rate_limited")
  assert.equal(new Set(ws.sent.map(frame => frame.id)).size, 3)
  assert.ok(ws.sent.every(frame => frame.params.cursor === params.cursor))
  const initial = query("sessions.list", params)
  reply(ws.sent.at(-1), { ...page(A, 200, 100, 100), nextReadAfterMs: 1000 })
  await initial
  const blocked = query("sessions.list", params)
  assert.equal(ws.sent.length, 4)
  const next = socket()
  client.connect(next, channel)
  await rejected(blocked, "offline")
  const rerun = query("sessions.list", params)
  assert.equal(next.sent.length, 1)
  t.mock.timers.tick(2000)
  assert.equal(ws.sent.length, 4)
  client.disconnect()
  await rejected(rerun, "offline")
})

test("page reads honor smaller limits and unchanged replies preserve the deepest cursor", async () => {
  const calls = []
  let revision = A
  const request = async (op, params) => {
    calls.push(params)
    assert.equal(op, "sessions.list")
    if (params.ifRevision === revision) return unchanged(revision, 259, 70)
    return page(revision, 259, params.cursor ? Number(params.cursor.split(".")[1]) : 0, 70)
  }
  const first = await readWindow(request)
  const second = await readWindow(request, first, "more")
  assert.equal(second.page.nextCursor, A + ".140")
  assert.equal(await readWindow(request, second), second)
  assert.deepEqual(calls, [
    { accessRevision, deviceId: "d", limit: 100 }, { accessRevision, deviceId: "d", limit: 100, cursor: A + ".70" },
    { accessRevision, deviceId: "d", limit: 100, ifRevision: A, loaded: 140 },
  ])
  revision = B
  const rebuilt = await readWindow(request, second)
  assert.equal(rebuilt.sessions.length, 140)
  assert.ok(rebuilt.sessions.every(item => item.name === B))
  const third = await readWindow(request, rebuilt, "more")
  const end = await readWindow(request, third, "more")
  assert.equal(end.sessions.length, 259)
  assert.equal(end.page.nextCursor, null)
})

test("stale continuation rebuilds once, never publishing a partial, mixed, duplicate or circular window", async () => {
  const first = await readWindow(async () => page(A, 9, 0, 2))
  const calls = []
  const stale = () => { throw new RelayError("stale_cursor", "changed") }
  const rebuilt = await readWindow(async (_, params) => {
    calls.push(params)
    if (params.cursor === A + ".2") stale()
    return page(B, 9, params.cursor ? 2 : 0, 2)
  }, first, "more")
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[1], { accessRevision, deviceId: "d", limit: 100 })
  assert.equal(rebuilt.sessions.length, 4)
  assert.ok(rebuilt.sessions.every(row => row.name === B))
  let attempts = 0
  await rejected(readWindow(async (_, params) => {
    attempts++
    if (params.cursor) stale()
    return page(C, 9, 0, 2)
  }, rebuilt, "more"), "stale_cursor")
  assert.equal(attempts, 3)
  for (const bad of [
    page(C, 9, 4, 2), page(B, 9, 3, 2), page(B, 9, 4, 2, "other"), page(B, 8, 4, 2),
    { ...page(B, 9, 4, 2), nextCursor: B + ".4" }, { ...page(B, 9, 4, 2), sessions: [] },
    { ...page(B, 9, 4, 2), truncated: false }, unchanged(B, 9, 2),
  ]) await rejected(readWindow(async () => bad, rebuilt, "more"), "invalid_response")
  assert.equal(rebuilt.sessions.length, 4)
  assert.deepEqual(rebuilt.sessions.map(r => r.id), ["s0", "s1", "s2", "s3"])
})

test("partial changes reorder and replace rows at absolute positions then continue from their own cursor", async () => {
  const first = await readWindow(async () => page(A, 7, 0, 4))
  const changed = await readWindow(async () => changeSet(4, 8, ["s1", "s3"], [
    { index: 0, session: row("new") }, { index: 1, session: row("s2", "moved") }, { index: 3, session: row("s7") },
  ], 4), first)
  assert.deepEqual(changed.sessions.map(r => r.id), ["new", "s2", "s0", "s7"])
  assert.equal(changed.sessions[2], first.sessions[0])
  const appended = await readWindow(async (_, params) => {
    assert.deepEqual(params, { accessRevision, deviceId: "d", limit: 100, cursor: B + ".4" })
    return page(B, 8, 4, 3)
  }, changed, "more")
  assert.deepEqual(appended.sessions.map(r => r.id), ["new", "s2", "s0", "s7", "s4", "s5", "s6"])
})

test("complete and partial windows handle additions, shrinkage and a transition to empty", async () => {
  for (const [oldTotal, count, total, removed, inserted, expected] of [
    [3, 3, 4, [], [{ index: 3, session: row("last") }], ["s0", "s1", "s2", "last"]],
    [5, 3, 2, ["s1"], [], ["s0", "s2"]], [5, 3, 8, [], [], ["s0", "s1", "s2"]], [2, 2, 0, ["s0", "s1"], [], []],
  ]) {
    const prior = await readWindow(async () => page(A, oldTotal, 0, count))
    const next = await readWindow(async () => changeSet(count, total, removed, inserted, expected.length), prior)
    assert.deepEqual(next.sessions.map(item => item.id), expected)
    assert.equal(!!next.page.nextCursor, expected.length < total)
  }
})

test("malformed changes trigger one clean reload without mutating committed data", async () => {
  const a = { index: 0, session: row("s0", "update") }
  const b = { index: 1, session: row("s1") }
  const normal = changeSet(4, 4, [], [a])
  const variant = patch => ({ ...normal, changes: { ...normal.changes, ...patch } })
  const prior = await readWindow(async () => page(A, 4, 0, 4))
  for (const invalid of [
    { ...normal, deviceId: "other" }, { ...normal, changes: null }, { ...normal, revision: A },
    { ...normal, sessions: [] }, { ...normal, unchanged: true }, { ...normal, total: 5 },
    { ...normal, nextCursor: A + ".4", truncated: true },
    variant({ baseRevision: C }), variant({ baseCount: 3 }), variant({ removed: ["unknown"] }),
    variant({ removed: ["s0"] }), variant({ removed: ["s1", "s1"] }),
    variant({ upsert: [b, a] }), variant({ upsert: [a, { ...b, index: 0 }] }),
    variant({ upsert: [a, { ...a, index: 1 }] }), variant({ upsert: [{ ...a, index: -1 }] }),
    variant({ upsert: [{ ...a, index: 4 }] }), variant({ upsert: [{ ...a, index: 0.5 }] }),
    variant({ upsert: [{ ...a, session: null }] }), variant({ upsert: [{ ...a, session: row("") }] }),
    variant({ upsert: [{ ...a, session: { ...row("s0"), deviceId: "other" } }] }),
    variant({ upsert: [{ ...a, session: { ...row("s0"), deleted: true } }] }),
  ]) {
    const { ws, query, reply } = transport()
    const result = readWindow(query, prior)
    reply(ws.sent[0], invalid)
    await flush()
    assert.equal(ws.sent.length, 2)
    assert.deepEqual(ws.sent[1].params, { accessRevision, deviceId: "d", limit: 100 })
    reply(ws.sent[1], page(C, 4, 0, 4))
    assert.equal((await result).page.revision, C)
    assert.ok(prior.sessions.every(row => row.name === A))
  }
  let count = 0
  await rejected(readWindow(async () => {
    count++
    return variant({ baseRevision: C })
  }, prior), "invalid_response")
  assert.equal(count, 2)
})

test("purge keeps only IDs for correlation and forbids restoration from an unchanged or incomplete result", async () => {
  for (const action of ["removed", "restored", "unchanged", "omitted"]) {
    const prior = redactWindow(await readWindow(async () => page(A, 4, 0, 4)), new Set(["s1"]))
    assert.equal(prior.sessions.length, 3)
    assert.deepEqual([...prior.withheld], ["s1"])
    let calls = 0
    const after = await readWindow(async (_, params) => {
      if (++calls === 2) {
        assert.equal(params.ifRevision, undefined)
        return { ...page(C, 3, 0, 3), sessions: [row("s0"), row("s2"), row("s3")] }
      }
      assert.equal(params.loaded, 4)
      if (action === "removed") return changeSet(4, 3, ["s1"], [])
      if (action === "restored") return changeSet(4, 4, [], [{ index: 1, session: { ...row("s1", "fresh"), clearedAt: 15 } }])
      if (action === "omitted") return changeSet(4, 3, [], [])
      return unchanged(A, 4, 4)
    }, prior)
    assert.equal(calls, action === "removed" || action === "restored" ? 1 : 2)
    assert.equal(after.sessions.find(row => row.id === "s1")?.name, action === "restored" ? "fresh" : undefined)
  }
})

test("search has a private continuation, bounded result set and cancellable reader", async () => {
  const { query, ws, reply, client, fail } = transport()
  const cursor = A + ".100"
  const base = { deviceId: "pc", revision: A, truncated: false, nextCursor: null, sessions: [row("one")] }
  const start = signal => readSessionMatches(query, "pc", accessRevision, "find", cursor, signal ?? new AbortController().signal)
  for (const wrong of [
    { revision: "" }, { truncated: true }, { deviceId: "laptop" }, { nextCursor: cursor, truncated: true },
    { nextCursor: "x" }, { sessions: [row("x"), row("x")] }, { sessions: [{ ...row("x"), deviceId: "other" }] },
    { sessions: page(A, 41, 0, 41).sessions }, { changes: {} },
  ]) {
    const task = start()
    const request = ws.sent.at(-1)
    assert.equal(request.op, "sessions.search")
    assert.equal(request.params.cursor, cursor)
    reply(request, { ...base, ...wrong })
    await rejected(task, "invalid_response")
    assert.equal(client.size, 0)
  }
  const signal = new AbortController()
  const obsolete = start(signal.signal)
  const request = ws.sent.at(-1)
  signal.abort()
  await assert.rejects(obsolete, { name: "AbortError" })
  reply(request, base)
  const next = start()
  fail(ws.sent.at(-1), "stale_cursor")
  await flush()
  assert.equal(ws.sent.at(-1).params.cursor, undefined)
  reply(ws.sent.at(-1), { ...base, revision: B })
  const result = await next
  assert.equal(result.restarted, true)
  assert.equal(result.sessions[0].id, "one")
  const failed = start()
  for (let i = 0; i < 2; i++) {
    fail(ws.sent.at(-1), "stale_cursor")
    if (!i) await flush()
  }
  await rejected(failed, "stale_cursor")
  assert.equal(client.size, 0)
})

test("one trailing refresh, a preserved user request for another page, and independent login scopes", async () => {
  const { ws, query, client, reply, channel } = transport()
  const library = new SessionLibrary(query)
  library.connect(owner, new Map())
  library.roster([device], "d")
  for (let i = 0; i < 20; i++) library.refresh("d")
  assert.equal(ws.sent.length, 1)
  reply(ws.sent[0], page(A, 7, 0, 2))
  await flush()
  assert.equal(ws.sent.length, 2)
  assert.equal(library.snapshot().sessionPages.d.loading, true)
  assert.equal(library.snapshot().sessionPages.d.loadingMore, false)
  let notices = 0
  const stop = library.subscribe(() => { notices++ })
  library.more("d")
  assert.equal(library.snapshot().sessionPages.d.loadingMore, true)
  library.more("d")
  stop()
  assert.equal(notices, 1)
  assert.equal(ws.sent.length, 2)
  reply(ws.sent[1], unchanged(A, 7, 2))
  await flush()
  assert.equal(ws.sent[2].params.cursor, A + ".2")
  assert.equal(library.snapshot().sessionPages.d.loadingMore, true)
  library.disconnect()
  client.disconnect()
  reply(ws.sent[2], page(A, 7, 2, 2))
  assert.equal(library.snapshot().sessionPages.d.loaded, 2)
  assert.equal(library.snapshot().sessionPages.d.loading, false)
  assert.equal(library.snapshot().sessionPages.d.loadingMore, false)
  client.connect(ws, channel)
  library.connect(owner, new Map())
  library.roster([device], "d")
  assert.deepEqual(ws.sent[3], { type: "cancel", id: ws.sent[2].id, op: "sessions.list" })
  assert.equal(ws.sent[4].params.cursor, A + ".2", "complete the interrupted continuation")
  reply(ws.sent[4], page(A, 7, 2, 2))
  await flush()
  assert.equal(library.snapshot().sessionPages.d.loaded, 4)
  assert.equal(library.snapshot().sessionPages.d.expanded, true)
  library.refresh("d")
  library.connect({ ...owner, loginId: "different" }, new Map())
  library.roster([device], "d")
  assert.deepEqual(ws.sent[6], { type: "cancel", id: ws.sent[5].id, op: "sessions.list" })
  assert.equal(ws.sent[7].params.ifRevision, undefined)
  assert.deepEqual(Object.keys(library.snapshot().sessionsByDevice), [])
  reply(ws.sent[5], page(A, 7, 0, 4))
  reply(ws.sent[7], page(B, 1, 0, 1))
  await flush()
  assert.deepEqual(library.snapshot().sessionsByDevice.d.map(row => row.name), [B])
  library.reset()
  assert.equal(client.size, 0)
})

test("a queued page request cannot carry over to a replacement device scope", async () => {
  const { ws, query, reply } = transport()
  const library = new SessionLibrary(query)
  library.connect(owner, new Map())
  library.roster([device], "d")
  reply(ws.sent[0], page(A, 7, 0, 2))
  await flush()
  library.refresh("d")
  library.more("d")
  const replaced = { ...device, accessRevision: "b".repeat(32) }
  library.roster([replaced], "d")
  assert.equal(ws.sent.length, 4)
  assert.deepEqual(ws.sent[2], { type: "cancel", id: ws.sent[1].id, op: "sessions.list" })
  assert.equal(ws.sent[3].params.cursor, undefined)
  assert.equal(ws.sent[3].params.accessRevision, replaced.accessRevision)
  reply(ws.sent[1], unchanged(A, 7, 2))
  reply(ws.sent[3], page(B, 8, 0, 2))
  await flush()
  assert.equal(library.snapshot().sessionPages.d.loadingMore, false)
  assert.equal(library.snapshot().sessionPages.d.loaded, 2)
  assert.equal(ws.sent.length, 4)
  library.reset()
})

test("a refresh that exhausts the list retires a queued extension without another read", async () => {
  const { ws, query, reply } = transport()
  const library = new SessionLibrary(query)
  library.connect(owner, new Map())
  library.roster([device], "d")
  reply(ws.sent[0], page(A, 7, 0, 2))
  await flush()
  library.refresh("d")
  library.more("d")
  reply(ws.sent[1], page(B, 2, 0, 2))
  await flush()
  assert.equal(library.snapshot().sessionPages.d.hasMore, false)
  assert.equal(library.snapshot().sessionPages.d.loadingMore, false)
  library.roster([device], "d")
  assert.equal(ws.sent.length, 2)
  library.reset()
})

test("offline libraries refresh on revision changes and expose a local retry without erasing a good page", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ws, query, client, reply, fail } = transport()
  const library = new SessionLibrary(query)
  library.connect(owner, new Map())
  library.roster([device], "d")
  reply(ws.sent[0], page(A, 8, 0, 2))
  await flush()
  const saved = library.snapshot().sessionsByDevice
  library.more("d")
  fail(ws.sent[1], "server_error")
  await flush()
  assert.equal(library.snapshot().sessionsByDevice, saved)
  assert.ok(library.snapshot().sessionPages.d.error)
  library.retry("d")
  assert.equal(ws.sent[2].params.cursor, A + ".2")
  reply(ws.sent[2], page(A, 8, 2, 2))
  await flush()
  assert.equal(library.snapshot().sessionPages.d.error, undefined)
  for (let i = 1; i <= 30; i++) library.roster([{ ...device, online: false, libraryRev: i }], "d")
  t.mock.timers.tick(160)
  assert.equal(ws.sent.length, 4)
  assert.equal(ws.sent[3].params.loaded, 4)
  library.roster([], null)
  reply(ws.sent[3], page(B, 8, 0, 4))
  await flush()
  assert.deepEqual(Object.keys(library.snapshot().sessionPages), [])
  assert.equal(client.size, 0)
})

test("hiding is local and reversible, while purge cannot be undone by an older write or page", async () => {
  const { ws, query, client, reply } = transport()
  const library = new SessionLibrary(query)
  library.connect(owner, new Map())
  library.roster([device], "d")
  reply(ws.sent[0], page(A, 3, 0, 3))
  await flush()
  const prior = library.snapshot().sessionsByDevice.d
  library.setHidden(new Map([[JSON.stringify(["s1", "d", owner.accountId, owner.relayId]), 1]]))
  assert.deepEqual(library.snapshot().sessionsByDevice.d.map(row => row.id), ["s0", "s2"])
  assert.equal(library.snapshot().sessionPages.d.loaded, 3)
  library.setHidden(new Map())
  assert.equal(library.snapshot().sessionsByDevice.d, prior)
  assert.equal(ws.sent.length, 1)
  library.refresh("d")
  library.invalidate({ deviceId: "d", ids: ["s1"] })
  library.patch("d", () => prior)
  reply(ws.sent[1], unchanged(A, 3, 3))
  await flush()
  assert.deepEqual(library.snapshot().sessionsByDevice.d.map(row => row.id), ["s0", "s2"])
  library.reset()
  assert.equal(client.size, 0)
})
test("only boolean command acks on their original target can settle success", async () => {
  const ch = new CommandChannel()
  const ws = socket()
  ch.attach(ws, () => ({ deviceId: "d", accountId: "a", enc: false }))
  for (const ack of [
    { ok: "false" }, { ok: 1 }, { ok: true, room: "wrong" },
    { ok: true, deviceId: "other" }, { ok: true, notForwarded: true },
  ]) {
    const task = ch.command("chat", "prompt", { cid: "test-565", message: "check" })
    ch.ack({ id: ws.sent.at(-1).id, ...ack })
    await rejected(task, "result_unknown")
  }
  const read = ch.deviceCommand("one", "get_file", {}, 1_000, "lost")
  const id = ws.sent.at(-1).id
  assert.equal(ch.accepted(id, 2_000, { deviceId: "two" }), false)
  ch.ack({ id, deviceId: "two", ok: true })
  await rejected(read, "invalid_response")
  const malformed = {}
  malformed.self = malformed
  assert.equal("raw" in ch, false)
  await rejected(ch.command("chat", "prompt", malformed), "bad_args")
  await rejected(ch.deviceCommand("one", "new_session", malformed, 40, "lost"), "bad_args")
  assert.equal(ch.size, 0)
})

test("interrupted writes stay uncertain unless the relay proves the message was never forwarded", async () => {
  const channel = new CommandChannel()
  const initial = socket()
  channel.attach(initial, () => ({ deviceId: "d", accountId: "a", enc: false, accessRevision: "b".repeat(32) }))
  channel.connected("same", true)
  const device = channel.deviceCommand("d", "harness_start", {}, 1_000, "lost")
  channel.accepted(initial.sent.at(-1).id, 300)
  const read = channel.deviceCommand("d", "get_host_diag", {}, 1_000, "lost")
  const prompt = channel.command("chat", "prompt", { message: "sample", cid: "once" })
  const id = initial.sent.at(-1).id
  const update = channel.command("chat", "set_session_name", {})
  channel.disconnected()
  assert.equal(channel.ack({ id, ok: true }), false)
  assert.equal(channel.accepted(id, 999), false)
  await Promise.all([rejected(device, "result_unknown"), rejected(read, "offline")])
  const next = socket()
  channel.attach(next, () => ({ deviceId: "d", accountId: "a", enc: false, accessRevision: "b".repeat(32) }))
  channel.connected("same", true)
  assert.deepEqual(next.sent.map(frame => frame.command), ["prompt", "set_session_name"])
  assert.ok(next.sent.every(frame => frame.lookupOnly))
  channel.ack({ id, ok: false, code: "offline" })
  channel.error({ id: next.sent[1].id, code: "rate_limited", message: "declined" })
  await Promise.all([rejected(prompt, "result_unknown"), rejected(update, "result_unknown")])
  assert.equal(channel.size, 0)
})

test("repeated short reconnects cannot keep an unaccepted write alive indefinitely", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const channel = new CommandChannel({ acceptTimeoutMs: 250, graceMs: 60 })
  channel.attach(socket(), () => ({ deviceId: "d", accountId: "a", enc: false, accessRevision: "b".repeat(32) }))
  channel.connected("same", true)
  const pending = rejected(channel.command("chat", "prompt", { message: "sample", cid: "once" }), "result_unknown")
  for (let i = 0; i < 3; i++) {
    channel.disconnected()
    t.mock.timers.tick(15)
    const again = socket()
    channel.attach(again, () => ({ deviceId: "d", accountId: "a", enc: false, accessRevision: "b".repeat(32) }))
    channel.connected("same", true)
    assert.equal(again.sent[0].lookupOnly, true)
  }
  t.mock.timers.tick(16)
  await pending
  assert.equal(channel.size, 0)
})

function sttSnapshot(name, stamp) {
  return {
    ok: true, configured: true, activeProviderId: "one", updatedAt: stamp, providers: [{
      id: "one", name, protocol: "openai_whisper", model: "model", baseUrl: "https://example.invalid",
      builtin: false, hasApiKey: true, models: ["model"], apiKey: "must never be cached",
    }],
  }
}
const response = value => new Response(JSON.stringify(value))
const scope = name => ({ relayUrl: "ws://127.0.0.1:7013/", token: "fixture-" + name })

test("shared STT GET resolves to a newer save even if the old transport ignores abort and returns later", async t => {
  const params = scope("save")
  const received = []
  const stop = subscribeSttConfigChange(config => received.push(config), params)
  t.after(stop)
  const stale = Promise.withResolvers()
  let reads = 0, active
  const fetchImpl = (_url, options) => {
    assert.equal(options.redirect, "error")
    if (options.method === "GET") {
      reads++
      active = options.signal
      return stale.promise
    }
    return response(sttSnapshot("edited", 200))
  }
  const ctrl = new AbortController()
  const one = fetchSttConfig({ ...params, fetchImpl, signal: ctrl.signal })
  const two = fetchSttConfig({ ...params, fetchImpl })
  assert.equal(reads, 1)
  ctrl.abort()
  await assert.rejects(one, { name: "AbortError" })
  assert.equal(active.aborted, false)
  const latest = await saveSttConfig({ ...params, fetchImpl, activeProviderId: "one" })
  assert.equal(await two, latest)
  assert.equal(active.aborted, true)
  assert.equal("apiKey" in latest.providers[0], false)
  stale.resolve(response(sttSnapshot("old", 100)))
  await flush()
  assert.equal(readCachedSttConfig(params), latest)
  assert.deepEqual(received, [latest])
  assert.equal(readCachedSttConfig(scope("other")), null)
  stop()
  assert.equal(readCachedSttConfig(params), null, "retire cached credentials with the last subscriber")
})

test("speech reads are scoped by endpoint and viewer, cancel when the last listener leaves, and recover after cancellation", async t => {
  const params = scope("cancel")
  const pending = []
  const fetchImpl = (_url, options) => {
    const task = Promise.withResolvers()
    pending.push({ ...task, signal: options.signal })
    return task.promise
  }
  const received = []
  t.after(subscribeSttConfigChange(config => received.push(config), params))
  const ctrl = new AbortController()
  const read = fetchSttConfig({ ...params, fetchImpl, signal: ctrl.signal })
  const other = fetchSttConfig({ ...scope("second"), fetchImpl })
  const anotherServer = fetchSttConfig({ ...params, relayUrl: "ws://127.0.0.1:7014/", fetchImpl })
  assert.equal(pending.length, 3)
  ctrl.abort()
  await assert.rejects(read, { name: "AbortError" })
  assert.ok(pending[0].signal.aborted)
  for (const item of pending) item.resolve(response(sttSnapshot("foreign", 5)))
  await Promise.all([other, anotherServer])
  assert.deepEqual(received, [])
  const again = await fetchSttConfig({ ...params, fetchImpl: () => response(sttSnapshot("fresh", 10)) })
  assert.deepEqual(received, [again])
  const deletion = await deleteSttProvider({ ...params, id: "one", fetchImpl: () => response({ ok: true, providers: [], updatedAt: 11 }) })
  assert.equal(deletion.providers.length, 0)
  assert.equal(readCachedSttConfig(params), deletion)
})

test("simultaneous speech viewers keep independent snapshots until their own last unsubscribe", async t => {
  const alpha = scope("alpha"), beta = scope("beta")
  const received = []
  const stop = subscribeSttConfigChange(snapshot => received.push(snapshot), alpha)
  const second = subscribeSttConfigChange(() => {}, alpha)
  const leave = subscribeSttConfigChange(() => {}, beta)
  t.after(() => { stop(); second(); leave() })
  const load = (owner, name) => fetchSttConfig({ ...owner, fetchImpl: () => response(sttSnapshot(name, 5)) })
  const a = await load(alpha, "a")
  const b = await load(beta, "b")
  assert.equal(readCachedSttConfig(alpha), a)
  assert.equal(readCachedSttConfig(beta), b)
  assert.deepEqual(received, [a])
  stop()
  stop()
  assert.equal(readCachedSttConfig(alpha), a)
  second()
  assert.equal(readCachedSttConfig(alpha), null)
  assert.equal(readCachedSttConfig(beta), b)
  leave()
  assert.equal(readCachedSttConfig(beta), null)
})

test("speech config rejects malformed success responses, stale writes, and post-abort admin fallback", async () => {
  const params = scope("bad-data")
  const first = Promise.withResolvers()
  const old = saveSttConfig({ ...params, fetchImpl: () => first.promise })
  const latest = await saveSttConfig({ ...params, fetchImpl: () => response(sttSnapshot("new", 30)) })
  first.resolve(response(sttSnapshot("old", 10)))
  assert.equal(await old, latest)
  for (const data of ["<html>proxy failure</html>", "null", "[]", "{}", '{"providers":[null]}', '{"ok":"false","providers":[]}']) {
    await assert.rejects(fetchSttConfig({ ...params, fetchImpl: () => new Response(data) }), /Incomplete server response/)
    assert.equal(readCachedSttConfig(params), latest)
  }
  const controller = new AbortController()
  let attempts = 0
  await assert.rejects(saveSttConfig({
    ...params, adminToken: "fake-admin", signal: controller.signal,
    fetchImpl: () => {
      attempts++
      controller.abort()
      return new Response("", { status: 401 })
    },
  }), { name: "AbortError" })
  assert.equal(attempts, 1)
  let refusals = 0
  await assert.rejects(saveSttConfig({
    ...params, adminToken: "example-admin", token: "example-viewer",
    fetchImpl: () => { refusals++; return new Response("", { status: 401 }) },
  }), /401/)
  assert.equal(refusals, 1, "a refused management request must not silently retry as the viewer")
  await assert.rejects(testSttProvider({ ...params, fetchImpl: () => response({ ok: true }) }), /Incomplete server response/)
  await assert.rejects(transcribeAudioViaRelay({
    ...params, audio: new Uint8Array(0), fetchImpl: () => response({ ok: true, text: ["not text"] }),
  }), /Incomplete server response/)
})

test("shared libraries resolve every copied file under its own computer in linear work", () => {
  let count = 0
  const rows = Array.from({ length: 4_000 }, (_, i) => {
    const id = "session-" + i
    return ["first", "second", "third"].map(deviceId => ({
      id, deviceId, openable: true,
      get online() { count++; return deviceId !== "first" && i % 2 === 0 },
    }))
  }).flat()
  let accessed = 0
  const observed = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        assert.ok(++accessed <= rows.length * 4, "avoid rescanning the entire table for every contested id")
      }
      return Reflect.get(target, key, receiver)
    },
  })
  const selected = indexSessions(observed)
  assert.equal(selected.size, 12_000)
  for (const row of rows) {
    assert.equal(sessionForTarget(selected, { roomId: row.id }), undefined)
    assert.equal(sessionForTarget(selected, { roomId: row.id, deviceId: row.deviceId }), row)
  }
  assert.equal(count, 0, "online state is irrelevant to file ownership")
})
test("selected unloaded metadata follows the latest matching device without erasing a manual rename on sparse or older rows", () => {
  const selected = {
    id: "shared", deviceId: "left", title: "Notebook 1", updatedAt: 20, cwd: "/old",
    path: "/old/file", messageCount: 1, firstMessage: "old first message",
  }
  const edited = {
    id: "shared", name: "Updated title", updatedAt: 30, cwd: "/moved", path: "/moved/file",
    messageCount: 4, firstMessage: "current first message", lastThinkingLevel: "medium",
  }
  const foreign = { ...edited, name: "Other owner" }
  const result = resolveLazySessionWithCache(selected, { left: [edited], right: [foreign] })
  assert.equal(result.title, "Updated title")
  assert.equal(lazyRoomFromRow(result).name, "Updated title")
  assert.equal(result.cwd, "/moved")
  assert.equal(result.path, "/moved/file")
  assert.equal(result.firstMessage, "current first message")
  assert.equal(result.messageCount, 4)
  assert.equal(resolveLazySessionWithCache(result, { left: [edited] }), result, "no second render for an unchanged selection")
  assert.equal(resolveLazySessionWithCache(result, { right: [foreign] }), result)
  assert.equal(resolveLazySessionWithCache(result, { left: [{ ...foreign, clearedAt: 6 }] }), result)
  const renamed = { ...result, title: "My new name", updatedAt: 50 }
  const stale = resolveLazySessionWithCache(renamed, { left: [edited] })
  assert.equal(stale.title, "My new name")
  const sparse = resolveLazySessionWithCache(renamed, {
    left: [{ id: selected.id, name: "   ", path: "", cwd: "", firstMessage: "", updatedAt: 60 }],
  })
  assert.equal(sparse.title, "My new name")
  assert.equal(sparse.path, "/moved/file")
  assert.equal(sparse.cwd, "/moved")
  const first = { ...selected, title: "old first message" }
  const derived = resolveLazySessionWithCache(first, { left: [{ ...edited, name: "" }] })
  assert.equal(derived.title, "current first message")
  assert.equal(lazyRoomFromRow(derived).name, null, "derived titles remain distinguishable from manual names")
})


test("the wire roster applies add, remove and order atomically, keeping untouched arrays", () => {
  const base = roster(1)
  const update = {
    kind: "changes", baseRev: 1, rosterRev: 3, cleanupPending: true,
    rooms: { removed: [], upsert: [room("new")], order: ["new", "chat"] },
    inbox: { removed: ["turn:chat:9"], upsert: [{ key: "turn:new:12" }] },
  }
  const merged = applyRosterUpdate(base, update)
  assert.deepEqual(merged.rooms.map(row => row.id), ["new", "chat"])
  assert.deepEqual(merged.inbox.map(row => row.key), ["turn:new:12"])
  assert.equal(merged.devices, base.devices)
  assert.equal(merged.cleanupPending, true)
  assert.deepEqual(base, roster(1))
  for (const patch of [
    { baseRev: 2 }, { rosterRev: 1 }, { devices: { upsert: [], removed: ["missing"] } },
    { rooms: { ...update.rooms, order: ["chat", "chat"] } }, { rooms: { ...update.rooms, order: ["new"] } },
    { rooms: { ...update.rooms, order: ["new", "missing"] } },
    { devices: { upsert: [device], removed: [device.id] } },
    { inbox: { upsert: [{ key: "x" }, { key: "x" }], removed: [] } },
  ]) assert.equal(applyRosterUpdate(base, { ...update, ...patch }), null)
  assert.equal(applyRosterUpdate({ ...base, transportLimited: true }, update), null)
  assert.deepEqual(applyRosterUpdate(base, { kind: "snapshot", ...roster(4) }), roster(4))
})

function rosterTransport() {
  const t = transport()
  const applied = []
  let failures = 0
  const sync = new RosterSync(t.query, snapshot => applied.push(snapshot), () => { failures++ })
  sync.seed(roster(1), owner.accountId)
  const changed = data => sync.receive({ type: "update", op: "roster", data: { kind: "changes", ...data } })
  return { ...t, sync, changed, applied, failures: () => failures }
}

test("a pong repairs a missing final update, a dropped repair has a deadline and newer pushes cancel duplicate work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { sync, ws, client, applied, changed, reply, failures } = rosterTransport()
  sync.receive({ type: "pong", rosterRev: 1 })
  assert.equal(ws.sent.length, 0)
  sync.receive({ type: "pong", rosterRev: 3 })
  for (let i = 0; i < 30; i++) changed({ baseRev: 3, rosterRev: 4 })
  assert.equal(ws.sent.length, 1)
  t.mock.timers.tick(10_000)
  await flush()
  t.mock.timers.tick(300)
  assert.deepEqual(ws.sent.map(frame => frame.op), ["roster.get", "roster.get"])
  reply(ws.sent[0], roster(3))
  assert.deepEqual(applied, [])
  reply(ws.sent[1], roster(5))
  await flush()
  assert.deepEqual(applied, [roster(5)])
  changed({ baseRev: 5, rosterRev: 6, devices: { removed: ["missing"], upsert: [] } })
  assert.equal(ws.sent.length, 3)
  sync.receive({ type: "update", op: "roster", data: { kind: "snapshot", ...roster(7) } })
  reply(ws.sent[2], roster(6))
  await flush()
  assert.equal(client.size, 0)
  assert.deepEqual(applied, [roster(5), roster(7)])
  assert.equal(failures(), 0)
  changed({ baseRev: 7, rosterRev: 8, rooms: { removed: [], upsert: [{ ...room("other"), accountId: "another" }] } })
  assert.equal(ws.sent.length, 4)
  sync.dispose()
  t.mock.timers.tick(120_000)
  assert.equal(ws.sent.length, 4)
  assert.equal(client.size, 0)
  assert.equal(failures(), 0)
})

test("repeated invalid roster replies neither overwrite data nor leave a stuck subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ws, client, applied, changed, reply, failures } = rosterTransport()
  changed({ baseRev: 2, rosterRev: 3 })
  for (const wait of [300, 1200, 60_000]) {
    reply(ws.sent.at(-1), { ...roster(4), rooms: [room("dup"), room("dup")] })
    await flush()
    t.mock.timers.tick(wait)
  }
  assert.equal(failures(), 1)
  assert.equal(client.size, 0)
  assert.deepEqual(applied, [])
  assert.equal(ws.sent.length, 3)
})

test("session checks enforce exact device and ID scope, retry just pending work and discard superseded deletions", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, reply, client } = transport()
  const checks = new SessionChecks(query)
  const applied = []
  checks.connect(async result => { applied.push(result); return true })
  checks.roster([device, { ...device, id: "elsewhere" }])
  const selected = { deviceId: "d", ids: ["gone", "live", "busy", "stale"] }
  checks.add([selected, selected, { deviceId: "elsewhere", ids: ["mine"] }])
  assert.equal(ws.sent.length, 1)
  const fresh = { accessRevision, deviceId: "d", removed: [], restored: [["stale", 10]], pending: [] }
  const event = { type: "update", op: "sessions.check", data: fresh }
  assert.equal(checks.receive(event, () => false), true)
  checks.receive({ ...event, data: { ...fresh, removed: ["stale"] } }, () => true)
  assert.deepEqual(applied, [], "unknown computers and contradictory updates must not reach cleanup")
  checks.receive(event, id => id === "d")
  reply(ws.sent[0], { accessRevision, deviceId: "d", removed: ["gone","stale"], restored: [["live", 5]], pending: ["busy"] })
  await flush()
  assert.deepEqual(applied, [fresh, { accessRevision, deviceId: "d", removed: ["gone"], restored: [["live", 5]], pending: [] }])
  assert.equal(ws.sent[1].params.deviceId, "elsewhere")
  reply(ws.sent[1], { accessRevision, deviceId: "elsewhere", removed: ["mine", "unrequested"], restored: [], pending: [] })
  await flush()
  assert.equal(ws.sent.length, 2, "a push already contains the new generation")
  t.mock.timers.tick(5000)
  assert.deepEqual(ws.sent[2].params, { accessRevision, deviceId: "d", ids: ["busy"] })
  reply(ws.sent[2], { accessRevision, deviceId: "d", removed: ["busy"], restored: [["busy", 15]], pending: [] })
  await flush()
  assert.equal(applied.length, 2, "reject contradictory outcomes as a unit")
  assert.deepEqual(ws.sent[3].params, { accessRevision, deviceId: "elsewhere", ids: ["mine"] })
  checks.disconnect()
  reply(ws.sent[3], { accessRevision, deviceId: "elsewhere", removed: ["mine"], restored: [], pending: [] })
  checks.receive(event, () => true)
  await flush()
  t.mock.timers.tick(5000)
  assert.equal(ws.sent.length, 5)
  assert.deepEqual(ws.sent[4], { type: "cancel", id: ws.sent[3].id, op: "sessions.check" })
  assert.equal(applied.length, 2)
  assert.equal(client.size, 0)
})

test("a completely superseded status read releases the next computer without delaying or replaying cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, reply, client } = transport()
  const checks = new SessionChecks(query)
  t.after(() => checks.disconnect())
  const applied = []
  checks.connect(async (data, push) => { applied.push([data.deviceId, ...data.removed, push]); return true })
  const elsewhere = { ...device, id: "elsewhere" }
  checks.roster([device, elsewhere])
  checks.add([{ deviceId: "d", ids: ["one", "two"] }, { deviceId: elsewhere.id, ids: ["other"] }])
  const push = id => checks.receive({ type: "update", op: "sessions.check",
    data: { accessRevision, deviceId: "d", removed: [id], restored: [], pending: [] } }, () => true)
  push("two")
  await flush()
  assert.equal(ws.sent.length, 1, "the first computer still has one unresolved session")
  push("one")
  await flush()
  assert.deepEqual(ws.sent[1], { type: "cancel", op: "sessions.check", id: ws.sent[0].id })
  assert.deepEqual(ws.sent[2].params, { deviceId: elsewhere.id, accessRevision, ids: ["other"] })
  reply(ws.sent[0], { accessRevision, deviceId: "d", removed: [], restored: [["two", 9]], pending: ["one"] })
  reply(ws.sent[2], { accessRevision, deviceId: elsewhere.id, removed: ["other"], restored: [], pending: [] })
  await flush()
  t.mock.timers.tick(15_000)
  assert.deepEqual(applied, [["d", "two", true], ["d", "one", true], ["elsewhere", "other", false]])
  assert.equal(ws.sent.length, 3)
  assert.equal(client.size, 0)
})

test("an updated computer restarts outstanding checks on the new grant, even after a late retryable failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, reply, fail, client } = transport()
  const checks = new SessionChecks(query)
  t.after(() => checks.disconnect())
  const applied = []
  checks.connect(async data => { applied.push(data); return true })
  checks.roster([device])
  checks.add([{ deviceId: "d", ids: ["work"] }])
  const next = { ...device, accessRevision: "b".repeat(32) }
  checks.roster([next])
  await flush()
  assert.deepEqual(ws.sent[1], { type: "cancel", op: "sessions.check", id: ws.sent[0].id })
  const request = ws.sent[2]
  assert.deepEqual(request.params, { deviceId: "d", accessRevision: next.accessRevision, ids: ["work"] })
  fail(ws.sent[0], "busy", { retryAfterMs: 400 })
  reply(request, { accessRevision: next.accessRevision, deviceId: "d", removed: [], restored: [], pending: [] })
  await flush()
  t.mock.timers.tick(15_000)
  assert.equal(ws.sent.length, 3)
  assert.deepEqual(applied, [])
  assert.equal(client.size, 0)
})

test("failed cleanup following a push reads current authority again instead of replaying deletion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, reply } = transport()
  const checks = new SessionChecks(query)
  const outcomes = []
  checks.connect(async (data, pushed) => { outcomes.push(data); return !pushed })
  checks.roster([device, { ...device, id: "elsewhere" }])
  const gone = { accessRevision, deviceId: "d", removed: ["copy"], restored: [], pending: [] }
  const back = { accessRevision, deviceId: "d", removed: [], restored: [["copy", 7]], pending: [] }
  checks.receive({ type: "update", op: "sessions.check", data: gone }, () => true)
  await flush()
  t.mock.timers.tick(5000)
  assert.deepEqual(ws.sent[0].params, { accessRevision, deviceId: "d", ids: ["copy"] })
  reply(ws.sent[0], back)
  await flush()
  assert.deepEqual(outcomes, [gone, back])
  checks.disconnect()
})

test("long-lived profiles check at most 200 rows per read and an unregistered device does not spin", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { query, ws, reply, fail, client } = transport()
  const checks = new SessionChecks(query)
  checks.connect(async () => { assert.fail("no removals") })
  checks.roster([device, { ...device, id: "elsewhere" }])
  checks.add([{ deviceId: "d", ids: Array.from({ length: 613 }, (_, i) => "s-" + i) }])
  for (let i = 0; i < 4; i++) {
    assert.equal(ws.sent.length, i + 1)
    if (i === 3) fail(ws.sent[i], "no_device", { retryable: false })
    else reply(ws.sent[i], { accessRevision, deviceId: "d", removed: [], restored: [], pending: [] })
    await flush()
  }
  t.mock.timers.tick(60_000)
  assert.deepEqual(ws.sent.map(frame => frame.params.ids.length), [200, 200, 200, 13])
  assert.equal(client.size, 0)
  checks.disconnect()
})

const emptyFile = { id: "shared", messages: [] }
const sealedFile = { ...emptyFile, enc: 1, ct: "fixture" }
function previewFixture() {
  const t = transport()
  let latest = null
  const stored = []
  const preview = new SessionPreview(t.client.watchPreview, view => { latest = view })
  const server = { proto: 5, caps: [], accountId: owner.accountId, boot: "test" }
  const watch = (deviceId = "d", current = () => true, decrypt = async data => data) => preview.select({
    server, target: { accessRevision, deviceId, sessionId: emptyFile.id }, current, decrypt,
    store: (deviceId, session) => stored.push({ deviceId, session }),
  })
  const publish = (request, data, type = "result") => t.reply(request, { deviceId: request.params.deviceId, sessionId: request.params.sessionId, ...data }, { type })
  return { ...t, watch, publish, stored, preview, status: () => latest?.status }
}

test("a preview is one cancellable watch, handles an empty session, and retry never sends a command", () => {
  const { ws, watch, publish, stored, preview, status } = previewFixture()
  const stop = watch()
  const first = ws.sent[0]
  assert.ok(isQueryFrame(first))
  assert.equal(first.op, "sessions.preview")
  assert.deepEqual(status(), { state: "loading" })
  publish(first, { state: "loading" })
  publish(first, { state: "unavailable", code: "not_found" }, "update")
  assert.deepEqual(status(), { state: "unavailable", code: "not_found" })
  preview.retry("d", "shared")
  const second = ws.sent.at(-1)
  assert.notEqual(second.id, first.id)
  assert.ok(isCancelFrame(ws.sent[1]))
  assert.equal(ws.sent[1].id, first.id)
  publish(second, { state: "ready", session: emptyFile })
  publish(first, { state: "ready", session: { ...emptyFile, name: "late" } }, "update")
  assert.deepEqual(stored, [{ deviceId: "d", session: emptyFile }])
  assert.deepEqual(archiveView(stored[0].session), { items: [], truncated: false, omitted: 0, total: 0 })
  assert.equal(status(), undefined)
  stop()
  assert.deepEqual(ws.sent.at(-1), { type: "cancel", op: "sessions.preview", id: second.id })
  assert.deepEqual(ws.sent.map(item => item.type), ["query", "cancel", "query", "cancel"])
})

test("preview target and envelope validation survive repeated selections and socket replacement", () => {
  for (const bad of [
    { deviceId: "other" }, { sessionId: "other" }, { session: { ...emptyFile, id: "other" } },
    { session: { ...emptyFile, messages: [null] } }, { state: "ready", session: undefined },
  ]) {
    const { client, channel, ws, watch, publish, stored, status } = previewFixture()
    const old = watch()
    const first = ws.sent.at(-1)
    watch("other")
    const stop = watch()
    const second = ws.sent.at(-1)
    old()
    publish(first, { state: "ready", session: emptyFile })
    assert.equal(stored.length, 0)
    publish(second, { state: "ready", session: emptyFile, ...bad })
    assert.equal(status().code, "invalid_response")
    assert.equal(stored.length, 0)
    const next = socket()
    client.connect(next, channel)
    stop()
    assert.equal(next.sent.length, 0)
  }
})

test("a slow preview decrypt cannot outlive a purge, new data, changed generation or socket", async () => {
  for (const event of ["new", "purge", "selection", "socket", "unavailable", "bad"]) {
    const { ws, watch, publish, stored, preview, status } = previewFixture()
    let current = true
    const gate = Promise.withResolvers()
    const close = watch("d", () => current, () => gate.promise)
    const first = ws.sent[0]
    publish(first, { state: "ready", session: sealedFile })
    if (event === "new") publish(first, { state: "ready", session: { ...emptyFile, name: "new" } }, "update")
    if (event === "purge") preview.forget("d", ["shared"])
    if (event === "selection") current = false
    if (event === "socket") close()
    if (event === "unavailable") publish(first, { state: "unavailable", code: "timeout" }, "update")
    if (event === "bad") publish(first, { state: "ready", session: { messages: [] } }, "update")
    gate.resolve({ ...emptyFile, name: "old" })
    await flush()
    assert.deepEqual(stored.map(row => row.session.name), event === "new" ? ["new"] : [])
    if (event === "unavailable") assert.equal(status().code, "timeout")
    if (event === "bad") assert.equal(status().code, "invalid_response")
    close()
  }
})

test("loading updates do not postpone a preview deadline and a failed decrypt can be retried", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { ws, watch, publish, preview, status } = previewFixture()
  const close = watch("d", () => true, async () => null)
  publish(ws.sent[0], { state: "loading" })
  t.mock.timers.tick(14000)
  publish(ws.sent[0], { state: "loading" }, "update")
  t.mock.timers.tick(1000)
  assert.equal(status().code, "timeout")
  assert.ok(isCancelFrame(ws.sent[1]))
  preview.retry("d", "shared")
  publish(ws.sent.at(-1), { state: "ready", session: sealedFile })
  await flush()
  assert.equal(status().code, "crypto_required")
  close()
  assert.equal(status(), undefined)
})

test("closing views releases their actual relay readers during a catalog commit and host settings lookup", async t => {
  const app = await openDataRelay()
  t.after(app.close)
  const pc = await app.connect([], "local")
  const deviceId = "pc"
  pc.send({ type: "device_register", device: { id: deviceId, platform: "linux", name: "Desk", sessionAccess: "all" } })
  await pc.next(msg => msg.type === "room_list")
  const write = publisher(pc)
  const rows = sessionRows(300)
  await write.publish(rows, { full: true })
  const phone = await app.connect(["room.schedule"])
  const [viewer] = app.relay.rooms.viewers
  const client = new QueryClient()
  t.after(() => client.disconnect())
  const wire = []
  const ws = {
    get readyState() { return phone.socket.readyState },
    send(text) { wire.push(JSON.parse(text)); phone.socket.send(text) },
  }
  client.connect(ws, new CommandChannel())
  phone.socket.on("message", bytes => client.receive(ws, JSON.parse(bytes)))
  const roundTrip = async () => {
    const done = once(phone.socket, "pong")
    phone.socket.ping()
    await done
  }
  const target = { deviceId, accessRevision: phone.grants.get(deviceId) }
  const roomId = rows[0].id
  const schedule = { ...target, ifAccountId: phone.auth.accountId, roomId, clearedAt: 0 }
  const hold = holdCatalogCommit(t, app.relay)
  rows[0].name = "Revised"
  const completion = write.publish(rows, { full: true })
  let active, held
  try {
    await hold.ready(completion)
    const barrier = app.relay.rooms.catalogImports.committing.get(deviceId)
    active = client.query("sessions.get", { ...target, sessionId: roomId })
    const shared = new AbortController()
    const leaving = client.query("sessions.get", { ...target, sessionId: roomId }, { signal: shared.signal })
    shared.abort()
    await assert.rejects(leaving, { name: "AbortError" })
    for (const [op, params] of [
      ["sessions.list", target], ["sessions.check", { ...target, ids: [roomId] }],
      ["sessions.search", { ...target, query: "notes" }], ["sessions.get", { ...target, sessionId: rows[1].id }],
      ["schedules.list", schedule], ["schedules.text", { ...schedule, scheduleId: "sch_12345678" }],
      ["mcp.servers", target],
    ]) {
      const controller = new AbortController()
      const pending = client.query(op, params, { signal: controller.signal })
      controller.abort()
      await assert.rejects(pending, { name: "AbortError" })
    }
    await roundTrip()
    await pc.next(msg => msg.type === "mcp_request")
    held = [viewer._dataQueries.pending.size, barrier.size]
  } finally { hold.release() }
  assert.ok((await completion).catalogDigest)
  assert.equal((await active).session.name, "Revised")
  await roundTrip()
  assert.deepEqual(held, [1, 1], "only the shared lookup still has a reader")
  assert.equal(viewer._dataQueries.pending.size, 0)
  assert.equal(client.size, 0)
  const canceled = wire.filter(isCancelFrame)
  assert.deepEqual(canceled.map(msg => msg.id), wire.filter(isQueryFrame).slice(1).map(msg => msg.id))
  assert.equal(phone.messages.filter(msg => msg.type === "result").length, 1)
})

test("real v5 viewer reads a deep library, applies one edit, rebuilds a damaged delta and verifies a restored row", async t => {
  const fixture = await openDataRelay()
  t.after(fixture.close)
  const rows = sessionRows(431)
  fixture.populate(rows, 0, "d")
  const viewer = await fixture.connect()
  const login = viewerHandshake(viewer.auth)
  assert.ok(login)
  const client = new QueryClient()
  t.after(() => client.disconnect())
  const requests = []
  let corrupt = false
  const ws = {
    get readyState() { return viewer.socket.readyState },
    send(data) { requests.push(JSON.parse(data)); viewer.socket.send(data) },
  }
  client.connect(ws, new CommandChannel())
  viewer.socket.on("message", data => {
    const msg = JSON.parse(data)
    if (corrupt && msg.data?.kind === "changes") {
      corrupt = false
      msg.data.changes.baseCount++
    }
    client.receive(ws, msg)
  })
  const grant = login.roster.devices.find(device => device.id === "d").accessRevision
  assert.match(grant, /^[a-f0-9]{32}$/)
  const authorized = (op, params, options) => client.query(op, { ...params, accessRevision: grant }, options)
  let prior = await readWindow(authorized)
  while (prior.page.nextCursor) prior = await readWindow(authorized, prior, "more")
  assert.equal(requests.length, 5)
  assert.ok(requests.every(frame => !("loaded" in frame.params)))
  const last = rows.at(-1)
  const update = (name, at, preview) => {
    const applied = fixture.relay.index.applyManifest("admin", "d", {
      updatedAt: at, sessions: [{ ...last, name, updatedAt: at, firstMessage: preview }],
    })
    assert.equal(applied.ok, true)
  }
  update("Renamed", 200001, { enc: 1, ct: "fixture" })
  const changed = await readWindow(authorized, prior)
  assert.equal(requests.length, 6)
  assert.equal(requests.at(-1).params.loaded, 431)
  assert.equal(requests.at(-1).params.ifRevision, prior.page.revision)
  assert.equal(changed.sessions.length, 431)
  assert.equal(changed.sessions[0].id, last.id)
  assert.equal(changed.sessions[0].firstMessageEnc, "fixture")
  assert.equal(changed.sessions[0].firstMessage, "")
  assert.equal(changed.sessions[0].name, "Renamed")
  assert.ok(changed.sessions.slice(1).every((item, i) => item === prior.sessions[i]))
  assert.equal(prior.sessions.at(-1).name, last.name)
  assert.equal(await readWindow(authorized, changed), changed)
  assert.equal(requests.length, 7)
  update("Rebuilt", 200002, "updated preview")
  corrupt = true
  const rebuilt = await readWindow(authorized, changed)
  assert.equal(corrupt, false)
  assert.equal(requests.length, 13, "one faulty change set and five clean pages")
  assert.ok(requests.slice(-5).every(frame => !("ifRevision" in frame.params) && !("loaded" in frame.params)))
  const selected = { id: last.id, deviceId: "d", updatedAt: last.updatedAt, title: last.name }
  assert.equal(resolveLazySessionWithCache(selected, { d: rebuilt.sessions }).title, "Rebuilt")
  assert.equal(fixture.relay.index.forgetSession("admin", "d", last.id, 200003), true)
  const removed = await readWindow(authorized, redactWindow(rebuilt, new Set([last.id])))
  assert.equal(requests.length, 14)
  assert.equal(requests.at(-1).params.loaded, 431)
  assert.equal(removed.sessions.some(item => item.id === last.id), false)
  const check = () => authorized("sessions.check", { deviceId: "d", ids: [last.id] })
  assert.deepEqual((await check()).removed, [last.id])
  update("Restored", 200004, "fresh preview")
  const restored = await readWindow(authorized, removed)
  assert.equal(requests.length, 16)
  assert.equal(requests.at(-1).params.loaded, 430)
  assert.equal(restored.sessions[0].name, "Restored")
  assert.equal(restored.sessions[0].firstMessage, "fresh preview")
  assert.equal(restored.sessions[0].clearedAt, 200003)
  assert.deepEqual((await check()).restored, [[last.id, 200003]])
  assert.equal(client.size, 0)
})

test("windowed session lists preserve every visible, selected, focused and boundary row at any scroll offset", async () => {
  const { sessionWindow, sessionRanges } = await import("../ui/src/pi/model/sessionWindow.ts")
  const seed = [0, 0.026, 0.141, 0.499, 0.931, 1]
  for (const count of [0, 1, 2, 79, 80, 81, 101, 259, 5000, 50_000]) {
    for (const [pitch, gap] of [[36, 0], [44, 2], [58.5, 3.25], [75, 4]]) {
      for (const height of [280, 609, 780.25, 1536]) for (const fraction of seed) {
        const offset = fraction * (count * pitch + 2 * height) - height
        const anchors = [1, 1, 19, Math.floor(count / 3), count - 2, count, -1]
        const visible = sessionWindow(count, offset, height, pitch, gap)
        const ranges = sessionRanges(count, visible, anchors)
        const covered = new Set()
        let next = 0, pixels = 0
        for (const { start, end } of ranges) {
          assert.ok(start >= next && end > start && end <= count)
          if (start > next) pixels += (start - next) * pitch - gap + gap
          for (let i = start; i < end; i++) {
            assert.equal(covered.has(i), false)
            covered.add(i)
            pixels += pitch
          }
          next = end
        }
        assert.equal(pixels, count * pitch)
        for (const i of [0, count - 1, ...anchors]) if (i >= 0 && i < count) assert.ok(covered.has(i))
        for (let i = Math.max(0, Math.floor(offset / pitch)); i < Math.min(count, Math.ceil((offset + height) / pitch)); i++) {
          assert.ok(covered.has(i), "uncovered visible row " + i)
        }
        assert.ok(covered.size <= Math.ceil(height / pitch) + 50)
      }
    }
  }
  assert.deepEqual(sessionWindow(100, 4, 600, 0, 2), { start: 0, end: 100, pitch: 0, gap: 0 })
})

function scheduleTransport() {
  const link = transport()
  const item = { id: "sch_abc12345678", deviceId: device.id, accountId: owner.accountId, roomId: "chat",
    segment: "steer", kind: "once", at: 3000, createdAt: 1000, nextAt: 3000, expireAt: 6000, stateAt: 1000,
    firedCount: 0, textPreview: "Review", hasText: true, state: "armed" }
  const input = { segment: "steer", kind: "once", at: 3000, text: "Review private results" }
  const state = { room: "chat", login: owner.loginId, socket: link.ws, entries: { chat: [item] },
    target: { deviceId: device.id, accountId: owner.accountId, relayId: owner.relayId, accessRevision } }
  const schedules = new ScheduleClient(link.client, {
    room: () => state.room, login: () => state.login, target: room => room === item.roomId ? state.target : null,
    socket: () => state.socket, entries: () => state.entries,
  })
  const params = { deviceId: device.id, ifAccountId: owner.accountId, roomId: "chat", clearedAt: 0, accessRevision }
  return { ...link, state, item, input, schedules, params }
}

test("explicit schedule retries keep the original key only for one login, access grant and session copy", async () => {
  const { client, ws, channel, reply, schedules, state, input, item, params } = scheduleTransport()
  const first = schedules.create(input, "chat")
  const wire = ws.sent[0]
  assert.equal(wire.op, "schedules.create")
  assert.deepEqual(wire.params, { ...params, ...input })
  client.disconnect()
  await rejected(first, "result_unknown")
  client.connect(ws, channel)
  assert.equal(ws.sent.length, 1, "no automatic resend")
  const original = state.target
  for (const patch of [{ deviceId: "wrong" }, { accessRevision: null }, { accountId: "another" }, { clearedAt: 99 }, { enc: true }]) {
    state.target = { ...original, ...patch }
    await rejected(schedules.create(input, "chat"), "session_switched")
  }
  state.target = original
  state.login = "second"
  await rejected(schedules.create(input), "session_switched")
  state.login = owner.loginId
  assert.equal(ws.sent.length, 1)
  const retry = schedules.create(input)
  assert.equal(ws.sent[1].idempotencyKey, wire.idempotencyKey)
  assert.notEqual(ws.sent[1].id, wire.id)
  reply(ws.sent[1], item)
  assert.deepEqual(await retry, item)
  const separate = schedules.create({ ...input })
  assert.notEqual(ws.sent[2].idempotencyKey, wire.idempotencyKey)
  reply(ws.sent[2], { ...item, deviceId: "wrong" })
  await rejected(separate, "result_unknown")
})

test("schedule signing cannot outlive the foreground selection or a replaced room", async () => {
  const { client, ws, channel, schedules, state, input, item } = scheduleTransport()
  client.connect(ws, channel, async intent => { await flush(); return intent })
  const create = schedules.create(input)
  state.room = "other"
  await rejected(create, "session_switched")
  const cancel = schedules.cancel(item.id)
  state.target = { ...state.target, clearedAt: 444 }
  await rejected(cancel, "session_switched")
  assert.deepEqual(ws.sent, [])
})

test("background schedule reads only reveal the requested body while its target remains visible", async () => {
  const { client, ws, reply, schedules, state, item, params, query } = scheduleTransport()
  state.room = "elsewhere"
  const body = { id: item.id, deviceId: item.deviceId, roomId: item.roomId, text: "Private detail" }
  for (const patch of [{ deviceId: "other" }, { roomId: "other" }, { id: "sch_123456789" }]) {
    const read = schedules.text(item.id)
    assert.deepEqual(ws.sent.at(-1).params, { ...params, scheduleId: item.id })
    reply(ws.sent.at(-1), { ...body, ...patch })
    assert.equal(await read, null)
  }
  const list = { deviceId: item.deviceId, roomId: item.roomId, accountId: item.accountId, accessRevision, clearedAt: 0, schedules: [item] }
  for (const patch of [{ accountId: "other" }, { accessRevision: null }, { clearedAt: 100 }, { schedules: [{ ...item, roomId: "other" }] }]) {
    const pending = query("schedules.list", params)
    reply(ws.sent.at(-1), { ...list, ...patch })
    await rejected(pending, "invalid_response")
  }
  const [read, duplicate] = [schedules.text(item.id), schedules.text(item.id)]
  assert.equal(client.size, 1)
  reply(ws.sent.at(-1), body)
  assert.deepEqual(await Promise.all([read, duplicate]), [body.text, body.text])
  const revoked = schedules.text(item.id)
  client.retireHistory(item.deviceId)
  reply(ws.sent.at(-1), body)
  assert.equal(await revoked, null)
  const removed = schedules.text(item.id)
  state.entries = {}
  reply(ws.sent.at(-1), body)
  assert.equal(await removed, null)
  await rejected(schedules.cancel(item.id), "session_switched")
  assert.equal(await schedules.text(item.id), null)
  assert.equal(client.size, 0)
})

test("an unrelated withdrawal or roster delta must not resurrect an earlier schedule list", async () => {
  const { client, query } = transport()
  const { item } = scheduleTransport()
  const login = roster(1)
  login.devices.push({ ...device, id: "second" })
  login.rooms[0].schedules = [item]
  const updates = [], rosters = []
  const sync = new RosterSync(query, snapshot => rosters.push(snapshot), assert.fail, snapshot => updates.push(snapshot))
  sync.seed(login, owner.accountId)
  const data = { accountId: owner.accountId, deviceId: device.id, roomId: "chat", clearedAt: 0, accessRevision, schedules: [] }
  const push = patch => sync.receive({ type: "update", op: "schedules", data: { ...data, ...patch } })
  for (const patch of [
    { deviceId: "second" }, { roomId: "unknown" }, { clearedAt: 1 }, { accessRevision: null },
    { accountId: "someone" }, { schedules: [{ ...item, roomId: "other" }] }, { schedules: [{ ...item, text: "body" }] },
  ]) push(patch)
  assert.deepEqual(updates, [])
  push({})
  assert.deepEqual(updates, [data], "fast update is applied only to its room")
  assert.deepEqual(rosters, [])
  sync.withdraw("second", accessRevision)
  assert.deepEqual(rosters.at(-1).rooms[0].schedules, [], "local device withdrawal reuses the latest schedule state")
  assert.deepEqual(login.rooms[0].schedules, [item], "never mutate the caller's login snapshot")
  const current = { ...item, state: "retired", retireReason: "canceled" }
  push({ schedules: [current] })
  sync.receive({ type: "update", op: "roster", data: { kind: "changes", baseRev: 1, rosterRev: 2, cleanupPending: true } })
  assert.deepEqual(rosters.at(-1).rooms[0].schedules, [current])
  sync.withdraw(device.id, accessRevision)
  assert.equal(rosters.at(-1).rooms.length, 0)
  push({ schedules: [item] })
  assert.equal(updates.length, 2, "a denied device cannot send schedule previews")
  sync.dispose()
  client.disconnect()
  await flush()
})

test("marking a specific reminder never signs an admin intent or transmits a title", async () => {
  const { ws, channel, client, reply } = transport()
  let approvals = 0
  client.connect(ws, channel, async intent => { approvals++; return { ...intent, adminToken: "unused" } })
  const ref = { key: "turn:chat:400", roomId: "chat", deviceId: "d", accountId: owner.accountId,
    at: 400, receiptId: "7".repeat(32) }
  const [row] = parseInboxEntries([{ ...ref, kind: "done", subkind: "turn", title: "Sensitive note" }])
  await rejected(markReminder(client.mutate, row, false, () => false), "session_switched")
  assert.equal(ws.sent.length, 0)
  for (const seen of [true, false]) {
    const request = markReminder(client.mutate, row, seen, () => true)
    const sent = ws.sent.at(-1)
    assert.equal(sent.op, seen ? "inbox.read" : "inbox.dismiss")
    assert.deepEqual(sent.params, { roomId: "chat", deviceId: "d", ifAccountId: owner.accountId,
      key: ref.key, expectedAt: ref.at, ifReceiptId: ref.receiptId })
    assert.ok(!("adminToken" in sent) && !("adminSig" in sent))
    reply(sent, { changed: true, ...ref })
    await request
  }
  const uncertain = markReminder(client.mutate, row, false, () => true)
  reply(ws.sent.at(-1), { changed: true, ...ref, receiptId: "1".repeat(32) })
  await rejected(uncertain, "result_unknown")
  assert.equal(approvals, 0)
})
