import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AttachController } from "../deploy/attach.cjs"
import { page, publisher, observation as row } from "./helpers/catalog.cjs"
import { authenticate } from "../deploy/lib/attach-library.cjs"
import { batchPolicy, manifestBatch, SHARED_BYTES, IDLE_MS } from "../relay/manifestBatch.js"
import { openDataRelay } from "./helpers/data-relay.mjs"

const caps = ["session.batch", "session.resync", "session.preview"]
const part = (generation, index, changes = {}) => page(generation, 1, ["file" + index], {
  updatedAt: 50, full: true, batch: { id: "1a".repeat(16), index, count: 3, total: 3 },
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
  source.send({ type: "device_register", device: { sessionAccess: "all", id: "pc", name: "Workstation", platform: process.platform } })
  await barrier(source)
  const index = relay.index
  const read = () => index.listSessions("admin", "pc", { limit: 1000 }).sessions.map(s => s.id).sort()
  const seed = sessions => {
    const result = index.applyManifest("admin", "pc", { sessions, updatedAt: 50 })
    assert.ok(result.ok)
  }
  const write = publisher(source)
  const sendPart = (i, changes) => source.send(part(source.auth.manifestBatch.generation, i, changes))
  return { relay, source, read, seed, connect, write, sendPart }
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
  ctl.authed = true
  assert.ok(authenticate(ctl, source.auth))
  let release
  const sent = new Promise(resolve => { release = resolve })
  ctl.ws = { bufferedAmount: 0, readyState: 1, send(text) {
    const frame = JSON.parse(text)
    frames.push(frame)
    if (frame.batch.index + 1 === frame.batch.count) release()
    else source.send(frame)
  } }
  const marker = relay.index.sessionRevision("admin", "pc")
  const pending = ctl.publishLibrary()
  await Promise.race([sent, pending.then(() => assert.fail("the scan ended before a receipt"))])
  assert.ok(frames.length > 1)
  assert.ok(frames.every((f, i) => f.batch?.index === i && f.batch.total === ids.length && size(f) <= 2200))
  await barrier(source)
  assert.equal(ctl.publishedSessions.size, 0)
  assert.deepEqual(read(), ["external", "obsolete"])
  assert.equal(relay.index.sessionRevision("admin", "pc"), marker)
  const last = frames.at(-1)
  source.send(last)
  const ack = await source.next(m => m.type === "session_manifest_applied")
  assert.ok(ack.ok, ack.code)
  ctl.handleMessage(ack)
  await pending
  assert.equal(ctl.publishedSessions.size, 81)
  assert.deepEqual(read(), [...ids, "external"].sort())
  assert.equal(relay.index.getSession("admin", "pc", "obsolete").deleted, true)
  const viewer = await connect()
  assert.equal((await viewer.call("sessions.list", { deviceId: "pc" })).total, 82)
  assert.equal(relay.rooms.cleanup.pending.size, 0)
  const committed = relay.index.sessionRevision("admin", "pc")
  source.send(last)
  assert.deepEqual(await source.next(m => m.type === "session_manifest_applied"), ack)
  assert.equal(relay.index.sessionRevision("admin", "pc"), committed)
  frames.length = 0
  ctl.manifestBatch = { ...ctl.manifestBatch, maxParts: 2 }
  ctl.ws.send = text => { frames.push(JSON.parse(text)); source.socket.send(text) }
  source.socket.on("message", raw => {
    const frame = JSON.parse(raw.toString())
    if (frame.type === "session_manifest_applied") ctl.handleMessage(frame)
  })
  await ctl.publishLibrary()
  assert.ok(frames.length > 2 && frames.every((frame, i) =>
    frame.truncated && frame.batch.count === 1 && frame.sequence === i + 2))
  assert.deepEqual(read(), [...ids, "external"].sort())
})

test("a missing page, interleaved deletion and source disconnect cannot remove other rows", async t => {
  const { source, seed, read, relay, sendPart } = await setup(t)
  seed([row("old"), row("retired")])
  const reason = async () => (await source.next(m => m.type === "session_manifest_applied")).code
  sendPart(0)
  sendPart(2)
  assert.equal(await reason(), "batch_mismatch")
  assert.deepEqual(read(), ["old", "retired"])
  sendPart(0)
  await barrier(source)
  assert.ok(relay.index.forgetSession("admin", "pc", "retired"))
  sendPart(1)
  sendPart(2)
  assert.equal(await reason(), "stale_revision")
  assert.deepEqual(read(), ["old"])
  sendPart(0)
  sendPart(1)
  await barrier(source)
  source.socket.close()
  await once(source.socket, "close")
  assert.deepEqual(read(), ["old"])
  assert.equal(relay.rooms.cleanup.pending.size, 0)
})

