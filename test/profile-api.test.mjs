import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { respond } from "../deploy/lib/attach-profile.cjs"
import {
  isMutationFrame, isMutationResult, isProfileData, isProfileUpdate, isUpdateFrame,
} from "../protocol/personal.mts"

function home(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-profile-v5-"))
  const cleanups = []
  t.after(async () => {
    while (cleanups.length) await cleanups.pop()()
    rmSync(root, { recursive: true, force: true })
  })
  const agent = join(root, "agent"), workspace = join(root, "workspace"), accountsDir = join(root, "accounts")
  for (const dir of [agent, workspace]) mkdirSync(dir)
  const file = join(agent, "settings.json"), project = join(workspace, ".pi", "settings.json")
  writeFileSync(file, JSON.stringify({ steeringMode: "one-at-a-time", privateExtension: { token: "hidden-example" } }))
  return { agent, workspace, accountsDir, file, project, defer: fn => cleanups.push(fn) }
}

async function ready(t, dirs, options = {}, handle = true) {
  const { accountsDir, agent, workspace } = dirs
  const harness = await openDataRelay({ accountsDir, ...options })
  dirs.defer(harness.close)
  const computer = await harness.connect([], "local")
  const target = { deviceId: "desk" }
  const ctl = {
    ...target, authed: true, platform: process.platform, projects: [workspace], onlineRooms: [],
    configAgentDir: () => agent, runtimeEnv: () => ({}), activeSessionCount: () => 0,
    refreshLauncher() {}, send: computer.send,
  }
  const requests = []
  computer.socket.on("message", raw => {
    const frame = JSON.parse(raw)
    if (!["profile_read", "profile_update"].includes(frame.type)) return
    requests.push(frame)
    if (handle) respond(ctl, frame)
  })
  computer.send({ type: "device_register", device: {
    sessionAccess: "all",
    id: target.deviceId, name: "Private computer", platform: process.platform, projects: ctl.projects,
  } })
  await computer.next()
  const a = await harness.connect(), b = await harness.connect()
  return { ...harness, computer, ctl, requests, target, a, b }
}

test("real computer settings are available without a room, with scoped edits and peer invalidation", async t => {
  const dirs = home(t)
  const { workspace, file, project } = dirs
  const { target, requests, a, b, relay } = await ready(t, dirs)
  assert.equal(relay.rooms.map.size, 0)
  const defaults = await a.call("profile.read", target)
  const local = await b.call("profile.read", { ...target, workspace })
  assert.ok(isProfileData(defaults) && isProfileData(local))
  assert.equal(defaults.workspace, null)
  assert.equal(defaults.projectOverride, null)
  assert.deepEqual(local.projectOverride, {})
  assert.notEqual(defaults.revision, local.revision)
  assert.equal(defaults.settings.privateExtension, undefined)
  const deviceEdit = { ...target, ifRevision: defaults.revision, patch: { compaction: { enabled: true } } }
  const changed = await a.mutate("profile.update", deviceEdit)
  assert.ok(isMutationResult(changed))
  assert.ok(changed.ok, changed.error?.code)
  assert.ok(isProfileUpdate(changed.data))
  assert.deepEqual(changed.data.applied, { "compaction.enabled": true })
  assert.equal(changed.data.restartRequired, false)
  const update = await b.next(m => m.type === "update" && m.op === "profile")
  assert.ok(isUpdateFrame(update))
  assert.deepEqual(update.data, { ...target, workspace: null, revision: changed.data.revision })
  assert.equal(JSON.stringify(update).includes("compaction"), false)
  assert.equal(JSON.parse(readFileSync(file)).privateExtension.token, "hidden-example")

  const localEdit = { ...target, workspace, ifRevision: local.revision, patch: { hideThinkingBlock: true } }
  const conflict = await b.mutate("profile.update", localEdit)
  assert.equal(conflict.error.code, "revision_conflict", JSON.stringify(conflict))
  assert.equal(existsSync(project), false)
  const fresh = await b.call("profile.read", { ...target, workspace })
  const override = await b.mutate("profile.update", { ...localEdit, ifRevision: fresh.revision })
  assert.equal(override.ok, true, override.error?.code)
  assert.deepEqual(override.data.projectOverride, { hideThinkingBlock: true })
  assert.deepEqual(JSON.parse(readFileSync(project)), { hideThinkingBlock: true })
  assert.equal(JSON.parse(readFileSync(file)).hideThinkingBlock, undefined)
  assert.ok(requests.every(frame => !("adminToken" in frame) && !("idempotencyKey" in frame)))
})

