// Frontend fixes for G5 (promoting edit details.patch onto tool blocks) and G12 (model cost note). Pure Node tests: imports .ts directly with extensions.
import test from "node:test"
import assert from "node:assert/strict"
import { toolRenderConfigFor } from "../ui/src/chat/tools/toolConfigs.ts"
import { emptyTranscript, reduceTranscript, estimateItemBytes, TOOL_PATCH_MAX_CHARS } from "../ui/src/relay/transcript.ts"
import { diffRowsFromEdit } from "../ui/src/pi/model/diffRows.ts"
import { changesOfSession } from "../ui/src/pi/model/changes.ts"
import { costNoteOf } from "../ui/src/pi/model/costNote.ts"

/* ---------------- G5: patch promotion ---------------- */

/** pi 1.3.0 generateUnifiedPatch shape: only ---/+++ headers, context line may be a single space */
const PATCH = ["--- src/a.ts", "+++ src/a.ts", "@@ -3,4 +3,5 @@", " keep", "-old", "+new", "+more", " ", " tail", ""].join("\n")

function stateOf(name, details, extra = {}) {
  return reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name, arguments: { path: "src/a.ts", oldText: "old", newText: "new\nmore" } }] },
      { role: "toolResult", toolCallId: "t1", toolName: name, content: [{ type: "text", text: "ok" }], isError: false, details, ...extra },
    ],
  })
}
function toolOf(state) {
  for (const item of state.items) {
    if (item.kind !== "assistant") continue
    const block = item.blocks.find((b) => b.kind === "tool")
    if (block) return block
  }
  return null
}

test("toolConfigs: edit (and edit-category aliases) declares patch; write / bash do not", () => {
  assert.ok(toolRenderConfigFor("edit").fields.includes("patch"))
  assert.ok(toolRenderConfigFor("edit").fields.includes("exitCode"), "preserves existing exitCode / stderr")
  assert.ok(toolRenderConfigFor("apply_patch").fields.includes("patch"))
  assert.ok(!toolRenderConfigFor("write").fields.includes("patch"))
  assert.ok(!toolRenderConfigFor("bash").fields.includes("patch"))
})

test("transcript: edit details.patch / firstChangedLine promote to tool block; diff stays in generic details", () => {
  const block = toolOf(stateOf("edit", { diff: "+3 new", patch: PATCH, firstChangedLine: 4 }))
  assert.equal(block.patch, PATCH)
  assert.equal(block.firstChangedLine, 4)
  assert.equal(block.patchTruncated, undefined)
  assert.deepEqual(block.detailEntries, [{ key: "diff", value: "+3 new" }])
})

test("transcript: patch over 200k chars truncates at line boundary and sets patchTruncated", () => {
  const line = "+" + "x".repeat(99)
  const big = ["--- a.ts", "+++ a.ts", "@@ -1,0 +1,3000 @@", ...Array(3000).fill(line), ""].join("\n")
  assert.ok(big.length > TOOL_PATCH_MAX_CHARS)
  const block = toolOf(stateOf("edit", { patch: big, firstChangedLine: 1 }))
  assert.equal(block.patchTruncated, true)
  assert.ok(block.patch.length <= TOOL_PATCH_MAX_CHARS)
  assert.ok(block.patch.endsWith("\n"), "no partial trailing line")
  assert.ok(block.patch.split("\n").slice(3, -1).every((l) => l === line))
  const rows = diffRowsFromEdit(block.input, block)
  assert.equal(rows.truncated, true)
  assert.ok(rows.added > 1000 && rows.added < 3000, "truncated count is only a lower bound")
  // Exact limit is not truncated
  const fits = "@@ -1 +1 @@\n" + "+".padEnd(TOOL_PATCH_MAX_CHARS - 12, "y")
  assert.equal(fits.length, TOOL_PATCH_MAX_CHARS)
  assert.equal(toolOf(stateOf("edit", { patch: fits })).patchTruncated, undefined)
})

test("single-line tool previews never stop halfway through an emoji", () => {
  const head = "x".repeat(TOOL_PATCH_MAX_CHARS - 1)
  const short = "y".repeat(159)
  const block = toolOf(stateOf("edit", { patch: head + "🧭 more", note: short + "🧭 more" }))
  assert.equal(block.patchTruncated, true)
  assert.equal(block.patch.length, head.length)
  assert.equal(block.patch, head)
  assert.equal(block.detailEntries[0].value, short + "…")
  const fits = "x".repeat(TOOL_PATCH_MAX_CHARS - 2) + "🧭"
  const value = "y".repeat(158) + "🧭"
  const exact = toolOf(stateOf("edit", { patch: fits + "more", note: value + "more" }))
  assert.equal(exact.patch.length, TOOL_PATCH_MAX_CHARS)
  assert.equal(exact.patch, fits)
  assert.equal(exact.detailEntries[0].value, value + "…")
})

