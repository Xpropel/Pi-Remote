/**
 * Unified diff parser (pure functions, no React/DOM).
 *
 * Parses only real text: never fabricates sample files, line numbers, or stats without structured diff input.
 * Recognizes git / standard unified diffs:
 *   diff --git a/x b/x
 *   --- a/x / +++ b/x / --- /dev/null / +++ /dev/null
 *   @@ -old,count +new,count @@
 *   " " / "-" / "+" lines, \ No newline markers, binary notices, rename/new/deleted headers.
 *
 * Returns null on parse failure so callers fall back to a plain CodeBlock instead of partial rendering.
 */

import { t } from "../i18n/index.ts"
export type DiffLineKind = "context" | "add" | "remove"

export type DiffLine = {
  kind: DiffLineKind
  text: string
  /** Old file line number; null for added lines */
  oldLine: number | null
  /** New file line number; null for deleted lines */
  newLine: number | null
}

export type DiffHunk = {
  /** Raw @@ header including trailing section text */
  header: string
  /** Function/context hint after @@ (may be empty) */
  section: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: DiffLine[]
}

export type DiffFileStatus = "modified" | "added" | "deleted" | "renamed" | "binary"

export type DiffFile = {
  /** Old path without a/ or b/ prefix; null for /dev/null */
  oldPath: string | null
  /** New path without a/ or b/ prefix; null for /dev/null */
  newPath: string | null
  status: DiffFileStatus
  binary: boolean
  hunks: DiffHunk[]
  additions: number
  deletions: number
}

export type ParsedDiff = {
  files: DiffFile[]
  additions: number
  deletions: number
  hunkCount: number
  /** Number of binary files (no lines rendered) */
  binaryFiles: number
}

export type FoldedDiffRow =
  | { kind: "line"; line: DiffLine }
  | { kind: "gap"; hidden: DiffLine[]; count: number }

type FileDraft = {
  oldPath: string | null
  newPath: string | null
  status: DiffFileStatus
  binary: boolean
  renameFrom?: string
  renameTo?: string
  hunks: DiffHunk[]
  sawOldHeader: boolean
  sawNewHeader: boolean
}

const GIT_PREFIX = "diff --git "
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/
const NO_NEWLINE = "\\ No newline at end of file"

