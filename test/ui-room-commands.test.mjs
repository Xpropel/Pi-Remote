import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { CommandChannel, isReadOnlyCommand } from "../ui/src/relay/commands.ts"
import { DATA_LIMITS, SEALED_ROOM_COMMANDS } from "../ui/src/relay/data/contract.generated.ts"
import { RelayActions } from "../ui/src/relay/relayActions.ts"
import { RoomPolicyEditor, policyEdited } from "../ui/src/relay/data/roomPolicy.ts"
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
    channel.connected("boot", true, undefined, async frame => frame)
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
    await assert.rejects(channel.command(room, command, { cid: "test-46", message: marker }), { code: "crypto_required" })
  }
  link.owner = target
  attach(async () => null)
  await assert.rejects(channel.command(room, "prompt", { cid: "test-50", message: marker }), { code: "crypto_required" })
  assert.equal(sent.length, 0)
  link.owner = { ...target, enc: false }
  const plain = channel.command(room, "prompt", { cid: "test-53", message: marker })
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
        images: [{ mimeType: "image/png", data: "dGVzdA==" }], expectedSelection: { model: { provider: "local", modelId: "private-model" } } }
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
  const expectedSelection = { model: { provider: "local", modelId: "beta" } }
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
      const result = channel.command(room, command, { cid: "test-116", message: marker })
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
  const late = channel.command(room, "prompt", { cid: "test-161", message: marker })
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
  const plain = channel.command(room, "prompt", { cid: "test-186", message: marker })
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

test("a prompt always has one receipt id and one validated payload, with or without encryption", async t => {
  const { link, sent, channel, next, response } = await harness(t)
  const image = { data: "dGVzdA==", mimeType: "image/png" }
  const valid = { cid: "ours", message: marker }
  for (const enc of [false, true]) {
    link.owner = { ...target, enc }
    for (const command of ["prompt", "steer", "follow_up"]) {
      for (const args of [
        {}, { cid: "ours" }, { message: marker }, { message: " ", cid: "ours" }, { ...valid, cid: "bad id" },
        { ...valid, images: [image, { ...image, data: "broken" }] },
        { ...valid, images: [image, { ...image, type: "image" }] },
        { ...valid, images: Array(6).fill(image) }, { ...valid, expectedSelection: { model: { provider: "x" } } },
        { ...valid, message: "/review", expandPromptTemplates: true, images: [image] },
        { ...valid, text: marker },
      ]) {
        const before = sent.length
        await assert.rejects(channel.command(room, command, args), { code: "bad_args" })
        assert.equal(channel.size, 0)
        assert.equal(sent.length, before)
      }
      assert.equal(channel.acceptsMessage(room, command, marker, ""), false)
      assert.equal(channel.acceptsMessage(room, command, marker, valid.cid, [image, { data: "bad" }]), false)
      const index = sent.length
      const cid = "image-" + index
      const task = channel.command(room, command, { message: "", images: [image], cid })
      const frame = await next(index)
      assert.match(frame.id, /^[a-zA-Z0-9_-]{1,64}$/)
      assert.equal(frame.args.cid, cid)
      if (enc) assert.equal(frame.args.message, undefined)
      else assert.equal(frame.args.message, "")
      const data = { disposition: "started" }
      channel.ack({ id: frame.id, room, ok: true, data: enc ? await response(frame, data) : data })
      assert.deepEqual(await task, data)
    }
  }
  const count = sent.length
  await assert.rejects(channel.deviceCommand("pc", "prompt", valid, 500, "lost"), { code: "bad_args" })
  await assert.rejects(channel.raw({ type: "message", room, text: marker }), { code: "bad_args" })
  await assert.rejects(channel.raw({ type: "command", room, command: "prompt", args: valid }), { code: "bad_args" })
  assert.equal(sent.length, count)
})

const initialPolicy = { scope: "read-only", allowlist: [], revision: "a".repeat(32) }
const revisedPolicy = { scope: "workspace", allowlist: ["status"], revision: "b".repeat(32) }

