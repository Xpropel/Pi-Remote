import { after, describe, test } from "node:test"
import { createRequire } from "node:module"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createJiti } from "jiti"

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-preview-"))
after(() => fs.rmSync(temp, { recursive: true, force: true }))
Object.assign(process.env, {
  PI_REMOTE_LOG: path.join(temp, "extension.log"), PI_REMOTE_ATTACH_FILE: path.join(temp, "window.json"),
  PI_REMOTE_ACCOUNT: "admin", PI_REMOTE_DEVICE_ID: "desk", PI_REMOTE_SESSION_ACCESS: "all", PI_CODING_AGENT_DIR: temp,
})
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
const token = () => crypto.randomBytes(16).toString("hex")
const marker = "private_" + crypto.randomUUID()
const room = "live-room"

function fixture(t) {
  const bridge = new ext.Bridge()
  const sent = []
  Object.assign(bridge, {
    connected: true, authed: true, roomId: room, confirmedRoom: room, relayAuth: "key",
    deviceKey: { deviceId: "desk", contentKeys: { admin: crypto.randomBytes(32).toString("base64") } },
    keyState: { stage: "ready", roomId: room, gen: bridge.gen, accountId: "admin" },
    relayCaps: new Set(["crypto.content", "crypto.dialog"]),
    cwd: temp, busy: true, ctx: { isIdle: () => !bridge.busy },
    ws: { readyState: 1, bufferedAmount: 0, send: data => sent.push(JSON.parse(data)), close() {} },
  })
  const { rck } = bridge.ensureRoomKey(room)
  bridge.relayEncRooms.add(room)
  t.after(() => {
    bridge.clearTimers()
    assert.ok(!JSON.stringify(sent).includes(marker), "no partial prompt, tool argument or result on the wire")
  })
  const timestamp = Date.now()
  const source = { role: "assistant", provider: "fixture", model: "alpha", timestamp, content: [] }
  const start = () => bridge.forward({ type: "message_start", message: source })
  const change = (type, contentIndex, fields = {}) => bridge.forward({
    type: "message_update", message: source, assistantMessageEvent: { type, contentIndex, ...fields, partial: source },
  })
  const ask = fields => {
    const requestId = token()
    bridge.handle({ type: "live_preview_request", requestId, room, ...fields })
    return sent.find(f => f.type === "live_preview_result" && f.requestId === requestId)
  }
  const open = () => {
    const frame = ask()
    assert.equal(frame?.ok, true)
    assert.equal(frame.message.enc, 1)
    assert.equal(frame.message.role, "assistant")
    assert.ok(frame.message.ct.length <= ext.PROTOCOL.limits.livePreviewCtMax)
    const message = ext.openBody(rck, frame.message)
    assert.equal(message.timestamp, timestamp)
    assert.equal(message.stopReason, "pending")
    assert.equal(message.role, "assistant")
    assert.equal(message.model, "alpha")
    return { frame, message }
  }
  return { bridge, source, sent, start, change, ask, open }
}

test("a coalesced prefix is sent before its sealed live preview, without reading ahead into provider bursts", t => {
  const { bridge, source, sent, start, change, open, ask } = fixture(t)
  assert.equal(ask().ok, false)
  start()
  // Pi mutates the same partial ahead of queued callbacks, including
  // blocks whose text_start has not yet reached the extension.
  source.content = [
    { type: "thinking", thinking: marker + " rest" },
    { type: "text", text: "first second" },
  ]
  change("thinking_start", 0)
  change("thinking_delta", 0, { delta: marker.slice(0, 5) })
  change("thinking_delta", 0, { delta: marker.slice(5) })
  assert.ok(bridge.pendingDelta)
  const first = open()
  assert.equal(sent.at(-2).event.assistantMessageEvent.type, "thinking_delta")
  assert.equal(sent.at(-1).type, "live_preview_result")
  assert.equal(bridge.pendingDelta, null)
  assert.deepEqual(first.message.content, [{ type: "thinking", thinking: marker }])
  assert.equal(first.frame.partial, undefined)
  change("thinking_delta", 0, { delta: " rest" })
  change("text_start", 1)
  change("text_delta", 1, { delta: "first" })
  const second = open()
  assert.deepEqual(second.message.content, [source.content[0], { type: "text", text: "first" }])
  change("text_delta", 1, { delta: " second" })
  assert.deepEqual(open().message.content, source.content)
  assert.ok(open().frame.message.ct !== open().frame.message.ct, "each requested frame uses a fresh nonce")
  bridge.forward({ type: "message_end", message: source })
  assert.equal(bridge.liveProgress, null)
  assert.equal(ask().ok, false)
})

