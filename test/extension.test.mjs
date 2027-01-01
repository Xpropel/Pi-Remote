// Pure extension functions that do not depend on the pi runtime: hashing, mirror mapping,
// event projection, image/large-frame degradation.
// The extension mixes TS + CommonJS require, loaded with jiti (the same way pi loads it).
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const store = require("../relay/store.js")
// Log to system temp dir (on Windows "/tmp" resolves to D:\tmp on the current drive); clean up afterwards.
const LOG_PATH = path.join(os.tmpdir(), `pi-remote-extension-test-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
// Point attach state file at a nonexistent temp path so tests never read the user's real ~/.pi/agent/remote-attach.json.
process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-attach-test-${process.pid}-missing.json`)
after(() => {
  for (const f of [LOG_PATH, LOG_PATH + ".old"]) fs.rmSync(f, { force: true })
})
process.env.PI_REMOTE_TOKEN = ""
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const bigPng = "A".repeat(300 * 1024)

test("hashOf matches relay/store byte-for-byte (prerequisite for append alignment)", () => {
  const samples = [
    { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1700000000000 },
    { role: "user", content: "plain string content", timestamp: 5 },
    { role: "assistant", content: [{ type: "text", text: "a" }, { type: "toolCall", id: "t", name: "bash", arguments: {} }], timestamp: 7 },
    { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "out" }], timestamp: 8 },
    { role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0, timestamp: 9 },
    { role: "custom", customType: "remote-bash", content: [{ type: "text", text: "x" }], timestamp: 10 },
    { role: "compactionSummary", summary: "summary", timestamp: 11 },
    { role: "branchSummary", summary: "branch", timestamp: 12 },
    { role: "user", content: [{ type: "text", text: "x".repeat(5000) }], timestamp: 13 },
  ]
  for (const m of samples) assert.equal(ext.hashOf(m), store.hashOf(m), JSON.stringify(m).slice(0, 80))
})

test("mirrorMessages: keeps full branch path (including custom/summary/compaction), excludes system", () => {
  const out = ext.mirrorMessages([
    { type: "message", message: { role: "user", content: "q" } },
    { type: "message", message: { role: "system", content: "s" } },
    { type: "custom_message", customType: "remote-bash", content: [{ type: "text", text: "o" }], display: true, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "branch_summary", summary: "b", fromId: "x", timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "compaction", summary: "c", tokensBefore: 100, timestamp: "2026-01-01T00:00:00.000Z" },
    { type: "model_change", provider: "p" },
  ])
  assert.deepEqual(out.map((m) => m.role), ["user", "custom", "branchSummary", "compactionSummary"])
})

test("provider diagnostics are masked on live, final and mirrored messages without changing Pi history", () => {
  const text = "401 Authorization: Bearer example-diagnostic-value\nhttps://example.invalid/path?token=link-value"
  const content = Object.freeze([{ type: "text", text: "Keep code with token=sample as written" }])
  const message = Object.freeze({ role: "assistant", stopReason: "error", errorMessage: text, content })
  const entry = Object.freeze({ type: "message", id: "a", message })
  const check = diagnostic => {
    assert.match(diagnostic, /401/)
    assert.doesNotMatch(diagnostic, /example-diagnostic-value|link-value/)
  }
  for (const event of [
    { type: "message_end", message }, { type: "message_start", message }, { type: "turn_end", message },
  ]) {
    const projected = ext.projectEvent(event)
    check(projected.message.errorMessage)
    assert.equal(projected.message.content, content)
  }
  check(ext.projectEvent({ type: "entry_appended", entry }).entry.message.errorMessage)
  check(ext.projectEvent({ type: "message_update", assistantMessageEvent: { type: "error", error: message } })
    .assistantMessageEvent.error.errorMessage)
  check(ext.projectEvent({ type: "message_update", assistantMessageEvent: { type: "error", error: text } })
    .assistantMessageEvent.error)
  for (const [type, key] of [["auto_retry_start", "errorMessage"], ["auto_retry_end", "finalError"], ["compaction_end", "errorMessage"]]) {
    check(ext.projectEvent({ type, [key]: text })[key])
  }
  const mirrored = ext.mirrorMessages([entry, message])
  for (const output of mirrored) {
    check(output.errorMessage)
    assert.equal(output.content, content)
  }
  const unchanged = { role: "assistant", stopReason: "stop", content }
  assert.equal(ext.mirrorMessages([unchanged])[0], unchanged)
  assert.equal(ext.projectEvent({ type: "message_end", message: unchanged }).message, unchanged)
  assert.equal(message.errorMessage, text)
})

test("the Pi extension and browser only infer retries for transient provider failures", () => {
  for (const [diagnostic, retryable] of [
    ["fetch failed (Proxy response (403) !== 200 when HTTP Tunneling)", false],
    ["CONNECT tunnel failed, response 407", false],
    ["fetch failed", true],
    ["503 temporarily unavailable", true],
    ["429 insufficient_quota", false],
    ["429 Too Many Requests", true],
    ["401 invalid_api_key", false],
    ["maximum context length exceeded", false],
  ]) {
    const bridge = new ext.Bridge()
    bridge.roomId = "A"
    bridge.connected = true
    bridge.authed = true
    bridge.ws = { bufferedAmount: 0, send() {}, close() {} }
    bridge.forward({ type: "message_end", message: {
      role: "assistant", content: [], stopReason: "error", errorMessage: diagnostic,
    } })
    assert.equal(!!bridge.pendingRetryError, retryable, diagnostic)
    bridge.stop()
  }
})

test("projectEvent: measure tool update details once and preserve the exact serialized boundary", () => {
  const { HEAVY_FIELD_CHARS } = jiti(new URL("../extension/src/constants.ts", import.meta.url).pathname)
  const update = (details) => {
    const partialResult = Object.freeze({ content: [{ type: "text", text: "stream" }], details })
    const event = Object.freeze({ type: "tool_execution_update", partialResult })
    const result = ext.projectEvent(event).partialResult
    assert.equal(partialResult.details, details)
    assert.equal(result.content[0].text, "stream")
    return result.details
  }
  const fits = ["x".repeat(HEAVY_FIELD_CHARS - 4)]
  assert.equal(JSON.stringify(fits).length, HEAVY_FIELD_CHARS)
  assert.equal(update(fits), fits)

  // Some Pi tools materialize their details lazily. A second serialization
  // would both repeat the work and report the size of a different snapshot.
  let calls = 0
  const details = {
    toJSON() { return ++calls === 1 ? "x".repeat(HEAVY_FIELD_CHARS - 1) : null },
  }
  assert.deepEqual(update(details), {
    omitted: true, kind: "object", length: undefined, chars: HEAVY_FIELD_CHARS + 1,
  })
  assert.equal(calls, 1)

  const circular = []
  circular.push(circular)
  assert.deepEqual(update(circular), { omitted: true, kind: "array", length: 1, chars: Number.MAX_SAFE_INTEGER })
})

test("projectEvent: turn_end omits O(session) context and replaces large images without mutating source objects", () => {
  const image = { type: "image", mimeType: "image/png", data: bigPng }
  const message = { role: "assistant", content: [{ type: "text", text: "hi" }] }
  const event = {
    type: "turn_end",
    message,
    toolResults: [{ role: "toolResult", content: [image] }],
    context: { contextEntries: new Array(2000).fill({ a: "x".repeat(50) }), contextMessages: [] },
  }
  const projected = ext.projectEvent(event)
  const size = JSON.stringify(projected).length
  assert.ok(size < 4096, `projected size ${size} bytes`)
  const shrunk = projected.toolResults[0].content[0]
  assert.equal(shrunk.omitted, true)
  assert.equal(shrunk.data, "")
  assert.equal(shrunk.omittedBytes, Math.floor((bigPng.length * 3) / 4))
  assert.equal(image.data, bigPng, "source object (live session reference) must not be mutated")
})

test("projectEvent: tool_execution_end copies exit_code/wall_time_seconds from structuredContent without mutating source", () => {
  const event = {
    type: "tool_execution_end",
    toolCallId: "t-1",
    toolName: "bash",
    isError: true,
    result: {
      content: [{ type: "text", text: "oops\n\nCommand exited with code 2" }],
      details: {},
      structuredContent: { output: "oops", truncated: false, exit_code: 2, wall_time_seconds: 1.5 },
    },
  }
  const out = ext.projectEvent(event)
  assert.equal(out.exit_code, 2)
  assert.equal(out.wall_time_seconds, 1.5)
  assert.equal(out.termStatus, undefined, "normal failure does not set termStatus")
  assert.equal(event.exit_code, undefined, "source event (live session reference) must not gain fields")
  assert.equal(event.wall_time_seconds, undefined)
  // Top-level structuredContent is also recognized regardless of nesting depth.
  const top = ext.projectEvent({
    type: "tool_execution_end",
    toolCallId: "t-2",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0, wall_time_seconds: 0.2 },
  })
  assert.equal(top.exit_code, 0)
  assert.equal(top.wall_time_seconds, 0.2)
  assert.equal(top.termStatus, undefined)
})

test("projectEvent: sets termStatus only on trailing timeout/abort suffix of errored end text", () => {
  const end = (text, extra = {}) =>
    ext.projectEvent({
      type: "tool_execution_end",
      toolCallId: "t-1",
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text }], details: {} },
      ...extra,
    })
  assert.equal(end("out\n\nCommand timed out after 30 seconds").termStatus, "timeout")
  assert.equal(end("out\n\nCommand timed out after 1.5 seconds\n").termStatus, "timeout")
  assert.equal(end("out\n\nCommand aborted").termStatus, "aborted")
  assert.equal(end("out\n\nCommand aborted\n").termStatus, "aborted")
  assert.equal(end("Command aborted\nmore output").termStatus, undefined, "matches trailing suffix only")
  assert.equal(end("done").termStatus, undefined)
  assert.equal(end("", { isError: false }).termStatus, undefined, "never fabricate without suffix")
  assert.equal(end("Command aborted", { isError: false }).termStatus, undefined, "successful output with matching text is not aborted")
  // Non-finite structured fields are ignored.
  const bad = ext.projectEvent({
    type: "tool_execution_end",
    toolCallId: "t-3",
    toolName: "bash",
    isError: true,
    result: { structuredContent: { exit_code: "2", wall_time_seconds: NaN } },
  })
  assert.equal("exit_code" in bad, false)
  assert.equal("wall_time_seconds" in bad, false)
})

test("Bridge: live message_end fills real entryId/blockIndex on omitted image after persistence, preserving order", async () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true // business sends are gated on auth_result ok; simulate an authenticated connection
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const branch = []
  b.ctx = { sessionManager: { getBranch: () => branch } }
  const original = "A".repeat(300 * 1024)
  const message = {
    role: "user",
    content: [{ type: "text", text: "see image" }, { type: "image", mimeType: "image/png", data: original }],
    timestamp: 1,
  }
  b.forward({ type: "message_end", message })
  b.forward({ type: "turn_end", message: { role: "assistant", content: [] } })
  assert.equal(sent.filter((f) => f.type === "event").length, 0, "do not emit unaddressable frame before persistence; subsequent events queue behind it")

  // pi appendMessage stores the same message object reference; reading branch returns the real entry id.
  branch.push({ id: "e9", type: "message", parentId: null, message })
  await new Promise((resolve) => setImmediate(resolve))
  const events = sent.filter((f) => f.type === "event").map((f) => f.event)
  assert.deepEqual(events.map((e) => e.type), ["message_end", "turn_end"], "order preserved")
  const block = events[0].message.content[1]
  assert.equal(block.entryId, "e9")
  assert.equal(block.blockIndex, 1, "blockIndex is the original content index, not counted after projection")
  assert.equal(block.data, "", "projected placeholder still omits image data")
  assert.equal(block.omitted, true)
  assert.equal(message.content[1].entryId, undefined, "must not mutate pi's live message object")
  assert.equal(message.content[1].data, original)
})

test("Bridge: live message_end does not guess address when persisted entry is missing and still emits in order", async () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.ctx = {
    sessionManager: {
      getBranch: () => [{ id: "other", type: "message", message: { role: "user", content: "other", timestamp: 2 } }],
    },
  }
  const message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "A".repeat(300 * 1024) }], timestamp: 1 }
  b.forward({ type: "message_end", message })
  b.forward({ type: "turn_end", message: { role: "assistant", content: [] } })
  // The lookup budget is counted in event-loop turns. A fixed timer
  // can fire ahead of a scheduled immediate on a heavily loaded runner.
  for (let i = 0; i < 40 && b.pendingImageAddress; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(b.pendingImageAddress, null, "unresolved lookups must terminate within the attempt budget")
  const events = sent.filter((f) => f.type === "event").map((f) => f.event)
  assert.deepEqual(events.map((e) => e.type), ["message_end", "turn_end"])
  assert.equal(events[0].message.content[0].entryId, undefined, "never guess when entry cannot be located")
  assert.equal(events[0].message.content[0].blockIndex, undefined)
  assert.equal(events[0].message.content[0].data, "", "omitted data remains placeholder")
})

test("Bridge: callbacks from an older image do not spend the new image's lookup attempts", async () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const branch = []
  b.ctx = { sessionManager: { getBranch: () => branch } }
  const messages = Array.from({ length: 8 }, (_, i) => ({
    role: "user", content: [{ type: "image", mimeType: "image/png", data: bigPng }], timestamp: i + 1,
  }))
  for (const message of messages) b.forward({ type: "message_end", message })
  b.forward({ type: "turn_end", message: { role: "assistant", content: [] } })
  // Earlier image lookups were superseded before their callbacks could run.
  // Only the newest message is persisted, after a few event loop iterations.
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
  const message = messages.at(-1)
  branch.push({ id: "last", type: "message", message })
  await new Promise(resolve => setImmediate(resolve))
  const events = sent.filter(f => f.type === "event").map(f => f.event)
  assert.deepEqual(events.map(event => event.type), [...messages.map(() => "message_end"), "turn_end"])
  assert.ok(events.slice(0, -2).every(event => !event.message.content[0].entryId))
  const image = events.at(-2).message.content[0]
  assert.equal(image.entryId, "last")
  assert.equal(image.blockIndex, 0)
  assert.equal(image.data, "")
})

test("Bridge: switching with an unresolved image keeps the old frame and its followers in the old room", async () => {
  const b = new ext.Bridge()
  b.roomId = "old"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.ctx = { sessionManager: { getBranch: () => [] } }
  const message = {
    role: "user", timestamp: 1,
    content: [{ type: "text", text: "belongs to old" }, { type: "image", mimeType: "image/png", data: bigPng }],
  }
  b.forward({ type: "message_end", message })
  b.forward({ type: "turn_end", message: { role: "assistant", content: [] } })
  assert.ok(b.pendingImageAddress)
  b.bindSession({ sessionManager: { sessionId: "new", getBranch: () => [], getEntries: () => [] }, cwd: "/tmp" })
  if (b.syncTimer) { clearTimeout(b.syncTimer); b.syncTimer = null }
  b.forward({ type: "message_end", message: { role: "user", content: "belongs to new", timestamp: 2 } })
  await new Promise(resolve => setImmediate(resolve))
  const frames = sent.filter(f => f.type === "event" && ["message_end", "turn_end"].includes(f.event.type))
  assert.deepEqual(frames.map(f => [f.room, f.event.type]), [["old", "message_end"], ["old", "turn_end"], ["new", "message_end"]])
  assert.equal(frames[0].event.message.content[1].entryId, undefined)
  assert.ok(!JSON.stringify(sent.filter(f => f.room === "new")).includes("belongs to old"))
  assert.equal(b.pendingImageAddress, null)
})

