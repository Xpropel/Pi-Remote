// UI perf med-5: pure logic + source contract for splitting the stable streaming markdown prefix into blocks.
// No browser or React; Node >=22.18 strips TS types and imports .ts directly.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { closeOpenMarkdown, stableChunksOf } from "../ui/src/components/pi/conversation/streamChunks.ts"
import { plainList, plainParagraph, plainTableRows, replySections, streamingListGroups } from "../ui/src/components/pi/conversation/replySections.ts"
import { splitStreamingMarkdown } from "../ui/src/components/ui/streaming-markdown-core.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
/** marked is installed only under ui/ (not at repo root); load its ESM entry directly from ui/node_modules */
const { marked } = await import(pathToFileURL(path.join(ROOT, "ui/node_modules/marked/lib/marked.esm.js")).href)
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")

test("incremental text keeps CJK punctuation, joined emoji and combining marks intact", () => {
  const text = "普通的说明，更新了说明。👩🏻‍💻é".repeat(1250)
  const chunks = plainParagraph(text)
  assert(chunks.length > 2)
  assert.equal(chunks.join(""), text)
  assert(chunks.slice(0, -1).every(chunk => chunk.endsWith("，")))
  assert.deepEqual(plainParagraph("零💬".repeat(1800)), ["零💬".repeat(1800)])
})

test("long tight lists keep native numbering, Unicode item text and the streaming marker holdback", () => {
  const rows = Array.from({ length: 120 }, (_, i) => "发布计划 " + i + " · Check mobile devices 👩🏻‍💻 é.")
  for (const newline of ["\n", "\r\n"]) {
    for (const start of [undefined, 0, 1, 27]) {
      const text = rows.map((item, i) => (start === undefined ? "-" : (start + i) + ".") + " " + item).join(newline)
      const [list] = marked.lexer(text)
      assert.equal(list.type, "list")
      assert.equal(list.loose, false)
      assert.equal(list.ordered ? list.start : undefined, start)
      const expected = { rows: list.items.map(item => item.text), start }
      assert.deepEqual(expected.rows, rows)
      assert.deepEqual(plainList(text), expected)
      assert.deepEqual(plainList(text + newline), expected)
      for (const marker of start === undefined ? ["-", "- "] : ["1", "121", "121.", "121. "]) {
        const input = text + newline + marker
        assert.equal(closeOpenMarkdown(input), text + newline)
        assert.deepEqual(plainList(input, true), expected)
        assert.equal(plainList(input), null)
        assert.equal(plainList(input + newline, true), null)
      }
      const next = text + newline + (start === undefined ? "- " : "1. ") + "新增任务 "
      assert.deepEqual(plainList(next, true), { rows: [...rows, "新增任务"], start })
    }
  }
})

test("ambiguous, loose, nested and formatted lists stay on the Markdown path", () => {
  const text = "- Review the release notes\n".repeat(100)
  for (const line of [
    "", "   ", "  - nested", "- - nested", "- 1. nested", "- 3) nested", "-     indented", "-\titem",
    "- [ ] to do", "- [x] done", "- > quote", "- # heading", "- ---", "- \x60\x60\x60js", "- <div>",
    "- Item **bold**", "- Item _italic_", "- Item ~~old~~", "- Item \x60code\x60", "- Item &amp; more",
    "- Item [link](page)", "- See src/main.ts", "- Read README.md", "- Open www.example.com",
    "- Visit https://example.test", "- Contact user@example.org", "- Item \\*", "- Item\0", "- Item\u00a0",
    "+ different bullet", "1. numbered now", "continuation", "~~~text", "| Table |",
  ]) {
    for (const live of [false, true]) assert.equal(plainList(text + line + "\n- Last", live), null, line)
  }
  assert.equal(plainList("- One\n- Two"), null)
  assert.equal(plainList(text.replaceAll("- ", "1234567890. ")), null)
  assert.equal(plainList("~~~text\n" + text + "~~~"), null)
})

