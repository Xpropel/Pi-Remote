import assert from "node:assert/strict"
import test from "node:test"
import { once } from "node:events"
import { openDataRelay } from "./helpers/data-relay.mjs"
import { publisher, holdCatalogCommit } from "./helpers/catalog.cjs"
import { ArchiveCache, ARCHIVE_MAX_BYTES } from "../relay/sessionArchive.js"
import { fetchPreview, discardPreview } from "../relay/previewRequests.js"
import { isResultFrame, isUpdateFrame } from "../protocol/personal.mts"
import protocol from "../protocol/v5.json" with { type: "json" }

const target = { deviceId: "pc", sessionId: "entry" }
const op = "sessions.preview"
const preview = m => m.type === "session_preview"
const cancelled = m => m.type === "session_preview_cancel"
const watch = (client, id, item = target) => client.call(op, item, id)
const stop = (client, id) => client.send({ type: "cancel", op, id })
const body = (id, text) => ({ id, messages: [{ id: "start", role: "user", text }] })
const reply = (read, text) => ({
  type: "session_archive", deviceId: read.deviceId, previewId: read.previewId, fileRevision: read.fileRevision,
  session: body(read.sessionId, text),
})
async function barrier(client) {
  const received = once(client.socket, "pong")
  client.socket.ping()
  await received
}
async function update(peer, id) {
  const frame = await peer.next(m => m.type === "update" && m.id === id)
  assert.ok(isUpdateFrame(frame))
  assert.equal(isResultFrame(frame), false)
  assert.equal(frame.op, op)
  assert.ok(frame.ok)
  return frame.data
}

async function setup(t, sealed = false) {
  const { relay, close, connect } = await openDataRelay()
  t.after(close)
  const host = await connect([], "local")
  const register = (pc, overrides) => pc.send({ type: "device_register", device: {
    sessionAccess: "all",
    id: "pc", platform: "linux", name: "Workstation", requiresSealedContent: sealed, ...overrides,
  } })
  register(host)
  await host.next()
  const write = publisher(host)
  await write.publish(["entry", "other"])
  const device = relay.devices.get("pc")
  return { relay, host, write, connect, device, register }
}

test("only the selected file is readable and the final cancellation abandons a shared read", async t => {
  const { host, device, connect } = await setup(t)
  const a = await connect(), b = await connect(), bystander = await connect()
  assert.equal((await watch(a, "a")).state, "loading")
  const read = await host.next(preview)
  assert.equal(read.fileRevision, "snapshot-10")
  assert.equal((await watch(b, "b")).state, "loading")
  await barrier(host)
  assert.equal(host.messages.filter(preview).length, 0)
  stop(a, "a")
  await a.call("roster.get")
  assert.equal(device.conn._previewRequests.size, 1)
  host.send(reply(read, "Only B can see this"))
  const data = await update(b, "b")
  assert.equal(data.state, "ready")
  assert.deepEqual(data.session, body(target.sessionId, "Only B can see this"))
  for (const viewer of [a, bystander]) {
    await viewer.call("roster.get")
    assert.ok(!JSON.stringify(viewer.messages).includes("Only B"))
  }
  const cached = await watch(a, "cached")
  assert.deepEqual(cached, data)
  assert.equal((await watch(a, "new", { ...target, sessionId: "other" })).state, "loading")
  const next = await host.next(preview)
  stop(a, "cached")
  await a.call("roster.get")
  assert.equal(device.conn._previewRequests.size, 1)
  stop(a, "new")
  const cancellation = await host.next(cancelled)
  assert.equal(cancellation.previewId, next.previewId)
  assert.equal(device.conn._previewRequests.size, 0)
  host.send(reply(next, "Late arrival"))
  await barrier(host)
  assert.ok(!device.archives.has("other"))
  assert.equal((await watch(bystander, "late-login")).state, "ready")
  assert.ok(!host.messages.some(preview))
})