test("Bridge: forwards message_end synchronously without sessionManager (no wait window)", () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "A".repeat(300 * 1024) }], timestamp: 1 }
  b.forward({ type: "message_end", message })
  const events = sent.filter((f) => f.type === "event").map((f) => f.event)
  assert.deepEqual(events.map((e) => e.type), ["message_end"])
  assert.equal(events[0].message.content[0].entryId, undefined)
})

test("oversizeFallback: preserves exit_code/wall_time_seconds/termStatus when downgrading end frame", () => {
  const out = ext.oversizeFallback(
    { type: "event", room: "r", event: { type: "tool_execution_end", toolCallId: "t-1", toolName: "bash", isError: true, exit_code: 124, wall_time_seconds: 30, termStatus: "timeout" } },
    20 * 1048576,
  )
  assert.equal(out.event.omitted, true)
  assert.equal(out.event.exit_code, 124)
  assert.equal(out.event.wall_time_seconds, 30)
  assert.equal(out.event.termStatus, "timeout")
})

test("Bridge: forwarded tool_execution_end carries terminal capsule fields", () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.forward({
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    isError: true,
    result: {
      content: [{ type: "text", text: "partial\n\nCommand timed out after 30 seconds" }],
      details: {},
      structuredContent: { exit_code: 124, wall_time_seconds: 30 },
    },
  })
  const end = sent.find((m) => m.type === "event" && m.event.type === "tool_execution_end")
  assert.ok(end)
  assert.equal(end.event.isError, true)
  assert.equal(end.event.exit_code, 124)
  assert.equal(end.event.wall_time_seconds, 30)
  assert.equal(end.event.termStatus, "timeout")
  assert.equal(typeof end.event.result, "object", "original result field untouched")
})

test("shrinkDeep: small image passes through unchanged by reference", () => {
  const small = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }
  assert.equal(ext.shrinkDeep(small), small)
})

test("mergeableDelta: merges only pure delta frames", () => {
  assert.equal(ext.mergeableDelta({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } }), true)
  assert.equal(ext.mergeableDelta({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a", partial: {} } }), false)
  assert.equal(ext.mergeableDelta({ type: "message_update", assistantMessageEvent: { type: "toolcall_end" } }), false)
})

test("oversizeFallback: command_result becomes error, message truncates long strings preserving hash, other events keep type only", () => {
  const cmd = ext.oversizeFallback({ type: "command_result", room: "r", id: "w1", ok: true, data: {} }, 20 * 1048576)
  assert.equal(cmd.ok, false)
  assert.match(cmd.error, /Result is too large/)

  const longText = "x".repeat(600 * 1024)
  const message = { role: "toolResult", content: [{ type: "text", text: longText }], timestamp: 1 }
  const ev = ext.oversizeFallback({ type: "event", room: "r", event: { type: "message_end", message } }, 20 * 1048576)
  assert.equal(ev.event.message.truncated, true)
  assert.ok(ev.event.message.content[0].text.length < 300 * 1024)
  assert.equal(ext.hashOf(ev.event.message), ext.hashOf(message))

  const other = ext.oversizeFallback({ type: "event", room: "r", event: { type: "tool_execution_update", partialResult: longText } }, 20 * 1048576)
  assert.deepEqual(other.event, { type: "tool_execution_update", omitted: true, bytes: 20 * 1048576 })
})

test("deliveryKey: normalizes whitespace and caps at 500 chars", () => {
  assert.equal(ext.deliveryKey("  a \n\t b  "), "a b")
  assert.equal(ext.deliveryKey("y".repeat(800)).length, 500)
})

test("deliveryMatches: matches exact text or pi-appended [Image hint only, not longer prefixes", () => {
  const hint = ext.deliveryKey("ok\n\n[Image: original 100x100, displayed at 50x50. Multiply coordinates by 2.00 to map to original image.]")
  assert.equal(ext.deliveryMatches("ok", hint), true)
  assert.equal(ext.deliveryMatches("ok", ext.deliveryKey("ok")), true)
  assert.equal(ext.deliveryMatches("ok", ext.deliveryKey("ok, I will handle it")), false)
  assert.equal(ext.deliveryMatches("ok", ext.deliveryKey("ok sure")), false)
})

test("alignTail: identical head/tail segment must not match as synced unless tailHashes match", () => {
  const b = new ext.Bridge()
  const custom = (text) => ({ role: "custom", customType: "remote-bash", content: text, timestamp: 1 })
  const user = (text, ts) => ({ role: "user", content: text, timestamp: ts })
  const L = [custom("Ran `ls`"), user("middle-A", 2), custom("Ran `ls`"), user("middle-B", 4), custom("Ran `ls`")]
  const info = {
    msgCount: 3,
    firstHash: ext.hashOf(L[2]),
    lastHash: ext.hashOf(L[4]),
    tailHashes: [ext.hashOf(L[2]), ext.hashOf(L[3]), ext.hashOf(L[4])],
  }
  assert.equal(b.alignTail(L, { ...info, tailHashes: undefined }), 2, "checking head/tail alone matches the earlier custom segment")
  assert.equal(b.alignTail(L, info), 4)
})

test("retires the oldest outstanding receipt beyond 50 as unconfirmed and cancels remaining sends on stop", () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  for (let i = 0; i < 51; i++) b.watchDelivery("m" + i, "send-" + i)
  assert.equal(b.pendingDeliveries.length, 50)
  assert.equal(b.pendingDeliveries[0].text, "m1")
  const unconfirmed = sent.filter(m => m.event?.type === "remote_message_unknown")
  assert.deepEqual(unconfirmed.map(m => m.event.cid), ["send-0"])
  assert.equal(unconfirmed[0].event.text, undefined)
  assert.equal(sent.some(m => m.event?.type === "remote_message_failed"), false)
  b.watchDelivery("bye")
  b.stop()
  const closed = sent.filter((m) => m.type === "event" && m.event && m.event.type === "remote_message_failed" && m.event.text === "bye")
  assert.equal(closed.length, 1)
  assert.equal(b.pendingDeliveries.length, 0)
})

test("delivery confirmation avoids false positives; session switch fails pending deliveries and skips queued commands", async () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) } }
  b.ctx = { sessionManager: { getEntries() { return [] }, getBranch() { return [] } } }

  b.pi = { sendUserMessage(text) {
    b.noteQueuedInput({ type: "input", text, source: "extension" })
    b.trackDelivery({ type: "before_agent_start", prompt: text })
  } }
  b.deliverText("ok", "steer", [], "c-ok")
  b.trackDelivery({ type: "message_end", message: { role: "user", content: "ok, I will handle it" } })
  assert.equal(b.pendingDeliveries.length, 1)
  b.trackDelivery({ type: "message_end", message: { role: "user", content: "ok\n\n[Image: original 100x100, displayed at 50x50.]" } })
  assert.equal(b.pendingDeliveries.length, 0)

  b.watchDelivery("still pending")
  b.bindSession({ sessionManager: { sessionId: "B", getSessionName() { return null }, getBranch() { return [] }, getEntries() { return [] } }, cwd: "/tmp" })
  if (b.syncTimer) { clearTimeout(b.syncTimer); b.syncTimer = null }
  const failed = sent.filter((m) => m.type === "event" && m.event && m.event.type === "remote_message_failed")
  assert.ok(failed.some((m) => m.event.text === "still pending"))
  assert.equal(b.pendingDeliveries.length, 0)

  b.roomId = "A"
  b.ctx.sessionManager.sessionId = "A"
  let release
  const gate = new Promise((r) => { release = r })
  const calls = []
  b.executeCommand = async (command) => {
    calls.push({ command, room: b.roomId })
    if (command === "slow") await gate
    return { ok: true }
  }
  b.runCommand({ id: "1", room: "A", command: "slow", args: {}, timeoutMs: 30000 })
  await new Promise((r) => setImmediate(r))
  b.runCommand({ id: "2", room: "A", command: "set_session_name", args: { name: "x" }, timeoutMs: 30000 })
  b.roomId = "B"
  b.ctx.sessionManager.sessionId = "B"
  release()
  const deadline = Date.now() + 1000
  while (!sent.some((m) => m.type === "command_result" && m.id === "2") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.deepEqual(calls.map((c) => c.command), ["slow"])
  const r2 = sent.find((m) => m.type === "command_result" && m.id === "2")
  assert.equal(r2.ok, false)
  assert.match(r2.error, /Target session changed/)
})

/* ---- Round 2 review regression cases ---- */

test("redactDeep: redacts privateKey / jwt / sessionKey / authToken while sparing counts and author", () => {
  const out = ext.redactDeep({
    privateKey: "-----BEGIN",
    jwt: "eyJhbGci",
    sessionKey: "sk-1",
    authToken: "at-1",
    refreshToken: "rt-1",
    author: "Alice",
    maxTokens: 100,
  })
  assert.equal(out.privateKey, "***")
  assert.equal(out.jwt, "***")
  assert.equal(out.sessionKey, "***")
  assert.equal(out.authToken, "***")
  assert.equal(out.refreshToken, "***")
  assert.equal(out.author, "Alice", "author must not be caught by auth pattern")
  assert.equal(out.maxTokens, 100)
})

test("oversizeFallback: preserves toolCallId on oversized events so UI tool cards do not spin forever", () => {
  const ev = { type: "event", room: "r", event: { type: "tool_execution_end", toolCallId: "t-1", toolName: "bash", isError: false, args: { x: "y".repeat(100) } } }
  const out = ext.oversizeFallback(ev, 20 * 1024 * 1024)
  assert.equal(out.event.omitted, true)
  assert.equal(out.event.toolCallId, "t-1")
  assert.equal(out.event.toolName, "bash")
  assert.equal(out.event.isError, false)
})

test("oversizeFallback: oversized command_result explicitly errors instead of dropping silently", () => {
  const out = ext.oversizeFallback({ type: "command_result", room: "r", id: "c1", ok: true, data: { big: 1 } }, 20 * 1024 * 1024)
  assert.equal(out.ok, false)
  assert.equal(out.id, "c1")
  assert.equal(out.code, "payload_too_large", "err.v5: degraded failure reply must include protocol code")
  assert.ok(out.code in ext.PROTOCOL.errors)
  assert.match(out.error, /Result is too large/)
})

test("command_result serialization failure (circular reference) returns code=internal", () => {
  const b = new ext.Bridge()
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const loop = { type: "command_result", room: "r", id: "c-loop", ok: true }
  loop.self = loop
  assert.equal(b.send(loop), true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].ok, false)
  assert.equal(sent[0].id, "c-loop")
  assert.equal(sent[0].code, "internal")
})

test("backpressure: drops essential frames past hard cap and reconnects; sends them below hard cap", () => {
  const b = new ext.Bridge()
  b.roomId = "r"
  b.connected = true
  b.authed = true
  b.gateOpen = () => true
  const sent = []
  let closed = 0
  b.ws = { bufferedAmount: 5 * 1024 * 1024, send(s) { sent.push(JSON.parse(s)) }, close() { closed += 1 } }
  try {
    assert.equal(b.send({ type: "state", room: "r", busy: false }, { essential: true }), true, "5MB backlog is still within hard cap")
    assert.equal(sent.length, 1, "essential frames must not drop at soft cap")
    assert.equal(b.send({ type: "event", room: "r", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } } }), false, "droppable frames still drop at 4MB soft cap")
    assert.equal(sent.length, 1)

    b.ws.bufferedAmount = ext.Bridge.SEND_BACKLOG_MAX_BYTES + 1
    assert.equal(b.send({ type: "state", room: "r", busy: true }, { essential: true }), false, "stops force-sending past hard cap")
    assert.equal(sent.length, 1)
    assert.equal(closed, 1, "closes stale socket")
    assert.equal(b.ws, null)
    assert.ok(b.reconnectTimer, "schedules reconnect with backoff")
  } finally {
    if (b.reconnectTimer) { clearTimeout(b.reconnectTimer); b.reconnectTimer = null }
    b.closing = true
  }
})

test("streaming deltas: caps single and merged text/thinking deltas and tracks truncated chars", () => {
  const b = new ext.Bridge()
  b.roomId = "r"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const cap = ext.STREAM_DELTA_MAX_CHARS
  assert.ok(cap > 0 && cap <= 1024 * 1024, "cap should be bounded and reasonable")

  // Single oversized text delta
  b.emitEvent({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(cap + 100) } })
  b.flushPending()
  assert.equal(sent.at(-1).event.assistantMessageEvent.delta.length, cap)
  assert.equal(b.streamTruncatedChars, 100)

  // Merged deltas: keep remaining quota, drop and count excess
  sent.length = 0
  b.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "y".repeat(cap - 5) } })
  b.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "z".repeat(50) } })
  b.flushPending()
  assert.equal(sent.at(-1).event.assistantMessageEvent.delta.length, cap)
  assert.equal(b.streamTruncatedChars, 145)

  // thinking delta shares the same cap
  sent.length = 0
  b.emitEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "t".repeat(cap + 7) } })
  b.flushPending()
  assert.equal(sent.at(-1).event.assistantMessageEvent.delta.length, cap)
  assert.equal(b.streamTruncatedChars, 152)
})

test("attachGateHint: prominent warnings for missing file / missing deviceId / mismatch; silent on expiry", () => {
  const file = path.join(os.tmpdir(), "pi-remote-attach-hint.json")
  const missing = ext.attachGateHint({ reason: "missing" }, {}, file)
  assert.match(missing, /Warning/)
  assert.match(missing, /attach window file not found/)
  assert.match(missing, /PI_REMOTE_DEVICE_ID/)
  assert.match(missing, /PI_REMOTE_ALWAYS_ONLINE/)
  const noDevice = ext.attachGateHint({ reason: "device" }, {}, file)
  assert.match(noDevice, /missing PI_REMOTE_DEVICE_ID/)
  const mismatch = ext.attachGateHint({ reason: "device" }, { PI_REMOTE_DEVICE_ID: "dev-1" }, file)
  assert.match(mismatch, /dev-1/)
  assert.match(mismatch, /does not match/)
  assert.equal(ext.attachGateHint({ reason: "expired" }, {}, file), null)

  // Real entry point writes hint to the log (test env points attach file at a missing path).
  const b = new ext.Bridge()
  b.gateOpen = () => false
  b.evaluateGate("test")
  assert.match(fs.readFileSync(LOG_PATH, "utf8"), /Warning: attach window file not found/)
})

