// R2-5 / P3-7 long-session history backfill: pure-logic tests (history.ts window/alignment/slicing + transcript prepend reducer).
// No browser, no React; Node strips TS types directly when importing .ts sources.
import test from "node:test"
import assert from "node:assert/strict"
import {
  chainInWindow,
  entriesToMessages,
  findAnchor,
  headFingerprints,
  isItemEntry,
  parseEntriesResult,
  slicePageBefore,
  windowStartOf,
} from "../ui/src/relay/history.ts"
import { backfillInfoOf, emptyTranscript, reduceTranscript, TRANSCRIPT_MAX_ITEMS } from "../ui/src/relay/transcript.ts"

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
const fullResult = { entries: ALL, total: ALL.length, leafId: "e8" }

const itemText = (item) =>
  item.kind === "user" || item.kind === "summary" || item.kind === "custom"
    ? item.text
    : item.kind === "bash"
      ? item.command
      : item.blocks.map((b) => (b.kind === "text" ? b.text : "")).join("")

test("parseEntriesResult accepts only {entries,total,leafId}", () => {
  assert.deepEqual(parseEntriesResult({ entries: [], total: 0, leafId: null }), { entries: [], total: 0, leafId: null })
  assert.equal(parseEntriesResult({ entries: "x" }), null)
  assert.equal(parseEntriesResult(null), null)
  assert.equal(parseEntriesResult([1, 2]), null)
})

test("branch chain: walks parentId backward, skips side branch, aligns indices with full array", () => {
  const chain = chainInWindow(fullResult, "e8")
  assert.deepEqual(chain.map((c) => c.id), ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8"])
  assert.deepEqual(chain.map((c) => c.index), [0, 1, 2, 3, 4, 6, 7, 8])
})

test("branch chain: tail-only window stops at window edge and computes start index from total", () => {
  const tail = { entries: [e6, e7, e8], total: 100, leafId: "e8" }
  assert.equal(windowStartOf(tail), 97)
  const chain = chainInWindow(tail, "e8")
  assert.deepEqual(chain.map((c) => c.id), ["e6", "e7", "e8"])
  assert.deepEqual(chain.map((c) => c.index), [97, 98, 99])
  assert.deepEqual(chainInWindow(tail, "e5"), [])
})

test("entriesToMessages matches extension mirrorMessages semantics", () => {
  const entries = [
    { id: "c1", parentId: null, type: "custom_message", customType: "remote-bash", content: [{ type: "text", text: "ls output" }], timestamp: 1000 },
    { id: "c2", parentId: "c1", type: "compaction", summary: "Compaction summary", tokensBefore: 1234, timestamp: 2000 },
    { id: "c3", parentId: "c2", type: "branch_summary", summary: "Branch summary", timestamp: 3000 },
    { id: "c4", parentId: "c3", type: "message", message: { role: "system", content: "hidden" } },
    toolResult("c5", "c4", "x-tool0", "result"),
    { id: "c6", parentId: "c5", type: "thinking_level_change", thinkingLevel: "high" },
  ]
  const messages = entriesToMessages(entries)
  assert.deepEqual(messages.map((m) => m.role), ["custom", "compactionSummary", "branchSummary", "toolResult"])
  assert.equal(messages[0].customType, "remote-bash")
  assert.equal(messages[1].tokensBefore, 1234)
  assert.equal(isItemEntry(entries[0]), true)
  assert.equal(isItemEntry({ ...entries[0], display: false }), false)
  assert.equal(isItemEntry(entries[4]), false) // toolResult is not its own item
  assert.equal(isItemEntry(entries[5]), false) // thinking_level_change is excluded from mirror
})

test("fingerprint alignment: locates transcript head cursor inside branch chain", () => {
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: heldMessages })
  assert.equal(state.items.length, 4)
  const head = headFingerprints(state.items)
  assert.equal(head.length, 4)
  const chain = chainInWindow(fullResult, "e8")
  const hit = findAnchor(chain, head)
  assert.ok(hit)
  assert.equal(hit.id, "e5")
  assert.equal(hit.index, 4)
})

test("fingerprint alignment: returns null on mismatch instead of guessing cursor", () => {
  const other = entriesToMessages([user("x1", null, "Unrelated question"), assistant("x2", "x1", "Unrelated answer")])
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: other })
  const chain = chainInWindow(fullResult, "e8")
  assert.equal(findAnchor(chain, headFingerprints(state.items)), null)
})

