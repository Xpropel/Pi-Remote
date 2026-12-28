// v5 personal profiles. Exercise the generated contract, socket, mutation
// lifecycle and UI store together without connecting to an external host.
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { ComputerProfiles, profileOwner } from "../ui/src/relay/data/computerProfiles.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { isMutationFrame } from "../ui/src/relay/data/contract.generated.ts"

const deviceId = "desk"
const devices = [{ id: deviceId, online: true }]
const scope = profileOwner("local", "example", "login")
const target = { deviceId, owner: scope }
const project = { ...target, workspace: "/work/client" }
const [a, b, c] = ["a", "b", "c"].map(letter => letter.repeat(32))
const defaults = { piRemote: { launcher: "hidden", idleTimeoutMinutes: 15 } }
const patch = { compaction: { enabled: false } }
function doc(revision = a, overrides = {}) {
  return { deviceId, workspace: null, revision, settings: defaults, projectOverride: null, ...overrides }
}
function written(overrides = {}) {
  return doc(b, {
    settings: { ...defaults, ...patch }, applied: { "compaction.enabled": false }, restartRequired: true, ...overrides,
  })
}
function rig(t, authorize) {
  const ws = { readyState: 1, sent: [], send(wire) { this.sent.push(JSON.parse(wire)) } }
  const client = new QueryClient()
  const profiles = new ComputerProfiles(client.query, client.mutate)
  function connect(owner = scope) {
    client.connect(ws, { acceptsFrame: () => true }, authorize)
    profiles.connect(owner)
    profiles.roster(devices)
  }
  connect()
  t.after(() => { profiles.reset(); client.disconnect() })
  const result = ({ id, op }, data) => client.receive(ws, { type: "result", id, op, ok: true, data })
  const fail = ({ id, op }, code) => client.receive(ws, {
    type: "result", id, op, ok: false, error: { code, message: "Unavailable", retryable: true, retryAfterMs: 5 },
  })
  const change = (revision, workspace = null) => profiles.receive({ type: "update", op: "profile", data: { deviceId, workspace, revision } })
  const observe = (address = target) => profiles.subscribe(address, () => {})
  const state = (address = target) => profiles.snapshot(address)
  const ready = async () => {
    const off = observe()
    await flush()
    result(ws.sent.at(-1), doc())
    await flush()
    assert.equal(state().phase, "ready")
    return off
  }
  return { client, profiles, connect, ws, frames: ws.sent, result, fail, change, observe, state, ready }
}

test("a profile belongs to the login and computer, independently of open rooms and mounted controls", async t => {
  const { profiles, frames, observe, state, result, change, connect } = rig(t)
  const first = observe()
  const second = observe()
  first()
  await flush()
  assert.deepEqual(frames, [{ type: "query", id: frames[0].id, op: "profile.read", params: { deviceId } }])
  result(frames[0], doc())
  await flush()
  const initial = state()
  second()
  observe()
  profiles.roster([...devices, { id: "laptop", online: true }])
  change(a)
  await flush()
  assert.equal(state(), initial)
  assert.equal(frames.length, 1)
  const other = profileOwner("local", "example", "other-login")
  connect(other)
  assert.equal(state().data, undefined)
  await assert.rejects(profiles.update(target, a, patch), { code: "device_offline" })
  observe({ ...target, owner: other })
  await flush()
  assert.equal(frames.length, 2)
  assert.equal(state({ ...target, owner: other }).data, undefined)
})

