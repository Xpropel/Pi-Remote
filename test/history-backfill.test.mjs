// Exercise the actual v5 Pi branch reader and the browser reducer together.
// Synthetic in-memory Pi entries. No application, model or network needed.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { createJiti } from "jiti"
import { anchorHints, readBranchPage } from "../ui/src/relay/branchPages.ts"
import { entriesToMessages, itemFingerprint } from "../ui/src/relay/history.ts"
import { backfillInfoOf, emptyTranscript, reduceTranscript, TRANSCRIPT_MAX_ITEMS } from "../ui/src/relay/transcript.ts"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-client-"))
after(() => fs.rmSync(dir, { recursive: true, force: true }))
Object.assign(process.env, {
  PI_REMOTE_LOG: path.join(dir, "fixture.log"), PI_REMOTE_ATTACH_FILE: path.join(dir, "none.json"),
  PI_REMOTE_SESSION_ACCESS: "all", PI_CODING_AGENT_DIR: dir,
})
const jiti = createJiti(import.meta.url, { interopDefault: false })
const { readBranchHistory } = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const sessionId = "notes"
function reader(entries) {
  const byId = new Map(entries.map(row => [row.id, row]))
  let leaf = entries.at(-1)
  const calls = []
  const sessionManager = {
    getSessionId: () => sessionId, getCwd: () => dir,
    getEntry: id => byId.get(id), getEntryCount: () => entries.length, getLeafEntry: () => leaf,
    getEntries() { assert.fail("A history read must not request the whole tree") },
  }
  const bridge = { roomId: sessionId, cwd: dir, platform: "linux", ctx: { cwd: dir, sessionManager } }
  const run = async (name, params) => {
    assert.equal(name, "get_entries")
    calls.push(params)
    return JSON.parse(JSON.stringify(readBranchHistory(bridge, params)))
  }
  return {
    read: (items, cursor = null) => readBranchPage(sessionId, items, cursor, run),
    select: id => { leaf = byId.get(id) },
    calls,
  }
}
const snapshot = entries => reduceTranscript(emptyTranscript(), { type: "snapshot", messages: entriesToMessages(entries) })

/* ---------------- fixtures: branch with a side fork ----------------
 * e1 user -> e2 assistant(+tool) -> e3 toolResult -> e4 assistant -> e5 user
 *   |- s1 user (side branch, parentId=e5, not on active branch)
 *   '- e6 assistant -> e7 user -> e8 assistant (leaf)
 */
let ts = 1700000000000
const stamp = () => (ts += 1000)
const user = (id, parentId, text) => ({
  id, parentId, type: "message", timestamp: stamp(),
  message: { role: "user", content: [{ type: "text", text }], timestamp: ts },
})
const assistant = (id, parentId, text, tools = []) => ({
  id, parentId, type: "message", timestamp: stamp(),
  message: {
    role: "assistant",
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...tools.map((name, i) => ({ type: "toolCall", id: `${id}-tool${i}`, name, arguments: {} })),
    ],
    timestamp: ts,
  },
})
const toolResult = (id, parentId, toolCallId, text) => ({
  id, parentId, type: "message", timestamp: stamp(),
  message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], timestamp: ts },
})

const e1 = user("e1", null, "Q1: What is the project structure?")
const e2 = assistant("e2", "e1", "Let me inspect the directory", ["bash"])
const e3 = toolResult("e3", "e2", "e2-tool0", "README.md src/")
const e4 = assistant("e4", "e3", "Project structure shown above")
const e5 = user("e5", "e4", "Q2: How do I start it?")
const s1 = user("s1", "e5", "Side-branch question")
const e6 = assistant("e6", "e5", "Start command is npm run dev")
const e7 = user("e7", "e6", "Q3: How do I deploy it?")
const e8 = assistant("e8", "e7", "Deploy runs via script")
const ALL = [e1, e2, e3, e4, e5, s1, e6, e7, e8]

const itemText = (item) =>
  item.kind === "user" || item.kind === "summary" || item.kind === "custom"
    ? item.text
    : item.kind === "bash"
      ? item.command
      : item.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("")

test("the real Pi reader and viewer agree on custom messages, summaries and hidden metadata", async () => {
  const entries = [
    { id: "c1", parentId: null, type: "custom_message", customType: "remote-bash", content: [{ type: "text", text: "file list" }], timestamp: 1000 },
    { id: "c2", parentId: "c1", type: "compaction", summary: "Compact", tokensBefore: 1234, timestamp: 2000 },
    { id: "c3", parentId: "c2", type: "branch_summary", summary: "Branch", timestamp: 3000 },
    { id: "c4", parentId: "c3", type: "message", message: { role: "system", content: "hidden" } },
    { id: "c5", parentId: "c4", type: "custom_message", display: false, content: "not displayed" },
    { id: "c6", parentId: "c5", type: "thinking_level_change", thinkingLevel: "high" },
    user("c7", "c6", "Current"),
  ]
  const host = reader(entries)
  const { messages, cursor } = await host.read(snapshot(entries.slice(-1)).items)
  assert.equal(cursor, null)
  assert.deepEqual(messages.map(m => m.role), ["custom", "compactionSummary", "branchSummary"])
  assert.equal(messages[0].customType, "remote-bash")
  assert.equal(messages[1].tokensBefore, 1234)
  const view = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  assert.deepEqual(anchorHints(view.items).map(h => h.timestamp), [1000, 2000, 3000])
  assert.deepEqual((await host.read(view.items)).messages, [])
})

