import type { PiItem } from "../../components/pi/shared/types.ts"
import { branchChanged, branchItems, type BranchAddress, type BranchDirection, type HistoryPage, type HistoryRead } from "../../relay/branchPages.ts"
import { emptyTranscript, estimateItemBytes, reduceTranscript, type Item } from "../../relay/transcript.ts"
import { piItemsOf } from "./transcriptView.ts"
import { PI_TRANSCRIPT_WINDOW, TRANSCRIPT_OVERLAP } from "./transcriptWindow.ts"

/** A run of long answers must not grow the DOM or keep the entire hot
 * transcript alive. One oversized turn always has a page of its own. */
const READ_BYTES = 1536 * 1024
const OVERLAP_BYTES = 256 * 1024
// Bound rich prose separately: one 64 KiB Markdown reply can contain
// hundreds of sections. Collapsed tool output uses the storage budget.
const PROSE_CHARS = 150 * 1024
const weights = new WeakMap<PiItem, number>()

function weight(item: PiItem): number {
  let bytes = weights.get(item)
  if (bytes === undefined) {
    bytes = item.kind === "receipt" ? 64 + item.text.length * 2 : estimateItemBytes(item)
    if (item.kind === "assistant") {
      let chars = 0
      for (const block of item.blocks) if (block.kind === "text") chars += block.text.length
      bytes = Math.max(bytes, chars * READ_BYTES / PROSE_CHARS)
    }
    weights.set(item, bytes)
  }
  return bytes
}

function fromEnd(rows: readonly PiItem[], end: number, count: number, bytes: number) {
  const limit = Math.max(0, end - count)
  let start = end
  while (start > limit) {
    const size = weight(rows[start - 1])
    if (start < end && size > bytes) break
    bytes -= size
    start--
  }
  if (start > 0 && start > limit && rows[start]?.kind === "assistant" &&
      rows[start - 1].kind === "user" && weight(rows[start - 1]) <= OVERLAP_BYTES) start--
  return start
}

function fromStart(rows: readonly PiItem[], start: number, count: number, bytes: number) {
  const limit = Math.min(rows.length, start + count)
  let end = start
  while (end < limit) {
    const size = weight(rows[end])
    if (end > start && size > bytes) break
    bytes -= size
    end++
  }
  return end
}

type PendingRows = Pick<HistoryPage, "view" | "branchRevision" | "reached" | "entries"> & {
  rows: PiItem[]
}

export type ReadingPage = {
  visible: readonly PiItem[]
  /** Remote cursor addresses live only as long as the reading page. */
  edges?: ReadonlyMap<string, BranchAddress>
  branchRevision?: string
  pending?: PendingRows
  /** The item's local key is unique within one full snapshot. The host
   * establishes its exact entry ID and parent on the first backward read. */
  join?: { key: string; id: string; parentId: string | null }
  root?: boolean
  leaf?: boolean
}

/** Only positions which have a real edge in the current transcript may
 * use adjacent local data. Once that edge expires, the Pi reader verifies
 * it against the active branch instead. */