test("only the last Markdown list group changes as a new item streams in", () => {
  for (const start of [undefined, 13]) {
    const marker = i => start === undefined ? "-" : (start + i) + "."
    const lines = Array.from({ length: 125 }, (_, i) => marker(i) + " **发布计划 " + i + "** · See `src/report.ts:14` for details.")
    const text = lines.join("\r\n")
    const groups = streamingListGroups(text)
    assert.equal(groups.start, start)
    assert(groups.parts.length > 2)
    assert.equal(groups.parts.join("\n"), lines.join("\n"))
    const next = text + "\r\n" + marker(lines.length) + " "
    assert.deepEqual(streamingListGroups(closeOpenMarkdown(next)), groups)
    for (const suffix of ["**更", "**更新**", "**更新** and _notes_", "**更新** and _notes_ for [next](notes.md)"]) {
      const changed = streamingListGroups(closeOpenMarkdown(next + suffix))
      assert.deepEqual(changed.parts.slice(0, groups.parts.length - 1), groups.parts.slice(0, -1))
      assert.equal(changed.parts.join("\n"), closeOpenMarkdown(next + suffix).replaceAll("\r\n", "\n"))
    }
  }
})

test("list grouping leaves block structure, tasks, references and line breaks to the whole Markdown block", () => {
  const rows = Array(100).fill("- **Review** the mobile release notes for this week")
  for (const line of [
    "", "continued", "  - nested", "- 1. nested", "- > quote", "- # heading", "- ---", "+ mixed", "3. ordered",
    "- [ ] task", "- [x] done", "- [ref]: /path", "- See [^note]", "- HTML <hr>", "- ```ts", "- ~~~js",
    "- Break  ", "- Break\\", "- Tab\there", "- Lone\rreturn",
  ]) {
    assert.equal(streamingListGroups(rows.with(15, line).join("\n")), null, line)
  }
  assert.equal(streamingListGroups(rows.slice(0, 3).join("\n")), null)
})

test("long plain tables keep one accessible header and every GFM cell including empty values", () => {
  const lines = ["| Revision | Result | Amount |", "| --- | --- | --- |"]
  for (let i = 0; i < 220; i++) lines.push("| " + i + " | " + (i % 2 ? "已检查 💬" : "") + " | 21.70 |")
  for (const newline of ["\n", "\r\n"]) {
    const raw = lines.join(newline)
    const text = ["### Report", raw, "All done"].join(newline.repeat(2))
    const sections = replySections(text)
    assert.equal(sections.join(""), text)
    const body = sections.find(section => section.startsWith("| Revision"))
    const table = marked.lexer(body)[0]
    assert.equal(table.type, "table")
    const parsed = plainTableRows(body)
    assert.deepEqual(parsed, lines)
    assert.deepEqual(
      parsed.filter((_, i) => i !== 1).map(line => line.slice(1, -1).split("|").map(v => v.trim())),
      [table.header, ...table.rows].map(row => row.map(cell => cell.text)),
    )
    for (const cell of ["2026/11/01", "3/5", "src/lib/report.ts:42", "./notes/report.md:7-9"]) {
      assert.deepEqual(plainTableRows(raw.replace("Result", cell)), [lines[0].replace("Result", cell), ...lines.slice(1)])
    }
    for (const token of [
      "**done**", "[a](b)", "www.example.org", "https://example.org/reports/a", "HTTP://example.org",
      "a@b.c", "A &amp; B", "<b>x</b>", "a\\|b", "a\tb", "a\0b", "a\u00a0b",
    ]) {
      assert.equal(plainTableRows(raw.replace("Result", token)), null)
    }
    assert.equal(plainTableRows(raw.replace("---", "---:")), null)
    assert.equal(plainTableRows(raw.slice(0, -1)), null)
    assert.equal(plainTableRows(raw + newline + "| extra |"), null)
    assert.equal(plainTableRows(raw + newline + "|".repeat(100_000)), null)
  }
})

/** Strip /* *\/ and // comments without touching "https://" inside strings */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

/** Split prefix into chunks, render each chunk, and compare against rendering the whole prefix (marked proxies remark block semantics). */
function renderChunked(prefix) {
  return stableChunksOf(prefix)
    .map((chunk) => marked.parse(chunk))
    .join("")
}
function renderWhole(prefix) {
  return marked.parse(prefix)
}
const norm = (html) => html.replace(/\n+$/, "")

