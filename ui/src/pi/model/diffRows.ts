/**
 * edit / write tools -> diff rows (design §1.5 fix K10, §10). Pure functions, loaded directly by node --test.
 * Prefers patch (hoisted by transcript from edit details.patch, G5; unified diff, same logic as replica b/patch.ts parsePatch:
 * coloring checks leading + / -, ignores hunk counts); truncated patches still render with `truncated: true` so counts are lower bounds;
 * falls back to args when patch is absent: edit oldText / newText (or edits[]), write content (new file, all additions).
 * Row shape matches kit DiffLine; arg-derived edit rows have unknown file line numbers, so n is null (never fabricated).
 */

export type PiDiffLine = { kind: "add" | "del" | "context"; n: number | null; text: string }
export type PiDiffRows = { rows: PiDiffLine[]; added: number; removed: number; source: "patch" | "args"; truncated?: true }
/** Patch data: hoisted patch fields on tool block (transcript Block patch / patchTruncated) */
export type PiPatchSource = { patch?: unknown; patchTruncated?: unknown }

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
/** LCS cell cap; falls back to "all del + all add" past limit so large files do not stall UI */
const LCS_CELLS = 250_000

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null
}

function count(rows: PiDiffLine[], source: PiDiffRows["source"]): PiDiffRows {
  let added = 0, removed = 0
  for (const row of rows) {
    if (row.kind === "add") added++
    if (row.kind === "del") removed++
  }
  return { rows, added, removed, source }
}

/** Unified diff text -> rows (skips file headers and "\ No newline"); returns null when no hunks exist */
export function rowsFromPatch(patch: string): PiDiffRows | null {
  const rows: PiDiffLine[] = []
  let inHunk = false
  let o = 0
  let n = 0
  let newLeft = 0
  for (const raw of patch.split("\n")) {
    const h = HUNK.exec(raw)
    if (h) {
      inHunk = true
      o = Number(h[1])
      n = Number(h[3])
      newLeft = h[4] != null ? Number(h[4]) : 1
      continue
    }
    if (!inHunk || raw.startsWith("\\")) continue
    if (raw.startsWith("+")) {
      rows.push({ kind: "add", n: n++, text: raw.slice(1) })
      newLeft--
    } else if (raw.startsWith("-")) {
      rows.push({ kind: "del", n: o++, text: raw.slice(1) })
    } else if (raw.startsWith(" ") || raw === "") {
      // Some tools strip leading space from blank context lines; drop trailing empty string past hunk count
      if (raw === "" && newLeft <= 0) continue
      rows.push({ kind: "context", n: n++, text: raw.slice(1) })
      o++
      newLeft--
    }
  }
  return inHunk ? count(rows, "patch") : null
}

function splitLines(text: string): string[] {
  if (text === "") return []
  return text.replace(/\n$/, "").split("\n")
}

/** Line-level diff between two strings (LCS, deletions before additions); no file line numbers */
function lineDiff(before: string, after: string): PiDiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)
  const rows: PiDiffLine[] = []
  const width = b.length + 1
  const cells = (a.length + 1) * width
  if (!a.length || !b.length || cells > LCS_CELLS) {
    for (const text of a) rows.push({ kind: "del", n: null, text })
    for (const text of b) rows.push({ kind: "add", n: null, text })
    return rows
  }
  // The shorter input has fewer than 500 lines under the cell cap.
  // A contiguous table also keeps highly asymmetric edits inexpensive.
  const lengths = new Uint16Array(cells)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const at = i * width + j
      lengths[at] = a[i] === b[j]
        ? lengths[at + width + 1] + 1
        : Math.max(lengths[at + width], lengths[at + 1])
    }
  }
  // Deletions precede additions between common lines. Large edits
  // may exceed the JS argument limit even when the input fits in memory.
  const adds: PiDiffLine[] = []
  const flush = () => {
    for (const line of adds) rows.push(line)
    adds.length = 0
  }
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      flush()
      rows.push({ kind: "context", n: null, text: a[i] })
      i++
      j++
    } else if (j >= b.length || (i < a.length && lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
      rows.push({ kind: "del", n: null, text: a[i++] })
    } else {
      adds.push({ kind: "add", n: null, text: b[j++] })
    }
  }
  flush()
  return rows
}

/**
 * Tool args + hoisted block patch -> diff rows. Returns null if no change data is available (card stays hidden).
 * Uses parseable patch when present; otherwise falls back to deriving from args (old pi / write / corrupt patch).
 */
export function diffRowsFromEdit(args: Record<string, unknown> | null | undefined, source: PiPatchSource | null | undefined): PiDiffRows | null {
  const patch = str(source?.patch)
  if (patch) {
    const parsed = rowsFromPatch(patch)
    if (parsed) return source?.patchTruncated === true ? { ...parsed, truncated: true } : parsed
  }
  if (!args) return null
  const content = str(args.content)
  if (content !== null && str(args.oldText) === null && !Array.isArray(args.edits)) {
    return count(
      splitLines(content).map((text, k) => ({ kind: "add" as const, n: k + 1, text })),
      "args",
    )
  }
  const pairs: { oldText: string; newText: string }[] = []
  const oldText = str(args.oldText) ?? str(args.old_string)
  const newText = str(args.newText) ?? str(args.new_string)
  if (oldText !== null && newText !== null) pairs.push({ oldText, newText })
  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (!edit || typeof edit !== "object") continue
      const e = edit as Record<string, unknown>
      const o = str(e.oldText) ?? str(e.old_string)
      const n = str(e.newText) ?? str(e.new_string)
      if (o !== null && n !== null) pairs.push({ oldText: o, newText: n })
    }
  }
  if (pairs.length === 0) return null
  return count(
    pairs.flatMap((p) => lineDiff(p.oldText, p.newText)),
    "args",
  )
}
