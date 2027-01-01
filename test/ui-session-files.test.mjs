// Session action intents and wire receipts use the same typed transport
// as the browser. No real account, disk, model, or external socket.
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { isMutationFrame, isQueryFrame } from "../ui/src/relay/data/contract.generated.ts"
import { SessionFiles, fileReference } from "../ui/src/relay/data/sessionFiles.ts"
import { currentSessionIntent, reviewedIntent, selectedRow, sessionIntent } from "../ui/src/pi/model/sessionActions.ts"
import { sealCtText } from "../ui/src/relay/contentDecrypt.ts"

const accessRevision = "a".repeat(32)
const owner = { accessRevision, loginId: "login", relayId: "local", accountId: "account" }
const row = { accessRevision, id: "report", deviceId: "laptop", path: "/private/report.jsonl", fileRevision: "v1", clearedAt: 7 }
const target = fileReference(owner, row)
const identity = { deviceId: row.deviceId, sessionId: row.id, fileRevision: row.fileRevision }
const expected = { ...identity, accessRevision, clearedAt: row.clearedAt }
const branch = {
  id: "other", fileRevision: "fork1", clearedAt: 0, path: "/private/other.jsonl", cwd: "/work",
  name: "Branch", updatedAt: 1, messageCount: 2, sizeBytes: 100, parentSession: row.path,
}
const text = "Zürich 🐈\n"
const readable = { ...identity, format: "text", bytes: Buffer.byteLength(text), chars: text.length, text }
const abort = () => new AbortController()
const signal = () => abort().signal
const invalid = task => assert.rejects(task, { code: "invalid_response" })

function rig(t, options = {}, authorize) {
  const client = new QueryClient()
  const messages = []
  const refreshes = []
  const socket = { readyState: 1, send: raw => messages.push(JSON.parse(raw)) }
  const access = { current: () => true, sealed: false, trash: true, key: null, ...options }
  client.connect(socket, { acceptsFrame: () => true }, authorize)
  t.after(() => client.disconnect())
  const files = new SessionFiles(client, () => access, id => refreshes.push(id))
  const receive = (answer, request = messages.at(-1)) => {
    const { id, op } = request
    assert.ok(client.receive(socket, { type: "result", id, op, ...answer }))
  }
  const ok = (data, request) => receive({ ok: true, data }, request)
  const error = code => receive({ ok: false, error: { code, message: code, retryable: true } })
  return { files, messages, refreshes, client, ok, error }
}

test("a deeper search selection cannot migrate to a same-ID copy, another login, or a newer generation", () => {
  const relay = {
    sidebarOwner: owner, settingsSession: { id: owner.loginId, current: () => true },
    selectedDeviceId: row.deviceId, roomId: "live", devices: [{ id: row.deviceId, sessionAccess: "projects", accessRevision, trash: true }],
    listedSessions: [], lazySession: null,
  }
  assert.equal(selectedRow(relay, row.id), undefined)
  const source = { ...row }
  const action = sessionIntent(relay, source, { entryId: "from", position: "at" })
  source.id = "other"
  source.fileRevision = "v2"
  assert.equal(action.row.id, row.id)
  assert.deepEqual(action.ref, target)
  assert.ok(Object.isFrozen(action) && Object.isFrozen(action.ref) && Object.isFrozen(action.point))
  assert.ok(currentSessionIntent(relay, action))
  for (const changed of [
    { devices: [{ ...relay.devices[0], accessRevision: "b".repeat(32) }] },
    { devices: [{ id: row.deviceId }] },
    { settingsSession: { id: "relogin", current: () => true } },
    { settingsSession: { ...relay.settingsSession, current: () => false } },
    { sidebarOwner: { ...owner, relayId: "other" } }, { sidebarOwner: { ...owner, accountId: "other" } },
    { selectedDeviceId: "other", listedSessions: [{ ...row }] }, { roomId: row.id },
  ]) assert.equal(currentSessionIntent({ ...relay, ...changed }, action), false)
  const selected = { ...relay, roomId: row.id, lazySession: row, listedSessions: [{ ...row, fileRevision: "v0" }] }
  assert.equal(selectedRow(selected, row.id), row)
  assert.equal(sessionIntent(selected, row).live, false)
  assert.equal(sessionIntent({ ...selected, lazySession: null }, row).live, true)
  for (const changed of [{ id: "other" }, { clearedAt: 8 }, { fileRevision: null }]) {
    assert.equal(reviewedIntent(action, { ...row, ...changed }), null)
  }
  const fresh = reviewedIntent(action, { ...row, name: "Renamed", firstMessageEnc: "ct", fileRevision: "v2" })
  assert.equal(fresh.row.title, "Renamed")
  assert.ok(fresh.ref.sealed)
  assert.equal(fresh.ref.fileRevision, "v2")
  assert.equal(action.ref.fileRevision, "v1")
})