test("public ws:// warning: quiet for loopback/wss, warns without refusing non-loopback plaintext", () => {
  for (const url of ["ws://127.0.0.1:7001", "ws://127.8.9.10:7001", "ws://localhost:7001", "ws://[::1]:7001", "wss://relay.example.com"]) {
    assert.equal(ext.insecureRelayWarning(url), null, url)
  }
  for (const url of ["ws://relay.example.com:7001", "ws://192.168.1.10:7001"]) {
    const warn = ext.insecureRelayWarning(url)
    assert.match(warn, /Warning/)
    assert.match(warn, /wss:\/\//)
    assert.match(warn, /plaintext/)
  }
  assert.equal(ext.insecureRelayWarning("not a url"), null)
})

test("a room cannot list saved sessions or use the old single-file lookup", async () => {
  const b = new ext.Bridge()
  b.ctx = { sessionManager: { getSessionDir: () => assert.fail("must not touch unrelated files") } }
  for (const only of ["2026-01-01T00-00-00-000Z_s1.jsonl", "../outside.jsonl", "/outside.jsonl"]) {
    await assert.rejects(b.executeCommand("list_sessions", { only }), { code: "unknown_command" })
  }
})

test("auth failure: no reconnect entry (onclose / 5s poll / scheduleReconnect / connect) opens a new socket", () => {
  // Fake WebSocket counter with gateOpen=true to verify every entry point individually.
  const RealWS = globalThis.WebSocket
  let opened = 0
  globalThis.WebSocket = class {
    constructor() { opened += 1 }
    send() {}
    close() {}
  }
  try {
    const b = new ext.Bridge()
    b.gateOpen = () => true
    b.started = true
    b.ws = { bufferedAmount: 0, send() {}, close() {} }
    b.connected = true
    b.authed = true
    b.handle({ type: "auth_result", ok: false, error: "Invalid token" })
    assert.equal(b.authed, false)
    assert.equal(b.authFailed, true)
    // Simulate relay closing the socket (post-onclose state).
    b.ws = null
    b.connected = false
    b.evaluateGate("expiry")
    b.evaluateGate("watch")
    b.scheduleReconnect()
    b.connect()
    assert.equal(opened, 0, "must not reconnect after auth failure")
    assert.equal(b.reconnectTimer, null, "must not schedule reconnect timer after auth failure")
    // Control: without auth failure the same evaluateGate call does connect.
    const c = new ext.Bridge()
    c.gateOpen = () => true
    c.started = true
    c.evaluateGate("expiry")
    assert.equal(opened, 1, "healthy bridge connects when gate is open")
    c.closing = true
    c.ws = null
    c.clearTimers()
  } finally {
    globalThis.WebSocket = RealWS
  }
})

test("log rotation: rotates to .old past 5MB and rotates repeatedly within the same process", () => {
  for (let round = 0; round < 2; round++) {
    fs.writeFileSync(ext.LOG_FILE, Buffer.alloc(ext.LOG_ROTATE_BYTES + 1, 0x61))
    if (process.platform !== "win32") fs.chmodSync(ext.LOG_FILE, 0o644)
    fs.rmSync(ext.LOG_FILE + ".old", { force: true })
    for (let i = 0; i < ext.LOG_CHECK_EVERY; i++) ext.log("rotation-test", i)
    assert.ok(fs.existsSync(ext.LOG_FILE + ".old"), `rotation ${round + 1} should create .old`)
    if (process.platform !== "win32") assert.equal(fs.statSync(ext.LOG_FILE + ".old").mode & 0o777, 0o600)
    assert.ok(fs.statSync(ext.LOG_FILE).size < ext.LOG_ROTATE_BYTES, "current log resets to a small file after rotation")
  }
})

test("attach state file: treats dead pid as closed while keeping legacy files without pid working", () => {
  const env = { PI_REMOTE_DEVICE_ID: "dev-1" }
  const now = Date.now()
  const state = (pid) => JSON.stringify({ deviceId: "dev-1", expiresAt: now + 60000, ...(pid == null ? {} : { pid }) })
  assert.equal(ext.evaluateAttachWindow(state(process.pid), env, now).ok, true, "live window process stays open")
  assert.equal(ext.evaluateAttachWindow(state(4242), env, now, () => false).reason, "dead", "dead process closes gate")
  assert.equal(ext.evaluateAttachWindow(state(null), env, now).ok, true, "legacy file without pid still works")
  assert.equal(ext.pidAlive(process.pid), true)
  assert.equal(ext.pidAlive(0), false)
})

test("delivery watch: synchronous inject failure removes only the newly registered entry", () => {
  const b = new ext.Bridge()
  b.ws = { bufferedAmount: 0, send() {}, close() {} }
  b.cannotPrompt = () => null
  b.notifyRemote = () => {}
  b.echoRemote = () => {}
  let calls = 0
  b.pi = { sendUserMessage() { calls += 1; if (calls === 2) throw new Error("boom") } }
  b.deliverText("same message", "steer")
  const first = b.pendingDeliveries[0]
  assert.throws(() => b.deliverText("same message", "steer"), /boom/)
  assert.equal(b.pendingDeliveries.length, 1, "failed entry is removed")
  assert.equal(b.pendingDeliveries[0], first, "first registered entry remains")
  for (const p of b.pendingDeliveries.splice(0)) clearTimeout(p.timer)
})

test("an unknown reply cannot convert a label edit into a new room registration", () => {
  const b = new ext.Bridge()
  const sent = []
  b.send = frame => sent.push(frame)
  b.roomId = "r1"
  b.handle({ type: "error", code: "unknown_type", message: "Unknown message type: room_label" })
  assert.deepEqual(sent, [])
})

test("taskListFromDetails: normalizes todo tool details (text/done -> content/status; empty array clears)", () => {
  assert.deepEqual(
    ext.taskListFromDetails({
      action: "list",
      todos: [
        { id: 1, text: "Update backend", done: false },
        { id: 2, text: "Run tests", done: true, activeForm: "Running tests" },
      ],
      nextId: 3,
    }),
    [
      { id: "1", content: "Update backend", status: "pending" },
      { id: "2", content: "Run tests", status: "completed", activeForm: "Running tests" },
    ],
  )
  // Claude-style tasks keep content/status/activeForm; unknown status -> pending; missing id uses index.
  assert.deepEqual(
    ext.taskListFromDetails({
      tasks: [
        { id: "t1", content: "A", status: "in_progress", activeForm: "Doing A" },
        { id: "t2", content: "B", status: "completed" },
        { content: "C" },
      ],
    }),
    [
      { id: "t1", content: "A", status: "in_progress", activeForm: "Doing A" },
      { id: "t2", content: "B", status: "completed" },
      { id: "3", content: "C", status: "pending" },
    ],
  )
  assert.deepEqual(ext.taskListFromDetails({ todos: [] }), [])
  assert.equal(ext.taskListFromDetails({ todos: "bad" }), null)
  assert.equal(ext.taskListFromDetails({ todos: [{}] }), null, "non-empty array with zero recognized items emits null")
  assert.equal(ext.taskListFromDetails(null), null)
})

test("taskListFromPlanEntry: normalizes plan-mode custom entry (step/text/completed) to the same contract", () => {
  const got = ext.taskListFromPlanEntry({
    type: "custom",
    customType: "plan-mode",
    timestamp: "2026-10-22T00:00:00.000Z",
    data: {
      enabled: true,
      executing: true,
      todos: [
        { step: 1, text: "Update backend", completed: true },
        { step: 2, text: "Add tests", completed: false },
      ],
    },
  })
  assert.deepEqual(got.tasks, [
    { id: "1", content: "Update backend", status: "completed" },
    { id: "2", content: "Add tests", status: "pending" },
  ])
  assert.equal(got.at, Date.parse("2026-10-22T00:00:00.000Z"))
  assert.deepEqual(ext.taskListFromPlanEntry({ type: "custom", customType: "plan-mode", data: { todos: [] } }).tasks, [])
  assert.equal(ext.taskListFromPlanEntry({ type: "custom", customType: "other", data: { todos: [{ step: 1, text: "x" }] } }), null)
})

test("taskListFromBranch: returns latest todo result or plan entry on the active branch", () => {
  const todo = (ts, details) => ({
    type: "message",
    message: { role: "toolResult", toolName: "todo", toolCallId: "t" + ts, details, timestamp: ts },
  })
  const plan = (ts, todos) => ({ type: "custom", customType: "plan-mode", timestamp: ts, data: { todos } })
  assert.deepEqual(
    ext.taskListFromBranch([
      todo(10, { todos: [{ id: 1, text: "Old", done: false }] }),
      plan(20, [{ step: 1, text: "New plan", completed: true }]),
    ]),
    { type: "task_list_state", tasks: [{ id: "1", content: "New plan", status: "completed" }], source: "plan", at: 20 },
  )
  assert.deepEqual(
    ext.taskListFromBranch([
      plan(20, [{ step: 1, text: "Old plan", completed: true }]),
      todo(30, { todos: [] }),
    ]),
    { type: "task_list_state", tasks: [], source: "todo", at: 30 },
  )
  assert.equal(ext.taskListFromBranch([{ type: "message", message: { role: "assistant", content: [] } }]), null)
  assert.equal(ext.taskListFromBranch(null), null)
})

test("Bridge: emits task_list_state on todo completion and plan entry append; ignores non-todo and nested calls", () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.forward({
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "todo",
    result: { content: [], details: { todos: [{ id: 1, text: "Update backend", done: false }] } },
  })
  const live = sent.filter((m) => m.type === "event" && m.event.type === "task_list_state")
  assert.equal(live.length, 1)
  assert.deepEqual(live[0].event.tasks, [{ id: "1", content: "Update backend", status: "pending" }])
  assert.equal(live[0].event.source, "todo")
  assert.equal(typeof live[0].event.at, "number")

  // Non-todo tools and nested calls do not alter the main branch task list.
  const mark = sent.length
  b.forward({ type: "tool_execution_end", toolCallId: "t2", toolName: "bash", result: { content: [], details: {} } })
  b.forward({ type: "tool_execution_end", toolCallId: "p/1", parentToolCallId: "p", toolName: "todo", result: { content: [], details: { todos: [] } } })
  assert.equal(sent.slice(mark).some((m) => m.type === "event" && m.event.type === "task_list_state"), false)

  // Appended plan-mode entry emits immediately using the entry timestamp.
  b.forward({
    type: "entry_appended",
    entry: { type: "custom", customType: "plan-mode", timestamp: 7, data: { todos: [{ step: 1, text: "Add tests", completed: false }] } },
  })
  const plan = sent.filter((m) => m.type === "event" && m.event.type === "task_list_state").at(-1)
  assert.deepEqual(plan.event.tasks, [{ id: "1", content: "Add tests", status: "pending" }])
  assert.equal(plan.event.source, "plan")
  assert.equal(plan.event.at, 7)
})

test("Bridge: emits branch task_list_state (even empty) after snapshot without seq/rev", () => {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.ctx = {
    sessionManager: {
      getBranch: () => [
        {
          type: "message",
          message: { role: "toolResult", toolName: "todo", toolCallId: "t1", details: { todos: [] }, timestamp: 5 },
        },
      ],
    },
  }
  b.syncSnapshot({ msgCount: 0 })
  assert.equal(sent[0].type, "snapshot")
  const state = sent.find((m) => m.type === "event" && m.event.type === "task_list_state")
  assert.ok(state, "task_list_state must follow snapshot")
  assert.deepEqual(state.event, { type: "task_list_state", tasks: [], source: "todo", at: 5 })
  assert.equal(state.seq, undefined)
  assert.equal(state.rev, undefined)
})


/* ---- get_file: cwd path jail, MIME/encoding, size limit, binary rejection ---- */

function tempDir(t, prefix = "pi-file-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function bridgeAt(cwd) {
  const b = new ext.Bridge()
  b.cwd = cwd
  return b
}

test("get_file: resolves relative/absolute paths under cwd with correct utf8/JSON/image MIME", async (t) => {
  const dir = tempDir(t)
  fs.mkdirSync(path.join(dir, "docs"))
  fs.writeFileSync(path.join(dir, "hello.txt"), "hello world\n", "utf8")
  fs.writeFileSync(path.join(dir, "docs", "a.json"), '{"a":1}', "utf8")
  fs.writeFileSync(path.join(dir, "empty.txt"), "", "utf8")
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  fs.writeFileSync(path.join(dir, "pixel.png"), png)
  const b = bridgeAt(dir)

  const text = await b.executeCommand("get_file", { path: "hello.txt" })
  assert.deepEqual(text, {
    name: "hello.txt",
    mimeType: "text/plain",
    size: Buffer.byteLength("hello world\n"),
    encoding: "utf8",
    data: "hello world\n",
    truncated: false,
  })

  const json = await b.executeCommand("get_file", { path: path.join(dir, "docs", "a.json") })
  assert.equal(json.name, "a.json")
  assert.equal(json.mimeType, "application/json")
  assert.equal(json.data, '{"a":1}')
  assert.equal(json.encoding, "utf8")

  const empty = await b.executeCommand("get_file", { path: "empty.txt" })
  assert.equal(empty.size, 0)
  assert.equal(empty.data, "")
  assert.equal(empty.truncated, false)

  const image = await b.executeCommand("get_file", { path: "pixel.png" })
  assert.deepEqual(image, {
    name: "pixel.png",
    mimeType: "image/png",
    size: png.length,
    encoding: "base64",
    data: png.toString("base64"),
    truncated: false,
  })
})

