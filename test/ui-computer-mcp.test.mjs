import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { ComputerMcp } from "../ui/src/relay/data/computerMcp.ts"
import { isMcpData, isMcpEnvelope, isMutationFrame, isQueryFrame } from "../ui/src/relay/data/contract.generated.ts"
import { decryptCtText } from "../ui/src/relay/contentDecrypt.ts"
import { editsProcess, mcpForm, mcpIntent, mcpError } from "../ui/src/pi/settings/pages/mcpEdits.ts"
import { MCP_VISIBLE, patchMcpWindow, readMcpWindow } from "../ui/src/pi/settings/pages/mcpWindow.ts"
import { mcpRuntimeOf } from "../ui/src/pi/model/dialogsData.ts"

const deviceId = "work"
const revision = "b".repeat(32), changed = "c".repeat(32), accessRevision = "a".repeat(32)
const device = { id: deviceId, online: true, sessionAccess: "all", accessRevision, projects: ["/one", "/two"], auth: "key" }
const computer = { owner: "viewer", deviceId, accessRevision }
const one = { ...computer, workspace: "/one" }, two = { ...computer, workspace: "/two" }
const server = {
  name: "files", transport: "stdio", source: "global", enabled: true, exposure: "deferred",
  timeout: 60, editable: true, shadowsGlobal: false, hasCommand: true, hasArgs: true, hasUrl: false, hasCwd: false,
  hasDescription: true, envCount: 2, headerCount: 0, toolExposureCount: 0, hasManagedAuth: false,
}
const inherited = { ...server, source: "inherited" }
const toggle = { kind: "settings", patch: { enabled: false } }
const secret = "local-fixture-only"
const subject = { ...computer, name: server.name, ifRevision: revision }
const page = (workspace = null, row = workspace ? inherited : server) =>
  ({ deviceId, revision, workspace, total: 1, invalidCount: 0, nextCursor: null, servers: [row] })
const receipt = (patch = {}) => ({
  deviceId, revision: changed, workspace: null, server: { ...server, enabled: false },
  restartRequired: true, changed: true, ...patch,
})
const available = () => true
const signal = new AbortController().signal
const keyForTest = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
const invalid = promise => assert.rejects(promise, { code: "invalid_response" })

function setup({ read = args => page(args.workspace), write = () => receipt(), key = () => null } = {}) {
  const reads = [], writes = []
  const client = new ComputerMcp({
    query(op, params) {
      assert.equal(op, "mcp.servers")
      assert.ok(isQueryFrame({ type: "query", op, params, id: "read" }))
      reads.push(params)
      return read(params)
    },
    mutate(op, params, current) {
      assert.equal(op, "mcp.update")
      assert.ok(isMutationFrame({ type: "mutation", op, params, id: "write", idempotencyKey: "x".repeat(32) }))
      assert.ok(current())
      writes.push(params)
      return write(params, current)
    },
  })
  client.connect(computer.owner, key)
  client.roster([device])
  const load = (scope = computer, filter = {}) => client.read(scope, filter, signal)
  const push = (workspace, revision = changed) => client.receive({ type: "update", op: "mcp", data: { deviceId, workspace, revision } })
  return { client, reads, writes, load, push }
}

test("MCP uses exact registered projects, no implicit global target, and a checked grant on every request", async () => {
  const { load, reads, client } = setup()
  for (const patch of [{ owner: "other" }, { deviceId: "other" }, { workspace: "" }, { workspace: "/one/sub" }, { accessRevision: changed }]) {
    await assert.rejects(load({ ...computer, ...patch }), { code: "device_offline" })
  }
  assert.deepEqual(reads, [])
  await load()
  await load(one)
  assert.deepEqual(reads, [{ deviceId, accessRevision }, { deviceId, accessRevision, workspace: "/one" }])
  client.roster([{ ...device, projects: ["/two"] }])
  await assert.rejects(load(one), { code: "device_offline" })
  client.roster([{ ...device, roomOnly: true }])
  await assert.rejects(load(), { code: "device_offline" })
})

test("the MCP viewer rejects empty continuation pages and enforces the default row count", async () => {
  const cursor = "a".repeat(16) + ".1"
  let data = { ...page(), servers: [], total: 0 }
  const ui = setup({ read: () => data })
  assert.equal(await ui.load(), data)
  data = { ...page(), total: 2, nextCursor: cursor }
  assert.equal(await ui.load(), data)
  data = { ...page(), servers: [] }
  await invalid(ui.load(computer, { cursor }))
  data = { ...page(), total: 51, servers: Array.from({ length: 51 }, (_, i) => ({ ...server, name: "item-" + i })) }
  await invalid(ui.load())
  assert.equal(await ui.load(computer, { limit: 51 }), data)
})