test("a file lookup never substitutes a path or silently upgrades a generation", async t => {
  const { files, messages, ok } = rig(t)
  const unknown = { ...target, fileRevision: null }
  for (const task of [
    files.rename(unknown, "Draft"), files.fork(unknown), files.delete(unknown, true), files.export(unknown, "text", signal()),
  ]) await assert.rejects(task, { code: "sync_required" })
  assert.equal(messages.length, 0)
  const read = data => {
    const task = files.lookup(unknown, signal())
    assert.deepEqual(messages.at(-1).params, { accessRevision, deviceId: row.deviceId, sessionId: row.id })
    ok({ deviceId: row.deviceId, revision: "r".repeat(16), session: {
      id: row.id, name: "Latest", fileRevision: "v2", path: row.path, parentSession: null, firstMessage: null, cwd: "/work",
      updatedAt: 1, messageCount: 2, sizeBytes: 123, active: false, online: false, clearedAt: row.clearedAt, ...data,
    } })
    return task
  }
  await invalid(read({ id: "other" }))
  await assert.rejects(read({ clearedAt: 9 }), { code: "replaced" })
  await assert.rejects(read({ fileRevision: null }), { code: "sync_required" })
  assert.equal((await read()).fileRevision, "v2")
  assert.deepEqual(messages.map(f => f.op), Array(4).fill("sessions.get"))
})

test("one operation per file, one receipt per mutation and no target hints leave the browser", async t => {
  const { files, messages, ok, refreshes } = rig(t)
  const rename = files.rename({ ...target, path: row.path }, "  Edited  ")
  await assert.rejects(files.fork(target), { code: "busy" })
  await assert.rejects(files.delete(target, true), { code: "busy" })
  assert.equal(messages.length, 1)
  assert.ok(isMutationFrame(messages[0]))
  assert.deepEqual(messages[0].params, { ...expected, name: "Edited" })
  ok({ ...identity, fileRevision: "v2", name: "Edited" })
  assert.equal((await rename).fileRevision, "v2")
  const point = { entryId: "reply", position: "at" }
  const fork = files.fork(target, { ...point, cwd: "untrusted", path: "other" })
  assert.deepEqual(messages[1].params, { ...expected, ...point })
  ok({ ...identity, session: branch })
  assert.deepEqual((await fork).session, branch)
  await assert.rejects(files.delete(target, false), { code: "trash_unavailable" })
  const remove = files.delete(target, true)
  assert.deepEqual(messages[2].params, { ...expected, requireTrash: true })
  ok({ ...identity, method: "trash" })
  assert.equal((await remove).method, "trash")
  assert.equal(new Set(messages.map(m => m.idempotencyKey)).size, 3)
  assert.equal(messages.some(m => JSON.stringify(m).includes(row.path)), false)
  assert.deepEqual(refreshes, [])
})

test("an unchanged rename revision or a branch without a distinct parent cannot complete a file action", async t => {
  const { files, messages, ok, refreshes } = rig(t)
  const rename = files.rename(target, "Edited")
  ok({ ...identity, name: "Edited" })
  await assert.rejects(rename, { code: "result_unknown" })
  for (const parentSession of [null, branch.path]) {
    const fork = files.fork(target)
    ok({ ...identity, session: { ...branch, parentSession } })
    await assert.rejects(fork, { code: "result_unknown" })
  }
  assert.equal(messages.length, 3)
  assert.deepEqual(refreshes, Array(3).fill(row.deviceId))
})