test("a side branch added to the log cannot enter an earlier page", async () => {
  const host = reader(ALL)
  const page = await host.read(snapshot([e6, e7, e8]).items)
  assert.equal(page.messages.length, 5)
  assert.deepEqual(page.messages, entriesToMessages([e1, e2, e3, e4, e5]))
  assert.equal(page.cursor, null)
  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.calls[0].head.map(item => item.timestamp), [e6, e7, e8].map(entry => entry.message.timestamp))
  await assert.rejects(host.read(snapshot([s1]).items), { code: "stale_cursor" })
  assert.equal(host.calls.length, 2)
})

test("a missing message is never replaced with the nearest text match", async () => {
  const host = reader(ALL)
  const edited = { ...e5, message: { ...e5.message, content: "changed" } }
  await assert.rejects(host.read(snapshot([edited]).items), { code: "stale_cursor" })
  const otherTime = { ...e5, message: { ...e5.message, timestamp: e5.timestamp + 1 } }
  await assert.rejects(host.read(snapshot([otherTime]).items), { code: "stale_cursor" })
  assert.equal(host.calls.length, 2)
})

test("identical answers select the right position and a branch switch expires that position", async () => {
  const rows = Array.from({ length: 180 }, (_, i) => user("p" + i, i ? "p" + (i - 1) : null, "repeat"))
  const side = user("side", "p4", "Other path")
  const host = reader([side, ...rows])
  const selected = snapshot(rows.slice(112))
  const first = await host.read(selected.items)
  assert.deepEqual(first.cursor, { entryId: "p52", parentId: "p51" })
  assert.deepEqual(first.messages, entriesToMessages(rows.slice(52,112)))
  host.select("side")
  await assert.rejects(host.read(selected.items, first.cursor), { code: "stale_cursor" })
  assert.deepEqual(host.calls[1], { view: "history", sessionId, limit: 60, beforeEntryId: "p52" })
  host.select("p179")
  const last = await host.read(selected.items, first.cursor)
  assert.deepEqual(last.messages, entriesToMessages(rows.slice(0,52)))
  assert.equal(last.cursor, null)
})

test("repeated text without timestamps needs an unambiguous match", async () => {
  const rows = Array.from({ length: 90 }, (_, i) => user("p" + i, i ? "p" + (i - 1) : null, "same"))
  const host = reader(rows)
  const ambiguous = snapshot(rows.slice(-5)).items.map(({ timestamp, ...item }) => item)
  await assert.rejects(host.read(ambiguous), { code: "stale_cursor" })
  assert.equal(host.calls.length, 1)
})

test("a tool group never splits across the count boundary", async () => {
  const tail = Array.from({ length: 60 }, (_, i) => user("later" + i, i ? "later" + (i - 1) : "e3", "next " + i))
  const host = reader([e1, e2, e3, ...tail])
  const first = await host.read(snapshot(tail.slice(-1)).items)
  assert.equal(first.messages.length, 61)
  assert.equal(first.messages[1].toolCallId, first.messages[0].content[1].id)
  assert.deepEqual(first.cursor, { entryId: "e2", parentId: "e1" })
  const last = await host.read([], first.cursor)
  assert.deepEqual(last.messages, [e1.message])
  assert.equal(last.cursor, null)
})

test("prefix normalization matches the host at word, Unicode and tool boundaries", () => {
  for (const text of ["a", "  one\n  two ", " ".repeat(1000), "word ".repeat(3000), "x".repeat(79) + "🙂", "x".repeat(80) + "  c"]) {
    const item = { kind: "assistant", blocks: [{kind:"text", text}, { kind: "tool", name: "read" }] }
    assert.equal(itemFingerprint(item).text, (text + "\u0001read").replace(/\s+/g, " ").trim().slice(0,80))
  }
})

test("prepend reducer: prepends older pages matching full snapshot order and attaches tool results", async () => {
  const host = reader(ALL)
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: heldMessages })
  const page1 = await host.read(state.items)
  state = reduceTranscript(state, { type: "prepend", messages: page1.messages })
  assert.deepEqual(state.items.map(itemText), [
    "Q1: What is the project structure?",
    "Let me inspect the directory",
    "Project structure shown above",
    "Q2: How do I start it?",
    "Start command is npm run dev",
    "Q3: How do I deploy it?",
    "Deploy runs via script",
  ])
  const toolItem = state.items.find((item) => item.kind === "assistant" && itemText(item) === "Let me inspect the directory")
  const toolBlock = toolItem.blocks.find((b) => b.kind === "tool")
  assert.ok(toolBlock && toolBlock.outputText.includes("README.md"))
  // No duplicates: every visible text appears once
  const texts = state.items.map(itemText)
  assert.equal(new Set(texts).size, texts.length)
})

