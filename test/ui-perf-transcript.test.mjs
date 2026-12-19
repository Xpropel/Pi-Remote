// Pure-logic regression for UI/perf medium-3 (bash-delta batching + per-item cap) and medium-4 (prepend cap + incremental byte accounting).
// No browser or React; Node >= 22.18 strips TS types natively to import .ts sources directly.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  BASH_OUTPUT_MAX_CHARS,
  SNAPSHOT_CONTENT_BLOCKS_MAX,
  SNAPSHOT_IMAGES_MAX,
  SNAPSHOT_TASKS_MAX,
  backfillInfoOf,
  bashOutputTail,
  emptyTranscript,
  estimateItemBytes,
  imagesOf,
  reduceTranscript,
  textOf,
  TRANSCRIPT_BACKFILL_MAX_BYTES,
  TRANSCRIPT_BACKFILL_MAX_ITEMS,
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_ITEMS,
} from "../ui/src/relay/transcript.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip /* *\/ and // comments without touching "https://" inside strings */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

let ts = 1700000000000
const stamp = () => (ts += 1000)
const user = (text = "question") => ({ role: "user", content: [{ type: "text", text }], timestamp: stamp() })
const bashExecution = (output, command = "ls") => ({ role: "bashExecution", command, output, exitCode: 0, timestamp: stamp() })
const totalBytes = (state) => state.items.reduce((sum, item) => sum + estimateItemBytes(item), 0)
const bashItems = (state) => state.items.filter((item) => item.kind === "bash")

describe("medium-3: per-item bash output cap (keeps tail) + batch action", () => {
  test("bashOutputTail: returns short strings verbatim and caps long output to tail", () => {
    const short = "abc"
    assert.equal(bashOutputTail(short), short)
    const long = "x".repeat(BASH_OUTPUT_MAX_CHARS + 5000)
    const tail = bashOutputTail(long)
    assert.equal(tail.length, BASH_OUTPUT_MAX_CHARS)
    assert.equal(tail, long.slice(5000), "keeps trailing (latest) output")
    assert.equal(long.endsWith(tail), true)
  })

  test("bash-delta: appends per frame and truncates oversized output to keep byte accounting bounded", () => {
    let state = reduceTranscript(emptyTranscript(), { type: "bash-delta", delta: "line 1\n" })
    assert.equal(bashItems(state).length, 1)
    assert.equal(bashItems(state)[0].output, "line 1\n")
    state = reduceTranscript(state, { type: "bash-delta", delta: "line 2\n" })
    assert.equal(bashItems(state)[0].output, "line 1\nline 2\n")

    const huge = "y".repeat(BASH_OUTPUT_MAX_CHARS + 1000)
    state = reduceTranscript(state, { type: "bash-delta", delta: huge })
    assert.equal(bashItems(state)[0].output.length, BASH_OUTPUT_MAX_CHARS)
    assert.equal(bashItems(state)[0].output, huge.slice(0, BASH_OUTPUT_MAX_CHARS + 1000).slice(-BASH_OUTPUT_MAX_CHARS))
    assert.ok(totalBytes(state) < TRANSCRIPT_MAX_BYTES, "transcript stays inside global byte cap")
  })

  test("bash-delta-batch: equivalent to sequential bash-delta calls in a single bubble", () => {
    const parts = ["a\n", "", "b\n", "c"]
    let step = emptyTranscript()
    for (const delta of parts) step = reduceTranscript(step, { type: "bash-delta", delta })
    const batch = reduceTranscript(emptyTranscript(), { type: "bash-delta-batch", deltas: parts })
    assert.deepEqual(batch.items, step.items)
    assert.equal(bashItems(batch).length, 1)
    assert.equal(bashItems(batch)[0].output, "a\nb\nc")
    const empty = emptyTranscript()
    assert.equal(reduceTranscript(empty, { type: "bash-delta-batch", deltas: [] }), empty, "empty batch is a no-op")
  })

  test("bash-delta-batch: appends to existing output bubble and caps at tail", () => {
    let state = reduceTranscript(emptyTranscript(), { type: "bash-delta", delta: "head\n" })
    const huge = "z".repeat(BASH_OUTPUT_MAX_CHARS + 10)
    state = reduceTranscript(state, { type: "bash-delta-batch", deltas: ["mid\n", huge] })
    const output = bashItems(state)[0].output
    assert.equal(output.length, BASH_OUTPUT_MAX_CHARS)
    assert.equal(output.endsWith(huge.slice(-10)), true)
  })

  test("settled bashExecution output is also tail-capped", () => {
    const huge = "q".repeat(BASH_OUTPUT_MAX_CHARS + 700)
    const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [bashExecution(huge)] })
    const [item] = bashItems(state)
    assert.equal(item.output.length, BASH_OUTPUT_MAX_CHARS)
    assert.equal(item.output, huge.slice(-BASH_OUTPUT_MAX_CHARS))
  })

  test("reducer exposes bash-delta-batch action contract consumed by useRelay.ts", () => {
    const src = code(read("ui/src/relay/transcript.ts"))
    assert.match(src, /type: "bash-delta-batch"; deltas: string\[\]/)
    assert.match(src, /case "bash-delta-batch"/)
    assert.match(src, /bashOutputTail\(item\.output \+ delta\)/)
    // Per-item cap ensures convergence since trimTranscript protects active bash output
    assert.match(src, /function trimTranscript\(d: Draft, itemsMax: number = TRANSCRIPT_MAX_ITEMS, bytesMax: number = TRANSCRIPT_MAX_BYTES\)/)
  })
})

