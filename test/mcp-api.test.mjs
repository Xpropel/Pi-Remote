import test from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { isMcpEdit, isMcpEnvelope, isMcpFrame, isMcpData, isMutationFrame, isQueryFrame, isUpdateFrame } from "../protocol/personal.mts"

const deviceId = "office", account = "admin", workspace = "/Users/owner/App"
const name = "private-search"
const revision = "a".repeat(32), next = "b".repeat(32)
const global = { deviceId }
const server = {
  name, transport: "stdio", enabled: true, source: "global", timeout: 60, exposure: "deferred",
  editable: true, shadowsGlobal: false, hasCommand: true, hasArgs: true, hasUrl: false, hasCwd: false,
  hasDescription: false, envCount: 2, headerCount: 0, toolExposureCount: 1, hasManagedAuth: false,
}
const page = { deviceId, workspace: null, revision, servers: [server], total: 1, invalidCount: 0, nextCursor: null }
const toggle = { deviceId, name, ifRevision: revision, change: { kind: "settings", patch: { enabled: false } } }
const receipt = {
  deviceId, workspace: null, revision: next, changed: true, restartRequired: true,
  server: { ...server, enabled: false },
}
const isRequest = frame => frame.type === "mcp_request"
function result(request, data) {
  return { type: "mcp_result", deviceId, requestId: request.requestId, ok: true, data }
}
const ping = async peer => {
  const seen = once(peer.socket, "pong")
  peer.socket.ping()
  await seen
}

async function setup(t, options) {
  const app = await openDataRelay(options)
  t.after(app.close)
  async function register(projects = [workspace]) {
    const pc = await app.connect([], "local")
    pc.send({ type: "device_register", device: {
      sessionAccess: "projects", id: deviceId, name: "Office", platform: "macos", projects,
    } })
    await pc.next(m => m.type === "room_list")
    return pc
  }
  const pc = await register()
  const viewer = await app.connect()
  const peer = await app.connect()
  async function read(params, data) {
    const action = viewer.request("mcp.servers", params)
    const forwarded = await pc.next(isRequest)
    assert.equal(isMcpFrame(forwarded), true)
    assert.equal("accessRevision" in forwarded, false)
    assert.equal("adminToken" in forwarded, false)
    pc.send(result(forwarded, data))
    return action
  }
  return { ...app, register, pc, viewer, peer, read }
}

test("sealed edits have a separate exact shape and public envelopes cannot carry plaintext secrets", () => {
  const accessRevision = revision
  const query = params => isQueryFrame({ type: "query", id: "read", op: "mcp.servers", params: { accessRevision, ...params } })
  assert.ok(query(global))
  for (const extra of [{ room: "here" }, { workspace: "" }, { workspace: "relative" }, { limit: 101 },
    { accessRevision: undefined }, { query: " " }, { command: "private" }, { cursor: next }]) assert.ok(!query({ ...global, ...extra }))
  const write = change => isMutationFrame({ type: "mutation", id: "write", op: "mcp.update",
    idempotencyKey: randomUUID(), params: { ...toggle, change, accessRevision } })
  assert.ok(write(toggle.change))
  assert.ok(write({ kind: "settings", patch: { enabled: null, timeout: 86400, exposure: "direct" } }))
  assert.ok(write({ kind: "sealed", binding: next, body: { enc: 1, ct: "sealed" } }))
  for (const patch of [{}, { enabled: 0 }, { timeout: 0 }, { timeout: 86401 }, { exposure: "all" },
    { args: [] }, { command: "test" }, { url: "private" }, { env: {} }, { enabled: true, description: "value" }]) {
    assert.ok(!write({ kind: "settings", patch }))
  }
  const edit = { kind: "edit", transport: "stdio", args: ["", "a b"], env: { SECRET: null, NEW: "value" } }
  const body = { type: "mcp.edit", deviceId, workspace: null, name, ifRevision: revision, binding: next, edit }
  assert.ok(isMcpEdit(edit) && isMcpEnvelope(body))
  for (const extra of [{ binding: null }, { name: "prototype" }, { name: "a/b" }, { name: "constructor" }, { token: "secret" }]) {
    assert.ok(!isMcpEnvelope({ ...body, ...extra }))
  }
  for (const extra of [{ args: Array(65).fill("x") }, { description: "" }, { env: {} }, { headers: { k: [] } },
    { env: JSON.parse('{"__proto__":"no"}') }, { oauth: true }, { transport: "sse" }]) assert.ok(!isMcpEdit({ ...edit, ...extra }))
  assert.ok(isMcpData("mcp.servers", page))
  assert.ok(!isMcpData("mcp.servers", { ...page, servers: [{ ...server, args: [] }] }))
})

