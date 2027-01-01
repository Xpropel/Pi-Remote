// Real v5 relay, account store, WebSockets and computer usage scanner.
import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { usageEmptySnapshot, usageScanSnapshot, refresh } from "../deploy/lib/attach-usage.cjs"
import { validateUsageSnapshot } from "../relay/usage.js"
import { isResultFrame } from "../protocol/personal.mts"

const deviceId = "usage-desk"
const target = { deviceId }
const force = { ...target, force: true }
const scan = msg => msg.type === "usage_refresh"
const usage = (id = deviceId) => JSON.parse(JSON.stringify(usageEmptySnapshot({ deviceId: id, now: Date.UTC(2026, 4, 15, 12) })))
const result = (frame, snapshot = usage()) => ({ ...frame, type: "usage_snapshot", ok: true, snapshot })
async function sync(client) {
  const pong = once(client.socket, "pong")
  client.socket.ping()
  await pong
}

function dirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-service-"))
  const cleanups = []
  t.after(async () => {
    while (cleanups.length) await cleanups.pop()()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, accountsDir: path.join(root, "accounts"), defer: fn => cleanups.push(fn) }
}

async function setup(t, { root, accountsDir, defer } = dirs(t)) {
  const harness = await openDataRelay({ accountsDir })
  defer(harness.close)
  const { connect } = harness
  const register = async (id = deviceId) => {
    const host = await connect([], "local")
    host.send({ type: "device_register", device: { sessionAccess: "all", id, name: "Computer", platform: process.platform, projects: [root] } })
    await host.next()
    return host
  }
  const host = await register()
  const a = await connect(), b = await connect()
  return { ...harness, a, b, host, register }
}

test("a registered computer can scan real Pi files without a running room or any private message fields in transit", async t => {
  const local = dirs(t)
  const { host, a, b, relay } = await setup(t, local)
  const agent = path.join(local.root, "agent"), history = path.join(agent, "sessions")
  const folder = path.join(history, "--demo--")
  fs.mkdirSync(folder, { recursive: true })
  const name = path.join(folder, "2026-05-01T00-00-00-000Z_entry.jsonl")
  const timestamp = new Date().toISOString()
  const data = [
    { type: "session", id: "entry", cwd: local.root, version: 3, timestamp },
    { type: "message", id: "a", timestamp, message: { role: "user", content: "Never send this to the relay" } },
    { type: "message", id: "b", timestamp, message: {
      role: "assistant", provider: "offline", model: "example", content: [{ type: "text", text: "Private response" }],
      usage: { input: 20, output: 9, cacheRead: 4, cacheWrite: 0, totalTokens: 33, cost: { input: 2 } },
    } },
  ]
  fs.writeFileSync(name, data.map(row => JSON.stringify(row)).join("\n") + "\n")
  const ctl = {
    authed: true, deviceId, platform: process.platform, env: { PI_CODING_AGENT_DIR: agent },
    sessionRoot: () => history, configAgentDir: () => agent, projects: [local.root], ws: host.socket,
    send: host.send,
  }
  assert.equal(relay.rooms.map.size, 0)
  const first = a.request("usage.get", target)
  const frame = await host.next(scan)
  assert.deepEqual(Object.keys(frame).sort(), ["deviceId", "requestId", "type"])
  await refresh(ctl, frame)
  const reply = await first
  assert.ok(isResultFrame(reply))
  assert.ok(reply.ok, reply.error?.code)
  const { snapshot } = reply.data
  assert.equal(snapshot.summary.totals.tokens, 33)
  assert.equal(snapshot.summary.totals.messagesUser, 1)
  assert.equal(snapshot.coverage.files, 1)
  assert.deepEqual(snapshot.summary.models, [{ provider: "offline", model: "example", tokens: 33 }])
  const other = await b.call("usage.get", target)
  assert.deepEqual(other.snapshot, snapshot)
  assert.deepEqual(host.messages.filter(scan), [])
  const second = b.call("usage.get", force)
  await refresh(ctl, await host.next(scan))
  assert.equal((await second).snapshot.coverage.cacheHitFiles, 1)
  const cacheDir = path.join(local.accountsDir, "usage")
  const [file] = fs.readdirSync(cacheDir)
  const disk = fs.readFileSync(path.join(cacheDir, file), "utf8")
  assert.ok(!disk.includes(local.root))
  assert.doesNotMatch(disk + JSON.stringify(reply), /Never send|Private response|cost|content|cwd/)
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(cacheDir, file)).mode & 0o777, 0o600)
})

