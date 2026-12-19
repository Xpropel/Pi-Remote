// Streaming Markdown pure functions: stable prefix splitting, GFM table recognition, unclosed fence protection.
// Node >= 22.18 strips TS types natively so .ts sources are imported directly.
import test from "node:test"
import assert from "node:assert/strict"
import {
  isFenceClosed,
  parseStreamingTable,
  parseStreamingTail,
  splitStreamingMarkdown,
} from "../ui/src/components/ui/streaming-markdown-core.ts"

const tableNode = (tail) => parseStreamingTail(tail).find((node) => node.kind === "table")?.table ?? null

test("streaming table: stays plain text with header/incomplete divider, becomes table once divider completes", () => {
  const header = "| Name | Status |\n"
  assert.equal(parseStreamingTable(header), null)
  assert.equal(parseStreamingTable(header + "| --- |"), null, "incomplete divider must not be guessed as a table")

  const empty = parseStreamingTable(header + "| --- | --- |")
  assert.ok(empty, "should be recognized as a table once divider is complete")
  assert.equal(empty.rows.length, 0)
  assert.deepEqual(
    empty.header.map((cell) => cell.text),
    ["Name", "Status"],
  )

  const one = parseStreamingTable(header + "| --- | --- |\n| a | ok |")
  assert.equal(one.rows.length, 1)
  const two = parseStreamingTable(header + "| --- | --- |\n| a | ok |\n| b | wait |")
  assert.equal(two.rows.length, 2, "subsequent rows grow incrementally")
  assert.deepEqual(
    two.rows.map((row) => row.map((cell) => cell.text)),
    [
      ["a", "ok"],
      ["b", "wait"],
    ],
  )
})

test("CRLF text also splits stable prefix, recognizes tables, and closes fences", () => {
  assert.deepEqual(splitStreamingMarkdown("a\r\n\r\nb"), { prefix: "a\r\n\r\n", tail: "b" })
  assert.equal(parseStreamingTable("| a | b |\r\n| --- | --- |\r\n| 1 | 2 |")?.rows.length, 1)
  assert.equal(isFenceClosed("```ts\r\nconst x = 1\r\n```\r\n"), true)
})

test("non-GFM pipe text / setext heading / missing divider are not misclassified as tables", () => {
  assert.equal(parseStreamingTable("foo | bar\nbaz | qux"), null)
  assert.equal(parseStreamingTable("Heading\n---"), null, "text plus --- is a setext heading, not a 1-column table")
  assert.equal(parseStreamingTable("| a | b |\n| 1 | 2 |"), null)
  assert.equal(parseStreamingTable("prose contains a | b with no table structure"), null)
})

test("table cells support inline formatting and escaped pipes without splitting \\| into two columns", () => {
  const table = parseStreamingTable("| **Name** | Note | Link |\n| --- | --- | --- |\n| x \\| y | `code` | [docs](https://example.com) |")
  assert.ok(table)
  assert.equal(table.rows.length, 1)
  assert.deepEqual(
    table.rows[0].map((cell) => cell.text),
    ["x | y", "`code`", "[docs](https://example.com)"],
  )
  assert.deepEqual(
    table.header.map((cell) => cell.text),
    ["**Name**", "Note", "Link"],
  )
})

test("unclosed fence stays open-code until closed; shorter closing fence does not close longer fence", () => {
  const open = "```ts\nconst x = 1\n\nconst y = 2"
  assert.equal(isFenceClosed(open), false)
  const nodes = parseStreamingTail(open)
  assert.deepEqual(nodes.map((node) => node.kind), ["open-code"])
  assert.equal(nodes[0].text, "const x = 1\n\nconst y = 2")

  const closed = "```ts\nconst x = 1\n```"
  assert.equal(isFenceClosed(closed), true)
  assert.deepEqual(parseStreamingTail(closed).map((node) => node.kind), ["code"])

  assert.equal(isFenceClosed("````\ncode\n```"), false, "shorter closing fence cannot close a longer fence")
  assert.equal(isFenceClosed("~~~\ncode\n~~~"), true)
  assert.equal(isFenceClosed("```"), false, "opening line alone is not closed")
})

