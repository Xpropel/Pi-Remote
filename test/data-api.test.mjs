import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import WebSocket from "ws"
import { AttachController } from "../deploy/attach.cjs"
import { authenticate } from "../deploy/lib/attach-library.cjs"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { observation, publisher, holdCatalogCommit } from "./helpers/catalog.cjs"
import { isResultFrame, isUpdateFrame } from "../protocol/personal.mts"

const deviceId = "pc"
const target = { deviceId }
const content = "sessions.searchContent"
const readSearch = msg => msg.type === "content_search"
const check = msg => msg.type === "update" && msg.op === "sessions.check"

async function fixture(t, options = {}) {
  const harness = await openDataRelay(options)
  t.after(harness.close)
  return harness
}

async function machine(harness, id = deviceId, sealed = false) {
  const client = await harness.connect([], "local")
  client.send({ type: "device_register", device: {
    sessionAccess: "all",
    id, name: "Host " + id, platform: "linux", requiresSealedContent: sealed,
  } })
  await client.next(m => m.type === "room_list")
  return { ...client, ...publisher(client, id) }
}

async function roundTrip(client) {
  const done = once(client.socket, "pong")
  client.socket.ping()
  await done
}

test("both v5 entry points reject mixed credentials before identifying an account", async t => {
  const { relay } = await fixture(t, { viewerAuthFailMax: 100 })
  for (const role of ["local", "viewer"]) {
    const port = role === "local" ? relay.localPort : relay.viewerPort
    for (const mixed of [{ keyFp: "" }, { keyFp: "not-a-key" }, { deviceToken: "" }, { deviceToken: "extra" },
      { adminToken: "admin" }, { clientNonce: 0 }]) {
      const socket = new WebSocket("ws://127.0.0.1:" + port)
      await once(socket, "open")
      const closed = once(socket, "close")
      socket.send(JSON.stringify({ type: "auth", proto: 5, role,
        token: role === "viewer" ? relay.cfg.viewerToken : relay.cfg.localToken, ...mixed }))
      const [bytes] = await once(socket, "message")
      const result = JSON.parse(bytes)
      assert.equal(result.type, "auth_result")
      assert.equal(result.code, "auth_failed")
      assert.equal(result.ok, false)
      assert.ok(!("accountId" in result))
      assert.equal((await closed)[0], 4003)
    }
  }
})

test("a single socket can multiplex reads, refuse old data frames and verify the exact computer at a deep link", async t => {
  const server = await fixture(t)
  const left = await machine(server), right = await machine(server, "secondary")
  await left.publish([{ id: "same", fileRevision: "version-left", name: "Primary" }])
  await right.publish([{ id: "same", fileRevision: "version-right", name: "Secondary" }])
  const v = await server.connect()
  const a = v.call("sessions.get", { deviceId, sessionId: "same" })
  const b = v.call("sessions.get", { deviceId: "secondary", sessionId: "same" })
  const c = v.call("sessions.list", target)
  const d = v.call("sessions.search", { ...target, query: "Primary" })
  const [one, two, list, match] = await Promise.all([a, b, c, d])
  assert.equal(one.session.fileRevision, "version-left")
  assert.equal(two.session.fileRevision, "version-right")
  assert.equal(one.revision, list.revision)
  assert.deepEqual(one.session, match.sessions[0])
  assert.notEqual(one.revision, two.revision)
  for (const type of ["get_sessions", "search_sessions", "session_preview", "list_rooms", "usage_get"]) {
    v.send({ type, id: type, ...target })
    const denied = await v.next(m => m.id === type)
    assert.equal(denied.type, "error")
    assert.equal(denied.code, "unknown_type")
  }
  for (const op of ["sessions.get", "sessions.check", "sessions.search", "usage.get", "roster.get"]) {
    const rejected = await v.request(op, { deviceId, accountId: "other" })
    assert.ok(isResultFrame(rejected))
    assert.equal(rejected.error.code, "bad_args")
    assert.ok(!JSON.stringify(rejected).includes("other"))
  }
  const missing = await v.request("sessions.get", { deviceId, sessionId: "missing" })
  assert.equal(missing.error.code, "session_not_found")
  const unrelated = await v.call("sessions.check", { deviceId, ids: ["missing"] })
  assert.deepEqual(unrelated, { deviceId, accessRevision: v.grants.get(deviceId), removed: [], restored: [], pending: [] })
  assert.equal(server.relay.rooms.cleanup.begin("admin", deviceId, ["same"]), true)
  const pending = await v.request("sessions.get", { deviceId, sessionId: "same" })
  assert.equal(pending.error.code, "cleanup_pending")
  assert.deepEqual((await v.call("sessions.check", { deviceId, ids: ["same"] })).pending, ["same"])
  assert.equal(server.relay.rooms.cleanup.finish(deviceId, ["same"], "admin"), true)
})