test("saved MCP settings work with no active room and never substitute another workspace", async t => {
  const { viewer, pc, read } = await setup(t)
  assert.deepEqual((await read(global, page)).data, page)
  const scoped = { ...page, workspace, servers: [{ ...server, source: "inherited" }] }
  assert.deepEqual((await read({ deviceId, workspace, query: "SeaRch", limit: 1 }, scoped)).data, scoped)
  for (const folder of [workspace + "/child", workspace.toLowerCase(), workspace + "/../App", "/Users/other/App"]) {
    const answer = await viewer.request("mcp.servers", { deviceId, workspace: folder })
    assert.equal(answer.error.code, "cwd_not_allowed", folder)
  }
  assert.equal((await viewer.request("mcp.servers", { ...global, accessRevision: next })).error.code, "access_changed")
  assert.equal((await viewer.mutate("mcp.update", { ...toggle, workspace: workspace + "/extra" })).error.code, "cwd_not_allowed")
  await ping(pc)
  assert.ok(!pc.messages.some(m => m.type === "command" || isRequest(m)))
})

test("pagination is bounded, filtered and scoped and cannot echo a computer-supplied body", async t => {
  const { viewer, peer, read } = await setup(t)
  const secret = "fixture-only-do-not-echo"
  const first = { ...page, total: 2, nextCursor: "abcdefghijklmnop.1" }
  const empty = { ...page, servers: [], total: 0 }
  assert.deepEqual((await read(global, empty)).data, empty)
  assert.equal((await read({ ...global, cursor: first.nextCursor }, { ...page, servers: [] })).error?.code, "invalid_response")
  assert.deepEqual((await read({ ...global, limit: 1 }, first)).data, first)
  assert.deepEqual((await read({ ...global, cursor: first.nextCursor }, { ...page, total: 2 })).data.servers, [server])
  for (const invalid of [
    { ...page, command: secret }, { ...page, servers: [{ ...server, url: secret }] },
    { ...page, servers: [{ ...server, source: "inherited" }] }, { ...page, servers: [{ ...server, transport: "unknown" }] },
    { ...page, deviceId: "laptop" }, { ...page, workspace }, { ...page, total: 3 }, { ...first, nextCursor: "abcdefghijklmnop.2" },
    { ...page, servers: [server, server], total: 2 },
  ]) {
    const rejected = await read(global, invalid)
    assert.equal(rejected.error.code, "invalid_response")
    assert.ok(!JSON.stringify(rejected).includes(secret))
  }
  assert.equal((await read({ ...global, query: "unrelated" }, page)).error.code, "invalid_response")
  assert.ok(!JSON.stringify([...viewer.messages, ...peer.messages]).includes(secret))
})

test("one admin-approved MCP edit has one verified receipt and one metadata-only invalidation", async t => {
  const adminToken = randomUUID()
  const { pc, viewer, peer } = await setup(t, { requireAdminForCommands: true, adminToken })
  const key = randomUUID()
  const mutate = (change = toggle.change, options = {}) => viewer.mutate("mcp.update",
    { ...toggle, change }, { idempotencyKey: key, ...options })
  assert.equal((await mutate()).error.code, "admin_required")
  const a = mutate(toggle.change, { adminToken })
  const b = mutate(toggle.change, { adminToken })
  const command = await pc.next(isRequest)
  assert.ok(isMcpFrame(command))
  assert.equal(command.allowProcess, true)
  assert.deepEqual(command.change, toggle.change)
  assert.ok(!JSON.stringify(command).includes(adminToken))
  assert.ok(!JSON.stringify(command).includes(key))
  pc.send(result(command, receipt))
  assert.deepEqual((await a).data, receipt)
  assert.deepEqual((await b).data, receipt)
  assert.deepEqual((await mutate(toggle.change, { adminToken })).data, receipt)
  assert.equal((await mutate()).error.code, "admin_required")
  assert.equal((await mutate({ kind: "remove" }, { adminToken })).error.code, "idempotency_conflict")
  const update = await peer.next(m => m.type === "update" && m.op === "mcp")
  assert.ok(isUpdateFrame(update))
  assert.deepEqual(update.data, { deviceId, workspace: null, revision: next })
  await Promise.all([ping(pc), ping(peer)])
  assert.ok(!pc.messages.some(isRequest))
  assert.ok(!peer.messages.some(m => m.type === "update" && m.op === "mcp"))
})

