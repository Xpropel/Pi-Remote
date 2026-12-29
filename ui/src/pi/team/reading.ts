import type { History } from "./api.ts"
import { messageBytes } from "./contract.ts"
import { limits } from "./generated/models.ts"

// A reader can walk in either direction without retaining the entire
// conversation. Keep at least one old page adjacent to the incoming page.
// New activity only replaces the separate bounded live tail.
export type ReadingWindow = Pick<History, "messages" | "more"> & {
  boundary?: { older: number; newer: number }
}
export const readingLimit = { rows: limits.page * 4, bytes: limits.historyBytes * 2 }

function retained(messages: History["messages"], fromEnd: boolean) {
  let count = 0, total = 0
  while (count < messages.length && count < readingLimit.rows) {
    total += messageBytes(messages[fromEnd ? messages.length - 1 - count : count])
    if (total > readingLimit.bytes) break
    count++
  }
  return count
}

export function holdPage(page: History): ReadingWindow | undefined {
  return page.messages.length ? { messages: page.messages, more: page.more } : undefined
}

export function visibleRows(held: ReadingWindow | undefined, tail: History) {
  if (!held) return { earlier: tail.more, first: [], recent: tail.messages, gap: false }
  const last = held.messages.at(-1)!.seq
  const start = tail.messages[0]?.seq
  const adjacent = held.boundary?.older === last && held.boundary.newer === start
  const gap = tail.more && start !== undefined && start > last + 1 && last !== tail.predecessor && !adjacent
  return { earlier: held.more, first: held.messages, recent: tail.messages.filter(row => row.seq > last), gap }
}

export function addEarlierPage(
  held: ReadingWindow, page: History, tailStart = held.boundary?.newer ?? held.messages[0].seq,
): ReadingWindow {
  const joined = [...page.messages, ...held.messages]
  const count = retained(joined, false)
  // A search hit can sit inside the live page. Remember the pair at the
  // start of that page before trimming it, so an exact forward page can
  // rejoin the tail even when sequence numbers skip other conversations.
  const start = joined.findIndex(row => row.seq === tailStart)
  const boundary = start > 0 ? { older: joined[start - 1].seq, newer: tailStart } : held.boundary
  const messages = count === joined.length ? joined : joined.slice(0, count)
  return { messages, more: page.more, boundary }
}

export function fillInterval(held: ReadingWindow, page: History["messages"], through: number): ReadingWindow {
  // A response may already contain a newer commit than the active stream
  // has seen. Only bring the requested historical interval into this page.
  const added = page.filter(row => row.seq <= through)
  if (!added.length) return held
  const joined = [...held.messages, ...added]
  const start = joined.length - retained(joined, true)
  return {
    messages: start ? joined.slice(start) : joined, more: held.more || start > 0,
    boundary: page[added.length] ? { older: added.at(-1)!.seq, newer: page[added.length].seq } : held.boundary,
  }
}
