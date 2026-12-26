import { marked } from "marked"

/**
 * Split the "stable prefix" of streaming markdown into independently memoizable blocks (UI·perf med-5).
 *
 * Background: `streaming-markdown-core.splitStreamingMarkdown` returns a stable prefix (up to the last blank line outside fences),
 * which grows each time streaming crosses a blank-line boundary. Passing the whole prefix to one `MarkdownBlock` forces every
 * previously stable paragraph through react-markdown (remark parse -> hast -> React elements) again, getting slower near the end.
 *
 * Chunk boundary = marked's **top-level token** boundaries: lists, blockquotes, fenced code, and tables are already whole tokens,
 * so lists never split in half (restarting numbering at 1) and fences are never split inside. Prefix growth only **appends new tokens**;
 * existing tokens keep identical raw text -> stable string references per chunk -> `MarkdownBlock` memo hits, parsing only new segments.
 *
 * Pure function (no React); loaded directly by node --test.
 */
export function stableChunksOf(prefix: string): string[] {
  if (!prefix) return []
  const chunks: string[] = []
  for (const token of marked.lexer(prefix)) {
    // space tokens are just blank lines between blocks: blocks render identically without them, saving a component layer
    if (token.type === "space") continue
    if (token.raw) chunks.push(token.raw)
  }
  return chunks
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
/** Inline markers do not cross these lines: list items, headings, and table rows start separately (blockquote continuations stay in the same paragraph) */
const BLOCK_START = /^ {0,3}(?:[-+*][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|\|)/

/**
 * Start of the last paragraph; returns -1 if ending inside an unclosed fence or if the last paragraph is indented code (backticks there are code, not closed).
 */
function lastParagraphStart(text: string): number {
  let fence: { char: string; length: number } | null = null
  let start = 0
  let afterBlank = true
  let offset = 0
  const lines = text.split("\n")
  // A single trailing newline merely ends the last line, not a blank line
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "")
    const lineStart = offset
    offset += raw.length + 1
    if (fence) {
      const close = FENCE_CLOSE.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        fence = null
        start = offset
        afterBlank = true
      }
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
      fence = { char: open[1][0], length: open[1].length }
      continue
    }
    if (!line.trim()) {
      start = offset
      afterBlank = true
      continue
    }
    if (afterBlank || BLOCK_START.test(line)) {
      if (afterBlank && /^(?: {4}|\t)/.test(line)) return -1
      start = lineStart
    }
    afterBlank = false
  }
  return fence ? -1 : Math.min(start, text.length)
}

/** Open inline markers in the last paragraph (outer to inner). Text inside code / url is literal and ignores other markers */
type OpenMark =
  | { kind: "code"; at: number; len: number }
  | { kind: "strong" | "strike"; at: number; len: number }
  /** After [ and before ]: link text half-written */
  | { kind: "bracket"; at: number }
  /** Stopped right at ]: ( has not arrived yet */
  | { kind: "label"; at: number }
  /** After ]( and before ): URL half-written; quote = opening quote of half-written title */
  | { kind: "url"; depth: number; quote: string }

/** List item only has task-list syntax [, [ ], or [x] (checkbox, not a link), with no text after yet */
const TASK_ONLY = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))[ \t]+\[[ xX]?\]?$/

/** Strip markers opened with no text yet (along with preceding whitespace); close markers that have text */
function closeMark(body: string, mark: OpenMark): string {
  const drop = (at: number) => body.slice(0, at).trimEnd()
  switch (mark.kind) {
    case "url":
      return body + mark.quote + ")".repeat(mark.depth)
    case "label":
      return body + "()"
    case "bracket":
      return body.length > mark.at + 1 ? body + "]()" : drop(mark.at)
    case "code":
      return body.length > mark.at + mark.len ? body + "`".repeat(mark.len) : drop(mark.at)
    default:
      return body.length > mark.at + mark.len ? body + (mark.kind === "strong" ? "*" : "~").repeat(mark.len) : drop(mark.at)
  }
}