const SAMPLES = [
  "First paragraph.\n\nSecond paragraph with **bold** and `code`.\n\nThird closing paragraph.\n\n",
  "- One\n- Two\n\n- Three (loose list continuation)\n\nFollowing paragraph.\n\n",
  "> Quote one\n>\n> Quote two\n\nBody\n\n",
  "```ts\nconst x = 1\n\nconst y = 2\n```\n\nParagraph after code fence.\n\n",
  "| Name | Status |\n| --- | --- |\n| a | ok |\n\nParagraph after table.\n\n",
  "## Subheading\n\nBody one\n\nBody two\n\n- List\n- Two items\n\n",
]

describe("stableChunksOf: chunking by block (keep lists/fences/tables intact)", () => {
  test("empty string yields no chunks", () => {
    assert.deepEqual(stableChunksOf(""), [])
  })

  test("plain paragraphs split one per chunk without separator blank lines", () => {
    assert.deepEqual(stableChunksOf("A\n\nB\n\nC\n\n"), ["A", "B", "C"])
  })

  test("lists (including loose-list blank lines) stay in a single chunk so numbering does not reset", () => {
    const chunks = stableChunksOf("- a\n- b\n\n- c\n\n")
    assert.equal(chunks.length, 1)
    assert.match(chunks[0], /- a[\s\S]*- c/)
  })

  test("blank lines inside fenced code do not split; GFM tables stay whole", () => {
    assert.deepEqual(stableChunksOf("```ts\nconst x = 1\n\nconst y = 2\n```\n\n"), ["```ts\nconst x = 1\n\nconst y = 2\n```"])
    assert.deepEqual(stableChunksOf("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n"), ["| a | b |\n| --- | --- |\n| 1 | 2 |"])
  })

  test("chunked rendering matches whole rendering (boundaries preserve structure)", () => {
    for (const sample of SAMPLES) {
      assert.equal(norm(renderChunked(sample)), norm(renderWhole(sample)), JSON.stringify(sample.slice(0, 20)))
    }
  })

  test("streaming progression: growing stable prefix only appends new chunks without mutating existing ones", () => {
    const text = "Opening paragraph.\n\nSecond paragraph.\n\n- One\n- Two\n\nFinal paragraph.\n\n"
    let prev = []
    for (let i = 0; i < text.length; i += 1) {
      // Real call site feeds only the stable prefix from splitStreamingMarkdown into stableChunksOf
      const { prefix } = splitStreamingMarkdown(text.slice(0, i + 1))
      const chunks = stableChunksOf(prefix)
      // Every chunk except the last growing chunk must remain an exact prefix match
      for (let k = 0; k < prev.length - 1; k += 1) assert.equal(chunks[k], prev[k], `chunk ${k} changed at char ${i}`)
      prev = chunks
    }
    assert.deepEqual(stableChunksOf(text), ["Opening paragraph.", "Second paragraph.", "- One\n- Two", "Final paragraph."])
  })

  test("division of labor with splitStreamingMarkdown: prefix goes to chunker, tail loses zero chars", () => {
    const text = "Already stable paragraph.\n\nHalf a sentence currently streaming"
    const { prefix, tail } = splitStreamingMarkdown(text)
    assert.equal(prefix + tail, text)
    assert.deepEqual(stableChunksOf(prefix), ["Already stable paragraph."])
    assert.equal(tail, "Half a sentence currently streaming")
  })
})