test("a new verified file version invalidates pending and cached reads without refreshing unrelated files", async t => {
  const { host, write, connect, device } = await setup(t)
  const viewer = await connect()
  await watch(viewer, "track")
  const original = await host.next(preview)
  const shift = fileRevision => write.publish([{ id: "entry", updatedAt: 1, fileRevision }])
  await shift("second")
  assert.equal((await host.next(cancelled)).previewId, original.previewId)
  const current = await host.next(preview)
  assert.equal(current.fileRevision, "second")
  assert.equal((await update(viewer, "track")).state, "loading")
  for (const invalid of [
    reply(original, "previous"),
    { ...reply(current, "previous"), fileRevision: "old" },
    { ...reply(current, "incomplete"), previewId: undefined },
    { ...reply(current, "other"), deviceId: "different" },
  ]) host.send(invalid)
  await barrier(host)
  assert.ok(device.conn._previewRequests.has("entry"))
  host.send(reply(current, "revised"))
  assert.deepEqual((await update(viewer, "track")).session, body("entry", "revised"))
  await shift("second")
  await write.publish([{ id: "other", fileRevision: "new" }])
  await write.publish([{ id: "entry", updatedAt: 1, active: true, fileRevision: "second" }])
  await barrier(host)
  assert.equal(host.messages.filter(preview).length, 0)
  assert.equal(device.archives.size, 1)
  await shift("third")
  assert.equal(device.archives.size, 0)
  const fresh = await host.next(preview)
  await update(viewer, "track")
  host.send({ ...reply(fresh, ""), session: { id: "entry", messages: [] } })
  assert.deepEqual((await update(viewer, "track")).session.messages, [])
  await write.publish([], { removed: ["entry"] })
  assert.equal((await update(viewer, "track")).code, "cleanup_pending")
  assert.equal(device.archives.size, 0)
  assert.equal((await watch(viewer, "gone")).code, "not_found")
})

test("host failures, hidden fields and oversized bodies produce a correlated terminal state", async t => {
  const { host, connect } = await setup(t)
  const viewer = await connect()
  for (const code of ["not_found", "payload_too_large", "crypto_required", "session_switched", "private_error"]) {
    await watch(viewer, "attempt")
    const read = await host.next(preview)
    const { previewId, fileRevision, sessionId, deviceId } = read
    host.send({ type: "session_preview_result", previewId, fileRevision, sessionId, deviceId, ok: false, code })
    const status = await update(viewer, "attempt")
    stop(viewer, "attempt")
    assert.equal(status.state, "unavailable")
    assert.equal(status.code, code === "private_error" ? "invalid_response" : code)
  }
  for (const [session, code] of [
    [{ ...body("entry", "one"), unknown: "path" }, "invalid_response"],
    [{ id: "entry", messages: [{ id: "m", role: "tool", text: "x" }] }, "invalid_response"],
    [body("entry", "会".repeat(ARCHIVE_MAX_BYTES / 2)), "payload_too_large"],
  ]) {
    await watch(viewer, "retry")
    host.send({ ...reply(await host.next(preview), "ignored"), session })
    assert.equal((await update(viewer, "retry")).code, code)
    stop(viewer, "retry")
  }
})

test("a sealed file never sends plaintext or an unsolicited body to viewers", async t => {
  const { host, connect, device } = await setup(t, true)
  const plain = await connect(), capable = await connect(["crypto.content"])
  assert.equal((await watch(plain, "plain")).code, "crypto_required")
  await watch(capable, "selected")
  const first = await host.next(preview)
  host.send(reply(first, "unsafe"))
  assert.equal((await update(capable, "selected")).code, "crypto_required")
  assert.ok(!device.archives?.size)
  await watch(capable, "retry")
  const read = await host.next(preview)
  const sealed = { id: "entry", enc: 1, ct: "sealed message", messages: [], firstMessage: { enc: 1, ct: "sealed preview" } }
  host.send({ ...reply(read, ""), session: sealed })
  assert.deepEqual((await update(capable, "retry")).session, sealed)
  host.send(reply(read, "unsolicited"))
  await barrier(host)
  const later = await connect(["crypto.content"])
  await later.call("roster.get")
  assert.ok(!JSON.stringify(later.messages).includes("sealed message"))
  assert.deepEqual((await watch(later, "late")).session, sealed)
  assert.equal((await watch(plain, "still-plain")).code, "crypto_required")
  assert.ok(!JSON.stringify(plain.messages).includes("sealed message"))
})

