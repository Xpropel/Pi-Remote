/**
 * Search match highlighting (plan §7.1 session-search, P5.3; design C10: bold match, no background fill). Pure function tested with node --test.
 * Matches shell/searchModel.ts rules: trimmed, case-insensitive substring via indexOf (no regex, so metacharacters are safe).
 * PiSessionRow's highlight expects the exact original-cased substring to bold (searching "relay" bolds "Relay").
 */

import { originalSearchOffsets } from "../../relay/data/contract.generated.ts"

export type PiHighlightMatch = { before: string; match: string; after: string }

/** Splits text into three segments around the first match; returns null when unmatched or query is empty */
export function highlightMatch(text: string, query: string): PiHighlightMatch | null {
  const needle = query.trim().toLowerCase()
  if (!needle || !text) return null
  const lower = text.toLowerCase()
  const at = lower.indexOf(needle)
  if (at < 0) return null
  const offset = originalSearchOffsets(text, lower)
  const start = offset(at)
  const end = offset(at + needle.length, true)
  return { before: text.slice(0, start), match: text.slice(start, end), after: text.slice(end) }
}

/** For PiSessionRowData.highlight: first matched substring in original case, or undefined if unmatched */
export function highlightPartOf(text: string, query: string): string | undefined {
  return highlightMatch(text, query)?.match
}
