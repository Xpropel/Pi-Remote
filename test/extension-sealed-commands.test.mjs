// Exercise the generated extension at its actual WebSocket boundary. Every
// identity, private setting, image and prompt belongs to this temp directory.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createJiti } from "jiti"
import { generateDeviceKeys, writeDeviceKeyFile } from "../deploy/lib/attach-keys.cjs"

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-private-commands-"))
after(() => fs.rmSync(temp, { recursive: true, force: true }))
const device = "fixture-host"
const account = "admin"
Object.assign(process.env, {
  PI_REMOTE_LOG: path.join(temp, "extension.log"), PI_REMOTE_ATTACH_FILE: path.join(temp, "missing.json"),
  PI_REMOTE_ACCOUNT: account, PI_REMOTE_DEVICE_ID: device, PI_REMOTE_SESSION_ACCESS: "all",
  PI_CODING_AGENT_DIR: temp,
})
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
const marker = "body_private_" + crypto.randomUUID()
const imageMarker = Buffer.from(marker).toString("base64")
const nextTick = () => new Promise(resolve => setImmediate(resolve))
const token = () => crypto.randomBytes(16).toString("hex")
const address = { expectedDeviceId: device, expectedAccountId: account, expectedClearedAt: 21, expectedAccessRevision: token() }

function fixture(t) {
  const file = path.join(temp, token() + ".json")
  const keys = generateDeviceKeys(device)
  keys.contentKeys = { [account]: crypto.randomBytes(32).toString("base64") }
  writeDeviceKeyFile(file, keys)
  const bridge = new ext.Bridge()
  const sent = []
  const injected = []
  const room = "private-room"
  Object.assign(bridge, {
    roomId: room, confirmedRoom: room, connected: true, authed: true,
    deviceKey: ext.parseDeviceKeyData(keys, file).key,
    relayAuth: "key", relayCaps: new Set(["crypto.content", "crypto.dialog"]),
    keyState: { roomId: room, accountId: account, gen: bridge.gen, stage: "ready" },
    cwd: temp,
    ctx: { isIdle: () => !bridge.busy, model: { id: "local", provider: "test", input: ["text", "image"] } },
    pi: {
      getCommands: () => [{ name: "echo", source: "extension" }],
      sendUserMessage: (content, options) => { injected.push({ content, options }) },
    },
    ws: { bufferedAmount: 0, readyState: 1, send: s => sent.push(JSON.parse(s)), close() {} },
  })
  const { rck } = bridge.ensureRoomKey(room)
  bridge.relayEncRooms.add(room)
  const verifyPrivate = () => {
    const wire = JSON.stringify(sent)
    const log = fs.existsSync(process.env.PI_REMOTE_LOG) ? fs.readFileSync(process.env.PI_REMOTE_LOG, "utf8") : ""
    assert.ok(![marker, imageMarker].some(value => wire.includes(value) || log.includes(value)),
      "request, attachment and provider text must stay off the wire and out of diagnostics")
  }
  t.after(() => { bridge.clearTimers(); verifyPrivate() })

  function request(command, args = {}, options = {}) {
    const binding = token()
    const dedupeKey = token()
    const target = { ...address, ...options.target }
    const body = { type: "room.command", command, room, binding, dedupeKey, ...target, args, ...options.inner }
    const inner = options.text ?? JSON.stringify(body)
    const ct = ext.encryptTextCt(options.key || rck, inner)
    const cid = args?.cid !== undefined && ["prompt", "steer", "follow_up"].includes(command) ? { cid: args.cid } : {}
    return { type: "command", room, command, id: token(), dedupeKey, ...target, args: { enc: 1, binding, ct, ...cid } }
  }
  const submit = async msg => {
    const index = sent.length
    bridge.handle(msg)
    await nextTick()
    const rows = sent.slice(index).filter(f => f.type === "command_result" && f.id === msg.id)
    assert.equal(rows.length, 1, "one reply per request")
    return rows[0]
  }
  const execute = async msg => {
    const frame = await submit(msg)
    assert.equal(frame.ok, true, msg.command + " " + String(frame.code || ""))
    assert.deepEqual(Object.keys(frame.data).sort(), ["binding", "ct", "enc"])
    assert.equal(frame.data.enc, 1)
    assert.equal(frame.data.binding, msg.args.binding)
    const data = JSON.parse(ext.decryptTextCt(rck, frame.data.ct))
    assert.deepEqual(Object.keys(data).sort(), ["binding", "command", "data", "room", "type"])
    assert.equal(data.type, "room.result")
    assert.equal(data.binding, msg.args.binding)
    assert.equal(data.room, room)
    assert.equal(data.command, msg.command)
    return data.data
  }
  const reject = async (msg, code) => {
    const frame = await submit(msg)
    assert.equal(frame.ok, false, msg.command)
    assert.deepEqual(Object.keys(frame).sort(), ["code", "id", "ok", "room", "type"])
    if (code) assert.equal(frame.code, code)
  }
  return { bridge, room, rck, request, execute, submit, reject, sent, injected }
}

