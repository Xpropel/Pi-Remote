// Compare a live reply after one flush with one-at-a-time delivery.
// node --expose-gc test/labs/transcript-batches.mjs [checkout]
// Durations cover the reducer, not React rendering or network delivery.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const checkout = resolve(process.argv[2] || ".")
const source = pathToFileURL(resolve(checkout, "ui/src/relay/transcript.ts"))
const { emptyTranscript, reduceTranscript, estimateItemBytes } = await import(source.href)

for (const [blocks, count, rounds] of [[1, 4, 12000], [20, 16, 1500], [160, 24, 240], [120, 512, 50], [1100, 256, 20]]) {
  const content = Array.from({ length: blocks }, (_, i) => i === blocks - 1
    ? { type: "text", text: "answer: " }
    : i % 2 ? { type: "thinking", thinking: "running" }
      : { type: "toolCall", id: "k" + i, name: "read", arguments: { path: "FILE.md", limit: 50 } })
  const seed = reduceTranscript(emptyTranscript(), { type: "message-start",
    message: { role: "assistant", content, timestamp: 300 } })
  const events = Array.from({ length: count }, (_, i) => ({
    type: "text_delta", contentIndex: blocks - 1, delta: i % 2 ? "中" : " 🦊",
  }))
  const step = () => reduceTranscript(seed, { type: "message-update-batch", events })
  const original = estimateItemBytes(seed.items.at(-1))
  const expected = events.reduce((s, event) => reduceTranscript(s, { type: "message-update", event }), seed)
  assert.deepEqual(step(), expected)
  const length = expected.items.at(-1).blocks.at(-1).text.length
  for (let i = 0; i < Math.min(200, Math.ceil(rounds / 5)); i++) step()
  global.gc?.()
  const times = []
  const start = process.cpuUsage()
  let chars = 0
  for (let i = 0; i < rounds; i++) {
    const at = performance.now()
    const data = step()
    times.push(performance.now() - at)
    chars += data.items.at(-1).blocks.at(-1).text.length
  }
  const cpu = process.cpuUsage(start)
  assert.equal(chars, length * rounds)
  assert.equal(estimateItemBytes(seed.items.at(-1)), original)
  times.sort((a, b) => a - b)
  const percentile = p => +times[Math.ceil(rounds * p) - 1].toFixed(5)
  console.log(JSON.stringify({ blocks, events: count, rounds, cpuUs: +((cpu.user + cpu.system) / rounds).toFixed(2),
    medianMs: percentile(.5), p95Ms: percentile(.95), bytes: estimateItemBytes(expected.items.at(-1)) }))
}
