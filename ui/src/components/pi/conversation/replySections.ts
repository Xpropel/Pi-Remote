// Split large replies only between complete top-level blocks. Avoid any
// split at a possible reference definition or HTML block because those can
// affect a distant paragraph. Lists, quotes, indents and fences stay intact.
const TARGET = 1280
const MAX_PLAIN_COLUMNS = 64
export const REPLY_SECTION_THRESHOLD = TARGET * 3
const OPEN = /^ {0,3}(\x60{3,}|~{3,})(.*)$/
const CLOSE = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/
const CONTINUATION = /^(?:\s|>|(?:[-+*]|\d{1,9}[.)])(?:\s|$))/

export function replySections(text: string): string[] {
  return splitReply(text).sections
}

// Record each start in the same pass as the split. A live code fence
// keeps its source line when a longer reply starts using sections.
export function splitReply(text: string) {
  const lineOffsets = [0]
  if (text.length <= REPLY_SECTION_THRESHOLD || /\]:|\r(?!\n)|^ {0,3}</m.test(text)) return { sections: [text], lineOffsets }
  let start = 0, at = 0, lineNumber = 0
  let blank = false, fence = ""
  const sections: string[] = []
  while (at < text.length) {
    const newline = text.indexOf("\n", at)
    const end = newline < 0 ? text.length : newline
    const line = text.slice(at, text[end - 1] === "\r" ? end - 1 : end)
    if (fence) {
      const close = CLOSE.exec(line)?.[1]
      if (close && fence[0] === close[0] && close.length >= fence.length) fence = ""
    } else if (/^[ \t]*$/.test(line)) {
      blank = true
    } else {
      const marker = OPEN.exec(line)
      if (marker && (marker[1][0] === "~" || !marker[2].includes("\x60"))) fence = marker[1]
      if (blank && at && (at - start >= TARGET || line.length >= TARGET || fence || line[0] === "|") && !CONTINUATION.test(line)) {
        sections.push(text.slice(start, at))
        lineOffsets.push(lineNumber)
        start = at
      }
      blank = false
    }
    at = end + 1
    lineNumber++
  }
  sections.push(text.slice(start))
  return { sections, lineOffsets }
}

// Plain single paragraphs need no Markdown or file-link parsing. Separate
// text nodes at spaces and CJK punctuation so appending to the last one
// does not replace 100+ KiB of laid-out text. Keep one paragraph so find
// and selection work across the joins, including unspaced CJK prose.
export function plainParagraph(text: string): string[] | null {
  if (text.length < TARGET || /^(?:\s|[-+=]|\d{1,9}[.)]\s)/.test(text)) return null
  const value = text.trimEnd()
  if (/[\r\n\x60\\<>[\]#_*~|&@/]|\.\S/.test(value)) return null
  const parts = []
  const boundary = / |[。！？，、；](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu
  let at = 0
  for (;;) {
    boundary.lastIndex = at + 1024
    if (!boundary.test(value)) break
    parts.push(value.slice(at, boundary.lastIndex))
    at = boundary.lastIndex
  }
  parts.push(value.slice(at))
  return parts
}

// A tight, single-level list can grow by one item without reparsing the
// entire block. Require one space and a letter after each marker to rule
// out nested lists, indented blocks and other Markdown at the item start.
export function plainList(text: string, streaming = false) {
  if (text.length < TARGET) return null
  const ordered = text[0] !== "-"
  const marker = ordered ? /^\d{1,9}\. (?=\p{L})/u : /^- (?=\p{L})/u
  if (!marker.test(text)) return null
  if (/[\x60\\<>[\]#_*~|&@/]|\.\S|\r(?!\n)|[^\S \r\n]/.test(text) || text.includes("\0")) return null
  const rows = text.split(/\r?\n/)
  const last = rows.at(-1)!
  // Match closeOpenMarkdown's holdback of an unfinished final marker.
  if (!last || (streaming && (ordered ? /^\d{1,9}\.? *$/ : /^- *$/).test(last))) rows.pop()
  if (rows.length < 8) return null
  const start = ordered ? Number.parseInt(rows[0], 10) : undefined
  for (let i = 0; i < rows.length; i++) {
    const prefix = marker.exec(rows[i])
    if (!prefix) return null
    rows[i] = rows[i].slice(prefix[0].length).trimEnd()
  }
  return { rows, start }
}

// Only partition a tight list of independent single-line items. A letter
// (possibly after inline punctuation) rules out a nested block, task or
// thematic break. Leave definitions, HTML and explicit breaks unsplit.
// Keep every marker and all inline syntax for the normal Markdown parser.
const LIST_GROUP_ROWS = 16
export function streamingListGroups(text: string) {
  if (text.length < REPLY_SECTION_THRESHOLD) return null
  const ordered = text[0] !== "-"
  const marker = ordered ? /^\d{1,9}\. (?=[*_~\x60]{0,2}\p{L})/u : /^- (?=[*_~\x60]{0,2}\p{L})/u
  if (!marker.test(text) || /\]:|\[\^|[<>\t]|\r(?!\n)|(?:\\|  )\r?\n|\x60{3}|~{3}/.test(text)) return null
  const rows = text.split(/\r?\n/)
  if (!rows.at(-1)) rows.pop()
  if (rows.length <= LIST_GROUP_ROWS || !rows.every(row => marker.test(row))) return null
  const parts: string[] = []
  for (let i = 0; i < rows.length; i += LIST_GROUP_ROWS) {
    parts.push(rows.slice(i, i + LIST_GROUP_ROWS).join("\n"))
  }
  return { parts, start: ordered ? Number.parseInt(rows[0], 10) : undefined }
}

// A complete rectangular table of unformatted cells needs no inline parser.
// Reject escapes, links, entities, alignment and continuation rows. Leave
// malformed tables to the Markdown parser. If the current stream ends in
// a partial row, project just that row into the existing column count so
// appending one token doesn't replace the table and the reader's selection.
export function plainTableRows(text: string, streaming = false): string[] | null {
  if (text.length < TARGET || text[0] !== "|") return null
  // Dates, fractions and file paths contain single slashes. The plain row
  // renderer already links files. Leave URL autolinks to the GFM parser.
  if (/[\x60\\<>[\]#_*~&@]|\/\/|\bwww\.|\r(?!\n)|[^\S \r\n]/i.test(text) || text.includes("\0")) return null
  const rows = text.trimEnd().split(/\r?\n/)
  if (rows.length < 8 || !/^\|(?: *-+ *\|)+$/.test(rows[1])) return null
  // Count the two outer pipes and at most one unexpected cell. A malformed
  // row of only pipes must not allocate an array proportional to its length.
  const columns = rows[1].split("|", MAX_PLAIN_COLUMNS + 3).length - 2
  if (columns < 1 || columns > MAX_PLAIN_COLUMNS) return null
  if (streaming && !text.endsWith("\n")) {
    const tail = rows.at(-1)!
    if (tail[0] !== "|") return null
    const pipes = tail.split("|", columns + 3).length - 1
    if (pipes <= columns) {
      if (/^[ |]+$/.test(tail)) rows.pop()
      else rows[rows.length - 1] += "|".repeat(columns + 1 - pipes)
    }
  }
  for (const row of rows) {
    if (row[0] !== "|" || !row.endsWith("|") || row.split("|", columns + 3).length !== columns + 2) return null
  }
  return rows
}
