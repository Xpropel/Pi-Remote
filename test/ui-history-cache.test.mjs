// Active history reads walk the selected branch through exclusive, validated
// anchors. The client retains the cursor rather than a second copy of the tree.
import test from "node:test"
import assert from "node:assert/strict"
import { anchorHints, branchItems, parseBranchPage, readBranchPage } from "../ui/src/relay/branchPages.ts"
import { cachedPage, integratePage, requestPage } from "../ui/src/pi/model/readingPage.ts"
import { emptyTranscript, reduceTranscript } from "../ui/src/relay/transcript.ts"
import { HISTORY_PAGE_MESSAGES } from "../ui/src/relay/history.ts"

const sessionId = "review"
const branchRevision = "01".repeat(16)
const cursor = { view: "history", branchRevision, edge: { id: "current", parentId: "result", last: "current" } }
const prompt = (timestamp, content = "The same request") => ({ role: "user", content, timestamp })
const transcript = messages => reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
const message = (id, parentId, data) => ({ type: "message", id, parentId, message: data })
const page = () => ({
  view: "history", sessionId, branchRevision, beforeEntryId: "current", anchorParentId: "result",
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
  const one = await readBranchPage(sessionId, { view: "history", items }, read)
  assert.deepEqual(one.entries, [
    { id: "older", parentId: "previous", last: "older" },
    { id: "call", parentId: "older", last: "result" },
  ])
  const two = await readBranchPage(sessionId, { view: "history", items, edge: one.entries[0], branchRevision: one.branchRevision }, read)
  assert.equal(two.reached, true)
  assert.deepEqual(calls, [
    { command: "get_entries", params: { view: "history", sessionId, limit: 60, head: anchorHints(items) } },
    { command: "get_entries", params: { view: "history", sessionId, limit: 60, beforeEntryId: "older", branchRevision } },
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
  const start = parseBranchPage(root, sessionId, { view: "history" })
  assert.deepEqual(start.entries, [])
  assert.deepEqual(start.messages, [])
  assert.equal(start.reached, true)
  for (const patch of [{ reachedRoot: false, limited: true }, { oldestEntryId: "older" }, { limited: true }]) {
    assert.throws(() => parseBranchPage({ ...root, ...patch }, sessionId, { view: "history" }), { code: "stale_cursor" })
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
  ["a missing branch revision", data => { delete data.branchRevision }],
  ["a changed branch revision", data => { data.branchRevision = "bc".repeat(16) }],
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
    await assert.rejects(readBranchPage(sessionId, { ...cursor, items: [] }, async () => {
      calls++
      if (response instanceof Error) throw response
      return response
    }))
    assert.equal(calls, 1)
  }
})

const forward = () => ({
  view: "newer", sessionId, branchRevision, afterEntryId: "current", leafId: "final",
  reachedLeaf: false, limited: true, newestEntryId: "marker",
  entries: [message("next", "current", prompt(101)), { id: "marker", parentId: "next", type: "meta" }],
})

test("a detached snapshot identifies its last ten messages in chronological order, then uses a versioned edge", async () => {
  const { items } = transcript(Array.from({ length: 15 }, (_, i) => prompt(i + 1)))
  const calls = []
  const run = async (command, params) => {
    calls.push(params)
    return calls.length === 1 ? forward() : {
      ...forward(), afterEntryId: "marker", newestEntryId: "final", entries: [message("final", "marker", prompt(102))],
      reachedLeaf: true, limited: false,
    }
  }
  let view = { visible: items }
  const first = await readBranchPage(sessionId, requestPage("newer", view), run)
  view = integratePage(view, first)
  assert.equal(view.visible.length, 16)
  assert.equal(calls[0].tail.length, 10)
  assert.deepEqual(calls[0].tail.map(row => row.timestamp), Array.from({ length: 10 }, (_, i) => i + 6))
  assert.equal(calls[0].branchRevision, undefined)
  const next = await readBranchPage(sessionId, requestPage("newer", view), run)
  view = integratePage(view, next)
  assert.deepEqual(calls[1], { view: "newer", sessionId, limit: 60, branchRevision, afterEntryId: "marker" })
  assert.equal(view.leaf, true)
  assert.equal(view.visible.at(-1).timestamp, 102)
})

test("returning to a different branch, skipping an edge or jumping over a hidden link is rejected", () => {
  const request = { ...cursor, view: "newer" }
  for (const change of [
    { afterEntryId: "moved" }, { leafId: "marker" }, { newestEntryId: "moved" },
    { reachedLeaf: true, limited: false }, { branchRevision: "23".repeat(16) },
    { entries: [] }, { entries: [message("marker", "other", prompt(4))] },
  ]) assert.throws(() => parseBranchPage({ ...forward(), ...change }, sessionId, request), { code: "stale_cursor" })
  const leaf = { ...forward(), leafId: "current", entries: [], newestEntryId: null, reachedLeaf: true, limited: false }
  assert.equal(parseBranchPage(leaf, sessionId, request).reached, true)
})

test("a result arriving after a page's final assistant updates that assistant, with no orphan bubble", () => {
  const previous = page()
  previous.entries.splice(-2)
  previous.anchorParentId = "call"
  const first = parseBranchPage(previous, sessionId, { view: "history" })
  const view = integratePage({ visible: [] }, first)
  const request = requestPage("newer", view)
  const update = parseBranchPage({
    ...forward(), afterEntryId: "call", newestEntryId: "result", leafId: "result", reachedLeaf: true,
    limited: false, entries: page().entries.slice(-2),
  }, sessionId, request)
  const next = integratePage(view, update)
  assert.equal(next.visible.length, view.visible.length)
  assert.equal(next.visible[1].blocks[0].outputText, "Read result")
  assert.equal(view.visible[1].blocks[0].outputText, "")
  assert.equal(requestPage("newer", next).edge.last, "result")
})

test("large reply pages reuse their remaining local rows and only retain addresses for displayed content", () => {
  const rows = Array.from({ length: 12 }, (_, i) => message("r" + i, i ? "r" + (i - 1) : "current", {
    role: "assistant", content: "a".repeat(64 * 1024), timestamp: 10 + i,
  }))
  const incoming = parseBranchPage({ ...forward(), entries: rows, newestEntryId: "r11" }, sessionId, { ...cursor, view: "newer" })
  const source = branchItems(incoming)
  const shown = new Set()
  let page = integratePage({ visible: [] }, incoming)
  while (page) {
    assert.ok(page.visible.length < source.length)
    assert.equal(page.visible.length, page.edges.size)
    for (const row of page.visible) shown.add(row.key)
    page = cachedPage(page, "newer")
  }
  assert.deepEqual([...shown], source.map(item => item.key))
})
