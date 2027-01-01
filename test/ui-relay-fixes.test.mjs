// Pure-logic regression tests for web connection/streaming races (no browser, no React).
// Node >= 22.18 strips TS types natively and imports .ts directly (matching ui-sync.test.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_ITEMS,
  acceptSocketFrame,
  createDeviceRequestTickets,
  emptyTranscript,
  estimateItemBytes,
  reduceTranscript,
} from "../ui/src/relay/transcript.ts"

const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const asst = (text, extra = {}) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra })
const reduce = (state, ...actions) => actions.reduce(reduceTranscript, state)
const pairMessages = (count) => {
  const messages = []
  for (let k = 0; k < count; k += 1) messages.push(user(`q${k}`), asst(`a${k}`))
  return messages
}

test("connection generation: late frames from old sockets are dropped; only current socket text frames pass", () => {
  // Simulate two connect() calls: gen increments each time; old socket's onmessage closure still holds old gen
  let currentGen = 0
  const connect = () => ++currentGen
  const oldSocketGen = connect()
  const liveSocketGen = connect()

  assert.equal(acceptSocketFrame(oldSocketGen, currentGen, '{"type":"room_event"}'), false, "stale frame must not enter parse/dispatch")
  assert.equal(acceptSocketFrame(liveSocketGen, currentGen, '{"type":"room_event"}'), true)
  assert.equal(acceptSocketFrame(liveSocketGen, currentGen, new Uint8Array([1, 2])), false, "non-text frames are rejected")
  assert.equal(acceptSocketFrame(liveSocketGen, currentGen, null), false)

  // Rotate generation again: previously live socket becomes invalid immediately
  const staleGen = liveSocketGen
  connect()
  assert.equal(acceptSocketFrame(staleGen, currentGen, '{"type":"auth_result","ok":true}'), false)
})

test("send failure does not overwrite draft: keeps error on bubble instead of reverting into input", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.equal(relay.includes("draftAfterSendFailure"), false, "must no longer import/call draft rollback")
  assert.doesNotMatch(relay, /setDraft\([^)]*draftAfter/, "failure path must not write setDraft")
  assert.match(relay, /send-failed[^\n]*drop: false/, "keeps failed bubble (drop:false)")
  assert.match(
    relay,
    /if \(sendLock\.current\.release\(cid\)\) \{[\s\S]{0,220}setLastFailure/,
    "only failures still holding the lock enter S6; late failures never bleed into the next message",
  )
})

test("send in-flight: second submit in same tick is rejected by lock before clearing draft", async () => {
  const { createSendLock } = await import("../ui/src/chat/composerMachine.ts")
  const lock = createSendLock()
  const view = { draft: "same sentence" }
  let sends = 0
  const submit = async () => {
    if (!lock.acquire("cid-1")) return "locked"
    sends += 1
    view.draft = ""
    await Promise.resolve()
    lock.release("cid-1")
    return "sent"
  }
  const results = await Promise.all([submit(), submit()])
  assert.equal(sends, 1, "double submit in same tick sends once")
  assert.deepEqual(results.sort(), ["locked", "sent"])
  assert.equal(view.draft, "", "draft cleared only by the winning send")
})

test("concurrent loadSessions across two devices: each tracks only its own latest ticket", () => {
  const tickets = createDeviceRequestTickets()
  const a1 = tickets.issue("device-a")
  const b1 = tickets.issue("device-b")
  // Both in-flight: each stays current without invalidating the other
  assert.equal(tickets.isCurrent("device-a", a1), true)
  assert.equal(tickets.isCurrent("device-b", b1), true)

  // Refresh A again: invalidates only A's older request, leaving B intact
  const a2 = tickets.issue("device-a")
  assert.equal(tickets.isCurrent("device-a", a1), false)
  assert.equal(tickets.isCurrent("device-b", b1), true)
  assert.equal(tickets.isCurrent("device-a", a2), true)

  // Settle in arrival order: B first, stale A second (dropped), new A last
  const landed = {}
  const settle = (deviceId, ticket, rows) => {
    if (tickets.isCurrent(deviceId, ticket)) landed[deviceId] = rows
  }
  settle("device-b", b1, ["b-session"])
  settle("device-a", a1, ["stale-a-session"])
  settle("device-a", a2, ["a-session"])

  assert.deepEqual(landed, { "device-b": ["b-session"], "device-a": ["a-session"] })
  assert.equal(tickets.isCurrent("device-a", 0), false, "unissued ticket 0 is never valid")
})

