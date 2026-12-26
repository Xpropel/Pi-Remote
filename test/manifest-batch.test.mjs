import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttachController } from "../deploy/attach.cjs"
import { batchPolicy, manifestBatch } from "../relay/manifestBatch.js"
import { openDataRelay } from "./helpers/data-relay.mjs"

const caps = ["session.batch", "session.resync", "session.preview"]
const row = id => ({ id, path: "/sessions/" + id + ".jsonl", updatedAt: 10, name: "Entry " + id })
const part = (index, changes = {}) => ({
  type: "session_manifest", deviceId: "pc", full: true, truncated: true, scope: "device", root: "/sessions", coverage: "flat",
  updatedAt: 50, sessions: [row("file" + index)], batch: { id: "1a".repeat(16), index, count: 3, total: 3 },
  ...changes,
})
const size = value => Buffer.byteLength(JSON.stringify(value))
async function barrier(source) {
  const pong = once(source.socket, "pong")
  source.socket.ping()
  await pong
}

async function setup(t, options, capabilities = caps) {
  const { relay, close, connect } = await openDataRelay(options)
  t.after(close)
  const source = await connect(capabilities, "local")
  source.send({ type: "device_register", device: { id: "pc", name: "Workstation", platform: process.platform } })
  await barrier(source)
  const index = relay.index
  const read = () => index.listSessions("admin", "pc", { limit: 1000 }).sessions.map(s => s.id).sort()
  const seed = sessions => {
    const result = index.applyManifest("admin", "pc", { sessions, updatedAt: 50 })
    assert.ok(result.ok)
  }
  return { relay, source, read, seed, connect }
}

test("a real attach scan with a small WebSocket budget is committed once, on the last complete part", async t => {
  const { relay, source, seed, read, connect } = await setup(t, { localMaxPayloadBytes: 2200 })
  assert.equal(source.auth.manifestBatch.pageBytes, 2200)
  const base = mkdtempSync(join(tmpdir(), "pi-manifest-scan-"))
  const profile = join(base, "agent"), root = join(profile, "sessions"), folder = join(root, "--project--")
  const ctl = new AttachController({
    deviceId: "pc", platform: process.platform, accountId: "admin", projects: [base], launcher: "hidden",
    env: { HOME: base, PI_CODING_AGENT_DIR: profile }, status: false, exitHome: base,
    attachFile: join(profile, "window.json"), writeOut() {},
  })
  t.after(() => { ctl.stopRescan(); rmSync(base, { recursive: true, force: true }) })
  mkdirSync(folder, { recursive: true })
  const ids = []
  for (let i = 0; i < 81; i++) {
    const id = "archive" + i
    ids.push(id)
    const messages = [
      { type: "session", id, version: 3, cwd: base },
      { type: "message", id: "first", parentId: null, message: { role: "user", content: "First message 你好 " + i } },
    ]
    writeFileSync(join(folder, "2026-12-01T10-04-02-017Z_" + id + ".jsonl"), messages.map(item => JSON.stringify(item)).join("\n") + "\n")
  }
  seed([{ ...row("obsolete"), path: join(folder, "gone.jsonl") }, { ...row("external"), path: join(base, "separate.jsonl") }])
  const frames = []
  ctl.authed = ctl.previewOnDemand = true
  ctl.manifestBatch = source.auth.manifestBatch
  ctl.ws = { readyState: 1, send(text) { frames.push(JSON.parse(text)) } }
  await ctl.publishLibrary()
  assert.ok(frames.length > 1)
  assert.ok(frames.every((f, i) => f.batch?.index === i && f.batch.total === ids.length && size(f) <= 2200))
  const marker = relay.index.sessionRevision("admin", "pc")
  for (const f of frames.slice(0, -1)) source.send(f)
  await barrier(source)
  assert.deepEqual(read(), ["external", "obsolete"])
  assert.equal(relay.index.sessionRevision("admin", "pc"), marker)
  source.send(frames.at(-1))
  await barrier(source)
  assert.deepEqual(read(), [...ids, "external"].sort())
  assert.equal(relay.index.getSession("admin", "pc", "obsolete").deleted, true)
  const viewer = await connect(["session.pages", "session.preview"])
  assert.equal((await viewer.query()).total, 82)
  assert.equal(relay.rooms.cleanup.pending.size, 0)
  frames.length = 0
  ctl.manifestBatch = { ...ctl.manifestBatch, maxParts: 2 }
  await ctl.publishLibrary()
  assert.ok(frames.length > 2 && frames.every(frame => frame.truncated && !frame.batch))
})

