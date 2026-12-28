// File changes require the selected version, an authenticated computer
// result, and independent evidence from its committed catalog.
import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { observation, publisher } from "./helpers/catalog.cjs"
import { isMutationResult, isSessionFileFrame, isSessionFileData, isUpdateFrame } from "../protocol/personal.mts"

const base = { deviceId: "desk", sessionId: "report", fileRevision: "v1", clearedAt: 0 }
const original = observation({ id: base.sessionId, fileRevision: "v1", name: "Original" })
const ref = ({ deviceId, sessionId, fileRevision }) => ({ deviceId, sessionId, fileRevision })
const file = msg => msg.type === "session_file"
const removed = msg => msg.type === "update" && msg.op === "sessions.check" && msg.data.removed.includes(base.sessionId)

async function app(t, options = {}, device = {}) {
  const harness = await openDataRelay(options)
  t.after(harness.close)
  const { relay, connect } = harness
  const pc = await connect([], "local")
  pc.send({ type: "device_register", device: {
    sessionAccess: "all",
    name: "Desktop", id: base.deviceId, platform: "linux", requiresSealedContent: false, ...device,
  } })
  await pc.next(msg => msg.type === "room_list")
  const catalog = publisher(pc, base.deviceId)
  await catalog.publish([original])
  const a = await connect(), b = await connect()
  const current = () => relay.index.getSession("admin", base.deviceId, base.sessionId)
  const nextFile = async () => {
    const job = await pc.next(file)
    assert.ok(isSessionFileFrame(job))
    assert.deepEqual(ref(job), ref(base))
    for (const key of ["path", "cwd", "sessionPath", "id", "clearedAt", "adminToken", "idempotencyKey"]) {
      assert.ok(!Object.hasOwn(job, key))
    }
    return job
  }
  function respond(job, result, sender = pc) {
    sender.send({ type: "session_file_result", deviceId: job.deviceId, requestId: job.requestId, ...result })
  }
  return { ...harness, a, b, pc, respond, catalog, current, nextFile }
}

test("a confirmed trash operation scrubs index, transcript, live selection and cached preview on both viewers", async t => {
  const { relay, pc, respond, catalog, nextFile, current, a, b } = await app(t, { persistTranscripts: true }, { trash: true })
  const { sessionId, deviceId } = base
  const room = relay.rooms.get(sessionId)
  Object.assign(room, { accountId: "admin", deviceId, label: "Original" })
  relay.store.seedOrMerge(sessionId, [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }])
  relay.store.flushAll()
  const source = relay.store._file(sessionId)
  assert.ok(existsSync(source))
  const device = relay.devices.get(deviceId)
  relay.rooms.archiveCache.put(device, { id: sessionId, messages: [{ id: "a", role: "user", text: "Hi" }] }, "v1")
  const options = { idempotencyKey: randomUUID() }
  const params = { ...base, requireTrash: false }
  const first = a.mutate("sessions.delete", params, options)
  const request = await nextFile()
  assert.equal(request.requireTrash, true, "a device offering trash cannot be silently downgraded")
  assert.equal(request.op, "sessions.delete")
  assert.equal(current().name, "Original")
  assert.ok(existsSync(source))
  await catalog.publish([], { removed: [sessionId] })
  respond(request, { ok: true, data: { ...ref(base), method: "trash" } })
  const result = await first
  assert.ok(result.ok && isMutationResult(result), JSON.stringify(result))
  assert.equal(result.data.method, "trash")
  for (const peer of [a, b]) assert.ok(isUpdateFrame(await peer.next(removed)))
  assert.equal(relay.rooms.peek(sessionId), null)
  assert.equal(existsSync(source), false)
  assert.equal(relay.store.exists(sessionId), false)
  assert.equal(device.archives.size, 0)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  assert.deepEqual(Object.keys(current()).sort(), ["deleted", "id", "kind", "updatedAt"])
  const retry = await a.mutate("sessions.delete", params, options)
  assert.deepEqual(retry.data, result.data)
  assert.ok(!pc.messages.some(file))
})

