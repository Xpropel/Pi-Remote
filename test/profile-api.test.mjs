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
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agent = join(root, "agent"), workspace = join(root, "workspace"), accountsDir = join(root, "accounts")
  for (const dir of [agent, workspace]) mkdirSync(dir)
  const file = join(agent, "settings.json"), project = join(workspace, ".pi", "settings.json")
  writeFileSync(file, JSON.stringify({ steeringMode: "one-at-a-time", privateExtension: { token: "hidden-example" } }))
  return { agent, workspace, accountsDir, file, project }
}

async function ready(t, dirs, options = {}, handle = true) {
  const { accountsDir, agent, workspace } = dirs
  const harness = await openDataRelay({ accountsDir, ...options })
  t.after(harness.close)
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
