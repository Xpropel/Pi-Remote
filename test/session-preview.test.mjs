import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { fetchPreview } from "../relay/previewRequests.js"
import { previewTopLineOf } from "../ui/src/pi/model/transcriptView.ts"

const caps = ["session.preview", "session.preview-status"]
const scope = { deviceId: "pc", sessionId: "session-00000" }
const watch = (id, target = scope) => ({ type: "session_preview", id, ...target })
const status = id => msg => msg.type === "session_preview_status" && msg.id === id
const preview = msg => msg.type === "session_preview" && !msg.legacy
const reply = (op, text) => ({
  type: "session_archive", deviceId: "pc", previewId: op.previewId,
  session: { id: op.sessionId, messages: [{ role: "user", text }] },
})

async function open(t) {
  const data = await openDataRelay()
  t.after(data.close)
  data.populate(sessionRows(3))
  const host = await data.connect(caps, "local")
  host.send({ type: "device_register", device: { id: "pc", name: "Desktop", platform: "linux" } })
  const pong = once(host.socket, "pong")
  host.socket.ping()
  await pong
  const viewer = await data.connect(caps)
  return { ...data, host, viewer }
}

test("two viewers share one preview and only cancelling the last active watch cancels the host read", async t => {
  const { host, viewer, connect, relay } = await open(t)
  const second = await connect(caps)
  const operations = []
  host.socket.on("message", raw => {
    const msg = JSON.parse(raw)
    if (msg.type.startsWith("session_preview")) operations.push(msg.type)
  })
  viewer.send(watch("one"))
  assert.equal((await viewer.next(status("one"))).state, "loading")
  const read = await host.next(preview)
  second.send(watch("two"))
  assert.equal((await second.next(status("two"))).state, "loading")
  viewer.send(watch("one", {}))
  await viewer.query() // wait for the cancellation to reach the relay
  host.send(reply(read, "Visible only to the remaining reader"))
  const received = await second.next(msg => msg.type === "session_archive")
  assert.equal(received.id, "two")
  assert.equal(received.session.messages[0].text, "Visible only to the remaining reader")
  assert.deepEqual(operations, ["session_preview"])
  viewer.send(watch("cached"))
  assert.equal((await viewer.next(msg => msg.type === "session_archive")).id, "cached")
  viewer.send(watch("next", { deviceId: "pc", sessionId: "session-00001" }))
  const next = await host.next(preview)
  viewer.send(watch("cached", {})) // late cancellation must not affect the new selection
  await viewer.query()
  assert.equal(relay.devices.get("pc").conn._previewRequests.size, 1)
  viewer.send(watch("next", {}))
  const cancel = await host.next(msg => msg.type === "session_preview_cancel")
  assert.equal(cancel.previewId, next.previewId)
  host.send(reply(next, "Late"))
  const pong = once(host.socket, "pong")
  host.socket.ping()
  await pong
  assert.equal(relay.devices.get("pc").conn._previewRequests.size, 0)
  assert.ok(!relay.devices.get("pc").archives.has(next.sessionId))
})

test("host read failures are scoped, retryable by choice, and followed by normal empty or refreshed archives", async t => {
  const { host, viewer } = await open(t)
  viewer.send(watch("read1"))
  const op = await host.next(preview)
  await viewer.next(status("read1"))
  const fail = { ...op, type: "session_preview_result", ok: false, code: "not_found", path: "/not/public" }
  host.send({ ...fail, previewId: "wrong" })
  host.send(fail)
  const unavailable = await viewer.next(status("read1"))
  assert.deepEqual(unavailable, { type: "session_preview_status", id: "read1", state: "unavailable", code: "not_found", ...scope })
  viewer.send(watch("read2"))
  const retry = await host.next(preview)
  assert.notEqual(retry.previewId, op.previewId)
  await viewer.next(status("read2"))
  host.send(fail)
  host.send({ ...reply(retry, ""), session: { id: scope.sessionId, messages: [] } })
  const empty = await viewer.next(msg => msg.type.startsWith("session_"))
  assert.equal(empty.type, "session_archive")
  assert.equal(empty.id, "read2")
  assert.deepEqual(empty.session.messages, [])
  host.send({ type: "session_manifest", deviceId: "pc", sessions: [{ id: scope.sessionId, name: "New", updatedAt: 150000 }], updatedAt: 150000 })
  const refresh = await host.next(preview)
  assert.equal((await viewer.next(status("read2"))).state, "loading")
  assert.notEqual(refresh.previewId, retry.previewId)
  host.socket.close()
  assert.equal((await viewer.next(status("read2"))).code, "device_offline")
  viewer.send(watch("again"))
  assert.equal((await viewer.next(status("again"))).code, "device_offline")
})

test("sealed preview is restricted to capable viewers and old viewers receive the original archive shape", async t => {
  const { host, viewer, connect } = await open(t)
  const authorized = await connect([...caps, "crypto.content"])
  viewer.send(watch("plain"))
  const requested = await host.next(preview)
  await viewer.next(status("plain"))
  authorized.send(watch("sealed"))
  await authorized.next(status("sealed"))
  const envelope = { id: scope.sessionId, enc: 1, ct: "opaque", messages: [] }
  host.send({ ...reply(requested, ""), session: envelope })
  assert.equal((await viewer.next(status("plain"))).code, "crypto_required")
  const body = await authorized.next(msg => msg.type === "session_archive")
  assert.equal(body.id, "sealed")
  assert.deepEqual(body.session, envelope)
  const legacy = await connect(["session.preview", "crypto.content"])
  legacy.send({ type: "session_preview", ...scope })
  assert.deepEqual(await legacy.next(msg => msg.type === "session_archive"), { type: "session_archive", deviceId: "pc", session: envelope })
})

test("a silent file read is released, old timers do not report on subsequent reads, and the UI offers only a preview retry", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const events = []
  const wire = { _state: { caps: new Set(caps), accountId: "admin" }, readyState: 1, send(text) { events.push(JSON.parse(text)) } }
  const rooms = { viewers: [{ ...wire, _preview: { requestId: "timeout", id: scope.sessionId, deviceId: "pc" } }] }
  const device = { id: "pc", accountId: "admin", online: true, conn: wire }
  fetchPreview(device, scope.sessionId, rooms, {})
  t.mock.timers.tick(11000)
  assert.deepEqual(events.map(msg => msg.type), ["session_preview", "session_preview_cancel", "session_preview_status"])
  assert.equal(wire._previewRequests.size, 0)
  assert.equal(events[2].code, "timeout")
  t.mock.timers.tick(20000)
  assert.equal(events.length, 3)
  assert.equal(previewTopLineOf(events[2], false).action, "retry-preview")
  assert.equal(previewTopLineOf({ state: "unavailable", code: "crypto_required" }, false).action, "enable-identity")
  assert.match(previewTopLineOf({ state: "unavailable", code: "payload_too_large" }, true).text, /out of date/)
})
