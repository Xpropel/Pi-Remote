import { tpl } from "../../i18n/index.ts"

/**
 * Transcript render window and "new messages" count (PLAN 4.3; design D01, D21). Pure functions tested directly with Node (test/pi-p4-b.test.mjs).
 *
 * - Render window (D01): long sessions mount only the latest PI_TRANSCRIPT_WINDOW items at once (matches TRANSCRIPT_PAGE = 300 in legacy chat/parts.tsx);
 *   when older items remain, a "Show N earlier messages" row sits at the top (N = next page, max 300). State layer cap is
 *   TRANSCRIPT_MAX_ITEMS (10,000) in relay/transcript.ts; the render window only limits DOM nodes.
 * - New-message count (D21): scrolling up records the last item's key; items appended after it count toward the badge beside the "Jump to bottom" button.
 *   Streaming updates to the same item (same key) don't count; scrolling back to bottom resets to 0.
 */

/** Render window: page size and initial mount count */
export const PI_TRANSCRIPT_WINDOW = 300

export interface PiTranscriptWindow<T> {
  /** Slice mounted in DOM (latest `limit` items) */
  visible: readonly T[]
  /** Number of older items outside the window */
  hidden: number
  /** Items added when clicking "Show N earlier messages" (= min(hidden, page)) */
  nextPage: number
}

/** Return the last `limit` items; treats non-positive limits as 0 */
export function transcriptWindowOf<T>(items: readonly T[], limit: number, page: number = PI_TRANSCRIPT_WINDOW): PiTranscriptWindow<T> {
  const keep = Math.max(0, Math.floor(limit))
  const hidden = Math.max(0, items.length - keep)
  return { visible: hidden > 0 ? items.slice(hidden) : items, hidden, nextPage: Math.min(hidden, Math.max(0, page)) }
}

// Keep adjacent pages overlapping so the reader's current turn remains
// mounted during either direction of navigation. The live tail still uses
// the normal initial window.
export const TRANSCRIPT_OVERLAP = 36

export function readingWindow<T extends { key: string }>(items: readonly T[], first: string | null) {
  const hidden = first == null
    ? Math.max(0, items.length - PI_TRANSCRIPT_WINDOW)
    : Math.max(0, items.findIndex(item => item.key === first))
  const stop = Math.min(items.length, hidden + PI_TRANSCRIPT_WINDOW + TRANSCRIPT_OVERLAP)
  const newer = items.length - stop
  return {
    visible: hidden || newer ? items.slice(hidden, stop) : items,
    hidden,
    nextPage: Math.min(hidden, PI_TRANSCRIPT_WINDOW),
    newer,
    earlierKey: hidden ? items[Math.max(0, hidden - PI_TRANSCRIPT_WINDOW)].key : null,
    newerKey: newer ? items[Math.min(items.length - PI_TRANSCRIPT_WINDOW, hidden + PI_TRANSCRIPT_WINDOW)].key : null,
  }
}

export function showNewerText(remaining: number): string {
  const n = Math.min(remaining, PI_TRANSCRIPT_WINDOW)
  return n === 1 ? tpl`Show ${n} newer message` : tpl`Show ${n} newer messages`
}

/** Label for the top row of the stream (D01) */
export function showEarlierText(nextPage: number): string {
  return nextPage === 1 ? tpl`Show ${nextPage} earlier message` : tpl`Show ${nextPage} earlier messages`
}

/**
 * Counts items appended after `markKey` recorded on scroll-up (0 when markKey is null / at bottom). Scans from the tail for speed.
 * If markKey disappeared (O-R1: an optimistic local bubble replaced in place by pi's user message with a new key),
 * falls back to `markAt` (its recorded index) so subsequent items still count; returns 0 if markAt is absent.
 */
export function newItemsAfter(items: readonly { key: string }[], markKey: string | null, markAt?: number): number {
  if (markKey == null) return 0
  for (let i = items.length - 1; i >= 0; i--) if (items[i].key === markKey) return items.length - 1 - i
  return typeof markAt === "number" && markAt >= 0 ? Math.max(0, items.length - 1 - markAt) : 0
}

/**
 * Message just sent from this page (O-R1): last item changed to a local user bubble (optimistic from=local or offline outbox card).
 * Re-stick stream to bottom so the user sees their message and the reply; messages from elsewhere (terminal, other tabs) don't count.
 */
export function isOwnSendAppended(items: readonly { key: string; kind?: string; from?: string; outbox?: boolean }[], prevLastKey: string | null): boolean {
  const last = items[items.length - 1]
  if (!last || last.key === prevLastKey || last.kind !== "user") return false
  return last.from === "local" || last.outbox === true
}

/** Key of the last item (null if empty): used as markKey when scrolling up off the bottom */
export function lastKeyOf(items: readonly { key: string }[]): string | null {
  return items.length > 0 ? items[items.length - 1].key : null
}