test("inactive profile reads are withdrawn once, writes survive navigation, and duplicate clicks cannot send twice", async t => {
  const { profiles, frames, ready, observe, state, result } = rig(t)
  const left = observe(), right = observe()
  await flush()
  left()
  await flush()
  assert.equal(frames.length, 1)
  right()
  await flush()
  assert.deepEqual(frames.at(-1), { type: "cancel", id: frames[0].id, op: "profile.read" })
  const close = await ready()
  const write = profiles.update(target, a, patch)
  assert.equal(state().writing, true)
  await assert.rejects(profiles.update(target, a, patch), { code: "busy" })
  close()
  await flush()
  const sent = frames.at(-1)
  assert.ok(isMutationFrame(sent))
  assert.deepEqual(sent.params, { deviceId, ifRevision: a, patch })
  assert.match(sent.idempotencyKey, /^[0-9a-f]{32}$/)
  result(sent, written())
  assert.equal((await write).revision, b)
  observe()
  await flush()
  assert.deepEqual(state().data.settings, { ...defaults, ...patch })
  assert.equal(state().writing, false)
  await assert.rejects(profiles.update(target, a, patch), { code: "revision_conflict" })
  assert.equal(frames.length, 4)
})

test("failed project access never retries as a global write and a cross-scope reply is rejected", async t => {
  const { profiles, frames, ready, observe, result, state, fail } = rig(t)
  await ready()
  observe(project)
  await flush()
  assert.deepEqual(frames[1].params, { deviceId, workspace: project.workspace })
  result(frames[1], doc())
  await flush()
  assert.equal(state(project).failure.code, "invalid_response")
  profiles.reload(project)
  await flush()
  result(frames.at(-1), doc(a, { workspace: project.workspace, projectOverride: {} }))
  await flush()
  await assert.rejects(profiles.update(project, a, { defaultProjectTrust: "always" }), { code: "bad_args" })
  await assert.rejects(profiles.update(project, a, { piRemote: { launcher: "tmux" } }), { code: "bad_args" })
  const save = profiles.update(project, a, patch)
  assert.deepEqual(frames.at(-1).params, { deviceId, workspace: project.workspace, patch, ifRevision: a })
  fail(frames.at(-1), "cwd_not_allowed")
  await assert.rejects(save, { code: "cwd_not_allowed" })
  await flush()
  assert.equal(frames.length, 4)
  assert.equal(state(project).writing, false)
  assert.equal(state().data.revision, a)
})

test("global updates invalidate project readers, while project changes never invalidate unrelated scopes", async t => {
  const { profiles, frames, ready, observe, result, state, change } = rig(t)
  await ready()
  observe(project)
  await flush()
  result(frames[1], doc(c, { workspace: project.workspace, projectOverride: {} }))
  await flush()
  change(a, "/other")
  const write = profiles.update(target, a, patch)
  const sent = frames.at(-1)
  change(b)
  result(sent, written())
  await write
  await flush()
  const next = frames.filter(call => call.type === "query")
  assert.equal(next.length, 3)
  assert.equal(next.at(-1).params.workspace, project.workspace)
  assert.equal(state().data.revision, b)
  assert.equal(state(project).phase, "loading")
  assert.equal(state(project).data.revision, c)
  await assert.rejects(profiles.update(project, c, patch), { code: "revision_conflict" })
})

for (const code of ["revision_conflict", "result_unknown", "already_applied"]) {
  test(code + " reads back the document once without ever repeating the write", async t => {
    const { profiles, frames, ready, fail, state, result } = rig(t)
    await ready()
    const write = profiles.update(target, a, patch)
    fail(frames.at(-1), code)
    await assert.rejects(write, { code })
    await flush()
    assert.equal(state().phase, "loading")
    assert.equal(state().writing, false)
    assert.deepEqual(frames.map(frame => frame.op), ["profile.read", "profile.update", "profile.read"])
    result(frames.at(-1), doc(c, { settings: { ...defaults, hideThinkingBlock: true } }))
    await flush()
    assert.equal(state().data.revision, c)
    assert.equal(state().data.settings.compaction, undefined)
  })
}

