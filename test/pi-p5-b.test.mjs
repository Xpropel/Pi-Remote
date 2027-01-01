// P5 lane b (PLAN 5.4, R2/p5-lanes.md §5 b): pure helpers for transcript / approval card / right pane containers, plus source contract checks.
// Uses raw live fixture fields (ui/src/pi/dev/fixtures/shared.ts) computed through real functions. UI behavior is verified on #/live via L2 screenshots and interact tests.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { TURN_ERROR_RAW_MAX, turnErrorEnOf, turnErrorKindOf, turnErrorOf } from "../ui/src/pi/model/turnError.ts"
import {
  archiveTopLinesOf,
  EMPTY_THINKING_CLOCK,
  historyTopLineOf,
  liveExpandedOf,
  observeThinking,
  outboxItemsOf,
  piItemsOf,
  runningOf,
  subagentsOf,
  thinkingKey,
  turnStartOf,
  turnTextOf,
} from "../ui/src/pi/model/transcriptView.ts"
import { changesViewOf, foldRowsOf } from "../ui/src/pi/model/changesView.ts"
import { changesOfSession } from "../ui/src/pi/model/changes.ts"
import { fileErrorTextOf, fileImageSrcOf, fileKindOf, filePayloadBytes, filePayloadOf } from "../ui/src/pi/model/filePayload.ts"
import { approvalEndedOf, approvalReceiptOf } from "../ui/src/pi/model/approvalReceipt.ts"
import { dialogCardState } from "../ui/src/pi/model/dialogCard.ts"
import {
  AGENTS,
  APPROVAL_DIALOG,
  CONVERSATION_PATH,
  CONVO_APPROVAL,
  CONVO_DONE,
  CONVO_ERRORS,
  KEYBOARD_TEST_PATH,
  LIVE_TEST_ID,
  R1_ITEMS,
  R1_STREAMING_ITEMS,
  VIEWPORT_PATH,
} from "../ui/src/pi/dev/fixtures/shared.ts"
import { MOCK_NOW } from "../ui/src/pi/dev/fixtures/types.ts"
import { FILE_RESULT } from "../ui/src/pi/dev/fixtures/live/file-pane.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip block and line comments. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
const S = 1000
const M = 60 * S