test("get_file: blocks .., absolute, and symlink escapes; rejects directories, binary, and invalid UTF-8 with explicit codes", async (t) => {
  const dir = tempDir(t)
  const outside = path.join(os.tmpdir(), `pi-file-secret-${process.pid}-${Date.now()}.txt`)
  fs.writeFileSync(outside, "SECRET-SHOULD-NOT-LEAK", "utf8")
  t.after(() => fs.rmSync(outside, { force: true }))
  fs.mkdirSync(path.join(dir, "sub"))
  fs.writeFileSync(path.join(dir, "sub", "ok.txt"), "ok", "utf8")
  fs.writeFileSync(path.join(dir, "blob.bin"), Buffer.from([0, 1, 2, 3]))
  fs.writeFileSync(path.join(dir, "bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]))
  fs.writeFileSync(path.join(dir, "nul-byte.txt"), Buffer.from("a\0b", "utf8"))
  const b = bridgeAt(dir)

  await assert.rejects(b.executeCommand("get_file", { path: "../" + path.basename(outside) }), (e) => e.code === "cwd_not_allowed")
  await assert.rejects(b.executeCommand("get_file", { path: outside }), (e) => e.code === "cwd_not_allowed")
  await assert.rejects(b.executeCommand("get_file", { path: "sub/../../" + path.basename(outside) }), (e) => e.code === "cwd_not_allowed")

  if (process.platform !== "win32") {
    const link = path.join(dir, "escape.txt")
    fs.symlinkSync(outside, link)
    await assert.rejects(b.executeCommand("get_file", { path: "escape.txt" }), (e) => e.code === "cwd_not_allowed")
    // Symlink staying inside cwd is allowed.
    const insideLink = path.join(dir, "inside-link.txt")
    fs.symlinkSync(path.join(dir, "sub", "ok.txt"), insideLink)
    const inside = await b.executeCommand("get_file", { path: "inside-link.txt" })
    assert.equal(inside.data, "ok")
  }

  await assert.rejects(b.executeCommand("get_file", { path: "sub" }), (e) => e.code === "unsupported")
  await assert.rejects(b.executeCommand("get_file", { path: "blob.bin" }), (e) => e.code === "unsupported")
  await assert.rejects(b.executeCommand("get_file", { path: "bad.txt" }), (e) => e.code === "unsupported")
  await assert.rejects(b.executeCommand("get_file", { path: "nul-byte.txt" }), (e) => e.code === "unsupported")
  await assert.rejects(b.executeCommand("get_file", { path: "missing.txt" }), (e) => e.code === "not_found")
  await assert.rejects(b.executeCommand("get_file", {}), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_file", { path: 42 }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_file", { path: "a\0b" }), (e) => e.code === "bad_args")
})

test("get_file: truncates >5MB text cleanly on UTF-8 boundaries and rejects >5MB images with payload_too_large", async (t) => {
  const dir = tempDir(t)
  const b = bridgeAt(dir)
  const max = ext.FILE_MAX_BYTES

  fs.writeFileSync(path.join(dir, "big.txt"), Buffer.alloc(max + 1, 0x61))
  const big = await b.executeCommand("get_file", { path: "big.txt" })
  assert.equal(big.size, max + 1, "size reports actual file size")
  assert.equal(big.truncated, true)
  assert.equal(big.encoding, "utf8")
  assert.equal(big.data.length, max, "text returns only the first 5MB")
  assert.equal(big.data, "a".repeat(max))

  // Place a 3-byte UTF-8 character across the truncation boundary.
  const boundary = Buffer.concat([Buffer.alloc(max - 1, 0x61), Buffer.from("\u4f60", "utf8")])
  fs.writeFileSync(path.join(dir, "boundary.txt"), boundary)
  const cut = await b.executeCommand("get_file", { path: "boundary.txt" })
  assert.equal(cut.truncated, true)
  assert.equal(cut.data, "a".repeat(max - 1), "partial multi-byte character must be trimmed rather than emit replacement char")

  fs.writeFileSync(path.join(dir, "big.png"), Buffer.alloc(max + 1, 0x00))
  await assert.rejects(b.executeCommand("get_file", { path: "big.png" }), (e) => e.code === "payload_too_large")
})

/* ---- get_host_diag: shape, attach check, error ring, log redaction ---- */

test("get_host_diag: returns full shape, attach verdict, error codes, and redacted 100-line logTail", async (t) => {
  const dir = tempDir(t, "pi-diag-")
  const attachFile = path.join(dir, "remote-attach.json")
  const previous = {
    attach: process.env.PI_REMOTE_ATTACH_FILE,
    device: process.env.PI_REMOTE_DEVICE_ID,
    token: process.env.PI_REMOTE_TOKEN,
    always: process.env.PI_REMOTE_ALWAYS_ONLINE,
  }
  t.after(() => {
    for (const [key, value] of [["PI_REMOTE_ATTACH_FILE", previous.attach], ["PI_REMOTE_DEVICE_ID", previous.device], ["PI_REMOTE_TOKEN", previous.token], ["PI_REMOTE_ALWAYS_ONLINE", previous.always]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const expiresAt = Date.now() + 3600 * 1000
  fs.writeFileSync(attachFile, JSON.stringify({ pid: process.pid, deviceId: "diag-dev", sessionAccess: "all", expiresAt }))
  process.env.PI_REMOTE_ATTACH_FILE = attachFile
  process.env.PI_REMOTE_DEVICE_ID = "diag-dev"
  delete process.env.PI_REMOTE_ALWAYS_ONLINE

  const secret = "diag-secret-token-9876"
  process.env.PI_REMOTE_TOKEN = secret
  const b = new ext.Bridge()
  b.connected = true
  b.authed = true
  b.roomId = "diag-room"
  const sent = []
  b.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} }

  b.runCommand({ id: "e1", command: "no_such_diag_command", args: {} })
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (let i = 0; i < 120; i++) ext.log("tail-marker-" + i)
  ext.log("raw " + secret + " failed")
  ext.log("deviceToken=another-secret-value failed")

  const diag = await b.executeCommand("get_host_diag", {})
  assert.equal(typeof diag.nodeVersion, "string")
  assert.equal(diag.nodeVersion, process.version)
  assert.equal(diag.platform, ext.platformId(process.platform))
  assert.equal(diag.arch, process.arch)
  assert.equal(diag.extensionVersion, "5.0.0")
  assert.ok(diag.piVersion === null || typeof diag.piVersion === "string")
  assert.deepEqual(Object.keys(diag).sort(), ["arch", "attach", "extensionVersion", "logTail", "nodeVersion", "piVersion", "platform", "recentErrors", "seal", "tap"].sort())
  // D-5: the seal block is part of the one-screen diagnostics; a bridge
  // with no device key loaded reports a healthy, empty seal surface.
  assert.equal(diag.seal.dialogKey, "ok")
  assert.deepEqual(diag.seal.invalid, [])
  assert.equal(diag.seal.fault, null)
  assert.equal(diag.seal.failures, 0)
  assert.equal(diag.tap.state, "off", "uninstalled tap reports off")
  assert.equal(diag.tap.captures, 0)
  assert.equal(diag.tap.open, 0)
  assert.equal(diag.attach.active, true)
  assert.equal(diag.attach.deviceId, "diag-dev")
  assert.equal(diag.attach.expiresAt, expiresAt)
  assert.ok(Array.isArray(diag.recentErrors))
  assert.ok(diag.recentErrors.length <= ext.DIAG_ERROR_MAX)
  assert.ok(diag.recentErrors.some((e) => e.code === "unknown_command" && /Unknown command/.test(e.message)))
  for (const e of diag.recentErrors) {
    assert.equal(typeof e.at, "number")
    assert.equal(typeof e.message, "string")
  }
  assert.ok(diag.logTail.length <= ext.LOG_TAIL_LINES)
  assert.ok(diag.logTail.some((line) => /tail-marker-119/.test(line)), "tail 100 lines must include latest entry")
  const all = JSON.stringify(diag)
  assert.equal(all.includes(secret), false, "real token must never appear in logs or error ring")
  assert.equal(all.includes("another-secret-value"), false, "key=value secret must be redacted")
  assert.match(diag.logTail.find((line) => /deviceToken=/.test(line)) || "", /deviceToken=\*\*\*/)

  // Ring buffer caps at 20: drops oldest and retains newest entries.
  for (let i = 0; i < 25; i++) ext.recordDiagError("ring-" + i)
  const ring = await b.executeCommand("get_host_diag", {})
  assert.equal(ring.recentErrors.length, ext.DIAG_ERROR_MAX)
  assert.equal(ring.recentErrors.at(-1).message, "ring-24")
  assert.equal(ring.recentErrors.some((e) => e.message === "ring-0"), false)

  // Missing attach file reports active=false while keeping the fixed shape.
  process.env.PI_REMOTE_ATTACH_FILE = path.join(dir, "missing-attach.json")
  const absent = await b.executeCommand("get_host_diag", {})
  assert.equal(absent.attach.active, false)
  assert.equal("expiresAt" in absent.attach, false)
})

test("readPiVersion: reads version solely from pi package.json without spawning external commands", (t) => {
  const root = tempDir(t, "pi-pkg-")
  fs.mkdirSync(path.join(root, "dist", "bundle"), { recursive: true })
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "9.9.9" }))
  const cli = path.join(root, "dist", "bundle", "cli.js")
  fs.writeFileSync(cli, "")
  assert.equal(ext.readPiVersion(cli), "9.9.9")
  // Ignores package.json belonging to unrelated packages (real env may resolve another pi, so check !== 9.9.9).
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "not-pi", version: "1.0.0" }))
  assert.notEqual(ext.readPiVersion(cli), "9.9.9")
})

/* ---- get_image: read original image from session entry by entryId + blockIndex ---- */

function imageBridge(entries) {
  const b = new ext.Bridge()
  b.ctx = { sessionManager: { getEntry: (id) => entries[id] || null } }
  return b
}

test("get_image: reads original image bypassing projection shrink; rejects text/out-of-bounds/missing/bad args", async () => {
  const original = "A".repeat(200 * 1024)
  const entries = {
    e1: { id: "e1", type: "message", message: { role: "user", content: [{ type: "text", text: "see image" }, { type: "image", mimeType: "image/png", data: original }] } },
    e2: { id: "e2", type: "custom_message", content: [{ type: "image", mimeType: "image/webp", data: "BBBB" }] },
    e3: { id: "e3", type: "message", message: { role: "user", content: [{ type: "text", text: "no image" }] } },
    e4: { id: "e4", type: "message", message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "" }] } },
    e5: { id: "e5", type: "custom", content: "not a content block array" },
  }
  const b = imageBridge(entries)

  // get_entry projects big images to placeholders; get_image returns the full original from the live entry.
  const projected = await b.executeCommand("get_entry", { entryId: "e1" })
  assert.equal(projected.entry.message.content[1].data.length, 0)
  assert.equal(projected.entry.message.content[1].omitted, true)
  const image = await b.executeCommand("get_image", { entryId: "e1", blockIndex: 1 })
  assert.deepEqual(image, {
    entryId: "e1",
    blockIndex: 1,
    mimeType: "image/png",
    bytes: Math.floor((original.length * 3) / 4),
    data: original,
    compressed: false,
  })

  // Numeric string index is accepted; custom_message entry.content is addressable.
  assert.equal((await b.executeCommand("get_image", { entryId: "e1", blockIndex: "1" })).data, original)
  assert.equal((await b.executeCommand("get_image", { entryId: "e2", blockIndex: 0 })).data, "BBBB")

  await assert.rejects(b.executeCommand("get_image", {}), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e1" }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e1", blockIndex: -1 }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e1", blockIndex: 1.5 }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e1", blockIndex: "x" }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "missing", blockIndex: 0 }), (e) => e.code === "not_found")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e1", blockIndex: 9 }), (e) => e.code === "not_found")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e3", blockIndex: 0 }), (e) => e.code === "bad_args")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e4", blockIndex: 0 }), (e) => e.code === "not_found")
  await assert.rejects(b.executeCommand("get_image", { entryId: "e5", blockIndex: 0 }), (e) => e.code === "not_found")
})

test("get_image: degrades to compressed placeholder above single-frame limit without fabricating data", async () => {
  const huge = "A".repeat(ext.IMAGE_RETURN_MAX_CHARS + 1)
  const entries = {
    big: { id: "big", type: "message", message: { role: "toolResult", content: [{ type: "image", mimeType: "image/jpeg", data: huge }] } },
  }
  const b = imageBridge(entries)
  const out = await b.executeCommand("get_image", { entryId: "big", blockIndex: 0 })
  assert.deepEqual(out, {
    entryId: "big",
    blockIndex: 0,
    mimeType: "image/jpeg",
    bytes: Math.floor((huge.length * 3) / 4),
    data: "",
    omitted: true,
    omittedBytes: Math.floor((huge.length * 3) / 4),
    compressed: true,
  })
})

test("get_image: falls back to byId when getEntry is missing; returns not_found if still absent", async () => {
  const b = new ext.Bridge()
  b.ctx = { sessionManager: { byId: { get: (id) => (id === "only-by-id" ? { id, type: "message", message: { content: [{ type: "image", mimeType: "image/gif", data: "R0lG" }] } } : null) } } }
  const out = await b.executeCommand("get_image", { entryId: "only-by-id", blockIndex: 0 })
  assert.equal(out.data, "R0lG")
  assert.equal(out.mimeType, "image/gif")
  await assert.rejects(b.executeCommand("get_image", { entryId: "nope", blockIndex: 0 }), (e) => e.code === "not_found")
})

/* ---------------- Dialog observation tap (O1) ---------------- */

function tapBridge() {
  const b = new ext.Bridge()
  b.roomId = "r"
  const frames = []
  b.emitEvent = (ev) => frames.push(ev)
  const calls = []
  const ui = {
    select: async (title, options) => { calls.push(["select", title, options]); return options[0] },
    confirm: async (title, message) => { calls.push(["confirm", title, message]); return true },
    input: async (title, placeholder) => { calls.push(["input", title, placeholder]); return "text" },
    editor: async (title, prefill) => { calls.push(["editor", title, prefill]); return prefill },
    notify: (message, level) => { calls.push(["notify", message, level]) },
    setStatus: (key, text) => { calls.push(["setStatus", key, text]) },
    setWidget: (key, content, opts) => { calls.push(["setWidget", key, content, opts]) },
    setTitle: (title) => { calls.push(["setTitle", title]) },
    setWorkingMessage: (message) => { calls.push(["setWorkingMessage", message]) },
    setWorkingVisible: (visible) => { calls.push(["setWorkingVisible", visible]) },
    setWorkingIndicator: (opts) => { calls.push(["setWorkingIndicator", opts]) },
    setHiddenThinkingLabel: (label) => { calls.push(["setHiddenThinkingLabel", label]) },
  }
  b.ctx = { hasUI: true, ui }
  return { b, ui, frames, calls }
}

test("dialog tap: passes through all four dialog types and emits paired dialog_open/close", async () => {
  const { b, ui, frames, calls } = tapBridge()
  const originalSelect = ui.select
  b.installDialogTap()
  assert.equal(b.tapState, "ok")
  assert.notEqual(ui.select, originalSelect, "method is wrapped")

  const picked = await ui.select("Pick one", ["Alpha", "Beta"])
  assert.equal(picked, "Alpha", "return value matches original method")
  assert.deepEqual(calls[0], ["select", "Pick one", ["Alpha", "Beta"]], "original args forwarded intact")

  const open = frames.find((f) => f.type === "dialog_open")
  assert.ok(open, "dialog_open emitted")
  assert.equal(open.kind, "select")
  assert.equal(open.title, "Pick one")
  assert.deepEqual(open.options, ["Alpha", "Beta"])
  assert.equal(typeof open.dialogId, "string")
  assert.equal(typeof open.startedAt, "number")
  const close = frames.find((f) => f.type === "dialog_close")
  assert.ok(close, "dialog_close emitted after settling")
  assert.equal(close.dialogId, open.dialogId)
  assert.equal(close.outcome, "resolved")
  assert.equal(b.tapOpenDialogs.size, 0)

  await ui.confirm("Title", "Body")
  const confirmOpen = frames.filter((f) => f.type === "dialog_open").at(-1)
  assert.equal(confirmOpen.kind, "confirm")
  assert.equal(confirmOpen.message, "Body")
  await ui.input("Title", "Placeholder")
  const inputOpen = frames.filter((f) => f.type === "dialog_open").at(-1)
  assert.equal(inputOpen.kind, "input")
  assert.equal(inputOpen.placeholder, "Placeholder")
  await ui.editor("Title", "Prefill")
  const editorOpen = frames.filter((f) => f.type === "dialog_open").at(-1)
  assert.equal(editorOpen.kind, "editor")
  assert.equal(editorOpen.prefill, "Prefill")
  b.uninstallDialogTap()
  assert.equal(ui.select, originalSelect, "restores original method on uninstall")
})