/**
 * Truncated Markdown ending (active streaming tail; stopped / errored / length-limited reply): close unclosed inline markers in the last paragraph
 * so no stray marker chars flash; once following text arrives and closes them, render as-is. Markers with no following text are stripped.
 *  - Inline code `, bold **, strikethrough ~~: append matching closing chars;
 *  - Link: half-written URL ([text](http...) closes with ) (and closes half-written title quote first); half-written link text ([text) or ending at ] closes as [text](),
 *    rendering text as link without flashing [ ] (MdLink renders text only when URL is incomplete); leading list task-list [ ] / [x] is suppressed instead of treated as a link;
 *  - Ending on a run of ambiguous marker chars (first * of **, first ` of ``, trailing \): hold back the run until more text arrives.
 * Inspects only the last paragraph (inline markers don't cross paragraphs); endings inside unclosed fences are left to fence handling verbatim.
 */
export function closeOpenInline(text: string): string {
  const start = lastParagraphStart(text)
  if (start < 0 || start >= text.length) return text
  const seg = text.slice(start)
  // Work backward from the end. Forward searches for a trailing run
  // repeatedly rescan large spans of whitespace in aligned output.
  const trimmed = seg.trimEnd()
  const trailing = seg.slice(trimmed.length)
  let end = trimmed.length
  if (trimmed.endsWith("\\")) end--
  else while (end && "*~\x60".includes(trimmed[end - 1])) end--
  const body = trimmed.slice(0, end)
  // Suppress checkbox marker first (avoids flashing "[x]" before becoming a checkbox), keeping only the list marker (remaining "-" is held back by holdBackMarkerLine)
  const task = TASK_ONLY.exec(body)
  if (task) return text.slice(0, start) + task[1] + trailing
  // Nothing trimmed: trailing ] genuinely has no text after yet, possibly finishing link text while waiting for (
  const atEnd = body.length === seg.length
  const stack: OpenMark[] = []
  const lastIndexOf = (kind: OpenMark["kind"]) => stack.findLastIndex((m) => m.kind === kind)
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    const top = stack[stack.length - 1]
    if (top?.kind === "code") {
      if (ch === "`") {
        let j = i
        while (body[j] === "`") j++
        if (j - i === top.len) stack.pop()
        i = j
      } else i++
      continue
    }
    if (top?.kind === "url") {
      if (ch === "\\") i++
      else if (top.quote) {
        if (ch === top.quote) top.quote = ""
      } else if ((ch === '"' || ch === "'") && /\s/.test(body[i - 1])) top.quote = ch
      else if (ch === "(") top.depth++
      else if (ch === ")" && --top.depth === 0) stack.pop()
      i++
      continue
    }
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "`") {
      let j = i
      while (body[j] === "`") j++
      stack.push({ kind: "code", at: i, len: j - i })
      i = j
      continue
    }
    if (ch === "[") {
      stack.push({ kind: "bracket", at: i })
      i++
      continue
    }
    if (ch === "]") {
      const b = lastIndexOf("bracket")
      if (b >= 0) {
        const at = (stack[b] as { at: number }).at
        // Unmatched emphasis opened inside link text cannot cross outside (CommonMark); close it together
        stack.length = b
        if (body[i + 1] === "(") {
          stack.push({ kind: "url", depth: 1, quote: "" })
          i += 2
          continue
        }
        if (i === body.length - 1 && atEnd) stack.push({ kind: "label", at })
      }
      i++
      continue
    }
    if (ch === "*" || ch === "~") {
      let j = i
      while (body[j] === ch) j++
      const len = j - i
      const kind = ch === "*" ? "strong" : "strike"
      if (ch === "*" ? len >= 2 : len === 2) {
        const k = lastIndexOf(kind)
        // Simplified CommonMark left / right-flanking: open = immediately followed by non-whitespace (or end of string), close = immediately preceded by non-whitespace; closing also closes unmatched inner markers
        if (k >= 0) {
          if (!/\s/.test(body[i - 1])) stack.length = k
        } else if (j >= body.length || !/\s/.test(body[j])) stack.push({ kind, at: i, len: Math.min(len, 3) })
      }
      i = j
      continue
    }
    i++
  }
  if (!stack.length && body.length + trailing.length === seg.length) return text
  // Closing chars must hug text (** preceded by whitespace is not a close)
  let out = body.trimEnd()
  for (let k = stack.length - 1; k >= 0; k--) out = closeMark(out, stack[k])
  return text.slice(0, start) + out + trailing
}