test("a newer invalidation received before a write receipt wins after the receipt", async t => {
  const { profiles, frames, ready, change, state, result } = rig(t)
  await ready()
  const write = profiles.update(target, a, patch)
  change(b)
  change(c)
  result(frames.at(-1), written())
  await write
  await flush()
  assert.deepEqual(frames.map(x => x.op), ["profile.read", "profile.update", "profile.read"])
  result(frames.at(-1), doc(c))
  await flush()
  assert.equal(state().data.revision, c)
})

test("a confirmed unchanged save keeps stable defaults and leaves inherited project views alone", async t => {
  const { profiles, frames, ready, observe, state, result } = rig(t)
  await ready()
  observe(project)
  await flush()
  result(frames.at(-1), doc(c, { workspace: project.workspace, projectOverride: {} }))
  await flush()
  const profile = state().data
  const inherited = state(project)
  const observed = []
  const stop = profiles.observeDefaults(id => observed.push(id))
  const save = profiles.update(target, a, { piRemote: { idleTimeoutMinutes: 15 } })
  result(frames.at(-1), doc(a, { applied: { "piRemote.idleTimeoutMinutes": 15 }, restartRequired: false }))
  assert.equal((await save).revision, a)
  await flush()
  assert.equal(state().writing, false)
  assert.equal(state().data, profile)
  assert.equal(state(project), inherited)
  assert.deepEqual(observed, [])
  assert.deepEqual(frames.map(f => f.op), ["profile.read", "profile.read", "profile.update"])
  stop()
})

test("out-of-scope, incomplete and contradictory receipts are unknown, never shown as saved", async t => {
  const { profiles, frames, ready, result, state } = rig(t)
  await ready()
  for (const bad of [
    written({ deviceId: "different" }), written({ settings: defaults }),
    written({ applied: { "compaction.enabled": true } }), written({ restartRequired: undefined }),
    written({ workspace: "/other", projectOverride: patch }), written({ revision: a }),
    written({ revision: a, restartRequired: false }),
  ]) {
    const save = profiles.update(target, a, patch)
    result(frames.at(-1), bad)
    await assert.rejects(save, { code: "result_unknown" })
    await flush()
    assert.equal(state().data.revision, a)
    assert.equal(frames.at(-1).op, "profile.read")
    result(frames.at(-1), doc())
    await flush()
  }
  const writes = frames.filter(frame => frame.type === "mutation")
  assert.equal(new Set(writes.map(w => w.idempotencyKey)).size, 7)
})

test("a cleared leaf and a dictionary replacement must match the saved profile", async t => {
  const { profiles, frames, ready, result, state } = rig(t)
  await ready()
  const levels = { "example/one": "off", "example/two": "high" }
  const save = profiles.update(target, a, { defaultThinkingLevel: null, modelThinkingLevels: levels })
  result(frames.at(-1), written({
    applied: { modelThinkingLevels: { "example/two": "high", "example/one": "off" }, defaultThinkingLevel: null },
    settings: { ...defaults, modelThinkingLevels: levels },
  }))
  await save
  assert.equal(state().data.revision, b)
  assert.deepEqual(state().data.settings.modelThinkingLevels, levels)
})

test("a pending signature cannot send after another login takes over", async t => {
  const signer = Promise.withResolvers()
  const { profiles, frames, ready, connect } = rig(t, async frame => { await signer.promise; return frame })
  await ready()
  const write = profiles.update(target, a, patch)
  connect("different")
  signer.resolve()
  await assert.rejects(write, { code: "offline" })
  await flush()
  assert.equal(frames.length, 1)
})

test("an authorized mutation seals the submitted values even if the original form changes", async t => {
  const signer = Promise.withResolvers()
  const { profiles, frames, ready, result } = rig(t, async frame => {
    await signer.promise
    return { ...frame, adminBy: "example", adminTs: 1, adminNonce: "test-once", adminSig: "test-signature" }
  })
  await ready()
  const userEdit = structuredClone(patch)
  const save = profiles.update(target, a, userEdit)
  userEdit.compaction.enabled = true
  signer.resolve()
  await flush()
  const sent = frames.at(-1)
  assert.ok(isMutationFrame(sent))
  assert.equal(sent.adminToken, undefined)
  assert.equal(sent.adminSig, "test-signature")
  assert.deepEqual(sent.params.patch, patch)
  result(sent, written())
  await save
})

