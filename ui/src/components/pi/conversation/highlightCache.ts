/**
 * Cross-mount syntax-highlighting cache (UI low-risk 19): avoids re-running shiki and flashing plain text
 * when paging back or switching views for the same (lang, code) block.
 *
 * Why not ui/src/pi/hooks/useHighlightLines.ts: that hook caches per mount and drops results on unmount.
 * Placing cache here (conversation module) lets PiCodeBlock / PiFilePane adopt it without altering other callers.
 *
 * Policy:
 *  - Only cache successful results (unknown languages / shiki failures return null and remain retryable);
 *  - Keyed by (lang, code), so identical code in different languages is stored separately;
 *  - Dual cap on entry count and total source characters, LRU eviction; skip single files larger than entry limit;
 *  - Concurrent requests for the same key share one Promise to avoid double-highlighting on remount;
 *  - Zero React / DOM dependencies so node --test loads it directly (injectable loader).
 */
import type { HighlightLine } from "../../../pi/model/highlight.ts"
import { stopHighlighting, workerHighlight } from "./highlightQueue.ts"

/** Max cached blocks (counted by lang + code) */
export const HIGHLIGHT_CACHE_MAX_ENTRIES = 32
/** Max total cached source characters (conservative proxy since highlighted tokens are larger) */
export const HIGHLIGHT_CACHE_MAX_CHARS = 512 * 1024
/** Skip caching blocks exceeding this length (prevents one 256KB file from evicting the whole cache) */
export const HIGHLIGHT_CACHE_MAX_ENTRY_CHARS = 128 * 1024

export type HighlightLoader = (code: string, lang: string) => Promise<HighlightLine[] | null>

type CacheEntry = { code: string; lang: string; lines: HighlightLine[]; chars: number; used: number }

/** lang -> (code -> result); nested Map keys on the raw code string directly (no concat or large copy) */
const cache = new Map<string, Map<string, CacheEntry>>()
const entries: CacheEntry[] = []
let totalChars = 0
let clock = 0

/** Returns highlighted lines on hit (empty array counts as hit), undefined on miss. Does not alter LRU order (pure during render). */
export function cachedHighlight(code: string, lang: string): HighlightLine[] | undefined {
  return cache.get(lang)?.get(code)?.lines
}

/** Record a cache hit (called by hook in an effect to promote this block to most-recently-used). */
export function touchCachedHighlight(code: string, lang: string): void {
  const entry = cache.get(lang)?.get(code)
  if (entry) entry.used = ++clock
}

function removeEntry(entry: CacheEntry): void {
  const bucket = cache.get(entry.lang)
  if (bucket?.get(entry.code) === entry) {
    bucket.delete(entry.code)
    if (!bucket.size) cache.delete(entry.lang)
  }
  const at = entries.indexOf(entry)
  if (at >= 0) entries.splice(at, 1)
  totalChars = Math.max(0, totalChars - entry.chars)
}

function evictOverflow(): void {
  while (entries.length > HIGHLIGHT_CACHE_MAX_ENTRIES || totalChars > HIGHLIGHT_CACHE_MAX_CHARS) {
    // Delete even if it is the sole entry: better to re-highlight than exceed the cap
    let oldest = entries[0]
    for (const entry of entries) if (entry.used < oldest.used) oldest = entry
    removeEntry(oldest)
  }
}

/** Store a successful highlight result; skips blocks over the single-entry limit. */
export function cacheHighlight(code: string, lang: string, lines: HighlightLine[]): void {
  if (code.length > HIGHLIGHT_CACHE_MAX_ENTRY_CHARS) return
  const existing = cache.get(lang)?.get(code)
  if (existing) {
    existing.lines = lines
    existing.used = ++clock
    return
  }
  const entry: CacheEntry = { code, lang, lines, chars: code.length, used: ++clock }
  let bucket = cache.get(lang)
  if (!bucket) {
    bucket = new Map()
    cache.set(lang, bucket)
  }
  bucket.set(code, entry)
  entries.push(entry)
  totalChars += entry.chars
  evictOverflow()
}

let generation = 0

/** Drop plaintext and outstanding work when its owner or visibility changes. */
export function clearHighlightCache(): void {
  generation++
  stopHighlighting()
  inflight.clear()
  cache.clear()
  entries.length = 0
  totalChars = 0
  clock = 0
}

/** Current cache occupancy (for test assertions on entry/char budgets) */
export function highlightCacheStats(): { entries: number; chars: number } {
  return { entries: entries.length, chars: totalChars }
}

const inflight = new Map<string, Map<string, Promise<HighlightLine[] | null>>>()

/**
 * Fetch highlighted result: check cache first, then call loader (default shiki), deduplicating concurrent same-key requests.
 * Does not cache loader failures or null results (so future mounts can retry); never throws.
 */
export function highlightLinesFor(code: string, lang: string, load: HighlightLoader = workerHighlight): Promise<HighlightLine[] | null> {
  const hit = cachedHighlight(code, lang)
  if (hit !== undefined) return Promise.resolve(hit)
  let bucket = inflight.get(lang)
  if (!bucket) {
    bucket = new Map()
    inflight.set(lang, bucket)
  }
  const running = bucket.get(code)
  if (running) return running
  const owner = generation
  const task = (async () => {
    try {
      const lines = await load(code, lang)
      if (owner !== generation) return null
      if (lines) cacheHighlight(code, lang, lines)
      return lines
    } catch {
      return null
    }
  })()
  bucket.set(code, task)
  void task.finally(() => {
    const current = inflight.get(lang)
    if (current?.get(code) === task) {
      current.delete(code)
      if (!current.size) inflight.delete(lang)
    }
  })
  return task
}