test("dialog tap: truncates options and title per protocol limits", async () => {
  const { b, ui, frames } = tapBridge()
  b.installDialogTap()
  const options = Array.from({ length: 25 }, (_, i) => `option-${i}-` + "x".repeat(100))
  await ui.select("T".repeat(200), options, { timeout: 30000 })
  const open = frames.find((f) => f.type === "dialog_open")
  assert.equal(open.options.length, ext.PROTOCOL.limits.dialogOptionsMax)
  assert.ok(open.options.every((o) => o.length <= ext.PROTOCOL.limits.dialogOptionChars))
  assert.equal(open.optionsTotal, 25)
  assert.equal(open.title.length, ext.PROTOCOL.limits.dialogTitleMax)
  assert.equal(open.timeout, 30000, "positive finite timeout is forwarded")
  b.uninstallDialogTap()
})

test("dialog tap: emits notify frames and maintains status/widget snapshots", () => {
  const { b, ui, frames, calls } = tapBridge()
  b.installDialogTap()
  ui.notify("Deploy complete", "warning")
  const notify = frames.find((f) => f.type === "ext_notify")
  assert.ok(notify)
  assert.equal(notify.message, "Deploy complete")
  assert.equal(notify.level, "warning")

  frames.length = 0
  b.notifyRemote("body text")
  assert.equal(frames.some((f) => f.type === "ext_notify"), false, "remote-message TUI notice is not mirrored as web toast")
  assert.ok(calls.some((call) => call[0] === "notify" && String(call[1]).startsWith("📱 Remote message:")), "local TUI still notifies")

  frames.length = 0
  ui.setStatus("branch", "main")
  let status = frames.find((f) => f.type === "ext_status")
  assert.deepEqual(status.statuses, { branch: "main" })
  assert.deepEqual(status.tap, { state: "ok" })
  ui.setStatus("branch", undefined)
  status = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.deepEqual(status.statuses, {}, "undefined clears key")

  ui.setWidget("w1", ["line one", "line two"], { placement: "belowEditor" })
  status = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.deepEqual(status.widgets, [{ key: "w1", lines: ["line one", "line two"], placement: "belowEditor" }])
  ui.setWidget("w2", () => ({}))
  status = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.deepEqual(status.widgets.find((w) => w.key === "w2"), { key: "w2", factory: true }, "factory widget records fact only")
  ui.setWidget("w1", undefined)
  status = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.equal(status.widgets.some((w) => w.key === "w1"), false, "undefined deletes widget")
  b.uninstallDialogTap()
})

test("dialog tap: self-check fails after 2 consecutive missed dialog ui_prompt_start signals; custom ignored", () => {
  const { b } = tapBridge()
  b.installDialogTap()
  assert.equal(b.tapState, "ok")
  b.noteUiPromptSignal({ type: "ui_prompt_start", kind: "custom" })
  assert.equal(b.tapMissed, 0, "custom is intentionally uncaptured and does not count as a miss")
  b.noteUiPromptSignal({ type: "ui_prompt_start", kind: "select" })
  assert.equal(b.tapState, "ok", "single miss does not fail tap")
  b.noteUiPromptSignal({ type: "ui_prompt_start", kind: "select" })
  assert.equal(b.tapState, "failed", "two consecutive misses fall back to signal mode")
  b.uninstallDialogTap()
})

test("dialog tap: fail-open when observer throws; skips installation without UI", async () => {
  const { b, ui } = tapBridge()
  b.installDialogTap()
  b.emitEvent = () => { throw new Error("emit channel exploded") }
  const picked = await ui.select("Pick one", ["Alpha"])
  assert.equal(picked, "Alpha", "emitEvent throw is swallowed; original method succeeds")
  b.uninstallDialogTap()

  const headless = new ext.Bridge()
  headless.roomId = "r"
  headless.ctx = { hasUI: false, ui: { select: async () => "x" } }
  headless.installDialogTap()
  assert.equal(headless.tapState, "off", "no tap installed when hasUI=false")
})

test("dialog tap: pure buildDialogOpen / capDialogOptions helpers", () => {
  const ev = ext.buildDialogOpen("select", ["Title", ["a", "b"], { timeout: 5000 }], "dlg-1", 123)
  assert.deepEqual(ev, { type: "dialog_open", dialogId: "dlg-1", kind: "select", startedAt: 123, title: "Title", timeout: 5000, options: ["a", "b"] })
  const bad = ext.buildDialogOpen("confirm", ["Title", "Body", { timeout: -1 }], "dlg-2", 5)
  assert.equal("timeout" in bad, false, "non-positive timeout is omitted")
  const capped = ext.capDialogOptions("not an array")
  assert.deepEqual(capped, { options: [] })
  // Approval-gate select: the full command after the prompt's newline is
  // split into message; the title keeps only the question line.
  const gate = ext.buildDialogOpen("select", ["Allow bash? rm -rf build\nrm -rf build\nnpm run build", ["Allow once", "Allow for this session", "Deny"]], "dlg-3", 7)
  assert.equal(gate.title, "Allow bash? rm -rf build")
  assert.equal(gate.message, "rm -rf build\nnpm run build")
  // A non-approval select with a newline in its prompt is NOT split.
  const plain = ext.buildDialogOpen("select", ["line 1\nline 2", ["a", "b"]], "dlg-4", 8)
  assert.equal(plain.title, "line 1\nline 2")
  assert.equal("message" in plain, false)
})

/* ---------------- Dialog answer takeover (O2) ---------------- */

/** O2 helper: tapBridge + collector for bridge->relay send frames (answer receipts travel here). */
function o2Bridge() {
  const ctx = tapBridge()
  const sent = []
  ctx.b.send = (frame) => { sent.push(frame); return true }
  return { ...ctx, sent }
}

async function armTakeover(b) {
  b.installDialogTap()
  await b.handle({ type: "dialog_answer_switch", enabled: true })
  await b.handle({ type: "dialog_gate", hasViewers: true })
}

function lastOpen(frames) {
  return frames.filter((f) => f.type === "dialog_open").at(-1)
}
function lastClose(frames) {
  return frames.filter((f) => f.type === "dialog_close").at(-1)
}
function lastResult(sent) {
  return sent.filter((f) => f.type === "dialog_answer_result").at(-1)
}

test("O2 takeover: passes through to local dialog when any gate is off (switch / no viewer / failed tap)", async () => {
  // Switch explicitly off (defaults on; users opt out via settings or PI_REMOTE_DIALOG_REMOTE_ANSWER=0).
  {
    const { b, ui, calls } = o2Bridge()
    b.installDialogTap()
    await b.handle({ type: "dialog_answer_switch", enabled: false })
    await b.handle({ type: "dialog_gate", hasViewers: true })
    assert.equal(await ui.confirm("Title", "Body"), true)
    assert.equal(calls.length, 1, "switch off invokes local dialog")
    b.uninstallDialogTap()
  }
  // Switch on, no viewer connected.
  {
    const { b, ui, calls } = o2Bridge()
    b.installDialogTap()
    await b.handle({ type: "dialog_answer_switch", enabled: true })
    assert.equal(await ui.confirm("Title", "Body"), true)
    assert.equal(calls.length, 1, "no viewers passes through automatically")
    b.uninstallDialogTap()
  }
  // Gates on, tap self-check failed.
  {
    const { b, ui, calls } = o2Bridge()
    await armTakeover(b)
    b.tapState = "failed"
    assert.equal(await ui.confirm("Title", "Body"), true)
    assert.equal(calls.length, 1, "failed tap falls back to local dialog")
    b.uninstallDialogTap()
  }
})

test("O2 takeover: remote Allow on confirm resolves true, sets answerable, and skips local call", async () => {
  const { b, ui, frames, calls, sent } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Continue?", "Details")
  assert.equal(calls.length, 0, "no local popup while taken over")
  const open = lastOpen(frames)
  assert.equal(open.answerable, true, "dialog_open carries answerable:true")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "allow", aid: "a1" })
  assert.equal(await p, true)
  assert.deepEqual(lastResult(sent), { type: "dialog_answer_result", aid: "a1", dialogId: open.dialogId, ok: true })
  const close = lastClose(frames)
  assert.equal(close.reason, "answered")
  assert.equal(close.dialogId, open.dialogId)
  b.uninstallDialogTap()
})

test("O2 takeover: Deny with note resolves cancel value; note goes only in close broadcast", async () => {
  const { b, ui, frames } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Drop database?", "Irreversible")
  const open = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "deny", note: "Back up first", aid: "a1" })
  const value = await p
  assert.equal(value, false, "confirm cancel value = false")
  assert.equal(typeof value, "boolean", "note never enters the resolved value")
  const close = lastClose(frames)
  assert.equal(close.reason, "denied")
  assert.equal(close.note, "Back up first", "note broadcasts with close event")
  b.uninstallDialogTap()
})

test("O2 takeover: select/input/editor resolve with native semantics; invalid option returns bad_args keeping dialog open", async () => {
  const { b, ui, frames, sent } = o2Bridge()
  await armTakeover(b)

  const pSel = ui.select("Pick one", ["Alpha", "Beta"])
  const selOpen = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: selOpen.dialogId, action: "submit", value: "Gamma", aid: "a1" })
  assert.deepEqual(lastResult(sent), { type: "dialog_answer_result", aid: "a1", dialogId: selOpen.dialogId, ok: false, code: "bad_args" }, "value outside options is rejected")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: selOpen.dialogId, action: "submit", value: "Beta", aid: "a2" })
  assert.equal(await pSel, "Beta", "select resolves verbatim option text")

  const pIn = ui.input("Name", "Hint")
  const inOpen = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: inOpen.dialogId, action: "submit", value: "Alice", aid: "a3" })
  assert.equal(await pIn, "Alice")

  const pEd = ui.editor("Edit text", "Original")
  const edOpen = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: edOpen.dialogId, action: "deny", aid: "a4" })
  assert.equal(await pEd, undefined, "editor cancel value = undefined")
  b.uninstallDialogTap()
})

test("O2 takeover: first answer wins; duplicate and unknown dialogIds return dialog_gone", async () => {
  const { b, ui, frames, sent } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  const open = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "allow", aid: "first" })
  assert.equal(await p, true)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "deny", aid: "second" })
  assert.deepEqual(lastResult(sent), { type: "dialog_answer_result", aid: "second", dialogId: open.dialogId, ok: false, code: "dialog_gone" }, "late answer returns gone")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: "dlg-nope", action: "allow", aid: "third" })
  assert.equal(lastResult(sent).code, "dialog_gone")
  b.uninstallDialogTap()
})

test("O2 takeover: fallback bridge timeout cancels and closes with reason=timeout", async () => {
  const { b, ui, frames } = o2Bridge()
  await armTakeover(b)
  const saved = ext.PROTOCOL.limits.dialogAnswerTimeoutMs
  ext.PROTOCOL.limits.dialogAnswerTimeoutMs = 30
  try {
    const p = ui.confirm("Title", "Body")
    const open = lastOpen(frames)
    assert.equal(open.timeout, 30, "open timeout mirrors effective bridge limit")
    assert.equal(await p, false, "timeout resolves as cancel")
    assert.equal(lastClose(frames).reason, "timeout")
  } finally {
    ext.PROTOCOL.limits.dialogAnswerTimeoutMs = saved
  }
  b.uninstallDialogTap()
})

test("O2 takeover: opts.timeout overrides fallback; abort cancels immediately and invalidates late answers", async () => {
  const { b, ui, frames, sent } = o2Bridge()
  await armTakeover(b)
  const ac = new AbortController()
  const p = ui.confirm("Title", "Body", { timeout: 60000, signal: ac.signal })
  const open = lastOpen(frames)
  assert.equal(open.timeout, 60000, "host timeout forwarded intact")
  ac.abort()
  assert.equal(await p, false)
  assert.equal(lastClose(frames).reason, "aborted")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "allow", aid: "late" })
  assert.equal(lastResult(sent).code, "dialog_gone", "answer after abort is rejected")
  b.uninstallDialogTap()
})

test("O2 takeover: nested dialogs queue in order and illuminate the next after settling", async () => {
  const { b, ui, frames, sent } = o2Bridge()
  await armTakeover(b)
  const p1 = ui.confirm("First", "Body")
  const p2 = ui.confirm("Second", "Body")
  const opens = frames.filter((f) => f.type === "dialog_open")
  assert.equal(opens.length, 1, "only one answerable dialog is open at a time")
  // Queued dialog cannot be answered yet.
  await b.handle({ type: "dialog_answer", room: "r", dialogId: "whatever", action: "allow", aid: "q0" })
  assert.equal(lastResult(sent).code, "dialog_gone")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: opens[0].dialogId, action: "allow", aid: "q1" })
  assert.equal(await p1, true)
  const opens2 = frames.filter((f) => f.type === "dialog_open")
  assert.equal(opens2.length, 2, "second dialog opens once the first settles")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: opens2[1].dialogId, action: "deny", aid: "q2" })
  assert.equal(await p2, false)
  b.uninstallDialogTap()
})

test("O2 takeover: socketGone hands held dialog back to local UI without hanging", async () => {
  const { b, ui, frames, calls } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  assert.equal(calls.length, 0, "still taken over before disconnect")
  assert.equal(lastOpen(frames).answerable, true)
  b.socketGone()
  assert.equal(await p, true, "falls back to local UI and resolves via original method")
  assert.equal(calls.length, 1, "original method invoked")
  const observeOpen = frames.filter((f) => f.type === "dialog_open").at(-1)
  assert.equal(observeOpen.answerable, undefined, "handback emits observation-only open")
  assert.equal(lastClose(frames).outcome, "resolved")
  b.uninstallDialogTap()
})

test("O2 takeover: uninstall resolves held dialog as cancel with no hanging promise", async () => {
  const { b, ui } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  b.uninstallDialogTap()
  assert.equal(await p, false, "uninstall resolves as cancel")
})

test("O2 takeover: dialog_gate false hands held dialog back to local UI immediately (finding A-1)", async () => {
  const { b, ui, frames, calls } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  assert.equal(calls.length, 0, "no local popup while taken over")
  await b.handle({ type: "dialog_gate", hasViewers: false })
  assert.equal(calls.length, 1, "hands back immediately when viewers leave")
  assert.equal(await p, true, "resolved by local UI without waiting for bridge timeout")
  assert.equal(lastOpen(frames).answerable, undefined, "handback emits observation-only open")
  assert.equal(lastClose(frames).outcome, "resolved")
  // Subsequent dialogs pass through directly while gate is false.
  assert.equal(await ui.confirm("Title 2", "Body"), true)
  assert.equal(calls.length, 2, "subsequent dialog passes through")
  b.uninstallDialogTap()
})

