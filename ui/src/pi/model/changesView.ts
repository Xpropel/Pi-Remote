/**
 * Changes view (PaneContainer "Changes", design §3.4 changes-pane, §7.2; G5). Pure functions, loaded directly by node --test.
 * File list, counts, and totals follow changesOfSession in changes.ts (same definition as tray "Changes +N -M"); files are ordered by most recent edit,
 * newest first (replica changes-pane order: 4th edit to viewport first, 1st edit to new test file last), first file expanded by default.
 * Also splits each file's lines sequentially per edit and inserts "N unmodified lines" fold bars:
 * - Fold bars compute gaps from new-file line numbers (context / add carry new numbers; del carries old numbers and is skipped), only when patch has line numbers; lines before the first hunk count too.
 *   Lines after the last hunk are unknown (patch omits total file length), so no trailing bar.
 * - Multiple edits to the same file get an "Edit #N" divider before edit 2 onward (design changes-pane states).
 * - isNew ("New" badge, inferred): file first appears in this session via write with no prior read / edit. write has no details,
 *   so overwrite vs create cannot be distinguished; a write after read is not treated as new.
 * - truncated: some edit patch exceeded 200k chars and was truncated (G5), so counts are lower bounds and UI must state so.
 */
import type { Item } from "../../relay/transcript.ts"
import { visitSessionEdits, type EditTool, type VisitEdit } from "./changes.ts"
import { diffRowsFromEdit, type PiDiffLine } from "./diffRows.ts"
import { tpl } from "../../i18n/index.ts"

/** Fold bar (same shape as kit DiffFold): unmodified ranges use default handle bar; "Edit #N" divider uses plain (non-expandable, no handle) */
export type PiFoldRow = { kind: "fold"; count: number; label: string; variant?: "plain" }
export type PiPaneDiffRow = PiDiffLine | PiFoldRow

export type PiChangedFileView = {
  path: string
  added: number
  removed: number
  isNew: boolean
  edits: number
  rows: PiPaneDiffRow[]
  truncated?: true
}

export type PiChangesView = { files: PiChangedFileView[]; added: number; removed: number; truncated: boolean }

export function unmodifiedLabel(count: number): string {
  return tpl`${count} unchanged lines`
}

/** Rows for a single edit -> inserts "N unmodified lines" fold bars from new-file line-number gaps (passes through rows without line numbers) */
export function foldRowsOf(rows: readonly PiDiffLine[]): PiPaneDiffRow[] {
  const out: PiPaneDiffRow[] = []
  appendEdit(out, rows)
  return out
}

function appendEdit(out: PiPaneDiffRow[], rows: readonly PiDiffLine[]) {
  /** Line number of previous context / add row; null if none seen yet */
  let last: number | null = null
  /** Insertion index after previous context / add row: gap fold bar goes here (immediately following del lines belong to the next hunk) */
  let insertAt = out.length
  for (const row of rows) {
    if (row.kind === "del" || row.n == null) {
      out.push(row)
      continue
    }
    const gap = last === null ? row.n - 1 : row.n - last - 1
    if (gap > 0) out.splice(insertAt, 0, { kind: "fold", count: gap, label: unmodifiedLabel(gap) })
    out.push(row)
    last = row.n
    insertAt = out.length
  }
}

/** Session items -> changes view; returns null when no files were edited (container shows "No files edited in this session") */
export function changesViewOf(items: readonly Item[] | null | undefined): PiChangesView | null {
  if (!items?.length) return null
  const firstWrite = new Map<string, boolean>()
  const byPath = new Map<string, PiChangedFileView>()
  let added = 0, removed = 0, truncated = false
  const append: VisitEdit = (path, block) => {
    const diff = diffRowsFromEdit(block.input, block)
    if (!diff) return
    const file: PiChangedFileView = byPath.get(path) ?? {
      path, added: 0, removed: 0, isNew: !!firstWrite.get(path), edits: 0, rows: [],
    }
    if (++file.edits > 1) {
      file.rows.push({ kind: "fold", count: 0, label: tpl`Edit #${file.edits}`, variant: "plain" })
      // Reinsert at the end so the final reverse gives latest edit first.
      byPath.delete(path)
    }
    appendEdit(file.rows, diff.rows)
    added += diff.added
    removed += diff.removed
    file.added += diff.added
    file.removed += diff.removed
    if (diff.truncated) {
      truncated = true
      file.truncated = true
    }
    byPath.set(path, file)
  }
  for (const item of items) visitSessionEdits(item, append, firstWrite)
  return byPath.size ? { files: [...byPath.values()].reverse(), added, removed, truncated } : null
}

/** Keep one visible view across plain text deltas. Transcript tool
 * records are immutable, so a changed patch or a newly loaded earlier
 * read replaces the source even if the totals happen to be identical.
 * Passing null releases the file contents when the pane is hidden. */
export function createChangesReader() {
  let previous: EditTool[] = []
  let view: PiChangesView | null = null
  return (items: readonly Item[] | null) => {
    const next: EditTool[] = []
    if (items) {
      for (const item of items) {
        if (item.kind !== "assistant") continue
        for (const block of item.blocks) {
          if (block.kind === "tool" && (block.input?.path || block.input?.file_path)) next.push(block)
        }
      }
    }
    if (next.length !== previous.length || next.some((block, i) => block !== previous[i])) {
      view = next.length ? changesViewOf(items) : null
      previous = next
    }
    return view
  }
}
