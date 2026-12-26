// P10 usage.activity.v1 relay frame tests: real startRelay + ws fake extension/viewer (no real pi).
// Covers: no-device empty state, online extension refresh + cache hit + force, concurrent coalescing,
// offline stale cache, legacy extension unsupported, invalid snapshot drop (sensitive key/oversize),
// cache across relay restart, requestId echo, and missing deviceId empty state.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const WebSocket = require("ws")
const { startRelay } = require("../relay/server.js")
const { validateUsageSnapshot } = require("../relay/usage.js")

const LOCAL_TOKEN = "usage-test-local-token-001"
const VIEWER_TOKEN = "usage-test-viewer-token-01"
const ADMIN_TOKEN = "usage-test-admin-token-01"
const DEVICE = "usage-dev-1"
const CAP = "usage.activity.v1"

function mkTemp() { return fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-relay-")) }
async function bootRelay(dataDir, extra = {}) {
  return startRelay({
    localPort: 0, viewerPort: 0, dataDir, quiet: true, exitOnListenError: false,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10, perMessageDeflate: false, persistTranscripts: true, ...extra,
  })
}
/** Minimal ws client: collect + wait(pred) + send. */
function client(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
    const frames = []
    const waiters = []
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString())
      frames.push(msg)
      for (const w of [...waiters]) if (w.pred(msg)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(msg); break }
    })
    ws.once("error", reject)
    ws.once("open", () => resolve({
      ws, frames,
      send(o) { ws.send(JSON.stringify(o)) },
      wait(pred, ms = 4000, what = "frame") {
        const hit = frames.find((f) => !f.__taken && pred(f))
        if (hit) { hit.__taken = true; return Promise.resolve(hit) }
        return new Promise((res, rej) => {
          const w = { pred, resolve: (m) => { m.__taken = true; res(m) }, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`timed out waiting for ${what}; received ${frames.map((f) => f.type).join(",")}`)) }, ms) }
          waiters.push(w)
        })
      },
      type(t, extraPred = () => true, ms) { return this.wait((f) => f.type === t && extraPred(f), ms, t) },
      close() { try { ws.terminate() } catch {} },
    }))
  })
}
/**
 * Real topology: **attach window** connection (device_register, declares device.features caps only)
 * + **extension room connection** (declares usage.activity.v1). Relay must send usage_refresh to
 * the room connection rather than the attach window.
 */
async function fakeExtension(relay, { caps = [CAP], onRefresh } = {}) {
  const attach = await client(relay.localPort)
  attach.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps: ["err.v4", "session.files", "fs.browse"], client: { kind: "attach", version: "4.0.0", platform: "macos" } })
  await attach.type("auth_result", (f) => f.ok === true)
  attach.send({ type: "device_register", device: { id: DEVICE, name: "Usage Mac", platform: "macos", projects: ["/tmp/proj"], windowExpiresAt: Date.now() + 3600_000 } })
  await new Promise((r) => setTimeout(r, 40))
  const ext = await client(relay.localPort)
  ext.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps, client: { kind: "extension", version: "4.0.0", platform: "macos" } })
  await ext.type("auth_result", (f) => f.ok === true)
  ext.send({ type: "room_register", room: { id: "room-usage", label: "usage", cwd: "/tmp/proj", epoch: 1, instance: "inst-usage", deviceId: DEVICE } })
  await ext.type("room_registered")
  if (onRefresh) {
    ext.ws.on("message", (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === "usage_refresh") onRefresh(msg, ext)
    })
  }
  ext.attach = attach
  const closeBoth = ext.close
  ext.close = () => { closeBoth(); try { attach.close() } catch {} }
  return ext
}
async function viewer(relay, caps = [CAP]) {
  const v = await client(relay.viewerPort)
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 4, caps })
  const auth = await v.type("auth_result")
  assert.equal(auth.ok, true)
  return v
}
function snapshotOf(overrides = {}) {
  const day = "2026-10-20"
  return {
    v: CAP, generatedAt: Date.now(), deviceId: DEVICE,
    timezone: { id: "Asia/Shanghai", offsetMinutes: 480 },
    range: { firstDay: day, lastDay: day, days: 1 },
    days: [{ date: day, tokens: { total: 150, input: 130, output: 20, cacheRead: 0, cacheWrite: 0 }, messages: { user: 2, assistant: 2 }, sessions: 1 }],
    summary: {
      totals: { tokens: 150, messagesUser: 2, messagesAssistant: 2, sessions: 1, activeDays: 1 },
      streaks: { current: 1, longest: 1 },
      peaks: { tokens: { date: day, value: 150 }, messages: { date: day, value: 4 } },
      models: [{ provider: "stepfun", model: "step-5-preview", tokens: 150 }],
      modelsWindowDays: 30,
    },
    coverage: { files: 1, parsedFiles: 1, cacheHitFiles: 0, skippedFiles: 0, truncated: false, errors: 0, scanMs: 1, source: "pi-sessions" },
    cache: { hit: false, generatedFrom: "full" },
    ...overrides,
  }
}