test("O2 takeover: dialog_answer_switch false hands held dialog back immediately (finding A-1)", async () => {
  const { b, ui, calls } = o2Bridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  assert.equal(calls.length, 0, "no local popup while taken over")
  await b.handle({ type: "dialog_answer_switch", enabled: false })
  assert.equal(calls.length, 1, "hands back immediately when switch turns off")
  assert.equal(await p, true, "resolved by local UI without waiting for bridge timeout")
  b.uninstallDialogTap()
})

/** Helper whose original confirm returns manually resolvable promises (installed before tap). */
function deferredConfirmBridge() {
  const ctx = o2Bridge()
  const resolvers = []
  ctx.ui.confirm = (title, message) => {
    ctx.calls.push(["confirm", title, message])
    return new Promise((res) => resolvers.push(res))
  }
  return { ...ctx, resolvers }
}

test("O2 handback: multiple held dialogs invoke local UI serially (finding A-4)", async () => {
  const { b, ui, calls, resolvers } = deferredConfirmBridge()
  await armTakeover(b)
  const p1 = ui.confirm("First", "Body")
  const p2 = ui.confirm("Second", "Body")
  assert.equal(calls.length, 0, "neither invoked locally while taken over")
  b.socketGone()
  assert.equal(calls.length, 1, "only first local dialog opens on handback tick")
  resolvers[0](true)
  assert.equal(await p1, true)
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.length, 2, "second opens only after first settles locally")
  resolvers[1](false)
  assert.equal(await p2, false)
  b.uninstallDialogTap()
})

test("O2 disconnect handback: reconnect re-emits observation open keeping startedAt; stops after settle (finding A-5)", async () => {
  const { b, ui, frames, calls, resolvers } = deferredConfirmBridge()
  await armTakeover(b)
  const p = ui.confirm("Title", "Body")
  const held = lastOpen(frames)
  assert.equal(held.answerable, true)
  b.socketGone()
  assert.equal(calls.length, 1, "handed back to local UI and awaiting local resolution")
  // On reconnect room_registered -> sync re-emits observation-only open.
  frames.length = 0
  await b.handle({ type: "room_registered", room: "r", msgCount: 0 })
  const resent = frames.filter((f) => f.type === "dialog_open")
  assert.equal(resent.length, 1, "exactly one open re-emitted after reconnect")
  assert.equal(resent[0].dialogId, held.dialogId, "keeps same dialogId")
  assert.equal(resent[0].startedAt, held.startedAt, "preserves original startedAt")
  assert.equal(resent[0].answerable, undefined, "observation-only open omits answerable")
  // Once settled locally, close fires and future reconnects do not re-emit a ghost card.
  resolvers[0](true)
  assert.equal(await p, true)
  assert.equal(lastClose(frames).dialogId, held.dialogId)
  frames.length = 0
  await b.handle({ type: "room_registered", room: "r", msgCount: 0 })
  assert.equal(frames.filter((f) => f.type === "dialog_open").length, 0, "settled dialog is not re-emitted")
  b.uninstallDialogTap()
})

/* ---- Round 3 review regressions: frame guard / auth deadline / command serialization ---- */

test("top-level frame guard: sync throw or async rejection from handle only drops that frame", () => {
  const RealWS = globalThis.WebSocket
  const instances = []
  globalThis.WebSocket = class {
    constructor() { instances.push(this) }
    send() {}
    close() {}
  }
  try {
    const b = new ext.Bridge()
    b.gateOpen = () => true
    b.connect()
    const ws = instances[0]
    ws.onopen()
    assert.ok(b.authTimer, "auth deadline armed on open")
    const origHandle = b.handle.bind(b)
    let calls = 0
    b.handle = (msg) => {
      calls += 1
      if (msg.type === "boom") throw new Error("malformed frame exploded")
      if (msg.type === "boom_async") return Promise.reject(new Error("async handler exploded"))
      return origHandle(msg)
    }
    ws.onmessage({ data: JSON.stringify({ type: "command", command: "get_state" }) })
    assert.equal(calls, 0, "business frames are ignored before authentication")
    ws.onmessage({ data: JSON.stringify({ type: "auth_result", boot: "1f5cd779b41a", accountId: "admin", auth: "shared", ok: true, proto: 5, caps: ["sync.v3"] }) })
    assert.doesNotThrow(() => ws.onmessage({ data: JSON.stringify({ type: "boom" }) }), "sync error must not bubble out of onmessage")
    assert.doesNotThrow(() => ws.onmessage({ data: JSON.stringify({ type: "boom_async" }) }), "async rejection must also be caught")
    assert.equal(calls, 3)
    assert.equal(b.authed, true, "subsequent valid frame processes normally")
    assert.equal(b.authTimer, null, "auth deadline cleared after successful auth")
    b.closing = true
    b.clearTimers()
  } finally {
    globalThis.WebSocket = RealWS
  }
})

test("auth deadline: closes socket and schedules reconnect when relay never replies auth_result", (t) => {
  const RealWS = globalThis.WebSocket
  const instances = []
  globalThis.WebSocket = class {
    constructor() { instances.push(this); this.closed = false }
    send() {}
    close() { this.closed = true; if (this.onclose) this.onclose() }
  }
  t.mock.timers.enable({ apis: ["setTimeout"] })
  try {
    const b = new ext.Bridge()
    b.gateOpen = () => true
    b.connect()
    const ws = instances[0]
    ws.onopen()
    assert.ok(b.authTimer, "auth deadline armed on open")
    t.mock.timers.tick(14999)
    assert.equal(ws.closed, false, "must not close before deadline")
    t.mock.timers.tick(1)
    assert.equal(ws.closed, true, "closes socket after 15s without auth_result")
    assert.equal(b.authTimer, null)
    assert.equal(b.ws, null, "onclose cleaned up via socketGone")
    assert.equal(b.connected, false)
    assert.ok(b.reconnectTimer, "reconnect scheduled with backoff")
    t.mock.timers.tick(1000)
    assert.equal(instances.length, 2, "opens a new socket when backoff expires")
    b.closing = true
    b.ws = null
    b.clearTimers()
  } finally {
    t.mock.timers.reset()
    globalThis.WebSocket = RealWS
  }
})

test("command timeout replies once while serial queue waits for underlying command to settle", async () => {
  const b = new ext.Bridge()
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) } }
  b.connected = true
  b.authed = true
  b.roomId = "A"
  const calls = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  b.executeCommand = async (command) => {
    calls.push(command)
    if (command === "slow") await firstGate
    return { ok: true }
  }
  // First command budget is 1000ms (timeoutMs 2500 - 1500), held open by gate.
  b.runCommand({ id: "1", room: "A", command: "slow", args: {}, timeoutMs: 2500 })
  b.runCommand({ id: "2", room: "A", command: "set_session_name", args: { name: "x" }, timeoutMs: 30000 })
  const results = (id) => sent.filter((m) => m.type === "command_result" && m.id === id)
  const deadline = Date.now() + 3000
  while (!results("1").length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  const r1 = results("1")[0]
  assert.ok(r1, "first command should have timed out")
  assert.equal(r1.ok, false)
  assert.equal(r1.code, "timeout")
  await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual(calls, ["slow"], "second command must not run before first settles")
  releaseFirst()
  const deadline2 = Date.now() + 2000
  while (!results("2").length && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(calls, ["slow", "set_session_name"], "second command runs after first settles")
  assert.equal(results("2")[0].ok, true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(results("1").length, 1, "late settle must not emit a duplicate result for first command")
  b.clearTimers()
})

test("queue timeout semantics: command past deadline when dequeued is skipped with queue_timeout", async () => {
  const b = new ext.Bridge()
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) } }
  b.connected = true
  b.authed = true
  b.roomId = "A"
  const calls = []
  let releaseFirst
  const firstGate = new Promise((r) => { releaseFirst = r })
  b.executeCommand = async (command) => {
    calls.push(command)
    if (command === "slow") await firstGate
    return { ok: true }
  }
  b.runCommand({ id: "1", room: "A", command: "slow", args: {}, timeoutMs: 30000 })
  b.runCommand({ id: "2", room: "A", command: "set_session_name", args: { name: "x" }, timeoutMs: 2500 })
  // Second command deadline (~1000ms) expires before first completes.
  await new Promise((r) => setTimeout(r, 1150))
  releaseFirst()
  const results = (id) => sent.filter((m) => m.type === "command_result" && m.id === id)
  const deadline = Date.now() + 2000
  while (!results("2").length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  assert.equal(results("1")[0].ok, true, "first command completes normally")
  const r2 = results("2")[0]
  assert.ok(r2, "second command emits reply")
  assert.equal(r2.ok, false)
  assert.equal(r2.code, "queue_timeout")
  assert.deepEqual(calls, ["slow"], "expired queued command must not execute")
  b.clearTimers()
})

/* ---------------- G1 ask_user tool (design-ask-cards.md §3) ---------------- */

function askUi(behavior = {}) {
  const calls = []
  const ui = {
    select: async (title, options, opts) => { calls.push(["select", title, options, opts]); return behavior.select ? behavior.select(options) : options[0] },
    confirm: async (title, message, opts) => { calls.push(["confirm", title, message, opts]); return behavior.confirm ? behavior.confirm() : true },
    input: async (title, placeholder, opts) => { calls.push(["input", title, placeholder, opts]); return behavior.input ? behavior.input() : "free text" },
  }
  return { ui, calls }
}

test("G1 ask: basic select mapping includes free-text sentinel and returns picked answer", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = askUi({ select: (options) => options[1] })
  const r = await b.executeAskUser({ question: "Which one?", options: ["Alpha", "Beta"] }, { hasUI: true, ui })
  assert.equal(calls[0][0], "select")
  assert.equal(calls[0][1], "Which one?")
  assert.deepEqual(calls[0][2], ["Alpha", "Beta", ext.ASK_FREE_TEXT_SENTINEL], "includes free-text sentinel by default")
  assert.equal(r.content[0].text, "User answered: Beta")
  assert.deepEqual(r.details, { answer: "Beta", cancelled: false, kind: "select" })
})

test("G1 ask: recommended item gets suffix without pre-selection; answer strips suffix", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = askUi({ select: (options) => options[1] })
  const r = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], recommended: 1, allowFreeText: false }, { hasUI: true, ui })
  assert.deepEqual(calls[0][2], ["Alpha", "Beta (Recommended)"])
  assert.equal(r.details.answer, "Beta", "answer returned to model omits marker")
})

test("G1 ask: two-stage sentinel flow select -> input; cancelling stage 2 cancels whole question", async () => {
  const b = new ext.Bridge()
  const ok = askUi({ select: (options) => options.at(-1), input: () => "My answer" })
  const r1 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: true, ui: ok.ui })
  assert.deepEqual(ok.calls.map((c) => c[0]), ["select", "input"], "two-stage order select->input")
  assert.equal(r1.details.answer, "My answer")
  assert.equal(r1.details.kind, "select+input")

  const cancel = askUi({ select: (options) => options.at(-1), input: () => undefined })
  const r2 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: true, ui: cancel.ui })
  assert.equal(r2.details.cancelled, true)
  assert.equal(r2.content[0].text, ext.ASK_UNANSWERED_TEXT)
})

test("G1 ask: free-text input normalizes cancel/blank to unanswered without throwing", async () => {
  const b = new ext.Bridge()
  const t = askUi({ input: () => "One line" })
  const r1 = await b.executeAskUser({ question: "Say something" }, { hasUI: true, ui: t.ui })
  assert.equal(r1.details.answer, "One line")
  assert.equal(r1.details.kind, "input")
  for (const ret of [undefined, "", "   "]) {
    const c = askUi({ input: () => ret })
    const r = await b.executeAskUser({ question: "q" }, { hasUI: true, ui: c.ui })
    assert.equal(r.details.cancelled, true, `input returning ${JSON.stringify(ret)} counts as unanswered`)
    assert.equal(r.content[0].text, ext.ASK_UNANSWERED_TEXT)
  }
  // select timeout/cancel (undefined) normalizes the same way.
  const s = askUi({ select: () => undefined })
  const r2 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: true, ui: s.ui })
  assert.equal(r2.details.cancelled, true)
})

test("G1 ask: binary confirm maps true/false to Yes/No where false is not cancel", async () => {
  const b = new ext.Bridge()
  const y = askUi({ confirm: () => true })
  const r1 = await b.executeAskUser({ question: "Continue?", kind: "confirm", detail: "Will delete files" }, { hasUI: true, ui: y.ui })
  assert.equal(y.calls[0][0], "confirm")
  assert.equal(y.calls[0][2], "Will delete files")
  assert.equal(r1.details.answer, "Yes")
  const n = askUi({ confirm: () => false })
  const r2 = await b.executeAskUser({ question: "Continue?", kind: "confirm" }, { hasUI: true, ui: n.ui })
  assert.equal(r2.details.answer, "No")
  assert.equal(r2.details.cancelled, false)
})

test("G1 ask: no UI immediately returns unanswered (no_ui) without calling any dialog", async () => {
  const b = new ext.Bridge()
  const boom = { select: async () => { throw new Error("must not be called") }, confirm: async () => { throw new Error("must not be called") }, input: async () => { throw new Error("must not be called") } }
  const r = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: false, ui: boom })
  assert.equal(r.details.cancelled, true)
  assert.equal(r.details.reason, "no_ui")
})

test("G1 ask: rejects invalid options/blank question without calling dialog; dialog throw resolves unanswered", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = askUi()
  const many = await b.executeAskUser({ question: "q", options: Array.from({ length: 21 }, (_, i) => "item-" + i) }, { hasUI: true, ui })
  assert.equal(many.isError, true)
  const long = await b.executeAskUser({ question: "q", options: ["ok", "x".repeat(81)] }, { hasUI: true, ui })
  assert.equal(long.isError, true)
  const one = await b.executeAskUser({ question: "q", options: ["only one"] }, { hasUI: true, ui })
  assert.equal(one.isError, true)
  const empty = await b.executeAskUser({ question: "  " }, { hasUI: true, ui })
  assert.equal(empty.isError, true)
  assert.equal(calls.length, 0, "validation failures never invoke dialogs")
  const throwing = { select: async () => { throw new Error("ui exploded") }, confirm: async () => true, input: async () => "x" }
  const r = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: true, ui: throwing })
  assert.equal(r.details.cancelled, true, "dialog error settles as unanswered without throwing")
})

test("G1 ask: clamps timeoutSec to 10-600s for opts.timeout", async () => {
  const b = new ext.Bridge()
  const seen = []
  const ui = { select: async (t, o, opts) => { seen.push(opts && opts.timeout); return o[0] }, confirm: async () => true, input: async () => "x" }
  await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], timeoutSec: 5 }, { hasUI: true, ui })
  await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], timeoutSec: 9999 }, { hasUI: true, ui })
  await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"] }, { hasUI: true, ui })
  assert.deepEqual(seen, [10000, 600000, undefined])
})

