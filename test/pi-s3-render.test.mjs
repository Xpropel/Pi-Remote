/**
 * Real render tests for PiProse / PiThinkingText (asserting HTML via react-dom/server): verifies flicker-free and jump-free streaming.
 *  - No flicker: at every character step, visible text contains no stray markdown tokens (` ** ~~ [ ] | #) or partial URLs.
 *  - No jump: visible text only grows at the end (previous text is a prefix of next text), completed blocks (all except last) keep identical HTML, and code block headers keep the final language name.
 *
 * Components are .tsx and import via @/ aliases, so Node cannot load them directly: bundle with ui's rolldown into ESM
 * (externalizing npm packages so react-dom/server shares one React instance), write to ui/node_modules/.cache, and import.
 */
import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const UI = path.join(ROOT, "ui")
const OUT_DIR = path.join(UI, "node_modules", ".cache", "pi-s3-render")
const uiRequire = createRequire(path.join(UI, "package.json"))
const React = uiRequire("react")
const { renderToStaticMarkup } = uiRequire("react-dom/server")

async function bundleEntry(rel) {
  const pkgDir = path.join(UI, "node_modules", "rolldown")
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))
  const main = typeof pkg.exports["."] === "string" ? pkg.exports["."] : pkg.exports["."].import
  const { rolldown } = await import(pathToFileURL(path.join(pkgDir, typeof main === "string" ? main : main.default)).href)
  const bundle = await rolldown({
    input: path.join(UI, rel),
    cwd: UI,
    platform: "node",
    resolve: { alias: { "@": path.join(UI, "src") } },
    external: (id) => !id.startsWith(".") && !id.startsWith("@/") && !path.isAbsolute(id) && !id.startsWith("\0"),
    transform: { jsx: "react-jsx" },
    plugins: [{ name: "stub-css", load: (id) => (id.endsWith(".css") ? { code: "export default {}", moduleType: "js" } : null) }],
  })
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const file = path.join(OUT_DIR, `${path.basename(rel).replace(/\W/g, "_")}-${process.pid}.mjs`)
  await bundle.write({ file, format: "esm" })
  await bundle.close()
  return file
}

/* ---------------- Minimal HTML tree (react-dom/server escapes < > in attributes) ---------------- */

const VOID = new Set(["br", "hr", "img", "input", "wbr", "col"])
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&")

