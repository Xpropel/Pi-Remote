// UI/relay medium-5: history backfill window cache (pure functions, offline).
// Goal: reuse overlapping tail entries by entryId/index; zero-request paging when covered;
// fetch only on miss with forward margin; rebuild on branch switch, truncation, or room switch.
import test from "node:test"
import assert from "node:assert/strict"
import { chainInWindow, slicePageBefore } from "../ui/src/relay/history.ts"
import {
  HISTORY_CACHE_FETCH_MARGIN,
  HISTORY_CACHE_MAX_ENTRIES,
  createHistoryCache,
  historyCacheCovers,
  historyCacheHas,
  historyWindowFrom,
  mergeHistoryWindow,
} from "../ui/src/relay/historyCache.ts"

/** Linear session chain e0 -> e1 -> ... -> e(n-1) (alternating user/assistant, all visible). */
function chainOf(n) {
  const entries = []
  for (let i = 0; i < n; i += 1) {
    entries.push({
      id: `e${i}`,
      parentId: i ? `e${i - 1}` : null,
      type: "message",
      timestamp: 1700000000000 + i * 1000,
      message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `m${i}` }], timestamp: 1700000000000 + i * 1000 },
    })
  }
  return entries
}

const all = chainOf(30)
const tailWindow = (from, total = all.length) => ({ entries: all.slice(from), total, leafId: `e${total - 1}` })

test("merge tail window: overlapping entries reuse cached objects; startIndex derived from total", () => {
  let cache = createHistoryCache("room-1")
  cache = mergeHistoryWindow(cache, "room-1", tailWindow(20))
  assert.equal(cache.total, 30)
  assert.equal(cache.startIndex, 20)
  assert.deepEqual(cache.entries.map((entry) => entry.id), all.slice(20).map((entry) => entry.id))
  assert.equal(historyCacheCovers(cache, 25), true)
  assert.equal(historyCacheCovers(cache, 12), false)
  assert.equal(historyCacheHas(cache, "e21"), true)
  assert.equal(historyCacheHas(cache, "e2"), false)

  const firstTail = cache.entries.map((entry) => entry) // reference snapshot
  cache = mergeHistoryWindow(cache, "room-1", tailWindow(0))
  assert.equal(cache.startIndex, 0)
  // Overlapping range (20..29) must reuse identical object references
  for (let i = 0; i < 10; i += 1) assert.equal(cache.entries[20 + i], firstTail[i], `e${20 + i} should reuse cached object`)
  assert.deepEqual(historyWindowFrom(cache, 12)?.entries.map((entry) => entry.id), all.slice(12).map((entry) => entry.id))
})

test("fetch only missing window: after keeping forward margin, subsequent pages hit cache", () => {
  let cache = createHistoryCache("room-1")
  cache = mergeHistoryWindow(cache, "room-1", tailWindow(0))
  // Scaled-down paging simulation: once covered, every page hits cache
  assert.equal(historyCacheCovers(cache, 0), true)
  let cursor = 24
  for (let page = 0; page < 3; page += 1) {
    const fromIndex = Math.max(0, cursor - 4) // 4 entries per page
    const win = historyCacheCovers(cache, fromIndex) ? historyWindowFrom(cache, fromIndex) : null
    assert.ok(win, `page ${page + 1} must hit cache (no get_entries request)`)
    const chain = chainInWindow(win, `e${cursor}`)
    const slice = slicePageBefore(chain, `e${cursor}`, 2)
    assert.ok(slice.messages.length > 0)
    cursor = slice.oldest.index
  }
  assert.equal(HISTORY_CACHE_FETCH_MARGIN, 384)
})

test("total growth (leafId advances): appends when seam parentId matches and reuses overlapping entries", () => {
  let cache = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", tailWindow(20)) // [20..29], total 30
  const oldTail = cache.entries.slice()
  const grown = chainOf(40)
  cache = mergeHistoryWindow(cache, "room-1", { entries: grown.slice(25), total: 40, leafId: "e39" })
  assert.equal(cache.total, 40)
  assert.equal(cache.startIndex, 20, "new window overlaps old cache contiguously across 20..39")
  assert.equal(cache.leafId, "e39", "advancing leafId is not a reason to rebuild")
  assert.deepEqual(cache.entries.map((entry) => entry.id), grown.slice(20).map((entry) => entry.id))
  // Overlapping range (20..29) reuses old objects even when leafId advances
  for (let i = 0; i < 10; i += 1) assert.equal(cache.entries[i], oldTail[i], `e${20 + i} should reuse cached object`)
})