test("only clearing the last project override can turn a settings edit into a removal", async t => {
  const { viewer, pc, peer } = await setup(t)
  const clear = { ...toggle, workspace, change: { kind: "settings", patch: { enabled: null } } }
  const removed = { deviceId, workspace, revision: next, changed: true, restartRequired: false, removed: name }
  for (const [update, data] of [
    [{ ...clear, workspace: undefined }, { ...removed, workspace: null }],
    [{ ...toggle, workspace }, removed],
    [clear, { ...removed, removed: "elsewhere" }],
  ]) {
    const action = viewer.mutate("mcp.update", update)
    pc.send(result(await pc.next(isRequest), data))
    assert.equal((await action).error?.code, "result_unknown")
  }
  await ping(peer)
  assert.ok(!peer.messages.some(m => m.op === "mcp"))
  const action = viewer.mutate("mcp.update", clear)
  pc.send(result(await pc.next(isRequest), removed))
  assert.deepEqual((await action).data, removed)
  const notice = await peer.next(m => m.op === "mcp")
  assert.deepEqual(notice.data, { deviceId, workspace, revision: next })
})

test("a malformed or unrelated write receipt cannot trigger success, retry or a stale sibling edit", async t => {
  const { viewer, pc, peer } = await setup(t)
  for (const bad of [
    { ...receipt, server }, { ...receipt, workspace }, { ...receipt, revision },
    { ...receipt, revision, changed: false },
    { ...receipt, server: { ...receipt.server, name: "other" } },
    { ...receipt, server: { ...receipt.server, headers: { example: "never" } } },
  ]) {
    const idempotencyKey = randomUUID()
    const action = viewer.mutate("mcp.update", toggle, { idempotencyKey })
    const request = await pc.next(isRequest)
    pc.send(result(request, bad))
    assert.equal((await action).error?.code, "result_unknown")
    assert.equal((await viewer.mutate("mcp.update", toggle, { idempotencyKey })).error.code, "result_unknown")
  }
  const sealed = { ...toggle, change: { kind: "sealed", binding: next, body: { enc: 1, ct: "sealed" } } }
  assert.equal((await viewer.mutate("mcp.update", sealed)).error.code, "crypto_required")
  await Promise.all([ping(pc), ping(peer)])
  assert.ok(!pc.messages.some(isRequest))
  assert.ok(!peer.messages.some(m => m.op === "mcp"))
})

test("a cancelled response or an earlier project grant cannot reach a new page", async t => {
  const { register, pc, viewer, relay } = await setup(t)
  const previous = viewer.grants.get(deviceId)
  const canceled = viewer.request("mcp.servers", global, "canceled")
  const read = await pc.next(isRequest)
  viewer.send({ type: "cancel", id: "canceled", op: "mcp.servers" })
  await ping(viewer)
  pc.send(result(read, page))
  await ping(pc)
  // Reuse the cancelled id. The first promise is the reader of the
  // next result on that wire id, not a new request to the host.
  viewer.send({ type: "query", id: "canceled", op: "mcp.servers", params: { deviceId, accessRevision: next } })
  assert.equal((await canceled).error.code, "access_changed")
  const inflight = viewer.request("mcp.servers", { deviceId, workspace })
  await pc.next(isRequest)
  const updated = await register([])
  assert.equal((await inflight).error.code, "access_changed")
  assert.notEqual(relay.index.sessionPolicy(account, deviceId).revision, previous)
  await viewer.call("roster.get")
  assert.equal((await viewer.request("mcp.servers", { deviceId, workspace })).error.code, "cwd_not_allowed")
  assert.ok(!updated.messages.some(isRequest))
})