test("coalescing, independent cancellation, late replies and unauthorized producers use one owned scan", async t => {
  const { a, b, host, connect } = await setup(t)
  const missing = await a.request("usage.get", { deviceId: "unknown" })
  assert.equal(missing.error.code, "no_device")
  const room = await connect([], "local")
  const ask = (client, id) => client.send({ type: "query", op: "usage.get", id, params: client.scoped("usage.get", force) })
  const cancel = (client, id) => client.send({ type: "cancel", op: "usage.get", id })
  ask(a, "one")
  ask(b, "two")
  const first = await host.next(scan)
  await Promise.all([sync(a), sync(b)])
  cancel(a, "one")
  await sync(a)
  assert.ok(!host.messages.some(m => scan(m) || m.type === "usage_cancel"))
  room.send(result(first))
  host.send(result({ ...first, requestId: "unrelated" }))
  await Promise.all([sync(host), sync(room)])
  await b.call("roster.get")
  assert.ok(!b.messages.some(m => m.id === "two"))
  host.send(result(first))
  const two = await b.next(m => m.id === "two")
  assert.ok(two.ok && two.data.available && !two.data.stale)
  ask(a, "three")
  const abandoned = await host.next(scan)
  cancel(a, "three")
  assert.equal((await host.next(m => m.type === "usage_cancel")).requestId, abandoned.requestId)
  const later = a.call("usage.get", force)
  const current = await host.next(scan)
  const next = { ...usage(), generatedAt: Date.UTC(2026, 4, 16, 12) }
  host.send(result(abandoned))
  host.send(result(current, next))
  assert.deepEqual((await later).snapshot, next)
  host.send(result(first))
  await sync(host)
  assert.deepEqual((await a.call("usage.get", target)).snapshot, next)
  assert.ok(!a.messages.some(m => ["one", "three"].includes(m.id)))
})

test("partial data is visible but cannot replace a complete offline cache across a restart", async t => {
  const local = dirs(t)
  const { host, a, close } = await setup(t, local)
  const first = a.call("usage.get", target)
  const original = usage()
  host.send(result(await host.next(scan), original))
  assert.deepEqual((await first).snapshot, original)
  const partial = usage()
  Object.assign(partial.coverage, { files: 13, skippedFiles: 12, parsedFiles: 1, truncated: true })
  const forced = a.call("usage.get", force)
  host.send(result(await host.next(scan), partial))
  assert.deepEqual((await forced).snapshot, partial)
  const rescan = a.call("usage.get", target)
  await host.next(scan)
  host.socket.terminate()
  const fallback = await rescan
  assert.ok(fallback.stale)
  assert.deepEqual(fallback.snapshot, original)
  await close()
  const restarted = await openDataRelay({ accountsDir: local.accountsDir })
  local.defer(restarted.close)
  const later = await restarted.connect()
  const offline = await later.call("usage.get", target)
  assert.equal(offline.stale, true)
  assert.deepEqual(offline.snapshot, original)
})

test("a malformed aggregate resolves immediately with invalid_response and never reaches the cache", async t => {
  const local = dirs(t)
  const { host, a } = await setup(t, local)
  for (const corrupt of [
    item => { item.deviceId = "other" },
    item => { delete item.deviceId },
    item => { item.summary.cost = 12 },
    item => { item.cache.title = "private" },
    item => { item.summary.totals.tokens = 100 },
    item => { item.summary.streaks.longest = 3 },
    item => { item.range.firstDay = "2026-02-30" },
    item => { item.coverage.files = 1 },
    item => { item.timezone.offsetMinutes = 900 },
    item => { item.generatedAt = Number.MAX_SAFE_INTEGER },
    item => { item.summary.models = [{ provider: "x", model: "y", tokens: 1 }] },
  ]) {
    const item = usage()
    corrupt(item)
    assert.equal(validateUsageSnapshot(item, deviceId).ok, false)
    const request = a.request("usage.get", target)
    host.send(result(await host.next(scan), item))
    const answer = await request
    assert.ok(isResultFrame(answer))
    assert.equal(answer.error.code, "invalid_response")
    assert.ok(!JSON.stringify(answer).includes("private"))
  }
  assert.equal(fs.existsSync(path.join(local.accountsDir, "usage")), false)
  const valid = a.call("usage.get", target)
  host.send(result(await host.next(scan)))
  assert.ok((await valid).available)
})