test("parallel tool calls: toolcall_delta targets contentIndex/id instead of last tool block", () => {
  let transcript = emptyTranscript()
  transcript = reduceTranscript(transcript, {
    type: "message-start",
    message: { role: "assistant", content: [] },
  })
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_start", contentIndex: 0, id: "call-search", toolName: "search" },
  })
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_start", contentIndex: 1, id: "call-read", toolName: "read" },
  })
  // Interleaved argument deltas: search, read, search, read
  for (const event of [
    { type: "toolcall_delta", contentIndex: 0, delta: '{"query":' },
    { type: "toolcall_delta", contentIndex: 1, delta: '{"path":' },
    { type: "toolcall_delta", contentIndex: 0, delta: '"pi"}' },
    { type: "toolcall_delta", contentIndex: 1, delta: '"a.txt"}' },
  ]) {
    transcript = reduceTranscript(transcript, { type: "message-update", event })
  }

  const blocks = transcript.items.at(-1).blocks
  assert.deepEqual(blocks.map((block) => block.kind), ["tool", "tool"])
  assert.equal(blocks[0].name, "search")
  assert.equal(blocks[0].argsText, '{"query":"pi"}', "search args must not be polluted by read deltas")
  assert.equal(blocks[1].name, "read")
  assert.equal(blocks[1].argsText, '{"path":"a.txt"}', "read args must not be polluted by search deltas")
})

test("toolcall_delta ignores unmatched deltas safely and matches id or toolCallId", () => {
  let transcript = emptyTranscript()
  transcript = reduceTranscript(transcript, {
    type: "message-start",
    message: { role: "assistant", content: [] },
  })
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_start", contentIndex: 0, id: "call-a", toolName: "bash" },
  })
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_start", contentIndex: 1, id: "call-b", toolName: "read" },
  })

  // Missing id and mismatched contentIndex (start not received): ignore without touching existing cards
  const before = JSON.stringify(transcript.items)
  const ignored = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_delta", contentIndex: 7, delta: "garbage" },
  })
  assert.equal(JSON.stringify(ignored.items), before)
  assert.equal(ignored.items.at(-1).blocks[0].argsText, "")
  assert.equal(ignored.items.at(-1).blocks[1].argsText, "")

  // No contentIndex, id only: targets matching card
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_delta", id: "call-a", delta: '{"cmd":' },
  })
  // toolCallId is also supported
  transcript = reduceTranscript(transcript, {
    type: "message-update",
    event: { type: "toolcall_delta", toolCallId: "call-b", delta: '{"path":' },
  })
  const blocks = transcript.items.at(-1).blocks
  assert.equal(blocks[0].argsText, '{"cmd":')
  assert.equal(blocks[1].argsText, '{"path":')
})

test("state cap: item limit trims head only while trailing live bubble stays streamable", () => {
  const messages = pairMessages((TRANSCRIPT_MAX_ITEMS + 136) / 2)
  messages[messages.length - 1] = asst("still-streaming", { stopReason: "pending" })
  const snapshot = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })

  assert.equal(snapshot.items.length, TRANSCRIPT_MAX_ITEMS)
  assert.equal(snapshot.items.at(-1).kind, "assistant")
  assert.equal(snapshot.items.at(-1).live, true)
  assert.equal(snapshot.liveKey, snapshot.items.at(-1).key)
  // Retains the tail of the stream rather than the head
  assert.equal(snapshot.items[0].text, messages[messages.length - TRANSCRIPT_MAX_ITEMS].content[0].text)
  assert.equal(new Set(snapshot.items.map((item) => item.key)).size, snapshot.items.length, "keys remain unique after trimming")

  const next = reduceTranscript(snapshot, {
    type: "message-update-batch",
    events: [{ type: "text_delta", contentIndex: 0, delta: " done" }],
  })
  assert.equal(next.items.length, TRANSCRIPT_MAX_ITEMS)
  assert.equal(next.items.at(-1).blocks[0].text, "still-streaming done")
  assert.equal(next.liveKey, next.items.at(-1).key)
})