test("room policy is read on demand and never replayed by mounting or resolving a conflict", async () => {
  const editor = new RoomPolicyEditor()
  let actual = initialPolicy, commit
  const saves = [], reads = []
  const attach = () => editor.connect({
    address: "room-a", grant: {}, current: () => true, denied: assert.fail,
    read: async () => { reads.push(actual.revision); return actual },
    save: update => new Promise((resolve, reject) => { saves.push(update); commit = { resolve, reject } }),
  })
  // A throw-away first mount must not issue a second request in development.
  attach()()
  const close = attach()
  await turn()
  assert.deepEqual(reads, [initialPolicy.revision])
  assert.equal(editor.snapshot().phase, "ready")
  await editor.save()
  assert.equal(saves.length, 0)
  for (const allowlist of [["status", "status"], [" a"], ["a\u0085b"], ["a\u2028b"], Array.from({ length: 65 }, (_, i) => "a" + i)]) {
    assert.equal(editor.edit({ scope: "read-only", allowlist }), false)
  }
  const draft = { scope: "read-only", allowlist: ["inspect"] }
  assert.equal(editor.edit(draft), true)
  const first = editor.save()
  await editor.save()
  assert.equal(editor.edit({ scope: "full", allowlist: [] }), false)
  assert.deepEqual(saves, [{ ...draft, expectedRevision: initialPolicy.revision }])
  actual = revisedPolicy
  commit.reject({ code: "revision_conflict" })
  await first
  assert.equal(editor.snapshot().phase, "conflict")
  await editor.save()
  assert.equal(saves.length, 1)
  await editor.read()
  assert.equal(editor.snapshot().phase, "review")
  assert.deepEqual(editor.snapshot().draft, draft)
  assert.deepEqual(editor.snapshot().confirmed, actual)
  await editor.save()
  assert.equal(saves.length, 1)
  editor.resolve("draft")
  assert.equal(editor.snapshot().phase, "ready")
  assert.ok(policyEdited(editor.snapshot()))
  assert.equal(saves.length, 1)
  const confirmed = editor.save()
  assert.deepEqual(saves[1], { ...draft, expectedRevision: revisedPolicy.revision })
  commit.resolve({ ok: true, revision: "c".repeat(32), ...draft })
  await confirmed
  assert.equal(editor.snapshot().phase, "saved")
  assert.equal(policyEdited(editor.snapshot()), false)
  close()
})

test("lost or contradictory approval receipts require re-reading the session before another save", async () => {
  const draft = { scope: "workspace", allowlist: ["inspect"] }
  for (const answer of [undefined, { ok: true, ...revisedPolicy }, { ok: true, ...draft, revision: initialPolicy.revision }]) {
    const editor = new RoomPolicyEditor()
    let actual = initialPolicy, writes = 0
    const close = editor.connect({
      address: "same", grant: {}, current: () => true, denied: assert.fail,
      read: async () => actual,
      save: async () => {
        writes++
        actual = { ...draft, revision: "d".repeat(32) }
        if (answer === undefined) throw { code: "result_unknown" }
        return answer
      },
    })
    await turn()
    assert.equal(editor.edit(draft), true)
    await editor.save()
    assert.equal(editor.snapshot().phase, "unknown")
    await editor.save()
    assert.equal(writes, 1)
    await editor.read()
    assert.equal(editor.snapshot().phase, "ready")
    assert.equal(policyEdited(editor.snapshot()), false)
    assert.deepEqual(editor.snapshot().confirmed, actual)
    assert.equal(writes, 1)
    close()
  }
})

