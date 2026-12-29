// Pure-logic regression for UI/perf medium-3 (bash-delta batching + per-item cap) and bounded history and byte accounting.
// No browser or React; Node >= 22.18 strips TS types natively to import .ts sources directly.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  BASH_OUTPUT_MAX_CHARS,
  LIVE_TEXT_MAX_CHARS,
  SNAPSHOT_CONTENT_BLOCKS_MAX,
  SNAPSHOT_IMAGES_MAX,
  SNAPSHOT_TASKS_MAX,
  bashOutputTail,
  emptyTranscript,
  estimateItemBytes,
  historyDroppedOf,
  imagesOf,
  reduceTranscript,
  textOf,
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_ITEMS,
} from "../ui/src/relay/transcript.ts"
import { terminalOutputRuns } from "../ui/src/components/pi/conversation/terminalOutput.ts"
import { createTranscriptBatch } from "../ui/src/relay/transcriptBatch.ts"
import { TRANSCRIPT_DELTA_FLUSH_MS, TRANSCRIPT_DELTA_MAX_PENDING } from "../ui/src/relay/relayTypes.ts"
import { PI_TRANSCRIPT_WINDOW, TRANSCRIPT_OVERLAP } from "../ui/src/pi/model/transcriptWindow.ts"

import { earlierPage, newerPage, positionedPage } from "../ui/src/pi/model/readingPage.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip /* *\/ and // comments without touching "https://" inside strings */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

let ts = 1700000000000
const stamp = () => (ts += 1000)
const user = (text = "question") => ({ role: "user", content: [{ type: "text", text }], timestamp: stamp() })
const bashExecution = (output, command = "ls") => ({ role: "bashExecution", command, output, exitCode: 0, timestamp: stamp() })
const totalBytes = (state) => state.items.reduce((sum, item) => sum + estimateItemBytes(item), 0)

test("a complete server snapshot can still omit local history before any page was fetched", () => {
  const large = "x".repeat(512 * 1024)
  const items = Array.from({ length: 12 }, () => user(large))
  const initial = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: items })
  assert(initial.items.length < items.length)
  assert.equal(historyDroppedOf(initial), items.length - initial.items.length)
  const appended = reduceTranscript(initial, { type: "append", messages: [user(large)] })
  assert.equal(historyDroppedOf(appended), historyDroppedOf(initial) + 1)
  const replaced = reduceTranscript(appended, { type: "snapshot", messages: [user("New branch")] })
  assert.equal(historyDroppedOf(replaced), 0)
})

for (const slots of [1, 80]) {
  test("a large streamed reply preserves earlier messages and accepts its authoritative end across " + slots + " blocks", () => {
    const prior = Array.from({ length: 35 }, (_, i) => user("Earlier " + i))
    let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: prior })
    const start = { role: "assistant", timestamp: stamp(), content: [], stopReason: "pending" }
    state = reduceTranscript(state, { type: "message-start", message: start })
    for (let i = 0; i < 80; i++) {
      const delta = (i === 0 ? "始" : "") + "💬".repeat(82 * 1024) + (i === 79 ? "終" : "")
      state = reduceTranscript(state, { type: "message-update", event: { type: "text_delta", contentIndex: i % slots, delta } })
      assert.equal(state.items.length, prior.length + 1)
      assert.ok(totalBytes(state) <= TRANSCRIPT_MAX_BYTES)
    }
    const draft = state.items.at(-1)
    assert.equal(draft.truncated, true)
    assert.equal(draft.blocks.length, slots)
    const shown = draft.blocks.map(block => block.text).join("")
    assert(shown.startsWith("始") && shown.endsWith("終"))
    assert.equal(shown.split("…").length, 2)
    assert(shown.length <= LIVE_TEXT_MAX_CHARS)
    assert.equal(shown.isWellFormed(), true)
    state = reduceTranscript(state, { type: "message-end", message: { ...start, stopReason: "stop", content: "Complete answer" } })
    assert.equal(state.items.length, prior.length + 1)
    assert.equal(state.items[0].text, "Earlier 0")
    assert.equal(state.items.at(-1).truncated, undefined)
    assert.equal(state.items.at(-1).blocks[0].text, "Complete answer")
  })
}