test("state cap: byte limit trims from head while preserving at least the latest message", () => {
  const big = "x".repeat(1_000_000)
  const messages = []
  for (let k = 0; k < 12; k += 1) messages.push(user(`${k}:${big}`))

  const snapshot = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  assert.ok(snapshot.items.length < messages.length, "12 x 2MB-scale messages must be trimmed")
  assert.ok(snapshot.items.length > 0)
  const bytes = snapshot.items.reduce((sum, item) => sum + estimateItemBytes(item), 0)
  assert.ok(bytes <= TRANSCRIPT_MAX_BYTES, `kept ${snapshot.items.length} items with ${bytes} estimated bytes`)
  assert.equal(snapshot.items.at(-1).text, `11:${big}`, "latest message must be kept")
})

test("trimmed trailing failed bubble remains retryable: drop old failure and append new cid", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: pairMessages(TRANSCRIPT_MAX_ITEMS / 2) })
  s = reduceTranscript(s, { type: "echo", text: "Retry me", cid: "c1" })
  s = reduceTranscript(s, { type: "send-failed", cid: "c1", error: "Session is busy", drop: false })
  const failed = s.items.find((item) => item.kind === "user" && item.cid === "c1")
  assert.equal(failed?.failed, "Session is busy")

  // Next real message triggers head trim; trailing failed bubble stays intact
  s = reduceTranscript(s, { type: "message-end", message: user("next") })
  assert.ok(s.items.some((item) => item.kind === "user" && item.cid === "c1" && item.failed === "Session is busy"))

  s = reduce(s, { type: "drop", key: failed.key }, { type: "echo", text: "Retry me", cid: "c2" })
  assert.equal(s.items.length, TRANSCRIPT_MAX_ITEMS)
  assert.equal(s.items.at(-1).cid, "c2")
  assert.equal(s.items.at(-1).status, "sending")
  assert.equal(s.items.some((item) => item.kind === "user" && item.cid === "c1"), false)
})

test("message-update-batch: applies parallel tool start/delta/end and text deltas in order", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "message-start", message: { role: "assistant", content: [] } })
  s = reduceTranscript(s, {
    type: "message-update-batch",
    events: [
      { type: "text_start", contentIndex: 0 },
      { type: "toolcall_start", contentIndex: 1, id: "call-search", toolName: "search" },
      { type: "toolcall_start", contentIndex: 2, id: "call-read", toolName: "read" },
      { type: "text_delta", contentIndex: 0, delta: "Search first" },
      { type: "toolcall_delta", contentIndex: 1, delta: '{"query":' },
      { type: "toolcall_delta", contentIndex: 2, delta: '{"path":' },
      { type: "toolcall_delta", contentIndex: 1, delta: '"pi"}' },
      { type: "toolcall_delta", contentIndex: 2, delta: '"a.txt"}' },
      { type: "toolcall_end", toolCall: { id: "call-read", name: "read", arguments: { path: "a.txt" } } },
      { type: "text_delta", contentIndex: 0, delta: ", then read" },
    ],
  })

  const blocks = s.items.at(-1).blocks
  assert.deepEqual(blocks.map((block) => block.kind), ["text", "tool", "tool"])
  assert.equal(blocks[0].text, "Search first, then read")
  assert.equal(blocks[1].name, "search")
  assert.equal(blocks[1].argsText, '{"query":"pi"}')
  assert.equal(blocks[1].state, "input-streaming")
  assert.equal(blocks[2].name, "read")
  assert.equal(blocks[2].argsText, '{"path":"a.txt"}')
  assert.deepEqual(blocks[2].input, { path: "a.txt" })
  assert.equal(blocks[2].state, "input-available")

  // Entirely unmatched batch returns same state; mixed batch still applies valid frames
  const ignored = reduceTranscript(s, {
    type: "message-update-batch",
    events: [{ type: "toolcall_delta", contentIndex: 9, delta: "junk" }],
  })
  assert.equal(ignored, s)
  const ended = reduceTranscript(s, {
    type: "message-update-batch",
    events: [
      { type: "toolcall_delta", contentIndex: 9, delta: "junk" },
      { type: "text_end", contentIndex: 0, content: "final text" },
    ],
  })
  assert.equal(ended.items.at(-1).blocks[0].text, "final text")
  assert.equal(ended.items.at(-1).blocks[1].argsText, '{"query":"pi"}')
})

