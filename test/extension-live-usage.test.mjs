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
      const second = page({ beforeEntryId: first.oldestEntryId })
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
    assert.throws(() => read({ beforeEntryId: "other" }), error("stale_cursor"))
    const p = page({ head: head(data.slice(5)), limit: 1 })
    assert.equal(p.reachedRoot, true)
    assert.equal(p.oldestEntryId, "e1")
    assert.deepEqual(p.entries.map(x => x.id), ["e1", "e2", "e3", "e4"])
    const msgs = hist.entriesToMessages(p.entries)
    assert.deepEqual(msgs.map(x => x.role), ["assistant", "toolResult"])
    assert.equal(msgs[1].toolCallId, msgs[0].content[0].id)
    const empty = page({ beforeEntryId: "e1" })
    assert.equal(empty.entries.length, 0)
    assert.equal(empty.reachedRoot, true)
    const p2 = page({ beforeEntryId: "e11", limit: 5 })
    assert.deepEqual(hist.entriesToMessages(p2.entries).map(x => x.role),
      ["compactionSummary", "branchSummary", "custom", "bashExecution", "assistant", "toolResult"])
    assert.equal(p2.reachedRoot, false)
    assert.throws(() => read({ beforeEntryId: "e10" }), error("stale_cursor"))
  })

  test("a valid cursor is checked against the new branch even when the prior leaf, record count and cursor remain on disk", t => {
    const data = rows(serial(600))
    const { page, read, indexed, select, counts, bridge } = active(t, data)
    const other = { ...message("assistant", 223, privateMarker), id: "s1", parentId: "e1" }
    indexed.set(other.id, other)
    const first = page({ beforeEntryId: "e580" })
    const before = counts.lookup
    const next = page({ beforeEntryId: first.oldestEntryId })
    assert.ok(counts.lookup - before <= 64)
    assert.equal(next.oldestEntryId, "e460")
    select(other)
    assert.throws(() => read({ beforeEntryId: first.oldestEntryId }), error("stale_cursor"))
    assert.throws(() => read({ beforeEntryId: "e580" }), error("stale_cursor"))
    select(data.at(-1))
    page({ beforeEntryId: first.oldestEntryId })
    const mark = counts.lookup
    bridge.gen++
    page({ beforeEntryId: next.oldestEntryId })
    assert.ok(counts.lookup - mark >= 600, "changes to the bridge generation invalidate weak cursor proofs")
  })

  test("all active history requests are session-bound, exclusive and limited", t => {
    const { read, sm } = active(t, rows(serial(10)))
    for (const change of [
      { limit: 0 }, { limit: 61 }, { limit: "1" }, { limit: 0.5 }, { beforeEntryId: "" },
      { beforeEntryId: "x/x" }, { beforeEntryId: ".." }, { sessionId: "" }, { since: "e3" },
      { head: [{ kind: "user", text: "1" }] }, { view: "other" }, { arbitrary: 1 },
    ]) assert.throws(() => read({ beforeEntryId: "e8", ...change }), error("bad_args"))
    for (const value of [[], [{}], ["bad"], [{ kind: "image", text: "" }], [{ kind: "assistant", text: "a".repeat(81) }],
      [{ kind: "user", text: "a", timestamp: -1 }], [{ kind: "user", text: "a", id: "e8" }],
      Array(11).fill({ kind: "user", text: "b" })]) {
      assert.throws(() => read({ head: value }), error("bad_args"))
    }
    assert.throws(() => read({ beforeEntryId: "e5", sessionId: "other" }), error("session_switched"))
    sm.getSessionId = () => "other"
    assert.throws(() => read({ beforeEntryId: "e5" }), error("session_switched"))
  })

  test("broken and cyclic branch links fail in a finite number of indexed lookups", t => {
    const data = rows(serial(12))
    const { read, counts } = active(t, data)
    data[5].parentId = "e6"
    assert.throws(() => read({ beforeEntryId: "e9" }), error("stale_cursor"))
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
    const { page } = active(t, data)
    const p = page({ beforeEntryId: data.at(-1).id })
    const messages = hist.entriesToMessages(p.entries)
    const first = messages.find(m => m.role === "assistant" && m.timestamp === 10)
    const results = messages.filter(m => m.role === "toolResult")
    assert.equal(results.length, 24)
    assert.deepEqual(results.map(m => m.toolCallId), first.content.map(c => c.id))
    assert.ok(results.every(m => m.truncated && m.content[1].blockIndex === 1 && !!m.content[1].entryId))
    assert.equal(p.reachedRoot, false)
    const next = page({ beforeEntryId: p.oldestEntryId })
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
    const page1 = await readBranchPage(room, items, null, request)
    assert.equal(page1.messages.length, 60)
    assert.equal(page1.cursor.entryId, "e250")
    const page2 = await readBranchPage(room, items, page1.cursor, request)
    assert.equal(page2.cursor.entryId, "e190")
    assert.equal(page2.messages.length, 60)
    select(data[160])
    await assert.rejects(readBranchPage(room, items, page2.cursor, request), error("stale_cursor"))
    assert.equal(requested, 3)
  })
})