test("removals and restorations travel to the active account without opt-in, and receipts agree with notifications", async t => {
  const server = await fixture(t)
  const computer = await machine(server)
  const a = await server.connect(), b = await server.connect(["session.purge"])
  const row = observation({ id: "same", updatedAt: 2, name: "Restored from trash" })
  await computer.publish([row])
  await computer.publish([], { removed: ["same"] })
  const params = { ...target, ids: ["same"] }
  const removal = await a.call("sessions.check", params)
  assert.deepEqual(removal.removed, ["same"])
  for (const viewer of [a, b]) {
    const push = await viewer.next(check)
    assert.ok(isUpdateFrame(push))
    assert.deepEqual(push.data, removal)
  }
  await computer.publish([{ ...row, updatedAt: 1, fileRevision: "restored" }])
  const restored = await b.call("sessions.check", params)
  const { session } = await a.call("sessions.get", { ...target, sessionId: "same" })
  assert.ok(session.clearedAt > 0)
  assert.equal(session.updatedAt, 1)
  assert.deepEqual(restored.restored, [["same", session.clearedAt]])
  for (const viewer of [a, b]) assert.deepEqual((await viewer.next(check)).data, restored)
})

test("a whole-library restoration stays ordered over multiple status frames and needs no checks without viewers", async t => {
  const app = await fixture(t)
  const computer = await machine(app)
  const rows = sessionRows(215)
  const ids = rows.map(row => row.id)
  await computer.publish(rows)
  await computer.publish([], { full: true })
  const catalog = app.relay.index.sessionCatalog("admin", deviceId)
  assert.ok(catalog.read(ids.at(-1)).deleted)
  const reads = t.mock.method(catalog, "readStates")
  await computer.publish(rows)
  assert.equal(reads.mock.callCount(), 0)
  assert.ok(catalog.read(ids.at(-1)).clearedAt)

  const phone = await app.connect()
  const desktop = await app.connect()
  for (const field of ["removed", "restored"]) {
    if (field === "removed") await computer.publish([], { full: true })
    else await computer.publish(rows)
    assert.deepEqual(reads.mock.calls.map(c => c.arguments[0].length), field === "removed" ? [] : [200, 15])
    for (const keys of [ids.slice(0, 200), ids.slice(200)]) {
      const pushed = await phone.next(check)
      assert.ok(isUpdateFrame(pushed))
      assert.deepEqual(await desktop.next(check), pushed)
      const order = field === "removed" ? pushed.data.removed : pushed.data.restored.map(([id]) => id)
      assert.deepEqual(order, keys)
      assert.deepEqual(await phone.call("sessions.check", { deviceId, ids: keys }), pushed.data)
    }
    reads.mock.resetCalls()
  }
})

test("only a registered file publisher can commit, a room only signals a change to its own computer", async t => {
  const server = await fixture(t)
  const current = await machine(server), other = await machine(server, "spare")
  const room = await server.connect([], "local")
  room.send({ type: "room_register", room: { id: "live", deviceId, instance: "i", cwd: "/work", label: "Live", epoch: 1 } })
  await room.next(msg => msg.type === "room_registered")
  room.send(current.make(["live"]))
  assert.equal((await room.next(m => m.type === "error")).code, "device_mismatch")
  const hint = { type: "session_changed", deviceId, sessionId: "live" }
  room.send({ ...hint, sessionId: "other" })
  room.send({ ...hint, deviceId: "spare" })
  room.send({ ...hint, metadata: { name: "unverified" } })
  room.send(hint)
  assert.deepEqual(await current.next(m => m.type === "session_changed"), hint)
  await roundTrip(room)
  await Promise.all([roundTrip(current), roundTrip(other)])
  for (const source of [current, other]) assert.ok(!source.messages.some(m => m.type === "session_changed"))
  assert.equal(server.relay.index.getSession("admin", deviceId, "live"), null)
  await current.publish(["live"])
  const blocked = await current.submit(current.make([], { removed: ["live"] }))
  assert.equal(blocked.code, "session_in_use")
  assert.equal(server.relay.index.getSession("admin", deviceId, "live").deleted, false)
})