test("batched streaming updates share historical item references without mutating prior state", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: pairMessages(20) })
  s = reduceTranscript(s, { type: "message-start", message: { role: "assistant", content: [] } })
  const before = s
  const beforeItems = s.items
  const liveBefore = beforeItems.at(-1)
  assert.equal(liveBefore.blocks.length, 0)

  const events = []
  for (let k = 0; k < 200; k += 1) events.push({ type: "text_delta", contentIndex: 0, delta: "x" })
  const next = reduceTranscript(before, { type: "message-update-batch", events })

  assert.notEqual(next, before)
  assert.notEqual(next.items, beforeItems)
  for (let k = 0; k < beforeItems.length - 1; k += 1) {
    assert.equal(next.items[k], beforeItems[k], `history item ${k} must keep same reference`)
  }
  assert.equal(next.items.at(-1).blocks[0].text, "x".repeat(200))
  // Immutable: previous live bubble was not mutated in place
  assert.equal(before.items.at(-1), liveBefore)
  assert.equal(liveBefore.blocks.length, 0)
  assert.equal(beforeItems.length, 41)
})

test("reducer semantics: usage/model, summary, custom, and tool patches unchanged by caps", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "message-start", message: { role: "assistant", content: [] } })
  s = reduceTranscript(s, {
    type: "message-update-batch",
    events: [
      { type: "text_delta", contentIndex: 0, delta: "working" },
      { type: "toolcall_start", contentIndex: 1, id: "t1", toolName: "bash" },
    ],
  })
  s = reduceTranscript(s, { type: "tool", id: "t1", patch: { name: "bash", outputText: "42", state: "output-available" } })
  s = reduceTranscript(s, {
    type: "message-end",
    message: {
      role: "assistant",
      model: "m",
      usage: { totalTokens: 7, cost: { total: 0.1 } },
      stopReason: "toolUse",
      content: [
        { type: "text", text: "final" },
        { type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "x" } },
      ],
    },
  })
  const answer = s.items.at(-1)
  assert.equal(answer.kind, "assistant")
  assert.equal(answer.live, false)
  assert.equal(answer.model, "m")
  assert.deepEqual(answer.usage, { totalTokens: 7, cost: { total: 0.1 } })
  assert.equal(answer.blocks[0].text, "final")
  assert.equal(answer.blocks[1].kind, "tool")
  assert.equal(answer.blocks[1].outputText, "42")
  assert.equal(answer.blocks[1].state, "output-available")
  assert.equal(s.liveKey, null)

  s = reduceTranscript(s, { type: "message-end", message: { role: "branchSummary", summary: "sum" } })
  s = reduceTranscript(s, {
    type: "message-end",
    message: { role: "custom", customType: "remote-bash", content: [{ type: "text", text: "c" }] },
  })
  assert.equal(s.items.at(-2).kind, "summary")
  assert.equal(s.items.at(-2).text, "sum")
  assert.equal(s.items.at(-1).kind, "custom")
  assert.equal(s.items.at(-1).label, "Command output")
  assert.equal(s.items.at(-1).text, "c")

  // User echo is still replaced by authoritative user message without duplicating
  let echoed = reduceTranscript(emptyTranscript(), { type: "echo", text: "hi", cid: "mine" })
  echoed = reduceTranscript(echoed, { type: "delivered", cid: "mine" })
  echoed = reduceTranscript(echoed, { type: "message-end", cid: "mine", message: user("hi") })
  assert.equal(echoed.items.length, 1)
  assert.equal(echoed.items[0].echo, undefined)
})

test("new session by cwd hitting running session: switches room then warns; opening by session keeps original behavior", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const beginAt = relay.indexOf("const beginHarness = useCallback")
  const beginEnd = relay.indexOf("const flushLazySend = useCallback", beginAt)
  assert.ok(beginAt > 0 && beginEnd > beginAt, "beginHarness source must exist")
  const begin = relay.slice(beginAt, beginEnd)
  // P9 C: allowed dirs for new session = allowlisted projects union browse roots (not cwdInProjects alone).
  assert.match(begin, /if \(kind === "cwd" && !folderAllowed\(device, key\)\)/, "beginHarness must preflight with folderAllowed")
  const statusAt = begin.indexOf('data?.status === "already_running"')
  assert.ok(statusAt > 0, "already_running branch must exist")
  const branch = begin.slice(statusAt, begin.indexOf("if (armingRef.current[deviceId]?.at !== at)", statusAt))
  const notice = "A session is already running in this directory. Switched to it; to start a new session, choose another permitted directory."
  const escaped = notice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Notice guarded by kind === "cwd" and emitted after openStarted
  const guarded = new RegExp(`if \\(kind === "cwd"\\) \\{[^}]*?setNotice\\(\\{ text: t\\("${escaped}"\\), tone: "warn" \\}\\)`)
  assert.match(branch, guarded, "creating by cwd over an existing session must warn explicitly")
  assert.ok(
    branch.indexOf("openStarted(String(data.roomId))") < branch.search(guarded),
    "must switch to existing room before showing warning",
  )
  assert.doesNotMatch(
    branch,
    /if \(kind === "session"\) \{[^}]*?already running in this directory/,
    "opening by sessionId keeps existing behavior without switch-dir notice",
  )
})