test("conditional usage reads recheck grants, distinguish new reports and keep forced and stale replies separate", async t => {
  const { host, a, b } = await setup(t)
  const first = a.call("usage.get", target)
  const report = usage()
  host.send(result(await host.next(scan), report))
  const full = await first
  assert.match(full.snapshotId, /^[a-f0-9]{32}$/)
  const conditional = { ...target, ifSnapshotId: full.snapshotId }
  const same = await a.call("usage.get", conditional)
  assert.deepEqual(same, { deviceId, available: true, unchanged: true, snapshotId: full.snapshotId,
    receivedAt: full.receivedAt, stale: false })
  assert.deepEqual((await b.call("usage.get", { ...target, ifSnapshotId: "a".repeat(32) })).snapshot, report)
  assert.deepEqual(host.messages.filter(scan), [])
  const denied = await b.request("usage.get", { ...conditional, accessRevision: "b".repeat(32) })
  assert.equal(denied.error.code, "access_changed")
  assert.equal(JSON.stringify(denied).includes(full.snapshotId), false)
  const invalid = await a.request("usage.get", { ...target, ifSnapshotId: "unexpected" })
  assert.equal(invalid.error?.code ?? invalid.code, "bad_args")

  const refresh = b.call("usage.get", { ...conditional, force: true })
  const next = await host.next(scan)
  assert.equal(next.ifSnapshotId, undefined)
  host.send(result(next, report))
  const updated = await refresh
  assert.deepEqual(updated.snapshot, report)
  assert.notEqual(updated.snapshotId, full.snapshotId)
  assert.deepEqual(await a.call("usage.get", conditional), updated)
  const offline = { ...target, ifSnapshotId: updated.snapshotId }
  const requested = b.call("usage.get", { ...offline, force: true })
  await host.next(scan)
  host.socket.terminate()
  const fallback = await requested
  assert.deepEqual(fallback.snapshot, report)
  assert.ok(fallback.stale)
  const retained = await a.call("usage.get", offline)
  assert.equal(retained.unchanged, true)
  assert.equal(retained.stale, true)
  assert.equal(retained.snapshotId, updated.snapshotId)
  assert.ok(!Object.hasOwn(retained, "snapshot"))
})

test("a conditional read at local midnight refreshes only the computer whose reporting window moved", async t => {
  const local = dirs(t)
  const midnight = Date.UTC(2027, 0, 1) - 345 * 60000
  let now = midnight - 60000
  // The relay clock need not agree with either computer.
  t.mock.method(Date, "now", () => now + 3600000)
  const { host, a, b, register } = await setup(t, local)
  const second = { deviceId: "second" }
  const west = await register(second.deviceId)
  await a.call("roster.get")
  const folder = path.join(local.root, "sessions", "--sample--")
  fs.mkdirSync(folder, { recursive: true })
  const rows = [29, 0].map(days => ({
    type: "message", timestamp: now - days * 86400000,
    message: { role: "assistant", model: "sample", provider: "local", usage: { totalTokens: days ? 1000 : 5 } },
  }))
  rows.unshift({ type: "session", version: 3, id: "sample", cwd: local.root, timestamp: rows[0].timestamp })
  fs.writeFileSync(path.join(folder, "sample.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  const read = async () => (await usageScanSnapshot({
    sessionRoot: path.dirname(folder), deviceId, now, cachePath: path.join(local.root, "days.json"),
  })).snapshot
  const tz = process.env.TZ
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz })
  process.env.TZ = "Asia/Kathmandu"
  const east = await read()
  const load = a.call("usage.get", target)
  const first = await host.next(scan)
  now += 2000 // The scan consumes part of the remaining minute.
  host.send(result(first, east))
  const original = await load
  assert.equal(original.snapshot.summary.totals.tokens, 1005)
  const condition = { ...target, ifSnapshotId: original.snapshotId }
  const other = a.call("usage.get", second)
  const utc = usageEmptySnapshot({ ...second, now })
  utc.timezone = { id: "UTC", offsetMinutes: 0 }
  west.send(result(await west.next(scan), utc))
  const retained = { ...second, ifSnapshotId: (await other).snapshotId }
  const westExpiry = now + 5 * 60000
  now = midnight - 1
  assert.equal((await a.call("usage.get", condition)).unchanged, true)
  now++
  const regular = a.call("usage.get", target)
  const conditional = b.call("usage.get", condition)
  await Promise.all([sync(a), sync(b)])
  await sync(host)
  assert.equal(host.messages.filter(scan).length, 1)
  host.send(result(await host.next(scan), await read()))
  const updated = await regular
  assert.equal(updated.snapshot.summary.totals.tokens, 5)
  assert.notEqual(updated.snapshotId, original.snapshotId)
  assert.deepEqual(await conditional, updated)
  assert.equal((await a.call("usage.get", retained)).unchanged, true)
  assert.equal(west.messages.filter(scan).length, 0)
  now = westExpiry
  const fallback = a.call("usage.get", retained)
  west.send({ ...await west.next(scan), type: "usage_snapshot", ok: false, code: "unsupported" })
  assert.equal((await fallback).stale, true)
})