test("transcript: size estimate includes patch", () => {
  const withPatch = stateOf("edit", { patch: PATCH })
  const without = stateOf("edit", {})
  const bytes = (s) => s.items.reduce((n, item) => n + estimateItemBytes(item), 0)
  assert.equal(bytes(withPatch) - bytes(without), PATCH.length * 2)
})

test("transcript: non-promotion cases (write, legacy pi without patch, non-string patch, invalid firstChangedLine)", () => {
  const write = toolOf(stateOf("write", { patch: PATCH }))
  assert.equal(write.patch, undefined, "write does not declare patch: remains in generic details")
  assert.equal(write.detailEntries[0].key, "patch")
  const old = toolOf(stateOf("edit", { diff: "…" }))
  assert.equal(old.patch, undefined)
  assert.equal(old.firstChangedLine, undefined)
  const weird = toolOf(stateOf("edit", { patch: 42, firstChangedLine: 3 }))
  assert.equal(weird.patch, undefined)
  assert.deepEqual(weird.detailEntries, [{ key: "patch", value: "42" }, { key: "firstChangedLine", value: "3" }], "unrecognized entries remain in generic details")
  const badLine = toolOf(stateOf("edit", { patch: PATCH, firstChangedLine: -1 }))
  assert.equal(badLine.patch, PATCH)
  assert.equal(badLine.firstChangedLine, undefined)
  assert.equal(toolOf(stateOf("edit", undefined)).patch, undefined)
})

test("transcript: patch also extracted from structuredContent and preserved across message_end / tool updates", () => {
  const block = toolOf(stateOf("edit", undefined, { structuredContent: { patch: PATCH, firstChangedLine: 4 } }))
  assert.equal(block.patch, PATCH)
  assert.equal(block.firstChangedLine, 4)
  // Live stream order: assistant finalize -> tool_execution_start/end (no details) -> toolResult message_end (with details)
  const call = { role: "assistant", content: [{ type: "toolCall", id: "t9", name: "edit", arguments: { path: "a.ts" } }] }
  let s = reduceTranscript(emptyTranscript(), { type: "message-start", message: call })
  s = reduceTranscript(s, { type: "message-end", message: call })
  s = reduceTranscript(s, { type: "tool", id: "t9", patch: { name: "edit", state: "input-streaming" } })
  s = reduceTranscript(s, { type: "tool", id: "t9", patch: { name: "edit", outputText: "ok", state: "output-available" } })
  s = reduceTranscript(s, {
    type: "message-end",
    message: { role: "toolResult", toolCallId: "t9", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { patch: PATCH, firstChangedLine: 4 } },
  })
  const live = s.items.flatMap((x) => (x.kind === "assistant" ? x.blocks : [])).find((b) => b.kind === "tool" && b.id === "t9")
  assert.equal(live.patch, PATCH)
  assert.equal(live.firstChangedLine, 4)
  // Subsequent status-only tool patch must not wipe patch
  s = reduceTranscript(s, { type: "tool", id: "t9", patch: { state: "output-available" } })
  const again = s.items.flatMap((x) => (x.kind === "assistant" ? x.blocks : [])).find((b) => b.kind === "tool" && b.id === "t9")
  assert.equal(again.patch, PATCH)
})

/* ---------------- G5: diffRows / changesOfSession ---------------- */

const toolBlock = (name, extra) => ({ kind: "tool", id: name + Math.random(), name, argsText: "", outputText: "", state: "output-available", ...extra })
const asst = (blocks) => ({ kind: "assistant", key: "a" + Math.random(), blocks })

test("diffRowsFromEdit: prefers patch (with line numbers), falls back to arguments", () => {
  const args = { path: "src/a.ts", oldText: "old", newText: "new\nmore" }
  const fromPatch = diffRowsFromEdit(args, { patch: PATCH })
  assert.equal(fromPatch.source, "patch")
  assert.deepEqual([fromPatch.added, fromPatch.removed], [2, 1])
  assert.deepEqual(fromPatch.rows.map((r) => [r.kind, r.n]), [["context", 3], ["del", 4], ["add", 4], ["add", 5], ["context", 6], ["context", 7]])
  assert.equal(fromPatch.truncated, undefined)
  const fromArgs = diffRowsFromEdit(args, {})
  assert.equal(fromArgs.source, "args")
  assert.deepEqual([fromArgs.added, fromArgs.removed], [2, 1])
  assert.ok(fromArgs.rows.every((r) => r.n === null))
  assert.equal(diffRowsFromEdit(args, { patch: PATCH, patchTruncated: true }).truncated, true)
  assert.equal(diffRowsFromEdit(args, { patch: "not a patch", patchTruncated: true }).source, "args", "invalid patch falls back to args")
})