test("host failure, a stale view, a missing row or a pending removal cannot cause another delete", async t => {
  const { a, pc, current, relay, catalog, nextFile, respond } = await app(t)
  for (const [overrides, code] of [
    [{ fileRevision: "v2" }, "revision_conflict"], [{ clearedAt: 1 }, "revision_conflict"],
    [{ sessionId: "absent" }, "session_not_found"], [{ deviceId: "other" }, "no_device"],
    [{ requireTrash: undefined }, "bad_args"], [{ sessionPath: "/tmp/secret" }, "bad_args"],
    [{ pathHint: "/other" }, "bad_args"], [{ room: "arbitrary" }, "bad_args"],
  ]) {
    const result = await a.mutate("sessions.delete", { ...base, requireTrash: true, ...overrides })
    assert.equal(result.error.code, code)
  }
  assert.ok(!pc.messages.some(file))
  const request = () => a.mutate("sessions.delete", { ...base, requireTrash: true })
  for (const code of ["trash_unavailable", "session_outside_root", "revision_conflict"]) {
    const pending = request()
    respond(await nextFile(), { ok: false, code })
    assert.equal((await pending).error.code, code)
    assert.equal(current().name, "Original")
    assert.ok(!a.messages.some(removed))
  }
  const { deviceId, sessionId } = base
  relay.rooms.cleanup.begin("admin", deviceId, [sessionId])
  assert.equal((await request()).error.code, "cleanup_pending")
  relay.rooms.cleanup.finish(deviceId, [sessionId], "admin")
  await catalog.publish([], { removed: [sessionId] })
  assert.equal((await request()).error.code, "session_not_found")
  await catalog.publish([original])
  assert.ok(current().clearedAt > 0)
  assert.equal((await request()).error.code, "revision_conflict")
  assert.ok(!pc.messages.some(file))
})

test("a written change needs a matching committed catalog even if the host sends success", async t => {
  const { a, current, nextFile, respond } = await app(t)
  const replies = [
    ["sessions.delete", { requireTrash: true }, { ...ref(base), method: "trash" }],
    ["sessions.delete", { requireTrash: true }, { ...ref(base), method: "unlink" }],
    ["sessions.rename", { name: "Changed" }, { ...ref(base), name: "Changed" }],
    ["sessions.fork", {}, { ...ref(base), session: {
      id: "other", name: "Changed", clearedAt: 0, updatedAt: 10, path: "/other", cwd: "/p", fileRevision: "fork-1",
      messageCount: 1, sizeBytes: 555, parentSession: original.path,
    } }],
  ]
  for (const [op, fields, data] of replies) {
    const request = a.mutate(op, { ...base, ...fields })
    respond(await nextFile(), { ok: true, data })
    const result = await request
    assert.ok(isMutationResult(result))
    assert.equal(result.error.code, "result_unknown")
    assert.equal(current().name, "Original")
    assert.equal(current().deleted, false)
    assert.ok(!a.messages.some(removed))
  }
})

test("an edit pins the file, rejects a conflicting launch, and joins an exact duplicate", async t => {
  const { relay, catalog, pc, nextFile, respond, a, b } = await app(t)
  const options = { idempotencyKey: randomUUID() }
  const rename = { ...base, name: "New report" }
  const first = a.mutate("sessions.rename", rename, options)
  const pending = await nextFile()
  assert.equal(pending.name, rename.name)
  const duplicate = b.mutate("sessions.rename", rename, options)
  const conflict = await b.mutate("sessions.rename", { ...rename, name: "Not permitted" }, options)
  assert.equal(conflict.error.code, "idempotency_conflict")
  assert.equal((await b.mutate("sessions.delete", { ...base, requireTrash: true })).error.code, "busy")
  b.send({ type: "command", command: "harness_start", id: "launch", deviceId: base.deviceId, args: { sessionId: base.sessionId } })
  assert.equal((await b.next(m => m.id === "launch")).code, "busy")
  assert.ok(!pc.messages.some(file))
  assert.equal(relay.devices.get(base.deviceId).fileWrites.size, 1)
  const next = { ...original, name: rename.name, fileRevision: "v2", updatedAt: 2 }
  await catalog.publish([next])
  const data = { ...ref(base), fileRevision: next.fileRevision, name: next.name }
  respond(pending, { ok: true, data })
  for (const item of await Promise.all([first, duplicate])) assert.deepEqual(item.data, data)
  assert.equal((await b.mutate("sessions.fork", base)).error.code, "revision_conflict")
  assert.equal(relay.devices.get(base.deviceId).fileWrites.size, 0)
})

