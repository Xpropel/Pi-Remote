import { test, after, describe } from "node:test"
import crypto from "node:crypto"
import assert from "node:assert/strict"
import { setImmediate as turn } from "node:timers/promises"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-usage-"))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
Object.assign(process.env, {
  PI_REMOTE_LOG: path.join(dir, "extension.log"), PI_REMOTE_ATTACH_FILE: path.join(dir, "missing.json"),
  PI_REMOTE_SESSION_ACCESS: "all", PI_CODING_AGENT_DIR: dir,
})
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const usage = (cost = 1) => ({ input: 2, output: 3, cacheRead: 4, cacheWrite: 1, totalTokens: 0, cost: { total: cost } })
const sent = (id, parentId, role, extra) => ({ id, parentId, type: "message", message: { role, content: id, ...extra } })
const expense = (id, parentId) => ({ type: "usage", id, parentId, provider: "local", model: "warm", kind: "cache_warm", usage: usage() })

function fixture(t) {
  const bridge = new ext.Bridge()
  const frames = []
  const rows = [sent("initial", null, "user")]
  const state = { leaf: null, id: "desk-room", path: path.join(dir, "session.jsonl") }
  const reads = { entries: 0, branches: 0, contexts: 0 }
  const manager = {
    getEntries() { reads.entries++; return rows.slice() },
    getEntryCount() { return rows.length },
    getSessionFile() { return state.path },
    getSessionId() { return state.id },
    getLeafEntry() { return state.leaf || rows.at(-1) },
    getBranch() {
      reads.branches++
      const result = []
      for (let row = this.getLeafEntry(); row; row = rows.find(e => e.id === row.parentId)) result.unshift(row)
      return result
    },
  }
  Object.assign(bridge, {
    connected: true, authed: true, roomId: state.id, confirmedRoom: state.id,
    relayAuth: "shared", cwd: dir,
    ctx: {
      sessionManager: manager, model: { id: "model", provider: "demo", contextWindow: 2000 },
      getContextUsage() {
        reads.contexts++
        const contextWindow = this.model.contextWindow
        return { tokens: 500, contextWindow, percent: 50000 / contextWindow, private: "must not appear" }
      },
    },
    ws: { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)) }, close() {} },
  })
  t.after(() => bridge.clearTimers())
  return { bridge, rows, reads, manager, state, frames, updates: () => frames.filter(f => f.type === "usage") }
}

test("live statistics match Pi accounting for physical models, tool results, cache and summaries", async t => {
  const { bridge, rows, state, reads } = fixture(t)
  rows.push(
    sent("answer", "initial", "assistant", {
      content: [{ type: "toolCall" }, { type: "text", text: "content" }], model: "router", responseModel: "served", provider: "demo", usage: usage(2),
    }),
    sent("tool", "answer", "toolResult", { usage: usage(4) }),
    expense("warm", "tool"),
    { type: "branch_summary", id: "summary", parentId: "warm", usage: usage(8) },
    { type: "compaction", id: "compact", parentId: "summary", usage: usage(16) },
    sent("custom", "compact", "custom", { usage: usage(128) }),
  )
  const stats = await bridge.executeCommand("get_session_stats", {})
  assert.equal(stats.sessionId, state.id)
  assert.equal(stats.sessionFile, state.path)
  assert.deepEqual([stats.totalMessages, stats.userMessages, stats.assistantMessages, stats.toolCalls, stats.toolResults], [4, 1, 1, 1, 1])
  assert.deepEqual(stats.tokens, { input: 10, output: 15, cacheRead: 20, cacheWrite: 5, total: 50 })
  assert.equal(stats.cost, 31)
  assert.deepEqual(stats.costByModel, { "demo/served": 2, "Tools/summaries": 28, "local/warm": 1 })
  assert.equal(stats.usageByKind.cache_warm.tokens.total, 10)
  assert.equal(stats.usageByKind.compaction.cost, 16)
  assert.equal(stats.usageByKind.branch_summary.count, 1)
  assert.deepEqual(stats.contextUsage, { tokens: 500, contextWindow: 2000, percent: 25 })
  const official = await bridge.executeCommand("get_context_usage", {})
  assert.deepEqual(official, stats.contextUsage)
  assert.equal(bridge.cmdGetState().messageCount, 4)
  assert.deepEqual(reads, { entries: 1, branches: 0, contexts: 1 })
  stats.tokens.total = 0
  official.percent = 0
  assert.equal(bridge.buildUsage().tokens.total, 50)
  assert.equal(bridge.buildUsage().contextUsage.percent, 25)
})

test("only a confirmed append extends totals, and no prior message is visited on the hot path", t => {
  const { bridge, rows, reads } = fixture(t)
  let count = 0
  const metered = { ...usage(), get input() { count++; return 2 } }
  rows.push(sent("a", "initial", "assistant", { usage: metered }))
  const first = bridge.cmdGetSessionStats()
  assert.equal(first.tokens.total, 10)
  const visits = count
  assert.ok(visits > 0)
  for (let i = 0; i < 50; i++) {
    assert.equal(bridge.cmdGetSessionStats().tokens.total, 10)
    assert.equal(bridge.cmdGetState().messageCount, 2)
  }
  rows.push(expense("b", "a"))
  const next = bridge.cmdGetSessionStats()
  assert.equal(next.tokens.total, 20)
  assert.equal(first.tokens.total, 10)
  assert.equal(count, visits)
  assert.deepEqual(reads, { entries: 2, branches: 0, contexts: 2 })
  // A replacement can reuse ids, row counts, and the same room object.
  rows.splice(0, rows.length, sent("initial", null, "user"), sent("a", "initial", "assistant"), expense("b", "a"))
  assert.equal(bridge.cmdGetSessionStats().tokens.total, 10)
  rows.splice(0, rows.length, expense("first", null), expense("next", "first"), expense("x", "next"), expense("y", "x"))
  assert.equal(bridge.cmdGetSessionStats().tokens.total, 40)
  rows.pop()
  assert.equal(bridge.cmdGetSessionStats().tokens.total, 30)
})