function parse(html) {
  const root = { tag: "#root", attrs: {}, children: [] }
  const stack = [root]
  for (const m of html.matchAll(/<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
    const top = stack[stack.length - 1]
    if (m[1]) {
      stack.pop()
      continue
    }
    if (m[2]) {
      const attrs = {}
      for (const a of m[3].matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) attrs[a[1]] = decode(a[2] ?? "")
      const node = { tag: m[2].toLowerCase(), attrs, children: [], html: "" }
      top.children.push(node)
      if (!m[4] && !VOID.has(node.tag)) stack.push(node)
      continue
    }
    top.children.push(decode(m[5]))
  }
  return root
}

const isEl = (n) => typeof n === "object"
function serialize(n) {
  if (!isEl(n)) return n
  const attrs = Object.entries(n.attrs)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("")
  return `<${n.tag}${attrs}>${n.children.map(serialize).join("")}</${n.tag}>`
}
function find(n, pred) {
  if (!isEl(n)) return null
  if (pred(n)) return n
  for (const c of n.children) {
    const hit = find(c, pred)
    if (hit) return hit
  }
  return null
}
function findAll(n, pred, out = []) {
  if (!isEl(n)) return out
  if (pred(n)) out.push(n)
  for (const c of n.children) findAll(c, pred, out)
  return out
}
/** Visible text; subtrees matched by skip are excluded (code blocks checked separately) */
function textOf(n, skip = () => false) {
  if (!isEl(n)) return n
  if (skip(n)) return ""
  return n.children.map((c) => textOf(c, skip)).join("")
}
const part = (name) => (n) => n.attrs["data-pi-part"] === name
const isCodeBlock = part("code-block")

/** PiProse blocks: <div data-pi-part="prose"><div>{AgentProse}</div></div>; AgentProse's children are the prose blocks */
function proseBlocks(tree) {
  const prose = find(tree, part("prose"))
  return prose.children[0].children[0].children.filter(isEl)
}

/** Block markers ("- ", "1.", "#", ">", "|") left raw at block start mean the structure was not rendered */
const RAW_BLOCK_START = /^\s*(?:[-+*][ \t]|\d+[.)]|#|>|\|)/
/** Stray inline markdown tokens or partial links / URLs */
const RAW_INLINE = /\*\*|~~|`|\[|\]|\]\(|https?:/

let mod
let files = []

before(async () => {
  const file = await bundleEntry("src/components/pi/conversation/PiProse.tsx")
  files.push(file)
  mod = await import(pathToFileURL(file).href)
})

after(() => {
  for (const f of files) fs.rmSync(f, { force: true })
})

const proseHtml = (props) => renderToStaticMarkup(React.createElement(mod.PiProse, props))
const thinkingHtml = (props) => renderToStaticMarkup(React.createElement(mod.PiThinkingText, props))

/**
 * Advance doc one character at a time and render at every step:
 *  - No flicker: visible text (excluding code blocks) has no stray markdown tokens or raw block markers;
 *  - No jump: visible text (whitespace stripped) only appends; completed blocks keep identical HTML; block count never shrinks;
 *  - Code block header shows the final language name from its first frame, and code only appends.
 */
function assertSteadyStream(doc, renderAt, blocksOf) {
  let prevText = ""
  let prevBlocks = []
  const labels = new Set()
  let prevCode = ""
  for (let n = 1; n <= doc.length; n++) {
    const shown = JSON.stringify(doc.slice(Math.max(0, n - 40), n))
    const tree = parse(renderAt(doc.slice(0, n)))
    const blocks = blocksOf(tree)
    for (const block of blocks) {
      if (isCodeBlock(block)) continue
      const text = textOf(block, (x) => isCodeBlock(x) || x.tag === "code")
      assert.doesNotMatch(text, RAW_INLINE, `raw marker leaked at char ${n}: ${shown} -> ${JSON.stringify(text)}`)
      for (const cell of findAll(block, (x) => ["p", "li", "th", "td", "h3", "h4"].includes(x.tag))) {
        assert.doesNotMatch(textOf(cell, (x) => x.tag === "code"), RAW_BLOCK_START, `raw block marker leaked at char ${n}: ${shown}`)
      }
    }
    const text = blocks
      .filter((b) => !isCodeBlock(b))
      .map((b) => textOf(b))
      .join("")
      .replace(/\s+/g, "")
    assert.ok(text.startsWith(prevText), `text jumped backward at char ${n}: ${shown}\nprev: ${prevText.slice(-30)}\nnext: ${text.slice(-30)}`)
    assert.ok(blocks.length >= prevBlocks.length, `block count decreased at char ${n}: ${shown}`)
    for (let k = 0; k < prevBlocks.length - 1; k++) {
      assert.equal(serialize(blocks[k]), serialize(prevBlocks[k]), `block ${k + 1} re-rendered at char ${n}: ${shown}`)
    }
    const code = blocks.find(isCodeBlock)
    if (code) {
      labels.add(textOf(find(code, part("code-head"))))
      const body = textOf(code.children[1])
      assert.ok(body.startsWith(prevCode), `code jumped backward at char ${n}: ${shown}`)
      prevCode = body
    }
    prevText = text
    prevBlocks = blocks
  }
  return labels
}

const REPLY = [
  "Fixed it. The **key** is that `total()` missed shipping, and the ~~old approach~~ is gone. See [docs](https://example.com/docs/cart) .",
  "Changes:",
  "- Fixed sum in `cart.ts`",
  "- Added **two** tests",
  "",
  "## Summary",
  "",
  "| File | Change |",
  "| --- | :---: |",
  "| `cart.ts` | Add shipping |",
  "| `cart.test.ts` | Add [2 cases](https://example.com/t) |",
  "",
  "1. Run `npm test`",
  "2. Run lint",
  "",
  "```ts",
  "export const total = (items) => sum(items) + shipping",
  "```",
  "",
  "All passed.",
].join("\n")