test("changesOfSession: edit with patch uses patch, without falls back to args, write shows +N only", () => {
  const items = [
    asst([
      toolBlock("write", { input: { path: "n.ts", content: "1\n2\n3" } }),
      toolBlock("edit", { input: { path: "src/a.ts", oldText: "zzz", newText: "yyy" }, patch: PATCH, firstChangedLine: 4 }),
      toolBlock("edit", { input: { path: "src/b.ts", oldText: "p", newText: "q\nr" } }),
    ]),
  ]
  const c = changesOfSession(items)
  assert.deepEqual(c.files.map((f) => [f.path, f.added, f.removed]), [["n.ts", 3, 0], ["src/a.ts", 2, 1], ["src/b.ts", 2, 1]])
  assert.equal(c.files[1].rows[0].n, 3, "patch line number")
  assert.equal(c.files[2].rows[0].n, null, "cannot infer line numbers from args")
  assert.deepEqual([c.added, c.removed], [7, 2])
  assert.ok(c.files.every((f) => f.truncated === undefined))
})

test("changesOfSession: truncated patch marks file truncated; end-to-end from toolResult", () => {
  const c = changesOfSession([asst([toolBlock("edit", { input: { path: "a.ts" }, patch: PATCH, patchTruncated: true })])])
  assert.equal(c.files[0].truncated, true)
  const e2e = changesOfSession(stateOf("edit", { patch: PATCH, firstChangedLine: 4 }).items)
  assert.equal(e2e.files[0].path, "src/a.ts")
  assert.equal(e2e.files[0].rows[0].n, 3)
  const noPatch = changesOfSession(stateOf("edit", { diff: "…" }).items)
  assert.equal(noPatch.files[0].rows[0].n, null, "legacy pi without patch falls back to args")
})

/* ---------------- G12: costNoteOf ---------------- */

const GEMINI = { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, tiers: [{ inputTokensAbove: 200000, input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 }] }

test("costNoteOf: doubled price", () => {
  assert.equal(costNoteOf(GEMINI), "Input over 200k is priced at Double per unit")
  assert.equal(costNoteOf({ input: 2, tiers: [{ inputTokensAbove: 1_000_000, input: 4 }] }), "Input over 1M is priced at Double per unit")
})

test("costNoteOf: non-doubled multiplier", () => {
  assert.equal(costNoteOf({ input: 2, tiers: [{ inputTokensAbove: 128000, input: 3 }] }), "Input over 128k is priced at  ×1.5 per unit")
  assert.equal(costNoteOf({ input: 3, tiers: [{ inputTokensAbove: 272000, input: 5 }] }), "Input over 272k is priced at  ×1.67 per unit")
  assert.equal(costNoteOf({ input: 1, tiers: [{ inputTokensAbove: 32768, input: 3 }] }), "Input over 32.8k is priced at  ×3 per unit")
  assert.equal(costNoteOf({ input: 4, tiers: [{ inputTokensAbove: 200000, input: 2 }] }), "Input over 200k is priced at  ×0.5 per unit")
})

test("costNoteOf: multiple tiers report only the lowest threshold", () => {
  const cost = { input: 1, tiers: [{ inputTokensAbove: 500000, input: 3 }, { inputTokensAbove: 200000, input: 2 }] }
  assert.equal(costNoteOf(cost), "Input over 200k is priced at Double per unit")
  assert.equal(costNoteOf({ input: 1, tiers: [{ inputTokensAbove: 200000, input: 1.5 }, { inputTokensAbove: 1_000_000, input: 2 }] }), "Input over 200k is priced at  ×1.5 per unit")
})

test("costNoteOf: missing tiers (legacy pi / flat pricing) returns null", () => {
  assert.equal(costNoteOf({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }), null)
  assert.equal(costNoteOf({ input: 3, tiers: [] }), null)
  assert.equal(costNoteOf(undefined), null)
  assert.equal(costNoteOf(null), null)
})

test("costNoteOf: malformed data returns null without guessing", () => {
  assert.equal(costNoteOf("1.25"), null)
  assert.equal(costNoteOf({ input: 0, tiers: GEMINI.tiers }), null, "zero base price (free model) has no multiplier")
  assert.equal(costNoteOf({ input: "1.25", tiers: GEMINI.tiers }), null)
  assert.equal(costNoteOf({ input: 1.25, tiers: "x" }), null)
  assert.equal(costNoteOf({ input: 1.25, tiers: [null, 3, { inputTokensAbove: 200000 }, { input: 2.5 }] }), null)
  assert.equal(costNoteOf({ input: 1.25, tiers: [{ inputTokensAbove: -1, input: 2.5 }, { inputTokensAbove: NaN, input: 2.5 }] }), null)
  assert.equal(costNoteOf({ input: 1, tiers: [{ inputTokensAbove: 200000, input: 1 }] }), null, "unchanged price returns null")
  assert.equal(costNoteOf({ input: 1, tiers: [{ bad: true }, { inputTokensAbove: 200000, input: 2 }] }), "Input over 200k is priced at Double per unit", "skips invalid tier")
})