test("page slicing: splits on visible items and keeps toolResult with its assistant item", () => {
  const chain = chainInWindow(fullResult, "e8")
  const page1 = slicePageBefore(chain, "e5", 2)
  assert.equal(page1.itemCount, 2)
  assert.deepEqual(page1.messages.map((m) => m.role), ["assistant", "toolResult", "assistant"])
  assert.equal(page1.oldest.id, "e2")
  assert.equal(page1.reachedRoot, false)

  const page2 = slicePageBefore(chain, "e2", 2)
  assert.deepEqual(page2.messages.map((m) => m.role), ["user"])
  assert.equal(page2.oldest.id, "e1")
  assert.equal(page2.reachedRoot, true)

  // Pages are disjoint; together with loaded tail they partition the full chain
  const pageIds = new Set([...page1.messages, ...page2.messages].map((m) => m))
  assert.equal(pageIds.size, 4)
})

test("page slicing: cursor at root yields reachedRoot with empty slice", () => {
  const chain = chainInWindow(fullResult, "e8")
  const slice = slicePageBefore(chain, "e1", 60)
  assert.equal(slice.messages.length, 0)
  assert.equal(slice.reachedRoot, true)
})

test("page slicing: window-bounded truncation signals caller to widen window", () => {
  const tail = { entries: [e6, e7, e8], total: 9, leafId: "e8" }
  const chain = chainInWindow(tail, "e8") // chain stops at e6; parent e5 is outside window
  const atHead = slicePageBefore(chain, "e6", 2)
  assert.equal(atHead.messages.length, 0)
  assert.equal(atHead.windowBounded, true)
  assert.equal(atHead.reachedRoot, false)
  const before7 = slicePageBefore(chain, "e7", 2)
  assert.equal(before7.itemCount, 1)
  assert.equal(before7.windowBounded, true) // got 1 item < page size 2 while more exist outside window
})

test("prepend reducer: prepends older pages matching full snapshot order and attaches tool results", () => {
  const chain = chainInWindow(fullResult, "e8")
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: heldMessages })
  const page1 = slicePageBefore(chain, "e5", 2)
  state = reduceTranscript(state, { type: "prepend", messages: page1.messages })
  const page2 = slicePageBefore(chain, "e2", 2)
  state = reduceTranscript(state, { type: "prepend", messages: page2.messages })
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

test("prepend reducer: streaming tail stays ordered and live bubble is untouched during backfill", () => {
  const chain = chainInWindow(fullResult, "e8")
  const heldMessages = entriesToMessages([e5, e6, e7, e8])
  const pending = { role: "assistant", content: [{ type: "text", text: "Generating" }], stopReason: "pending", timestamp: ts + 5000 }
  let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [...heldMessages, pending] })
  const liveItem = state.items[state.items.length - 1]
  assert.equal(liveItem.kind === "assistant" && liveItem.live, true)

  const page1 = slicePageBefore(chain, "e5", 2)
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

test("trim tracks dropped backfill items (B-6): trimmed increments and dropped slice can be refetched without gaps", () => {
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
  const result = { entries, total, leafId: `m${total - 1}` }
  const chain = chainInWindow(result, result.leafId)

  // Snapshot = trailing MAX items (from m130), fills buffer without triggering trim
  let state = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: entriesToMessages(entries.slice(EXTRA)),
  })
  assert.equal(state.items.length, TRANSCRIPT_MAX_ITEMS)
  assert.deepEqual(backfillInfoOf(state), { head: 0, trimmed: 0 })

  // Backfill two pages of 60: cursor m130 -> m70 -> m10, head tracks 120
  const anchor = findAnchor(chain, headFingerprints(state.items))
  assert.equal(anchor.id, `m${EXTRA}`)
  const page1 = slicePageBefore(chain, anchor.id, 60)
  state = reduceTranscript(state, { type: "prepend", messages: page1.messages })
  const page2 = slicePageBefore(chain, page1.oldest.id, 60)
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
  const hit = findAnchor(chain, headFingerprints(state.items))
  assert.equal(hit.id, `m${EXTRA + 1}`)
  const refill = slicePageBefore(chain, hit.id, 60)
  const refillTexts = refill.messages.map((m) => m.content[0].text)
  assert.ok(refillTexts.includes("Message 100"), "trimmed backfilled item (Message 100) appears in refill page")
  assert.ok(refillTexts.includes(`Message ${EXTRA}`), "trimmed first snapshot item also appears in refill page")
  assert.equal(refill.oldest.id, `m${EXTRA + 1 - 60}`)
})