describe("PiProse streaming char-by-char render (react-dom/server)", () => {
  test("no flicker or jump: inline code, bold, strikethrough, links, list after paragraph, heading, table, ordered list, code block", () => {
    const labels = assertSteadyStream(REPLY, (text) => proseHtml({ markdown: text, streaming: true }), proseBlocks)
    assert.deepEqual([...labels], ["TypeScript"], "code block header shows final language name from frame 1")
  })

  test("final structure: link, strikethrough, table (aligned), lists, and code block are all present", () => {
    const tree = parse(proseHtml({ markdown: REPLY, streaming: true }))
    assert.equal(find(tree, (n) => n.tag === "a")?.attrs.href, "https://example.com/docs/cart")
    assert.equal(textOf(find(tree, (n) => n.tag === "del")), "old approach")
    assert.equal(findAll(tree, (n) => n.tag === "tr").length, 3)
    assert.equal(findAll(tree, (n) => n.tag === "li").length, 4)
    assert.equal(findAll(tree, isCodeBlock).length, 1)
  })

  test("streaming rich lists match the single final Markdown list including separators and file references", () => {
    for (const start of [undefined, 0, 1, 17]) {
      const marker = i => start === undefined ? "-" : (i + start) + "."
      const rows = Array.from({ length: 65 }, (_, i) =>
        marker(i) + " **更新 " + i + "** · Review _pending_ changes in `src/report.ts:19` and [notes](docs/release.md#L7).")
      const markdown = rows.join("\r\n")
      const final = proseHtml({ markdown })
      const live = text => proseHtml({ markdown: text, streaming: true })
      assert.equal(live(markdown), final)
      assert.equal(live(markdown + "\r\n" + marker(rows.length) + " "), final)
      assert.equal((final.match(/<(?:ul|ol)[ >]/g) ?? []).length, 1)
      assert.equal((final.match(/<li>/g) ?? []).length, rows.length)
      if (start !== undefined && start !== 1) assert(final.includes('<ol start="' + start + '">'))
    }
  })

  test("links: incomplete URL renders link text only without href; becomes a real link once complete without shifting text", () => {
    const at = (s) => parse(proseHtml({ markdown: s, streaming: true }))
    for (const s of ["See [do", "See [docs]", "See [docs](", "See [docs](https:/"]) {
      const tree = at(s)
      assert.equal(textOf(tree), s.startsWith("See [docs") ? "See docs" : "See do", s)
      assert.equal(find(tree, (n) => n.tag === "a"), null, s)
    }
    assert.equal(find(at("See [docs](https://e"), (n) => n.tag === "a")?.attrs.href, "https://e")
    assert.equal(textOf(at("See [docs] and")), "See [docs] and", "']' not followed by '(' stays literal text")
  })

  test("tables: header renders immediately as table (delimiter row filled, alignment preserved); trailing lone '|' row is hidden", () => {
    const at = (s) => parse(proseHtml({ markdown: s, streaming: true }))
    for (const s of ["| File | Ch", "| File | Change |", "| File | Change |\n|", "| File | Change |\n| --- | :-"]) {
      const tree = at(s)
      assert.ok(find(tree, (n) => n.tag === "table"), s)
      assert.equal(findAll(tree, (n) => n.tag === "th").length, 2, s)
      assert.equal(findAll(tree, (n) => n.tag === "td").length, 0, s)
    }
    const rows = at("| File | Change |\n| --- | --- |\n| a | b |\n|")
    assert.equal(findAll(rows, (n) => n.tag === "tr").length, 2, "empty row is not rendered")
  })

  test("incomplete fence header renders no code block; once complete header shows final language immediately", () => {
    const at = (s) => parse(proseHtml({ markdown: s, streaming: true }))
    assert.equal(find(at("Intro\n\n```pyth"), isCodeBlock), null)
    const open = find(at("Intro\n\n```python\nprint(1"), isCodeBlock)
    assert.equal(textOf(find(open, part("code-head"))), "Python")
    const closed = find(at("Intro\n\n```python\nprint(1)\n```\n\nAfter"), isCodeBlock)
    assert.equal(textOf(find(closed, part("code-head"))), "Python")
  })

  test("a collapsed code fence keeps only the visible lines and peek in the DOM", () => {
    const rows = Array.from({ length: 2400 }, (_, i) => "const 结果" + i + ' = "✅";')
    const render = (count, streaming) => {
      const code = rows.slice(0, count).join("\n")
      const markdown = "```js\n" + code + (streaming ? "" : "\n```")
      return find(parse(proseHtml({ markdown, streaming })), isCodeBlock)
    }
    for (const streaming of [true, false]) {
      const short = render(12, streaming)
      assert.equal(find(short, part("card-foot")), null)
      assert.equal(textOf(find(short, n => n.tag === "code")), rows.slice(0, 12).join("\n"))
      const peek = render(13, streaming)
      const long = render(rows.length, streaming)
      assert.equal(textOf(find(long, n => n.tag === "code")), rows.slice(0, 13).join("\n"))
      assert.equal(find(long, part("card-foot")).attrs["aria-expanded"], "false")
      assert.equal(serialize(long), serialize(peek))
    }
  })

  test("a very long line stays complete and selectable without per-token DOM", () => {
    const code = 'const 内容 = "文字💬", '.repeat(3000)
    const fence = find(parse(proseHtml({ markdown: "```js\n" + code + "\n```" })), isCodeBlock)
    const line = find(fence, n => n.tag === "code")
    assert.equal(textOf(line), code)
    assert.equal(findAll(line, n => n.tag === "span").length, 0)
    assert.equal(find(fence, part("card-foot")), null)
  })

  test("cut replies close unclosed formatting; completed replies stay verbatim", () => {
    const cut = parse(proseHtml({ markdown: "Result: **all tests pass", cut: true }))
    assert.equal(textOf(find(cut, (n) => n.tag === "strong")), "all tests pass")
    const done = parse(proseHtml({ markdown: "Result: **all tests pass" }))
    assert.equal(find(done, (n) => n.tag === "strong"), null)
    assert.match(textOf(done), /\*\*all tests pass/)
  })

  test("explicitly folded long reply clips height with fade and shows a Show more button", () => {
    const tree = parse(proseHtml({ markdown: "First\n\nSecond", fold: { maxHeight: 180 } }))
    const box = find(tree, (n) => n.attrs["data-pi-fold"] === "clipped")
    assert.match(box.attrs.style, /max-height:180px/)
    assert.match(box.attrs.style, /mask-image:linear-gradient/)
    assert.equal(find(tree, (n) => n.tag === "button")?.attrs["aria-label"], "Show more")
  })
})