test("a large assistant message keeps whole emoji on both sides of live and completed excerpts", () => {
  const first = "h".repeat(192 * 1024 - 1)
  const last = "t".repeat(64 * 1024 - 1)
  const text = first + "🌿" + "省".repeat(4 * 1024 * 1024) + "🎋" + last
  const message = { role: "assistant", timestamp: stamp(), content: [], stopReason: "pending" }
  const initial = reduceTranscript(emptyTranscript(), { type: "message-start", message })
  const live = reduceTranscript(initial, { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: text } })
  const end = { ...message, stopReason: "stop", content: [{ type: "text", text }] }
  const settled = reduceTranscript(live, { type: "message-end", message: end })
  const snapshot = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [end] })
  for (const state of [live, settled, snapshot]) {
    const item = state.items[0]
    assert.equal(item.truncated, true)
    const value = item.blocks[0].text
    assert.equal(value.length, first.length + last.length + 3)
    assert.equal(value, first + "\n…\n" + last)
    assert.ok(value.isWellFormed())
  }
})

test("batched updates keep intermediate trimming, slot order and immutable earlier blocks", () => {
  const state = reduceTranscript(emptyTranscript(), { type: "message-start", message: {
    role: "assistant", content: [
      { type: "text", text: "prefix" },
      { type: "thinking", thinking: "🙂".repeat(LIVE_TEXT_MAX_CHARS / 2 - 30) },
      { type: "toolCall", name: "read", id: "known", arguments: { path: "example.md" } },
    ],
  } })
  const original = state.items[0].blocks
  for (const block of original) Object.freeze(block)
  Object.freeze(original)
  const events = [
    { type: "text_delta", contentIndex: 0, delta: "a".repeat(400) },
    { type: "text_end", contentIndex: 0, content: "done" },
    { type: "toolcall_delta", contentIndex: 1830, id: "absent", delta: "ignore" },
    { type: "toolcall_delta", id: "known", delta: "{" },
    { type: "thinking_delta", contentIndex: 1, delta: "still thinking" },
    { type: "text_delta", contentIndex: 5, delta: "last" },
    { type: "toolcall_start", contentIndex: 1, id: "next", toolName: "ls" },
  ]
  const sequential = events.reduce((s, event) => reduceTranscript(s, { type: "message-update", event }), state)
  const batch = reduceTranscript(state, { type: "message-update-batch", events })
  assert.deepEqual(batch, sequential)
  assert.equal(batch.items[0].truncated, true)
  assert.equal(batch.items[0].blocks.length, 6)
  assert.equal(batch.items[0].blocks[2].argsText, "{")
  assert.equal(batch.items[0].blocks[3].text, "")
  assert.equal(original[2].argsText, "")
})

test("a burst of text leaves completed tool cards alone until the batch commits", () => {
  const state = reduceTranscript(emptyTranscript(), { type: "message-start", message: {
    role: "assistant", content: [{ type: "toolCall", name: "read", id: "one", arguments: {} }],
  } })
  let reads = 0
  const tool = state.items[0].blocks[0]
  Object.defineProperty(tool, "name", { get: () => { reads++; return "read" } })
  const events = Array.from({ length: 512 }, () => ({ type: "text_delta", contentIndex: 1, delta: "x" }))
  const next = reduceTranscript(state, { type: "message-update-batch", events })
  assert.equal(next.items[0].blocks[1].text.length, events.length)
  assert.equal(next.items[0].blocks[0], tool)
  assert.ok(reads <= 4, "unchanged tool metadata was read " + reads + " times")
})

test("a large pending snapshot and a late content index keep the visible timeline aligned", () => {
  const pending = { role: "assistant", timestamp: stamp(), stopReason: "pending", content: "a".repeat(5 * 1024 * 1024) }
  const before = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [user("Earlier"), pending] })
  assert.equal(before.items[0].text, "Earlier")
  assert.equal(before.items.length, 2)
  assert.equal(before.items[1].truncated, true)
  const after = reduceTranscript(before, { type: "message-update", event: { type: "text_delta", contentIndex: 3, delta: "latest" } })
  assert.equal(after.items[1].blocks.length, 4)
  assert.equal(after.items[1].blocks[3].text, "latest")
  assert.equal(after.items[1].blocks[1].text, "")
  for (const contentIndex of [-1, 0.5, SNAPSHOT_CONTENT_BLOCKS_MAX]) {
    const event = { type: "text_delta", contentIndex, delta: "invalid" }
    assert.equal(reduceTranscript(after, { type: "message-update", event }), after)
  }
})
const bashItems = (state) => state.items.filter((item) => item.kind === "bash")

