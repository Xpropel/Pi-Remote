import type { History } from "./api.ts"

// Keep the page the member is reading, plus pages they explicitly request.
// New activity only replaces the separate bounded live tail.
export type ReadingWindow = Pick<History, "messages" | "more">

export function holdPage(page: History): ReadingWindow | undefined {
  return page.messages.length ? { messages: page.messages, more: page.more } : undefined
}

export function visibleRows(held: ReadingWindow | undefined, tail: History) {
  if (!held) return { earlier: tail.more, first: [], recent: tail.messages, gap: false }
  const last = held.messages.at(-1)!.seq
  const start = tail.messages[0]?.seq
  const gap = tail.more && start !== undefined && start > last + 1 && last !== tail.predecessor
  return { earlier: held.more, first: held.messages, recent: tail.messages.filter(row => row.seq > last), gap }
}

export function addEarlierPage(held: ReadingWindow, page: History): ReadingWindow {
  return { ...held, messages: [...page.messages, ...held.messages], more: page.more }
}

export function fillInterval(held: ReadingWindow, page: History["messages"], through: number): ReadingWindow {
  // A response may already contain a newer commit than the active stream
  // has seen. Only bring the requested historical interval into this page.
  const added = page.filter(row => row.seq <= through)
  return added.length ? { messages: [...held.messages, ...added], more: held.more } : held
}