describe("medium-4: prepend backfill hard cap + incremental byte accounting", () => {
  test("backfill limits exceed normal limits by more than one 300-item page", () => {
    assert.ok(TRANSCRIPT_BACKFILL_MAX_ITEMS > TRANSCRIPT_MAX_ITEMS)
    assert.ok(TRANSCRIPT_BACKFILL_MAX_ITEMS - TRANSCRIPT_MAX_ITEMS >= 300 * 5)
    assert.ok(TRANSCRIPT_BACKFILL_MAX_BYTES > TRANSCRIPT_MAX_BYTES)
  })

  test("prepending within budget does not trim; head increments and trimmed stays 0", () => {
    const held = [user("Second question"), bashExecution("README.md"), user("Third question")]
    let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: held })
    const before = state.items.length
    state = reduceTranscript(state, { type: "prepend", messages: [user("First question")] })
    assert.equal(state.items.length, before + 1)
    assert.equal(state.items[0].kind, "user")
    assert.deepEqual(backfillInfoOf(state), { head: 1, trimmed: 0 })
  })

  test("prepending past byte budget evicts from head and records trimmed count", () => {
    const held = [user("Tail message")]
    let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: held })
    // Single page exceeds backfill byte budget (UTF-16 estimated at 2 bytes/char)
    const huge = "X".repeat(Math.floor(TRANSCRIPT_BACKFILL_MAX_BYTES / 2) + 1000)
    state = reduceTranscript(state, { type: "prepend", messages: [user(huge)] })
    assert.equal(state.items.length, 1, "oversized prepended page evicted from head")
    assert.ok(backfillInfoOf(state).trimmed >= 1, "evicted items recorded in trimmed")
    assert.ok(totalBytes(state) <= TRANSCRIPT_BACKFILL_MAX_BYTES)
  })

  test("incremental byte total stays accurate: normal trim after prepend returns within global cap", () => {
    // 9 x 1.2MB items on snapshot -> trimmed within global cap
    const chunk = "A".repeat(600_000) // ~1.2MB
    const held = Array.from({ length: 9 }, () => user(chunk))
    let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: held })
    assert.ok(state.items.length < 9, "head entries exceeding 8MB are trimmed")
    assert.ok(totalBytes(state) <= TRANSCRIPT_MAX_BYTES)
    // Prepending beyond backfill budget trims at head
    let more = state
    for (let i = 0; i < 6; i += 1) more = reduceTranscript(more, { type: "prepend", messages: [user(chunk)] })
    assert.ok(totalBytes(more) <= TRANSCRIPT_BACKFILL_MAX_BYTES)
    assert.ok(backfillInfoOf(more).trimmed > 0)
    // Normal append triggers global cap trim matching real byte sum
    const trimmed = reduceTranscript(more, { type: "append", messages: [user("wrap-up")] })
    assert.ok(totalBytes(trimmed) <= TRANSCRIPT_MAX_BYTES)
  })
})