test("scheduled messages bind every read, write and receipt to one copy of a session", async t => {
  const adminToken = randomUUID()
  const app = await fixture(t, { requireAdminForCommands: true, adminToken, scheduleTickMs: 600000 })
  const [chosen, other] = sessionRows(2)
  app.populate([chosen, other], 2)
  const browser = await app.connect(["room.schedule"])
  const phone = await app.connect(["room.schedule"])
  const target = { deviceId, roomId: chosen.id, ifAccountId: browser.auth.accountId, clearedAt: 0,
    accessRevision: browser.grants.get(deviceId) }
  assert.ok(target.accessRevision)
  const secret = "Private detail at the very end."
  const body = { ...target, text: "Plan for next week. ".repeat(20) + secret, segment: "steer", kind: "every", intervalMs: 60000 }
  const options = { adminToken, idempotencyKey: randomUUID() }
  assert.equal((await browser.mutate("schedules.create", body)).error.code, "admin_required")
  const [first, second] = await Promise.all([browser.mutate("schedules.create", body, options), phone.mutate("schedules.create", body, options)])
  assert.equal(first.ok, true, first.error?.code)
  assert.deepEqual(first.data, second.data)
  assert.ok(!JSON.stringify(first.data).includes(secret))
  const update = await phone.next(msg => msg.type === "update" && msg.op === "schedules")
  assert.ok(isUpdateFrame(update))
  assert.deepEqual(update.data.schedules, [first.data])
  const ref = { ...target, scheduleId: first.data.id }
  assert.equal((await browser.mutate("schedules.cancel", ref)).error.code, "admin_required")
  assert.equal((await browser.mutate("schedules.create", { ...body, text: "changed" }, options)).error.code, "bad_args")
  for (const [wrong, code] of [
    [{ ifAccountId: "other" }, "session_switched"], [{ deviceId: "another", accessRevision: null }, "session_switched"],
    [{ roomId: other.id }, "not_found"], [{ accessRevision: null }, "access_changed"],
    [{ accessRevision: "0".repeat(32) }, "access_changed"], [{ clearedAt: 123 }, "session_switched"],
  ]) {
    const invalid = { ...ref, ...wrong }
    const read = await phone.request("schedules.text", invalid)
    assert.equal(read.error?.code, code, JSON.stringify(wrong))
    assert.equal("data" in read, false)
    const write = await phone.mutate("schedules.cancel", invalid, { adminToken })
    assert.equal(write.error?.code, code, JSON.stringify(wrong))
  }
  assert.deepEqual((await browser.call("schedules.list", target)).schedules, [first.data])
  assert.equal((await browser.call("schedules.text", ref)).text, body.text)
  for (const type of ["schedule_cancel", "schedule_text", "schedule_list", "schedule_create"]) {
    browser.send({ type, id: type, ...body, scheduleId: ref.scheduleId })
    const rejected = await browser.next(message => message.id === type)
    assert.equal(rejected.code, "unknown_type")
  }
  const stop = await phone.mutate("schedules.cancel", ref, { adminToken })
  assert.equal(stop.data.retireReason, "canceled")
  assert.deepEqual((await phone.mutate("schedules.cancel", ref, { adminToken })).data, stop.data)
  assert.equal((await phone.mutate("schedules.create", body, options)).data.state, "retired")
  assert.equal(app.relay.schedule.store.armedCount(target.ifAccountId), 0)
})