test("only safe list summaries and runtime counters are accepted", async () => {
  for (const patch of [{ args: [] }, { url: "https://example.invalid" }, { env: {} }, { headerKeys: ["token"] }, { error: secret }]) {
    assert.equal(isMcpData("mcp.servers", page(null, { ...server, ...patch })), false)
  }
  for (const patch of [
    { workspace: "/one" }, { servers: [inherited] }, { servers: [{ ...server, transport: "unknown" }] },
    { nextCursor: "a".repeat(16) + ".1" }, { total: 2, servers: [server, server] }, { total: 0 }, { deviceId: "other" },
  ]) await invalid(setup({ read: () => ({ ...page(), ...patch }) }).load())
  await invalid(setup().load(computer, { query: "another" }))
  const live = { sessionId: "active", available: true, projectTrusted: null, extensionPath: secret, registrations: ["added"],
    namespaces: [{ name: "alpha", toolCount: 4, error: secret }], truncated: false }
  assert.equal(mcpRuntimeOf(live, "different"), null)
  assert.deepEqual(mcpRuntimeOf(live, "active"), {
    sessionId: "active", available: true, projectTrusted: null, registrations: ["added"], namespaces: [{ name: "alpha", toolCount: 4 }], truncated: false,
  })
  assert.equal(mcpError(Object.assign(new Error(secret), { code: "internal" })).includes(secret), false)
})

test("one public toggle updates only that row without submitting hidden fields or repeating the read", async () => {
  const { client, load, reads, writes, push } = setup()
  let view = await load()
  const events = []
  const stop = client.observe(computer, event => { events.push(event); view = patchMcpWindow(view, event) })
  const input = mcpIntent({ ...mcpForm(server), enabled: "off" }, server)
  assert.deepEqual(input, toggle)
  await client.update(subject, input, available)
  push(null)
  assert.equal(events.length, 1)
  assert.equal(view.revision, changed)
  assert.equal(view.servers[0].enabled, false)
  assert.equal(reads.length, 1)
  assert.deepEqual(writes, [{ deviceId, accessRevision, name: server.name, ifRevision: revision, change: toggle }])
  await assert.rejects(client.update(subject, input, available), { code: "revision_conflict" })
  assert.equal(writes.length, 1)
  stop()
})

test("a project update invalidates one editor, a global update also invalidates every inheriting view", async () => {
  const { client, load, push } = setup()
  const events = []
  const targets = [computer, one, two]
  await Promise.all(targets.map(target => load(target)))
  const detach = targets.map(target => client.observe(target, () => events.push(target.workspace)))
  push("/one")
  push("/one")
  assert.deepEqual(events, ["/one"])
  push(null, "e".repeat(32))
  assert.deepEqual(events, ["/one", undefined, "/one", "/two"])
  for (const stop of detach) stop()
})

test("a status-only project override can be reset without unsetting any global configuration", async () => {
  const row = { ...inherited, source: "override" }
  const input = mcpIntent({ ...mcpForm(row), enabled: "inherit" }, row)
  assert.deepEqual(input, { kind: "settings", patch: { enabled: null } })
  assert.throws(() => mcpIntent({ ...mcpForm(row), timeout: "240" }, row))
  assert.throws(() => mcpIntent({ ...mcpForm(row), command: "private" }, row))
  const { client, load, writes } = setup({
    read: () => page(one.workspace, row),
    write: () => ({ deviceId, workspace: one.workspace, revision: changed, changed: true, restartRequired: true, removed: server.name }),
  })
  await load(one)
  const target = { ...one, name: server.name, ifRevision: revision }
  assert.equal((await client.update(target, input, available)).removed, server.name)
  assert.deepEqual(writes, [{ deviceId, accessRevision, workspace: one.workspace, name: server.name, ifRevision: revision, change: input }])
})

test("editing individual keys never clears unrelated entries or changes a credential target implicitly", () => {
  const draft = mcpForm(server)
  const variables = [{ key: "TOKEN", value: secret, remove: false }, { key: "OLD", value: "", remove: true }]
  const edit = mcpIntent({ ...draft, variables }, server)
  assert.deepEqual(edit, { kind: "edit", transport: "stdio", env: { TOKEN: secret, OLD: null } })
  assert.deepEqual(mcpIntent({ ...draft, clearVariables: true }, server), { kind: "edit", transport: "stdio", env: null })
  for (const patch of [{ command: "new" }, { args: "new" }, { clearArgs: true }, { transport: "http" }, { timeout: "0" }]) {
    assert.throws(() => mcpIntent({ ...draft, ...patch }, server))
  }
  const http = { ...server, transport: "http", envCount: 0, headerCount: 1, hasUrl: true }
  assert.throws(() => mcpIntent({ ...mcpForm(http), variables: [variables[0], { ...variables[0], key: "token" }] }, http))
  for (const value of ["!command", "$ENV", "line\nfeed"]) {
    assert.throws(() => mcpIntent({ ...draft, variables: [{ ...variables[0], value }] }, server))
  }
  for (const url of ["http://remote.invalid", "file:///example", "https://user@provider.invalid"]) {
    assert.throws(() => mcpIntent({ ...mcpForm(), transport: "http", name: "provider", url, variables }))
  }
})