test("only currently visible tool ids are included, and argument text cannot get ahead of toolcall_end", t => {
  const { source, start, change, open } = fixture(t)
  start()
  const tool = { type: "toolCall", id: "call-1", name: "lookup", arguments: { input: marker } }
  source.content = [{ type: "image", data: marker }, tool, { type: "text", text: "answer" }]
  change("toolcall_start", 1, { id: tool.id, toolName: tool.name })
  change("toolcall_delta", 1, { delta: '{"input":' })
  const active = open()
  assert.equal(active.frame.partial, true)
  assert.deepEqual(active.message.content, [{ type: "text", text: "" }, { ...tool, arguments: {} }])
  change("toolcall_end", 1, { toolCall: tool })
  change("text_start", 2)
  change("text_delta", 2, { delta: "answer" })
  assert.deepEqual(open().message.content.slice(1), [tool, source.content[2]])
  tool.arguments = { data: marker.repeat(500) }
  const bounded = open()
  assert.equal(bounded.frame.partial, true)
  assert.deepEqual(bounded.message.content[1].arguments, {})
})

test("an oversized Unicode draft keeps aligned slots and a valid recent suffix within the ciphertext limit", t => {
  const { source, start, change, open } = fixture(t)
  start()
  const huge = ('🌈\n汉"\\\u0001').repeat(17000)
  const end = huge + marker
  source.content = [{ type: "thinking", thinking: huge }, { type: "text", text: end }]
  change("thinking_delta", 0, { delta: huge })
  change("text_delta", 1, { delta: end })
  const { message, frame } = open()
  assert.equal(frame.partial, true)
  assert.equal(message.content.length, 2)
  assert.equal(message.content[0].type, "thinking")
  assert.equal(message.content[1].type, "text")
  const suffix = message.content[1].text
  assert.ok(end.endsWith(suffix) && suffix.endsWith(marker))
  assert.ok(!/^[\udc00-\udfff]/.test(suffix), "no orphaned surrogate at the cut")
  assert.ok(frame.message.ct.length > ext.PROTOCOL.limits.livePreviewCtMax - 64)
  assert.equal(source.content[1].text, end)
})

test("no growing message serialization or copy between requests", t => {
  const { bridge, source, start, change, open } = fixture(t)
  start()
  let reads = 0
  source.content = [{ type: "text", get text() { reads++; return "a".repeat(50000) } }]
  for (let i = 0; i < 1000; i++) change("text_delta", 0, { delta: "a" })
  assert.equal(reads, 0)
  assert.ok(bridge.liveProgress.source === source)
  assert.equal(bridge.liveProgress.slots.length, 1)
  assert.equal(open().message.content[0].text.length, 1000)
  assert.equal(reads, 1)
})