export function positionedPage(items: readonly PiItem[], held: ReadingPage | null) {
  const stored = held?.visible
  const first = stored ? items.findIndex(item => item.key === stored[0]?.key) : fromEnd(items, items.length, PI_TRANSCRIPT_WINDOW, READ_BYTES)
  let end = items.length
  let visible: readonly PiItem[]
  if (stored) {
    const last = stored.at(-1)?.key
    let index = items.length - 1
    while (index >= 0 && items[index].key !== last) index--
    end = index + 1
    // Same-key deltas and delivery receipts may update rows in place.
    // Deliberately leave new, unrelated turns outside the reading page.
    if (first >= 0 && !held.edges?.size) {
      if (end <= first) end = Math.min(items.length, first + stored.length)
      const unchanged = end - first === stored.length && stored.every((row, i) => row === items[first + i])
      visible = unchanged ? stored : items.slice(first, end)
    } else {
      // An older remote prefix may still overlap the active tail. Merge
      // same-key settlements in that overlap without moving either edge.
      let updated: PiItem[] | undefined
      for (let i = stored.length - 1, at = end - 1; i >= 0 && at >= 0; i--, at--) {
        if (stored[i].key !== items[at].key) break
        if (stored[i] === items[at]) continue
        updated ??= stored.slice()
        updated[i] = items[at]
      }
      visible = updated ?? stored
    }
  } else visible = items.slice(first)
  const hidden = Math.max(0, first)
  const prev = hidden ? fromEnd(items, hidden, PI_TRANSCRIPT_WINDOW, READ_BYTES) : 0
  const remoteAhead = !!stored?.length && end === 0
  const newer = remoteAhead ? 0 : items.length - end
  const next = newer ? fromStart(items, end, PI_TRANSCRIPT_WINDOW, READ_BYTES) : end
  return {
    visible, detached: first < 0 || remoteAhead, hidden, nextPage: hidden - prev,
    remoteAhead, newer, nextNewer: next - end, prev, next, end, ahead: remoteAhead || newer > 0,
  }
}

export type PositionedPage = ReturnType<typeof positionedPage>

/** Opening a local page never fetches or preserves a second copy of the
 * active transcript. Keep at least one shared row at the clicked edge. */
export function earlierPage(items: readonly PiItem[], current: PositionedPage): ReadingPage {
  const start = current.prev
  const stop = fromStart(items, start, PI_TRANSCRIPT_WINDOW + TRANSCRIPT_OVERLAP, READ_BYTES + OVERLAP_BYTES)
  return { visible: items.slice(start, Math.max(stop, current.hidden + 1)) }
}

export function newerPage(items: readonly PiItem[], current: PositionedPage): ReadingPage {
  const end = current.next
  const start = fromEnd(items, end, PI_TRANSCRIPT_WINDOW + TRANSCRIPT_OVERLAP, READ_BYTES + OVERLAP_BYTES)
  return { visible: items.slice(Math.max(0, Math.min(start, current.end - 1)), end) }
}

/** Keep committed updates in the pinned page after those keys are
 * evicted from live memory. Streaming deltas alone do not repin it. */
export function pageSettled(page: ReadingPage, next: readonly PiItem[]): boolean {
  return page.visible !== next && (page.visible.length !== next.length ||
    next.some((row, i) => row !== page.visible[i] && (row.kind !== "assistant" || !row.live)))
}

export function readableRows(items: readonly PiItem[]): Item[] {
  return items.filter((row): row is Exclude<PiItem, {kind: "receipt"}> =>
    row.kind !== "receipt" && !(row.kind === "user" && row.outbox))
}

export function requestPage(view: BranchDirection, page: ReadingPage): HistoryRead {
  const items = readableRows(page.visible)
  const outer = view === "history" ? items[0] : items.at(-1)
  if (!outer) throw branchChanged()
  return { view, items, edge: page.edges?.get(outer.key), branchRevision: page.branchRevision }
}

function carryResult(rows: readonly PiItem[], continuation: HistoryPage["continuation"]) {
  if (!continuation.length) return rows
  const last = rows.at(-1)
  if (!last || last.kind !== "assistant") throw branchChanged()
  const state = reduceTranscript({ ...emptyTranscript(), items: [last] }, { type: "append", messages: continuation })
  if (state.items.length !== 1 || state.items[0].key !== last.key) throw branchChanged()
  return [...rows.slice(0, -1), ...piItemsOf(state.items)]
}

/** Combine adjacent pages, then discard references outside the new
 * reading window on the opposite side. Neither operation touches the
 * live reducer or swaps a copied message into the sending queue. */