test("private MCP edits travel only in a bound authenticated envelope and raw values never enter a wire frame", async () => {
  const key = await keyForTest()
  const { load, client, writes } = setup({ key: () => key, write: () => receipt({ workspace: one.workspace,
    server: { ...server, source: "project", name: "tools", enabled: false, exposure: "codemode" } }) })
  const edit = mcpIntent({ ...mcpForm(), name: "tools", command: "sample-command",
    args: "one argument\n\nC:\\sample", variables: [{ key: "INPUT", value: secret, remove: false }] })
  await load(one)
  await client.update({ ...one, ifRevision: revision, name: "tools" }, edit, available)
  const [wire] = writes
  assert.doesNotMatch(JSON.stringify(wire), /local-fixture-only|sample-command|INPUT|one argument/)
  const inner = JSON.parse(await decryptCtText(key, wire.change.body.ct))
  assert.ok(isMcpEnvelope(inner))
  assert.deepEqual(inner, {
    type: "mcp.edit", deviceId, workspace: one.workspace, name: "tools", ifRevision: revision,
    binding: wire.change.binding, edit,
  })
  assert.deepEqual(inner.edit.args, ["one argument", "", "C:\\sample"])
})

test("no plaintext fallback on missing, rotated, mismatched or withdrawn keys and stale editor scopes", async () => {
  const key = await keyForTest()
  const edit = { kind: "edit", transport: "stdio", description: secret }
  for (const auth of ["key", "token", "shared", undefined]) {
    const ui = setup({ key: () => auth === "key" ? null : key })
    ui.client.roster([{ ...device, auth }])
    await ui.load()
    await assert.rejects(ui.client.update(subject, edit, available), { code: "crypto_required" })
    assert.equal(ui.writes.length, 0)
  }
  for (const reason of ["roster", "scope", "logout", "rotation", "dismiss"]) {
    let held = key, open = true
    const ui = setup({ key: () => held })
    await ui.load()
    const job = ui.client.update(subject, edit, () => open)
    if (reason === "roster") ui.client.roster([{ ...device, accessRevision: changed }])
    if (reason === "scope") ui.push(null)
    if (reason === "logout") ui.client.disconnect()
    if (reason === "rotation") held = null
    if (reason === "dismiss") open = false
    await assert.rejects(job)
    assert.equal(ui.writes.length, 0)
  }
})

test("after a local edit only a deliberate next page rebuilds the stale cursor", async () => {
  const rows = Array.from({ length: 116 }, (_, i) => ({ ...server, name: "s" + i }))
  let current = revision
  const ui = setup({ read: params => {
    const start = params.cursor ? Number(params.cursor.split(".")[1]) : 0
    const servers = rows.slice(start, start + params.limit)
    const end = start + servers.length
    return { ...page(), revision: current, total: rows.length, servers, nextCursor: end < rows.length ? current.slice(0, 16) + "." + end : null }
  } })
  const read = before => readMcpWindow(ui.client, computer, "", signal, before)
  let view = await read()
  assert.equal(view.servers.length, MCP_VISIBLE)
  for (const nextCursor of [null, "a".repeat(16) + ".20", "a".repeat(16) + ".30"]) {
    await invalid(read({ ...view, nextCursor }))
  }
  assert.equal(ui.reads.length, 1, "a displaced continuation must not request a missing or repeated range")
  view = await read(view)
  const edited = { ...rows[0], enabled: false }
  view = patchMcpWindow(view, { from: revision, receipt: receipt({ server: edited }) })
  assert.equal(view.servers[0], edited)
  assert.equal(ui.reads.length, 2)
  current = changed
  rows[0] = edited
  view = await read(view)
  assert.equal(ui.reads[2].cursor, undefined)
  assert.equal(view.servers.length, 3 * MCP_VISIBLE)
  while (view.nextCursor) view = await read(view)
  assert.deepEqual(view.servers, rows)
})

test("a late or contradictory receipt requires review without reissuing the edit", async () => {
  for (const bad of [
    { workspace: "/one" }, { revision }, { deviceId: "other" }, { server },
    { server: { ...server, name: "other" } }, { revision, changed: false },
  ]) {
    const ui = setup({ write: () => receipt(bad) })
    await ui.load()
    const events = []
    const stop = ui.client.observe(computer, event => events.push(event))
    await assert.rejects(ui.client.update(subject, toggle, available), { code: "result_unknown" })
    await turn()
    assert.deepEqual(events, [undefined])
    assert.equal(ui.writes.length, 1)
    stop()
  }
})

test("limited remote command guidance is offered only when a process would be changed or enabled", () => {
  const denied = { code: "unsupported" }
  for (const change of [
    { kind: "settings", patch: { enabled: true } },
    { kind: "create", transport: "stdio" },
    { kind: "edit", transport: "stdio", args: [] },
    { kind: "edit", transport: "stdio", env: null },
  ]) assert.match(mcpError(denied, editsProcess(change, server)), /remote commands/)
  for (const change of [
    toggle, { kind: "remove" }, { kind: "settings", patch: { timeout: 15 } },
    { kind: "edit", transport: "stdio", description: "New" }, { kind: "create", transport: "http" },
  ]) assert.doesNotMatch(mcpError(denied, editsProcess(change, server)), /remote commands/)
})