test("a missing page, interleaved edit and source disconnect cannot remove the old library", async t => {
  const { source, seed, read, relay } = await setup(t)
  seed([row("old")])
  source.send(part(0))
  source.send(part(2))
  await barrier(source)
  assert.deepEqual(read(), ["old"])
  source.send(part(0))
  await barrier(source)
  seed([row("intervening")]) // same timestamp, another producer
  source.send(part(1))
  source.send(part(2))
  await barrier(source)
  assert.deepEqual(read(), ["intervening", "old"])
  source.send(part(0))
  source.send(part(1))
  await barrier(source)
  source.socket.close()
  await once(source.socket, "close")
  assert.deepEqual(read(), ["intervening", "old"])
  assert.equal(relay.rooms.cleanup.pending.size, 0)
})

test("batch coverage and budget validation is fail-closed and releases every reserved byte", () => {
  const policy = batchPolicy({ _state: { caps: new Set(caps) } }, { localMaxPayloadBytes: 1000 })
  const budget = { bytes: 0 }
  const marker = Symbol()
  let failures = 0
  const collector = manifestBatch(budget, { failed: id => { assert.equal(id, "pc"); failures++ } })
  const accept = (value, allowed = policy) => collector.accept(value, size(value), allowed, () => marker)
  for (const [i, malformed] of [
    part(1, { coverage: undefined }), part(1, { coverage: "tree" }), part(1, { coverage: "unknown" }),
    part(2), part(1, { root: "/other" }), part(1, { updatedAt: 51 }), part(1, { full: false }),
    part(1, { sessions: [row("file0")] }), part(1, { removed: ["old"] }), part(1, { sessions: [null] }),
    part(1, { batch: { ...part(1).batch, total: 9 } }), part(1, { sessions: [{ ...row("x"), name: "x".repeat(1024) }] }),
    part(1, { resyncId: "too-early" }), part(1, { batch: { ...part(1).batch, count: 500 } }),
  ].entries()) {
    assert.equal(accept(part(0)), null)
    assert.ok(budget.bytes > 0)
    assert.equal(accept(malformed), null)
    assert.equal(failures, i + 1)
    assert.equal(budget.bytes, 0)
  }
  assert.equal(accept(part(0), null), null)
  assert.equal(budget.bytes, 0)
  accept(part(0))
  accept(part(1), { ...policy, maxBytes: size(part(0)) })
  assert.equal(budget.bytes, 0)
  accept(part(0))
  accept(part(1))
  const final = accept(part(2, { resyncId: "ab".repeat(16) }))
  assert.deepEqual(final.sessions, [row("file0"), row("file1"), row("file2")])
  assert.equal(final.truncated, false)
  assert.equal(final.resyncId, "ab".repeat(16))
  assert.equal(budget.bytes, 0)
  accept(part(0))
  collector.discard()
  assert.equal(budget.bytes, 0)
})

test("a malformed or ambiguous legacy scan never implies deletion and model changes invalidate the device library", async t => {
  const { seed, relay, read } = await setup(t)
  seed([row("exists")])
  const index = relay.index
  for (const sessions of [[null], [row("new"), row("new")], [{ id: " " }]]) {
    const result = index.applyManifest("admin", "pc", { sessions, updatedAt: 52, full: true }, 52, { root: "/sessions" })
    assert.ok(result.ok)
    assert.deepEqual(result.tombstoned, [])
    assert.ok(read().includes("exists"))
    assert.ok(!read().includes(" "))
  }
  const changed = index.applyManifest("admin", "pc", {
    sessions: [{ ...row("exists"), lastModel: { modelId: "updated-model" }, lastThinkingLevel: "medium" }],
    updatedAt: 53,
  })
  assert.equal(changed.libraryChanged, true)
  const countOnly = index.applyManifest("admin", "pc", { sessions: [{ ...row("exists"), messageCount: 12 }], updatedAt: 54 })
  assert.ok(!countOnly.libraryChanged)
})

