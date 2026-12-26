import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { CommandChannel, isReadOnlyCommand } from "../ui/src/relay/commands.ts"
import { DATA_LIMITS, SEALED_ROOM_COMMANDS } from "../ui/src/relay/data/contract.generated.ts"
import { isMessage } from "../ui/src/relay/data/roomCommands.ts"
import { decryptEnvelopeJson, sealCtText } from "../ui/src/relay/contentDecrypt.ts"
import { expectedSession } from "../ui/src/relay/sessionTarget.ts"
import { EMPTY_OUTBOX, outboxOf, nextReplay, outboxReducer, parseOutbox, serializeOutbox } from "../ui/src/pi/model/outbox.ts"

const target = { accountId: "self", deviceId: "laptop", clearedAt: 15, accessRevision: "d".repeat(32), enc: true }
const fresh = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
const room = "work"
const marker = "Private message 🗒️"
async function harness(t) {
  const key = await fresh()
  const sent = []
  const channel = new CommandChannel()
  const link = { owner: target, active: true }
  const lookup = async () => ({ key, current: () => link.active })
  const attach = (resolve = lookup) => {
    const ws = { readyState: 1, send: raw => sent.push(JSON.parse(raw)) }
    channel.attach(ws, () => link.owner, undefined, undefined, resolve)
    channel.connected("boot", true)
  }
  const next = async (index = 0) => {
    const until = performance.now() + 2000
    while (!sent[index] && performance.now() < until) await turn()
    assert.ok(sent[index], "missing bound room command")
    return sent[index]
  }
  const response = async (input, data, patch = {}) => {
    const { binding } = input.args
    const result = { type: "room.result", room: input.room, command: input.command, binding, data, ...patch }
    return { enc: 1, binding, ct: await sealCtText(key, JSON.stringify(result)) }
  }
  attach()
  t.after(() => channel.dispose())
  return { key, channel, link, sent, attach, next, response }
}

test("every content-bearing room command requires an explicit room mode and a verified key", async t => {
  const { channel, link, sent, attach } = await harness(t)
  link.owner = { ...target, enc: undefined }
  for (const command of SEALED_ROOM_COMMANDS) {
    await assert.rejects(channel.command(room, command, { message: marker }), { code: "crypto_required" })
  }
  link.owner = target
  attach(async () => null)
  await assert.rejects(channel.command(room, "prompt", { message: marker }), { code: "crypto_required" })
  assert.equal(sent.length, 0)
  link.owner = { ...target, enc: false }
  const plain = channel.command(room, "prompt", { message: marker })
  assert.equal(sent[0].args.message, marker)
  channel.ack({ id: sent[0].id, ok: true, data: true })
  assert.equal(await plain, true)
  const unbound = new CommandChannel()
  unbound.attach({ readyState: 1, send: () => assert.fail("unbound delivery") })
  await assert.rejects(unbound.command(room, "prompt", {}), { code: "crypto_required" })
})

test("the sealed command and successful reply are fully bound, including image-only messages and queue edits", async t => {
  const { channel, key, next, response } = await harness(t)
  const bindings = new Set()
  let index = 0
  for (const command of SEALED_ROOM_COMMANDS) {
    const args = isMessage(command)
      ? { cid: "cid_" + index, message: command === "prompt" ? "" : marker,
        images: [{ mimeType: "image/png", data: "private-pixels" }], expectedSelection: { modelId: "private-model" } }
      : { id: "item", text: marker, baseHash: "private-version" }
    const expected = structuredClone(args)
    const dedupeKey = "stable-" + index
    const read = channel.command(room, command, args, "unknown", dedupeKey)
    args.text = "later edit"
    if (args.images) args.images[0].data = "changed while sealing"
    const frame = await next(index++)
    const { binding, ct } = frame.args
    assert.deepEqual(Object.keys(frame.args).sort(), isMessage(command) ? ["binding", "cid", "ct", "enc"] : ["binding", "ct", "enc"])
    assert.equal(frame.args.cid, expected.cid)
    assert.match(binding, /^[a-f0-9]{32}$/)
    assert.ok(!bindings.has(binding))
    bindings.add(binding)
    assert.ok(!JSON.stringify(frame).includes(marker))
    assert.doesNotMatch(JSON.stringify(frame), /private-|later edit|changed while sealing/)
    const inner = await decryptEnvelopeJson(key, ct)
    assert.deepEqual(inner, { type: "room.command", room, command, binding, dedupeKey, ...expectedSession(target), args: expected })
    const data = command === "regenerate" ? null : { private: marker }
    assert.equal(channel.ack({ id: frame.id, room, ok: true, data: await response(frame, data) }), true)
    assert.deepEqual(await read, data)
  }
})

