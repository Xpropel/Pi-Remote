import test from "node:test"
import assert from "node:assert/strict"
import { emptyTranscript, reduceTranscript } from "../ui/src/relay/transcript.ts"

const id = "call_1"
const user = content => ({ role: "user", content })
const read = path => ({ role: "assistant", content: [{ type: "toolCall", name: "read", id, arguments: { path } }] })
const result = (content, extra) => ({ role: "toolResult", toolName: "read", toolCallId: id, content, ...extra })
const first = [user("First"), read("a"), result("A", { truncated: true })]
const end = message => ({ type: "message-end", message })
const deliver = (state, ...events) => events.reduce(reduceTranscript, state)
const snapshot = messages => reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
const cards = state => state.items.flatMap(item => item.blocks?.filter(block => block.kind === "tool") ?? [])
const outputs = state => cards(state).map(block => [block.input?.path, block.outputText])

for (const mode of ["snapshot", "append", "live"]) {
  function timeline(second) {
    if (mode === "snapshot") return snapshot([...first, user("Second"), ...second])
    const initial = snapshot(first)
    if (mode === "append") return deliver(initial, { type: "append", messages: [user("Second"), ...second] })
    return deliver(initial, end(user("Second")), ...second.map(end))
  }

  test(mode + " keeps reused tool IDs local to the committed prompt", () => {
    const pending = timeline([read("b")])
    assert.deepEqual(outputs(pending), [["a", "A"], ["b", ""]])
    assert.equal(cards(pending)[0].truncated, true)
    assert.equal(cards(pending)[1].state, "input-available")
    assert.equal(cards(pending)[1].truncated, undefined)
    assert.deepEqual(outputs(timeline([read("b"), result("B")])), [["a", "A"], ["b", "B"]])
  })

  test(mode + " keeps a result that precedes its call on the correct side of the prompt", () => {
    const partial = timeline([result("B")])
    assert.deepEqual(outputs(partial), [["a", "A"], [undefined, "B"]])
    assert.equal(partial.items.at(-1).standaloneTool, true)
    assert.deepEqual(outputs(timeline([result("B"), read("b")])), [["a", "A"], ["b", "B"]])
  })
}

test("separate steps with the same tool ID never reuse a completed result", () => {
  const state = snapshot([...first, read("b")])
  assert.deepEqual(outputs(state), [["a", "A"], ["b", ""]])
})

test("a queued or failed local echo is not a committed prompt boundary", () => {
  const initial = snapshot([user("First"), read("a")])
  const echo = { type: "echo", text: "queued", cid: "q1" }
  const local = deliver(initial, echo, { type: "send-queued", cid: "q1" })
  for (const state of [local, deliver(local, { type: "send-failed", cid: "q1", error: "offline" })]) {
    const updated = deliver(state, end(result("A")))
    assert.deepEqual(outputs(updated), [["a", "A"]])
    assert.equal(updated.items.at(-1).cid, "q1")
  }
  const early = deliver(emptyTranscript(), end(user("First")), end(result("A")), echo, end(read("a")))
  assert.deepEqual(outputs(early), [["a", "A"]])
})

test("committing a live assistant keeps a result received before the final message", () => {
  const start = { type: "message-start", message: read("a") }
  const state = deliver(emptyTranscript(), end(user("First")), start, end(result("A", { truncated: true })))
  const final = deliver(state, end(read("a")))
  assert.deepEqual(outputs(final), [["a", "A"]])
  assert.equal(cards(final)[0].truncated, true)
  assert.deepEqual(final.pendingTools, {})
  assert.deepEqual(outputs(state), [["a", "A"]])
})


for (const mode of ["live", "append"]) {
  test(mode + " never uses a previous prompt's unfinished reply as the next answer", () => {
    const initial = deliver(emptyTranscript(), end(user("First")), { type: "message-start", message: read("a") })
    const next = [user("Second"), read("b"), result("B")]
    const state = mode === "live" ? deliver(initial, ...next.map(end)) : deliver(initial, { type: "append", messages: next })
    assert.deepEqual(state.items.map(item => item.text ?? item.blocks[0].input?.path), ["First", "a", "Second", "b"])
    assert.deepEqual(outputs(state), [["a", ""], ["b", "B"]])
    assert.equal(state.items[1].live, false)
    assert.equal(initial.items[1].live, true)
    assert.equal(state.liveKey, null)
  })
}

test("a partial result survives another tool update and assistant reconstruction", () => {
  const start = { type: "message-start", message: read("a") }
  const partial = deliver(emptyTranscript(), start, { type: "tool", id, patch: { outputText: "first", stderr: "detail" } })
  const final = deliver(partial, { type: "tool", id, patch: { outputText: "last" } }, end(read("a")))
  assert.equal(cards(final)[0].stderr, "detail")
  assert.deepEqual(outputs(final), [["a", "last"]])
  assert.deepEqual(outputs(partial), [["a", "first"]])
})

test("a pending user echo can stay below a live reply until the reply is committed", () => {
  const s = deliver(emptyTranscript(), { type: "message-start", message: read("a") },
    { type: "echo", cid: "next", text: "Not submitted" }, end(result("A")), end(read("a")))
  assert.deepEqual(outputs(s), [["a", "A"]])
  assert.equal(s.items.at(-1).cid, "next")
})


test("evicting a previous call with the same ID cannot discard an in-flight result", () => {
  const large = () => ({ role: "custom", content: "x".repeat(240_000) })
  const initial = snapshot([...first, ...Array.from({ length: 15 }, large), user("Second")])
  assert.equal(cards(initial).length, 1)
  const state = deliver(initial, { type: "message-start", message: read("b") },
    end(result("B")), { type: "append", messages: Array.from({ length: 4 }, large) })
  assert.deepEqual(outputs(state), [["b", "B"]])
  const final = deliver(state, end(read("b")))
  assert.deepEqual(outputs(final), [["b", "B"]])
  assert.deepEqual(final.pendingTools, {})
})