// UI low-risk 18: cap block/image/task counts in snapshot parsers so oversized snapshots cannot expand unboundedly before trimTranscript.
describe("UI low-risk 18: snapshot parser item caps", () => {
  test("textOf: joins at most SNAPSHOT_CONTENT_BLOCKS_MAX blocks", () => {
    const content = Array.from({ length: SNAPSHOT_CONTENT_BLOCKS_MAX + 5 }, (_, index) => ({ type: "text", text: `t${index}` }))
    const text = textOf(content)
    const lines = text.split("\n")
    assert.equal(lines.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
    assert.equal(lines[0], "t0")
    assert.equal(lines[lines.length - 1], `t${SNAPSHOT_CONTENT_BLOCKS_MAX - 1}`)
    // Small arrays unchanged (filters empty strings, passes plain strings through)
    assert.equal(textOf([{ type: "text", text: "a" }, { type: "text", text: "" }, { type: "text", text: "b" }]), "a\nb")
    assert.equal(textOf("plain string"), "plain string")
  })

  test("imagesOf: parses at most SNAPSHOT_IMAGES_MAX images per message", () => {
    const content = Array.from({ length: SNAPSHOT_IMAGES_MAX + 3 }, () => ({ type: "image", mimeType: "image/png", data: "QUJD" }))
    const images = imagesOf(content)
    assert.equal(images.length, SNAPSHOT_IMAGES_MAX)
    assert.equal(images[0].mimeType, "image/png")
    // Image placed after huge run of text blocks is ignored past SNAPSHOT_CONTENT_BLOCKS_MAX
    const behind = Array.from({ length: SNAPSHOT_CONTENT_BLOCKS_MAX + 1 }, () => ({ type: "text", text: "x" }))
    behind.push({ type: "image", mimeType: "image/png", data: "QUJD" })
    assert.deepEqual(imagesOf(behind), [], "images beyond block cap are not parsed")
  })

  test("assistant snapshot: caps content blocks and drops tail", () => {
    const content = Array.from({ length: SNAPSHOT_CONTENT_BLOCKS_MAX + 3 }, (_, index) => ({ type: "text", text: `b${index}` }))
    const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [{ role: "assistant", content, timestamp: stamp(), model: "m" }] })
    const item = state.items[0]
    assert.equal(item.kind, "assistant")
    assert.equal(item.blocks.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
    assert.equal(item.blocks[item.blocks.length - 1].text, `b${SNAPSHOT_CONTENT_BLOCKS_MAX - 1}`)
  })

  test("toolResult snapshot: caps tasks array length", () => {
    const tasks = Array.from({ length: SNAPSHOT_TASKS_MAX + 10 }, (_, index) => ({ content: `Task ${index}`, status: "pending" }))
    const message = {
      role: "toolResult",
      toolName: "todo",
      content: [{ type: "text", text: "ok" }],
      details: { tasks },
      isError: false,
      timestamp: stamp(),
    }
    const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [message] })
    const block = state.items[0].blocks[0]
    assert.equal(block.kind, "tool")
    assert.equal(block.tasks.length, SNAPSHOT_TASKS_MAX)
    assert.equal(block.tasks[block.tasks.length - 1].content, `Task ${SNAPSHOT_TASKS_MAX - 1}`)
  })
})