test("an oversized sealed excerpt cannot turn a blocked preview into a plaintext read", async t => {
  const { host, write, connect } = await setup(t)
  const item = length => ({ id: "entry", firstMessageEnc: { enc: 1, ct: "A".repeat(length) } })
  const saved = item(8192)
  await write.publish([saved])
  const viewer = await connect()
  assert.equal((await watch(viewer, "blocked")).code, "crypto_required")
  const receipt = await write.submit(write.make([item(8196)]))
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
  assert.equal(receipt.code, "bad_args")
  assert.deepEqual((await viewer.call("sessions.get", target)).session.firstMessage, saved.firstMessageEnc)
  assert.equal((await watch(viewer, "recheck")).code, "crypto_required")
})

test("a replacement computer cannot inherit cached data, reads or the previous socket's response channel", async t => {
  const { host, connect, register, device, relay } = await setup(t)
  const viewer = await connect()
  await watch(viewer, "replace")
  host.send(reply(await host.next(preview), "prior"))
  await update(viewer, "replace")
  assert.ok(relay.rooms.archiveCache.bytes > 0)
  const next = await connect([], "local")
  register(next)
  await next.next()
  assert.equal((await update(viewer, "replace")).code, "device_offline")
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  await publisher(next).publish(["entry"])
  const read = await next.next(preview)
  assert.equal((await update(viewer, "replace")).state, "loading")
  next.send(reply(read, "current"))
  assert.deepEqual((await update(viewer, "replace")).session, body("entry", "current"))
  assert.equal(device.archives.size, 1)
})

async function bulkPreview(t) {
  const app = await setup(t)
  const rows = ["entry", "other", ...Array.from({ length: 298 }, (_, i) => "bulk-" + i)]
  const full = { full: true }
  assert.ok((await app.write.publish(rows, full)).catalogDigest)
  const viewer = await app.connect()
  assert.equal((await watch(viewer, "tracking")).state, "loading")
  app.host.send(reply(await app.host.next(preview), "cached preview"))
  await update(viewer, "tracking")
  assert.ok(app.device.archives.has("entry"))
  return { ...app, rows, full, viewer }
}

test("a small edit in a large catalog evicts only touched previews after publication", async t => {
  const { relay, write, host, device, rows, full, connect } = await bulkPreview(t)
  const peer = await connect()
  const other = { ...target, sessionId: "other" }
  assert.equal((await watch(peer, "other", other)).state, "loading")
  host.send(reply(await host.next(preview), "other preview"))
  await update(peer, "other")
  stop(peer, "other")
  await barrier(peer)
  const hold = holdCatalogCommit(t, relay)
  rows[1] = { id: "other", firstMessageEnc: { enc: 1, ct: "locked" } }
  const publication = write.publish(rows, full)
  try {
    await hold.ready(publication)
    assert.equal(device.archives.size, 2)
  } finally { hold.release() }
  const receipt = await publication
  assert.ok(receipt.catalogDigest)
  assert.deepEqual([...device.archives.keys()], ["entry"])
  assert.equal((await watch(peer, "private", other)).code, "crypto_required")
  assert.equal((await watch(peer, "unaffected")).state, "ready")
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
  // A wider change has no per-file invalidation list and must evict all.
  for (let i = 2; i < 67; i++) rows[i] = { id: rows[i], fileRevision: "changed" }
  await write.publish(rows, full)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
})