export function integratePage(current: ReadingPage, page: HistoryPage): ReadingPage {
  const original = carryResult(current.visible, page.continuation)
  const { view, branchRevision, reached, entries } = page
  const rows = piItemsOf(branchItems(page))
  const first = original[0]
  const join = current.join ?? (page.boundary && first && first.kind !== "receipt" &&
    !(first.kind === "assistant" && "standaloneTool" in first && first.standaloneTool)
    ? { key: first.key, ...page.boundary } : undefined)
  return mergeRows({ ...current, join, visible: original }, { view, branchRevision, reached, entries, rows }, page.continuedThrough)
}

/** A large wire page may fill several reading windows. Consume the
 * remainder before another request and discard it on direction change. */
export function cachedPage(current: ReadingPage, direction: BranchDirection) {
  return current.pending?.view === direction ? mergeRows(current, current.pending) : null
}

function mergeRows(current: ReadingPage, page: PendingRows, continuedThrough?: string): ReadingPage {
  if (current.branchRevision && current.branchRevision !== page.branchRevision) throw branchChanged()
  const older = page.view === "history"
  const original = current.visible
  const incoming = page.rows
  const from = older ? fromEnd(incoming, incoming.length, PI_TRANSCRIPT_WINDOW, READ_BYTES) : 0
  const to = older ? incoming.length : fromStart(incoming, 0, PI_TRANSCRIPT_WINDOW, READ_BYTES)
  if (incoming.length && from === to) throw branchChanged()
  const budget = READ_BYTES + OVERLAP_BYTES
  let remaining = budget
  for (let i = from; i < to; i++) remaining -= weight(incoming[i])
  const count = PI_TRANSCRIPT_WINDOW + TRANSCRIPT_OVERLAP - (to - from)
  const start = !older && incoming.length ? fromEnd(original, original.length, count, remaining) : 0
  const end = older && incoming.length ? fromStart(original, 0, count, remaining) : original.length
  const previous = original.slice(start, end)
  const kept = incoming.slice(from, to)
  const edges = new Map<string, BranchAddress>()
  for (const row of previous) {
    const address = current.edges?.get(row.key)
    if (address) {
      edges.set(row.key, continuedThrough && row === original.at(-1) ? { ...address, last: continuedThrough } : address)
    }
  }
  for (let i = from; i < to; i++) {
    const key = incoming[i].key
    if (current.edges?.has(key)) throw branchChanged()
    edges.set(key, page.entries[i])
  }
  const pending = older && from > 0
    ? { ...page, entries: page.entries.slice(0, from), rows: incoming.slice(0, from) }
    : !older && to < incoming.length
      ? { ...page, entries: page.entries.slice(to), rows: incoming.slice(to) }
      : undefined
  return {
    visible: older ? kept.concat(previous) : previous.concat(kept),
    pending, edges, join: current.join, branchRevision: page.branchRevision,
    root: older ? page.reached && from === 0 : current.root && start === 0,
    leaf: older ? current.leaf && end === original.length : page.reached && to === incoming.length,
  }
}


/** Rejoin the loaded tail once a forward page reaches the exact starting
 * entry of that same snapshot. Never infer a match from similar content,
 * a timestamp or the current device's session ID alone. */
export function rejoinLoadedTail(page: ReadingPage | null, latest: readonly PiItem[]) {
  const link = page?.join
  if (!link || !page?.branchRevision || latest[0]?.key !== link.key || !page.edges) return page
  const key = "entry:" + link.id
  const edge = page.edges.get(key)
  if (!edge || edge.id !== link.id || edge.parentId !== link.parentId) return page
  const at = page.visible.findIndex(row => row.key === key)
  if (at < 0 || page.visible[at].kind !== latest[0].kind || page.visible[at].timestamp !== latest[0].timestamp) return page
  const prefix = page.visible.slice(0, at)
  const edges = new Map<string, BranchAddress>()
  for (const row of prefix) {
    const address = page.edges.get(row.key)
    if (address) edges.set(row.key, address)
  }
  return {
    visible: [...prefix, latest[0]], edges, join: link, branchRevision: page.branchRevision, root: page.root,
  }
}