test("device offline keeps current room: roster clears room only on wrongDevice so history stays readable (L3 L18)", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const at = relay.indexOf("function applyRoster(")
  const end = relay.indexOf("const applyFinalFrames =", at)
  assert.ok(at > 0 && end > at, "applyRoster source must exist")
  const roster = relay.slice(at, end)
  const rule = roster.match(/if \(roomRef\.current && !harnessing[^\n]*\) \{\n\s*clearRoom\(\)/)
  assert.ok(rule, "clearRoom condition must exist in roster")
  assert.match(rule[0], /&& wrongDevice\) \{/, "clears only when room belongs to another device")
  assert.doesNotMatch(rule[0], /online/, "no longer clears on selected device !online")
  assert.equal((roster.match(/clearRoom\(\)/g) ?? []).length, 1, "no other clearRoom path in roster")
})

test("ack settles pending actions first: dialog_answer acks never time out falsely (L3 L38)", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const at = relay.indexOf('if (type === "ack") {')
  const end = relay.indexOf("channel.ack(msg)", at)
  assert.ok(at > 0 && end > at, "ack branch must exist")
  const branch = relay.slice(at, end)
  assert.match(branch, /if \(ackId && actionsRef\.current\.has\(ackId\)\) \{/, "pending query id handled first")
  assert.match(branch, /settleAction\(ackId, msg, null\)\n\s*return/, "ok resolves query before command channel")
  assert.match(branch, /msg\.ok === false\) settleAction\(ackId, null, new RelayError\(/, "ok:false rejects with reason")
  assert.ok(relay.indexOf('if (type === "ack") {') < relay.indexOf('if (type === "command_accepted") {'), "ack runs before room filter")
})

test("reconnect when current room is not yet online: resubscribes once it appears in the roster (L19)", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  // New socket clears rooms subscribed on prior socket
  const authAt = relay.indexOf('if (type === "auth_result") {')
  assert.ok(authAt > 0)
  assert.match(relay.slice(authAt, relay.indexOf("if (checkingEntry)", authAt)), /socketRoomRef\.current = null/, "auth_result success resets socketRoomRef")
  // Initial and recovery reads pass through the same ownership check.
  assert.match(relay, /subscribeSocket\(ws, id, since\)/)
  assert.match(relay, /subscribeSocket\(ws, id, resume\)/)
  assert.match(relay, /traffic\.subscribe\(ws, frame, current\)\s+socketRoomRef\.current = id/)
  assert.match(relay, /type: "subscribe", room: id, \.\.\.expectedSession\(target\)/)
  // room_list: current room online and unsubscribed on this socket -> resubscribe with since
  const listAt = relay.indexOf('function applyRosterUpdate(')
  const list = relay.slice(listAt, relay.indexOf('const syncRoster =', listAt))
  assert.match(list, /if \(current\?\.online && socketRoomRef\.current !== current\.id && !lazySessionRef\.current\) \{\s*(?:\/\/[^\n]*\n\s*)*subscribeRef\.current\(current\.id, true\)/)
})

/* ---------- FIX2-B3B2: own-bubble status chain (busy send + keyless encrypted room) ---------- */

const bubbleOf = (state, cid) => state.items.find((item) => item.kind === "user" && item.cid === cid)

test("B-3 bubble chain: busy send queued -> awaiting -> echoed -> delivered", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "echo", text: "Message sent while busy", cid: "cb1" })
  assert.equal(bubbleOf(s, "cb1")?.status, "sending")
  // Device reply disposition=queued advances bubble to awaiting immediately
  s = reduceTranscript(s, { type: "send-queued", cid: "cb1" })
  assert.equal(bubbleOf(s, "cb1")?.status, "awaiting")
  // Extension echoes when pi consumes it (matched by cid): awaiting -> echoed
  s = reduceTranscript(s, { type: "remote", text: "Message sent while busy", cid: "cb1" })
  assert.equal(bubbleOf(s, "cb1")?.status, "echoed")
  // Delivery confirmation settles
  s = reduceTranscript(s, { type: "delivered", cid: "cb1" })
  assert.equal(bubbleOf(s, "cb1")?.status, "delivered")
  assert.equal(bubbleOf(s, "cb1")?.failed, undefined)
})