test("a late signature after a device change cannot dispatch a pending action", async t => {
  let current = true, release
  const { files, messages } = rig(t, { current: () => current }, frame => new Promise(resolve => { release = () => resolve(frame) }))
  const remove = files.delete(target, true)
  current = false
  release()
  await assert.rejects(remove, { code: "session_switched" })
  assert.deepEqual(messages, [])
})

test("a wrong receipt, stale version or unconfirmed change causes one reconciliation and never repeats the edit", async t => {
  const { files, messages, refreshes, ok, error, client } = rig(t)
  for (const code of ["revision_conflict", "result_unknown", "already_applied", "cleanup_pending"]) {
    const edit = files.rename(target, "Edited")
    error(code)
    await assert.rejects(edit, { code })
  }
  for (const bad of [{ deviceId: "copy" }, { sessionId: "other" }, { fileRevision: "v2" }, { method: "unlink" }]) {
    const remove = files.delete(target, true)
    ok({ ...identity, method: "trash", ...bad })
    await assert.rejects(remove, { code: "result_unknown" })
  }
  const mismatch = files.rename(target, "Draft")
  ok({ ...identity, fileRevision: "v2", name: "Changed" })
  await assert.rejects(mismatch, { code: "result_unknown" })
  const fork = files.fork(target)
  ok({ ...identity, session: { ...branch, id: row.id } })
  await assert.rejects(fork, { code: "result_unknown" })
  const uncertain = files.fork(target)
  client.disconnect()
  await assert.rejects(uncertain, { code: "result_unknown" })
  await turn()
  assert.equal(messages.length, 11)
  assert.deepEqual(refreshes, Array(11).fill(row.deviceId))
})

test("unprotected exports require complete UTF-8 length, matching format, current access and correct identifiers", async t => {
  let current = true
  const { files, messages, ok } = rig(t, { current: () => current })
  const read = (patch = {}) => {
    const task = files.export(target, "text", signal())
    assert.ok(isQueryFrame(messages.at(-1)))
    assert.deepEqual(messages.at(-1).params, { ...expected, format: "text" })
    ok({ ...readable, ...patch })
    return task
  }
  assert.deepEqual(await read(), { text, bytes: readable.bytes, chars: text.length })
  for (const patch of [{ bytes: text.length }, { chars: Buffer.byteLength(text) }, { format: "jsonl" }, { sessionId: "other" },
    { deviceId: "elsewhere" }, { fileRevision: "v2" }, { text: text.slice(2) }]) await invalid(read(patch))
  const stale = read()
  current = false
  await assert.rejects(stale, { name: "AbortError" })
})

test("sealed exports are bound to one request and reject plaintext or replayed ciphertext", async t => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  const { files, messages, ok } = rig(t, { key })
  const file = { ...target, sealed: true }
  const start = () => files.export(file, "text", signal())
  const plain = start()
  ok(readable)
  await assert.rejects(plain, { code: "crypto_required" })
  const sealed = async patch => {
    const task = start()
    const { binding } = messages.at(-1).params
    const ct = await sealCtText(key, JSON.stringify({ type: "session.export", ...identity, format: "text", binding, text, ...patch }))
    const data = { ...readable, text: { enc: 1, ct } }
    ok(data)
    const result = await task
    return { data, result }
  }
  const first = await sealed()
  assert.equal(first.result.text, text)
  const replay = start()
  ok(first.data)
  await invalid(replay)
  for (const patch of [{ binding: "alternate" }, { sessionId: "other" }, { fileRevision: "v2" },
    { type: "search.results" }, { extra: "field" }, { format: "jsonl" }]) await invalid(sealed(patch))
  const bindings = new Set(messages.map(m => m.params.binding))
  assert.equal(bindings.size, messages.length)
  const locked = rig(t, { sealed: true })
  await assert.rejects(locked.files.export(target, "text", signal()), { code: "crypto_required" })
  assert.equal(locked.messages.length, 0)
})

test("closing an export dialog retires the read and drops its late result", async t => {
  const { files, messages, ok, client } = rig(t)
  const controller = abort()
  const read = files.export(target, "text", controller.signal)
  controller.abort()
  await assert.rejects(read, { name: "AbortError" })
  assert.deepEqual(messages.at(-1), { type: "cancel", id: messages[0].id, op: "sessions.export" })
  const next = files.export(target, "jsonl", signal())
  ok(readable, messages[0])
  ok({ ...readable, format: "jsonl" })
  assert.equal((await next).text, text)
  assert.equal(client.size, 0)
})