test("G1 ask: emits dialog_open/close through tap pipeline (O1 integration)", async () => {
  const { b, ui, frames } = tapBridge()
  b.installDialogTap()
  const r = await b.executeAskUser({ question: "Pick one", options: ["Alpha", "Beta"], allowFreeText: false }, { hasUI: true, ui })
  assert.equal(r.details.answer, "Alpha")
  const open = frames.find((f) => f.type === "dialog_open")
  assert.ok(open, "dialog_open emitted")
  assert.equal(open.kind, "select")
  assert.ok(frames.some((f) => f.type === "dialog_close" && f.dialogId === open.dialogId), "paired dialog_close emitted")
})

test("G1 ask: name conflict keeps ours inactive when foreign ask_user exists; activates our own", async () => {
  const b = new ext.Bridge()
  let activeTools = []
  b.pi = {
    getAllTools: () => [{ name: "ask_user", sourceInfo: { path: "/somewhere/pi-ask/dist/index.js" } }],
    getActiveTools: () => activeTools,
    setActiveTools: (t) => { activeTools = t },
  }
  assert.equal(b.foreignAskUserPresent(), true)
  b.setAskUserEnabled(true)
  assert.deepEqual(activeTools, [], "must not activate ours when conflicting")

  const b2 = new ext.Bridge()
  let active2 = ["bash"]
  b2.pi = {
    getAllTools: () => [{ name: "ask_user", sourceInfo: { path: "/home/u/.pi/agent/extensions/pi-remote-sync.ts" } }],
    getActiveTools: () => active2,
    setActiveTools: (t) => { active2 = t },
  }
  assert.equal(b2.foreignAskUserPresent(), false)
  b2.setAskUserEnabled(true)
  assert.deepEqual(active2, ["bash", "ask_user"])
  b2.setAskUserEnabled(false)
  assert.deepEqual(active2, ["bash"], "disabling removes ask_user from active set")
})

/* ---------------- G3 multi-select (design-ask-cards.md §5 route B) ---------------- */

test("G3 multi-select: multiSelectRange defaults and clamping", () => {
  assert.deepEqual(ext.multiSelectRange(4), { min: 1, max: 4 }, "defaults min=1, max=optionCount")
  assert.deepEqual(ext.multiSelectRange(4, 0, 2), { min: 0, max: 2 })
  assert.deepEqual(ext.multiSelectRange(4, 3, 2), { min: 3, max: 3 }, "raises max to min when min > max")
  assert.deepEqual(ext.multiSelectRange(4, 9, 99), { min: 4, max: 4 }, "clamps into optionCount")
  assert.deepEqual(ext.multiSelectRange(0), { min: 0, max: 0 })
  assert.deepEqual(ext.multiSelectRange(4, 1.5, "x"), { min: 1, max: 4 }, "non-integers fall back to defaults")
})

test("G3 multi-select: validateMultiValues filters invalid/duplicate entries and enforces min/max", () => {
  const opts = ["Alpha", "Beta", "Gamma"]
  assert.deepEqual(ext.validateMultiValues(opts, ["Beta", "Alpha"], 1, 3), { ok: true, values: ["Beta", "Alpha"] }, "preserves submission order")
  assert.deepEqual(ext.validateMultiValues(opts, ["Alpha", "Delta", "Alpha", 42], 1, 3), { ok: true, values: ["Alpha"] }, "filters invalid, duplicate, and non-string entries")
  assert.equal(ext.validateMultiValues(opts, [], 1, 3).ok, false, "empty selection fails min=1")
  assert.deepEqual(ext.validateMultiValues(opts, [], 0, 3), { ok: true, values: [] }, "empty selection passes min=0")
  assert.equal(ext.validateMultiValues(opts, ["Alpha", "Beta", "Gamma"], 1, 2).ok, false, "exceeding max fails")
  assert.equal(ext.validateMultiValues(opts, "Alpha", 1, 3).ok, false, "non-array fails")
})

test("G3 multi-select: local confirm fallback builds answers and strips recommended suffix", async () => {
  const b = new ext.Bridge()
  const asked = []
  const ui = {
    select: async () => { throw new Error("multi-select must not call select") },
    confirm: async (title, message) => {
      const m = /Select "(.+)"\?/.exec(message)
      asked.push(m[1])
      return m[1].startsWith("Alpha") || m[1].startsWith("Gamma")
    },
    input: async () => "x",
  }
  const r = await b.executeAskUser({ question: "Which ones?", options: ["Alpha", "Beta", "Gamma"], multi: true, recommended: 0 }, { hasUI: true, ui })
  assert.deepEqual(asked, ["Alpha (Recommended)", "Beta", "Gamma"], "asks each display label with recommended marker")
  assert.deepEqual(r.details.answers, ["Alpha", "Gamma"], "answers restore raw text without marker")
  assert.equal(r.details.answer, "Alpha, Gamma")
  assert.equal(r.details.kind, "multiselect")
  assert.equal(r.details.cancelled, false)
  assert.equal(r.content[0].text, "User answered: Alpha, Gamma")
})

test("G3 multi-select: fallback stops at maxSelect; empty fails min=1 but passes min=0", async () => {
  const b = new ext.Bridge()
  let count = 0
  const uiAll = { select: async () => "x", confirm: async () => { count++; return true }, input: async () => "x" }
  const r1 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta", "Gamma", "Delta"], multi: true, maxSelect: 2 }, { hasUI: true, ui: uiAll })
  assert.equal(count, 2, "stops asking once maxSelect is reached")
  assert.deepEqual(r1.details.answers, ["Alpha", "Beta"])

  const uiNone = { select: async () => "x", confirm: async () => false, input: async () => "x" }
  const r2 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], multi: true }, { hasUI: true, ui: uiNone })
  assert.equal(r2.details.cancelled, true, "empty selection fails default min=1 -> unanswered")
  assert.equal(r2.content[0].text, ext.ASK_UNANSWERED_TEXT)

  const r3 = await b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], multi: true, minSelect: 0 }, { hasUI: true, ui: uiNone })
  assert.equal(r3.details.cancelled, false, "minSelect=0 allows empty selection")
  assert.deepEqual(r3.details.answers, [])
})

test("G3 multi-select: O2 takeover round-trip carries kind/min/max/answerable and deduplicates values", async () => {
  const { b, ui, frames, calls, sent } = o2Bridge()
  await armTakeover(b)
  const p = b.executeAskUser({ question: "Which ones?", options: ["Alpha", "Beta", "Gamma"], multi: true, minSelect: 1, maxSelect: 2 }, { hasUI: true, ui })
  const open = lastOpen(frames)
  assert.equal(open.kind, "multiselect")
  assert.equal(open.answerable, true)
  assert.deepEqual(open.options, ["Alpha", "Beta", "Gamma"])
  assert.equal(open.minSelect, 1)
  assert.equal(open.maxSelect, 2)
  assert.equal(calls.length, 0, "no local popup while taken over")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "submit", values: ["Gamma", "Alpha", "Delta", "Gamma"], aid: "m1" })
  assert.deepEqual(lastResult(sent), { type: "dialog_answer_result", aid: "m1", dialogId: open.dialogId, ok: true })
  const r = await p
  assert.deepEqual(r.details.answers, ["Gamma", "Alpha"], "invalid filtered, duplicates removed, submission order kept")
  assert.equal(lastClose(frames).reason, "answered")
  b.uninstallDialogTap()
})

test("G3 multi-select: out-of-range answers return bad_args without settling until valid submission", async () => {
  const { b, ui, frames, sent } = o2Bridge()
  await armTakeover(b)
  const p = b.executeAskUser({ question: "q", options: ["Alpha", "Beta", "Gamma"], multi: true, minSelect: 2, maxSelect: 2 }, { hasUI: true, ui })
  const open = lastOpen(frames)
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "submit", values: ["Alpha"], aid: "b1" })
  assert.deepEqual(lastResult(sent), { type: "dialog_answer_result", aid: "b1", dialogId: open.dialogId, ok: false, code: "bad_args" }, "below minSelect does not settle")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "submit", values: ["Alpha", "Beta", "Gamma"], aid: "b2" })
  assert.equal(lastResult(sent).code, "bad_args", "above maxSelect does not settle")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "submit", value: "Alpha", aid: "b3" })
  assert.equal(lastResult(sent).code, "bad_args", "scalar value is invalid for multiselect")
  await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "submit", values: ["Beta", "Gamma"], aid: "b4" })
  assert.equal(lastResult(sent).ok, true)
  const r = await p
  assert.deepEqual(r.details.answers, ["Beta", "Gamma"])
  b.uninstallDialogTap()
})

test("G3 multi-select: remote deny and bridge timeout normalize to unanswered", async () => {
  {
    const { b, ui, frames } = o2Bridge()
    await armTakeover(b)
    const p = b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], multi: true }, { hasUI: true, ui })
    const open = lastOpen(frames)
    await b.handle({ type: "dialog_answer", room: "r", dialogId: open.dialogId, action: "deny", aid: "d1" })
    const r = await p
    assert.equal(r.details.cancelled, true)
    assert.equal(lastClose(frames).reason, "denied")
    b.uninstallDialogTap()
  }
  {
    const { b, ui, frames } = o2Bridge()
    await armTakeover(b)
    const saved = ext.PROTOCOL.limits.dialogAnswerTimeoutMs
    ext.PROTOCOL.limits.dialogAnswerTimeoutMs = 30
    try {
      const p = b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], multi: true }, { hasUI: true, ui })
      const r = await p
      assert.equal(r.details.cancelled, true, "timeout counts as unanswered")
      assert.equal(lastClose(frames).reason, "timeout")
    } finally {
      ext.PROTOCOL.limits.dialogAnswerTimeoutMs = saved
    }
    b.uninstallDialogTap()
  }
})

test("G3 multi-select: gate drop mid-takeover falls back to sequential local confirms", async () => {
  const { b, ui, frames, calls } = o2Bridge()
  await armTakeover(b)
  const p = b.executeAskUser({ question: "q", options: ["Alpha", "Beta"], multi: true }, { hasUI: true, ui })
  const open = lastOpen(frames)
  assert.equal(open.kind, "multiselect")
  await b.handle({ type: "dialog_gate", hasViewers: false })
  const r = await p
  assert.deepEqual(r.details.answers, ["Alpha", "Beta"], "stub confirm always returns true so both select")
  assert.ok(calls.some((c) => c[0] === "confirm"), "fallback used local confirm sequence")
  b.uninstallDialogTap()
})

/* ---------------- G2 tool approval gate (design-ask-cards.md §4) ---------------- */

test("G2 approval: pure policy matrix across all three tiers", () => {
  const D = ext.approvalGateDecision
  // high-risk (default tier)
  assert.equal(D("high-risk", "bash", { destructiveHint: true }, []), true)
  assert.equal(D("high-risk", "read", { readOnlyHint: true }, []), false)
  assert.equal(D("high-risk", "bash", {}, []), true, "missing hints conservatively prompt")
  assert.equal(D("high-risk", "bash", undefined, []), true)
  assert.equal(D("high-risk", "bash", { readOnlyHint: true, destructiveHint: true }, []), true, "conflicting hints conservatively prompt")
  // all-non-readonly
  assert.equal(D("all-non-readonly", "read", { readOnlyHint: true }, []), false)
  assert.equal(D("all-non-readonly", "write", { readOnlyHint: false }, []), true)
  assert.equal(D("all-non-readonly", "bash", undefined, []), true)
  // list: matches allowlist only; ignores hints
  assert.equal(D("list", "bash", { readOnlyHint: true }, ["bash"]), true)
  assert.equal(D("list", "write", { destructiveHint: true }, ["bash"]), false)
})

test("G2 approval: summary keeps full bash command, write/edit path, and truncates other JSON", () => {
  assert.equal(ext.approvalSummary("bash", { command: "rm -rf build\nnpm run build" }), "rm -rf build\nnpm run build", "bash summary keeps the full multi-line command")
  assert.equal(ext.approvalSummary("write", { path: "/tmp/a.txt", content: "x" }), "/tmp/a.txt")
  assert.equal(ext.approvalSummary("edit", { path: "/tmp/b.txt" }), "/tmp/b.txt")
  const s = ext.approvalSummary("grep", { pattern: "x".repeat(900) })
  assert.ok(s.length <= ext.PROTOCOL.limits.dialogTextMax)
})

function gateBridge(toolInfos, selectBehavior) {
  const b = new ext.Bridge()
  b.approvalGateEnabled = true
  b.pi = { getAllTools: () => toolInfos }
  const calls = []
  const ui = {
    select: async (title, options, opts) => { calls.push([title, options]); return selectBehavior ? selectBehavior(options) : options[0] },
    confirm: async () => true,
    input: async () => "x",
  }
  return { b, ui, calls }
}
const DESTRUCTIVE_BASH = [{ name: "bash", annotations: { destructiveHint: true } }, { name: "read", annotations: { readOnlyHint: true } }]
const bashEvent = { type: "tool_call", toolName: "bash", input: { command: "rm -rf build" } }

test("G2 approval: disabled by default with zero change to high-risk calls", async () => {
  const b = new ext.Bridge()
  assert.equal(b.approvalGateEnabled, false, "disabled by default")
  b.pi = { getAllTools: () => DESTRUCTIVE_BASH }
  const { ui, calls } = askUi()
  assert.equal(await b.checkToolCallApproval(bashEvent, { hasUI: true, ui }), undefined)
  assert.equal(calls.length, 0)
})

test("G2 approval: enabled allows once / blocks deny / fails closed on timeout", async () => {
  const once = gateBridge(DESTRUCTIVE_BASH, () => ext.APPROVAL_CHOICE_ONCE)
  assert.equal(await once.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: once.ui }), undefined)
  assert.match(once.calls[0][0], /bash/, "title includes tool name")
  assert.match(once.calls[0][0], /rm -rf build/, "title includes input summary")
  assert.deepEqual(once.calls[0][1], ["Allow once", "Allow for this session", "Deny"], "English terminal labels preserve the wire choices")

  const deny = gateBridge(DESTRUCTIVE_BASH, () => ext.APPROVAL_CHOICE_DENY)
  const blocked = await deny.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: deny.ui })
  assert.equal(blocked.block, true)
  assert.match(blocked.reason, /denied/)

  const silent = gateBridge(DESTRUCTIVE_BASH, () => undefined)
  const timedOut = await silent.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: silent.ui })
  assert.equal(timedOut.block, true, "timeout/cancel fails closed")
})

test("G2 approval: allow for this session skips repeated prompts for same tool and skips readOnly tools", async () => {
  const g = gateBridge(DESTRUCTIVE_BASH, () => ext.APPROVAL_CHOICE_SESSION)
  assert.equal(await g.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: g.ui }), undefined)
  assert.equal(await g.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: g.ui }), undefined)
  assert.equal(g.calls.length, 1, "second call to same tool is auto-allowed")
  assert.equal(await g.b.checkToolCallApproval({ type: "tool_call", toolName: "read", input: { path: "/x" } }, { hasUI: true, ui: g.ui }), undefined)
  assert.equal(g.calls.length, 1, "readOnly tool does not prompt")
})