test("terminal text runs preserve blank lines, errors and the exact tail across both streams", () => {
  const samples = ["", "\n", "a", "\na\n", "first\n\nlast\n\n", "🍵\r\nok\r\n", "长".repeat(4095) + "🍵\n\nend\n"]
  const lines = (text, error) => text ? text.replace(/\n$/, "").split("\n").map(text => ({ text, error })) : []
  for (const out of samples) for (const err of samples) for (const n of [undefined, 1, 2, 4, 10]) {
    const rows = [...lines(out, false), ...lines(err, true)]
    const window = n ? rows.slice(-n) : rows
    const runs = terminalOutputRuns(out, err, n)
    assert.deepEqual(runs.flatMap(({ text, error }) => text.split("\n").map(text => ({ text, error }))), window)
    assert.deepEqual(terminalOutputRuns(out, err, n, true),
      window.map((row, i) => ({ ...row, line: rows.length - window.length + i + 1 })))
  }
})

test("long terminal logs use stable whole-line groups without losing the start or the latest output", () => {
  const text = "🍵 first\n" + "x\n".repeat(95_000) + "last"
  const runs = terminalOutputRuns(text)
  assert.ok(runs.length < 50)
  assert.equal(runs.map(run => run.text).join("\n"), text)
  const extended = terminalOutputRuns(text + " line\n")
  assert.deepEqual(extended.slice(0, -1), runs.slice(0, -1))
  assert.deepEqual(terminalOutputRuns(text, "done\n", 4), [
    { text: "x\nx\nlast", error: false }, { text: "done", error: true },
  ])
})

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

  test("a terminal cut never keeps only the second half of an emoji, including across frame boundaries", () => {
    const tail = "x".repeat(BASH_OUTPUT_MAX_CHARS - 1)
    const output = "prefix🐾" + tail
    const single = reduceTranscript(emptyTranscript(), { type: "bash-delta", delta: output })
    assert.equal(bashOutputTail(output), tail)
    assert.equal(bashItems(single)[0].output, tail)
    for (const parts of [["prefix🐾", tail], ["prefix\ud83d", "\udc3e" + tail]]) {
      let sequential = emptyTranscript()
      for (const delta of parts) sequential = reduceTranscript(sequential, { type: "bash-delta", delta })
      const grouped = reduceTranscript(emptyTranscript(), { type: "bash-delta-batch", deltas: parts })
      assert.equal(bashItems(sequential)[0].output, tail)
      assert.deepEqual(grouped, sequential)
    }
    const exact = "🐾" + tail.slice(1)
    assert.equal(bashOutputTail("extra" + exact), exact, "keep a whole pair when it fits exactly")
    const settled = reduceTranscript(single, { type: "message-end", message: bashExecution(output) })
    assert.equal(bashItems(settled).length, 1)
    assert.equal(bashItems(settled)[0].output, tail)
    assert.equal(settled.bashKey, null)
    const replay = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [bashExecution(output)] })
    assert.equal(bashItems(replay)[0].output, tail)
  })

  test("a large chunk cannot bring back an earlier character after a surrogate was trimmed", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const suffix = "x".repeat(BASH_OUTPUT_MAX_CHARS - 1)
    const output = "z".repeat(2 * BASH_OUTPUT_MAX_CHARS) + "🐾" + suffix
    let state = emptyTranscript()
    const batch = createTranscriptBatch(action => { state = reduceTranscript(state, action) })
    batch.dispatch({ type: "bash-delta", delta: "obsolete" })
    batch.dispatch({ type: "bash-delta", delta: "earlier" })
    batch.dispatch({ type: "bash-delta", delta: output })
    assert.equal(bashItems(state)[0].output, suffix)
    const confirmed = "q".repeat(2 * BASH_OUTPUT_MAX_CHARS) + "🚀" + suffix
    batch.dispatch({ type: "message-end", message: bashExecution(confirmed) })
    assert.equal(bashItems(state)[0].output, suffix)
    assert.equal(state.bashKey, null)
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
    const full = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: Array.from({ length: TRANSCRIPT_MAX_ITEMS }, () => user()) })
    const active = reduceTranscript(full, { type: "bash-delta-batch", deltas: ["x".repeat(BASH_OUTPUT_MAX_CHARS), "done"] })
    assert.equal(active.items.length, TRANSCRIPT_MAX_ITEMS)
    assert.ok(active.items.at(-1).output.endsWith("done"))
    assert.equal(historyDroppedOf(active), 1)
  })
})