test("worker exit after COMMIT retires the prior preview and revalidates the durable change", async t => {
  const { relay, write, host, device, rows, full, viewer } = await bulkPreview(t)
  assert.ok(relay.rooms.archiveCache.put(device, body("other", "unchanged preview"), "snapshot-10"))
  const before = device.libraryRev
  const hold = holdCatalogCommit(t, relay)
  rows[0] = { id: "entry", fileRevision: "revised" }
  const frame = write.make(rows, full)
  const publication = write.submit(frame)
  try {
    await hold.ready(publication)
    await relay.rooms.catalogImports.worker.terminate()
  } finally { hold.release() }
  assert.equal((await publication).code, "write_failed")
  assert.equal(relay.index.getSession("admin", "pc", "entry").fileRevision, "revised")
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  assert.ok(device.libraryRev > before)
  assert.equal((await update(viewer, "tracking")).state, "loading")
  assert.equal((await host.next(preview)).fileRevision, "revised")
  assert.ok((await write.submit(frame)).ok, "the unacknowledged sequence remains retryable")
})

test("worker exit before COMMIT cannot publish a staged file revision", async t => {
  const { relay, write, host, device, rows, full, viewer } = await bulkPreview(t)
  const before = device.libraryRev
  const worker = relay.rooms.catalogImports.worker
  const post = worker.postMessage
  t.mock.method(worker, "postMessage", function (message, ...args) {
    if (message.type === "decide" && message.ok) return void worker.terminate()
    return post.call(this, message, ...args)
  })
  rows[0] = { id: "entry", fileRevision: "uncommitted" }
  const frame = write.make(rows, full)
  assert.equal((await write.submit(frame)).code, "write_failed")
  assert.equal(device.libraryRev, before)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  const current = await viewer.call("sessions.get", target)
  assert.equal(current.session.fileRevision, "snapshot-10")
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
  assert.ok((await write.submit(frame)).ok)
  assert.equal((await host.next(preview)).fileRevision, "uncommitted")
})

for (const change of ["replacement", "narrower grant", "disconnect"]) {
  test("a previous publisher cannot re-open a preview after " + change, async t => {
    const { relay, host, write, device, rows, full, viewer, connect, register } = await bulkPreview(t)
    const replacement = change === "disconnect" ? null : await connect([], "local")
    const restricted = change === "narrower grant"
    const hold = holdCatalogCommit(t, relay)
    rows[1] = { id: "other", fileRevision: "other-change" }
    const publication = write.submit(write.make(rows, full)).catch(error => {
      assert.match(error.message, /Closed while awaiting a frame/)
      return null
    })
    try {
      await hold.ready(publication)
      if (replacement) {
        register(replacement, restricted ? { sessionAccess: "projects", projects: ["/different"] } : {})
        await replacement.next(m => m.type === "room_list")
      } else host.socket.terminate()
      const state = await viewer.next(m => m.type === "update" && m.id === "tracking")
      assert.equal(state.error?.code ?? state.data.code, restricted ? "access_changed" : "device_offline")
      assert.equal(device.archives.size, 0)
    } finally { hold.release() }
    assert.equal(await publication, null)
    await viewer.call("roster.get")
    const page = await viewer.call("sessions.list", { deviceId: "pc" })
    assert.equal(page.total, restricted ? 0 : rows.length)
    if (!replacement) return assert.equal(device.online, false)
    await barrier(replacement)
    assert.equal(replacement.messages.some(preview), false)
    if (restricted) return
    await publisher(replacement).publish(["entry"])
    assert.equal((await replacement.next(preview)).sessionId, "entry")
    assert.equal((await update(viewer, "tracking")).state, "loading")
  })
}

test("an import that loses its account during publication cannot announce or retain that account's previews", async t => {
  const { relay, write, host, device, rows, full } = await bulkPreview(t)
  const before = device.libraryRev
  rows[1] = { id: "other", fileRevision: "changed" }
  const hold = holdCatalogCommit(t, relay)
  const publication = write.submit(write.make(rows, full))
  try {
    await hold.ready(publication)
    device.accountId = "other-account"
  } finally { hold.release() }
  assert.equal((await publication).code, "device_mismatch")
  assert.equal(device.libraryRev, before)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
})

