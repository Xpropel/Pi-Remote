import { visitSessionEdits, type EditTool } from "../../../pi/model/changes.ts"
import { diffRowsFromEdit } from "../../../pi/model/diffRows.ts"
import type { Item } from "@/relay/transcript"

type Totals = { added: number; removed: number }
type ChangesCache = {
  items: WeakMap<Item, Totals | null>
  blocks: WeakMap<EditTool, Totals | null>
  computes: number
  hits: number
}

/** Transcript items and blocks are immutable. A streaming assistant may
 * be replaced while its settled tools are reused. Both levels disappear
 * with their source objects, and neither retains file text or diff rows. */
export function createChangesCache(): ChangesCache {
  return { items: new WeakMap(), blocks: new WeakMap(), computes: 0, hits: 0 }
}

function countBlock(block: EditTool, cache: ChangesCache): Totals | null {
  const cached = cache.blocks.get(block)
  if (cached !== undefined) {
    cache.hits++
    return cached
  }
  cache.computes++
  const diff = diffRowsFromEdit(block.input, block)
  const totals = diff && { added: diff.added, removed: diff.removed }
  cache.blocks.set(block, totals)
  return totals
}

function countItem(item: Item, cache: ChangesCache): Totals | null {
  const cached = cache.items.get(item)
  if (cached !== undefined) {
    cache.hits++
    return cached
  }
  let totals: Totals | null = null
  visitSessionEdits(item, (_path, block) => {
    const count = countBlock(block, cache)
    if (!count) return
    totals ??= { added: 0, removed: 0 }
    totals.added += count.added
    totals.removed += count.removed
  })
  cache.items.set(item, totals)
  return totals
}

/** The pane switcher and the desktop rail display only the totals.
 * A zero-line change is distinct from a session with no edits. */
export function changeTotalsOf(items: readonly Item[] | null | undefined, cache: ChangesCache): Totals | null {
  if (!items?.length) return null
  let totals: Totals | null = null
  for (const item of items) {
    if (item.kind !== "assistant") continue
    const count = countItem(item, cache)
    if (!count) continue
    totals ??= { added: 0, removed: 0 }
    totals.added += count.added
    totals.removed += count.removed
  }
  return totals
}