describe("relay streaming dispatch", () => {
  test("one timer batches consecutive Bash deltas without delaying the first deadline", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const actions = []
    const batch = createTranscriptBatch(action => actions.push(action))
    batch.dispatch({ type: "bash-delta", delta: "first\n" })
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS - 1)
    for (let i = 0; i < 250; i++) batch.dispatch({ type: "bash-delta", delta: "line " + i + "\n" })
    assert.deepEqual(actions, [{ type: "bash-delta", delta: "first\n" }], "the first line is immediate")
    t.mock.timers.tick(1)
    assert.equal(actions.length, 2)
    assert.equal(actions[1].type, "bash-delta-batch")
    assert.equal(actions[1].deltas.length, 250)
    assert.equal(actions[1].deltas.at(-1), "line 249\n")
    batch.dispatch({ type: "bash-delta", delta: "" })
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS)
    assert.equal(actions.length, 2)
    batch.dispatch({ type: "bash-delta", delta: "single line" })
    assert.deepEqual(actions[2], { type: "bash-delta", delta: "single line" })
  })

  test("assistant deltas retain their existing deadline and queue limit", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const actions = []
    const batch = createTranscriptBatch(action => actions.push(action))
    const text = delta => ({ type: "message-update", event: { type: "text_delta", delta } })
    batch.dispatch(text("typing"))
    assert.equal(actions.length, 0)
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS)
    assert.deepEqual(actions.shift(), { type: "message-update-batch", events: [text("typing").event] })
    for (let i = 0; i < TRANSCRIPT_DELTA_MAX_PENDING; i++) batch.dispatch(text("x"))
    assert.equal(actions.length, 1)
    assert.equal(actions[0].events.length, TRANSCRIPT_DELTA_MAX_PENDING)
    batch.clear()
  })

  test("assistant, tool, shell and reconnect boundaries preserve action order and final output", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const start = { role: "assistant", content: [], timestamp: stamp(), stopReason: "pending" }
    const input = [
      { type: "message-start", message: start },
      { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: "Before" } },
      { type: "bash-delta", delta: "one" },
      { type: "bash-delta", delta: " two" },
      { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: " after" } },
      { type: "tool", id: "t1", patch: { name: "read", outputText: "tool data" } },
      { type: "bash-delta", delta: " three" },
      { type: "append", messages: [bashExecution("final output")] },
      { type: "bash-delta", delta: "next stream" },
      { type: "message-end", message: bashExecution("next final", "pwd") },
    ]
    let actual = emptyTranscript()
    const batch = createTranscriptBatch(action => { actual = reduceTranscript(actual, action) })
    let expected = emptyTranscript()
    for (const action of input) {
      expected = reduceTranscript(expected, action)
      batch.dispatch(action)
      if (action.type !== "message-update" && action.type !== "bash-delta") assert.deepEqual(actual, expected)
    }
    t.mock.timers.tick(2 * TRANSCRIPT_DELTA_FLUSH_MS)
    assert.deepEqual(actual, expected)
    assert.deepEqual(actual.items.filter(item => item.kind === "bash").map(item => item.output), ["final output", "next final"])
  })

  test("replacement snapshots, room changes and unmount discard pending work and retire the old timer", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const actions = []
    const batch = createTranscriptBatch(action => actions.push(action))
    for (const boundary of [{ type: "snapshot", messages: [user("new room")] }, { type: "reset" }]) {
      batch.dispatch({ type: "bash-delta", delta: "first line" })
      assert.equal(actions.shift().delta, "first line")
      batch.dispatch({ type: "bash-delta", delta: "old output" })
      batch.dispatch(boundary)
      assert.deepEqual(actions.splice(0), [boundary])
      batch.dispatch({ type: "message-update", event: { type: "text_delta", delta: "old text" } })
      batch.dispatch(boundary)
      assert.deepEqual(actions.splice(0), [boundary])
    }
    batch.dispatch({ type: "bash-delta", delta: "first line" })
    assert.equal(actions.shift().delta, "first line")
    batch.dispatch({ type: "bash-delta", delta: "unmounted" })
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS - 1)
    batch.clear()
    batch.dispatch({ type: "bash-delta", delta: "first line" })
    assert.equal(actions.shift().delta, "first line")
    batch.dispatch({ type: "bash-delta", delta: "fresh" })
    t.mock.timers.tick(1)
    assert.equal(actions.length, 0)
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS)
    assert.deepEqual(actions, [{ type: "bash-delta-batch", deltas: ["fresh"] }])
  })

  test("throttled timers cannot retain an unbounded shell backlog, including oversized frames", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const original = reduceTranscript(emptyTranscript(), {
      type: "snapshot", messages: Array.from({ length: 72 }, () => user("a".repeat(60_000))),
    })
    let expected = original, actual = original
    const actions = []
    const batch = createTranscriptBatch(action => {
      actions.push(action)
      actual = reduceTranscript(actual, action)
    })
    const send = delta => {
      const action = { type: "bash-delta", delta }
      expected = reduceTranscript(expected, action)
      batch.dispatch(action)
    }
    send("head")
    assert.equal(actions.shift().delta, "head")
    for (let i = 0; i < TRANSCRIPT_DELTA_MAX_PENDING; i++) send("w")
    assert.equal(actions.length, 1)
    send("x".repeat(BASH_OUTPUT_MAX_CHARS / 2))
    send("y".repeat(BASH_OUTPUT_MAX_CHARS / 2))
    assert.equal(actions.length, 2)
    send("z".repeat(BASH_OUTPUT_MAX_CHARS * 2) + " done")
    assert.equal(actions.length, 3)
    assert.equal(actions.at(-1).deltas.length, 1, "an oversized frame flushes without waiting for the timer")
    assert.deepEqual(actual, expected)
    assert.equal(historyDroppedOf(actual), historyDroppedOf(expected))
    assert.equal(actual.items.at(-1).output.length, BASH_OUTPUT_MAX_CHARS)
    assert.ok(actual.items.at(-1).output.endsWith(" done"))
    t.mock.timers.tick(TRANSCRIPT_DELTA_FLUSH_MS)
    assert.equal(actions.length, 3)
  })
})

