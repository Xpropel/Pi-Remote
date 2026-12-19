/**
 * Search match highlighting (plan §7.1 session-search, P5.3; design C10: bold match, no background fill). Pure function tested with node --test.
 * Matches shell/searchModel.ts rules: trimmed, case-insensitive substring via indexOf (no regex, so metacharacters are safe).
 * PiSessionRow's highlight expects the exact original-cased substring to bold (searching "relay" bolds "Relay").
 */

export type PiHighlightMatch = { before: string; match: string; after: string }

/** Splits text into three segments around the first match; returns null when unmatched or query is empty */
export function highlightMatch(text: string, query: string): PiHighlightMatch | null {
  const needle = query.trim().toLowerCase()
  if (!needle || !text) return null
  const at = text.toLowerCase().indexOf(needle)
  if (at < 0) return null
  return { before: text.slice(0, at), match: text.slice(at, at + needle.length), after: text.slice(at + needle.length) }
}

/** For PiSessionRowData.highlight: first matched substring in original case, or undefined if unmatched */
export function highlightPartOf(text: string, query: string): string | undefined {
  return highlightMatch(text, query)?.match
}