test("saving an unchanged profile confirms the write without invalidating any other viewer", async t => {
  const dirs = home(t)
  const { target, a, b } = await ready(t, dirs)
  const { revision: ifRevision } = await a.call("profile.read", target)
  const result = await a.mutate("profile.update", { ...target, ifRevision, patch: { steeringMode: "one-at-a-time" } })
  assert.equal(result.data?.revision, ifRevision)
  assert.equal(result.data?.restartRequired, false)
  await b.call("roster.get")
  assert.ok(!b.messages.some(m => m.type === "update" && m.op === "profile"))
})

test("a matching applied map cannot confirm different settings, a partial clear or an unrelated project override", async t => {
  const dirs = home(t)
  const { target, a, b, computer, requests } = await ready(t, dirs, {}, false)
  const ifRevision = "a".repeat(32)
  const settings = { piRemote: { launcher: "hidden", idleTimeoutMinutes: 0 } }
  const models = ["local/first", "local/last"]
  const base = { ...target, workspace: null, projectOverride: null, settings, revision: "b".repeat(32), restartRequired: false }
  const cases = [
    [{ enabledModels: models }, { settings: { ...settings, enabledModels: models.slice().reverse() } }],
    [{ defaultThinkingLevel: null }, { settings: { ...settings, defaultThinkingLevel: "off" } }],
    [{ modelThinkingLevels: { "a/b": "high" } }, { settings: { ...settings, modelThinkingLevels: { "a/b": "low" } } }],
    [{ hideThinkingBlock: true }, { settings: { ...settings, hideThinkingBlock: true }, workspace: dirs.workspace, projectOverride: {} }],
    [{ hideThinkingBlock: true }, { settings: { ...settings, hideThinkingBlock: true }, revision: ifRevision, restartRequired: true }],
  ]
  for (const [patch, changes] of cases) {
    const params = { ...target, ifRevision, patch, ...(changes.workspace && { workspace: changes.workspace }) }
    const options = { idempotencyKey: randomUUID() }
    const sent = a.mutate("profile.update", params, options)
    const frame = await computer.next(m => m.type === "profile_update")
    const data = { ...base, applied: patch, ...changes }
    assert.ok(isProfileUpdate(data))
    computer.send({ type: "profile_result", ...target, requestId: frame.requestId, ok: true, data })
    assert.equal((await sent).error?.code, "result_unknown")
    assert.equal((await a.mutate("profile.update", params, options)).error?.code, "result_unknown")
  }
  await b.call("roster.get")
  assert.equal(requests.length, cases.length)
  assert.ok(!b.messages.some(m => m.type === "update" && m.op === "profile"))
})

test("same-revision concurrent saves produce one durable edit and one visible conflict", async t => {
  const dirs = home(t)
  const { a, b, target } = await ready(t, dirs)
  const { revision: ifRevision } = await a.call("profile.read", target)
  const outcomes = await Promise.all([a, b].map((peer, i) =>
    peer.mutate("profile.update", { ...target, ifRevision, patch: { compaction: { keepRecentTokens: i + 1000 } } })))
  const accepted = outcomes.filter(outcome => outcome.ok)
  assert.equal(accepted.length, 1)
  assert.equal(outcomes.find(reply => !reply.ok).error.code, "revision_conflict")
  const disk = JSON.parse(readFileSync(dirs.file))
  assert.deepEqual(disk.compaction, accepted[0].data.settings.compaction)
  assert.equal((await b.call("profile.read", target)).revision, accepted[0].data.revision)
})