describe("source contract: PiProse memoizes prefix by chunk (med-5)", () => {
  const src = code(read("ui/src/components/pi/conversation/PiProse.tsx"))
  const streaming = src.slice(src.indexOf("function StreamingMarkdown("), src.indexOf("export interface PiProseProps"))

  test("stable prefix runs through stableChunksOf into per-chunk MarkdownBlock with stable index keys", () => {
    assert.match(streaming, /const chunks = useMemo\(\(\) => stableChunksOf\(split\.prefix\), \[split\.prefix\]\)/)
    assert.match(streaming, /chunks\.map\(\(chunk, index\) =>/)
    assert.match(streaming, /<MarkdownBlock key=\{index\} content=\{chunk\} \/>/)
    assert.doesNotMatch(streaming, /\{split\.prefix && <MarkdownBlock content=\{split\.prefix\} \/>\}/, "no longer re-parses whole prefix")
  })

  test("active tail stays unchanged: parseStreamingTail + unclosed fence rendered as plain text (no D06 regression)", () => {
    assert.match(streaming, /parseStreamingTail\(split\.tail\)/)
    assert.match(streaming, /open-code/)
    assert.match(src, /const MarkdownBlock = memo\(function MarkdownBlock/)
  })
})

test("only the last fragment of a streaming plain table may be incomplete", () => {
  for (const separator of ["-", "--", "---"]) {
    const lines = [
      "| 项目 | Status | Days |",
      "| " + separator + " | " + separator + " | " + separator + " |",
      ...Array.from({ length: 160 }, (_, i) => "| 第 " + i + " 轮 | Complete | 2 |"),
    ]
    const body = lines.join("\n")
    assert.deepEqual(plainTableRows(body), lines)
    assert.deepEqual(plainTableRows(body + "\n|", true), lines)
    const tail = "| 新项目 | Review 任务 | 24 |"
    for (let n = 3; n <= tail.length; n++) {
      const input = body + "\n" + tail.slice(0, n)
      const rows = plainTableRows(input, true)
      assert.deepEqual(rows.slice(0, -1), lines)
      const table = marked.lexer(input)[0]
      assert.equal(table.type, "table")
      assert.deepEqual(
        rows.at(-1).slice(1, -1).split("|").map(cell => cell.trim()),
        table.rows.at(-1).map(cell => cell.text),
      )
    }
    for (const text of [
      "| A | \x60", "| \x60code\x60 | 23 | 4 |", "| A\\|B | C | 5 |", "| A | B | C | 4 |", "| 未完成\n", "Next paragraph.",
      "\n| Another table |", "|\t|", "|".repeat(100_000),
    ]) assert.equal(plainTableRows(body + "\n" + text, true), null)
    assert.equal(plainTableRows(body + "\n| A | B"), null)
    const fenced = "~~~txt\n" + body + "\n| 换行 |"
    assert.deepEqual(replySections(fenced), [fenced])
    assert.equal(plainTableRows(fenced, true), null)
  }
})

describe("streaming output with large blank runs", () => {
  test("only the last eligible gap divides the reply, preserving CRLF offsets", () => {
    const gap = "\r\n" + "  \r\n\t\r\n".repeat(4096)
    const prefix = "First" + gap + "Second" + gap
    assert.deepEqual(splitStreamingMarkdown(prefix + "Next"), { prefix, tail: "Next" })
    assert.deepEqual(splitStreamingMarkdown(prefix), { prefix, tail: "" })
    assert.deepEqual(splitStreamingMarkdown(gap + "Next"), { prefix: "", tail: gap + "Next" })
    assert.deepEqual(splitStreamingMarkdown("a\r\n"), { prefix: "", tail: "a\r\n" })
    assert.deepEqual(splitStreamingMarkdown("a\n \t"), { prefix: "a\n \t", tail: "" })
  })

  test("long runs inside quotes, lists or code do not split the active block", () => {
    const prefix = "Summary\n\n"
    const gap = "\n" + "   \n".repeat(8192)
    for (const [left, right] of [
      ["1. First", "2. Second"], ["- First", "    nested"], ["> First", "> Second"],
      ["~~~txt\nA", "B\n~~~"], ["\x60\x60\x60ts\nA", "B"], ["- Item", "  ~~~js"],
    ]) {
      const tail = left + gap + right
      assert.deepEqual(splitStreamingMarkdown(prefix + tail), { prefix, tail })
    }
  })

  test("padding, an unfinished marker and a trailing escape keep their exact text boundaries", () => {
    const padded = "Value" + " ".repeat(32000) + "end"
    assert.equal(closeOpenMarkdown(padded + "**"), padded)
    assert.equal(closeOpenMarkdown("**" + padded + " \t"), "**" + padded + "** \t")
    assert.equal(closeOpenMarkdown(padded + "\\"), padded)
    assert.equal(closeOpenMarkdown(padded + "\\\\"), padded + "\\")
    assert.equal(closeOpenMarkdown(padded + "**~\x60"), padded)
    assert.equal(closeOpenMarkdown(padded + "\n| A | B"), padded + "\n| A | B")
    assert.equal(closeOpenMarkdown(padded + "\n\n| A | B"), padded + "\n\n| A | B\n| --- | --- |")
  })
})