function fixture() {
  const policy = batchPolicy({ localMaxPayloadBytes: 1000 })
  const budget = { bytes: 0 }, receipts = [], committed = []
  const marker = Symbol()
  const collector = manifestBatch(budget, policy, receipt => receipts.push(receipt))
  const make = (i, options) => part(policy.generation, i, options)
  const apply = input => { committed.push(input); return { ok: true } }
  const accept = (value, commit = apply) => collector.accept(value, size(value), () => marker, commit)
  return { policy, budget, receipts, committed, accept, make, collector }
}

test("batch coverage, identity and budget validation releases every reserved byte", () => {
  const { budget, policy, receipts, committed, accept, make, collector } = fixture()
  for (const [i, malformed] of [
    make(1, { coverage: undefined }), make(1, { coverage: "tree" }), make(1, { coverage: "unknown" }),
    make(2), make(1, { root: "/other" }), make(1, { updatedAt: 51 }), make(1, { full: false }),
    make(1, { sessions: [row("file0")] }), make(1, { removed: ["old"] }), make(1, { sessions: [null] }),
    make(1, { batch: { ...make(1).batch, total: 9 } }), make(1, { sessions: [{ ...row("x"), name: "x".repeat(1024) }] }),
    make(1, { resyncId: "ab".repeat(16) }), make(1, { batch: { ...make(1).batch, count: 500 } }),
    make(1, { deviceId: "other" }), make(1, { root: "\0" }), make(1, { generation: "a".repeat(32) }),
    make(1, { sequence: 2 }), make(1, { truncated: true }), make(1, { extra: 1 }),
    make(1, { sessions: [row({ id: "x", firstMessage: "plaintext", firstMessageEnc: { enc: 1, ct: "hidden" } })] }),
    make(1, { sessions: [row({ id: "x", fileRevision: "bad value" })] }),
  ].entries()) {
    assert.equal(accept(make(0)), false)
    assert.ok(budget.bytes > 0)
    assert.equal(accept(malformed), false)
    assert.equal(receipts.length, i + 1)
    assert.equal(receipts.at(-1).ok, false)
    assert.equal(budget.bytes, 0)
    assert.equal(committed.length, 0)
  }
  const limit = policy.maxBytes
  policy.maxBytes = size(make(0))
  accept(make(0))
  accept(make(1))
  assert.equal(receipts.at(-1).code, "payload_too_large")
  assert.equal(budget.bytes, 0)
  policy.maxBytes = limit
  budget.bytes = SHARED_BYTES - size(make(0))
  accept(make(0))
  assert.equal(budget.bytes, SHARED_BYTES)
  accept(make(1))
  assert.equal(receipts.at(-1).code, "busy")
  assert.equal(budget.bytes, SHARED_BYTES - size(make(0)))
  budget.bytes = 0
  accept(make(0))
  collector.discard()
  assert.equal(budget.bytes, 0)
  accept(make(0))
  accept(make(1))
  assert.ok(accept(make(2, { resyncId: "ab".repeat(16) })))
  assert.deepEqual(committed[0].sessions, ["file0", "file1", "file2"].map(row))
  assert.equal(committed[0].resyncId, "ab".repeat(16))
  assert.equal(budget.bytes, 0)
})

test("a stalled upload releases reserved bytes and permits the same sequence to be rescanned", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { receipts, budget, accept, make } = fixture()
  accept(make(0))
  t.mock.timers.tick(IDLE_MS - 1)
  accept(make(1))
  t.mock.timers.tick(IDLE_MS - 1)
  assert.deepEqual(receipts, [])
  assert.ok(budget.bytes > 0)
  t.mock.timers.tick(1)
  assert.equal(budget.bytes, 0)
  assert.equal(receipts[0].code, "batch_expired")
  accept(make(0))
  accept(make(1))
  assert.ok(accept(make(2)))
  t.mock.timers.tick(IDLE_MS * 2)
  assert.equal(receipts.length, 2)
  assert.equal(budget.bytes, 0)
})