describe("a bounded reading page while the hot buffer keeps receiving", () => {
  test("mixed-size turns can page over body and count boundaries in both directions", () => {
    const items = Array.from({ length: 1200 }, (_, i) => i % 2
      ? { kind: "assistant", key: "answer-" + i, blocks: [{ kind: "text", text: "x".repeat(i % 17 === 0 ? 270000 : i % 13 === 0 ? 65000 : 80) }] }
      : { kind: "user", key: "prompt-" + i, text: "question", images: [] })
    let view = positionedPage(items, null)
    const seen = new Set(view.visible)
    while (view.hidden) {
      const next = positionedPage(items, earlierPage(items, view))
      assert.ok(next.hidden < view.hidden && next.visible.includes(view.visible[0]))
      next.visible.forEach(row => seen.add(row))
      view = next
    }
    assert.equal(seen.size, items.length)
    const forward = new Set(view.visible)
    while (view.newer) {
      const next = positionedPage(items, newerPage(items, view))
      assert.ok(next.newer < view.newer && next.visible.includes(view.visible.at(-1)))
      next.visible.forEach(row => forward.add(row))
      view = next
    }
    assert.deepEqual([...forward], items)
  })

  for (const source of ["stderr", "tasks", "details", "nested input"]) {
    test("tool " + source + " counts toward both the live buffer and the reading page", () => {
      const messages = Array.from({ length: 60 }, (_, i) => {
        const id = "run-" + i
        const text = "评".repeat(100_000) + i
        if (source === "nested input") {
          let input = { text }
          for (let n = 0; n < 12; n++) input = { child: input }
          return { role: "assistant", content: [{ type: "toolCall", id, name: "report", arguments: input }] }
        }
        const details = source === "stderr" ? { stderr: text }
          : source === "tasks" ? { tasks: [{ id, content: text, status: "pending" }] } : { [text]: "ok" }
        return { role: "toolResult", toolName: source === "tasks" ? "todo" : "bash", toolCallId: id,
          content: [{ type: "text", text: "ok" }], details }
      })
      let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: messages.slice(0, 45) })
      for (const message of messages.slice(45)) state = reduceTranscript(state, { type: "append", messages: [message] })
      const bytes = totalBytes(state)
      assert.ok(bytes >= state.items.length * 200_000, "count the retained strings even with a short display message")
      assert.ok(bytes <= TRANSCRIPT_MAX_BYTES)
      assert.equal(state.items.at(-1).blocks[0].id, "run-59")
      assert.equal(historyDroppedOf(state), messages.length - state.items.length)
      const latest = positionedPage(state.items, null)
      assert.ok(latest.hidden > 0 && latest.visible.length > 1)
      const earlier = earlierPage(state.items, latest)
      assert.ok(earlier.visible.includes(latest.visible[0]))
      assert.equal(Object.keys(state.pendingTools).length, 0)
    })
  }

  test("the active byte estimate evicts old entries without displacing a pinned reader", () => {
    const chunk = "A".repeat(600_000)
    const initial = Array.from({ length: 9 }, () => user(chunk))
    let state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: initial })
    assert.ok(state.items.length < initial.length)
    assert.ok(totalBytes(state) <= TRANSCRIPT_MAX_BYTES)
    const page = earlierPage(state.items, positionedPage(state.items, null))
    const first = page.visible[0]
    for (let i = 0; i < 16; i++) {
      state = reduceTranscript(state, { type: "append", messages: [user(chunk)] })
      assert.ok(totalBytes(state) <= TRANSCRIPT_MAX_BYTES)
      assert.equal(positionedPage(state.items, page).visible[0], first)
    }
    assert.equal(positionedPage(state.items, page).remoteAhead, true)
    assert.equal(historyDroppedOf(state), initial.length + 16 - state.items.length)
    assert.ok(page.visible.length < initial.length)
    const settled = reduceTranscript(state, { type: "settle" })
    assert.equal(historyDroppedOf(settled), historyDroppedOf(state))
  })
})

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

  test("assistant snapshot caps content blocks and marks the gap before the final text", () => {
    const content = Array.from({ length: SNAPSHOT_CONTENT_BLOCKS_MAX + 3 }, (_, index) => ({ type: "text", text: `b${index}` }))
    const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [{ role: "assistant", content, timestamp: stamp(), model: "m" }] })
    const item = state.items[0]
    assert.equal(item.kind, "assistant")
    assert.equal(item.blocks.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
    assert.equal(item.truncated, true)
    assert.equal(item.blocks[0].text, "b0")
    assert.equal(item.blocks.at(-1).text, `\n…\nb${SNAPSHOT_CONTENT_BLOCKS_MAX + 2}`)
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

describe("reading a long transcript without growing the mounted window", () => {
  for (const count of [0, 1, 300, 301, 336, 337, 600, 880, 10_000]) {
    test(`${count} turns are reachable in either direction`, () => {
      const items = Array.from({ length: count }, (_, i) => ({ key: "m-" + i, kind: "user", text: String(i), images: [] }))
      const latest = positionedPage(items, null)
      assert.deepEqual(latest.visible, items.slice(-PI_TRANSCRIPT_WINDOW))
      const check = (view) => {
        const { hidden, visible, newer } = view
        assert.equal(hidden + visible.length + newer, count)
        assert.equal(view.nextPage, Math.min(hidden, PI_TRANSCRIPT_WINDOW))
        assert.ok(visible.length <= PI_TRANSCRIPT_WINDOW + TRANSCRIPT_OVERLAP)
        assert.deepEqual(visible, items.slice(hidden, count - newer))
      }
      check(latest)
      let view = latest
      const backward = new Set(view.visible)
      while (view.hidden) {
        const next = positionedPage(items, earlierPage(items, view))
        assert.ok(next.hidden < view.hidden)
        assert.ok(next.visible.includes(view.visible[0]))
        check(next)
        view = next
        view.visible.forEach(item => backward.add(item))
      }
      assert.equal(view.hidden, 0)
      assert.equal(backward.size, count)
      const forward = new Set(view.visible)
      while (view.newer) {
        const next = positionedPage(items, newerPage(items, view))
        assert.ok(next.newer < view.newer)
        assert.ok(next.visible.includes(view.visible.at(-1)))
        check(next)
        view = next
        view.visible.forEach(item => forward.add(item))
      }
      assert.equal(view.newer, 0)
      assert.deepEqual([...forward], items)
    })
  }

  test("a prepend or append does not move an open reading window", () => {
    const items = Array.from({ length: 850 }, (_, i) => ({ key: "m-" + i, kind: "user", text: String(i), images: [] }))
    const page = { visible: items.slice(300, 580) }
    const view = positionedPage(items, page)
    const next = positionedPage([{ key: "older" }, ...items, { key: "newer" }], page)
    assert.deepEqual(next.visible, view.visible)
    assert.equal(next.hidden, view.hidden + 1)
    assert.equal(next.newer, view.newer + 1)
  })
})