test("an in-progress launch or online room refuses edits even if another viewer has stale offline state", async t => {
  const { relay, pc, a, b, connect } = await app(t)
  const { deviceId, sessionId } = base
  a.send({ type: "command", command: "harness_start", id: "first", deviceId, args: { sessionId } })
  const forwarded = await pc.next(msg => msg.type === "command" && msg.command === "harness_start")
  assert.equal(relay.devices.get(deviceId).startTarget, sessionId)
  assert.equal((await b.mutate("sessions.delete", { ...base, requireTrash: false })).error.code, "session_running")
  assert.ok(!pc.messages.some(file))
  const room = await connect([], "local")
  room.send({ type: "room_register", room: { id: sessionId, deviceId, label: "Live", instance: "one", epoch: 1, cwd: original.cwd } })
  await room.next(m => m.type === "room_registered")
  pc.send({ type: "command_result", id: forwarded.id, ok: true, data: { status: "started", roomId: sessionId } })
  assert.equal((await a.next(m => m.type === "ack" && m.id === "first")).ok, true)
  assert.equal(relay.devices.get(deviceId).startTarget, null)
  assert.equal((await b.mutate("sessions.rename", { ...base, name: "Updated" })).error.code, "session_running")
  assert.equal((await b.mutate("sessions.delete", { ...base, requireTrash: false })).error.code, "session_running")
  assert.ok(!pc.messages.some(file) && !room.messages.some(file))
})

for (const [label, patch] of [
  ["the ID moves to another file", { path: "/sessions/imported.jsonl", fileRevision: "new" }],
  ["a stale scan retains the old file revision", { fileRevision: base.fileRevision }],
  ["the record moves to a different workspace", { cwd: "/other", fileRevision: "other-version" }],
]) {
  test("rename remains unconfirmed when " + label, async t => {
    const { catalog, nextFile, respond, a } = await app(t)
    const name = "Monthly report"
    const pending = a.mutate("sessions.rename", { ...base, name })
    const job = await nextFile()
    const latest = { ...original, name, ...patch }
    await catalog.publish([latest])
    respond(job, { ok: true, data: { ...ref(base), fileRevision: latest.fileRevision, name } })
    assert.equal((await pending).error?.code, "result_unknown")
  })
}

test("a published fork must refer to the selected parent file and project", async t => {
  const { catalog, nextFile, respond, a, pc } = await app(t)
  for (const [i, changes] of [
    { parentSession: "/sessions/another.jsonl" }, { parentSession: null }, { cwd: "/another" },
  ].entries()) {
    const key = { idempotencyKey: randomUUID() }
    const pending = a.mutate("sessions.fork", base, key)
    const job = await nextFile()
    const child = {
      id: "child-" + i, path: "/sessions/child-" + i + ".jsonl", cwd: original.cwd, parentSession: original.path,
      name: "Copy", updatedAt: 11, messageCount: 1, sizeBytes: 200, fileRevision: "fork-" + i, ...changes,
    }
    await catalog.publish([child])
    respond(job, { ok: true, data: { ...ref(base), session: { ...child, clearedAt: 0 } } })
    assert.equal((await pending).error?.code, "result_unknown")
    assert.equal((await a.mutate("sessions.fork", base, key)).error?.code, "result_unknown")
    assert.ok(!pc.messages.some(file))
  }
})

test("a fork can finish while new messages are appended to the original conversation", async t => {
  const { catalog, nextFile, respond, a } = await app(t)
  const pending = a.mutate("sessions.fork", base)
  const job = await nextFile()
  const child = {
    id: "branched", path: "/sessions/branched.jsonl", cwd: original.cwd, parentSession: original.path,
    name: "Copy", updatedAt: 11, messageCount: 1, sizeBytes: 200, fileRevision: "fork-1",
  }
  await catalog.publish([child, { ...original, updatedAt: 12, messageCount: 3, fileRevision: "appended" }])
  const data = { ...ref(base), session: { ...child, clearedAt: 0 } }
  respond(job, { ok: true, data })
  assert.deepEqual((await pending).data, data)
})

