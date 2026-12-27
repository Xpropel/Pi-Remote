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
import type { Block, Item } from "../../relay/transcript.ts"
import { changesOfSession } from "./changes.ts"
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

type ToolBlock = Extract<Block, { kind: "tool" }>

const EDIT_TOOLS = new Set(["edit", "write", "multi_edit"])
const READ_TOOLS = new Set(["read", "read_file"])

function pathOf(input: Record<string, unknown> | undefined): string | null {
  const p = input?.path ?? input?.file_path
  return typeof p === "string" && p ? p : null
}

export function unmodifiedLabel(count: number): string {
  return tpl`${count} unchanged lines`
}

/** Rows for a single edit -> inserts "N unmodified lines" fold bars from new-file line-number gaps (passes through rows without line numbers) */
export function foldRowsOf(rows: readonly PiDiffLine[]): PiPaneDiffRow[] {
  const out: PiPaneDiffRow[] = []
  /** Line number of previous context / add row; null if none seen yet */
  let last: number | null = null
  /** Insertion index after previous context / add row: gap fold bar goes here (immediately following del lines belong to the next hunk) */
  let insertAt = 0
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
  return out
}

/** Session items -> changes view; returns null when no files were edited (container shows "No files edited in this session") */
export function changesViewOf(items: readonly Item[] | null | undefined): PiChangesView | null {
  const summary = changesOfSession(items)
  if (!summary || !items) return null
  /** Per file: whether first touch was write, whether previously read; rows per edit; sequence index of latest successful edit */
  const firstTouch = new Map<string, "write" | "edit" | "read">()
  const edits = new Map<string, PiDiffLine[][]>()
  const lastEdit = new Map<string, number>()
  let seq = 0
  for (const item of items) {
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) {
      if (block.kind !== "tool") continue
      const name = block.name.trim().toLowerCase()
      const path = pathOf(block.input)
      if (!path) continue
      if (READ_TOOLS.has(name)) {
        if (!firstTouch.has(path)) firstTouch.set(path, "read")
        continue
      }
      if (!EDIT_TOOLS.has(name)) continue
      if (!firstTouch.has(path)) firstTouch.set(path, name === "write" ? "write" : "edit")
      // Same as changesOfSession: only successful tool calls with a derivable diff
      if ((block as ToolBlock).state !== "output-available") continue
      const diff = diffRowsFromEdit(block.input, block)
      if (!diff) continue
      const list = edits.get(path) ?? []
      list.push(diff.rows)
      edits.set(path, list)
      lastEdit.set(path, seq++)
    }
  }
  const ordered = [...summary.files].sort((a, b) => (lastEdit.get(b.path) ?? -1) - (lastEdit.get(a.path) ?? -1))
  const files = ordered.map((f): PiChangedFileView => {
    const parts = edits.get(f.path) ?? [f.rows]
    const rows: PiPaneDiffRow[] = []
    parts.forEach((part, k) => {
      if (k > 0) rows.push({ kind: "fold", count: 0, label: tpl`Edit #${k + 1}`, variant: "plain" })
      for (const row of foldRowsOf(part)) rows.push(row)
    })
    return {
      path: f.path,
      added: f.added,
      removed: f.removed,
      isNew: firstTouch.get(f.path) === "write",
      edits: f.edits,
      rows,
      ...(f.truncated ? { truncated: true as const } : {}),
    }
  })
  return { files, added: summary.added, removed: summary.removed, truncated: files.some((f) => f.truncated) }
}
