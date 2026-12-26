import { TeamError, type TeamClient } from "./api.ts"
import { limits, type MessageMatch } from "./generated/models.ts"

export type SearchPosition = { cursor: string; upper: number; before: number; checked: number }
export type SearchBatch = { checked: number; items: MessageMatch[]; next?: SearchPosition }
export const searchBudget = { requests: 12, bytes: 8 * 1024 * 1024, milliseconds: 2000 }

// Laying out 192 KiB as one preformatted line can block a phone for a
// second. Keep nearby source visible and expand the untouched text on demand.
export function sourceWindow(text: string, start: number, end: number, expanded = false) {
  const side = 2048
  let left = Math.max(0, Math.min(start - side, text.length - side * 2))
  let right = Math.min(text.length, Math.max(end + side, side * 2))
  if (left && /[\uDC00-\uDFFF]/.test(text[left])) left++
  if (right < text.length && /[\uDC00-\uDFFF]/.test(text[right])) right--
  return { left: expanded ? 0 : left, right: expanded ? text.length : right, expandable: left > 0 || right < text.length }
}

// This function is called only by a user's Search or Search earlier action.
// An empty page is progress. Bound the whole action as well as each request.
export async function findMessages(
  client: TeamClient, threadId: string, projectId: string, projectRevision: number,
  term: string, signal: AbortSignal, position?: SearchPosition,
): Promise<SearchBatch> {
  if (signal.aborted) throw signal.reason
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener("abort", cancel, { once: true })
  const deadline = performance.now() + searchBudget.milliseconds
  const timer = setTimeout(cancel, searchBudget.milliseconds)
  const visited = new Set<string>()
  let next = position, result: SearchBatch | undefined
  let bytes = 0, checked = position?.checked ?? 0
  try {
    for (let attempt = 0; attempt < searchBudget.requests; attempt++) {
      if (bytes + limits.searchBytes > searchBudget.bytes || performance.now() >= deadline) break
      if (next) visited.add(next.cursor)
      const part = await client.searchMessages(threadId, projectId,
        { projectRevision, term, ...(next ? { cursor: next.cursor } : {}) }, controller.signal)
      if (controller.signal.aborted || performance.now() >= deadline) break
      if ((next && (part.upper !== next.upper || !part.scan.first || part.scan.first >= next.before)) ||
        (part.page.next && visited.has(part.page.next))) throw new TeamError("invalid_response")
      bytes += part.scan.bytes
      checked += part.scan.count
      next = part.page.next ? { cursor: part.page.next, upper: part.upper!, before: part.scan.last!, checked } : undefined
      result = { checked, items: part.items, next }
      if (result.items.length || !next) break
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", cancel)
  }
  if (signal.aborted) throw signal.reason
  if (!result) throw new TeamError("unavailable", 503, true)
  return result
}