test("a stalled file read is retired independently of a replacement read", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const frames = [], statuses = []
  const conn = { readyState: 1, send: text => frames.push(JSON.parse(text)) }
  const device = { id: "pc", accountId: "admin", online: true, conn }
  const viewer = {
    _state: { accountId: "admin" }, readyState: 1, send: text => statuses.push(JSON.parse(text)),
    _preview: { deviceId: "pc", id: "entry", requestId: "watch", started: true },
  }
  const rooms = { viewers: new Set([viewer]) }
  const wait = protocol.limits.sessionPreviewWaitMs
  fetchPreview(device, "entry", rooms, {}, "first")
  t.mock.timers.tick(wait - 10)
  fetchPreview(device, "entry", rooms, {}, "second")
  t.mock.timers.tick(10)
  assert.equal(statuses.length, 0)
  assert.equal(frames.filter(cancelled).length, 1)
  t.mock.timers.tick(wait)
  assert.equal(conn._previewRequests.size, 0)
  assert.equal(statuses.length, 1)
  assert.equal(statuses[0].data.code, "timeout")
  assert.equal(frames.filter(cancelled).length, 2)
  fetchPreview(device, "entry", rooms, {}, "third")
  discardPreview(conn, "entry")
  t.mock.timers.tick(2 * wait)
  assert.equal(statuses.length, 1)
})

test("preview memory is bounded across all computers with LRU touch, stale eviction and release", () => {
  const a = { id: "a", conn: {} }, b = { id: "b", conn: {} }
  const cache = new ArchiveCache({ maxBytes: 2400, maxItems: 2 })
  assert.ok(cache.put(a, body("one", "a"), "v1"))
  assert.ok(cache.put(b, body("two", "b"), "v1"))
  assert.ok(cache.get(a, "one", "v1"))
  assert.ok(cache.put(b, body("three", "c"), "v1"))
  assert.equal(cache.get(b, "two", "v1"), null)
  assert.ok(cache.get(a, "one", "v1"))
  assert.equal(cache.get(a, "one", "v2"), null)
  assert.equal(cache.lru.size, 1)
  assert.ok(cache.put(a, body("big", "🙂".repeat(575)), "v2"))
  assert.equal(cache.lru.size, 1)
  assert.equal(cache.put(a, body("big", "🙂".repeat(900)), "v3"), false)
  assert.equal(cache.bytes, 0)
  assert.ok(cache.put(a, body("last", "last"), "v4"))
  cache.clear()
  assert.equal(cache.lru.size, 0)
  assert.equal(cache.bytes, 0)
  assert.equal(a.archives.size, 0)
  assert.equal(b.archives.size, 0)
})

test("locking a preview at the same file revision retires every cached plaintext copy", async t => {
  const { host, write, connect, device, relay } = await setup(t)
  const first = await connect(["crypto.content"])
  const plain = await connect()
  assert.equal((await watch(first, "initial")).state, "loading")
  const before = await host.next(preview)
  host.send(reply(before, "private body"))
  assert.equal((await update(first, "initial")).state, "ready")
  assert.equal((await watch(plain, "open")).state, "ready")
  assert.ok(relay.rooms.archiveCache.bytes > 0)
  await write.publish([{ id: "entry", fileRevision: before.fileRevision, firstMessageEnc: { enc: 1, ct: "private" } }])
  assert.equal(device.archives.has("entry"), false)
  assert.equal(relay.rooms.archiveCache.bytes, 0)
  assert.equal((await update(plain, "open")).code, "crypto_required")
  assert.equal((await update(first, "initial")).state, "loading")
  const locked = await host.next(preview)
  assert.notEqual(before.previewId, locked.previewId)
  assert.equal(locked.requireSealed, true)
  const second = await connect(["crypto.content"])
  const pending = await watch(second, "reopened")
  assert.equal(pending.state, "loading")
  const sealed = { id: "entry", messages: [], enc: 1, ct: "ciphertext" }
  host.send({ ...reply(locked, ""), session: sealed })
  assert.deepEqual((await update(second, "reopened")).session, sealed)
  assert.deepEqual((await update(first, "initial")).session, sealed)
  await barrier(plain)
  assert.equal(plain.messages.some(f => f.type === "update" && f.id === "open"), false)
  assert.equal(device.archives.get("entry").body.includes("private body"), false)
})