function stripQuotes(value: string): string {
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    // git C-style escaping only affects display; stripping outer quotes prevents stray quotes in the header.
    return text.slice(1, -1).replace(/\\(["\\])/g, "$1")
  }
  return text
}

/** Strip a/ or b/ prefix; /dev/null means this side does not exist. */
function normalizeDiffPath(raw: string | undefined): string | null {
  if (!raw) return null
  const text = stripQuotes(raw).replace(/^\.\//, "")
  if (text === "/dev/null") return null
  if (text.startsWith("a/") || text.startsWith("b/") || text.startsWith("i/") || text.startsWith("w/")) {
    return text.slice(2)
  }
  return text
}

/** Extract path only from "--- a/x\t2026-..." / "+++ b/x". */
function headerPath(rest: string): string | null {
  const field = rest.split("\t")[0].trim()
  return normalizeDiffPath(field)
}

function splitGitPaths(line: string): [string, string] | null {
  const rest = line.slice(GIT_PREFIX.length)
  const quoted = /^(".*?")\s+(".*?")$/.exec(rest)
  if (quoted) return [stripQuotes(quoted[1]), stripQuotes(quoted[2])]
  // Paths may contain spaces: split on " b/" rather than whitespace.
  const marker = rest.indexOf(" b/")
  if (marker > 0) return [rest.slice(0, marker), rest.slice(marker + 1)]
  const parts = rest.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return [parts[0], parts[1]]
  return null
}

function countLines(lines: DiffLine[], kind: DiffLineKind): number {
  let total = 0
  for (const line of lines) if (line.kind === kind) total += 1
  return total
}

function finalizeFile(draft: FileDraft): DiffFile {
  let status = draft.status
  if (draft.binary) status = "binary"
  else if (draft.renameFrom && draft.renameTo) status = "renamed"
  else if (draft.oldPath === null && draft.newPath !== null) status = "added"
  else if (draft.newPath === null && draft.oldPath !== null) status = "deleted"
  else if (draft.oldPath !== null && draft.newPath !== null && draft.oldPath !== draft.newPath && draft.hunks.length === 0) {
    status = "renamed"
  }
  const lines = draft.hunks.flatMap((hunk) => hunk.lines)
  return {
    oldPath: draft.oldPath,
    newPath: draft.newPath,
    status,
    binary: draft.binary,
    hunks: draft.hunks,
    additions: countLines(lines, "add"),
    deletions: countLines(lines, "remove"),
  }
}

function newDraft(): FileDraft {
  return {
    oldPath: null,
    newPath: null,
    status: "modified",
    binary: false,
    hunks: [],
    sawOldHeader: false,
    sawNewHeader: false,
  }
}

function parseHunk(lines: string[], start: number): { hunk: DiffHunk; next: number } | null {
  const head = HUNK_HEADER.exec(lines[start] ?? "")
  if (!head) return null
  const oldStart = Number(head[1])
  const oldCount = head[2] === undefined ? 1 : Number(head[2])
  const newStart = Number(head[3])
  const newCount = head[4] === undefined ? 1 : Number(head[4])
  if (![oldStart, oldCount, newStart, newCount].every(Number.isFinite)) return null
  if (oldCount === 0 && newCount === 0) return null

  let oldRemaining = oldCount
  let newRemaining = newCount
  let oldLine = oldStart
  let newLine = newStart
  const body: DiffLine[] = []
  let at = start + 1
  let guard = 0

  while (oldRemaining > 0 || newRemaining > 0) {
    if (at >= lines.length) return null
    const line = lines[at]
    if (line.startsWith("\\")) {
      at += 1
      continue
    }
    let kind: DiffLineKind
    if (line === "") {
      // Standard diff blank context lines have a single leading space; tolerate producers that omit it.
      if (oldRemaining > 0 && newRemaining > 0) kind = "context"
      else return null
    } else if (line[0] === " ") kind = "context"
    else if (line[0] === "-") kind = "remove"
    else if (line[0] === "+") kind = "add"
    else return null

    const text = line === "" ? "" : line.slice(1)
    if (kind === "context") {
      if (oldRemaining <= 0 || newRemaining <= 0) return null
      body.push({ kind, text, oldLine, newLine })
      oldLine += 1
      newLine += 1
      oldRemaining -= 1
      newRemaining -= 1
    } else if (kind === "remove") {
      if (oldRemaining <= 0) return null
      body.push({ kind, text, oldLine, newLine: null })
      oldLine += 1
      oldRemaining -= 1
    } else {
      if (newRemaining <= 0) return null
      body.push({ kind, text, oldLine: null, newLine })
      newLine += 1
      newRemaining -= 1
    }
    at += 1
    guard += 1
    if (guard > oldCount + newCount + 8) return null
  }

  while (at < lines.length && lines[at].startsWith("\\")) at += 1
  if (at < lines.length && lines[at] === NO_NEWLINE) at += 1

  return {
    hunk: {
      header: lines[start],
      section: head[5] || "",
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: body,
    },
    next: at,
  }
}

/**
 * Parse a complete unified diff. Text must start with a diff header (leading blank lines allowed);
 * any unrecognized line aborts parsing so plain logs are never guessed to be diffs.
 */
export function parseUnifiedDiff(source: string): ParsedDiff | null {
  if (typeof source !== "string" || !source.trim()) return null
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const lines = text.split("\n")
  while (lines.length && lines[0].trim() === "") lines.shift()
  if (!lines.length) return null
  const first = lines[0]
  if (!first.startsWith(GIT_PREFIX) && !first.startsWith("--- ")) return null

  const files: DiffFile[] = []
  let draft: FileDraft | null = null
  let index = 0

  const flush = () => {
    if (!draft) return
    const file = finalizeFile(draft)
    const hasFacts =
      file.hunks.length > 0 ||
      file.binary ||
      file.status === "added" ||
      file.status === "deleted" ||
      file.status === "renamed"
    if (hasFacts) files.push(file)
    draft = null
  }

  while (index < lines.length) {
    const line = lines[index]

    if (line === "") {
      index += 1
      continue
    }

    if (line.startsWith(GIT_PREFIX)) {
      flush()
      const paths = splitGitPaths(line)
      if (!paths) return null
      draft = newDraft()
      draft.oldPath = normalizeDiffPath(paths[0])
      draft.newPath = normalizeDiffPath(paths[1])
      index += 1
      continue
    }

    if (line.startsWith("--- ")) {
      if (draft && (draft.sawOldHeader || draft.sawNewHeader || draft.hunks.length > 0)) {
        flush()
      }
      if (!draft) draft = newDraft()
      draft.oldPath = headerPath(line.slice(4))
      draft.sawOldHeader = true
      index += 1
      continue
    }

    if (line.startsWith("+++ ")) {
      if (!draft) return null
      draft.newPath = headerPath(line.slice(4))
      draft.sawNewHeader = true
      index += 1
      continue
    }

    if (line.startsWith("@@ ")) {
      if (!draft) return null
      const parsed = parseHunk(lines, index)
      if (!parsed) return null
      draft.hunks.push(parsed.hunk)
      index = parsed.next
      continue
    }

    if (line.startsWith("new file mode ")) {
      if (!draft) return null
      draft.status = "added"
      index += 1
      continue
    }

    if (line.startsWith("deleted file mode ")) {
      if (!draft) return null
      draft.status = "deleted"
      index += 1
      continue
    }

    if (line.startsWith("rename from ")) {
      if (!draft) return null
      draft.renameFrom = normalizeDiffPath(line.slice("rename from ".length)) ?? undefined
      index += 1
      continue
    }

    if (line.startsWith("rename to ")) {
      if (!draft) return null
      draft.renameTo = normalizeDiffPath(line.slice("rename to ".length)) ?? undefined
      index += 1
      continue
    }

    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      if (!draft) return null
      draft.binary = true
      index += 1
      continue
    }

    if (line === "GIT binary patch") {
      if (!draft) return null
      draft.binary = true
      index += 1
      continue
    }

    if (
      line.startsWith("index ") ||
      line.startsWith("old mode ") ||
      line.startsWith("new mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("dissimilarity index ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ") ||
      line.startsWith("Only in ")
    ) {
      index += 1
      continue
    }

    if (line.startsWith("\\")) {
      index += 1
      continue
    }

    // Unrecognized content: fall back to a plain code block rather than guessing.
    return null
  }

  flush()
  if (!files.length) return null

  let additions = 0
  let deletions = 0
  let hunkCount = 0
  let binaryFiles = 0
  for (const file of files) {
    additions += file.additions
    deletions += file.deletions
    hunkCount += file.hunks.length
    if (file.binary) binaryFiles += 1
  }
  return { files, additions, deletions, hunkCount, binaryFiles }
}

/** Helper for callers needing only a "can parse?" check without duplicating logic. */
export function isUnifiedDiff(source: string): boolean {
  return parseUnifiedDiff(source) !== null
}

/** Lightweight pre-check: only run the full parser when text begins with a git/standard diff header. */
export function isDiffCandidate(source: string): boolean {
  if (typeof source !== "string") return false
  const trimmed = source.replace(/^\uFEFF/, "").trimStart()
  return trimmed.startsWith(GIT_PREFIX) || trimmed.startsWith("--- ")
}

/** Display path for file header: old path for deletions, new path otherwise (renames show old -> new separately). */
export function diffFileLabel(file: DiffFile): string {
  if (file.status === "deleted") return file.oldPath || file.newPath || t("(Unknown file)")
  return file.newPath || file.oldPath || t("(Unknown file)")
}

/** Middle ellipsis for file header: keep first segment and last two segments (§4.7.1). */
export function ellipsizeDiffPath(path: string, maxSegments = 3): string {
  const cleaned = path.replace(/\\/g, "/")
  const parts = cleaned.split("/").filter(Boolean)
  if (parts.length <= maxSegments) return cleaned
  const head = parts[0]
  const tail = parts.slice(-2)
  return `${head}/…/${tail.join("/")}`
}

/**
 * Context folding: when consecutive unchanged lines exceed 2*context, keep leading and trailing context lines
 * and turn the middle into an expandable gap. Expansion state lives in DiffView; model stays pure.
 */
export function foldHunkLines(lines: DiffLine[], context = 3): FoldedDiffRow[] {
  const rows: FoldedDiffRow[] = []
  const keep = Math.max(0, Math.floor(context))
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.kind !== "context") {
      rows.push({ kind: "line", line })
      index += 1
      continue
    }
    let end = index
    while (end < lines.length && lines[end].kind === "context") end += 1
    const run = lines.slice(index, end)
    if (keep > 0 && run.length > keep * 2) {
      for (let i = 0; i < keep; i += 1) rows.push({ kind: "line", line: run[i] })
      rows.push({
        kind: "gap",
        hidden: run.slice(keep, run.length - keep),
        count: run.length - keep * 2,
      })
      for (let i = run.length - keep; i < run.length; i += 1) rows.push({ kind: "line", line: run[i] })
    } else {
      for (const contextLine of run) rows.push({ kind: "line", line: contextLine })
    }
    index = end
  }
  return rows
}

/** Per-file collapse threshold: >200 changed lines, or 6th+ file in a single message. */
export function diffFileFoldsByDefault(file: DiffFile, fileIndex: number, fileCount: number): boolean {
  if (file.binary) return false
  if (file.status === "deleted" || file.newPath === null) return true
  if (fileIndex >= 5 && fileCount > 5) return true
  return file.additions + file.deletions > 200
}

/* ---------------------------------------------------------------------------
 * Word-level highlighting (3.5.4)
 *
 * Pairs lines only within adjacent remove/add runs; pairs below 0.5 similarity are skipped
 * so no dangling highlights appear. Segments slice real line text with no fabricated content.
 * ------------------------------------------------------------------------- */

export type DiffWordSegment = { text: string; changed: boolean }

export type DiffWordPair = { old: DiffWordSegment[]; new: DiffWordSegment[] }

/** Keep Latin words/numbers and whitespace as tokens; split everything else (including CJK) per character. */
function wordTokens(text: string): string[] {
  return text.match(/[A-Za-z0-9_]+|\s+|./gu) || []
}

function mergeWordSegments(segments: DiffWordSegment[]): DiffWordSegment[] {
  const out: DiffWordSegment[] = []
  for (const segment of segments) {
    if (!segment.text) continue
    const last = out[out.length - 1]
    if (last && last.changed === segment.changed) last.text += segment.text
    else out.push({ ...segment })
  }
  return out
}

/**
 * Word-level diff for one removed/added line pair: keep common prefix/suffix, mark middle as changed.
 * Similarity = common chars / longer line length; <0.5 is treated as a rewrite and returns null.
 */
export function wordDiffPair(oldText: string, newText: string): DiffWordPair | null {
  const oldTokens = wordTokens(oldText)
  const newTokens = wordTokens(newText)
  if (!oldTokens.length || !newTokens.length) return null

  let prefix = 0
  while (prefix < oldTokens.length && prefix < newTokens.length && oldTokens[prefix] === newTokens[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < oldTokens.length - prefix &&
    suffix < newTokens.length - prefix &&
    oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const oldMiddle = oldTokens.slice(prefix, oldTokens.length - suffix).join("")
  const newMiddle = newTokens.slice(prefix, newTokens.length - suffix).join("")
  if (!oldMiddle && !newMiddle) return null

  const oldHead = oldTokens.slice(0, prefix).join("")
  const newHead = newTokens.slice(0, prefix).join("")
  const oldTail = suffix ? oldTokens.slice(oldTokens.length - suffix).join("") : ""
  const newTail = suffix ? newTokens.slice(newTokens.length - suffix).join("") : ""

  const longest = Math.max(oldText.length, newText.length, 1)
  const changed = Math.max(oldMiddle.length, newMiddle.length)
  const similarity = 1 - changed / longest
  if (similarity < 0.5) return null

  return {
    old: mergeWordSegments([
      { text: oldHead, changed: false },
      { text: oldMiddle, changed: true },
      { text: oldTail, changed: false },
    ]),
    new: mergeWordSegments([
      { text: newHead, changed: false },
      { text: newMiddle, changed: true },
      { text: newTail, changed: false },
    ]),
  }
}

/**
 * Build a word-level segment map for every line in a hunk (keyed by DiffLine object).
 * Pairs strictly within adjacent remove-run / add-run blocks in line order.
 */
export function buildHunkWordDiffs(lines: readonly DiffLine[]): Map<DiffLine, DiffWordSegment[]> {
  const map = new Map<DiffLine, DiffWordSegment[]>()
  let index = 0
  while (index < lines.length) {
    if (lines[index].kind === "context") {
      index += 1
      continue
    }
    const removes: DiffLine[] = []
    const adds: DiffLine[] = []
    let cursor = index
    while (cursor < lines.length && lines[cursor].kind === "remove") removes.push(lines[cursor++])
    while (cursor < lines.length && lines[cursor].kind === "add") adds.push(lines[cursor++])
    if (!removes.length && !adds.length) {
      // Rare add-before-remove block: still pair in line order without dangling highlights.
      while (cursor < lines.length && lines[cursor].kind === "add") adds.push(lines[cursor++])
      while (cursor < lines.length && lines[cursor].kind === "remove") removes.push(lines[cursor++])
    }
    if (!removes.length && !adds.length) {
      index = cursor + 1
      continue
    }
    const pairs = Math.min(removes.length, adds.length)
    for (let i = 0; i < pairs; i += 1) {
      const pair = wordDiffPair(removes[i].text, adds[i].text)
      if (!pair) continue
      map.set(removes[i], pair.old)
      map.set(adds[i], pair.new)
    }
    index = cursor
  }
  return map
}