test("all protected commands open exactly their bound arguments and return one sealed response", async t => {
  const { bridge, request, execute } = fixture(t)
  let calls = 0
  bridge.executeCommand = (command, args) => { calls++; return { command, ...args } }
  for (const command of ext.PROTOCOL.sealedRoomCommands) {
    const original = ["prompt", "steer", "follow_up"].includes(command) ? { message: marker, cid: "test_" + command } :
      { text: marker, nested: ["data", 1, null], image: imageMarker }
    assert.deepEqual(await execute(request(command, original)), { command, ...original })
  }
  assert.equal(calls, ext.PROTOCOL.sealedRoomCommands.length)
  bridge.executeCommand = () => undefined
  const optional = request("get_messages", {}, { target: { expectedAccessRevision: undefined } })
  assert.equal(await execute(optional), null)
})

test("room commands reject plaintext, swapped requests, changed ownership and invalid CID before execution", async t => {
  const { bridge, request, reject } = fixture(t)
  let calls = 0
  bridge.executeCommand = () => { calls++; return marker }
  const args = { message: marker, cid: "genuine_1" }
  const original = request("prompt", args)
  const variants = [
    { ...original, args }, { ...original, args: null }, { ...original, room: undefined },
    { ...original, room: "other" }, { ...original, command: "steer" }, { ...original, dedupeKey: token() },
    { ...original, dedupeKey: "" }, { ...original, expectedClearedAt: 22 },
    { ...original, expectedAccessRevision: token() }, { ...original, expectedAccessRevision: undefined },
    ...[{ text: marker }, { ct: original.args.ct + "    " }, { ct: "AA==" }, { binding: token() }, { enc: true },
        { binding: "A".repeat(32) }, { cid: "changed" }, { cid: "invalid!" }, { cid: undefined }]
      .map(fields => ({ ...original, args: { ...original.args, ...fields } })),
    ...[{ type: "room.result" }, { command: "steer" }, { room: "other" }, { extra: true },
        { args: [] }, { args: null }, { binding: token() }, { cid: "genuine_1" }]
      .map(inner => request("prompt", args, { inner })),
    ...[{ expectedDeviceId: "other" }, { expectedAccountId: "other" }, { expectedClearedAt: -1 },
        { expectedClearedAt: 0.5 }, { expectedAccessRevision: "invalid" }]
      .map(target => request("prompt", args, { target })),
    request("prompt", args, { key: crypto.randomBytes(32) }), request("prompt", args, { text: "{" }),
    request("prompt", { cid: null }), request("prompt", { cid: "invalid!" }),
  ]
  const wrongCid = request("get_messages", {})
  wrongCid.args.cid = "unexpected"
  variants.push(wrongCid)
  for (const msg of variants) await reject(msg)
  bridge.keyState.accountId = "other"
  await reject(request("get_messages"), "crypto_required")
  bridge.keyState.accountId = account
  bridge.keyStaleRooms.add(bridge.roomId)
  await reject(request("prompt", args), "crypto_required")
  bridge.keyStaleRooms.clear()
  bridge.roomKeyCache.clear()
  await reject(request("prompt", args), "crypto_required")
  assert.equal(bridge.roomKeyCache.size, 0, "an untrusted request cannot cause a room key to be minted")
  assert.equal(calls, 0)
})