test("the creator receives a fork locator only after the new session has been published", async t => {
  const { catalog, nextFile, respond, a, b } = await app(t)
  const create = a.mutate("sessions.fork", { ...base, entryId: "entry-3", position: "before" })
  const job = await nextFile()
  assert.equal(job.op, "sessions.fork")
  assert.equal(job.entryId, "entry-3")
  assert.equal(job.position, "before")
  const child = {
    id: "branch", path: "/sessions/branch.jsonl", cwd: original.cwd, parentSession: original.path, name: null,
    updatedAt: 99, messageCount: 2, sizeBytes: 500, fileRevision: "branch_1",
  }
  await catalog.publish([child])
  const data = { ...ref(base), session: { ...child, clearedAt: 0 } }
  respond(job, { ok: true, data })
  const receipt = await create
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.deepEqual(receipt.data, data)
  assert.equal((await b.call("sessions.list", { deviceId: base.deviceId })).total, 2)
  assert.ok(!b.messages.some(m => m.op === "sessions.fork"))
  assert.ok(!JSON.stringify(receipt).includes("firstMessage"))
})

test("unloaded session export is complete, scoped, cancellable and protected against stale responses", async t => {
  const { catalog, nextFile, respond, a, b, pc } = await app(t)
  const op = "sessions.export"
  const text = "Private details. 你好！"
  const data = { ...ref(base), text, format: "text", bytes: Buffer.byteLength(text), chars: text.length }
  assert.ok(isSessionFileData(op, data))
  const first = a.call(op, base)
  respond(await nextFile(), { ok: true, data })
  assert.deepEqual(await first, data)
  for (const change of [{ chars: 1 }, { bytes: 10 }, { format: "jsonl" }, { sessionId: "other" }, { truncated: true }]) {
    const next = a.request(op, base)
    respond(await nextFile(), { ok: true, data: { ...data, ...change } })
    assert.equal((await next).error.code, "invalid_response")
  }
  a.send({ type: "query", id: "closing", op, params: a.scoped(op, base) })
  const cancelled = await nextFile()
  a.send({ type: "cancel", op, id: "closing" })
  assert.equal((await pc.next(msg => msg.type === "session_file_cancel")).requestId, cancelled.requestId)
  respond(cancelled, { ok: true, data })
  const stale = a.request(op, base)
  const request = await nextFile()
  await catalog.publish([{ ...original, fileRevision: "newer" }])
  respond(request, { ok: true, data })
  assert.equal((await stale).error.code, "revision_conflict")
  assert.ok(!a.messages.some(msg => msg.id === "closing"))
  await b.call("roster.get")
  assert.ok(!JSON.stringify(b.messages).includes("Private details"))
})

test("a token connection cannot authorize an export with a guessed binding", async t => {
  const { a, pc } = await app(t, {}, { requiresSealedContent: true })
  const op = "sessions.export"
  assert.equal((await a.request(op, base)).error.code, "crypto_required")
  const params = { ...base, format: "jsonl", binding: randomUUID().replaceAll("-", "") }
  assert.equal((await a.request(op, params)).error.code, "crypto_required")
  assert.equal(pc.messages.some(file), false)
})

test("an offline computer never falls back to a live room with a similar workspace", async t => {
  const { a, pc, connect } = await app(t)
  const other = await connect([], "local")
  other.send({ type: "room_register", room: { id: "nearby", deviceId: base.deviceId, label: "Other",
    cwd: original.cwd, instance: "other", epoch: 1 } })
  await other.next(m => m.type === "room_registered")
  const close = once(pc.socket, "close")
  pc.socket.close()
  await close
  for (const [op, fields] of [
    ["sessions.delete", { requireTrash: true }], ["sessions.rename", { name: "New" }], ["sessions.fork", {}],
  ]) {
    const result = await a.mutate(op, { ...base, ...fields })
    assert.equal(result.error.code, "device_offline")
  }
  assert.equal((await a.request("sessions.export", base)).error.code, "device_offline")
  assert.ok(!other.messages.some(msg => msg.type === "command" || file(msg)))
})

test("remote file edits enforce the same management policy as profile updates", async t => {
  const adminToken = randomUUID()
  const { pc, a, nextFile, respond } = await app(t, { requireAdminForCommands: true, adminToken })
  for (const [op, fields] of [
    ["sessions.delete", { requireTrash: true }], ["sessions.rename", { name: "New" }], ["sessions.fork", {}],
  ]) {
    const edit = { ...base, ...fields }
    assert.equal((await a.mutate(op, edit)).error.code, "admin_required")
    assert.ok(!pc.messages.some(file))
    const allowed = a.mutate(op, edit, { adminToken })
    const forwarded = await nextFile()
    assert.ok(!JSON.stringify(forwarded).includes(adminToken))
    respond(forwarded, { ok: false, code: "session_switched" })
    assert.equal((await allowed).error.code, "session_switched")
  }
})