test("cache miss refetches using updated total when first limit based on old total fell short", () => {
  let cache = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", tailWindow(20)) // [20..29], total 30
  const grown = chainOf(40)
  const targetStart = 5
  const knownTotal = cache.total
  const limit1 = knownTotal - targetStart // 25
  // First fetch: tail of 25 out of 40 -> [15..39], startIndex 15 > targetStart
  cache = mergeHistoryWindow(cache, "room-1", { entries: grown.slice(grown.length - limit1), total: 40, leafId: "e39" })
  assert.equal(cache.startIndex, 15)
  assert.equal(historyCacheCovers(cache, targetStart), false)
  // Second fetch: useRelay sees startIndex > targetStart and total grew -> requests using new total 40
  const limit2 = cache.total - targetStart // 35
  cache = mergeHistoryWindow(cache, "room-1", { entries: grown.slice(grown.length - limit2), total: 40, leafId: "e39" })
  assert.equal(cache.startIndex, targetStart)
  assert.equal(historyCacheCovers(cache, targetStart), true)
})

test("cap trimming: keeps only newest tail segment when exceeding max; older history stays refetchable", () => {
  const cache = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", tailWindow(0), 8)
  assert.equal(cache.entries.length, 8)
  assert.equal(cache.startIndex, all.length - 8)
  assert.equal(historyCacheCovers(cache, 10), false)
  assert.equal(historyCacheCovers(cache, 25), true)
  assert.equal(HISTORY_CACHE_MAX_ENTRIES, 16384)
})

test("rebuild conditions: branch rewrite (seam mismatch), total shrink, and room switch never splice stale entries", () => {
  const base = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", tailWindow(10))
  const branch = mergeHistoryWindow(base, "room-1", { entries: [all[2], all[3]], total: 12, leafId: "other" })
  assert.equal(branch.leafId, "other")
  assert.equal(branch.startIndex, 10, "branch switch trusts only the new window")
  assert.deepEqual(branch.entries.map((entry) => entry.id), ["e2", "e3"])

  const shrunk = mergeHistoryWindow(base, "room-1", { entries: all.slice(0, 5), total: 5, leafId: base.leafId })
  assert.equal(shrunk.total, 5)
  assert.equal(shrunk.startIndex, 0)
  assert.equal(shrunk.entries.length, 5)

  const otherRoom = mergeHistoryWindow(base, "room-2", tailWindow(20))
  assert.equal(otherRoom.room, "room-2")
  assert.equal(otherRoom.startIndex, 20)
  assert.equal(historyCacheCovers(otherRoom, 10), false)

  // Non-overlapping append: first parentId must match last cached entry or rebuild as new branch
  const forked = mergeHistoryWindow(base, "room-1", {
    entries: [
      { id: "x0", parentId: "elsewhere", type: "message", message: { role: "user", content: [] } },
      { id: "x1", parentId: "x0", type: "message", message: { role: "assistant", content: [] } },
    ],
    total: 32,
    leafId: "x1",
  })
  assert.equal(forked.startIndex, 30)
  assert.deepEqual(forked.entries.map((entry) => entry.id), ["x0", "x1"])
})

test("empty response / empty chain: valid empty window without throwing or fabricating entries", () => {
  const empty = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", { entries: [], total: 0, leafId: null })
  assert.equal(empty.total, 0)
  assert.equal(empty.startIndex, 0)
  assert.deepEqual(empty.entries, [])
  assert.equal(historyWindowFrom(empty, 0), null)
  assert.equal(historyCacheCovers(empty, 0), false)
  // Empty tail with total > 0 (server returned total only): produces no fake entries
  const headless = mergeHistoryWindow(empty, "room-1", { entries: [], total: 12, leafId: "e11" })
  assert.equal(headless.total, 12)
  assert.deepEqual(headless.entries, [])
  assert.equal(historyWindowFrom(headless, 0), null)
})

test("paging semantics match legacy behavior: sliced cached window matches direct full-tail slice", () => {
  const full = { entries: all, total: all.length, leafId: "e29" }
  const direct = slicePageBefore(chainInWindow(full, "e20"), "e20", 6)
  const cache = mergeHistoryWindow(createHistoryCache("room-1"), "room-1", tailWindow(14))
  const cached = slicePageBefore(chainInWindow(historyWindowFrom(cache, 14), "e20"), "e20", 6)
  assert.deepEqual(cached.messages, direct.messages)
  assert.equal(cached.oldest.id, direct.oldest.id)
  assert.equal(cached.itemCount, direct.itemCount)
})