test("a schedule update waits for a readable session generation while other rooms keep publishing", async t => {
  const app = await fixture(t, { scheduleTickMs: 600000 })
  const { rooms, schedule, index } = app.relay
  const [restored, healthy] = sessionRows(2)
  app.populate([restored, healthy], 2)
  const generation = Date.now() - 5000
  assert.ok(index.forgetSession("admin", deviceId, restored.id, generation))
  assert.ok(index.applyManifest("admin", deviceId, { sessions: [restored] }).ok)
  const catalog = index.sessionCatalog("admin", deviceId)
  const session = catalog.read(restored.id)
  assert.equal(session.clearedAt, generation)
  const phone = await app.connect(["room.schedule"])
  const params = { deviceId, ifAccountId: phone.auth.accountId, accessRevision: phone.grants.get(deviceId),
    clearedAt: generation, roomId: restored.id }
  const request = { ...params, text: "Review", kind: "every", intervalMs: 60000, segment: "steer" }
  const created = await phone.mutate("schedules.create", request)
  assert.equal(created.ok, true)
  const update = msg => msg.type === "update" && msg.op === "schedules"
  assert.equal((await phone.next(update)).data.clearedAt, generation)

  // The write is durable. Only the session metadata lookup in the
  // coalesced notification fails. A second change shares its flush.
  const canceled = rooms.cancelSchedule(params.ifAccountId, created.data.id, true)
  assert.equal(canceled.retireReason, "canceled")
  const write = catalog.sql("UPDATE entries SET body=? WHERE id=?")
  write.run("{}", restored.id)
  const next = rooms.createSchedule(params.ifAccountId, { ...request, roomId: healthy.id, clearedAt: 0 })
  assert.ok(next.entry)
  await phone.next(msg => update(msg) && msg.data.roomId === healthy.id)
  await roundTrip(phone)
  assert.deepEqual(phone.messages.filter(update).map(msg => msg.data.clearedAt), [])
  assert.equal((await phone.request("schedules.list", params)).ok, false)

  write.run(JSON.stringify(session), restored.id)
  schedule.tick()
  const recovered = await phone.next(update)
  assert.ok(isUpdateFrame(recovered))
  assert.equal(recovered.data.roomId, restored.id)
  assert.equal(recovered.data.clearedAt, generation)
  assert.deepEqual(recovered.data.schedules, [canceled])
  assert.deepEqual(await phone.call("schedules.list", params), recovered.data)
  schedule.tick()
  await new Promise(resolve => setImmediate(resolve))
  await roundTrip(phone)
  assert.ok(!phone.messages.some(update))
})

test("schedule updates join an active catalog commit and resume once without waiting for another timer tick", async t => {
  const app = await fixture(t, { scheduleTickMs: 600000 })
  const { relay } = app
  const computer = await machine(app)
  const rows = sessionRows(300)
  const selected = rows.slice(0, 2)
  for (const { id, cwd } of selected) {
    Object.assign(relay.rooms.get(id), { accountId: "admin", deviceId, cwd, online: true })
  }
  await computer.publish(rows, { full: true })
  const phone = await app.connect(["room.schedule"])
  const params = { deviceId, ifAccountId: phone.auth.accountId, clearedAt: 0, accessRevision: phone.grants.get(deviceId) }
  const update = msg => msg.type === "update" && msg.op === "schedules"
  const entries = []
  for (const row of selected) {
    const created = await phone.mutate("schedules.create", {
      ...params, roomId: row.id, text: row.name, kind: "every", intervalMs: 60000, segment: "steer",
    })
    assert.equal(created.ok, true)
    entries.push(created.data)
    await phone.next(update)
  }
  const hold = holdCatalogCommit(t, relay)
  rows[2].fileRevision = "next"
  const publication = computer.publish(rows, { full: true })
  const expected = []
  try {
    await hold.ready(publication)
    for (const { id } of entries) expected.push(relay.rooms.cancelSchedule(params.ifAccountId, id, true))
    await new Promise(resolve => setImmediate(resolve))
    relay.schedule.tick()
    await new Promise(resolve => setImmediate(resolve))
    await roundTrip(phone)
    assert.ok(!phone.messages.some(update))
    assert.equal(relay.rooms.catalogImports.committing.get(deviceId).size, 1)
  } finally { hold.release() }
  assert.ok((await publication).catalogDigest)
  for (const canceled of expected) {
    const msg = await phone.next(update)
    assert.deepEqual(msg.data.schedules, [canceled])
    assert.deepEqual(await phone.call("schedules.list", { ...params, roomId: canceled.roomId }), msg.data)
  }
  relay.schedule.tick()
  await new Promise(resolve => setImmediate(resolve))
  await roundTrip(phone)
  assert.ok(!phone.messages.some(update))
})

test("a failed controller snapshot does not subscribe a reader to later directory updates", async t => {
  const { relay, connect } = await fixture(t)
  const viewer = await connect(["viewer.controllers"])
  const [peer] = relay.rooms.viewers
  const original = relay.cfg.viewerMaxBufferBytes
  relay.cfg.viewerMaxBufferBytes = 300
  const target = { ifAccountId: viewer.auth.accountId }
  const response = await viewer.request("controllers.watch", target, "directory")
  assert.equal(response.error.code, "payload_too_large")
  assert.equal(peer._dataQueries.pending.size, 0)
  assert.equal(peer._dataQueries.directory, null)
  relay.cfg.viewerMaxBufferBytes = original
  const data = await viewer.call("controllers.watch", target, "fresh")
  assert.equal(data.accountId, target.ifAccountId)
  assert.equal(peer._dataQueries.pending.size, 1)
})