test("live and archived file previews bind ownership and content policy independently", async () => {
  const { protectedPreview, readFilePreview } = await import("../ui/src/relay/data/filePreview.ts")
  assert.equal(protectedPreview({}, {}, true), false)
  assert.equal(protectedPreview({}, {}, false), true)
  assert.equal(protectedPreview({ auth: "shared", requiresSealedContent: false }, {}, false), false)
  for (const device of [{ auth: "key" }, { requiresSealedContent: true }]) assert.equal(protectedPreview(device, {}, true), true)
  for (const room of [{ enc: true }, { requiresSealedContent: true }, { firstMessageEnc: "sealed" }]) {
    assert.equal(protectedPreview({ requiresSealedContent: false }, room, true), true)
  }
  const scope = { deviceId: "desk", sessionId: "work", cwd: "/home/project", current: () => true }
  const req = { command: "get_file", path: "file.txt", forceRefresh: true }
  const file = { data: "plain", encoding: "utf8", mimeType: "text/plain" }
  const calls = []
  const get = args => { calls.push(args); return file }
  await assert.rejects(readFilePreview({ ...scope, sealed: true, key: null }, req, get), { code: "crypto_required" })
  assert.deepEqual(calls, [])
  assert.equal(await readFilePreview({ ...scope, sealed: false, key: null }, req, get), file)
  assert.deepEqual(calls, [{ sessionId: scope.sessionId, cwd: scope.cwd, path: req.path, forceRefresh: true }])
  await assert.rejects(readFilePreview({ ...scope, sealed: false }, req, () => ({ enc: 1, ct: "invalid" })), { code: "invalid_response" })
})

test("sealed file and image previews reject cross-session results, mixed payloads and binding reuse", async () => {
  const { readFilePreview } = await import("../ui/src/relay/data/filePreview.ts")
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  const target = { deviceId: "desk", sessionId: "work", cwd: "/work" }
  let live = true
  const scope = { ...target, sealed: true, key, current: () => live }
  const seen = new Set()
  for (const [req, data] of [
    [{ command: "get_file", path: "notes/entry.md" }, { data: "ok", encoding: "utf8", mimeType: "text/plain" }],
    [{ command: "get_image", entryId: "image", blockIndex: 2 }, { data: "AAAA", mimeType: "image/png", entryId: "image", blockIndex: 2 }],
  ]) {
    let prior
    const read = (patch = {}, replay = false) => readFilePreview(scope, req, async args => {
      const { binding, cwd, sessionId, ...rest } = args
      assert.match(binding, /^[a-f0-9]{32}$/)
      assert.equal(seen.has(binding), false)
      seen.add(binding)
      assert.equal(cwd, target.cwd)
      assert.equal(sessionId, target.sessionId)
      const { command, ...locator } = req
      assert.deepEqual(rest, locator)
      if (replay) return prior
      const inner = { type: "file.preview", ...target, command, binding, ...locator, data, ...patch }
      prior = { enc: 1, ct: await sealCtText(key, JSON.stringify(inner)) }
      return prior
    })
    assert.deepEqual(await read(), data)
    await assert.rejects(read({}, true), { code: "invalid_response" })
    for (const patch of [
      { type: "session.export" }, { sessionId: "copy" }, { deviceId: "another" }, { cwd: "/other" },
      { command: "other" }, { binding: "unbound" }, { extra: "not in contract" },
      req.command === "get_image" ? { entryId: "wrong" } : { path: "/another/path" },
      req.command === "get_image" ? { data: { ...data, blockIndex: 3 } } : { data: { ...data, encoding: "binary" } },
    ]) await assert.rejects(read(patch), { code: "invalid_response" })
    await assert.rejects(readFilePreview(scope, req, () => data), { code: "crypto_required" })
    await assert.rejects(readFilePreview(scope, req, () => ({ ...prior, data })), { code: "crypto_required" })
    const delayed = read()
    live = false
    await assert.rejects(delayed, { code: "session_switched" })
    live = true
  }
})