test("a branch switch changes only active counts and context, and a model change invalidates the context window", t => {
  const { bridge, rows, reads, state } = fixture(t)
  rows.push(sent("a", "initial", "assistant", { usage: usage() }), sent("b", "initial", "assistant", { usage: usage() }))
  assert.equal(bridge.cmdGetSessionStats().totalMessages, 3)
  assert.equal(bridge.cmdGetState().messageCount, 2)
  assert.equal(bridge.cmdGetState().messageCount, 2)
  assert.equal(reads.branches, 1)
  state.leaf = rows[0]
  assert.equal(bridge.cmdGetState().messageCount, 1)
  assert.equal(bridge.cmdGetSessionStats().tokens.total, 20)
  assert.equal(reads.contexts, 2)
  bridge.ctx.model.contextWindow = 1000
  assert.deepEqual(bridge.buildUsage().contextUsage, { tokens: 500, percent: 50, contextWindow: 1000 })
  assert.equal(reads.contexts, 3)
  bridge.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 1000, percent: null })
  bridge.gen++
  assert.deepEqual(bridge.cmdGetSessionStats().contextUsage, { tokens: null, contextWindow: 1000, percent: null })
  state.id = "other-room"
  assert.throws(() => bridge.buildUsage(), { code: "session_switched" })
})

test("an unanchored manager is reread and transient context errors do not pin a missing value", t => {
  const { bridge, rows, manager, reads } = fixture(t)
  delete manager.getLeafEntry
  rows.push(expense("a", "initial"))
  const context = bridge.ctx.getContextUsage
  bridge.ctx.getContextUsage = () => { throw new Error("not available") }
  assert.equal(bridge.buildUsage().contextUsage, undefined)
  rows[1].usage.input = 20
  bridge.ctx.getContextUsage = context
  assert.equal(bridge.buildUsage().tokens.total, 28)
  assert.equal(bridge.buildUsage().contextUsage.percent, 25)
  assert.equal(reads.entries, 3)
})

test("kind and model labels are bounded and malformed counters cannot poison subsequent usage", t => {
  const { bridge, rows } = fixture(t)
  const labels = ["constructor", "__proto__", "toString", "https://example.invalid/token?key=private", "different\nprivate"]
  for (let i = 0; i < 300; i++) {
    const name = labels[i] || "source" + i
    rows.push({ ...expense("entry" + i, rows.at(-1).id), kind: name, provider: name, model: name })
  }
  rows.push({ ...expense("broken", rows.at(-1).id), usage: { input: -1, output: Infinity, cacheRead: null, cacheWrite: "6", cost: { total: NaN } } })
  const data = bridge.buildUsage()
  assert.equal(data.tokens.total, 3000)
  assert.equal(data.cost, 300)
  assert.ok(Object.keys(data.usageByKind).length <= 64)
  assert.ok(Object.keys(data.costByModel).length <= 128)
  assert.ok(!Object.hasOwn(data.usageByKind, "__proto__"))
  assert.ok(!JSON.stringify(data).includes("private"))
  assert.equal(Object.values(data.usageByKind).reduce((n, x) => n + x.count, 0), 301)
})

test("live cost breakdowns omit local model paths and credential-shaped labels", t => {
  const { bridge, rows } = fixture(t)
  const labels = ["/private-fixture/model", "C:/private-fixture/model", "~/private-fixture/model", "apiKey:private-fixture"]
  for (const name of labels) {
    rows.push(sent("a" + rows.length, rows.at(-1).id, "assistant", { model: name, provider: name, usage: usage() }))
  }
  rows.push(sent("safe", rows.at(-1).id, "assistant", { model: "vendor/demo:latest", provider: "local", usage: usage() }))
  const report = bridge.buildUsage()
  assert.equal(JSON.stringify(report).includes("private-fixture"), false)
  assert.deepEqual(report.costByModel, { "?/?": labels.length, "local/vendor/demo:latest": 1 })
  assert.equal(report.tokens.total, 10 * (labels.length + 1))
})

test("first synchronization reads the branch once and sends the transcript before calculating context usage", async t => {
  const { bridge, rows, reads, frames, updates } = fixture(t)
  rows.push({ type: "custom", id: "plan", parentId: "initial", customType: "plan-mode",
    data: { todos: [{ step: 1, text: "Plan", completed: true }] } })
  bridge.confirmedRoom = null
  bridge.pushUsage("bind")
  bridge.handle({ type: "room_registered", room: bridge.roomId, msgCount: 0 })
  assert.equal(reads.branches, 1)
  assert.ok(frames.some(f => f.type === "snapshot"))
  assert.ok(frames.some(f => f.event?.type === "task_list_state" && f.event.tasks[0].content === "Plan"))
  assert.equal(reads.entries + reads.contexts, 0)
  assert.equal(updates().length, 0)
  await turn()
  assert.equal(updates().length, 1)
  assert.equal(reads.contexts, 1)
})

