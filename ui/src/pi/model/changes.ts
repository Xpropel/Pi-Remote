/**
 * Data for the Changes view (design §3.4 changes-pane, §1.7 changes pill, §10). Pure functions, directly loadable with node --test.
 * Derived solely from this session edit / write tool records, not git status (header copy explains this). Tool calls without derivable diffs are omitted.
 */
import type { Block, Item } from "../../relay/transcript.ts"
import { diffRowsFromEdit, type PiDiffLine } from "./diffRows.ts"

/** truncated: at least one edit patch was truncated (G5, 200k-char cap), so counts are lower bounds */
export type PiChangedFile = { path: string; added: number; removed: number; rows: PiDiffLine[]; edits: number; truncated?: true }
export type PiSessionChanges = { files: PiChangedFile[]; added: number; removed: number }

const EDIT_TOOLS = new Set(["edit", "write", "multi_edit"])

export type EditTool = Extract<Block, { kind: "tool" }>
export type VisitEdit = (path: string, tool: EditTool) => void

/** Summary counters and the detail pane must agree on which edits count.
 * Only the detail pane needs first-touch information, including reads or
 * attempts that did not ultimately produce a patch. */
export function visitSessionEdits(item: Item, visit: VisitEdit, firstWrite?: Map<string, boolean>) {
  if (item.kind !== "assistant") return
  for (const block of item.blocks) {
    if (block.kind !== "tool") continue
    const path = block.input?.path ?? block.input?.file_path
    if (typeof path !== "string" || !path) continue
    const name = block.name.trim().toLowerCase()
    const edit = EDIT_TOOLS.has(name)
    if (firstWrite && (edit || name === "read" || name === "read_file") && !firstWrite.has(path)) {
      firstWrite.set(path, name === "write")
    }
    if (edit && block.state === "output-available") visit(path, block)
  }
}

/**
 * Session entries → per-file aggregated changes (file order = first edit order; repeated edits to the same file append rows in order).
 * Counts only successful tool calls (output-available); skips entries without a path or derivable diff. Returns null if no files changed.
 * Prefers patch on the tool block (promoted from edit details.patch by transcript, G5) with real line numbers; otherwise falls back to deriving from args.
 */
export function changesOfSession(items: readonly Item[] | null | undefined): PiSessionChanges | null {
  if (!items) return null
  const byPath = new Map<string, PiChangedFile>()
  const append: VisitEdit = (path, block) => {
    const diff = diffRowsFromEdit(block.input, block)
    if (!diff) return
    const file = byPath.get(path) ?? { path, added: 0, removed: 0, rows: [], edits: 0 }
    file.added += diff.added
    file.removed += diff.removed
    for (const row of diff.rows) file.rows.push(row)
    file.edits++
    if (diff.truncated) file.truncated = true
    byPath.set(path, file)
  }
  for (const item of items) visitSessionEdits(item, append)
  if (byPath.size === 0) return null
  const files = [...byPath.values()]
  return { files, added: files.reduce((s, f) => s + f.added, 0), removed: files.reduce((s, f) => s + f.removed, 0) }
}