test("a missing final page releases the budget and requests one fresh observation", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const policy = batchPolicy({ _state: { caps: new Set(caps) } }, { localMaxPayloadBytes: 4096 })
  const budget = { bytes: 0 }, retries = []
  const collector = manifestBatch(budget, { failed: id => retries.push(id) })
  const marker = Symbol()
  const accept = i => collector.accept(part(i), size(part(i)), policy, () => marker)
  accept(0)
  t.mock.timers.tick(4200)
  accept(1)
  t.mock.timers.tick(4200)
  assert.deepEqual(retries, [])
  assert.ok(budget.bytes > 0)
  t.mock.timers.tick(1100)
  assert.equal(budget.bytes, 0)
  assert.deepEqual(retries, ["pc"])
  accept(0)
  accept(1)
  assert.equal(accept(2).sessions.length, 3)
  t.mock.timers.tick(6000)
  assert.equal(retries.length, 1)
  assert.equal(budget.bytes, 0)
})

test("implicit removals are limited to the exact file depths the host observed", async t => {
  for (const [coverage, remaining] of [
    ["flat", ["deep", "keep", "project"]], ["tree", ["deep", "direct", "keep"]],
    ["both", ["deep", "keep"]], ["listed", ["deep", "direct", "keep", "project"]],
  ]) {
    const { seed, read, source } = await setup(t)
    seed([row("direct"), { ...row("project"), path: "/sessions/proj/chat.jsonl" },
      { ...row("deep"), path: "/sessions/else/deep/data.jsonl" }])
    const frame = { ...part(0), batch: undefined, truncated: false, sessions: [row("keep")], coverage }
    source.send(frame)
    await barrier(source)
    assert.deepEqual(read(), remaining, coverage)
  }
})

test("only the device's verified custom-project rows restore a previously removed file outside the primary root", async t => {
  const { source, read, relay, seed } = await setup(t)
  source.send({ type: "device_register", device: { id: "pc", name: "Workstation", platform: "linux", projects: ["/work/demo"] } })
  const rows = ["custom", "outside", "unverified", "incremental"].map(id => ({
    ...row(id), path: "/work/demo/history/" + id + ".jsonl", cwd: "/work/demo", projectFile: id !== "unverified",
  }))
  rows[1].path = "/work/other/history/outside.jsonl"
  seed(rows)
  relay.index.forgetSessions("admin", "pc", rows.map(r => r.id), 100)
  source.send({ type: "session_manifest", deviceId: "pc", scope: "device", updatedAt: 101,
    root: "/sessions", full: true, coverage: "listed", sessions: rows.slice(0, 3) })
  await barrier(source)
  assert.deepEqual(read(), ["custom"])
  source.send({ type: "session_manifest", deviceId: "pc", root: "/sessions", full: false, discovered: true,
    updatedAt: 102, sessions: rows.slice(-1) })
  await barrier(source)
  assert.deepEqual(read(), ["custom", "incremental"])
  assert.equal(relay.index.getSession("admin", "pc", "custom").clearedAt, 100)
})

test("negotiated scans without explicit coverage never infer deletion from a parent path", async t => {
  for (const extra of [
    { coverage: undefined }, { coverage: "anything" }, { coverage: "tree", truncated: "true" },
    { coverage: "tree", truncated: true, removed: ["old"] }, { coverage: undefined, removed: ["old"] },
  ]) {
    const { seed, read, source } = await setup(t)
    seed([row("old"), { ...row("nested"), path: "/sessions/group/old.jsonl" }])
    source.send({ ...part(0), sessions: [row("fresh")], batch: undefined, truncated: false, ...extra })
    await barrier(source)
    assert.deepEqual(read(), ["fresh", "nested", "old"])
  }
  const { seed, read, source } = await setup(t)
  seed([row("old"), { ...row("deep"), path: "/sessions/outside/sub/old.jsonl" }])
  for (const i of [0, 1, 2]) source.send(part(i, { coverage: undefined }))
  await barrier(source)
  assert.deepEqual(read(), ["deep", "old"])
})

test("a legacy complete attach scan retains its original root contract", async t => {
  const { seed, read, source } = await setup(t, {}, ["session.resync"])
  assert.equal(source.auth.manifestBatch, undefined)
  seed([row("old"), { ...row("outside"), path: "/other/session.jsonl" }])
  source.send({ ...part(0), batch: undefined, coverage: undefined, truncated: false })
  await barrier(source)
  assert.deepEqual(read(), ["file0", "outside"])
})