test("a changed Pi manager cannot publish the next session to a still-confirmed room", async t => {
  const { bridge, rows, manager, state, reads, frames } = fixture(t)
  const room = bridge.roomId
  const marker = "private-" + crypto.randomUUID()
  // A new hook can replace the active Pi context before session_start
  // binds the new room. The old room still receives late requests.
  state.id = "other-session"
  rows.push(sent(marker, "initial", "assistant", { model: marker, usage: usage() }))
  rows.push({ type: "custom", id: "plan", parentId: marker, customType: "plan-mode",
    data: { todos: [{ step: 1, text: marker, completed: true }] } })
  delete manager.getEntryCount
  bridge.handle({ type: "room_registered", room, msgCount: 0 })
  bridge.handle({ type: "resend_snapshot", room })
  bridge.forward({ type: "message_end", message: rows[1].message })
  bridge.pushUsage()
  await turn()
  assert.equal(JSON.stringify(frames).includes(marker), false)
  assert.equal(frames.some(f => ["snapshot", "usage"].includes(f.type)), false)
  assert.equal(reads.branches + reads.entries + reads.contexts, 0)
  rows.splice(1)
  state.id = room
  bridge.handle({ type: "room_registered", room, msgCount: 0 })
  await turn()
  assert.ok(frames.some(f => f.type === "snapshot" && f.room === room))
  assert.ok(frames.some(f => f.type === "usage" && f.room === room))
})

test("a queued room read rechecks the active Pi session before accessing history", async t => {
  const { bridge, state, frames, rows, reads } = fixture(t)
  const room = bridge.roomId
  bridge.handle({ type: "command", id: "late", command: "get_messages", room, args: {} })
  state.id = "next-room"
  rows.push(sent("new-session-content", "initial", "assistant"))
  await turn()
  const reply = frames.find(f => f.type === "command_result" && f.id === "late")
  assert.equal(reply?.code, "session_switched")
  assert.equal(reads.branches, 0)
  assert.equal(JSON.stringify(frames).includes("new-session-content"), false)
})

test("a real new_session operation preserves its reply but declines reads during the handoff", async t => {
  const { bridge, state, manager, frames, rows } = fixture(t)
  const old = bridge.roomId
  const next = "newly-created"
  const marker = "new-content-" + crypto.randomUUID()
  manager.newSession = () => {
    state.id = next
    state.path = path.join(dir, next + ".jsonl")
    rows.splice(0, rows.length, sent(marker, null, "user"))
    // Pi has switched files while the host is still aligning the model.
    queueMicrotask(() => {
      bridge.handle({ type: "room_registered", room: old, msgCount: 0 })
      bridge.handle({ type: "command", room: old, id: "during", command: "get_entries", args: {} })
    })
    return state.path
  }
  bridge.handle({ type: "command", room: old, id: "switch", command: "new_session", args: {} })
  await bridge.cmdQueue
  await turn()
  assert.equal(bridge.roomId, next)
  const reply = id => frames.find(frame => frame.id === id)
  assert.equal(reply("switch")?.ok, true)
  assert.equal(reply("switch").room, old)
  assert.equal(reply("switch").data.sessionId, next)
  assert.equal(reply("during")?.code, "session_switched")
  assert.equal(JSON.stringify(frames).includes(marker), false)
  bridge.handle({ type: "room_registered", room: next, msgCount: 0 })
  assert.ok(frames.some(frame => frame.room === next && frame.type === "snapshot" && JSON.stringify(frame).includes(marker)))
})

test("returning to the same room cannot revive an earlier queued write or an in-flight read", async t => {
  const { bridge, state, frames } = fixture(t)
  const room = bridge.roomId
  let releaseWrite, releaseRead, writes = 0
  bridge.cmdQueue = new Promise(resolve => { releaseWrite = resolve })
  const started = Promise.withResolvers()
  bridge.executeCommand = name => {
    if (name === "get_messages") {
      started.resolve()
      return new Promise(resolve => { releaseRead = resolve })
    }
    writes++
    return { ok: true }
  }
  const write = id => bridge.handle({ type: "command", room, id, command: "set_session_name", args: { name: "work" } })
  write("queued")
  bridge.handle({ type: "command", id: "reading", room, command: "get_messages", args: {} })
  await started.promise
  for (const id of ["second-room", room]) {
    state.id = id
    bridge.bindSession(bridge.ctx)
    assert.equal(bridge.roomId, id)
  }
  releaseRead({ messages: ["stale history"] })
  releaseWrite()
  await bridge.cmdQueue
  await turn()
  assert.equal(writes, 0)
  const result = id => frames.find(f => f.type === "command_result" && f.id === id)
  assert.equal(result("queued")?.code, "session_switched")
  assert.equal(result("reading")?.code, "session_switched")
  assert.equal(JSON.stringify(frames).includes("stale history"), false)
  write("same-room")
  bridge.bindSession(bridge.ctx)
  await bridge.cmdQueue
  await turn()
  assert.equal(writes, 1)
  assert.equal(result("same-room")?.ok, true)
})

