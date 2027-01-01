/** Local metadata matching and shared messages for device content search. */
import { originalSearchOffsets } from "../relay/data/contract.generated.ts"
import type { ContentMatches } from "../relay/data/contentSearch.ts"
export { CONTENT_QUERY_MIN as BODY_SEARCH_QUERY_MIN, CONTENT_QUERY_MAX as BODY_SEARCH_QUERY_MAX } from "../relay/data/contentSearch.ts"
import { t, tpl } from "../i18n/index.ts"
export const SEARCH_DEBOUNCE_MS = 120

export type SearchRowLike = {
  title: string
  cwd: string
  firstMessage?: string
}

function needleOf(query: string): string {
  return query.trim().toLowerCase()
}

/** Case-insensitive substring match (literal for CJK). Empty query returns all rows. */
export function searchSessions<T extends SearchRowLike>(rows: readonly T[], query: string): T[] {
  const needle = needleOf(query)
  if (!needle) return [...rows]
  return rows.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) ||
      row.cwd.toLowerCase().includes(needle) ||
      (typeof row.firstMessage === "string" && row.firstMessage.toLowerCase().includes(needle)),
  )
}

export type BodySearchPage = ContentMatches

export function bodySearchErrorText(code: string, message: string): string {
  if (code === "device_offline" || code === "offline" || code === "no_device") {
    return t("Device is not connected; cannot search session content right now")
  }
  if (code === "timeout") return t("Search timed out. The host did not respond in time. Please try again.")
  if (code === "crypto_required" || code === "key_mismatch") return t("A matching content key is required to search messages.")
  if (code === "stale_cursor") return t("The session list changed. Start the message search again.")
  if (code === "invalid_response") return t("Unexpected response format for message search. Please try again")
  return message || t("Content search failed. Please try again.")
}

/** Each matching message counts once even if it contains repeated occurrences. */
export function contentResultCount(count: number): string {
  return count === 1 ? t("1 result") : tpl`${count} results`
}

/** Coverage applies to the whole explicit search, including zero-hit pages. */
export function contentCoverage(page: ContentMatches) {
  const parts = [tpl`Searched ${page.scannedFiles} of ${page.totalFiles} files`]
  if (page.partialFiles) parts.push(tpl`${page.partialFiles} partially searched`)
  if (page.skippedFiles) parts.push(tpl`${page.skippedFiles} skipped`)
  return parts.join(" · ")
}

export type HighlightPart = {
  text: string
  hit: boolean
}

/**
 * Split matched segments for UI <mark> wrapping without altering text color or weight.
 * Uses indexOf instead of RegExp so regex metacharacters in user input / paths are safe.
 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const needle = needleOf(query)
  if (!text) return []
  if (!needle) return [{ text, hit: false }]
  const haystack = text.toLowerCase()
  const parts: HighlightPart[] = []
  const offset = originalSearchOffsets(text, haystack)
  let from = 0
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
    const start = offset(at)
    const end = offset(at + needle.length, true)
    if (start > from) parts.push({ text: text.slice(from, start), hit: false })
    parts.push({ text: text.slice(start, end), hit: true })
    from = end
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false })
  return parts
}

export function searchCountLabel(count: number): string {
  return tpl`Found ${count} sessions`
}