describe("model/turnError.ts: human-readable turn error mapping (stream-errors, D18)", () => {
  test("overloaded_error maps to friendly message while raw text stays in detail", () => {
    assert.equal(turnErrorKindOf("constructor"), null)
    assert.equal(turnErrorKindOf("toString"), null)
    assert.deepEqual(turnErrorOf("error", "overloaded_error"), { text: "Error in this turn:Model provider is busy", error: true, detail: "overloaded_error" })
  })
  test("extracts error kind from raw payload with status code, hiding JSON", () => {
    assert.equal(turnErrorKindOf('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), "overloaded_error")
    const long = `529 ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "x".repeat(80) } })}`
    assert.ok(long.length > TURN_ERROR_RAW_MAX)
    assert.equal(turnErrorOf("error", long).text, "Error in this turn:Too many requests (529)")
    assert.equal(turnErrorOf("error", "Overloaded").text, "Error in this turn:Model provider is busy")
  })
  test("context overflow (M11): both OpenAI context_length_exceeded and Anthropic prompt is too long map to context_length_exceeded", () => {
    const openai = `400: ${JSON.stringify({ type: "context_length_exceeded", code: "context_length_exceeded", message: "This model's maximum context length is 128000 tokens." })}`
    assert.equal(turnErrorOf("error", openai).text, "Error in this turn:Context exceeds the model's limit (400)")
    const anthropic = `400 ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } })}`
    assert.equal(turnErrorKindOf(anthropic), "context_length_exceeded")
    assert.equal(turnErrorKindOf('400 {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}'), "invalid_request_error")
  })
  test("F-R2: interrupt-induced error + AbortSignal text renders as stopped instead of error", () => {
    assert.deepEqual(turnErrorOf("error", "This operation was aborted"), { text: "Generation stopped", error: false })
    assert.deepEqual(turnErrorOf("error", "Request was aborted."), { text: "Generation stopped", error: false })
    assert.equal(turnErrorOf("error", "upstream aborted the stream unexpectedly").error, true)
  })
  test("unknown short raw message kept verbatim (truncated if long); empty falls back to 'Unknown reason'", () => {
    assert.equal(turnErrorOf("error", "upstream aborted the stream unexpectedly").text, "Error in this turn:upstream aborted the stream unexpectedly")
    assert.equal(turnErrorOf("error", "y".repeat(100)).text, `Error in this turn:${"y".repeat(TURN_ERROR_RAW_MAX)}…`)
    assert.equal(turnErrorOf("error", "").text, "Error in this turn:Unknown reason")
    assert.equal(turnErrorOf("error", undefined).error, true)
  })
  test("aborted/length are non-error notes; normal stop reasons return null", () => {
    assert.deepEqual(turnErrorOf("aborted"), { text: "Generation stopped", error: false })
    assert.deepEqual(turnErrorOf("length"), { text: "Length limit reached; reply was truncated", error: false })
    assert.equal(turnErrorOf("stop"), null)
    assert.equal(turnErrorOf("toolUse"), null)
    assert.equal(turnErrorOf(undefined), null)
  })
  test("stream PiTurnError delegates to turnErrorEnOf via stopReasonText", () => {
    const src = code(read("ui/src/components/pi/conversation/tools.ts"))
    assert.match(src, /return turnErrorEnOf\(stopReason, errorMessage\)/)
    assert.doesNotMatch(src, /overloaded_error/)
    assert.deepEqual(turnErrorEnOf("error", "529 overloaded_error"), {
      text: "Error: Model service overloaded (529)",
      error: true,
      detail: "529 overloaded_error",
    })
    assert.equal(turnErrorEnOf("error", '401: {"message":"bad"}').text, "Error: Invalid or expired API key (401)")
    assert.deepEqual(turnErrorEnOf("aborted"), { text: "Stopped", error: false })
    assert.deepEqual(turnErrorEnOf("length"), { text: "Response truncated (length limit)", error: false })
    assert.deepEqual(turnErrorEnOf("error", ""), { text: "Error: Unknown error", error: true })
  })
})

describe("model/transcriptView.ts: transcript -> PiTranscript", () => {
  test("compaction summary receipt rewrites title to 'Context compacted'; branch summary stays unchanged", () => {
    const [c, b] = piItemsOf([
      { kind: "summary", key: "s1", title: "Earlier conversation collapsed", text: "summary" },
      { kind: "summary", key: "s2", title: "Branch summary", text: "summary" },
    ])
    assert.equal(c.title, "Context compacted")
    assert.equal(b.title, "Branch summary")
  })
  test("piItemsOf copies edit patch into details.patch (G5); leaves write and unchanged entries identical", () => {
    const items = piItemsOf(R1_ITEMS)
    const blocks = items.flatMap((x) => (x.kind === "assistant" ? x.blocks : []))
    const edit = blocks.find((b) => b.kind === "tool" && b.id === "toolu_01Kp2q")
    assert.ok(edit.details.patch.startsWith(`--- ${VIEWPORT_PATH}`))
    const write = blocks.find((b) => b.kind === "tool" && b.id === "toolu_01W3n8")
    assert.equal(write.details, undefined)
    assert.equal(items[0], R1_ITEMS[0], "user entry kept by reference")
    const noPatch = R1_ITEMS.findIndex((x) => x.kind === "assistant" && x.blocks.every((b) => b.kind !== "tool" || !b.patch))
    assert.equal(items[noPatch], R1_ITEMS[noPatch])
  })
  test("piItemsOf attaches observedMs to thinking block when observed", () => {
    const key = thinkingKey("a-r1-47", 0)
    const items = piItemsOf(CONVO_DONE, new Map([[key, 6 * S]]))
    assert.equal(items[1].blocks[0].observedMs, 6 * S)
    assert.equal(piItemsOf(CONVO_DONE)[1].blocks[0].observedMs, undefined)
  })
  test("a live tail leaves earlier patch and thinking cards stable without reusing another reading", () => {
    const patch = { kind: "tool", name: "edit", id: "e", patch: "@@ -1 +1 @@\n-before\n+after" }
    const item = { kind: "assistant", key: "a1", blocks: [{ kind: "thinking", text: "working" }, patch] }
    const key = thinkingKey(item.key, 0)
    const observed = new Map([[key, 1500]])
    const [first] = piItemsOf([item], observed)
    const [again] = piItemsOf([item, { kind: "assistant", key: "a2", live: true, blocks: [] }],
      new Map([[key, 1500], ["a2:0", 5]]))
    assert.equal(again, first)
    assert.equal(again.blocks[1].details.patch, patch.patch)
    observed.set(key, 2300)
    const [changed] = piItemsOf([item], observed)
    assert.notEqual(changed, first)
    assert.equal(changed.blocks[0].observedMs, 2300)
    assert.equal(first.blocks[0].observedMs, 1500)
    const [restored] = piItemsOf([item])
    assert.equal(restored.blocks[0].observedMs, undefined)
    assert.equal(piItemsOf([item])[0], restored)
    const [other] = piItemsOf([{ ...item, blocks: [{ ...patch, patch: "other file" }] }])
    assert.equal(other.blocks[0].details.patch, "other file")
    assert.equal(item.blocks[1].details, undefined)
    assert.equal(item.blocks[0].observedMs, undefined)
  })
  test("runningOf starts at last user message; hides line while waiting for user approval", () => {
    assert.equal(turnStartOf(R1_STREAMING_ITEMS), MOCK_NOW - 42 * S)
    assert.deepEqual(runningOf(R1_STREAMING_ITEMS, true, false), { since: MOCK_NOW - 42 * S, line: true })
    assert.deepEqual(runningOf(CONVO_APPROVAL, true, true), { since: MOCK_NOW - 190 * S, line: false })
    assert.equal(runningOf(R1_ITEMS, false, false), null)
    const noStamp = [{ kind: "user", key: "u", text: "hi", images: [] }]
    assert.deepEqual(runningOf(noStamp, true, false), { since: null, line: true }, "never fabricates elapsed time without timestamp")
  })
  test("liveExpandedOf expands active thinking + running terminal while running, collapsed when pane or approval is open", () => {
    assert.deepEqual(liveExpandedOf(R1_STREAMING_ITEMS, { running: true, waiting: false, paneOpen: false }), ["a-r1-51:0", LIVE_TEST_ID])
    assert.deepEqual(liveExpandedOf(R1_STREAMING_ITEMS, { running: true, waiting: false, paneOpen: true }), [])
    assert.deepEqual(liveExpandedOf(CONVO_APPROVAL, { running: true, waiting: true, paneOpen: false }), [])
  })
  test("liveExpandedOf expands failed terminal cards from the latest reply turn (excludes denied / timeout)", () => {
    assert.deepEqual(liveExpandedOf(CONVO_ERRORS, { running: false, waiting: false, paneOpen: false }), ["toolu_03Bs1a"])
    assert.deepEqual(liveExpandedOf(R1_ITEMS, { running: false, waiting: false, paneOpen: false }), [])
  })
  test("subagentsOf returns only queued/running agent_state entries with start times", () => {
    assert.deepEqual(subagentsOf(AGENTS), [{ name: "explorer", task: "Trace callers of useMobileViewport", startedAt: MOCK_NOW - 36 * S }])
    assert.deepEqual(subagentsOf([{ ...AGENTS[0], status: "succeeded" }]), [])
    assert.deepEqual(subagentsOf([]), [])
    assert.deepEqual(subagentsOf(undefined), [])
  })
  test("observeThinking skips already-active thinking on mount; tracks subsequent open->close transitions", () => {
    const thinking = (live, extra = []) => [
      { kind: "user", key: "u1", text: "q", images: [], timestamp: 1 },
      { kind: "assistant", key: "a1", live, blocks: [{ kind: "thinking", text: "**think**\n\nbody" }, ...extra] },
    ]
    const first = observeThinking(EMPTY_THINKING_CLOCK, thinking(true), 1000)
    assert.equal(first.started, true)
    assert.ok(first.skip.has("a1:0"), "skips thinking already active when page opened")
    const ended = observeThinking(first, thinking(true, [{ kind: "text", text: "answer" }]), 5000)
    assert.equal(ended.done.size, 0)
    // New thinking started after mount.
    const base = observeThinking(EMPTY_THINKING_CLOCK, [], 0)
    const items1 = thinking(true)
    const started = observeThinking(base, items1, 10_000)
    assert.equal(started.open.get("a1:0"), 10_000)
    assert.equal(observeThinking(started, items1, 11_000), started, "returns same reference when unchanged")
    const done = observeThinking(started, thinking(true, [{ kind: "text", text: "answer" }]), 16_000)
    assert.equal(done.done.get("a1:0"), 6000)
    assert.equal(done.open.size, 0)
    // Same-tick start and end records 1ms instead of falling back to untimed label.
    const quick = observeThinking(observeThinking(base, items1, 20_000), thinking(true, [{ kind: "text", text: "answer" }]), 20_000)
    assert.equal(quick.done.get("a1:0"), 1)
  })
  test("evicting old history forgets only its thinking observations", () => {
    const clock = {
      started: true, open: new Map([["current:0", 1000]]), done: new Map([["past:0", 70], ["kept:0", 80]]),
      skip: new Set(["past:1"]),
    }
    const rows = ["kept", "current"].map(key => ({
      kind: "assistant", key, live: key === "current", blocks: [{ kind: "thinking", text: key }],
    }))
    const next = observeThinking(clock, rows, 2000, true)
    assert.deepEqual([...next.done], [["kept:0", 80]])
    assert.equal(next.skip.size, 0)
    assert.equal(next.open.get("current:0"), 1000)
    assert.equal(clock.done.size, 2)
  })
  test("historyTopLineOf handles more / loading / error / done for matching room only", () => {
    const h = (status, truncated = true) => ({ room: "r-s6", status, error: "", truncated })
    assert.deepEqual(historyTopLineOf(h("error"), "r-s6"), { text: "Failed to load earlier messages", action: "load-earlier", actionText: "Retry" })
    assert.deepEqual(historyTopLineOf(h("more"), "r-s6"), { text: "Earlier messages haven't loaded yet", action: "load-earlier", actionText: "Load" })
    assert.equal(historyTopLineOf(h("loading"), "r-s6").spinner, true)
    assert.deepEqual(historyTopLineOf(h("done"), "r-s6"), { text: "Reached the beginning of the session" })
    assert.equal(historyTopLineOf(h("done", false), "r-s6"), null)
    assert.equal(historyTopLineOf({ ...h("error"), limit: "stale" }, "r-s6").actionText, "Refresh")
    assert.equal(historyTopLineOf({ ...h("error"), limit: "window" }, "r-s6").action, undefined)
    assert.equal(historyTopLineOf(h("error"), "r-s1"), null)
  })
  test("archiveTopLinesOf shows local archive note + omitted count, or unloaded placeholder", () => {
    assert.deepEqual(archiveTopLinesOf({ truncated: true, omitted: 22 }, "Mac Studio").map((x) => x.text), [
      "This is a record saved on the computer; it will be loaded On Mac Studio when you send the first message",
      "The 22 earlier messages aren't included on this page",
    ])
    assert.deepEqual(archiveTopLinesOf(null, "Mac Studio").map((x) => x.text), ["This session hasn't been loaded; it will be loaded On Mac Studio when you send the first message"])
  })
  test("outboxItemsOf emits only unsent entries not already echoed in transcript and excludes failed entries", () => {
    const at = 1_000
    const outbox = [
      { cid: "w1k2c9f0", text: "Also check landscape layout jumps", status: "queued", at },
      { cid: "w2aa0000", text: "Replaying, already echoed", status: "replaying", at },
      { cid: "w3bb0000", text: "Replay failed", status: "failed", at },
      { cid: "w4cc0000", text: "Replaying, not echoed yet", status: "replaying", at },
    ]
    const items = [...R1_ITEMS, { kind: "user", key: "e-9", text: "Replaying, already echoed", images: [], cid: "w2aa0000", status: "sending" }]
    const out = outboxItemsOf(outbox, items)
    assert.deepEqual(out.map((x) => x.cid), ["w1k2c9f0", "w4cc0000"])
    assert.deepEqual(out[0], {
      kind: "user",
      key: "outbox-w1k2c9f0",
      text: "Also check landscape layout jumps",
      images: [],
      timestamp: at,
      from: "remote",
      cid: "w1k2c9f0",
      outbox: true,
    })
    assert.deepEqual(outboxItemsOf([], items), [])
  })
  test("turnTextOf joins full Markdown text for the turn", () => {
    const text = turnTextOf(CONVO_DONE, "a-r1-49")
    assert.ok(text.startsWith("The collapse check only looked at height delta"))
    assert.ok(text.includes("## Changes"))
    assert.ok(text.endsWith("all 23 tests passed"))
    assert.equal(turnTextOf(CONVO_DONE, "nope"), "")
  })
})

describe("model/changesView.ts: changes view (changes-pane, G5)", () => {
  test("matches changesOfSession file set and +32/-9 totals; sorts most recently edited file first", () => {
    const view = changesViewOf(R1_ITEMS)
    const base = changesOfSession(R1_ITEMS)
    assert.deepEqual(base.files.map((f) => f.path), [KEYBOARD_TEST_PATH, VIEWPORT_PATH, CONVERSATION_PATH], "model sorts by first edit")
    assert.deepEqual(view.files.map((f) => f.path), [VIEWPORT_PATH, CONVERSATION_PATH, KEYBOARD_TEST_PATH], "view sorts by latest edit")
    assert.deepEqual(view.files.map((f) => f.edits), [2, 1, 1])
    assert.deepEqual([view.added, view.removed], [base.added, base.removed])
    assert.deepEqual([view.added, view.removed], [32, 9])
    assert.equal(view.truncated, false)
  })
  test("isNew marks files first touched by write (not edit)", () => {
    assert.deepEqual(changesViewOf(R1_ITEMS).files.map((f) => f.isNew), [false, false, true])
  })
  test("inserts 'N unchanged lines' fold bars from line gaps and 'Edit #2' separator for repeat edits", () => {
    const viewport = changesViewOf(R1_ITEMS).files[0]
    assert.deepEqual(viewport.rows[0], { kind: "fold", count: 29, label: "29 unchanged lines" }, "first change starts at line 30")
    const sep = viewport.rows.find((r) => r.kind === "fold" && r.variant === "plain")
    assert.deepEqual(sep, { kind: "fold", count: 0, label: "Edit #2", variant: "plain" })
    const folds = viewport.rows.filter((r) => r.kind === "fold" && !r.variant).map((r) => r.count)
    // First edit hunks (+30,9 / +47,9 / +63,17): gaps 8 and 7; second edit starts at line 52 -> gap 51.
    assert.deepEqual(folds, [29, 8, 7, 51])
  })
  test("foldRowsOf ignores deleted lines for numbering and passes through unnumbered rows", () => {
    const rows = [
      { kind: "context", n: 10, text: "a" },
      { kind: "del", n: 11, text: "b" },
      { kind: "add", n: 11, text: "c" },
      { kind: "del", n: 20, text: "d" },
      { kind: "context", n: 21, text: "e" },
    ]
    assert.deepEqual(foldRowsOf(rows).map((r) => (r.kind === "fold" ? `fold${r.count}` : r.kind)), ["fold9", "context", "del", "add", "fold9", "del", "context"])
    const noNumbers = [{ kind: "del", n: null, text: "x" }, { kind: "add", n: null, text: "y" }]
    assert.deepEqual(foldRowsOf(noNumbers), noNumbers)
  })
  test("patchTruncated propagates to file and view; returns null when no files edited", () => {
    const item = {
      kind: "assistant",
      key: "a",
      blocks: [{ kind: "tool", id: "t", name: "edit", argsText: "", input: { path: "x.ts" }, outputText: "", state: "output-available", patch: "@@ -1,1 +1,1 @@\n-a\n+b\n", patchTruncated: true }],
    }
    const view = changesViewOf([item])
    assert.equal(view.files[0].truncated, true)
    assert.equal(view.truncated, true)
    assert.equal(changesViewOf([]), null)
    assert.equal(changesViewOf(CONVO_ERRORS), null)
  })
})

describe("model/filePayload.ts: get_file response (G10, matching extension readFileInRoot)", () => {
  test("accepts extension contract {name,mimeType,size,encoding,data,truncated}", () => {
    const p = filePayloadOf(FILE_RESULT)
    assert.equal(p.name, "useMobileViewport.ts")
    assert.equal(p.encoding, "utf8")
    assert.equal(p.size, new TextEncoder().encode(p.data).length)
    assert.equal(fileKindOf(p), "text")
    assert.equal(fileImageSrcOf(p), "")
  })
  test("rejects malformed payloads; treats invalid size as null; detects base64 images vs binary", () => {
    assert.equal(filePayloadOf({ name: "a" }), null)
    assert.equal(filePayloadOf({ data: "x", encoding: "utf-8" }), null, "extension sends utf8, not utf-8")
    assert.equal(filePayloadOf({ data: "x", encoding: "utf8", size: -1 }).size, null)
    const img = filePayloadOf({ name: "a.png", mimeType: "image/png", size: 3, encoding: "base64", data: "AAA", truncated: false })
    assert.equal(fileKindOf(img), "image")
    assert.equal(fileImageSrcOf(img), "data:image/png;base64,AAA")
    assert.equal(fileKindOf({ ...img, mimeType: "application/zip" }), "binary")
  })
  test("uses the host size for previews and excludes base64 padding when the original size is unknown", () => {
    const body = data => filePayloadOf({ encoding: "base64", data })
    for (const [data, bytes] of [["AA==", 1], ["AAE=", 2], ["A A E\n", 2], ["AAEC", 3], ["", 0]]) {
      assert.equal(filePayloadBytes(body(data)), bytes)
    }
    assert.equal(filePayloadBytes(filePayloadOf({ encoding: "utf8", data: "中📄" })), 7)
    assert.equal(filePayloadBytes({ ...body("AA=="), size: 512, truncated: true }), 512)
  })
  test("fileErrorTextOf uses fixed copy for known codes, raw text for unsupported, and generic fallback", () => {
    assert.equal(fileErrorTextOf(Object.assign(new Error("File not found"), { code: "not_found" })), "File not found: check that the path is inside the current session directory")
    assert.equal(fileErrorTextOf(Object.assign(new Error("Binary files cannot be previewed"), { code: "unsupported" })), "Binary files cannot be previewed")
    assert.equal(fileErrorTextOf(new Error("boom")), "boom")
    assert.equal(fileErrorTextOf(null), "Failed to read file. Please try again")
  })
})

describe("model/approvalReceipt.ts + dialogCardState: approval card receipts (M-06)", () => {
  const now = MOCK_NOW
  test("open card: local sent status maps to sending and still blocks composer", () => {
    assert.equal(approvalReceiptOf("dlg-7f3", null), null)
    const sent = approvalReceiptOf("dlg-7f3", { status: "sent", at: now })
    assert.equal(sent.status, "sending")
    assert.equal(dialogCardState(APPROVAL_DIALOG, sent, now).state, "sending")
    assert.equal(dialogCardState(APPROVAL_DIALOG, sent, now).blocksComposer, true, "answer in flight keeps composer disabled")
    const gone = approvalReceiptOf("dlg-7f3", { status: "answered-elsewhere", at: now })
    assert.equal(dialogCardState(APPROVAL_DIALOG, gone, now).blocksComposer, false)
  })
  test("closed card: denied receipt wins with reason; local answer clears; near deadline marks expired; else answered-elsewhere", () => {
    const denied = [{ dialogId: "dlg-7f3", note: "Hold off for now" }]
    assert.deepEqual(approvalEndedOf(APPROVAL_DIALOG, { status: "sent", at: now }, denied, now), {
      receipt: { dialogId: "dlg-7f3", status: "denied", at: now },
      note: "Hold off for now",
    })
    assert.equal(approvalEndedOf(APPROVAL_DIALOG, { status: "sent", at: now }, [], now), null)
    const deadline = APPROVAL_DIALOG.startedAt + APPROVAL_DIALOG.timeout
    assert.equal(approvalEndedOf(APPROVAL_DIALOG, null, [], deadline - 500).receipt.status, "expired", "within 1s of deadline counts as expired")
    assert.equal(approvalEndedOf(APPROVAL_DIALOG, null, [], now).receipt.status, "answered-elsewhere")
    assert.equal(approvalEndedOf({ ...APPROVAL_DIALOG, timeout: undefined }, null, [], now + 10 * M).receipt.status, "answered-elsewhere", "no timeout never expires")
  })
})

describe("source contracts (lane b containers and components)", () => {
  const containers = ["TranscriptContainer", "ApprovalContainer", "PaneContainer", "TaskPanelContainer"]
  test("lane b containers no longer reference PiStub or dev gallery mocks", () => {
    for (const name of containers) {
      const src = code(read(`ui/src/pi/containers/${name}.tsx`))
      assert.doesNotMatch(src, /PiStub|stub"/, name)
      assert.doesNotMatch(read(`ui/src/pi/containers/${name}.tsx`), /pi\/dev\/|MOCK_/, name)
    }
    for (const file of ["useTranscriptStick.ts"]) assert.doesNotMatch(read(`ui/src/pi/hooks/${file}`), /pi\/dev\/|MOCK_/)
    for (const file of ["turnError.ts", "transcriptView.ts", "changesView.ts", "filePayload.ts", "approvalReceipt.ts"]) {
      assert.doesNotMatch(read(`ui/src/pi/model/${file}`), /pi\/dev\/|MOCK_/, file)
    }
  })
  test("PiProse renders via react-markdown + remark-gfm with streaming split for unclosed fences", () => {
    const src = code(read("ui/src/components/pi/conversation/PiProse.tsx"))
    assert.match(src, /from "react-markdown"/)
    assert.match(src, /from "remark-gfm"/)
    assert.match(src, /splitStreamingMarkdown\(/)
    assert.match(src, /parseStreamingTail\(/)
    assert.match(src, /open-code/)
  })
  test("copy button writes clipboard via piCopyText; stick state passes through useTranscriptStick", () => {
    assert.match(code(read("ui/src/components/pi/conversation/PiCodeBlock.tsx")), /piCopyText\(text\)/)
    assert.match(code(read("ui/src/pi/containers/TranscriptContainer.tsx")), /piTranscriptStick\.report/)
    assert.match(code(read("ui/src/pi/hooks/useTranscriptStick.ts")), /export function useTranscriptStick\(\): PiTranscriptStick/)
  })
  test("PiProseNode fence lang allows arbitrary string", () => {
    assert.match(read("ui/src/components/pi/shared/types.ts"), /\| \{ code: string; lang\?: string \}/)
  })
})