test("a mismatched device or malformed room cannot select the local branch", async t => {
  const { bridge, frames, reads } = fixture(t)
  const room = bridge.roomId
  for (const [i, selector] of [{ room: [room] }, { room: "" }, { room, deviceId: "other-device" }].entries()) {
    bridge.handle({ type: "command", id: "wrong-" + i, ...selector, command: "get_messages", args: {} })
    await turn()
    assert.equal(frames.find(f => f.id === "wrong-" + i)?.code, "session_switched")
  }
  assert.equal(reads.branches, 0)
})

test("a known room cannot fall back to an unidentifiable Pi manager or conflicting IDs", async t => {
  const { bridge, manager, frames, reads } = fixture(t)
  bridge.bindSession(bridge.ctx)
  const room = bridge.roomId
  for (const [i, sm] of [
    { ...manager, getSessionId: undefined },
    { ...manager, sessionId: "other-session" },
    { ...manager, getHeader: () => ({ id: "other-session" }) },
    { ...manager, getSessionId: () => { throw new Error("retired") } },
  ].entries()) {
    bridge.ctx.sessionManager = sm
    bridge.handle({ type: "command", id: "invalid-" + i, room, command: "get_messages", args: {} })
    await turn()
    assert.equal(frames.find(f => f.id === "invalid-" + i)?.code, "session_switched")
  }
  assert.equal(reads.branches, 0)
})

test("a device selector is checked again after a command waited in the queue", async t => {
  const { bridge, frames } = fixture(t)
  const previous = process.env.PI_REMOTE_DEVICE_ID
  t.after(() => {
    if (previous === undefined) delete process.env.PI_REMOTE_DEVICE_ID
    else process.env.PI_REMOTE_DEVICE_ID = previous
  })
  process.env.PI_REMOTE_DEVICE_ID = "office"
  let calls = 0
  bridge.executeCommand = () => { calls++ }
  bridge.handle({ type: "command", id: "queued", command: "set_session_name", room: bridge.roomId,
    deviceId: "office", args: { name: "old room" } })
  process.env.PI_REMOTE_DEVICE_ID = "home"
  await bridge.cmdQueue
  await turn()
  assert.equal(calls, 0)
  assert.equal(frames.find(f => f.id === "queued")?.code, "session_switched")
})

test("message_end and settle share one post-persistence update without broadcasting stale token totals", async t => {
  const { bridge, rows, reads, updates } = fixture(t)
  const entry = sent("a", "initial", "assistant", { usage: usage() })
  bridge.forward({ type: "message_end", message: entry.message })
  assert.equal(reads.entries, 0)
  assert.equal(updates().length, 0)
  rows.push(entry)
  bridge.pushUsage("settled")
  await turn()
  assert.equal(updates().length, 1)
  assert.equal(updates()[0].usage.tokens.total, 10)
  bridge.pushUsage("same")
  await turn()
  assert.equal(updates().length, 1)
  assert.equal(reads.entries, 1)
  rows.push(expense("next", "a"))
  bridge.pushUsage()
  bridge.ws = { ...bridge.ws }
  await turn()
  assert.equal(updates().length, 1)
  bridge.pushUsage()
  bridge.clearTimers()
  await turn()
  assert.equal(updates().length, 1)
})

test("a suppressed or rejected usage update can still be delivered when the same connection becomes ready", async t => {
  const { bridge, updates, rows } = fixture(t)
  rows.push(expense("a", "initial"))
  bridge.authed = false
  bridge.pushUsage()
  await turn()
  assert.equal(updates().length, 0)
  bridge.authed = true
  const send = bridge.send.bind(bridge)
  bridge.send = () => false
  bridge.pushUsage()
  await turn()
  bridge.send = send
  bridge.pushUsage()
  await turn()
  assert.equal(updates().length, 1)
})