test("a computer policy change cancels a pending plaintext read even if only blocked viewers remain", async t => {
  const { host, connect, device } = await setup(t)
  const unsealed = await connect()
  const capable = await connect(["crypto.content"])
  assert.equal((await watch(unsealed, "old")).state, "loading")
  const read = await host.next(preview)
  host.send({ type: "device_register", device: {
    sessionAccess: "all",
    id: "pc", platform: "linux", name: "Locked", requiresSealedContent: true,
  } })
  assert.equal((await host.next(cancelled)).previewId, read.previewId)
  assert.equal((await update(unsealed, "old")).code, "crypto_required")
  assert.equal(device.conn._previewRequests.size, 0)
  assert.equal((await watch(capable, "current")).state, "loading")
  const next = await host.next(preview)
  host.send(reply(read, "obsolete secret"))
  await barrier(host)
  assert.equal(device.conn._previewRequests.get("entry").previewId, next.previewId)
  stop(capable, "current")
  assert.equal((await host.next(cancelled)).previewId, next.previewId)
  assert.equal(device.conn._previewRequests.size, 0)
  await barrier(capable)
  await barrier(unsealed)
  for (const peer of [capable, unsealed]) assert.ok(!JSON.stringify(peer.messages).includes("obsolete secret"))
})

test("a key rotation cancels an earlier sealed read even if the underlying file did not change", async t => {
  const { host, write, connect } = await setup(t, true)
  const viewer = await connect(["crypto.content"])
  const rotate = ct => write.publish([{ id: "entry", firstMessageEnc: { enc: 1, ct } }])
  await rotate("old-envelope")
  assert.equal((await watch(viewer, "rotation")).state, "loading")
  const old = await host.next(preview)
  await rotate("new-envelope")
  assert.equal((await host.next(cancelled)).previewId, old.previewId)
  const active = await host.next(preview)
  assert.equal((await update(viewer, "rotation")).state, "loading")
  for (const read of [old, active]) host.send({ ...reply(read, "ignored"), session: {
    id: "entry", messages: [], enc: 1, ct: read === old ? "retired" : "current",
  } })
  assert.equal((await update(viewer, "rotation")).session.ct, "current")
  assert.ok(!JSON.stringify(viewer.messages).includes("retired"))
})

test("a failed initial or live preview retires its reader immediately, even without a client cancel", async t => {
  const { relay, host, connect, device } = await setup(t)
  const viewer = await connect()
  const [peer] = relay.rooms.viewers
  const original = relay.cfg.viewerMaxBufferBytes
  relay.cfg.viewerMaxBufferBytes = 4096
  assert.equal((await watch(viewer, "live")).state, "loading")
  const read = await host.next(preview)
  host.send(reply(read, "会话".repeat(2000)))
  const failed = await viewer.next(m => m.type === "update" && m.id === "live")
  assert.ok(isUpdateFrame(failed))
  assert.equal(failed.error.code, "payload_too_large")
  assert.equal(peer._preview, null)
  assert.equal(peer._dataQueries.pending.size, 0)
  assert.equal(device.conn._previewRequests.size, 0)

  const initial = await viewer.request(op, target, "cached")
  assert.ok(isResultFrame(initial))
  assert.equal(initial.error.code, "payload_too_large")
  assert.equal(peer._preview, null)
  assert.equal(peer._dataQueries.pending.size, 0)
  relay.cfg.viewerMaxBufferBytes = original
  assert.equal((await watch(viewer, "fresh")).state, "ready")
  assert.equal(peer._preview.requestId, "fresh")
  assert.equal(peer._dataQueries.pending.size, 1)
})