test("image-only prompts, explicit templates and already accepted CIDs use the real injection path", async t => {
  const { request, execute, reject, injected } = fixture(t)
  const image = { data: imageMarker, mimeType: "image/png" }
  const prompt = request("prompt", { cid: "image1", message: "", images: [image], expectedSelection: { model: { provider: "test", modelId: "local" } } })
  assert.equal((await execute(prompt)).disposition, "started")
  assert.deepEqual(injected[0].content, [{ type: "image", ...image }])
  await reject({ ...prompt, id: token() }, "result_unknown")
  await reject(request("prompt", { cid: "selected", message: marker, expectedSelection: { model: { provider: "other", modelId: "local" } } }), "not_ready")
  const result = await execute(request("prompt", { message: "/echo " + marker, cid: "template", expandPromptTemplates: true }))
  assert.equal(result.expanded, true)
  assert.equal(injected[1].options.expandPromptTemplates, true)
  assert.equal(injected.length, 2)
})

test("busy steer and follow-up support retry, protected edits, conflict detection, cancellation and queue replay", async t => {
  const { bridge, room, rck, request, execute, submit, reject, sent } = fixture(t)
  bridge.busy = true
  const msg = request("steer", { cid: "pending1", message: marker })
  const first = await execute(msg)
  assert.equal(first.disposition, "queued")
  const repeated = await execute({ ...msg, id: token() })
  assert.equal(repeated.queueId, first.queueId)
  const other = await execute(request("follow_up", { cid: "pending2", message: marker + " later" }))
  for (const ack of [first, repeated, other]) assert.deepEqual(Object.keys(ack).sort(), ["disposition", "queueId"])
  const list = await execute(request("queue_get", {}))
  assert.deepEqual(list.items.map(row => row.id), [first.queueId, other.queueId])
  const id = first.queueId
  const baseHash = list.items[0].textHash
  const text = marker + " edit"
  await execute(request("queue_edit", { id, baseHash, text }))
  await reject(request("queue_edit", { id, baseHash, text: "wrong" }), "queue_conflict")
  const full = await execute(request("queue_get", { id, full: true }))
  assert.equal(full.item.text, text)
  const cancel = { type: "command", room, command: "queue_cancel", id: token(), args: { id } }
  await reject({ ...cancel, args: { id, text } }, "bad_args")
  const ack = await submit(cancel)
  assert.deepEqual(ack.data, { ok: true, id })
  const canceled = sent.filter(f => f.event?.type === "remote_message_canceled")
  assert.equal(canceled.length, 1)
  assert.equal(canceled[0].event.cid, "pending1")
  const queue = sent.filter(f => f.event?.type === "remote_queue_state").at(-1).event
  assert.deepEqual(Object.keys(queue).sort(), ["ct", "enc", "rev", "type"])
  const data = JSON.parse(ext.decryptTextCt(rck, queue.ct))
  assert.deepEqual(data, { type: "remote_queue_state", room, ...bridge.remoteQueueSnapshot() })
  assert.equal(data.items.length, 1)
  assert.equal(data.items[0].segment, "follow_up")
})

test("bounded queue previews preserve every version and recover full Unicode text on demand", async t => {
  const { bridge, rck, request, execute, sent } = fixture(t)
  const text = marker + "消息🎈".repeat(1100)
  const items = []
  for (let i = 0; i < 20; i++) items.push(bridge.enqueueRemoteMessage("steer", text + i, [], "queue" + i))
  const events = sent.filter(f => f.event?.type === "remote_queue_state")
  assert.equal(events.length, 20)
  assert.ok(events.every(f => f.event.ct.length <= ext.PROTOCOL.limits.sealedQueueCtMax))
  const data = JSON.parse(ext.decryptTextCt(rck, events.at(-1).event.ct))
  assert.equal(data.items.length, 20)
  const last = data.items.at(-1)
  assert.ok(last.truncated && last.text.length < 4000 && !last.text.endsWith("\ud83c"))
  assert.equal(last.textLen, items.at(-1).text.length)
  const full = await execute(request("queue_get", { id: last.id, full: true }))
  assert.equal(full.item.text, text + 19)
  assert.equal(full.item.textHash, last.textHash)
})

test("failure paths emit only protocol codes without exposing response text to diagnostics or old rooms", async t => {
  const { bridge, room, request, reject, sent } = fixture(t)
  bridge.pi.sendUserMessage = () => { throw new Error(marker) }
  await reject(request("prompt", { message: marker, cid: "error" }), "internal")
  const failure = sent.find(f => f.event?.type === "remote_message_failed")
  assert.equal(failure.event.code, "internal")
  assert.equal(failure.event.error, undefined)
  bridge.roomId = "replacement"
  bridge.failRemote(marker, marker, room, "old", marker)
  const departed = sent.find(f => f.type === "remote_message_failed")
  assert.equal(departed.code, "internal")
  assert.equal(departed.text, undefined)
  bridge.roomId = room
  bridge.executeCommand = () => { const value = { text: marker }; value.self = value; return value }
  await reject(request("get_messages"), "internal")
  bridge.executeCommand = () => { throw new ext.RemoteError("bad_args", marker) }
  await reject(request("get_messages"), "bad_args")
})

