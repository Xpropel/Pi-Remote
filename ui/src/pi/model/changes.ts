/**
 * Data for the Changes view (design §3.4 changes-pane, §1.7 changes pill, §10). Pure functions, directly loadable with node --test.
 * Derived solely from this session edit / write tool records, not git status (header copy explains this). Tool calls without derivable diffs are omitted.
 */
import type { Item } from "../../relay/transcript.ts"
import { diffRowsFromEdit, type PiDiffLine } from "./diffRows.ts"

/** truncated: at least one edit patch was truncated (G5, 200k-char cap), so counts are lower bounds */
export type PiChangedFile = { path: string; added: number; removed: number; rows: PiDiffLine[]; edits: number; truncated?: true }
export type PiSessionChanges = { files: PiChangedFile[]; added: number; removed: number }

const EDIT_TOOLS = new Set(["edit", "write", "multi_edit"])

function pathOf(input: Record<string, unknown> | undefined): string | null {
  const p = input?.path ?? input?.file_path
  return typeof p === "string" && p ? p : null
}

/**
 * Session entries → per-file aggregated changes (file order = first edit order; repeated edits to the same file append rows in order).
 * Counts only successful tool calls (output-available); skips entries without a path or derivable diff. Returns null if no files changed.
 * Prefers patch on the tool block (promoted from edit details.patch by transcript, G5) with real line numbers; otherwise falls back to deriving from args.
 */
export function changesOfSession(items: readonly Item[] | null | undefined): PiSessionChanges | null {
  if (!items) return null
  const byPath = new Map<string, PiChangedFile>()
  for (const item of items) {
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) {
      if (block.kind !== "tool" || block.state !== "output-available") continue
      if (!EDIT_TOOLS.has(block.name.trim().toLowerCase())) continue
      const path = pathOf(block.input)
      if (!path) continue
      const diff = diffRowsFromEdit(block.input, block)
      if (!diff) continue
      const file = byPath.get(path) ?? { path, added: 0, removed: 0, rows: [], edits: 0 }
      file.added += diff.added
      file.removed += diff.removed
      for (const row of diff.rows) file.rows.push(row)
      file.edits++
      if (diff.truncated) file.truncated = true
      byPath.set(path, file)
    }
  }
  if (byPath.size === 0) return null
  const files = [...byPath.values()]
  return { files, added: files.reduce((s, f) => s + f.added, 0), removed: files.reduce((s, f) => s + f.removed, 0) }
}