describe("PiThinkingText", () => {
  const THOUGHT = [
    "**Check sum first**",
    "`total()` misses shipping; ~~maybe cache~~ not cache. See [cart docs](https://example.com/cart).",
    "To change:",
    "- `cart.ts`",
    "- tests",
  ].join("\n")
  const blocksOf = (tree) => find(tree, part("thinking-text")).children.filter(isEl)

  test("streaming char-by-char render is also flicker- and jump-free", () => {
    assertSteadyStream(THOUGHT, (text) => thinkingHtml({ text, streaming: true }), blocksOf)
  })

  test("completed thought folds code blocks over 12 lines with fade and Expand code button; stays open while streaming", () => {
    const code = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n")
    const text = `Check:\n\n\`\`\`js\n${code}\n\`\`\``
    const done = parse(thinkingHtml({ text, fold: true }))
    const fold = find(done, part("thinking-code-fold"))
    assert.ok(fold)
    assert.match(find(fold, part("thinking-code")).attrs.style, /max-height:calc\(12lh \+ 12px\)/)
    const toggle = find(fold, (n) => n.tag === "button")
    assert.equal(textOf(toggle), "Expand code (20 lines)")
    assert.equal(toggle.attrs["aria-expanded"], "false")
    const live = parse(thinkingHtml({ text, streaming: true }))
    assert.equal(find(live, part("thinking-code-fold")), null)
    assert.equal(find(live, part("thinking-code")).attrs.style, undefined)
    const short = parse(thinkingHtml({ text: "```js\na\nb\n```", fold: true }))
    assert.equal(find(short, part("thinking-code-fold")), null, "short code block does not fold")
  })
})