test("idempotency covers concurrent duplicates, reordering, permission checks and a relay restart", async t => {
  const dirs = home(t)
  const adminToken = randomUUID()
  const policy = { requireAdminForCommands: true, adminToken }
  const first = await ready(t, dirs, policy)
  const { a, b, target } = first
  const { revision: ifRevision } = await a.call("profile.read", target)
  const edit = { ...target, ifRevision, patch: { defaultProvider: "example", defaultModel: "no-disk-copy-of-model" } }
  const opts = { idempotencyKey: randomUUID(), adminToken }
  const blocked = await a.mutate("profile.update", edit, { ...opts, adminToken: "wrong" })
  assert.equal(blocked.error.code, "admin_required")
  const writes = () => first.requests.filter(m => m.type === "profile_update")
  assert.equal(writes().length, 0)
  const [left, right] = await Promise.all([
    a.mutate("profile.update", edit, opts),
    b.mutate("profile.update", { ...edit, patch: { defaultModel: edit.patch.defaultModel, defaultProvider: "example" } }, opts),
  ])
  assert.ok(left.ok && right.ok)
  assert.deepEqual(left.data, right.data)
  assert.equal(writes().length, 1)
  assert.deepEqual(Object.keys(writes()[0]).sort(), ["deviceId", "ifRevision", "patch", "requestId", "type",].sort())
  assert.deepEqual((await b.mutate("profile.update", edit, opts)).data, left.data)
  assert.equal((await a.mutate("profile.update", edit, { ...opts, adminToken: "wrong" })).error.code, "admin_required")
  const different = { ...edit, patch: { defaultProjectTrust: "ask" } }
  assert.equal((await a.mutate("profile.update", different, opts)).error.code, "idempotency_conflict")
  assert.equal(writes().length, 1)
  await first.close()
  const ledger = readFileSync(join(dirs.accountsDir, "operations.sqlite"))
  for (const secret of [adminToken, opts.idempotencyKey, "no-disk-copy-of-model", "hidden-example", ifRevision]) {
    assert.equal(ledger.includes(secret), false)
  }
  const second = await ready(t, dirs, policy)
  assert.equal((await second.a.mutate("profile.update", edit, opts)).error.code, "already_applied")
  assert.equal((await second.a.mutate("profile.update", different, opts)).error.code, "idempotency_conflict")
  assert.equal(second.requests.length, 0)
})

test("a system clock correction cannot expire a pending profile edit while another request starts", async t => {
  const dirs = home(t)
  const first = await ready(t, dirs, {}, false)
  const { a, b, target, computer, ctl } = first
  const initial = a.call("profile.read", target)
  respond(ctl, await computer.next(msg => msg.type === "profile_read"))
  const { revision: ifRevision } = await initial
  const options = { idempotencyKey: randomUUID() }
  const edit = { ...target, ifRevision, patch: { followUpMode: "all" } }
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const sent = a.mutate("profile.update", edit, options)
  const paused = await computer.next(msg => msg.type === "profile_update")
  now += 25 * 60 * 60 * 1000
  const second = b.mutate("profile.update", { ...edit, patch: { hideThinkingBlock: true } })
  const later = await computer.next(msg => msg.type === "profile_update")
  respond(ctl, paused)
  respond(ctl, later)
  const [saved, conflict] = await Promise.all([sent, second])
  assert.equal(saved.ok, true, saved.error?.code)
  assert.equal(conflict.error.code, "revision_conflict")
  assert.equal(JSON.parse(readFileSync(dirs.file)).followUpMode, "all")
  await first.close()
  const reopened = await ready(t, dirs)
  // Exercise expiry on a new request before retrying the original.
  const stale = await reopened.a.mutate("profile.update", edit)
  assert.equal(stale.error.code, "revision_conflict")
  const duplicate = await reopened.a.mutate("profile.update", edit, options)
  assert.equal(duplicate.error.code, "already_applied")
  assert.equal(reopened.requests.length, 1)
})

test("duplicate observers share one validated save response while a backwards clock discards its short-lived body", async t => {
  const dirs = home(t)
  const { a, b, target, computer, ctl, requests } = await ready(t, dirs, {}, false)
  const initial = a.call("profile.read", target)
  respond(ctl, await computer.next(msg => msg.type === "profile_read"))
  const { revision: ifRevision } = await initial
  const options = { idempotencyKey: randomUUID() }
  const edit = { ...target, ifRevision, patch: { hideThinkingBlock: true } }
  const observer = (peer, id) => peer.mutate("profile.update", edit, { ...options, id })
  const first = observer(a, "one")
  const pending = await computer.next(msg => msg.type === "profile_update")
  const second = observer(b, "a-longer-request-id")
  await b.call("roster.get")
  const encoded = []
  const stringify = JSON.stringify
  const tracker = t.mock.method(JSON, "stringify", (frame, ...args) => {
    if (frame?.type === "result" && frame.op === "profile.update" && frame.ok) encoded.push(frame.id)
    return stringify(frame, ...args)
  })
  respond(ctl, pending)
  const [left, right] = await Promise.all([first, second])
  tracker.mock.restore()
  assert.equal(left.id, "one")
  assert.equal(right.id, "a-longer-request-id")
  assert.ok(left.ok && right.ok)
  assert.deepEqual(left.data, right.data)
  assert.equal(encoded.length, 1)
  assert.deepEqual((await observer(b, "same")).data, left.data)
  const earlier = Date.now() - 60 * 60 * 1000
  t.mock.method(Date, "now", () => earlier)
  const receipt = await observer(a, "after-correction")
  assert.equal(receipt.error?.code, "already_applied")
  assert.ok(!("data" in receipt))
  assert.equal(requests.filter(msg => msg.type === "profile_update").length, 1)
})