test("plaintext and ciphertext limits are checked before dispatch, including multibyte result data", async t => {
  const { bridge, request, reject } = fixture(t)
  let calls = 0
  const oversized = "界".repeat(Math.ceil(ext.PROTOCOL.limits.roomCommandBytes / 3))
  bridge.executeCommand = () => { calls++; return oversized }
  const overCt = request("get_messages")
  overCt.args.ct = "A".repeat(ext.PROTOCOL.limits.roomCommandCtMax + 4)
  await reject(overCt, "payload_too_large")
  await reject(request("prompt", { message: oversized, cid: "oversized" }), "payload_too_large")
  assert.equal(calls, 0)
  await reject(request("get_messages"), "payload_too_large")
  assert.equal(calls, 1)
})

test("a waiting write cannot cross a key, room, generation, permission or socket transition", async t => {
  for (const change of ["key", "room", "gen", "access", "socket"]) {
    const { bridge, room, request, sent } = fixture(t)
    let release
    bridge.cmdQueue = new Promise(resolve => { release = resolve })
    let calls = 0
    bridge.executeCommand = () => { calls++; return null }
    bridge.handle(request("bash", { command: marker }))
    if (change === "key") bridge.roomKeyCache.set(room, { rck: crypto.randomBytes(32) })
    if (change === "room") bridge.roomId = "new"
    if (change === "gen") bridge.gen++
    if (change === "access") bridge.shareGeneration = (bridge.shareGeneration || 0) + 1
    if (change === "socket") bridge.ws = { ...bridge.ws }
    release()
    await bridge.cmdQueue
    await nextTick()
    assert.equal(calls, 0, change)
    const results = sent.filter(f => f.type === "command_result")
    if (change === "access" || change === "socket") assert.equal(results.length, 0)
    else assert.equal(results[0].code, "session_switched")
  }
})

async function pendingResult(t, kind = "fork") {
  const { bridge, room, request, sent, rck } = fixture(t)
  bridge.ackReportedFp = bridge.roomKeyCache.get(room).ackFp
  const destination = kind === "navigate_tree" ? room : "new-room"
  bridge.executeCommand = () => {
    bridge.roomId = destination
    if (kind === "navigate_tree") bridge.gen++
    bridge.requestSync("operation", true)
    const result = { ok: true, cancelled: false, kind, sessionId: destination, sessionFile: "/session.jsonl" }
    return kind === "fork" ? { ...result, text: marker } : result
  }
  const sealed = ext.PROTOCOL.sealedRoomCommands.includes(kind)
  const command = sealed ? request(kind, { entryId: "entry" }) :
    { type: "command", id: token(), room, command: kind, args: kind === "switch_session" ?
      { sessionId: destination, sessionPath: path.join(temp, "target.jsonl"), fileRevision: "revision" } : {} }
  bridge.handle(command)
  await nextTick()
  const replies = () => sent.filter(frame => frame.type === "command_result" && frame.id === command.id)
  assert.equal(bridge.keyState.stage, "probe")
  assert.equal(replies().length, 0, "the relay blocks all business frames during a room claim")
  const prior = bridge.roomKeyCache.get(room)
  const registered = key => ({
    type: "room_registered", room: destination, msgCount: 0, rev: "012345abcdef", epoch: bridge.gen, enc: key ? 1 : 0,
    ...(key && { keyInfo: { ackFp: key.ackFp, rckWrap: key.rckWrap } }),
  })
  bridge.handle({ ...registered(room === destination ? prior : null), keyPending: true })
  assert.equal(bridge.keyState.stage, "declare")
  assert.equal(replies().length, 0)
  const key = bridge.roomKeyCache.get(destination)
  const activate = () => bridge.handle(registered(key))
  return { bridge, room, rck, key, activate, command, sealed, replies }
}