describe("Terminal / Changes pane empty states", () => {
  let panes
  before(async () => {
    const terminal = await bundleEntry("src/components/pi/conversation/PiTerminalPane.tsx")
    const changes = await bundleEntry("src/components/pi/conversation/PiChangesPane.tsx")
    files.push(terminal, changes)
    panes = { ...(await import(pathToFileURL(terminal).href)), ...(await import(pathToFileURL(changes).href)) }
  })
  const render = (Comp, props) => parse(renderToStaticMarkup(React.createElement(Comp, props)))

  test("empty states distinguish no activity yet from session not yet loaded", () => {
    const terminal = (unloaded) => render(panes.PiTerminalPane, { items: [], now: 0, variant: "desktop", unloaded })
    const changes = (unloaded) => render(panes.PiChangesPane, { files: [], total: { added: 0, removed: 0 }, variant: "desktop", unloaded })
    assert.equal(textOf(terminal(false)), "No commands run in this session yetOutput will expand here while pi runs commands")
    assert.equal(textOf(terminal(true)), "Session hasn’t loaded yetCommands run in this session will appear here after you send the first message and it loads")
    assert.equal(find(terminal(true), part("terminal-pane")).attrs["data-empty"], "unloaded")
    assert.equal(textOf(changes(false)), "No files edited in this session yet")
    assert.equal(textOf(changes(true)), "Session hasn’t loaded yetEdit history for this session will appear here after you send the first message and it loads")
  })
})