test("stable prefix: splits paragraphs on blank lines; single trailing newline is not blank; tables never split mid-row", () => {
  assert.deepEqual(splitStreamingMarkdown("First paragraph\n\nSecond paragraph"), { prefix: "First paragraph\n\n", tail: "Second paragraph" })
  assert.deepEqual(splitStreamingMarkdown("First paragraph\n"), { prefix: "", tail: "First paragraph\n" }, "single trailing newline is not a blank line")
  assert.deepEqual(splitStreamingMarkdown("First paragraph\n\n"), { prefix: "First paragraph\n\n", tail: "" })

  const streamingTable = "Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n"
  const splitTable = splitStreamingMarkdown(streamingTable)
  assert.equal(splitTable.prefix, "Intro\n\n")
  assert.match(splitTable.tail, /^\| a \| b \|/)
  assert.ok(tableNode(splitTable.tail), "whole table stays in active tail")

  const finishedTable = "Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter"
  const splitFinished = splitStreamingMarkdown(finishedTable)
  assert.equal(splitFinished.prefix, "Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n")
  assert.equal(splitFinished.tail, "After", "completed table can move to stable prefix")
})

test("stable prefix: blank lines inside fences, lists, blockquotes, and indented code do not split", () => {
  const fence = "Intro\n\n```ts\nconst a = 1\n\nconst b = 2"
  const splitFence = splitStreamingMarkdown(fence)
  assert.equal(splitFence.prefix, "Intro\n\n")
  assert.equal(splitFence.tail, "```ts\nconst a = 1\n\nconst b = 2")

  const closedFence = "Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nAfter"
  assert.equal(splitStreamingMarkdown(closedFence).prefix, "Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\n")

  assert.deepEqual(splitStreamingMarkdown("- One\n\n- Two"), { prefix: "", tail: "- One\n\n- Two" })
  assert.deepEqual(splitStreamingMarkdown("> One\n\n> Two"), { prefix: "", tail: "> One\n\n> Two" })
  assert.deepEqual(splitStreamingMarkdown("    a\n\n    b"), { prefix: "", tail: "    a\n\n    b" })

  const listThenParagraph = splitStreamingMarkdown("- One\n\nNormal paragraph")
  assert.equal(listThenParagraph.prefix, "- One\n\n", "can split after list ends")

  const nestedFence = splitStreamingMarkdown("Intro\n\n- Item\n\n  ```ts\n  a\n\n  b\n  ```")
  assert.equal(nestedFence.prefix, "Intro\n\n", "2-space indented fence inside list item must not split on blank line")
  assert.match(nestedFence.tail, /^- Item/)
})

test("100-row table + 10k-char prefix: each delta splits/parses only active tail with stable prefix and acceptable latency", (t) => {
  const prefix = Array.from(
    { length: 140 },
    (_, index) =>
      `Paragraph ${index + 1}: This is ordinary stress-test response text with English words used to grow the stable Markdown prefix past ten thousand characters.`,
  ).join("\n\n")
  assert.ok(prefix.length > 10_000, `prefix length is only ${prefix.length} chars`)

  let text = `${prefix}\n\n| Row | Module | Status | Note |\n| --- | --- | --- | --- |\n`
  const rows = Array.from(
    { length: 100 },
    (_, index) => `| ${index + 1} | module-${index + 1} | Pass | Description text for row ${index + 1} |`,
  )
  let stablePrefix = null
  const times = []
  for (let index = 0; index < rows.length; index += 1) {
    text += rows[index] + "\n"
    const started = performance.now()
    const split = splitStreamingMarkdown(text)
    const nodes = parseStreamingTail(split.tail)
    times.push(performance.now() - started)

    if (stablePrefix === null) stablePrefix = split.prefix
    else assert.equal(split.prefix, stablePrefix, `prefix changed at row ${index + 1}, breaking memoization`)
    const table = nodes.find((node) => node.kind === "table")
    assert.ok(table, `table node lost at row ${index + 1}`)
    assert.equal(table.table.rows.length, index + 1)
  }

  times.sort((left, right) => left - right)
  const average = times.reduce((sum, value) => sum + value, 0) / times.length
  const p95 = times[Math.floor(times.length * 0.95)]
  const max = times[times.length - 1]
  t.diagnostic(
    `split+parse per delta: avg=${average.toFixed(3)}ms p95=${p95.toFixed(3)}ms max=${max.toFixed(3)}ms (prefix ${stablePrefix.length} chars)`,
  )
  assert.ok(average < 5, `average per delta ${average.toFixed(2)}ms is too slow`)
  assert.ok(p95 < 20, `p95 per delta ${p95.toFixed(2)}ms is too high`)
})