test("a failed transaction does not advance sequence and a replay cannot repeat a committed operation", () => {
  const { receipts, policy, committed, accept } = fixture()
  const first = page(policy.generation, 1, ["one"])
  assert.equal(accept(first, () => ({ ok: false, reason: "cleanup_unavailable" })), false)
  assert.equal(receipts.at(-1).code, "cleanup_unavailable")
  assert.throws(() => accept(first, () => { throw new Error("disk") }), /disk/)
  assert.equal(receipts.at(-1).code, "write_failed")
  assert.ok(accept(first))
  const receipt = receipts.at(-1)
  assert.ok(accept(structuredClone(first)))
  assert.deepEqual(receipts.at(-1), receipt)
  assert.equal(accept({ ...first, sessions: [row("another")] }), false)
  assert.equal(receipts.at(-1).code, "batch_mismatch")
  assert.equal(accept(page(policy.generation, 1, ["different"])), false)
  assert.equal(receipts.at(-1).code, "out_of_order")
  assert.equal(accept(page(policy.generation, 3, ["three"])), false)
  assert.equal(accept(page("0".repeat(32), 2, ["two"])), false)
  assert.equal(receipts.at(-1).code, "wrong_generation")
  assert.ok(accept(page(policy.generation, 2, [], { removed: ["one"] })))
  assert.equal(accept(first), false)
  assert.equal(committed.length, 2)
})

test("implicit removals are limited to the exact scopes the computer observed", async t => {
  for (const [coverage, remaining] of [
    ["flat", ["deep", "keep", "project"]], ["tree", ["deep", "direct", "keep"]],
    ["both", ["deep", "keep"]], ["listed", ["deep", "direct", "keep", "project"]],
  ]) {
    const { seed, read, write } = await setup(t)
    seed([row("direct"), { ...row("project"), path: "/sessions/proj/chat.jsonl" },
      { ...row("deep"), path: "/sessions/else/deep/data.jsonl" }])
    await write.publish(["keep"], { full: true, coverage })
    assert.deepEqual(read(), remaining, coverage)
  }
})

test("single-page observations require explicit coverage, revision and deletion evidence", async t => {
  const { seed, read, write, source } = await setup(t, {}, [])
  seed([row("old"), { ...row("nested"), path: "/sessions/group/old.jsonl" }])
  source.send(write.make([], { batch: undefined, full: true }))
  await barrier(source)
  assert.deepEqual(read(), ["nested", "old"])
  for (const extra of [
    { coverage: undefined }, { coverage: "anything" }, { coverage: "tree", truncated: "true" },
    { truncated: true, removed: ["old"] }, { removed: ["old"] }, { sessions: [{}] },
    { sessions: [{ ...row("new"), fileRevision: undefined }] }, { full: false, truncated: true },
    { sessions: [null] }, { sessions: [row("new"), row("new")] }, { sessions: [{ id: " " }] },
  ]) {
    assert.equal((await write.submit(write.make(["fresh"], { full: true, ...extra }))).ok, false)
    assert.deepEqual(read(), ["nested", "old"])
  }
  for (const removed of [[], ["old", "old"], Array(201).fill("old"), [".."]]) {
    assert.equal((await write.submit(write.make([], { removed }))).ok, false)
  }
  await write.publish(["fresh"], { full: true, truncated: true })
  assert.deepEqual(read(), ["fresh", "nested", "old"])
  await write.publish([], { full: true })
  assert.deepEqual(read(), ["nested"])
})

test("only verified custom-project rows restore a removed file outside the primary root", async t => {
  const { source, read, relay, seed, write } = await setup(t)
  source.send({ type: "device_register", device: { sessionAccess: "all", id: "pc", name: "Workstation", platform: "linux", projects: ["/work/demo"] } })
  const rows = ["custom", "outside", "unverified", "incremental"].map(id => ({
    ...row(id), path: "/work/demo/history/" + id + ".jsonl", cwd: "/work/demo", ...(id !== "unverified" && { projectFile: true }),
  }))
  rows[1].path = "/work/other/history/outside.jsonl"
  seed(rows)
  relay.index.forgetSessions("admin", "pc", rows.map(r => r.id), 100)
  // Mixing an out-of-scope restoration with a verified row must reject
  // the whole transaction. A receipt can never confirm a partial import.
  for (const denied of rows.slice(1, 3)) {
    const receipt = await write.submit(write.make([rows[0], denied], { full: true, coverage: "listed" }))
    assert.equal(receipt.code, "restore_unavailable")
    assert.deepEqual(read(), [])
  }
  await write.publish([rows[0]], { full: true, coverage: "listed" })
  assert.deepEqual(read(), ["custom"])
  await write.publish(rows.slice(-1), { coverage: "listed" })
  assert.deepEqual(read(), ["custom", "incremental"])
  assert.equal(relay.index.getSession("admin", "pc", "custom").clearedAt, 100)
})