test("closed settings schema rejects ambiguous or overbroad writes on all three connections", async t => {
  const dirs = home(t)
  const { a, target, requests } = await ready(t, dirs)
  const { workspace } = dirs
  const ifRevision = "ab".repeat(16)
  const valid = { ...target, ifRevision, patch: { followUpMode: "all" } }
  const envelope = { type: "mutation", op: "profile.update", id: "edit", idempotencyKey: randomUUID(), params: valid }
  assert.ok(isMutationFrame(envelope))
  for (const invalid of [
    { idempotencyKey: "short" }, { type: "query" }, { accountId: "other" },
    { adminSig: "partial" }, { adminToken: "one", adminSig: "two", adminTs: 100000, adminNonce: "abcdefgh" },
  ]) assert.equal(isMutationFrame({ ...envelope, ...invalid }), false)
  for (const invalid of [
    { workspace: null }, { workspace: "relative" }, { workspace: "" }, { workspace: "/not\nallowed" },
    { workspace, patch: { defaultProjectTrust: "always" } }, { workspace, patch: { packages: ["untrusted"] } },
    { workspace, patch: { piRemote: { launcher: "hidden" } } }, { workspace, patch: { extensions: [] } },
    { ifRevision: "" }, { ifRevision: "AB".repeat(16) }, { patch: {} }, { patch: { images: {} } },
    { patch: { "compaction.enabled": true } }, { patch: { compaction: { enabled: "true" } } },
    { patch: { defaultProvider: "p" } }, { patch: { defaultModel: "m" } },
    { patch: { piRemote: { launcherLocked: true } } }, { patch: { piRemote: { idleTimeoutMinutes: 1441 } } },
    { patch: { modelThinkingLevels: JSON.parse('{"__proto__":"medium"}') } },
    { patch: { enabledModels: [""] } }, { patch: { defaultTools: ["constructor"] } },
    { patch: { packages: [{ source: "a", token: "not-allowed" }] } }, { patch: { packages: Array(201).fill("a") } },
    { patch: { prompts: ["x".repeat(501)] } }, { patch: { profile: {} } }, { patch: { apiKey: "x" } },
  ]) {
    const params = { ...valid, ...invalid }
    assert.equal(isMutationFrame({ ...envelope, params }), false)
    const result = await a.mutate("profile.update", params)
    assert.equal(result.error.code, "bad_args")
    assert.ok(isMutationResult(result))
  }
  for (const other of [join(workspace, "nested"), join(dirs.agent), join(workspace, "..")]) {
    const result = await a.mutate("profile.update", { ...valid, workspace: other })
    assert.equal(result.error.code, "cwd_not_allowed")
    const read = await a.request("profile.read", { ...target, workspace: other })
    assert.equal(read.error.code, "cwd_not_allowed")
  }
  assert.equal(requests.length, 0)
})