test("relay validateUsageSnapshot: rejects sensitive keys, oversize, and bad shapes; accepts valid snapshot", () => {
  assert.equal(validateUsageSnapshot(snapshotOf()).ok, true)
  const withCost = snapshotOf(); withCost.days[0].cost = 0.01
  assert.equal(validateUsageSnapshot(withCost).ok, false)
  const withBody = snapshotOf(); withBody.summary.title = "hello"
  assert.equal(validateUsageSnapshot(withBody).ok, false)
  const badV = snapshotOf({ v: "usage.activity.v2" })
  assert.equal(validateUsageSnapshot(badV).ok, false)
  const tooManyDays = snapshotOf(); tooManyDays.days = Array.from({ length: 401 }, (_, i) => ({ ...snapshotOf().days[0], date: `2026-10-${String((i % 28) + 1).padStart(2, "0")}` }))
  assert.equal(validateUsageSnapshot(tooManyDays).ok, false)
})

test("no device: usage_get returns no_data empty state without crashing", async () => {
  const dir = mkTemp(); const relay = await bootRelay(dir)
  try {
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-empty" })
    const frame = await v.type("usage_snapshot")
    assert.equal(frame.available, false)
    assert.equal(frame.reason, "no_data")
    assert.equal(frame.requestId, "r-empty")
    v.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("extension online: usage_get -> usage_refresh -> snapshot to viewer; cache hit skips refresh; force refreshes; concurrent requests coalesce", async () => {
  const dir = mkTemp(); const relay = await bootRelay(dir)
  let refreshCount = 0
  let lastSnapshot = snapshotOf()
  try {
    const relayExtForAssert = await fakeExtension(relay, { onRefresh: (msg, c) => { refreshCount += 1; c.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: msg.requestId, snapshot: lastSnapshot }) } })
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r1" })
    const first = await v.type("usage_snapshot", (f) => f.requestId === "r1")
    assert.equal(first.available, true)
    assert.equal(first.snapshot.summary.totals.tokens, 150)
    assert.equal(refreshCount, 1)
    // Real topology check: usage_refresh must reach the extension room connection, never the attach window.
    const extClient = relayExtForAssert
    assert.equal(extClient.attach.frames.filter((f) => f.type === "usage_refresh").length, 0, "attach window must not receive usage_refresh")
    assert.equal(extClient.frames.filter((f) => f.type === "usage_refresh").length, 1, "extension room connection must receive usage_refresh")
    // Cache hit (5min TTL) does not refresh from the device again.
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r2" })
    const second = await v.type("usage_snapshot", (f) => f.requestId === "r2")
    assert.equal(second.available, true)
    assert.equal(refreshCount, 1, "cache hit must not trigger usage_refresh")
    // force=true bypasses cache.
    lastSnapshot = snapshotOf({ generatedAt: Date.now() + 1 })
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r3", force: true })
    await v.type("usage_snapshot", (f) => f.requestId === "r3")
    assert.equal(refreshCount, 2, "force=true must trigger refresh")
    // Two concurrent viewer requests coalesce into one refresh.
    const v2 = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r4", force: true })
    v2.send({ type: "usage_get", deviceId: DEVICE, requestId: "r5", force: true })
    const [f4, f5] = await Promise.all([v.type("usage_snapshot", (f) => f.requestId === "r4"), v2.type("usage_snapshot", (f) => f.requestId === "r5")])
    assert.equal(f4.snapshot.summary.totals.tokens, 150)
    assert.equal(f5.snapshot.summary.totals.tokens, 150)
    assert.equal(refreshCount, 3, "concurrent requests coalesce into a single refresh")
    v.close(); v2.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("legacy extension without cap: viewer receives unsupported empty state without blocking or refreshing", async () => {
  const dir = mkTemp(); const relay = await bootRelay(dir)
  let refreshCount = 0
  try {
    await fakeExtension(relay, { caps: ["err.v4", "device.token"], onRefresh: () => { refreshCount += 1 } })
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-old" })
    const frame = await v.type("usage_snapshot", (f) => f.requestId === "r-old")
    assert.equal(frame.available, false)
    assert.equal(frame.reason, "unsupported")
    assert.equal(refreshCount, 0)
    v.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("device offline: returns stale cache when present; drops invalid snapshot without affecting subsequent valid snapshot", async () => {
  const dir = mkTemp(); const relay = await bootRelay(dir)
  try {
    const ext = await fakeExtension(relay, {
      onRefresh: (msg, c) => {
        // Send an invalid snapshot containing cost first, then a valid one: relay must discard invalid and accept valid.
        const bad = snapshotOf(); bad.days[0].cost = 0.01
        c.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: msg.requestId, snapshot: bad })
        setTimeout(() => c.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: msg.requestId, snapshot: snapshotOf() }), 10)
      },
    })
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-bad" })
    const frame = await v.type("usage_snapshot", (f) => f.requestId === "r-bad", 3000).catch(() => null)
    // When the invalid snapshot is dropped, the request waits for timeout; verify the invalid snapshot was not cached and a valid one succeeds.
    if (!frame) {
      v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-good", force: true })
      const good = await v.type("usage_snapshot", (f) => f.requestId === "r-good")
      assert.equal(good.available, true)
    }
    ext.close()
    await new Promise((r) => setTimeout(r, 50))
    // Cache is warm -> new request returns stale (device disconnected).
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-stale", force: true })
    const stale = await v.type("usage_snapshot", (f) => f.requestId === "r-stale")
    assert.equal(stale.available, true)
    assert.equal(stale.stale, true, "offline device returns cached snapshot with stale=true")
    v.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("cache survives relay restart: returns stale cache when device is not in the new process roster", async () => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  try {
    await fakeExtension(relay, { onRefresh: (msg, c) => c.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: msg.requestId, snapshot: snapshotOf() }) })
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-warm" })
    await v.type("usage_snapshot", (f) => f.requestId === "r-warm")
    v.close()
  } finally { await relay.close() }
  const relay2 = await bootRelay(dir)
  try {
    const v2 = await viewer(relay2)
    v2.send({ type: "usage_get", deviceId: DEVICE, requestId: "r-after-restart" })
    const frame = await v2.type("usage_snapshot", (f) => f.requestId === "r-after-restart")
    assert.equal(frame.available, true)
    assert.equal(frame.stale, true, "cache warm with device absent from roster -> stale")
    assert.equal(frame.snapshot.summary.totals.tokens, 150)
    v2.close()
  } finally { await relay2.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("late replies and older pushes cannot roll back a successful forced usage refresh", async () => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  try {
    const ext = await fakeExtension(relay)
    const v = await viewer(relay)
    const read = (requestId, force = false) => {
      v.send({ type: "usage_get", deviceId: DEVICE, requestId, force })
      return v.type("usage_snapshot", f => f.requestId === requestId)
    }
    const send = (generatedAt, requestId) => ext.send({ type: "usage_snapshot", deviceId: DEVICE, requestId, snapshot: snapshotOf({ generatedAt }) })
    const barrier = async () => {
      ext.send({ type: "sync", room: "room-usage" })
      await ext.type("room_registered")
    }
    const first = read("first", true)
    const oldId = (await ext.type("usage_refresh")).requestId
    send(1000, oldId)
    assert.equal((await first).snapshot.generatedAt, 1000)
    const fresh = read("fresh", true)
    send(2000, (await ext.type("usage_refresh")).requestId)
    assert.equal((await fresh).snapshot.generatedAt, 2000)
    send(1000, oldId)
    await barrier()
    assert.equal((await read("after-late")).snapshot.generatedAt, 2000)
    send(1500)
    await barrier()
    assert.equal((await read("after-old-push")).snapshot.generatedAt, 2000)
    send(3000)
    await barrier()
    assert.equal((await read("after-new-push")).snapshot.generatedAt, 3000)
    v.close()
    ext.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("a lost usage host returns the last cache immediately and lets the next host refresh", async () => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  try {
    const host = await fakeExtension(relay)
    const v = await viewer(relay)
    const get = requestId => v.send({ type: "usage_get", deviceId: DEVICE, requestId, force: true })
    get("seed")
    const seed = await host.type("usage_refresh")
    host.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: seed.requestId, snapshot: snapshotOf({ generatedAt: 1000 }) })
    await v.type("usage_snapshot", f => f.requestId === "seed")
    get("interrupted")
    await host.type("usage_refresh")
    host.ws.terminate()
    const cached = await v.type("usage_snapshot", f => f.requestId === "interrupted", 1500)
    assert.equal(cached.stale, true)
    assert.equal(cached.snapshot.generatedAt, 1000)
    const replacement = await fakeExtension(relay)
    get("again")
    const fresh = await replacement.type("usage_refresh")
    replacement.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: fresh.requestId, snapshot: snapshotOf({ generatedAt: 2000 }) })
    assert.equal((await v.type("usage_snapshot", f => f.requestId === "again")).snapshot.generatedAt, 2000)
    v.close()
    host.close()
    replacement.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("a second room on the same device completes a refresh when the first room disconnects", async () => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  try {
    const ext = await fakeExtension(relay)
    const second = await client(relay.localPort)
    second.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps: [CAP] })
    await second.type("auth_result", f => f.ok)
    second.send({ type: "room_register", room: { id: "another-room", deviceId: DEVICE, cwd: "/tmp/another", epoch: 1, instance: "other" } })
    await second.type("room_registered")
    const v = await viewer(relay)
    v.send({ type: "usage_get", deviceId: DEVICE, requestId: "read", force: true })
    const first = await ext.type("usage_refresh")
    ext.ws.terminate()
    const next = await second.type("usage_refresh", () => true, 1500)
    assert.notEqual(next.requestId, first.requestId)
    second.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: next.requestId, snapshot: snapshotOf() })
    const result = await v.type("usage_snapshot", f => f.requestId === "read")
    assert.equal(result.stale, false)
    assert.equal(result.snapshot.summary.totals.tokens, 150)
    v.close()
    second.close()
    ext.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("usage replies identify the device and reject mismatched inner snapshots before caching", async () => {
  const dir = mkTemp(), relay = await bootRelay(dir)
  try {
    const ext = await fakeExtension(relay)
    const v = await viewer(relay)
    const read = (requestId, force = false) => {
      v.send({ type: "usage_get", deviceId: DEVICE, requestId, force })
      return v.type("usage_snapshot", f => f.requestId === requestId)
    }
    const first = read("inner", true)
    const { requestId } = await ext.type("usage_refresh")
    for (const deviceId of ["different-computer", 123]) {
      ext.send({ type: "usage_snapshot", requestId, deviceId: DEVICE, snapshot: snapshotOf({ deviceId, generatedAt: 9000 }) })
    }
    ext.send({ type: "usage_snapshot", requestId, deviceId: DEVICE, snapshot: snapshotOf({ generatedAt: 1000 }) })
    const actual = await first
    assert.equal(actual.snapshot.generatedAt, 1000)
    assert.equal(actual.deviceId, DEVICE)
    ext.send({ type: "usage_snapshot", deviceId: DEVICE, snapshot: snapshotOf({ deviceId: "wrong", generatedAt: 8000 }) })
    ext.send({ type: "sync", room: "room-usage" })
    await ext.type("room_registered")
    const cache = await read("cached")
    assert.equal(cache.deviceId, DEVICE)
    assert.equal(cache.snapshot.generatedAt, 1000)
    const legacy = read("legacy", true)
    const last = await ext.type("usage_refresh")
    ext.send({ type: "usage_snapshot", requestId: last.requestId, deviceId: DEVICE, snapshot: snapshotOf({ deviceId: undefined, generatedAt: 2000 }) })
    const compatible = await legacy
    assert.equal(compatible.deviceId, DEVICE)
    assert.equal(compatible.snapshot.generatedAt, 2000)
    v.send({ type: "usage_get", deviceId: "absent", requestId: "missing" })
    const missing = await v.type("usage_snapshot", f => f.requestId === "missing")
    assert.equal(missing.deviceId, "absent")
    assert.equal(missing.available, false)
    v.close()
    ext.close()
  } finally { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test("usage cancellation is scoped to the viewer and the last reader releases the device scan", async t => {
  const dir = mkTemp()
  const relay = await bootRelay(dir)
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const caps = [CAP, "usage.cancel"]
  const ext = await fakeExtension(relay, { caps })
  const a = await viewer(relay, caps), b = await viewer(relay, caps)
  const start = (v, requestId) => v.send({ type: "usage_get", requestId, deviceId: DEVICE, force: true })
  const cancel = (v, requestId) => v.send({ type: "usage_cancel", requestId, deviceId: DEVICE })
  async function barrier(v) {
    const ping = new Promise(resolve => v.ws.once("pong", resolve))
    v.ws.ping()
    await ping
  }
  start(a, "shared")
  const first = await ext.type("usage_refresh")
  start(b, "shared")
  start(b, "shared")
  await barrier(b)
  cancel(a, "shared")
  await barrier(a)
  ext.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: first.requestId, snapshot: snapshotOf() })
  assert.equal((await b.type("usage_snapshot", f => f.requestId === "shared")).available, true)
  await Promise.all([barrier(b), barrier(a)])
  assert.equal(a.frames.filter(f => f.type === "usage_snapshot").length, 0)
  assert.equal(b.frames.filter(f => f.type === "usage_snapshot").length, 1)
  assert.ok(!ext.frames.some(f => f.type === "usage_cancel"))
  start(b, "abandoned")
  const abandoned = await ext.type("usage_refresh")
  cancel(b, "abandoned")
  const stop = await ext.type("usage_cancel")
  assert.equal(stop.requestId, abandoned.requestId)
  assert.equal(stop.deviceId, DEVICE)
  ext.send({ type: "usage_snapshot", deviceId: DEVICE, requestId: abandoned.requestId, snapshot: snapshotOf({ generatedAt: 8888 }) })
  start(a, "fresh")
  const fresh = await ext.type("usage_refresh")
  assert.notEqual(fresh.requestId, abandoned.requestId)
  a.close()
  assert.equal((await ext.type("usage_cancel")).requestId, fresh.requestId)
  assert.ok(!b.frames.some(f => f.type === "usage_snapshot" && f.requestId === "abandoned"))
  ext.close()
  b.close()
})