test("a late policy response cannot cross a viewer grant, room change or disconnected editor", async () => {
  const editor = new RoomPolicyEditor()
  let release, denied = 0, writes = 0
  const pending = new Promise(resolve => { release = resolve })
  const scope = { address: "viewer-a:room-a", grant: {}, current: () => true, denied: () => denied++,
    read: async () => initialPolicy, save: () => { writes++; return pending } }
  const close = editor.connect(scope)
  await turn()
  const draft = { scope: "workspace", allowlist: ["private-rule"] }
  editor.edit(draft)
  const submit = editor.save()
  close()
  const reconnect = editor.connect({ ...scope, grant: {}, read: async () => revisedPolicy })
  await turn()
  assert.equal(editor.snapshot().phase, "review")
  editor.resolve("current")
  assert.deepEqual(editor.snapshot().draft.allowlist, ["status"])
  await editor.save()
  assert.equal(writes, 1)
  reconnect()
  const replacement = editor.connect({ ...scope, address: "viewer-b:room-a", grant: {}, read: async () => ({}) })
  await turn()
  release({ ok: true, ...draft, revision: "c".repeat(32) })
  await submit
  assert.equal(editor.snapshot().phase, "unavailable")
  assert.equal(editor.snapshot().confirmed, undefined)
  assert.equal(editor.snapshot().draft, undefined)
  assert.equal(denied, 0)
  replacement()
  await editor.save()
  assert.equal(writes, 1)
})

test("approval signatures cover only the final sealed request, remain outside arguments and cannot be replayed", async t => {
  const { key, channel, next, sent } = await harness(t)
  const captured = []
  const issue = async frame => {
    captured.push(frame)
    return { ...frame, adminSig: "test-signature", adminNonce: "nonce-test", adminBy: "viewer", adminTs: Date.now() }
  }
  channel.connected("boot", true, undefined, issue)
  const pending = channel.command(room, "set_approval_policy", {
    scope: "read-only", allowlist: [marker], expectedRevision: "a".repeat(32),
  })
  const request = await next()
  assert.equal(captured.length, 1)
  assert.equal(captured[0].id, request.id)
  assert.equal(captured[0].args.enc, 1)
  assert.equal(captured[0].args.ct, request.args.ct)
  assert.equal(JSON.stringify(captured).includes(marker), false)
  assert.equal(request.adminBy, "viewer")
  assert.equal(Object.keys(request.args).some(key => key.startsWith("admin")), false)
  assert.deepEqual((await decryptEnvelopeJson(key, request.args.ct)).args.allowlist, [marker])
  channel.disconnected()
  await assert.rejects(pending, { code: "result_unknown" })
  channel.attach({ readyState: 1, send: raw => sent.push(JSON.parse(raw)) })
  channel.connected("boot", true, undefined, issue)
  await turn()
  assert.equal(sent.length, 1)
})

test("a gate click and a tools write cannot cross an async authorization or a switch to another room", async t => {
  const channel = new CommandChannel()
  const actions = new RelayActions()
  const sent = []
  const ws = { readyState: 1, send: frame => sent.push(JSON.parse(frame)) }
  const subject = { ...target, enc: false }
  let selection = 1
  const pin = () => {
    const current = selection
    return () => current === selection
  }
  let sign
  const issue = frame => new Promise(resolve => {
    sign = () => resolve({ ...frame, adminToken: "synthetic-permission" })
  })
  const change = () => actions.send(ws, channel, {
    type: "approval_gate_switch", room, enabled: true, tier: "high-risk", ...expectedSession(subject),
  })
  channel.attach(ws, () => subject)
  channel.connected("boot", true, undefined, issue, pin)
  t.after(() => { actions.reject(new Error("end")); channel.dispose() })
  for (const start of [change, () => channel.command(room, "set_active_tools", { tools: ["read"] })]) {
    const denied = start()
    selection++
    sign()
    await assert.rejects(denied, { code: "session_switched" })
    assert.equal(sent.length, 0)
  }
  const accepted = change()
  sign()
  await turn()
  assert.equal(sent.length, 1)
  const frame = sent[0]
  assert.ok(frame.id)
  assert.equal(frame.type, "approval_gate_switch")
  assert.equal(frame.adminToken, "synthetic-permission")
  actions.settle(frame.id, { type: "ack", room, id: frame.id, ok: true }, null)
  assert.equal((await accepted).ok, true)
  await assert.rejects(channel.raw({ type: "approval_gate_switch", room }), { code: "bad_args" })
})
