// Active history reads walk the selected branch through exclusive, validated
// anchors. The client retains the cursor rather than a second copy of the tree.
import test from "node:test"
import assert from "node:assert/strict"
import { anchorHints, parseBranchPage, readBranchPage } from "../ui/src/relay/branchPages.ts"
import { emptyTranscript, reduceTranscript } from "../ui/src/relay/transcript.ts"
import { HISTORY_PAGE_MESSAGES } from "../ui/src/relay/history.ts"

const sessionId = "review"
const cursor = { entryId: "current", parentId: "result" }
const prompt = (timestamp, content = "The same request") => ({ role: "user", content, timestamp })
const transcript = messages => reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
const message = (id, parentId, data) => ({ type: "message", id, parentId, message: data })
const page = () => ({
  view: "history", sessionId, beforeEntryId: "current", anchorParentId: "result",
  reachedRoot: false, limited: true, oldestEntryId: "older",
  entries: [
    message("older", "previous", prompt(1)),
    message("call", "older", { role: "assistant", content: [{ type: "toolCall", id: "read", name: "read", arguments: { path: "notes.md" } }] }),
    { type: "meta", id: "marker", parentId: "call" },
    message("result", "marker", { role: "toolResult", toolName: "read", toolCallId: "read", content: "Read result" }),
  ],
})

test("initial hints distinguish repeated messages by timestamp and cap visible text", () => {
  const { items } = transcript(Array.from({ length: 30 }, (_, i) => prompt(i + 1, "Repeated  \n" + "🙂".repeat(200))))
  const head = anchorHints(items)
  assert.equal(head.length, 10)
  assert.deepEqual(head.map(item => item.timestamp), Array.from({ length: 10 }, (_, i) => i + 1))
  assert.equal(head[0].text.length, 80)
  assert.equal(head[0].text, head.at(-1).text)
  assert.equal(head[0].text.includes("\n"), false)
})

test("live and pending messages never become prompts in history matching", () => {
  const initial = transcript([prompt(undefined, "first")])
  const echo = reduceTranscript(initial, { type: "echo", text: "Unsent draft", cid: "q1" })
  const items = [initial.items[0]]
  const live = { kind: "assistant", key: "a", blocks: [{ kind: "text", text: "Unfinished" }], live: true }
  const expected = [{ kind: "user", text: "first" }]
  assert.deepEqual(anchorHints([...items, live]), expected)
  assert.deepEqual(anchorHints(echo.items), expected)
  assert.throws(() => anchorHints([live]), { code: "stale_cursor" })
})

test("one history call per page, no repeated body hint after the initial read", async () => {
  const { items } = transcript([prompt(17)])
  const calls = []
  const read = async (command, params) => {
    calls.push({ command, params })
    if (calls.length === 1) return page()
    return {
      ...page(), beforeEntryId: "older", anchorParentId: "previous", oldestEntryId: "previous",
      entries: [message("previous", null, prompt(3, "At root"))], reachedRoot: true, limited: false,
    }
  }
  const one = await readBranchPage(sessionId, items, null, read)
  assert.deepEqual(one.cursor, { entryId: "older", parentId: "previous" })
  const two = await readBranchPage(sessionId, items, one.cursor, read)
  assert.equal(two.cursor, null)
  assert.deepEqual(calls, [
    { command: "get_entries", params: { view: "history", sessionId, limit: 60, head: anchorHints(items) } },
    { command: "get_entries", params: { view: "history", sessionId, limit: 60, beforeEntryId: "older" } },
  ])
})

test("metadata links the branch but only visible messages reach the transcript", () => {
  const result = parseBranchPage(page(), sessionId, cursor)
  assert.equal(result.messages.length, 3)
  const { items } = transcript(result.messages)
  assert.equal(items.length, 2)
  const tool = items[1].blocks[0]
  assert.equal(tool.name, "read")
  assert.equal(tool.input.path, "notes.md")
  assert.equal(tool.outputText, "Read result")
})

test("an empty result is valid only at the verified start of the branch", () => {
  const root = { ...page(), reachedRoot: true, limited: false, entries: [], oldestEntryId: null, anchorParentId: null }
  assert.deepEqual(parseBranchPage(root, sessionId, null), { messages: [], cursor: null })
  for (const patch of [{ reachedRoot: false, limited: true }, { oldestEntryId: "older" }, { limited: true }]) {
    assert.throws(() => parseBranchPage({ ...root, ...patch }, sessionId, null), { code: "stale_cursor" })
  }
})

for (const [reason, mutate] of [
  ["another session", data => { data.sessionId = "other" }],
  ["a different anchor", data => { data.beforeEntryId = "changed" }],
  ["a moved parent", data => { data.anchorParentId = "moved" }],
  ["a stale first entry", data => { data.oldestEntryId = "call" }],
  ["a malformed id", data => { data.entries[2].id = ""; data.entries[3].parentId = "" }],
  ["a missing link", data => { data.entries.splice(2, 1) }],
  ["a duplicate", data => { data.entries[2].id = "older"; data.entries[3].parentId = "older" }],
  ["a cycle at the first row", data => { data.entries[0].parentId = "result" }],
  ["the cursor inside its own page", data => { data.entries[1].id = "current"; data.entries[2].parentId = "current" }],
  ["the wrong metadata projection", data => { data.entries[2].data = "outside this view" }],
  ["a hidden custom message", data => { data.entries[1].message = { role: "custom", display: false } }],
  ["an orphan result", data => { data.entries[0].message = { role: "toolResult" } }],
  ["an incomplete response", data => { delete data.limited }],
  ["a wrong view", data => { data.view = "all" }],
]) {
  test("reject " + reason + " without partially appending anything", () => {
    const value = page()
    mutate(value)
    assert.throws(() => parseBranchPage(value, sessionId, cursor), { code: "stale_cursor" })
  })
}

test("the count limit applies to visible entries while preserving a complete tool group", () => {
  const entries = Array.from({ length: HISTORY_PAGE_MESSAGES }, (_, i) => message("m" + i, i ? "m" + (i - 1) : null, prompt(i + 1)))
  entries.at(-1).message = { role: "assistant", content: [{ type: "toolCall", name: "read", id: "t", arguments: {} }] }
  entries.push(message("result", entries.at(-1).id, { role: "toolResult", toolCallId: "t", content: "ok" }))
  const full = { ...page(), oldestEntryId: "m0", entries, reachedRoot: true, limited: false }
  assert.equal(parseBranchPage(full, sessionId, cursor).messages.length, HISTORY_PAGE_MESSAGES + 1)
  entries.at(-1).message = prompt(200, "extra")
  assert.throws(() => parseBranchPage(full, sessionId, cursor), { code: "stale_cursor" })
})

test("stale and incomplete reads never trigger a second, broader request", async () => {
  for (const response of [null, { entries: [], total: 0 }, Error("offline")]) {
    let calls = 0
    await assert.rejects(readBranchPage(sessionId, [], cursor, async () => {
      calls++
      if (response instanceof Error) throw response
      return response
    }))
    assert.equal(calls, 1)
  }
})
