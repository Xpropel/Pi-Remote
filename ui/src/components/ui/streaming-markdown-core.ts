import { marked, type Tokens } from "marked"

/**
 * Pure core of streaming Markdown: only "split stable prefix / parse tail", no React.
 *
 * Stable prefix = content before the last blank line **outside a code fence**. GFM tables cannot
 * contain blank lines between rows (a blank line ends the table), so splitting on blank lines never splits a table;
 * blank lines inside fenced code must be skipped or a code block would be cleaved in half.
 */

export type StreamingSplit = {
  prefix: string
  tail: string
}

export type StreamingTable = {
  header: Tokens.TableCell[]
  rows: Tokens.TableCell[][]
  align: Tokens.Table["align"]
}

export type StreamingTailNode =
  | { kind: "markdown"; raw: string }
  | { kind: "table"; table: StreamingTable }
  /** Closed code block: hand off to normal Markdown; caret must not be injected into code text. */
  | { kind: "code"; raw: string }
  /** Open fence awaiting closing line: render as plain text first, hand off to normal Markdown once closed. */
  | { kind: "open-code"; raw: string; text: string; lang?: string }
  | { kind: "space" }

type Fence = { char: "`" | "~"; length: number }

function indentOf(line: string) {
  let width = 0
  for (const char of line) {
    if (char === " ") width += 1
    else if (char === "\t") width += 4 - (width % 4)
    else break
  }
  return width
}

function isBlank(line: string) {
  return /^\s*$/.test(line)
}

function isListLine(line: string) {
  return /^\s*(?:[-+*]|\d{1,9}[.)])(?:\s+|$)/.test(line)
}

function isQuoteLine(line: string) {
  return /^\s{0,3}>/.test(line)
}

/** CommonMark fences may be indented 0-3 spaces; 4 spaces is indented code, not a fence. */
function openFence(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return null
  const marker = match[1]
  // Backtick fence info string cannot contain additional backticks.
  if (marker[0] === "`" && match[2].includes("`")) return null
  return { char: marker[0] as Fence["char"], length: marker.length }
}

function closesFence(line: string, fence: Fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  return !!match && match[1][0] === fence.char && match[1].length >= fence.length
}

function previousNonBlank(lines: string[], index: number) {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (!isBlank(lines[cursor])) return lines[cursor]
  }
  return null
}

function nextNonBlank(lines: string[], index: number) {
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    if (!isBlank(lines[cursor])) return lines[cursor]
  }
  return null
}

/**
 * Whether this blank line may serve as a prefix boundary.
 * Avoid blank lines between list items, blockquotes, or inside indented code: better to split less
 * than cause "numbering restarts at 1" or split code blocks during streaming.
 */
function canSplitAtBlank(lines: string[], index: number) {
  const previous = previousNonBlank(lines, index)
  if (previous === null) return false
  const next = nextNonBlank(lines, index)
  if (next === null) return true

  const previousIndent = indentOf(previous)
  const nextIndent = indentOf(next)
  // Both sides indented: likely fenced/indented code inside a list item. Better to keep this chunk in the active tail
  // than split a 2-space-indented nested fence across a blank line.
  if (previousIndent >= 2 && nextIndent >= 2) return false
  if (nextIndent >= 4) return false
  if (previousIndent >= 4) return false
  if (isQuoteLine(previous) && isQuoteLine(next)) return false
  if (isListLine(previous) && (isListLine(next) || nextIndent >= 2)) return false
  return true
}

/**
 * Split streamed text into "stable prefix + active tail".
 * Scans only lines and fence state without running marked.lexer on the full text; callers can memoize while prefix is unchanged.
 */
export function splitStreamingMarkdown(text: string): StreamingSplit {
  if (!text) return { prefix: "", tail: "" }
  const lines = text.split("\n")
  const offsets: number[] = new Array(lines.length)
  let offset = 0
  for (let index = 0; index < lines.length; index += 1) {
    offsets[index] = offset
    offset += lines[index].length + 1
  }

  let fence: Fence | null = null
  let splitAt = -1
  // split("\n") on "a\n" leaves a trailing empty string that is just a line ending, not a blank line.
  // Without skipping it, every newline-terminated delta would advance the prefix and re-lex the whole prefix per delta.
  const syntheticLastLine = text.endsWith("\n") ? lines.length - 1 : -1
  for (let index = 0; index < lines.length; index += 1) {
    if (index === syntheticLastLine) break
    // Windows text may be CRLF: check content without \r, advance offset by original length.
    const line = lines[index].replace(/\r$/, "")
    if (fence) {
      if (closesFence(line, fence)) fence = null
    } else {
      const opening = openFence(line)
      if (opening) {
        fence = opening
      } else if (isBlank(line) && canSplitAtBlank(lines, index)) {
        // Include the blank line newline in the prefix so the next segment starts right after it without sticking.
        splitAt = offsets[index] + lines[index].length + (index < lines.length - 1 ? 1 : 0)
      }
    }
  }

  if (splitAt <= 0) return { prefix: "", tail: text }
  return { prefix: text.slice(0, splitAt), tail: text.slice(splitAt) }
}

/** Returns true for closed fenced code blocks; indented code blocks also count as "closed". */
export function isFenceClosed(raw: string): boolean {
  const lines = raw.split("\n").map((line) => line.replace(/\r$/, ""))
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  if (!lines.length) return true
  const opening = openFence(lines[0])
  if (!opening) return true
  if (lines.length < 2) return false
  return closesFence(lines[lines.length - 1], opening)
}

/**
 * Parse only the active tail (usually the last paragraph); marked recognizes tables once the separator line is complete.
 * Unclosed fences stay as open-code for plain-text rendering so half-finished code blocks do not flash broken structure.
 */
export function parseStreamingTail(tail: string): StreamingTailNode[] {
  if (!tail) return []
  return marked.lexer(tail).flatMap((token): StreamingTailNode[] => {
    if (token.type === "space") return [{ kind: "space" }]
    if (token.type === "table") {
      return [{ kind: "table", table: { header: token.header, rows: token.rows, align: token.align } }]
    }
    if (token.type === "code") {
      if (token.raw && !isFenceClosed(token.raw)) {
        return [{ kind: "open-code", raw: token.raw, text: token.text, lang: token.lang }]
      }
      return [{ kind: "code", raw: token.raw }]
    }
    return [{ kind: "markdown", raw: token.raw }]
  })
}

/** For tests and debugging: verify whether text parses as a GFM table without rendering React. */
export function parseStreamingTable(tail: string): StreamingTable | null {
  const node = parseStreamingTail(tail).find((item) => item.kind === "table")
  return node && node.kind === "table" ? node.table : null
}