test("B-3 bubble chain: awaiting settles to failed on device failure frame or lost result while preserving text", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "echo", text: "Message that will fail", cid: "cb2" })
  s = reduceTranscript(s, { type: "send-queued", cid: "cb2" })
  s = reduceTranscript(s, { type: "remote-failed", text: "Message that will fail", error: "pi did not accept this message", cid: "cb2" })
  assert.equal(bubbleOf(s, "cb2")?.failed, "pi did not accept this message")
  assert.equal(bubbleOf(s, "cb2")?.text, "Message that will fail", "text preserved on failure")

  let t = reduceTranscript(emptyTranscript(), { type: "echo", text: "Unknown-result message", cid: "cb3" })
  t = reduceTranscript(t, { type: "send-queued", cid: "cb3" })
  t = reduceTranscript(t, { type: "send-failed", cid: "cb3", error: "Result unknown", drop: false })
  assert.equal(bubbleOf(t, "cb3")?.failed, "Result unknown", "lost command result after awaiting must fail instead of stalling")
  assert.equal(bubbleOf(t, "cb3")?.text, "Unknown-result message")
})

test("late receipts replace an uncertain bubble without offering a second delivery", () => {
  let t = reduceTranscript(emptyTranscript(), { type: "echo", text: "sample", cid: "x1", outboxOrigin: true })
  t = reduceTranscript(t, { type: "send-failed", cid: "x1", error: "unknown", unknown: true, drop: false })
  assert.equal(t.items[0]?.deliveryUnknown, true)
  assert.equal(t.items[0]?.outboxOrigin, true)
  const delivered = reduceTranscript(t, { type: "delivered", cid: "x1" })
  assert.equal(delivered.items[0].deliveryUnknown, undefined)
  assert.equal(delivered.items[0].failed, undefined)
  const refusal = { type: "remote-failed", text: "sample", cid: "x1", error: "declined" }
  assert.equal(reduceTranscript(delivered, refusal), delivered)
  const rejected = reduceTranscript(t, refusal)
  assert.equal(rejected.items[0].failed, "declined")
  assert.equal(rejected.items[0].deliveryUnknown, undefined)
  assert.equal(reduceTranscript(rejected, { type: "send-failed", cid: "x1", error: "unknown", unknown: true, drop: false }), rejected)
})

test("B-3 bubble chain: send-queued advances only sending bubbles; late replies never revert settled state", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "echo", text: "Delivered", cid: "cb4" })
  s = reduceTranscript(s, { type: "delivered", cid: "cb4" })
  const settled = reduceTranscript(s, { type: "send-queued", cid: "cb4" })
  assert.equal(settled, s, "send-queued after delivered is a no-op")
  assert.equal(bubbleOf(settled, "cb4")?.status, "delivered")

  let e = reduceTranscript(emptyTranscript(), { type: "echo", text: "Echoed", cid: "cb5" })
  e = reduceTranscript(e, { type: "remote", text: "Echoed", cid: "cb5" })
  const echoed = reduceTranscript(e, { type: "send-queued", cid: "cb5" })
  assert.equal(echoed, e, "send-queued after echoed is a no-op")
  assert.equal(bubbleOf(echoed, "cb5")?.status, "echoed")

  const unknown = reduceTranscript(e, { type: "send-queued", cid: "nonexistent-cid" })
  assert.equal(unknown, e, "unknown cid leaves state unchanged")
})