for (const kind of ["fork", "clone", "navigate_tree", "new_session", "switch_session"]) {
  test(kind + " replies once after the destination is ready, under the original binding", async t => {
    const { room, rck, key, command, activate, sealed, replies } = await pendingResult(t, kind)
    activate()
    activate()
    assert.equal(replies().length, 1)
    const result = replies()[0]
    assert.equal(result.room, room)
    assert.equal(result.ok, true)
    if (sealed) {
      assert.equal(result.data.enc, 1)
      assert.equal(result.data.binding, command.args.binding)
      const box = JSON.parse(ext.decryptTextCt(rck, result.data.ct))
      assert.equal(box.room, room)
      assert.equal(box.data.kind, kind)
      if (kind === "fork") assert.ok(box.data.text === marker)
      if (kind !== "navigate_tree") assert.equal(ext.decryptTextCt(key.rck, result.data.ct), null)
    } else assert.equal(result.data.kind, kind)
  })
}

for (const changed of ["socket", "permission", "account", "ack", "disconnect", "expired"]) {
  test("a delayed original-room reply is discarded on " + changed + " changes", async t => {
    if (changed === "expired") t.mock.timers.enable({ apis: ["setTimeout"] })
    const { bridge, activate, replies } = await pendingResult(t)
    if (changed === "socket") bridge.ws = { ...bridge.ws }
    if (changed === "permission") bridge.shareGeneration = 12
    if (changed === "account") bridge.keyState.accountId = "another"
    if (changed === "ack") bridge.ackReportedFp = "different"
    if (changed === "disconnect") bridge.socketGone()
    if (changed === "expired") {
      clearTimeout(bridge.syncTimer)
      bridge.syncTimer = null
      t.mock.timers.tick(12001)
    }
    activate()
    assert.equal(replies().length, 0)
  })
}

test("tool data, streamed errors, compaction instructions, retry diagnostics and status labels stay private", t => {
  const { bridge, rck, room, sent } = fixture(t)
  const privateTool = { content: [{ type: "image", data: imageMarker }], structuredContent: { output: marker } }
  for (const event of [
    { type: "tool_execution_update", partialResult: privateTool, input: marker, args: { prompt: marker } },
    { type: "tool_execution_end", result: privateTool, structuredContent: privateTool, isError: true, exit_code: 1 },
    { type: "bash_execution_update", id: "b", delta: marker, command: marker },
    { type: "before_agent_start", prompt: marker, systemPromptOptions: { instructions: marker } },
    { type: "message_update", assistantMessageEvent: { type: "error", error: { errorMessage: marker }, partial: marker } },
    { type: "message_end", message: { role: "assistant", content: marker }, stopped: true, extra: marker },
    { type: "session_tree", summaryEntry: { summary: marker } },
    { type: "session_before_compact", customInstructions: marker },
    { type: "compaction_end", errorMessage: marker, result: { summary: marker, tokensBefore: 123 } },
    { type: "auto_retry_start", errorMessage: marker, attempt: 2, delayMs: 100 },
    { type: "auto_retry_end", finalError: marker, success: false },
    { type: "extension_error", error: marker },
    { type: "mcp_servers_change", servers: [{ command: marker, auth: marker }] },
    { type: "agent_state", agents: [{ id: marker, task: marker }] },
    { type: "task_list_state", tasks: [{ id: marker, content: marker, activeForm: marker }] },
    { type: "ext_status", statuses: { [marker]: marker }, title: marker, widgets: [{ key: marker }] },
  ]) bridge.sendEvent(event, true)
  const event = name => sent.find(f => f.event?.type === name).event
  assert.deepEqual(JSON.parse(ext.decryptTextCt(rck, event("tool_execution_end").result.ct)), privateTool)
  assert.deepEqual(JSON.parse(ext.decryptTextCt(rck, event("tool_execution_update").partialResult.ct)), privateTool)
  assert.equal(event("tool_execution_end").exit_code, 1)
  assert.equal(ext.decryptTextCt(rck, event("bash_execution_update").delta), marker)
  assert.equal(event("auto_retry_start").attempt, 2)
  assert.deepEqual(Object.keys(event("message_end")).sort(), ["message", "type"])
  const status = JSON.parse(ext.decryptTextCt(rck, event("ext_status").textEnc.ct))
  assert.equal(status.room, room)
  assert.equal(status.title, marker)
  bridge.sendEvent({ type: "ext_status", title: marker.repeat(7000), statuses: {} }, true)
  const large = JSON.parse(ext.decryptTextCt(rck, sent.at(-1).event.textEnc.ct))
  assert.equal(large.truncated, true)
  assert.equal(large.title, null)
})