test("prepend reducer: streaming tail stays ordered and live bubble is untouched during backfill", async () => {
  const host = reader(ALL)
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  const pending = { role: "assistant", content: [{ type: "text", text: "Generating" }], stopReason: "pending", timestamp: ts + 5000 }
  let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [...heldMessages, pending] })
  const liveItem = state.items[state.items.length - 1]
  assert.equal(liveItem.kind === "assistant" && liveItem.live, true)

  const page1 = await host.read(state.items)
  state = reduceTranscript(state, { type: "prepend", messages: page1.messages })
  const tail = state.items[state.items.length - 1]
  assert.equal(tail.kind === "assistant" && tail.live, true)
  assert.equal(itemText(tail), "Generating")

  // Finalizing stream: message-end replaces the live bubble without duplicating
  const before = state.items.length
  state = reduceTranscript(state, {
    type: "message-end",
    message: { role: "assistant", content: [{ type: "text", text: "Fourth reply" }], timestamp: ts + 9000 },
  })
  assert.equal(state.items.length, before)
  assert.equal(itemText(state.items[state.items.length - 1]), "Fourth reply")
})

test("prepend reducer: empty slice or empty transcript is a no-op", () => {
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: heldMessages })
  assert.equal(reduceTranscript(state, { type: "prepend", messages: [] }), state)
  const empty = emptyTranscript()
  assert.equal(reduceTranscript(empty, { type: "prepend", messages: heldMessages }), empty)
})

test("trim tracks dropped backfill items (B-6): trimmed increments and dropped slice can be refetched without gaps", async () => {
  // All-visible chain longer than TRANSCRIPT_MAX_ITEMS so snapshot holds only the tail
  const EXTRA = 130
  const total = TRANSCRIPT_MAX_ITEMS + EXTRA
  const base = 1700000000000
  const entries = []
  for (let i = 0; i < total; i += 1) {
    const role = i % 2 === 0 ? "user" : "assistant"
    entries.push({
      id: `m${i}`,
      parentId: i ? `m${i - 1}` : null,
      type: "message",
      timestamp: base + i * 1000,
      message: { role, content: [{ type: "text", text: `Message ${i}` }], timestamp: base + i * 1000 },
    })
  }
  const host = reader(entries)

  // Snapshot = trailing MAX items (from m130), fills buffer without triggering trim
  let state = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: entriesToMessages(entries.slice(EXTRA)),
  })
  assert.equal(state.items.length, TRANSCRIPT_MAX_ITEMS)
  assert.deepEqual(backfillInfoOf(state), { head: 0, trimmed: 0 })

  // Backfill two pages of 60: cursor m130 -> m70 -> m10, head tracks 120
  const page1 = await host.read(state.items)
  assert.equal(page1.cursor.entryId, "m70")
  state = reduceTranscript(state, { type: "prepend", messages: page1.messages })
  const page2 = await host.read(state.items, page1.cursor)
  assert.equal(page2.cursor.entryId, "m10")
  state = reduceTranscript(state, { type: "prepend", messages: page2.messages })
  assert.equal(state.items.length, TRANSCRIPT_MAX_ITEMS + 120)
  assert.deepEqual(backfillInfoOf(state), { head: 120, trimmed: 0 })
  assert.equal(itemText(state.items[0]), "Message 10")

  // Appending one live message trims 121 items from head (120 backfilled + first snapshot item)
  state = reduceTranscript(state, {
    type: "append",
    messages: [{ role: "user", content: [{ type: "text", text: "New message" }], timestamp: base + total * 1000 }],
  })
  assert.equal(state.items.length, TRANSCRIPT_MAX_ITEMS)
  // Trimmed count lets useRelay invalidate its backfill cursor instead of leaving a silent gap
  assert.deepEqual(backfillInfoOf(state), { head: 0, trimmed: 120 })
  assert.equal(itemText(state.items[0]), `Message ${EXTRA + 1}`)

  // Re-anchoring from the new head m131 fetches a page covering the trimmed items
  const refill = await host.read(state.items)
  const refillTexts = refill.messages.map((m) => m.content[0].text)
  assert.ok(refillTexts.includes("Message 100"), "trimmed backfilled item (Message 100) appears in refill page")
  assert.ok(refillTexts.includes(`Message ${EXTRA}`), "trimmed first snapshot item also appears in refill page")
  assert.equal(refill.cursor.entryId, `m${EXTRA + 1 - 60}`)
})