test("never send a draft after cancellation, completion, identity changes or a stream transition", t => {
  for (const end of ["abort", "room", "restart", "generation", "idle", "tool-limit", "turn_end", "agent_settled", "error", "key"]) {
    const { bridge, source, start, change, ask } = fixture(t)
    start()
    source.content = [{ type: "text", text: marker }]
    change("text_delta", 0, { delta: marker })
    assert.equal(ask({ room: "other" }).ok, false)
    if (end === "abort") bridge.noteTurnStopped("remote")
    else if (end === "room") bridge.roomId = "another"
    else if (end === "restart") bridge.forward({ type: "agent_start" })
    else if (end === "generation") bridge.gen++
    else if (end === "idle") bridge.setBusy(false)
    else if (end === "tool-limit") change("toolcall_start", 1_000_000)
    else if (end === "error") change("error", 0, { error: marker })
    else if (end === "key") bridge.roomKeyCache.clear()
    else bridge.forward({ type: end })
    const frame = ask()
    assert.equal(frame?.ok, false, end)
    assert.deepEqual(Object.keys(frame).sort(), ["ok", "requestId", "room", "type"])
  }
})

test("a viewer pull cannot replay an old preview onto a replacement socket", t => {
  const { bridge, start, change, ask, sent } = fixture(t)
  start()
  change("text_start", 0)
  bridge.handle({ type: "live_preview_request", room, requestId: "bad" })
  assert.equal(sent.some(f => f.type === "live_preview_result"), false)
  bridge.flushPending = () => { bridge.ws = { ...bridge.ws } }
  assert.equal(ask(), undefined)
  assert.equal(sent.some(f => f.type === "live_preview_result"), false)
})