describe("Round 6: stopped write / edit cards show Cancelled", () => {
  let m
  before(async () => {
    const tools = await bundleEntry("src/components/pi/conversation/tools.ts")
    const card = await bundleEntry("src/components/pi/conversation/PiDiffCard.tsx")
    files.push(tools, card)
    m = { ...(await import(pathToFileURL(tools).href)), ...(await import(pathToFileURL(card).href)) }
  })
  const block = (name, input, extra = {}) => ({ kind: "tool", id: name, name, argsText: "", input, outputText: "", state: "input-streaming", ...extra })
  const write = (extra) => block("write", { path: "USAGE.md", content: "# Usage\n- first item" }, extra)
  const edit = (outputText) => block("edit", { path: "cart.js", edits: [{ oldText: "  return sum", newText: "  return sum + shipping" }] }, { state: "output-error", outputText })

  test("stoppedEnd matches aborted or AbortSignal error text; real errors, length, and toolUse return false", () => {
    assert.equal(m.stoppedEnd("aborted", undefined), true)
    assert.equal(m.stoppedEnd("error", "The operation was aborted."), true)
    assert.equal(m.stoppedEnd("error", '529 {"type":"overloaded_error"}'), false)
    assert.equal(m.stoppedEnd("length", undefined), false)
    assert.equal(m.stoppedEnd("toolUse", undefined), false)
  })

  test("mid-arg stop becomes aborted while active streaming stays running; aborted execution becomes aborted while real failure stays failed", () => {
    assert.equal(m.streamToolStatus(write(), true), "aborted")
    assert.equal(m.streamToolStatus(write({ state: "input-available" }), true), "aborted")
    assert.equal(m.streamToolStatus(write(), false), "running")
    assert.equal(m.streamToolStatus(write({ state: "output-available" }), true), "succeeded")
    assert.equal(m.streamToolStatus(edit("Operation aborted"), false), "aborted")
    assert.equal(m.streamToolStatus(edit("Could not find the exact text in cart.js."), false), "failed")
    const grep = block("grep", { pattern: "TODO" })
    assert.deepEqual([m.exploreRowOf(grep, true).running, m.exploreRowOf(grep).running], [false, true], "stopped explore row stops spinning")
  })

  test("write stopped mid-stream (pi stores arguments {}) is aborted and shows Wrote file; known path shows filename", () => {
    const stoppedWrite = block("write", {}, { state: "input-available" })
    assert.equal(m.streamToolStatus(stoppedWrite, true), "aborted")
    assert.equal(m.editsOf(stoppedWrite), undefined)
    assert.deepEqual(m.diffLineOf(stoppedWrite, false), { verb: "Wrote file" })
    assert.deepEqual(m.diffLineOf(block("edit", { path: "src/cart.js" }), true), { verb: "Editing", detail: "cart.js" })
  })

  test("editsOf extracts paired replacements from edits[] and legacy oldText/newText; ignores incomplete pairs", () => {
    assert.deepEqual(m.editsOf(edit("")), [{ oldText: "  return sum", newText: "  return sum + shipping" }])
    assert.deepEqual(m.editsOf(block("edit", { path: "a.js", oldText: "a", newText: "b" })), [{ oldText: "a", newText: "b" }])
    assert.equal(m.editsOf(block("edit", { path: "a.js", edits: [{ oldText: "a" }] })), undefined)
    assert.equal(m.editsOf(write()), undefined)
  })

  const card = (props) => parse(renderToStaticMarkup(React.createElement(m.PiDiffCard, { path: "cart.js", variant: "desktop", ...props })))
  const headOf = (tree) => find(tree, part("diff-card")).children.filter(isEl)[0]

  test("card header trailing status: Cancelled is secondary gray, Failed is error red, absent otherwise", () => {
    const trailing = (props) => headOf(card({ content: "a", ...props })).children.filter(isEl).at(-1)
    assert.equal(textOf(trailing({ cancelled: true })), "Cancelled")
    assert.match(trailing({ cancelled: true }).attrs.class, /--cw-pi-text-secondary/)
    assert.equal(textOf(trailing({ failed: true })), "Failed")
    assert.match(trailing({ failed: true }).attrs.class, /--cw-pi-error/)
    assert.doesNotMatch(textOf(headOf(card({ content: "a" }))), /Cancelled|Failed/)
  })

  test("tools English phrases and explore summary / detail format", () => {
    assert.equal(m.bashPhrase("date; env | sort"), "Run command")
    assert.equal(m.bashPhrase("npm test"), "Run tests")
    assert.equal(m.bashPhrase("git status"), "Check git status")
    assert.equal(
      m.exploreSummary([block("grep", { pattern: "foo" }), block("ls", {}, { outputText: "a\nb\n" })]),
      "2 files, 1 search",
    )
    assert.deepEqual(m.exploreRowOf(block("grep", { pattern: "foo", path: "ui/src" }, { state: "output-available", outputText: "a:1\n" })), {
      id: "grep",
      running: false,
      failed: false,
      verb: "Search",
      target: "foo",
      scope: "ui/src",
      count: "1 match",
    })
  })

  test("edit card without patch renders removed/added lines from oldText -> newText with blank line numbers", () => {
    const edits = [{ oldText: "  const sum = 0\n  return sum", newText: "  const sum = 0\n  return sum + shipping" }]
    for (const variant of ["desktop", "phone"]) {
      const tree = card({ edits, failed: true, variant })
      assert.equal(textOf(find(tree, (n) => n.attrs["data-slot"] === "diff-stat")), "+1-1")
      const lines = findAll(tree, (n) => n.attrs["data-slot"] === "diff-line").map((n) => [n.attrs["data-kind"], textOf(find(n, (x) => x.attrs["data-slot"] === "diff-code"))])
      assert.deepEqual(lines, [["context", "  const sum = 0"], ["del", "  return sum"], ["add", "  return sum + shipping"]])
      assert.ok(findAll(tree, (n) => n.attrs["data-slot"] === "diff-lineno").every((n) => textOf(n) === ""), "line numbers stay blank when line offset is unknown")
    }
  })
})