test("lost receipts after send are never automatically retried on the new connection", async t => {
  const { profiles, frames, ready, connect, result, state } = rig(t)
  await ready()
  const save = profiles.update(target, a, patch)
  connect()
  await assert.rejects(save, { code: "result_unknown" })
  await flush()
  assert.deepEqual(frames.map(call => call.op), ["profile.read", "profile.update", "profile.read"])
  result(frames[1], written())
  assert.equal(state().data, undefined)
  result(frames[2], doc(c))
  await flush()
  assert.equal(state().data.revision, c)
})

test("old admin fields are retired without promoting stale credentials or rewriting unrelated login fields", async () => {
  const { LoginSession, LOGIN_KEY } = await import("../ui/src/relay/loginSession.ts")
  const sample = { id: "login", url: "wss://example.test/", viewer: "fixture", order: 9 }
  const legacy = JSON.stringify({ ...sample, admin: "old" })
  const data = new Map([[LOGIN_KEY, legacy], ["pi_remote_admin_token", "old"]])
  const storage = {
    getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
  }
  const login = new LoginSession(storage, sample.url)
  assert.equal(login.admin, "")
  assert.equal(login.viewer, sample.viewer)
  assert.deepEqual(JSON.parse(data.get(LOGIN_KEY)), sample)
  assert.ok(!data.has("pi_remote_admin_token"))
  login.setAdmin("new")
  assert.deepEqual(JSON.parse(data.get(LOGIN_KEY)), sample)
  assert.equal(login.admin, "new")
  login.begin("", sample.url)
  assert.equal(login.admin, "")
  const restricted = { getItem: key => key === LOGIN_KEY ? legacy : null, setItem() { throw new Error() }, removeItem() { throw new Error() } }
  assert.equal(new LoginSession(restricted, sample.url).admin, "")
  assert.equal(new LoginSession(restricted, sample.url).viewer, sample.viewer)
})

test("a management request uses its one selected authority without upgrading public reads or downgrading a signer", async () => {
  const { adminAccess, authorizeWrites } = await import("../ui/src/relay/adminAccess.ts")
  const server = { auth: "key", viewerId: "key-owner", viewerAdmin: true, requireAdminForCommands: true, accountId: "admin" }
  const identity = { registered: true, admin: true, viewerId: "key-owner", accountId: server.accountId }
  const frame = { type: "mutation", op: "profile.update", id: "example" }
  const signer = { snapshot: () => identity, signAdminFrame: async f => ({ ...f, adminBy: identity.viewerId, adminSig: "example", adminTs: 12345, adminNonce: "synthetic" }) }
  let current = true
  const issue = (policy = server) => authorizeWrites(policy, () => current, () => signer, () => "temporary")
  assert.equal(adminAccess(server, identity, ""), "signature")
  assert.equal(adminAccess(server, { ...identity, accountId: "other" }, ""), "required")
  assert.deepEqual(await issue({ ...server, requireAdminForCommands: false })(frame), frame)
  assert.deepEqual(await issue({ ...server, auth: "token" })(frame), { ...frame, adminToken: "temporary" })
  assert.deepEqual(await issue()(frame), { ...frame, adminBy: identity.viewerId, adminSig: "example", adminTs: 12345, adminNonce: "synthetic" })
  signer.signAdminFrame = async f => f
  await assert.rejects(issue()(frame), { code: "admin_required" })
  signer.signAdminFrame = async f => { current = false; return { ...f, adminSig: "stale", adminBy: "key-owner" } }
  await assert.rejects(issue()(frame), { code: "closed" })
})