describe("Room history frames and stream continuity", () => {
  const { sealedEvent, sealedMessage } = createRequire(import.meta.url)("../relay/roomProtection.js")
  const MiB = 1024 * 1024
  const room = "history-room"
  const rev = "65bb42f9fc1a"
  const item = (i, text = String(i)) => ({
    role: "assistant", timestamp: i, content: [{ type: "text", text: marker + text }],
  })

  function fixture(t, sealed, total = 6) {
    const bridge = new ext.Bridge()
    const sent = [], notices = []
    const source = Array.from({ length: total }, (_, i) => item(i + 1))
    let clear = false, maxBytes = 0
    const ws = { readyState: 1, bufferedAmount: 0, close() {}, send(raw) {
      clear ||= raw.includes(marker)
      maxBytes = Math.max(maxBytes, Buffer.byteLength(raw))
      sent.push(JSON.parse(raw))
    } }
    Object.assign(bridge, {
      connected: true, authed: true, roomId: room, confirmedRoom: room, relayAuth: sealed ? "key" : "shared",
      deviceKey: sealed ? { deviceId: "desk", contentKeys: { admin: crypto.randomBytes(32).toString("base64") } } : null,
      relayCaps: new Set(["crypto.content"]), cwd: temp, ws, mirror: () => source,
      ctx: { cwd: temp, isIdle: () => true }, notifySafe: (_, text) => notices.push(text),
    })
    const key = sealed && bridge.ensureRoomKey(room)
    if (sealed) {
      bridge.relayEncRooms.add(room)
      bridge.keyState = { stage: "ready", roomId: room, gen: bridge.gen, accountId: "admin" }
      bridge.ackReportedFp = key.ackFp
    }
    const open = body => {
      if (!sealed) return body
      assert.ok(sealedMessage(body))
      return ext.openBody(key.rck, body)
    }
    const hash = source => sealed ? ext.contentHashOf(key.rck, source) : ext.hashOf(source)
    const syncs = () => sent.filter(f => f.type === "sync")
    const pages = () => sent.filter(f => f.type === "snapshot")
    const ends = () => sent.filter(f => f.event?.type === "message_end")
    const anchor = (count, requestId, offset = 0) => ({
      type: "room_registered", room, rev, epoch: bridge.gen, msgCount: count, enc: sealed ? 1 : 0,
      ...(sealed && { keyInfo: { ackFp: key.ackFp, rckWrap: key.rckWrap } }),
      firstHash: hash(source[offset]), lastHash: hash(source[count + offset - 1]),
      tailHashes: source.slice(offset + Math.max(0, count - 8), offset + count).map(hash),
      ...(requestId && { requestId }),
    })
    // Exercise the actual serializer and event order with a tiny page for
    // failure permutations. The real 12 MiB ceiling is tested separately.
    const paginate = (offset = 0) => {
      const serialize = bridge.serializeSnapshot.bind(bridge)
      bridge.serializeSnapshot = (messages, extra, drop, target, rck, start, stop) =>
        serialize(messages, extra, drop, target, rck, start, extra.mode === "append" ? Math.min(stop, start + 2) : stop)
      bridge.syncSnapshot(anchor(1, undefined, offset))
      assert.equal(pages().length, 1)
      assert.equal(pages()[0].messages.length, 2)
      assert.equal(syncs().length, 1)
      return syncs()[0].requestId
    }
    t.after(() => {
      bridge.clearTimers()
      if (sealed) assert.ok(!clear, "encrypted history and live events never carry the source text")
      assert.ok(maxBytes <= 12 * MiB)
      assert.ok(!notices.some(text => text.includes(marker)))
      if (fs.existsSync(process.env.PI_REMOTE_LOG)) assert.ok(!fs.readFileSync(process.env.PI_REMOTE_LOG, "utf8").includes(marker))
    })
    return { bridge, sent, notices, source, key, open, hash, anchor, paginate, syncs, pages, ends }
  }

  for (const sealed of [false, true]) {
    const mode = sealed ? "sealed" : "plain"
    test(mode + " oversized single and aggregate messages keep valid live and snapshot bodies with stable anchors", t => {
      const { source, bridge, pages, ends, open, hash } = fixture(t, sealed, 2)
      const long = "x".repeat(10 * MiB)
      const many = "y".repeat(180 * 1024)
      const large = [
        item(3, "head" + long + "tail"),
        { role: "user", timestamp: 4, content: Array.from({ length: 80 }, (_, i) =>
          ({ type: "text", text: marker + "head" + i + many + "tail" + i })) },
      ]
      for (const message of large) {
        const initialLength = message.content[0].text.length
        bridge.sendEvent({ type: "message_end", message }, true)
        if (sealed) assert.ok(sealedEvent(ends().at(-1).event))
        const live = open(ends().at(-1).event.message)
        assert.equal(live.truncated, true)
        assert.equal(live.role, message.role)
        assert.equal(live.timestamp, message.timestamp)
        const text = live.content.map(b => b.text).join("")
        assert.ok(text.startsWith(marker + "head"))
        assert.ok(text.endsWith(message === large[0] ? "tail" : "tail79"))
        assert.equal(text.split("\n…\n").length, 2)
        assert.ok(text.length <= 256 * 1024 + 3)
        assert.equal(message.content[0].text.length, initialLength)
        assert.equal(message.truncated, undefined)
        source.push(message)
        bridge.pushSnapshot("seed", source)
        const seed = pages().at(-1)
        assert.equal(seed.messages.length, source.length)
        assert.equal(seed.dropped, undefined)
        assert.equal(seed.truncated, undefined)
        assert.ok(hash(open(seed.messages.at(-1))) === hash(live))
        const before = pages().length
        bridge.syncSnapshot({ rev, msgCount: source.length, firstHash: hash(source[0]), lastHash: hash(live), tailHashes: [hash(live)] })
        assert.equal(pages().length, before, "resync recognizes the same projected body")
      }
      bridge.sendEvent({ type: "message_end", message: item(5) }, true)
      assert.equal(open(ends().at(-1).event.message).timestamp, 5)
      assert.equal(bridge.encWriteRejected, false)
      if (sealed) assert.equal(ext.oversizeFallback(ends()[0], 20 * MiB), null)
    })

    test(mode + " multi-page recovery rechecks each anchor and sends live messages after the confirmed final page", t => {
      const { source, bridge, pages, ends, open, syncs, hash, anchor, paginate } = fixture(t, sealed, 7)
      const first = paginate(1) // The first server generation was seeded from a bounded suffix.
      assert.match(first, /^[a-f0-9]{32}$/)
      assert.deepEqual(pages()[0].base, { count: 1, hash: hash(source[1]), rev })
      const live = item(8)
      source.push(live)
      bridge.sendEvent({ type: "message_end", message: live }, true)
      assert.equal(ends().length, 0)
      bridge.handle(anchor(3, "d".repeat(32), 1))
      bridge.handle(anchor(3, undefined, 1))
      bridge.handle({ ...anchor(3, first, 1), room: "other" })
      assert.equal(pages().length, 1)
      bridge.handle(anchor(3, first, 1))
      assert.equal(pages().length, 2)
      const second = syncs()[1].requestId
      assert.notEqual(first, second)
      bridge.handle(anchor(3, first, 1))
      assert.equal(pages().length, 2)
      bridge.handle(anchor(5, second, 1))
      assert.equal(ends().length, 0)
      const last = syncs()[2].requestId
      assert.equal(pages().length, 3)
      bridge.handle(anchor(6, last, 1))
      assert.deepEqual(pages().flatMap(page => page.messages.map(message => open(message).timestamp)), [3, 4, 5, 6, 7])
      assert.deepEqual(pages().map(p => p.base.count), [1, 3, 5])
      assert.ok(pages().every(p => p.mode === "append" && p.base.rev === rev && p.truncated === undefined))
      assert.deepEqual(ends().map(f => open(f.event.message).timestamp), [8])
      bridge.handle(anchor(6, last, 1))
      assert.equal(pages().length, 3)
      assert.equal(ends().length, 1)
      assert.equal(syncs().length, 3)
    })
  }

  test("tool identities, image addresses and custom, bash and summary fields survive clipping without executable fragments", t => {
    const { bridge, open, ends } = fixture(t, true)
    const long = "🖥".repeat(3000000)
    const emit = message => {
      bridge.sendEvent({ type: "message_end", message }, true)
      const body = open(ends().at(-1).event.message)
      assert.equal(body.truncated, true)
      assert.equal(body.role, message.role)
      return body
    }
    const blocks = [
      ...Array.from({ length: 2002 }, () => ({ type: "text", text: marker })),
      { type: "toolCall", id: "call", name: "write", arguments: { path: marker, content: long } },
      { type: "text", text: "tail" },
    ]
    const assistant = emit({ role: "assistant", timestamp: 55, content: blocks })
    assert.equal(assistant.content.length, 2000)
    const call = assistant.content.find(b => b.type === "toolCall")
    assert.equal(call.id, "call")
    assert.equal(call.name, "write")
    assert.equal(call.truncated, true)
    assert.deepEqual(call.arguments, {})
    assert.ok(assistant.content.at(-1).text.endsWith("tail"))
    const image = { type: "image", mimeType: "image/jpeg", data: "abcd", entryId: "raw", blockIndex: 91 }
    const result = emit({ role: "toolResult", timestamp: 56, toolCallId: "call", toolName: "write", isError: true,
      content: [{ type: "text", text: long }, image, { type: "image", data: "1234" }] })
    assert.equal(result.toolCallId, "call")
    assert.equal(result.toolName, "write")
    assert.equal(result.isError, true)
    assert.equal(result.content[1].entryId, image.entryId)
    assert.equal(result.content[1].blockIndex, 91)
    assert.equal(result.content[1].data, "")
    assert.equal(result.content[2].blockIndex, undefined)
    assert.equal(image.data, "abcd")
    const custom = emit({ role: "custom", customType: "notice", content: long })
    assert.ok(custom.content.isWellFormed())
    const bash = emit({ role: "bashExecution", command: "echo", output: long, exitCode: 27 })
    assert.equal(bash.exitCode, 27)
    assert.equal(bash.command, "echo")
    assert.ok(bash.output.isWellFormed())
    for (const role of ["compactionSummary", "branchSummary"]) {
      const body = emit({ role, summary: long })
      assert.ok(body.summary.isWellFormed() && body.summary.length <= 256 * 1024 + 3)
    }
  })

  test("oversized tool arguments and answers obey the sealed field and combined frame limits", t => {
    const { bridge, sent, key } = fixture(t, true)
    const text = marker + "a".repeat(9 * MiB)
    const args = { content: text }
    bridge.sendEvent({ type: "tool_execution_end", toolCallId: "job", toolName: "write", args,
      result: { content: [{ type: "text", text }] } }, true)
    const event = sent.at(-1).event
    assert.ok(sealedEvent(event))
    assert.equal(event.toolCallId, "job")
    assert.equal(event.omitted, true)
    assert.equal(ext.decryptTextCt(key.rck, event.args.ct), "{}")
    assert.equal(JSON.parse(ext.decryptTextCt(key.rck, event.result.ct)).truncated, true)
  })

  test("the real sealed frame budget seeds a nonempty suffix, appends from the front and refuses incomplete migration", t => {
    const { source, bridge, open, anchor, pages, syncs } = fixture(t, true, 1)
    const text = "a".repeat(256 * 1024)
    for (let i = 2; i <= 45; i++) source.push(item(i, text))
    bridge.pushSnapshot("seed", source)
    const seed = pages()[0]
    assert.equal(seed.truncated, true)
    assert.ok(seed.messages.length > 0)
    assert.equal(seed.dropped + seed.messages.length, source.length)
    assert.equal(open(seed.messages[0]).timestamp, seed.dropped + 1)
    assert.equal(open(seed.messages.at(-1)).timestamp, 45)
    seed.messages = []
    bridge.syncSnapshot(anchor(1))
    const first = pages()[1]
    assert.equal(first.mode, "append")
    assert.ok(first.messages.length > 0 && first.messages.length < source.length - 1)
    assert.equal(first.truncated, undefined)
    assert.equal(first.dropped, undefined)
    assert.equal(open(first.messages[0]).timestamp, 2)
    const boundary = first.messages.length + 1
    first.messages = []
    bridge.handle(anchor(boundary, syncs()[0].requestId))
    const second = pages()[2]
    assert.equal(second.base.count, boundary)
    assert.equal(open(second.messages.at(-1)).timestamp, 45)
    assert.equal(second.messages.length + boundary, source.length)
    bridge.handle(anchor(45, syncs()[1].requestId))
    bridge.pushSnapshot("realign", source)
    assert.equal(pages().length, 3, "an unaligned short suffix cannot replace a complete remote history")
    bridge.migrationPending = { roomId: room }
    bridge.pushSnapshot("migration", source)
    bridge.pushSnapshot("migration", [item(46, "m".repeat(10 * MiB))])
    assert.equal(pages().length, 3)
    assert.equal(bridge.migrationTrailerSent, false)
    assert.ok(bridge.migrationPending)
  })

  for (const reason of ["rev", "epoch", "count", "first", "last", "tail", "local", "end", "busy", "snapshot_request",
    "history_conflict", "incomplete", "no encryption", "wrap", "request timeout"]) {
    test("stop without full replacement or retries on " + reason, t => {
      if (reason === "request timeout") t.mock.timers.enable({ apis: ["setTimeout"] })
      const { source, bridge, notices, pages, ends, anchor, syncs, paginate } = fixture(t, true)
      const id = paginate()
      bridge.sendEvent({ type: "message_end", message: item(7) }, true)
      const valid = anchor(3, id)
      let answer = { ...valid }
      switch (reason) {
        case "rev": answer.rev = "89aac32e4567"; break
        case "epoch": answer.epoch++; break
        case "count": answer.msgCount--; break
        case "first": answer.firstHash = "f".repeat(64); break
        case "last": answer.lastHash = "0".repeat(64); break
        case "tail": answer.tailHashes = [marker, answer.lastHash]; break
        case "local": source[1] = item(71); break
        case "end": source[5] = item(72); break
        case "busy": answer = { type: "error", room, code: "busy", id, message: marker }; break
        case "snapshot_request": answer = { type: "snapshot_request", room, reason: marker }; break
        case "history_conflict": answer = { type: "error", room, code: "history_conflict", message: marker }; break
        case "incomplete": answer.historyIncomplete = true; break
        case "no encryption": answer.enc = 0; break
        case "wrap": answer.keyInfo = { ...answer.keyInfo, rckWrap: marker }; break
        case "request timeout": t.mock.timers.tick(10001); break
      }
      bridge.handle(answer)
      bridge.handle(valid)
      assert.equal(pages().length, 1)
      assert.equal(syncs().length, 1)
      assert.equal(notices.length, 1)
      if (reason === "busy") assert.match(notices[0], /indexing/)
      assert.equal(ends().length, 1)
      bridge.sendEvent({ type: "message_end", message: item(8) }, true)
      assert.equal(ends().length, 2)
      assert.ok(ends().every(frame => sealedEvent(frame.event)))
    })
  }

  for (const action of ["socket", "access", "epoch", "room", "key", "disconnect", "crypto_required"]) {
    test("discard in-flight wire frames after " + action + " changes", t => {
      const { bridge, pages, ends, anchor, paginate } = fixture(t, true)
      const id = paginate()
      const reply = anchor(3, id)
      bridge.sendEvent({ type: "message_end", message: item(7) }, true)
      if (action === "socket") bridge.ws = { ...bridge.ws }
      if (action === "access") bridge.shareGeneration = 10
      if (action === "epoch") bridge.gen++
      if (action === "room") bridge.roomId = "next"
      if (action === "key") bridge.roomKeyCache.clear()
      if (action === "disconnect") bridge.socketGone()
      if (action === "crypto_required") bridge.handle({ type: "error", room, code: "crypto_required" })
      bridge.handle(reply)
      assert.equal(pages().length, 1)
      assert.equal(ends().length, 0)
    })
  }

  test("small images keep their real entry positions through aggregate clipping and avoid repeated branch scans", async t => {
    const { bridge, ends, open, hash } = fixture(t, true)
    let leaf = null, scans = 0
    bridge.ctx.sessionManager = {
      getLeafEntry() { return leaf },
      getBranch() { scans++; return leaf ? [leaf] : [] },
    }
    bridge.pushUsage = () => {}
    for (const big of [false, true]) {
      const image = { type: "image", mimeType: "image/jpeg", data: "abcd" }
      const message = { role: "user", timestamp: big ? 2 : 1, content: [
        { type: "text", text: big ? "w".repeat(10 * MiB) : marker }, image,
      ] }
      bridge.forward({ type: "message_end", message })
      leaf = { type: "message", message, id: "entry-" + message.timestamp }
      await new Promise(resolve => setImmediate(resolve))
      const body = open(ends().at(-1).event.message)
      const shown = body.content.find(block => block.type === "image")
      assert.equal(shown.entryId, leaf.id)
      assert.equal(shown.blockIndex, 1)
      assert.equal(shown.data, big ? "" : "abcd")
      assert.equal(image.blockIndex, undefined)
      assert.equal(scans, 0)
      const [fromDisk] = ext.mirrorMessages([leaf])
      const fresh = JSON.parse(bridge.serializeSnapshot([fromDisk], {}, true).json).messages[0]
      assert.ok(hash(fresh) === hash(body))
    }
  })

  test("live preview and state stay in order with the pending stream and an ordinary probe runs only after catch-up", t => {
    const { bridge, sent, syncs, anchor, paginate } = fixture(t, true)
    const id = paginate()
    let probes = 0
    bridge.scheduleProbe = () => { probes++ }
    bridge.requestSync("later")
    bridge.requestSync("coalesce")
    bridge.sendEvent({ type: "message_start", message: item(7) }, true)
    bridge.sendEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: marker } }, false)
    bridge.send({ type: "live_preview_result", room, requestId: "5".repeat(32), ok: false }, { essential: true })
    bridge.send({ type: "state", room, busy: false }, { essential: true })
    const observed = () => sent.map(f => f.event?.type || f.type)
      .filter(type => ["message_start", "message_update", "live_preview_result", "state"].includes(type))
    assert.equal(probes, 0)
    assert.deepEqual(observed(), [])
    bridge.handle(anchor(3, id))
    bridge.handle(anchor(5, syncs().at(-1).requestId))
    bridge.handle(anchor(6, syncs().at(-1).requestId))
    assert.deepEqual(observed(), ["message_start", "message_update", "live_preview_result", "state"])
    assert.equal(probes, 1)
  })

  test("the bounded queue releases the current live timeline without late appends on overflow", t => {
    const { bridge, pages, ends, notices, anchor, paginate } = fixture(t, true)
    const id = paginate()
    for (let n = 0; n < 258; n++) bridge.sendEvent({ type: "message_end", message: item(7 + n) }, true)
    bridge.handle(anchor(3, id))
    assert.equal(notices.length, 1)
    assert.equal(ends().length, 258)
    assert.ok(ends().every(f => sealedEvent(f.event)))
    assert.equal(pages().length, 1)
  })

  test("the limit is 3 MiB of UTF-8 JSON, preserving ordinary bodies and clipping escape-heavy or multi-byte text", t => {
    const { bridge, ends, open } = fixture(t, false)
    for (const [text, clipped] of [
      ["A".repeat(3 * MiB - 2048), false],
      ["A".repeat(3 * MiB), true],
      ["界".repeat(MiB), true],
      ["\u0001".repeat(MiB / 2), true],
    ]) {
      bridge.sendEvent({ type: "message_end", message: item(1, text) }, true)
      const body = open(ends().pop().event.message)
      assert.equal(!!body.truncated, clipped)
      assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 3 * MiB)
      if (!clipped) assert.ok(body.content[0].text.endsWith(text))
    }
  })

  test("encrypted snapshot refusal also applies when its error references the current sync request", t => {
    const { bridge, ends, paginate } = fixture(t, true)
    const id = paginate()
    bridge.sendEvent({ type: "message_end", message: item(7) }, true)
    bridge.handle({ type: "error", code: "crypto_required", id, room })
    bridge.sendEvent({ type: "message_end", message: item(8) }, true)
    assert.equal(ends().length, 0)
    assert.equal(bridge.encWriteRejected, true)
  })
})