test("B-3 bubble chain: queue-sync pending entries also advance sending to awaiting", () => {
  const pending = { id: "q1", segment: "follow_up", source: "web", text: "Queued message", images: [], status: "pending", at: 1, cid: "cb6" }
  let s = reduceTranscript(emptyTranscript(), { type: "echo", text: "Queued message", cid: "cb6" })
  s = reduceTranscript(s, { type: "queue-sync", items: [pending] })
  assert.equal(bubbleOf(s, "cb6")?.status, "awaiting")
  // Settled bubbles never revert to awaiting
  s = reduceTranscript(s, { type: "delivered", cid: "cb6" })
  const again = reduceTranscript(s, { type: "queue-sync", items: [pending] })
  assert.equal(bubbleOf(again, "cb6")?.status, "delivered")
  // Failed queue item marks bubble failed
  let f = reduceTranscript(emptyTranscript(), { type: "echo", text: "Queued message", cid: "cb7" })
  f = reduceTranscript(f, { type: "queue-sync", items: [{ ...pending, id: "q2", cid: "cb7", status: "failed", error: "Injection failed" }] })
  assert.equal(bubbleOf(f, "cb7")?.failed, "Injection failed")
})

test("a full resync preserves only local sends in the same mirror, including attachments and retry choices", () => {
  const images = [{ mimeType: "image/png", data: "dGVzdA==" }]
  const expectedSelection = { model: { provider: "demo", modelId: "mn" } }
  let pending = reduceTranscript(emptyTranscript(), { type: "echo", text: "same", cid: "mine", images, expectedSelection })
  pending = reduceTranscript(pending, { type: "send-queued", cid: "mine" })
  pending = reduceTranscript(pending, { type: "remote", text: "same", cid: "other" })
  const snapshot = { type: "snapshot", messages: [user("same")] }
  const fresh = reduceTranscript(pending, snapshot)
  assert.equal(fresh.items.length, 1)
  const same = reduceTranscript(pending, { ...snapshot, carryLocal: true })
  assert.equal(same.items.length, 2)
  assert.equal(bubbleOf(same, "other"), undefined)
  assert.equal(bubbleOf(same, "mine").status, "awaiting")
  assert.deepEqual(bubbleOf(same, "mine").images, images)
  assert.deepEqual(bubbleOf(same, "mine").expectedSelection, expectedSelection)
  const failed = reduceTranscript(same, { type: "remote-failed", cid: "mine", text: "", error: "not accepted" })
  const lateEcho = { ...user("same"), remote: true, cid: "mine" }
  const next = reduceTranscript(failed, { type: "snapshot", messages: [lateEcho], carryLocal: true })
  assert.equal(next.items.length, 1)
  assert.equal(bubbleOf(next, "mine").failed, "not accepted")
  assert.deepEqual(bubbleOf(next, "mine").images, images)
  const settled = reduceTranscript(pending, { ...snapshot, carryLocal: true, settled: new Set(["mine"]) })
  assert.equal(settled.items.length, 1)
})

test("B-2/B-3 presentation: awaiting is a first-class status displaying 'Queued on device · waiting for pi'", () => {
  const transcript = readFileSync(new URL("../ui/src/relay/transcript.ts", import.meta.url), "utf8")
  assert.match(transcript, /export type SendStatus = "sending" \| "awaiting" \| "echoed" \| "delivered"/, "reducer status union includes awaiting")
  const shared = readFileSync(new URL("../ui/src/components/pi/shared/types.ts", import.meta.url), "utf8")
  assert.match(shared, /export type PiSendStatus = "sending" \| "awaiting" \| "echoed" \| "delivered"/, "presentation status union matches reducer")

  const parts = readFileSync(new URL("../ui/src/components/pi/conversation/PiTurnParts.tsx", import.meta.url), "utf8")
  assert.match(parts, /item\.status === "awaiting"[\s\S]{0,700}Queued on device · waiting for pi/, "shared bubble awaiting copy")
})

test("pending snapshot header waits must detach on arrival, timeout and logout", async () => {
  const { waitForHeader, releaseHeaderWaiters } = await import("../ui/src/relay/roomLifetime.ts")
  const queue = []
  const early = Array.from({ length: 500 }, () => waitForHeader(queue, 30_000))
  assert.equal(queue.length, 500)
  releaseHeaderWaiters(queue)
  await Promise.all(early)
  assert.equal(queue.length, 0)
  await Promise.all(Array.from({ length: 500 }, () => waitForHeader(queue, 1)))
  assert.equal(queue.length, 0)
  releaseHeaderWaiters(queue)
})