describe("Current branch history pages", async () => {
  const tr = await jiti.import(new URL("../ui/src/relay/transcript.ts", import.meta.url).pathname)
  const hist = await jiti.import(new URL("../ui/src/relay/history.ts", import.meta.url).pathname)
  const privateMarker = "hidden_" + crypto.randomUUID()
  const room = "desk-room"
  const id = i => "e" + i
  const message = (role, timestamp, text, extra = {}) => ({
    type: "message", message: { role, timestamp, content: [{ type: "text", text }], ...extra },
  })
  const serial = (count, text = i => "line " + i) => Array.from({ length: count }, (_, i) =>
    message(i % 2 ? "assistant" : "user", 1730000000000 + i, text(i)))
  const rows = list => list.map((e, i) => ({ id: id(i), parentId: i ? id(i - 1) : null, ...e }))

  function active(t, rows, options = {}) {
    const bridge = new ext.Bridge()
    t.after(() => bridge.clearTimers())
    const indexed = new Map(rows.map(e => [e.id, e]))
    let leaf = rows.at(-1)
    const counts = { branch: 0, lookup: 0, all: 0 }
    const sm = {
      getLeafEntry: () => leaf,
      getLeafId: () => leaf?.id || null,
      getEntryCount: () => indexed.size,
      getEntry(i) { counts.lookup++; return indexed.get(i) },
      getBranch() {
        counts.branch++
        assert.ok(options.flat, "indexed manager must not allocate the branch")
        return rows
      },
      getEntries() { counts.all++; throw Error("must not load the raw entry log") },
      getSessionId: () => room,
      getCwd: () => dir,
    }
    if (options.flat) delete sm.getEntryCount
    Object.assign(bridge, {
      roomId: room, confirmedRoom: room, connected: true, authed: true, cwd: dir,
      ctx: { cwd: dir, sessionManager: sm }, relayAuth: "shared",
    })
    const read = args => bridge.cmdGetEntries({ view: "history", limit: 60, sessionId: room, ...args })
    const page = args => {
      const result = read(args)
      assert.equal(result.view, "history")
      assert.equal(result.sessionId, room)
      assert.match(result.branchRevision, /^[0-9a-f]{32}$/)
      assert.equal(result.limited, !result.reachedRoot)
      assert.ok(!JSON.stringify(result).includes(privateMarker), "side branches and private entries were not exposed")
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4 * 1024 * 1024)
      const entries = result.entries
      assert.equal(result.oldestEntryId, entries[0]?.id ?? null)
      if (entries.length) {
        assert.equal(entries.at(-1).id, result.anchorParentId)
        assert.equal(entries[0].type, "message")
        for (let i = 1; i < entries.length; i++) assert.equal(entries[i].parentId, entries[i - 1].id)
      } else assert.equal(result.reachedRoot, true)
      for (const e of entries) {
        assert.ok(e.type === "message" || e.type === "meta")
        if (e.type === "meta") assert.deepEqual(Object.keys(e).sort(), ["id", "parentId", "type"])
      }
      assert.equal(counts.all, 0)
      return result
    }
    return { read, page, bridge, indexed, counts, sm, select: value => { leaf = value } }
  }

  function head(rows) {
    const messages = ext.mirrorMessages(rows)
    const { items } = tr.reduceTranscript(tr.emptyTranscript(), { type: "snapshot", messages })
    return items.filter(e => !e.live && e.echo === undefined && !e.key.startsWith("t")).slice(0, 10).map(e => ({
      ...hist.itemFingerprint(e), ...(e.timestamp && { timestamp: e.timestamp }),
    }))
  }
  const error = code => e => e.code === code

  for (const flat of [false, true]) {
    test((flat ? "branch array" : "indexed manager") + " reconstructs the exact earliest timestamp among repeated text", t => {
      const data = rows(serial(2400, () => "same"))
      const { page, read, counts } = active(t, data, { flat })
      const hint = head(data.slice(841, 851))
      const first = page({ head: hint })
      assert.equal(first.beforeEntryId, "e841")
      assert.equal(first.oldestEntryId, "e781")
      assert.equal(first.entries.length, 60)
      const before = counts.lookup
      const second = page({ beforeEntryId: first.oldestEntryId, branchRevision: first.branchRevision })
      assert.equal(second.oldestEntryId, "e721")
      assert.equal(second.entries.at(-1).id, first.entries[0].parentId)
      if (!flat) assert.ok(counts.lookup - before <= 64)
      const wrong = hint.map(h => ({ ...h }))
      wrong[2].timestamp++
      assert.throws(() => read({ head: wrong }), error("stale_cursor"))
      assert.throws(() => read({ head: hint.map(({ kind, text }) => ({ kind, text })) }), error("stale_cursor"))
    })
  }

  test("unseen siblings, hidden custom rows, model records and compactions never leak into the branch page", t => {
    const data = rows([
      { type: "model_change", details: privateMarker },
      message("assistant", 9, "write", { content: [{ type: "toolCall", id: "call", name: "write", arguments: { a: 1 } }] }),
      { type: "custom", data: privateMarker },
      message("toolResult", 10, "result", { toolCallId: "call", toolName: "write" }),
      { type: "custom_message", customType: "private", display: false, content: privateMarker },
      { type: "compaction", summary: "summary", timestamp: new Date(1000).toISOString(), details: privateMarker },
      { type: "branch_summary", summary: "branch", timestamp: 1001 },
      { type: "custom_message", customType: "info", display: true, content: "hello", timestamp: 1002 },
      message("bashExecution", 1003, "", { command: "echo", output: "result" }),
      message("assistant", 1004, "", { content: [{ type: "thinking", thinking: "step" },
        { type: "toolCall", name: "read", id: "read-1", arguments: {} }] }),
      message("toolResult", 1005, "result", { toolName: "read", toolCallId: "read-1" }),
      message("user", 1006, "next"),
    ])
    const { page, indexed, read } = active(t, data)
    indexed.set("other", { id: "other", parentId: "e1", ...message("user", 99, privateMarker) })
    const p = page({ head: head(data.slice(5)), limit: 1 })
    const { branchRevision } = p
    assert.throws(() => read({ beforeEntryId: "other", branchRevision }), error("stale_cursor"))
    assert.equal(p.reachedRoot, true)
    assert.equal(p.oldestEntryId, "e1")
    assert.deepEqual(p.entries.map(x => x.id), ["e1", "e2", "e3", "e4"])
    const msgs = hist.entriesToMessages(p.entries)
    assert.deepEqual(msgs.map(x => x.role), ["assistant", "toolResult"])
    assert.equal(msgs[1].toolCallId, msgs[0].content[0].id)
    const empty = page({ beforeEntryId: "e1", branchRevision })
    assert.equal(empty.entries.length, 0)
    assert.equal(empty.reachedRoot, true)
    const p2 = page({ beforeEntryId: "e11", branchRevision, limit: 5 })
    assert.deepEqual(hist.entriesToMessages(p2.entries).map(x => x.role),
      ["compactionSummary", "branchSummary", "custom", "bashExecution", "assistant", "toolResult"])
    assert.equal(p2.reachedRoot, false)
    assert.throws(() => read({ beforeEntryId: "e10", branchRevision }), error("stale_cursor"))
  })

  test("a valid cursor is checked against the new branch even when the prior leaf, record count and cursor remain on disk", t => {
    const data = rows(serial(600))
    const { page, read, indexed, select, counts, bridge } = active(t, data)
    const other = { ...message("assistant", 223, privateMarker), id: "s1", parentId: "e1" }
    indexed.set(other.id, other)
    const first = page({ head: head(data.slice(580)) })
    const before = counts.lookup
    const next = page({ beforeEntryId: first.oldestEntryId, branchRevision: first.branchRevision })
    assert.ok(counts.lookup - before <= 64)
    assert.equal(next.oldestEntryId, "e460")
    select(other)
    const old = { beforeEntryId: first.oldestEntryId, branchRevision: first.branchRevision }
    assert.throws(() => read(old), error("stale_cursor"))
    assert.throws(() => read({ beforeEntryId: "e580", branchRevision: first.branchRevision }), error("stale_cursor"))
    select(data.at(-1))
    assert.throws(() => read(old), error("stale_cursor"), "returning to a prior leaf cannot revive an old cursor")
    const fresh = page({ head: head(data.slice(520)) })
    assert.notEqual(fresh.branchRevision, next.branchRevision)
    bridge.gen++
    assert.throws(() => read({ beforeEntryId: fresh.oldestEntryId, branchRevision: fresh.branchRevision }), error("stale_cursor"))
    const mark = counts.lookup
    page({ head: head(data.slice(460)) })
    assert.ok(counts.lookup - mark >= 600, "changes to the bridge generation invalidate weak cursor proofs")
  })

  test("all active history requests are session-bound, exclusive and limited", t => {
    const data = rows(serial(10))
    const { read, sm } = active(t, data)
    const { branchRevision } = read({ head: head(data.slice(8)) })
    for (const change of [
      { limit: 0 }, { limit: 61 }, { limit: "1" }, { limit: 0.5 }, { beforeEntryId: "" },
      { beforeEntryId: "x/x" }, { beforeEntryId: ".." }, { sessionId: "" }, { since: "e3" },
      { head: [{ kind: "user", text: "1" }] }, { view: "other" }, { arbitrary: 1 },
      { branchRevision: undefined }, { branchRevision: "invalid" }, { branchRevision: 1 },
    ]) assert.throws(() => read({ beforeEntryId: "e8", branchRevision, ...change }), error("bad_args"))
    for (const value of [[], [{}], ["bad"], [{ kind: "image", text: "" }], [{ kind: "assistant", text: "a".repeat(81) }],
      [{ kind: "user", text: "a", timestamp: -1 }], [{ kind: "user", text: "a", id: "e8" }],
      Array(11).fill({ kind: "user", text: "b" })]) {
      assert.throws(() => read({ head: value }), error("bad_args"))
    }
    assert.throws(() => read({ beforeEntryId: "e5", sessionId: "other", branchRevision }), error("session_switched"))
    sm.getSessionId = () => "other"
    assert.throws(() => read({ beforeEntryId: "e5", branchRevision }), error("session_switched"))
  })

  test("broken and cyclic branch links fail in a finite number of indexed lookups", t => {
    const data = rows(serial(12))
    const { read, counts } = active(t, data)
    const { branchRevision } = read({ head: head(data.slice(8)) })
    counts.lookup = 0
    data[5].parentId = "e6"
    assert.throws(() => read({ beforeEntryId: "e9", branchRevision }), error("stale_cursor"))
    assert.ok(counts.lookup <= data.length)
    data[5].parentId = "missing"
    assert.throws(() => read({ head: head(data.slice(8)) }), error("stale_cursor"))
  })

  test("byte-limited pages retain tool groups, image positions, exact seams and a resumable cursor", t => {
    const text = "x".repeat(320 * 1024)
    const data = rows([
      ...serial(8, () => text),
      message("assistant", 10, "", { content: Array.from({ length: 24 }, (_, i) =>
        ({ type: "toolCall", id: "c" + i, name: "test", arguments: { index: i } })) }),
      ...Array.from({ length: 24 }, (_, i) => message("toolResult", 20 + i, "", {
        content: [{ type: "text", text }, { type: "image", mimeType: "image/png", data: "abcd" }],
        toolName: "test", toolCallId: "c" + i,
      })),
      message("user", 100, "cursor"),
    ])
    const { read, page } = active(t, data)
    const p = page({ head: head(data.slice(-1)) })
    const messages = hist.entriesToMessages(p.entries)
    const first = messages.find(m => m.role === "assistant" && m.timestamp === 10)
    const results = messages.filter(m => m.role === "toolResult")
    assert.equal(results.length, 24)
    assert.deepEqual(results.map(m => m.toolCallId), first.content.map(c => c.id))
    assert.ok(results.every(m => m.truncated && m.content[1].blockIndex === 1 && !!m.content[1].entryId))
    assert.equal(p.reachedRoot, false)
    const next = page({ beforeEntryId: p.oldestEntryId, branchRevision: p.branchRevision })
    let afterEntryId = p.entries[0].parentId
    const seen = []
    for (let step = 0; step < 8 && afterEntryId !== p.anchorParentId; step++) {
      const forwards = read({ view: "newer", afterEntryId, branchRevision: p.branchRevision, limit: 1 })
      assert.equal(forwards.entries[0].parentId, afterEntryId)
      assert.equal(forwards.entries.at(-1).id, forwards.newestEntryId)
      assert.equal(forwards.limited, true)
      assert.ok(Buffer.byteLength(JSON.stringify(forwards)) < 4 * 1024 * 1024)
      seen.push(...forwards.entries.map(e => e.id))
      afterEntryId = forwards.newestEntryId
    }
    assert.deepEqual(seen, p.entries.map(e => e.id))
    assert.equal(next.entries.at(-1).id, p.entries[0].parentId)
    assert.ok(next.entries.length < 8)
    assert.equal(data[9].message.content[0].text.length, text.length)
    assert.equal(data[9].message.content[1].entryId, undefined)
  })

  test("the viewer and the extension agree on the visible boundary, payload size and session identity", async t => {
    const { readBranchPage } = await jiti.import(new URL("../ui/src/relay/branchPages.ts", import.meta.url).pathname)
    const data = rows(serial(500, () => "Same repeated question"))
    const { read, select } = active(t, data)
    let requested = 0
    const request = async (name, args) => {
      requested++
      assert.equal(name, "get_entries")
      return read(args)
    }
    const items = tr.reduceTranscript(tr.emptyTranscript(), { type: "snapshot", messages: ext.mirrorMessages(data.slice(310)) }).items
    const page1 = await readBranchPage(room, { view: "history", items }, request)
    const { branchRevision } = page1
    assert.equal(page1.messages.length, 60)
    assert.equal(page1.entries[0].id, "e250")
    const page2 = await readBranchPage(room, { view: "history", items, edge: page1.entries[0], branchRevision }, request)
    assert.equal(page2.entries[0].id, "e190")
    assert.equal(page2.messages.length, 60)
    const next = { view: "newer", items, edge: page2.entries.at(-1), branchRevision }
    const restored = await readBranchPage(room, next, request)
    assert.deepEqual(restored.messages, page1.messages)
    assert.deepEqual(restored.entries, page1.entries)
    select(data[160])
    await assert.rejects(readBranchPage(room, next, request), error("stale_cursor"))
    assert.equal(requested, 4)
  })

  for (const flat of [false, true]) {
    test((flat ? "branch array" : "indexed manager") + " pages forward from a visible tail without including its hidden tool links twice", async t => {
      const { readBranchPage, branchItems } = await jiti.import(new URL("../ui/src/relay/branchPages.ts", import.meta.url).pathname)
      const data = rows([
        { type: "model_change", details: privateMarker },
        message("user", 100, "make a file"),
        message("assistant", 101, "", { content: [{ type: "toolCall", name: "write", id: "first", arguments: {} }] }),
        { type: "custom", data: privateMarker },
        message("toolResult", 102, "written", { toolName: "write", toolCallId: "first" }),
        { type: "custom_message", display: false, customType: "private", content: privateMarker },
        message("user", 103, "read it"),
        message("assistant", 104, "", { content: [{ type: "toolCall", name: "read", id: "second", arguments: {} }] }),
        message("toolResult", 105, "present", { toolName: "read", toolCallId: "second" }),
        { type: "custom", data: privateMarker },
        { type: "branch_summary", summary: "completed", timestamp: 106 },
      ])
      const { read, counts } = active(t, data, { flat })
      const messages = ext.mirrorMessages(data.slice(0, 5))
      const items = tr.reduceTranscript(tr.emptyTranscript(), { type: "snapshot", messages }).items
      const testRun = async (_, params) => {
        const value = read({ ...params, limit: 1 })
        assert.ok(!JSON.stringify(value).includes(privateMarker))
        assert.equal(value.limited, !value.reachedLeaf)
        assert.equal(value.leafId, "e10")
        if (value.entries.length) {
          assert.equal(value.entries[0].parentId, value.afterEntryId)
          assert.equal(value.entries.at(-1).id, value.newestEntryId)
        }
        return value
      }
      const start = await readBranchPage(room, { view: "newer", items }, testRun)
      const { branchRevision } = start
      assert.deepEqual(start.entries, [{ id: "e6", last: "e6", parentId: "e5" }])
      assert.equal(start.messages.length, 1)
      const page = async prior => readBranchPage(room, { view: "newer", items: [], edge: prior.entries.at(-1), branchRevision }, testRun)
      const next = await page(start)
      assert.deepEqual(next.entries, [{ id: "e7", last: "e9", parentId: "e6" }])
      assert.deepEqual(next.messages.map(m => m.role), ["assistant", "toolResult"])
      assert.equal(branchItems(next).length, 1)
      const end = await page(next)
      assert.equal(end.reached, true)
      assert.deepEqual(end.entries, [{ id: "e10", last: "e10", parentId: "e9" }])
      const empty = await page(end)
      assert.equal(empty.reached, true)
      assert.deepEqual(empty.entries, [])
      assert.equal(counts.all, 0)
      if (!flat) assert.equal(counts.branch, 0)
    })
  }

  test("a read cursor survives strictly ordered appends, including tool-only additions at the former live edge", async t => {
    const { readBranchPage } = await jiti.import(new URL("../ui/src/relay/branchPages.ts", import.meta.url).pathname)
    const data = rows([
      message("user", 100, "request"),
      message("assistant", 101, "", { content: [{ type: "toolCall", name: "write", id: "future", arguments: {} }] }),
      { type: "label", label: privateMarker },
      message("toolResult", 102, "done", { toolName: "write", toolCallId: "future" }),
      { type: "custom", data: privateMarker },
      message("user", 103, "next"),
    ])
    const { bridge, read, select, indexed, sm } = active(t, data.slice(0, 2))
    const page = input => readBranchPage(room, { view: "newer", items: [], ...input }, async (_, params) => read(params))
    const items = tr.reduceTranscript(tr.emptyTranscript(), { type: "snapshot", messages: ext.mirrorMessages(data.slice(0, 1)) }).items
    const first = await page({ items })
    const { branchRevision } = first
    assert.equal(first.reached, true)
    assert.equal(first.entries[0].id, "e1")
    const proof = ext.activeBranchProof(bridge, sm)
    const add = e => { indexed.set(e.id, e); select(e) }
    add(data[2]); add(data[3]); add(data[4])
    const resumed = await page({ edge: first.entries.at(-1), branchRevision })
    assert.equal(resumed.reached, true)
    assert.equal(resumed.entries.length, 0)
    assert.equal(resumed.continuedThrough, "e4")
    assert.equal(resumed.continuation[0].toolCallId, "future")
    assert.notEqual(proof, ext.activeBranchProof(bridge, sm), "a previous write revision must not be revived")
    add(data[5])
    const newest = await page({ edge: { ...first.entries[0], last: "e4" }, branchRevision })
    assert.deepEqual(newest.entries, [{ id: "e5", last: "e5", parentId: "e4" }])
    assert.equal(newest.continuation.length, 0)
    const earlier = read({ beforeEntryId: "e5", branchRevision })
    assert.deepEqual(earlier.entries.map(e => e.id), ["e0", "e1", "e2", "e3", "e4"])
  })

  test("new registrations and permission or session identities retire both directions of read cursors", t => {
    for (const lose of ["registration", "socket", "access", "account", "device", "key", "auth", "generation", "manager", "leaf"]) {
      const data = rows(serial(12, () => "the same"))
      const { bridge, read, sm, select } = active(t, data)
      bridge.ws = { readyState: 1, bufferedAmount: 0, send() {} }
      const headHint = head(data.slice(5, 9))
      const { branchRevision } = read({ head: headHint })
      const newer = { view: "newer", branchRevision, afterEntryId: "e1" }
      bridge.requestSync("ordinary probe")
      assert.equal(read(newer).entries[0].id, "e2")
      if (lose === "registration") bridge.requestSync("rebind", true)
      if (lose === "socket") bridge.ws = { ...bridge.ws }
      if (lose === "access") bridge.shareGeneration = 12
      if (lose === "account") bridge.keyState = { accountId: "other" }
      if (lose === "device") bridge.deviceKey = { deviceId: "other" }
      if (lose === "key") bridge.ackReportedFp = "other"
      if (lose === "auth") bridge.relayAuth = "key"
      if (lose === "generation") bridge.gen++
      if (lose === "manager") bridge.ctx.sessionManager = { ...sm }
      if (lose === "leaf") select(data[9])
      assert.throws(() => read(newer), error("stale_cursor"), lose)
      assert.throws(() => read({ head: headHint, branchRevision }), error("stale_cursor"), lose)
      assert.throws(() => read({ view: "newer", tail: headHint, branchRevision }), error("stale_cursor"), lose)
      assert.throws(() => read({ beforeEntryId: "e2", branchRevision }), error("stale_cursor"), lose)
    }
  })

  test("newer page arguments cannot expose side branches, missing anchors, queued rows or raw entry fallback", t => {
    const data = rows(serial(20, () => "repeated"))
    const { read, indexed, bridge, sm } = active(t, data)
    indexed.set("s1", { id: "s1", parentId: "e13", ...message("user", 46, privateMarker) })
    const tail = head(data.slice(3, 9))
    const { branchRevision, afterEntryId } = read({ view: "newer", tail })
    assert.equal(afterEntryId, "e8")
    const position = { view: "newer", afterEntryId, branchRevision }
    for (const invalid of [
      { beforeEntryId: "e1" }, { afterEntryId: "" }, { afterEntryId: ".." }, { afterEntryId: "a/b" },
      { head: tail }, { tail }, { since: "e3" }, { branchRevision: "0" }, { branchRevision: undefined },
      { limit: 61 }, { limit: 0 }, { limit: 1.5 }, { limit: true }, { view: "history" },
    ]) assert.throws(() => read({ ...position, ...invalid }), error("bad_args"))
    for (const invalid of [{ branchRevision }, { afterEntryId }, { tail }]) {
      assert.throws(() => bridge.cmdGetEntries(invalid), error("bad_args"))
    }
    for (const missing of ["s1", "missing"]) {
      assert.throws(() => read({ ...position, afterEntryId: missing }), error("stale_cursor"))
    }
    assert.throws(() => read({ view: "newer", tail: tail.map(({ kind, text }) => ({ kind, text })) }), error("stale_cursor"))
    assert.throws(() => read({ ...position, sessionId: "other" }), error("session_switched"))
    sm.getSessionId = () => "other"
    assert.throws(() => read(position), error("session_switched"))
  })
})
