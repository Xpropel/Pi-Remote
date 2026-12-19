// Relative imports (with .ts) are intentional: pure logic loaded directly by node --test (same convention as pi/model/** and relay/transcript.ts);
// type imports follow the same pattern and are stripped at runtime.
import { diffRowsFromEdit, type PiDiffRows } from "../../../pi/model/diffRows.ts"
import type { PiChangedFile, PiSessionChanges } from "@/pi/model/changes"
import type { Block, Item } from "@/relay/transcript"

/**
 * **Incremental** derivation of session changes (tray "Changes +N -M" and Changes pane summary; UI perf M-2).
 *
 * Matches `changesOfSession` in pi/model/changes.ts verbatim (authoritative definition there: only successful edit / write / multi_edit
 * with a path and derivable diff; multiple edits to the same file chain sequentially; block patch takes priority). Adds one cache layer:
 *
 * - Each tool block's diff is cached by **tool call id**, keyed on status + input object identity + patch length + patchTruncated;
 *   during streaming `items` gets a new reference every 50ms and even blocks on the growing assistant message change, while settled edit signatures stay stable ->
 *   avoids rerunning line-level diff (the old path reran LCS on every historical edit each frame, stalling long sessions).
 * - Bounded cache size: clears completely past PI_CHANGES_CACHE_MAX entries (edit calls per session stay well below that).
 *
 * Pure logic, no React: container holds it via `useRef(createChangesCache())`, tests cross-check against `changesOfSession`.
 */
export type PiChangesCache = {
  /** Tool call id -> diff result for that block */
  blocks: Map<string, { sig: string; diff: PiDiffRows | null }>
  /** WeakMap assigning stable identity to input objects (same reference = unchanged args) */
  inputs: WeakMap<object, number>
  nextInputId: number
  /** Number of actual diff recomputations (tests verify unchanged blocks do not recompute) */
  computes: number
  /** Cache hits reusing previous diff directly */
  hits: number
}

/** Cache entry cap: clears entirely when exceeded (edit tool calls in a single session are far smaller) */
export const PI_CHANGES_CACHE_MAX = 2048

const EDIT_TOOLS = new Set(["edit", "write", "multi_edit"])

export function createChangesCache(): PiChangesCache {
  return { blocks: new Map(), inputs: new WeakMap(), nextInputId: 0, computes: 0, hits: 0 }
}

function pathOf(input: Record<string, unknown> | undefined): string | null {
  const path = input?.path ?? input?.file_path
  return typeof path === "string" && path ? path : null
}

function inputIdOf(cache: PiChangesCache, input: Record<string, unknown> | null | undefined): number {
  if (!input) return 0
  const known = cache.inputs.get(input)
  if (known !== undefined) return known
  cache.nextInputId += 1
  cache.inputs.set(input, cache.nextInputId)
  return cache.nextInputId
}

/** Whether a tool block's diff can change: status, input object ref, patch length (patch arrives once in full on tool end) */
function signatureOf(cache: PiChangesCache, block: Extract<Block, { kind: "tool" }>): string {
  const patch = typeof block.patch === "string" ? block.patch : ""
  return `${block.state}\u0000${inputIdOf(cache, block.input)}\u0000${patch.length}\u0000${block.patchTruncated === true ? 1 : 0}`
}

function diffOf(cache: PiChangesCache, block: Extract<Block, { kind: "tool" }>): PiDiffRows | null {
  const sig = signatureOf(cache, block)
  const cached = block.id ? cache.blocks.get(block.id) : undefined
  if (cached && cached.sig === sig) {
    cache.hits += 1
    return cached.diff
  }
  cache.computes += 1
  const diff = diffRowsFromEdit(block.input, block)
  if (block.id) {
    if (cache.blocks.size >= PI_CHANGES_CACHE_MAX) cache.blocks.clear()
    cache.blocks.set(block.id, { sig, diff })
  }
  return diff
}

/**
 * Incremental equivalent of `changesOfSession`: identical return shape, file order, counts, and truncated flag.
 * Returns null when there are no changes (pill stays hidden).
 */
export function changesOfSessionCached(items: readonly Item[] | null | undefined, cache: PiChangesCache): PiSessionChanges | null {
  if (!items) return null
  const byPath = new Map<string, PiChangedFile>()
  for (const item of items) {
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) {
      if (block.kind !== "tool" || block.state !== "output-available") continue
      if (!EDIT_TOOLS.has(block.name.trim().toLowerCase())) continue
      const path = pathOf(block.input)
      if (!path) continue
      const diff = diffOf(cache, block)
      if (!diff) continue
      const file = byPath.get(path) ?? { path, added: 0, removed: 0, rows: [], edits: 0 }
      file.added += diff.added
      file.removed += diff.removed
      file.rows.push(...diff.rows)
      file.edits++
      if (diff.truncated) file.truncated = true
      byPath.set(path, file)
    }
  }
  if (byPath.size === 0) return null
  const files = [...byPath.values()]
  return { files, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) }
}
