/**
 * Client-side window cache for history backfill (UI relay M-5): pure logic, no React / DOM.
 *
 * `get_entries({ limit })` only fetches a **tail window** while total grows with the session; previously every
 * "load earlier" click refetched the entire tail from cursor to end (O(n^2) downloads and parses). This module merges
 * each tail window into one contiguous cache keyed by global index:
 *  - Reuses existing entry objects across overlapping indices when entryId matches;
 *  - Only fetches when the cache doesn't cover the requested start, adding a margin ahead so subsequent pages hit cache;
 *  - Rebuilds on total shrink (storage reset) or seam mismatch (branch switch);
 *  - Trims from the oldest end when exceeding maxEntries (still refetchable on demand).
 *
 * Index convention matches history.ts: window start = total - entries.length; entries append only at the tail.
 */
import type { EntriesResult, RawEntry } from "./history.ts"

/** Maximum raw entries retained in cache (older history can still be refetched). */
export const HISTORY_CACHE_MAX_ENTRIES = 16384
/** Extra entries fetched ahead of the requested start: at 60/page, 384 ~= 6 cached pages. */
export const HISTORY_CACHE_FETCH_MARGIN = 384

export type HistoryCache = {
  /** Owning room id; rebuilds on room switch. */
  room: string
  /** Known total entry count (tail window total). */
  total: number
  leafId: string | null
  /** Global index of entries[0]; entries spans contiguous range [startIndex, total). */
  startIndex: number
  entries: RawEntry[]
  /** entryId -> global index (for lookup / reuse). */
  indexById: Map<string, number>
}

export function createHistoryCache(room: string): HistoryCache {
  return { room, total: 0, leafId: null, startIndex: 0, entries: [], indexById: new Map() }
}

function indexCache(cache: Omit<HistoryCache, "indexById">): HistoryCache {
  const indexById = new Map<string, number>()
  for (let i = 0; i < cache.entries.length; i += 1) {
    const id = cache.entries[i] && typeof cache.entries[i].id === "string" ? (cache.entries[i].id as string) : ""
    if (id) indexById.set(id, cache.startIndex + i)
  }
  return { ...cache, indexById }
}

function entryId(entry: RawEntry | undefined): string {
  return entry && typeof entry.id === "string" ? (entry.id as string) : ""
}

function parentId(entry: RawEntry | undefined): string {
  return entry && typeof entry.parentId === "string" ? (entry.parentId as string) : ""
}

/**
 * Merge a tail window into the cache, returning a new cache without mutating input.
 * Keeps only the **contiguous suffix ending at total - 1**: gaps prevent splicing older entries across branches.
 *
 * Branch-switch detection (fork/rewrite): checks the seam instead of leafId alone -
 * overlapping indices must match entryId, and adjacent appends must have parentId === last cached entryId.
 * Rebuilds on mismatch so old-branch entries are never spliced before a new branch.
 */
export function mergeHistoryWindow(
  cache: HistoryCache | null,
  room: string,
  result: EntriesResult,
  maxEntries = HISTORY_CACHE_MAX_ENTRIES,
): HistoryCache {
  const total = Math.max(0, Math.trunc(Number(result.total) || 0))
  const rawEntries = Array.isArray(result.entries) ? result.entries : []
  const resultStart = Math.max(0, total - rawEntries.length)
  // Room switch / total shrink (storage reset): discard old cache and rebuild.
  let rebuild = !cache || cache.room !== room || total < cache.total
  const byIndex = new Map<number, RawEntry>()
  if (!rebuild && cache) {
    for (let i = 0; i < cache.entries.length; i += 1) byIndex.set(cache.startIndex + i, cache.entries[i])
    // Seam check: overlapping indices must share entryId; contiguous extension must link parentId to last cached id.
    for (let i = 0; i < rawEntries.length && !rebuild; i += 1) {
      const index = resultStart + i
      if (index < cache.startIndex || index >= cache.total) continue
      const cached = byIndex.get(index)
      const cachedId = entryId(cached)
      const nextId = entryId(rawEntries[i])
      if (cachedId && nextId && cachedId !== nextId) rebuild = true
    }
    if (!rebuild && rawEntries.length && resultStart === cache.total && cache.entries.length) {
      const lastId = entryId(cache.entries[cache.entries.length - 1])
      const parent = parentId(rawEntries[0])
      if (lastId && parent && parent !== lastId) rebuild = true
    }
  }
  // Seam mismatch: clear copied old entries and trust only the new response.
  if (rebuild) byIndex.clear()
  for (let i = 0; i < rawEntries.length; i += 1) {
    const index = resultStart + i
    const next = rawEntries[i]
    if (rebuild) {
      byIndex.set(index, next)
      continue
    }
    const prev = byIndex.get(index)
    // Same global index and entryId are append-only / immutable in pi: reuse cached object unless entryId differs.
    const prevId = entryId(prev)
    const nextId = entryId(next)
    if (prev !== undefined && prevId && nextId && prevId === nextId) continue
    byIndex.set(index, next)
  }
  // Walk backwards from latest entry to find contiguous suffix; empty response yields empty window.
  let start = total
  while (start > 0 && byIndex.has(start - 1)) start -= 1
  const max = Math.max(1, Math.trunc(maxEntries))
  if (total - start > max) start = total - max
  const entries: RawEntry[] = []
  for (let i = start; i < total; i += 1) {
    const entry = byIndex.get(i)
    if (entry !== undefined) entries.push(entry)
  }
  return indexCache({ room, total, leafId: result.leafId ?? null, startIndex: start, entries })
}

/** Whether cache covers [fromIndex, total) (clamping fromIndex to >= 0). */
export function historyCacheCovers(cache: HistoryCache | null, fromIndex: number): boolean {
  if (!cache || cache.total <= 0) return false
  const start = Math.max(0, Math.trunc(Number.isFinite(fromIndex) ? fromIndex : 0))
  return cache.startIndex <= start
}

/**
 * Slice a tail window starting at fromIndex from the cache (for chainInWindow / slicePageBefore).
 * Clamps to oldest cached entry if cache doesn't reach back far enough; returns null on empty cache / invalid start.
 */
export function historyWindowFrom(cache: HistoryCache | null, fromIndex = 0): EntriesResult | null {
  if (!cache || cache.total <= 0 || !cache.entries.length) return null
  const requested = Math.max(0, Math.trunc(Number.isFinite(fromIndex) ? fromIndex : 0))
  const start = Math.max(cache.startIndex, Math.min(requested, cache.total))
  if (start >= cache.total) return null
  return { entries: cache.entries.slice(start - cache.startIndex), total: cache.total, leafId: cache.leafId }
}

/** Whether an entryId is currently in the cache (for diagnostics/tests; paging still uses indices). */
export function historyCacheHas(cache: HistoryCache | null, entryId: string): boolean {
  return !!cache && !!entryId && cache.indexById.has(entryId)
}