function confirmedClaim(t) {
  const fixtureData = fixture(t)
  const { bridge, room, sent } = fixtureData
  const existing = bridge.roomKeyCache.get(room)
  bridge.ackReportedFp = existing.ackFp
  const registered = epoch => ({
    type: "room_registered", room, enc: 1, epoch, msgCount: 0,
    keyInfo: { ackFp: existing.ackFp, rckWrap: existing.rckWrap },
  })
  bridge.handle(registered(bridge.gen))
  sent.length = 0
  return { ...fixtureData, registered, existing }
}

test("a confirmed live branch change preserves the room declaration, waits for its new epoch and replies only once", async t => {
  const { bridge, request, registered, existing, sent, rck } = confirmedClaim(t)
  const command = request("navigate_tree", { targetId: "middle" })
  const previous = bridge.gen
  bridge.executeCommand = () => {
    bridge.bumpEpoch("navigate_tree")
    return { ok: true }
  }
  bridge.handle(command)
  await nextTick()
  const results = () => sent.filter(f => f.type === "command_result")
  const declarations = () => sent.filter(f => f.type === "room_register")
  assert.equal(bridge.keyState.stage, "declare")
  assert.equal(declarations().length, 1)
  assert.equal(declarations()[0].room.epoch, previous + 1)
  assert.equal(declarations()[0].room.enc, 1)
  assert.ok(declarations()[0].room.rckWrap === existing.rckWrap && declarations()[0].room.ackFp === existing.ackFp)
  bridge.handle(registered(previous))
  assert.equal(results().length, 0)
  assert.equal(bridge.keyState.stage, "declare")
  bridge.handle(registered(previous + 1))
  assert.equal(bridge.keyState.stage, "ready")
  assert.equal(declarations().length, 1)
  assert.equal(results().length, 1)
  const result = JSON.parse(ext.decryptTextCt(rck, results()[0].data.ct))
  assert.ok(result.data.ok && result.binding === command.args.binding)
})

test("a branch change probes again if any part of its verified registration has changed", t => {
  for (const changed of ["socket", "access", "account-key", "room-key", "room-id", "history", "pending"]) {
    const { bridge, sent, existing, room } = confirmedClaim(t)
    if (changed === "socket") bridge.ws = { ...bridge.ws }
    if (changed === "access") bridge.shareGeneration = 88
    if (changed === "account-key") bridge.ackReportedFp = "unverified"
    if (changed === "room-key") bridge.roomKeyCache.set(room, { ...existing })
    if (changed === "room-id") bridge.roomId = "other"
    if (changed === "history") bridge.relayEncRooms.delete(room)
    if (changed === "pending") bridge.migrationPending = { roomId: room }
    bridge.bumpEpoch("test")
    const claim = sent.find(f => f.type === "room_register")
    assert.equal(bridge.keyState.stage, "probe", changed)
    assert.ok(claim && !claim.room.enc && !claim.room.rckWrap && !claim.room.ackFp)
    assert.equal(bridge.confirmedRoom, null)
  }
})

for (const late of [false, true]) {
  test("only an active source verification can hold a session handoff, and it " +
      (late ? "expires at the migration deadline" : "survives a slow initial scan"), async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { bridge, activate, replies } = await pendingResult(t)
    clearTimeout(bridge.syncTimer)
    bridge.syncTimer = null
    bridge.keyState.stage = "migrate"
    t.mock.timers.tick(12000)
    t.mock.timers.tick((late ? ext.PROTOCOL.limits.migrationIdleMs + 1 : 75001) - 12000)
    activate()
    assert.equal(replies().length, late ? 0 : 1)
  })
}

test("sealed image or delivery options must pass the same whole-request checks before queueing", async t => {
  const { bridge, request, reject, sent, injected } = fixture(t)
  for (const command of ["prompt", "steer", "follow_up"]) {
    const args = { message: marker, cid: "send" }
    const image = { data: imageMarker, mimeType: "image/png" }
    await reject(request(command, { ...args, images: [image, { ...image, data: "incomplete!" }] }), "bad_args")
    await reject(request(command, { ...args, extra: true }), "bad_args")
    await reject(request(command, { message: marker }), "crypto_required")
  }
  assert.equal(injected.length + bridge.remoteQueue.length + bridge.pendingDeliveries.length, 0)
  assert.equal(sent.some(frame => frame.type === "event"), false)
})