test("a slow catalog cannot take the preview back after the viewer selects a different computer", async t => {
  const { relay, viewer, host, connect, register, write, rows, full } = await bulkPreview(t)
  const laptop = await connect([], "local")
  register(laptop, { id: "laptop" })
  await laptop.next()
  await publisher(laptop, "laptop").publish(["report"])
  await viewer.call("roster.get")
  const [peer] = relay.rooms.viewers
  const hold = holdCatalogCommit(t, relay)
  rows[1] = { id: "other", fileRevision: "updated" }
  const publication = write.publish(rows, full)
  try {
    await hold.ready(publication)
    viewer.send({ type: "query", op, id: "earlier", params: viewer.scoped(op, { ...target, sessionId: "other" }) })
    await barrier(viewer)
    assert.ok(peer._dataQueries.pending.has("earlier"))
    assert.equal((await watch(viewer, "latest", { deviceId: "laptop", sessionId: "report" })).state, "loading")
    assert.equal(peer._preview.requestId, "latest")
  } finally { hold.release() }
  await publication
  await barrier(viewer)
  assert.equal(peer._preview.requestId, "latest")
  assert.deepEqual([...peer._dataQueries.pending.keys()], ["latest"])
  const stale = await viewer.next(m => m.id === "earlier")
  assert.ok(isResultFrame(stale))
  assert.equal(stale.error.code, "session_switched")
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
  laptop.send(reply(await laptop.next(preview), "laptop results"))
  assert.deepEqual((await update(viewer, "latest")).session, body("report", "laptop results"))
})

test("rapid preview selections during a commit occupy only one slot and never launch a canceled read", async t => {
  const { relay, host, viewer, write, rows, full } = await bulkPreview(t)
  const [peer] = relay.rooms.viewers
  const hold = holdCatalogCommit(t, relay)
  rows[1] = { id: "other", fileRevision: "changed" }
  const publication = write.publish(rows, full)
  try {
    await hold.ready(publication)
    for (let i = 0; i < 6; i++) {
      viewer.send({ type: "query", op, id: "wait-" + i, params: viewer.scoped(op, { ...target, sessionId: "bulk-" + i }) })
    }
    await barrier(viewer)
    assert.deepEqual([...peer._dataQueries.pending.keys()], ["wait-5"])
    const waiting = relay.rooms.catalogImports.committing.get(target.deviceId)
    assert.equal(waiting.size, 1)
    assert.equal(peer._preview, null)
    for (let i = 0; i < 5; i++) {
      const outdated = await viewer.next(m => m.id === "wait-" + i)
      assert.equal(outdated.error.code, "session_switched")
    }
    stop(viewer, "wait-5")
    await barrier(viewer)
    assert.equal(waiting.size, 0)
    assert.equal(peer._dataQueries.pending.size, 0)
  } finally { hold.release() }
  await publication
  await barrier(host)
  assert.equal(host.messages.some(preview), false)
  assert.equal(viewer.messages.some(m => m.id?.startsWith("wait-")), false)
})

test("invalid selections leave the current preview intact and a closed viewer detaches from a held commit", async t => {
  const { relay, host, viewer, write, rows, full, connect } = await bulkPreview(t)
  const [peer] = relay.rooms.viewers
  const other = await connect()
  const hold = holdCatalogCommit(t, relay)
  rows[1] = { id: "other", fileRevision: "new" }
  const publication = write.publish(rows, full)
  try {
    await hold.ready(publication)
    const wrong = viewer.grants.get(target.deviceId) === "0".repeat(32) ? "1" : "0"
    const refused = await viewer.request(op, { ...target, sessionId: "other", accessRevision: wrong.repeat(32) }, "invalid")
    assert.equal(refused.error.code, "access_changed")
    assert.equal(peer._preview.requestId, "tracking")
    const params = viewer.scoped(op, { ...target, sessionId: "other" })
    viewer.send({ type: "query", id: "waiting", op, params })
    other.send({ type: "query", id: "waiting", op, params })
    await Promise.all([barrier(viewer), barrier(other)])
    const waiting = relay.rooms.catalogImports.committing.get(target.deviceId)
    assert.equal(waiting.size, 2)
    const closed = once(peer, "close")
    viewer.socket.close()
    await closed
    assert.equal(waiting.size, 1)
  } finally { hold.release() }
  await publication
  const stillWatching = await other.next(m => m.id === "waiting")
  assert.equal(stillWatching.data.state, "loading")
  const read = await host.next(preview)
  assert.equal(read.fileRevision, "new")
  host.send(reply(read, "updated preview"))
  assert.deepEqual((await update(other, "waiting")).session, body("other", "updated preview"))
})