test("room metadata and previews keep stable references until their roster changes", async () => {
  const { retainRoomFacts, retainKeys } = await import("../ui/src/relay/roomLifetime.ts")
  const facts = { a: "kept", b: "gone" }
  const previews = new Map(Object.entries(facts))
  const live = new Set(["a", "b"])
  assert.strictEqual(retainRoomFacts(facts, live), facts)
  assert.strictEqual(retainKeys(previews, live), previews)
  live.delete("b")
  assert.deepEqual(retainRoomFacts(facts, live), { a: "kept" })
  assert.deepEqual([...retainKeys(previews, live)], [["a", "kept"]])
  assert.equal(previews.size, 2)
})

test("session traffic: an overdue retry cannot undo a later selection or survive a disconnect", async () => {
  const { createRoomTraffic } = await import("../ui/src/relay/roomTraffic.ts")
  const traffic = createRoomTraffic()
  const frames = []
  const socket = { readyState: 1, send: line => frames.push(JSON.parse(line)) }
  const subscribe = room => traffic.subscribe(socket, { type: "subscribe", room }, () => true)
  subscribe("a")
  assert.equal(traffic.handled(frames[0].id, "rate_limited"), true)
  subscribe("b")
  assert.equal(traffic.handled(frames[0].id, "no_room"), true, "ignore stale refusal")
  assert.equal(traffic.confirmed("a", frames[0].id), false)
  assert.equal(traffic.confirmed("b", frames[1].id), true)
  subscribe("c")
  assert.equal(traffic.handled(frames[2].id, "rate_limited"), true)
  traffic.reset()
  await new Promise(resolve => setTimeout(resolve, 290))
  assert.deepEqual(frames.map(f => f.room), ["a", "b", "c"])
  subscribe("b")
  assert.equal(traffic.handled(frames.at(-1).id, "room_full"), false, "surface terminal error")
  assert.equal(traffic.refused("b"), true, "can retry with a click on the selected room")
  subscribe("b")
  assert.equal(traffic.refused("b"), false)
  assert.equal(traffic.confirmed("b"), true, "older host has no request id")
  assert.equal(traffic.handled("cmd-1", "rate_limited"), false)
})

test("metadata reads are scoped and shared, retries never include a write", async () => {
  const { createRoomTraffic } = await import("../ui/src/relay/roomTraffic.ts")
  const traffic = createRoomTraffic()
  let ops = 0
  const socket = { readyState: 1, send() {} }
  const call = async () => ++ops
  traffic.subscribe(socket, { type: "subscribe", room: "a" }, () => true)
  const stale = traffic.read("get_state", "a", call)
  traffic.subscribe(socket, { type: "subscribe", room: "b" }, () => true)
  await assert.rejects(stale, { code: "canceled" })
  const first = traffic.read("get_git_branch", "b", call)
  const second = traffic.read("get_git_branch", "b", call)
  assert.equal(first, second)
  assert.equal(await first, 1)
  let writes = 0
  const rejected = () => Object.assign(Error("Busy"), { code: "rate_limited" })
  await assert.rejects(traffic.read("set_approval_policy", "b", async () => { writes++; throw rejected() }), { code: "rate_limited" })
  assert.equal(writes, 1)
  let reads = 0
  assert.equal(await traffic.read("get_state", "b", async () => {
    if (!reads++) throw rejected()
    return "confirmed"
  }), "confirmed")
  assert.equal(reads, 2)
})

test("a gap page retires only explicitly confirmed local echoes, even after a template changed the text", () => {
  let base = emptyTranscript()
  for (const cid of ["done", "template", "pending", "review"]) {
    base = reduceTranscript(base, { type: "echo", text: "Repeat", cid })
  }
  base = reduceTranscript(base, { type: "delivered", cid: "done" })
  base = reduceTranscript(base, { type: "send-failed", cid: "review", error: "uncertain", unknown: true, drop: false })
  const page = reduceTranscript(base, {
    type: "append", messages: [user("Repeat"), user("Expanded command")], settled: new Set(["template"]),
  })
  assert.equal(page.items.length, 4)
  assert.equal(bubbleOf(page, "done"), undefined)
  assert.equal(bubbleOf(page, "template"), undefined)
  assert.equal(bubbleOf(page, "pending").status, "sending")
  assert.equal(bubbleOf(page, "review").deliveryUnknown, true)
  assert.equal(page.items.at(-1).text, "Expanded command")
  const unchanged = reduceTranscript(base, { type: "append", messages: [{ role: "assistant", content: "Older reply" }] })
  assert.equal(bubbleOf(unchanged, "done").status, "delivered")
})