test("a shared scan that finishes after midnight is already stale when it arrives", async t => {
  let now = Date.UTC(2027, 0, 1) - 1
  t.mock.method(Date, "now", () => now)
  const { host, a, b } = await setup(t)
  const yesterday = usageEmptySnapshot({ deviceId, now })
  yesterday.timezone = { id: "UTC", offsetMinutes: 0 }
  const former = a.call("usage.get", target)
  const pending = await host.next(scan)
  now++
  const joined = b.call("usage.get", target)
  await sync(b)
  host.send(result(pending, yesterday))
  const received = await former
  assert.equal(received.stale, true)
  assert.deepEqual(await joined, received)
  const next = a.call("usage.get", { ...target, ifSnapshotId: received.snapshotId })
  host.send(result(await host.next(scan), usageEmptySnapshot({ deviceId, now })))
  const current = await next
  assert.equal(current.stale, false)
  assert.notEqual(current.snapshotId, received.snapshotId)
})

test("each reader of a merged usage scan gets its own conditional decision on fallback", async t => {
  const { host, a, b } = await setup(t)
  const first = a.call("usage.get", target)
  const report = usage()
  host.send(result(await host.next(scan), report))
  const { snapshotId } = await first
  // An incomplete report cannot replace the offline copy.
  const partial = usage()
  partial.coverage.truncated = true
  const short = a.call("usage.get", force)
  host.send(result(await host.next(scan), partial))
  assert.notEqual((await short).snapshotId, snapshotId)
  const known = b.call("usage.get", { ...target, ifSnapshotId: snapshotId })
  const request = await host.next(scan)
  const fresh = a.call("usage.get", { ...force, ifSnapshotId: snapshotId })
  await sync(a)
  host.send({ ...request, type: "usage_snapshot", ok: false, code: "unsupported" })
  const [unchanged, full] = await Promise.all([known, fresh])
  assert.deepEqual(unchanged, { available: true, deviceId, snapshotId, receivedAt: full.receivedAt, unchanged: true, stale: true })
  assert.deepEqual(full.snapshot, report)
  assert.equal(full.snapshotId, snapshotId)
  assert.ok(full.stale)
  assert.deepEqual(host.messages.filter(scan), [])
})

test("a completed report with earlier activity supports conditional reads and survives offline restart", async t => {
  const local = dirs(t)
  const { host, a, close } = await setup(t, local)
  const history = path.join(local.root, "sessions")
  const folder = path.join(history, "--long-running--")
  fs.mkdirSync(folder, { recursive: true })
  const now = Date.UTC(2026, 9, 20, 12)
  const timestamp = i => new Date(now - i * 86400000).toISOString()
  const rows = [{ type: "session", id: "long", version: 3, cwd: local.root, timestamp: timestamp(400) }]
  for (let i = 400; i >= 0; i--) {
    rows.push({ type: "message", id: "msg-" + i, timestamp: timestamp(i), message: { role: "user", content: "example" } })
  }
  fs.writeFileSync(path.join(folder, "activity.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  const { snapshot } = await usageScanSnapshot({ deviceId, now, sessionRoot: history, useCache: false })
  const first = a.call("usage.get", target)
  host.send(result(await host.next(scan), snapshot))
  const received = await first
  assert.equal(received.snapshot.range.days, 400)
  assert.equal(received.snapshot.summary.totals.messagesUser, 30)
  assert.equal(received.snapshot.coverage.truncated, false)
  assert.equal(received.snapshot.range.hasEarlierDays, true)
  const same = await a.call("usage.get", { ...target, ifSnapshotId: received.snapshotId })
  assert.equal(same.unchanged, true)
  assert.equal(host.messages.some(scan), false)

  // A genuinely incomplete scan with the same date window is still partial.
  const partial = structuredClone(snapshot)
  partial.coverage.truncated = true
  partial.coverage.errors = 1
  const forced = a.call("usage.get", force)
  host.send(result(await host.next(scan), partial))
  assert.deepEqual((await forced).snapshot, partial)
  await close()
  const restarted = await openDataRelay({ accountsDir: local.accountsDir })
  local.defer(restarted.close)
  const later = await restarted.connect()
  const offline = await later.call("usage.get", target)
  assert.ok(offline.stale)
  assert.deepEqual(offline.snapshot, snapshot)
})