test("G2 approval: exempts ask_user, fails closed without UI, and list tier prompts listed tools only", async () => {
  const g = gateBridge([{ name: "ask_user", annotations: {} }, ...DESTRUCTIVE_BASH], () => ext.APPROVAL_CHOICE_ONCE)
  assert.equal(await g.b.checkToolCallApproval({ type: "tool_call", toolName: "ask_user", input: {} }, { hasUI: true, ui: g.ui }), undefined)
  assert.equal(g.calls.length, 0, "ask_user bypasses approval")

  const noUi = await g.b.checkToolCallApproval(bashEvent, { hasUI: false, ui: g.ui })
  assert.equal(noUi.block, true)
  assert.match(noUi.reason, /no confirmation UI is available/)

  const list = gateBridge(DESTRUCTIVE_BASH, () => ext.APPROVAL_CHOICE_DENY)
  list.b.approvalGateTier = "list"
  list.b.approvalGateList = ["bash"]
  assert.equal((await list.b.checkToolCallApproval(bashEvent, { hasUI: true, ui: list.ui })).block, true, "listed tool prompts (and is denied here)")
  assert.equal(await list.b.checkToolCallApproval({ type: "tool_call", toolName: "read", input: {} }, { hasUI: true, ui: list.ui }), undefined, "unlisted tool passes")
})

test("G2 approval: switching session clears session allowlist", async () => {
  const b = new ext.Bridge()
  b.roomId = "sess-1"
  b.approvalSessionAllow.add("bash")
  b.pi = { getSessionName: () => null, getActiveTools: () => [], setActiveTools: () => {} }
  b.bindSession({ sessionManager: { sessionId: "sess-2", sessionFile: null, cwd: "/tmp", getSessionName: () => null }, hasUI: false, cwd: "/tmp" })
  assert.equal(b.approvalSessionAllow.size, 0)
  b.clearTimers()
})

/* ---- Factory credential gate: a valid device key file counts as a credential ----
 * Regression (found by real end-to-end testing of a clean keyed install):
 * key-paired devices are issued NO token, so with only the old factory gate
 * (!TOKEN && !HAS_DEVICE_TOKEN) the extension returned before registering
 * any handler and mirroring never started. This file's module instance is
 * imported with PI_REMOTE_TOKEN empty and no PI_REMOTE_DEVICE_TOKEN (see the
 * note in extension-ask-gate.test.mjs), so the factory gate here is decided
 * purely by the device key file presented via process.env at call time. */

const nodeCrypto = require("node:crypto")

function factoryStubPi() {
  const handlers = new Map()
  const pi = {
    registerCommand: () => {},
    registerTool: () => {},
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
  }
  return { pi, handlers }
}

function factoryKeyData(deviceId) {
  const sign = nodeCrypto.generateKeyPairSync("ed25519")
  const box = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const der = (k, type) => k.export({ format: "der", type }).toString("base64")
  return {
    v: 1,
    deviceId,
    createdAt: 1700000000000,
    sign: { alg: "ed25519", pub: der(sign.publicKey, "spki"), priv: der(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: der(box.publicKey, "spki"), priv: der(box.privateKey, "pkcs8") },
  }
}

function withFactoryEnv(t, vars) {
  const keys = ["PI_REMOTE_DEVICE_KEY_FILE", "PI_REMOTE_DEVICE_ID"]
  const previous = keys.map((k) => [k, process.env[k]])
  t.after(() => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
  for (const k of keys) delete process.env[k]
  for (const [k, v] of Object.entries(vars)) process.env[k] = v
}

test("factory gate: no credentials at all -> returns early, registers nothing", (t) => {
  withFactoryEnv(t, {})
  const { pi, handlers } = factoryStubPi()
  ext.default(pi)
  assert.equal(handlers.has("session_start"), false, "no session_start handler without credentials")
  assert.equal(handlers.size, 0, "no handlers at all without credentials")
})

test("factory gate: valid device key file and no tokens -> registers session_start", (t) => {
  const dir = tempDir(t, "pi-factory-key-")
  const keyFile = path.join(dir, "device.key.json")
  fs.writeFileSync(keyFile, JSON.stringify(factoryKeyData("dev-factory-key")) + "\n", { mode: 0o600 })
  withFactoryEnv(t, { PI_REMOTE_DEVICE_KEY_FILE: keyFile, PI_REMOTE_DEVICE_ID: "dev-factory-key" })
  const { pi, handlers } = factoryStubPi()
  ext.default(pi)
  assert.ok((handlers.get("session_start") || []).length >= 1, "session_start registered for a key-only install")
})

test("factory gate: key file for a different deviceId -> returns early", (t) => {
  const dir = tempDir(t, "pi-factory-key-")
  const keyFile = path.join(dir, "device.key.json")
  fs.writeFileSync(keyFile, JSON.stringify(factoryKeyData("dev-someone-else")) + "\n", { mode: 0o600 })
  withFactoryEnv(t, { PI_REMOTE_DEVICE_KEY_FILE: keyFile, PI_REMOTE_DEVICE_ID: "dev-factory-key" })
  const { pi, handlers } = factoryStubPi()
  ext.default(pi)
  assert.equal(handlers.has("session_start"), false, "a key file issued for another device must not open the gate")
})

test("get_available_models: only runtime choices with thinking levels are projected", async () => {
  const b = new ext.Bridge()
  // rawFull pins its levels with an explicit array; rawMapped only exposes them
  // through thinkingLevelMap (xhigh mapped to null -> dropped, max mapped to a
  // string -> kept); rawPlain cannot reason at all. Both the array and the map
  // are dropped by toModel(), so these expectations only hold when the levels
  // are computed BEFORE projection.
  const rawFull = { id: "m-full", name: "Full", provider: "p1", reasoning: true, thinkingLevels: ["off", "high"], contextWindow: 1000 }
  const rawMapped = { id: "m-mapped", name: "Mapped", provider: "p1", reasoning: true, thinkingLevelMap: { xhigh: null, max: "max" }, contextWindow: 2000 }
  const rawPlain = { id: "m-plain", name: "Plain", provider: "p2", reasoning: false, contextWindow: 3000 }
  const all = [rawFull, rawMapped, rawPlain]
  b.ctx = { modelRegistry: { getAll: () => all, getAvailable: () => all } }
  b.pi = { getSettings: () => ({}) }
  const res = await b.executeCommand("get_available_models")
  assert.equal(res.available.length, 3)
  assert.deepEqual(res.available[0].thinkingLevels, ["off", "high"])
  assert.deepEqual(res.available[1].thinkingLevels, ["off", "minimal", "low", "medium", "high", "max"])
  assert.deepEqual(res.available[2].thinkingLevels, ["off"])
  // Existing projected fields are unchanged alongside the new one.
  assert.equal(res.available[0].id, "m-full")
  assert.equal(res.available[0].modelId, "m-full")
  assert.equal(res.available[1].provider, "p1")
  assert.deepEqual(res.models, [])
})

test("get_available_models: paired defaultProvider/defaultModel in settings surface as top-level defaultModel", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-getmodels-"))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    const b = new ext.Bridge()
    const only = { id: "m-full", name: "Full", provider: "p1", reasoning: true, contextWindow: 1000 }
    b.ctx = { modelRegistry: { getAll: () => [only], getAvailable: () => [only] } }
    b.pi = { getSettings: () => ({ defaultProvider: "p1", defaultModel: "m-full" }) }
    const res = await b.executeCommand("get_available_models")
    assert.deepEqual(res.defaultModel, { provider: "p1", id: "m-full" })
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("get_available_models: defaultModel is omitted when the pair is incomplete or unreadable, never filled from the session model", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-getmodels-"))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    const only = { id: "m-full", name: "Full", provider: "p1", reasoning: true, contextWindow: 1000 }
    const setups = [
      { getSettings: () => ({}) },
      { getSettings: () => ({ defaultProvider: "p1" }) },
      { getSettings: () => ({ defaultModel: "m-full" }) },
      { getSettings: () => ({ defaultProvider: "  ", defaultModel: "m-full" }) },
      {}, // pi without getSettings at all
    ]
    for (const pi of setups) {
      const b = new ext.Bridge()
      b.ctx = {
        model: { provider: "session-provider", id: "session-model" },
        modelRegistry: { getAll: () => [only], getAvailable: () => [only] },
      }
      b.pi = pi
      const res = await b.executeCommand("get_available_models")
      assert.equal("defaultModel" in res, false, JSON.stringify(Object.keys(pi)))
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("get_available_models: no registry cannot read disk models or invent choices", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-getmodels-"))
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  try {
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({
      providers: { p9: { models: [{ id: "m9", name: "Nine", contextWindow: 9000 }] } },
    }))
    const b = new ext.Bridge()
    b.ctx = {}
    b.pi = { getSettings: () => ({ defaultProvider: "p9", defaultModel: "m9" }) }
    const res = await b.executeCommand("get_available_models")
    assert.deepEqual(res.models, [])
    assert.deepEqual(res.available, [])
    assert.deepEqual(res.defaultModel, { provider: "p9", id: "m9" })
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("log scrubbing covers credentials before disk or tail truncation and on old entries", () => {
  const value = "personal-secret-sample-98321"
  const pairs = [
    'pi-remote://connect?url=a&token=' + value,
    "https://example.test/#t=" + value, "wss://user:" + value + "@localhost/ws",
    "Authorization: Bearer " + value, "Authorization: Basic " + value,
    "Cookie: id=first; sessionid=" + value, 'Set-Cookie: sample=' + value + "; HttpOnly",
    'password="text \\"' + value + '"', 'client_secret=\'part ' + value + '\'',
    'PI_REMOTE_DEVICE_TOKEN=' + value, '{"apiKey":"' + value + '"}',
    '--pair "first ' + value + '"', "error ?t=" + value, "proxy-authorization: Bearer " + value,
  ]
  const { redactDiagnosticText } = require("../deploy/lib/diagnostic-text.cjs")
  for (const sample of pairs) {
    assert.equal(redactDiagnosticText(sample).includes(value), false)
    assert.equal(ext.redactDiagText(sample).includes(value), false)
  }
  assert.equal(redactDiagnosticText("ordinary ws://127.0.0.1:90/ok"), "ordinary ws://127.0.0.1:90/ok")
  fs.writeFileSync(LOG_PATH, pairs.join("\n") + "\n", { mode: 0o600 })
  if (process.platform !== "win32") fs.chmodSync(LOG_PATH, 0o644)
  assert.ok(!ext.readLogTail().join("").includes(value))
  fs.writeFileSync(LOG_PATH, "")
  for (const sample of pairs) ext.log("error", sample)
  const file = fs.readFileSync(LOG_PATH, "utf8")
  assert.ok(file.includes("[pi-remote]") && !file.includes(value))
  assert.ok(!JSON.stringify(ext.diagRecentErrors).includes(value))
  if (process.platform !== "win32") assert.equal(fs.statSync(LOG_PATH).mode & 0o777, 0o600)
  fs.writeFileSync(LOG_PATH, ("词".repeat(1800) + "\n").repeat(80) + "end\n")
  const tail = ext.readLogTail()
  assert.ok(Buffer.byteLength(JSON.stringify(tail)) <= 48 * 1024)
  assert.equal(tail.at(-1), "end")
})

test("logging and diagnostics ignore links and leave other local files unchanged", { skip: process.platform === "win32" }, () => {
  const held = LOG_PATH + ".target"
  const sample = "local unrelated file"
  fs.writeFileSync(held, sample)
  try {
    for (const link of [fs.linkSync, fs.symlinkSync]) {
      fs.rmSync(LOG_PATH, { force: true })
      link(held, LOG_PATH)
      assert.ok(!ext.readLogTail().includes(sample))
      ext.log("ordinary")
      assert.equal(fs.readFileSync(held, "utf8"), sample)
    }
  } finally {
    fs.rmSync(LOG_PATH, { force: true })
    fs.rmSync(held, { force: true })
  }
})

test("model picker compact request skips full registry and keeps provider secrets out of model events and responses", async () => {
  const sample = "private-fixture"
  const raw = {
    id: "local", provider: "fixture", reasoning: true, thinkingLevelMap: { max: "max" },
    apiKey: sample, headers: { Authorization: sample }, baseUrl: "https://example.test/v1?token=" + sample,
  }
  const b = new ext.Bridge()
  let reads = 0
  b.ctx = { modelRegistry: { getAll: () => { reads++; return [raw] }, getAvailable: () => [raw] } }
  b.pi = {}
  const compact = await b.executeCommand("get_available_models", { availableOnly: true })
  assert.equal(reads, 0)
  assert.deepEqual(compact.models, [])
  assert.equal(compact.available.length, 1)
  assert.ok(compact.available[0].thinkingLevels.includes("max"))
  const full = await b.executeCommand("get_available_models")
  assert.equal(reads, 0)
  assert.deepEqual(full, compact)
  const event = ext.projectEvent({ type: "model_select", model: raw, previousModel: raw, source: "set" })
  assert.equal(event.model.id, "local")
  assert.equal(event.previousModel.provider, "fixture")
  assert.ok(!JSON.stringify([compact, full, event]).includes(sample))
  b.ctx.modelRegistry.getAvailable = () => []
  const none = await b.executeCommand("get_available_models", { availableOnly: true })
  assert.deepEqual(none.available, [])
  assert.deepEqual(none.models, [])
  assert.equal(reads, 0)
})

test("a current Pi plan is read from the leaf once on turn_start and never replays as running after abort", () => {
  const bridge = new ext.Bridge()
  bridge.roomId = "test-plan"
  bridge.connected = true
  bridge.authed = true
  bridge.busy = true
  const entry = { id: "current", type: "custom", customType: "plan-mode", timestamp: 5000, data: {
    todos: [{ step: 3, text: "Draft", status: "in_progress" }],
  } }
  const sent = []
  bridge.ws = { bufferedAmount: 0, send(raw) { sent.push(JSON.parse(raw)) }, close() {} }
  let scans = 0
  bridge.ctx = { sessionManager: { getLeafEntry: () => entry, getBranch: () => { scans++; return [entry] } } }
  bridge.forward({ type: "agent_start" })
  bridge.forward({ type: "turn_start" })
  bridge.forward({ type: "entry_appended", entry })
  const tasks = () => sent.map(f => f.event).filter(e => e?.type === "task_list_state")
  assert.equal(scans, 0)
  assert.equal(tasks().length, 1)
  assert.equal(tasks()[0].tasks[0].status, "in_progress")
  bridge.forward({ type: "agent_settled", aborted: true })
  bridge.pushTaskList()
  assert.equal(bridge.turnStopped, true)
  assert.equal(tasks().at(-1).tasks[0].status, "pending")
  assert.equal(entry.data.todos[0].status, "in_progress")
})
