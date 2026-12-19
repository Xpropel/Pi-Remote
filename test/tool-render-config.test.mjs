// P2-1 tool render config table: lookup dispatch / table-driven details promotion / generic fallback keeps all keys /
// denied & timeout boilerplate derivation. Pure Node test (neither transcript.ts nor toolConfigs.ts needs DOM).
import test from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_TOOL_RENDER_CONFIG,
  toolRenderConfigFor,
} from "../ui/src/chat/tools/toolConfigs.ts"
import {
  emptyTranscript,
  reduceTranscript,
  toolDisplayState,
} from "../ui/src/relay/transcript.ts"

function toolBlockOf(messages) {
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  for (const item of state.items) {
    if (item.kind !== "assistant") continue
    const block = item.blocks.find((b) => b.kind === "tool")
    if (block) return block
  }
  return null
}

function pair(name, result) {
  return [
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name, arguments: {} }] },
    { role: "toolResult", toolCallId: "t1", toolName: name, ...result },
  ]
}

test("config lookup: exact name / category fallback / default fallback", () => {
  const bash = toolRenderConfigFor("bash")
  assert.equal(bash.form, "one-line")
  assert.equal(bash.defaultOpen, "closed")
  assert.equal(bash.badge, "state+exit")
  assert.equal(bash.resultKind, "stderr-mix")

  assert.equal(toolRenderConfigFor("read").resultKind, "text")
  assert.equal(toolRenderConfigFor("edit").resultKind, "diff")
  assert.equal(toolRenderConfigFor("find").resultKind, "file-list")

  const todo = toolRenderConfigFor("todo")
  assert.equal(todo.form, "plan")
  assert.equal(todo.resultKind, "todo-list")
  assert.deepEqual(todo.fields, ["tasks"])
  assert.equal(toolRenderConfigFor("todowrite").resultKind, "todo-list")

  const subagent = toolRenderConfigFor("subagent")
  assert.equal(subagent.form, "panel")
  assert.equal(subagent.resultKind, "subagent")

  // Variant names fall back by category; unknown tools use the default fallback (keeping details).
  assert.equal(toolRenderConfigFor("read_file").resultKind, "text")
  assert.deepEqual(toolRenderConfigFor("some_new_tool"), DEFAULT_TOOL_RENDER_CONFIG)
  assert.equal(DEFAULT_TOOL_RENDER_CONFIG.genericDetails, true)
})

test("display fields: exitCode / stderr match prior behavior and stay out of generic entries", () => {
  const block = toolBlockOf(
    pair("bash", {
      content: [{ type: "text", text: "out" }],
      isError: true,
      details: { exit_code: 7, stderr: "boom" },
    }),
  )
  assert.equal(block.exitCode, 7)
  assert.equal(block.stderr, "boom")
  assert.equal(block.detailEntries, undefined, "promoted keys must not repeat in the generic area")
})

test("todo tasks are promoted to first-class fields per config with status normalization matching extension", () => {
  const block = toolBlockOf(
    pair("todo", {
      content: [{ type: "text", text: "ok" }],
      isError: false,
      details: {
        tasks: [
          { content: "Write plan", status: "in_progress" },
          { text: "Finished", done: true },
          { title: "Not started", status: "pending" },
          { nope: 1 },
        ],
        other: "x",
      },
    }),
  )
  assert.equal(block.tasks.length, 3, "unrecognized items are skipped instead of fabricated")
  assert.deepEqual(
    block.tasks.map((t) => t.status),
    ["in_progress", "completed", "pending"],
  )
  assert.equal(block.tasks[0].content, "Write plan")
  // tasks is promoted; unpromoted keys still go to the generic area.
  assert.deepEqual(block.detailEntries, [{ key: "other", value: "x" }])
})

test("unregistered tool: all details keys render as generic key-value entries without loss", () => {
  const block = toolBlockOf(
    pair("some_new_tool", {
      content: [{ type: "text", text: "done" }],
      isError: false,
      details: { customField: "value", count: 3, nested: { a: 1 }, list: [1, 2] },
    }),
  )
  assert.deepEqual(block.detailEntries, [
    { key: "customField", value: "value" },
    { key: "count", value: "3" },
    { key: "nested", value: "1 fields total" },
    { key: "list", value: "2 items total" },
  ])
})

test("coexisting records: unique keys from details and structuredContent enter generic area, first wins on conflict", () => {
  const block = toolBlockOf(
    pair("some_new_tool", {
      content: [{ type: "text", text: "done" }],
      isError: false,
      details: { fromDetails: "d", shared: "details version" },
      structuredContent: { fromStructured: 42, shared: "structured version" },
    }),
  )
  // Before the R2-6 fix, only details was scanned and fromStructured was missed.
  assert.deepEqual(block.detailEntries, [
    { key: "fromDetails", value: "d" },
    { key: "shared", value: "details version" },
    { key: "fromStructured", value: "42" },
  ])
})

test("denied / timeout match only pi boilerplate text and only on error results", () => {
  const denied = toolBlockOf(
    pair("bash", {
      content: [{ type: "text", text: "Tool execution was blocked by an extension. Reason: User denied" }],
      isError: true,
    }),
  )
  assert.equal(denied.outcome, "denied")
  assert.equal(toolDisplayState(denied), "denied")

  const timeout = toolBlockOf(
    pair("bash", {
      content: [{ type: "text", text: "partial output\nCommand timed out after 30 seconds" }],
      isError: true,
    }),
  )
  assert.equal(timeout.outcome, "timeout")
  assert.equal(toolDisplayState(timeout), "failed", "timeout keeps failed display state with outcome badge")

  const plain = toolBlockOf(
    pair("bash", {
      content: [{ type: "text", text: "random failure" }],
      isError: true,
    }),
  )
  assert.equal(plain.outcome, undefined)
  assert.equal(toolDisplayState(plain), "failed")

  const okButBlockedText = toolBlockOf(
    pair("bash", {
      content: [{ type: "text", text: "Tool execution was blocked appeared in normal output" }],
      isError: false,
    }),
  )
  assert.equal(okButBlockedText.outcome, undefined, "successful results never derive outcome")
})