test("the standalone browser display projection matches live messages without serializing ordinary text twice", async t => {
  const { previewHistoryMessage } = await jiti.import(new URL("../ui/src/relay/messagePreview.generated.ts", import.meta.url).pathname)
  const plain = { role: "assistant", timestamp: 99, content: [{ type: "text", text: marker }] }
  const large = {
    role: "assistant", timestamp: 98,
    content: [{ type: "text", text: marker + "句".repeat(1024 * 1024) },
      { type: "toolCall", name: "echo", id: "call", arguments: { value: marker } }],
  }
  const ordinary = { ...plain }
  Object.defineProperty(ordinary, "toJSON", { value: () => { throw Error("unexpected serialization") } })
  assert.ok(previewHistoryMessage(ordinary) === ordinary)
  const { bridge, sent } = fixture(t)
  const { rck } = bridge.roomKeyCache.get(room)
  bridge.sendEvent({ type: "message_end", message: large }, true)
  const live = ext.openBody(rck, sent.at(-1).event.message)
  const projected = previewHistoryMessage(large)
  assert.ok(live.truncated && projected.truncated)
  assert.ok(JSON.stringify(live.content[0].text) === JSON.stringify(projected.content[0].text))
  assert.equal(projected.content[1].id, "call")
  assert.deepEqual(projected.content[1].arguments, {})
  assert.ok(previewHistoryMessage(projected) === projected)
  assert.ok(large.content[0].text.length > 1024 * 1024)
})