test("a mismatched computer, cancelled reader or unsolicited host payload cannot substitute settings", async t => {
  const dirs = home(t)
  const { a, target, computer, connect, ctl } = await ready(t, dirs, {}, false)
  const other = await connect([], "local")
  other.send({ type: "device_register", device: { sessionAccess: "all", id: "spare", platform: "linux", name: "Spare" } })
  await other.next()
  const normal = a.request("profile.read", target, "normal")
  const pending = await computer.next(msg => msg.type === "profile_read")
  const fake = { type: "profile_result", deviceId: target.deviceId, requestId: pending.requestId, ok: false, code: "internal" }
  other.send(fake)
  const pong = once(other.socket, "pong")
  other.socket.ping()
  await pong
  computer.send({ ...fake, deviceId: "spare" })
  respond(ctl, pending)
  assert.ok((await normal).ok)
  for (const attributes of [
    { ok: false, code: "host-path", error: "/sensitive/path" },
    { ok: true, data: { ...target, token: "hidden-example" } },
    { ok: true, data: { deviceId: "other", workspace: null, projectOverride: null, revision: "0".repeat(32),
      settings: { piRemote: { launcher: "hidden", idleTimeoutMinutes: 5 } } } },
  ]) {
    const job = a.request("profile.read", target)
    const frame = await computer.next(msg => msg.type === "profile_read")
    computer.send({ type: "profile_result", deviceId: target.deviceId, requestId: frame.requestId, ...attributes })
    const reply = await job
    assert.equal(reply.error.code, "invalid_response")
    assert.doesNotMatch(JSON.stringify(reply), /sensitive|hidden-example/)
  }
  a.send({ type: "query", op: "profile.read", id: "abandon", params: target })
  const cancelled = await computer.next(msg => msg.type === "profile_read")
  a.send({ type: "cancel", op: "profile.read", id: "abandon" })
  await a.call("roster.get")
  respond(ctl, cancelled)
  const sync = once(computer.socket, "pong")
  computer.socket.ping()
  await sync
  await a.call("roster.get")
  assert.ok(!a.messages.some(m => m.id === "abandon"))
})

test("a lost host receipt is unknown, not a second settings write after a restart", async t => {
  const dirs = home(t)
  const first = await ready(t, dirs, {}, false)
  const { a, target, computer } = first
  const params = { ...target, ifRevision: "a".repeat(32), patch: { followUpMode: "all" } }
  const options = { idempotencyKey: randomUUID() }
  const request = a.mutate("profile.update", params, options)
  await computer.next(m => m.type === "profile_update")
  computer.socket.terminate()
  assert.equal((await request).error.code, "result_unknown")
  await first.close()
  const other = await ready(t, dirs)
  const replay = await other.a.mutate("profile.update", params, options)
  assert.equal(replay.error.code, "result_unknown")
  assert.equal(other.requests.length, 0)
})

test("operation capacity survives other writers, rolled-back expiry and repeated saves near the limit", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { Operations } = await import("../relay/api/operations.js")
  const dirs = home(t)
  const ops = new Operations(dirs.accountsDir)
  dirs.defer(() => ops.close())
  const client = { _state: { accountId: "admin", auth: "token" } }
  let serial = 0, writes = 0
  function submit() {
    const frame = { op: "profile.update", idempotencyKey: randomUUID(),
      params: { deviceId: "pc", ifRevision: "a".repeat(32), patch: { followUpMode: "all" } } }
    const reader = { reply() { writes++ }, fail: assert.fail }
    ops.run(client, frame, reader, done => done.reply({ serial: ++serial }))
  }
  submit()
  const counts = t.mock.method(ops.ledger.size, "get")
  const sweeps = t.mock.method(ops.ledger.expire, "run")
  for (let i = 0; i < 12; i++) submit()
  assert.equal(counts.mock.callCount(), 0, "known free space does not require another full count")
  assert.equal(sweeps.mock.callCount(), 0, "fresh entries need no deletion pass")
  const writer = new DatabaseSync(ops.file)
  dirs.defer(() => writer.close())
  writer.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
    INSERT INTO operations SELECT printf('row-%d',i),'done',?,'already_applied' FROM ids`).run(49999 - writes, Date.now() + 86400000)
  const size = () => writer.prepare("SELECT count(*) AS n FROM operations").get().n
  assert.equal(size(), 49999)
  submit()
  assert.equal(size(), 50000)
  assert.throws(submit, { code: "busy" })
  assert.equal(writes, 14)
  writer.exec("BEGIN; DELETE FROM operations WHERE ref='row-2'; ROLLBACK")
  assert.throws(submit, { code: "busy" })
  writer.exec("UPDATE operations SET deadline=1 WHERE ref='row-1'")
  const db = ops.ledger.db
  db.exec("CREATE TEMP TRIGGER interrupted BEFORE INSERT ON operations BEGIN SELECT raise(ABORT,'interrupted'); END")
  assert.throws(submit, /interrupted/)
  assert.equal(size(), 50000)
  assert.equal(writer.prepare("SELECT deadline FROM operations WHERE ref='row-1'").get().deadline, 1)
  db.exec("DROP TRIGGER interrupted")
  submit()
  assert.equal(size(), 50000)
  assert.throws(submit, { code: "busy" })
  assert.equal(writes, 15)
  assert.equal(serial, 15)
  assert.equal(sweeps.mock.callCount(), 2, "only the failed and retried transaction have an expired row")
})