const TABLE_LINE = /^ {0,3}\|/
const DELIM_CELL = /^:?-+:?$/

/** Split a table row into cells: strip outer |; \| is literal inside a cell */
function tableCells(line: string): string[] {
  let s = line.trim()
  if (s.startsWith("|")) s = s.slice(1)
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1)
  return s.split(/(?<!\\)\|/).map((c) => c.trim())
}

/** Complete separator row: column count matches header; preserve any alignment colons already written (:--- / ---: / :---:) */
function delimiterRow(count: number, typed: readonly string[]): string {
  const cells = Array.from({ length: count }, (_, k) => {
    const c = typed[k] ?? ""
    return DELIM_CELL.test(c) ? c : c.startsWith(":") ? ":---" : "---"
  })
  return `| ${cells.join(" | ")} |`
}

/** Whether these lines end inside an unclosed fence */
function endsInFence(lines: readonly string[]): boolean {
  let fence: { char: string; length: number } | null = null
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "")
    if (fence) {
      const close = FENCE_CLOSE.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open && !(open[1][0] === "`" && line.slice(open[0].length).includes("`"))) fence = { char: open[1][0], length: open[1].length }
  }
  return fence != null
}

/**
 * Finish a half-written table (when the trailing block is table rows) so it renders as a table as soon as the header appears instead of flashing "| a | b |".
 *  - Separator row missing / half-written: complete it (column count matches header, preserving written alignment colons); if row 2 doesn't look like a separator, leave as-is;
 *  - Last row has no text yet (only | typed): omit it for now (blank row is shorter than populated row; grows in once text arrives).
 * Header must be preceded by a blank line, heading, or start of input (ignore | inside paragraph continuations); ignore fences.
 */
export function closeOpenTable(text: string): string {
  const end = text.trimEnd().length
  const lines = text.slice(0, end).split("\n")
  let first = lines.length
  while (first > 0 && TABLE_LINE.test(lines[first - 1])) first--
  if (first === lines.length) return text
  const before = first > 0 ? lines[first - 1] : ""
  if (before.trim() && !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(before)) return text
  if (endsInFence(lines.slice(0, first))) return text
  const rows = lines.slice(first)
  const header = tableCells(rows[0])
  const filled = (row: string) => tableCells(row).some(Boolean)
  if (rows.length > 2 && !filled(rows[rows.length - 1])) rows.pop()
  if (rows.length === 1) {
    if (!filled(rows[0])) return lines.slice(0, first).join("\n") + (first > 0 ? "\n" : "")
    rows.push(delimiterRow(header.length, []))
  } else {
    const typed = tableCells(rows[1])
    if (typed.length !== header.length || !typed.every((c) => DELIM_CELL.test(c))) {
      if (!/^[\s|:-]*$/.test(rows[1]) || typed.length > header.length) return text
      rows[1] = delimiterRow(header.length, typed)
    }
  }
  const out = [...lines.slice(0, first), ...rows].join("\n")
  return out === text.slice(0, end) ? text : out + text.slice(end)
}

/** Last line has only block markers and no text yet ("-", "1.", "#", ">", "|", "---"...) */
const MARKER_ONLY_LINE = /^ {0,3}(?:[-+*=_#>|]+|\d{1,9}[.)]?)[ \t]*$/

/**
 * Last line has only block markers typed: omit it for now. Otherwise "-" turns the previous line into a setext heading, "1." renders as paragraph text, and "#" renders as an empty heading,
 * jumping to list / heading once text arrives. Only inspects an unterminated final line (lines ending in newline render normally).
 */
function holdBackMarkerLine(text: string): string {
  const nl = text.lastIndexOf("\n")
  const last = text.slice(nl + 1)
  return last && MARKER_ONLY_LINE.test(last) ? text.slice(0, nl + 1) : text
}

/**
 * Stabilize a truncated Markdown ending (active streaming tail; halted reply / thinking):
 * close open inline markers in the last paragraph (closeOpenInline) -> hold back a trailing marker-only line (stripping [ ] may also leave a lone "-")
 * -> complete a half-written table separator (closeOpenTable).
 */
export function closeOpenMarkdown(text: string): string {
  return closeOpenTable(holdBackMarkerLine(closeOpenInline(text)))
}