test("negotiated payload preflight counts the complete sealed UTF-8 frame including images and staged model", async t => {
  const { channel, next, response } = await harness(t)
  const message = (marker + "\n\"\\").repeat(9)
  const images = [{ mimeType: "image/png", data: "0123".repeat(70) }]
  const expectedSelection = { provider: "local", modelId: "beta" }
  const call = channel.command(room, "prompt", { message, cid: "once", images, expectedSelection }, "lost", "stable")
  const actual = await next()
  channel.ack({ id: actual.id, ok: true, data: await response(actual, null) })
  await call
  const size = Buffer.byteLength(JSON.stringify(actual))
  const fits = () => channel.acceptsMessage(room, "prompt", message, "once", images, "stable", { expectedSelection })
  channel.connected("boot", true, size - 1)
  assert.equal(fits(), false)
  channel.connected("boot", true, size)
  assert.equal(fits(), true)
  assert.equal(channel.acceptsMessage(room, "prompt", message + "🌍", "once", images, "stable", { expectedSelection }), false)
})

test("a successful wire status never admits plaintext, wrong bindings, wrong command results or unverified failures", async t => {
  const { channel, next, response } = await harness(t)
  let index = 0
  for (const command of ["prompt", "get_messages"]) {
    for (const change of ["plain", "other outer", "binding", "room", "command", "type", "missing", "extra", "oversized"]) {
      const result = channel.command(room, command, { message: marker })
      const frame = await next(index++)
      let reply = await response(frame, { ok: true }, { [change]: change === "missing" ? undefined : "other" })
      if (change === "plain") reply = { data: marker }
      if (change === "other outer") reply.binding = "b".repeat(32)
      if (change === "missing") reply = await response(frame, undefined)
      if (change === "oversized") reply.ct = "A".repeat(DATA_LIMITS.roomCommandCtMax + 1)
      channel.ack({ id: frame.id, ok: true, data: reply })
      await assert.rejects(result, { code: isReadOnlyCommand(command) ? "invalid_response" : "result_unknown" })
    }
  }
  const rejected = channel.command(room, "queue_edit", { text: marker })
  const frame = await next(index++)
  channel.ack({ id: frame.id, ok: false, code: "queue_conflict", error: marker, data: { text: marker } })
  await assert.rejects(rejected, error => {
    assert.equal(error.code, "queue_conflict")
    assert.equal(error.data, undefined)
    assert.ok(!String(error).includes(marker))
    return true
  })
})

test("navigation preserves a valid original receipt, while changed identity, secrets and policy cannot retarget a message", async t => {
  const { channel, sent, link, next, response, key, attach } = await harness(t)
  const call = channel.command(room, "fork", { name: marker })
  const frame = await next()
  const data = { nextRoomId: "new-room" }
  const reply = await response(frame, data)
  // The foreground room and its key changed. The first operation must
  // finish under its captured key, not whichever key is now selected.
  const other = await fresh()
  attach(async () => ({ key: other, current: () => true }))
  channel.ack({ id: frame.id, ok: true, data: reply })
  assert.deepEqual(await call, data)
  attach()
  const stale = channel.command(room, "get_messages")
  const read = await next(1)
  const readData = await response(read, marker)
  channel.ack({ id: read.id, ok: true, data: readData })
  link.active = false
  await assert.rejects(stale, { code: "invalid_response" })
  let release
  const pending = new Promise(resolve => { release = resolve })
  attach(async () => pending)
  link.active = true
  const late = channel.command(room, "prompt", { message: marker })
  link.owner = { ...target, deviceId: "other" }
  release({ key, current: () => true })
  await assert.rejects(late, { code: "access_changed" })
  assert.equal(sent.length, 2)
})

test("same-boot receipt lookup reuses the original envelope and never resends after a room changes encryption", async t => {
  const { channel, next, response, attach, link, sent } = await harness(t)
  const call = channel.command(room, "steer", { message: marker, cid: "one" }, "lost", "key1")
  const original = await next()
  channel.disconnected()
  attach()
  const retried = await next(1)
  assert.deepEqual(retried.args, original.args)
  assert.equal(retried.dedupeKey, original.dedupeKey)
  assert.equal(retried.lookupOnly, true)
  channel.ack({ id: retried.id, ok: true, data: await response(original, true) })
  assert.equal(await call, true)
  const old = channel.command(room, "follow_up", { message: marker, cid: "two" }, "lost", "key2")
  await next(2)
  channel.disconnected()
  link.owner = { ...target, enc: false }
  attach()
  await assert.rejects(old, { code: "result_unknown" })
  const plain = channel.command(room, "prompt", { message: marker })
  await next(3)
  channel.disconnected()
  link.owner = target
  attach()
  await assert.rejects(plain, { code: "result_unknown" })
  assert.equal(sent.length, 4)
})

test("a persisted encrypted outbox item stays protected if the same account later lists a plain room", () => {
  const owner = { ...target, relayId: "ws://example.test" }
  const plain = { ...owner, enc: false }
  const queued = outboxReducer(EMPTY_OUTBOX, { type: "enqueue", roomId: room, target: owner, text: marker, at: 10, cid: "m1", dedupeKey: "once" })
  const restored = parseOutbox(serializeOutbox(queued))
  assert.equal(nextReplay(restored, room, plain), null)
  assert.equal(outboxOf(restored, room, plain)[0].status, "failed")
  assert.equal(outboxReducer(restored, { type: "retry", roomId: room, target: plain, cid: "m1", nextCid: "m2", nextDedupeKey: "twice", reviewed: true }), restored)
  assert.equal(nextReplay(restored, room, owner).text, marker)
})
