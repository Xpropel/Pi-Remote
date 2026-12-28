import { memo } from "react"
import { highlightMatch } from "@/pi/model/highlightMatch"
import "./search-snippet.css"

/** Keep the first hit visible even when the leading context alone fills the row.
 * Preserve the complete excerpt for selection and screen readers. */
export const SearchSnippet = memo(function SearchSnippet({ text, query }: { text: string; query: string }) {
  // The computer collapses whitespace in both the message and the query.
  const hit = highlightMatch(text, query.replace(/\s+/g, " "))
  if (!hit) return <span className="pi-search-snippet-fallback">{text}</span>
  // Keep the separator outside the RTL ellipsis box. A trailing space
  // inside that box would be painted on its left, away from the hit.
  const gap = hit.before.endsWith(" ")
  const before = gap ? hit.before.slice(0, -1) : hit.before
  return (
    <span className="pi-search-snippet">
      {before && <span className="pi-search-snippet-before"><bdi>{before}</bdi></span>}
      {gap && <span>{" "}</span>}
      <mark>{hit.match}</mark>
      {hit.after && <span className="pi-search-snippet-after">{hit.after}</span>}
    </span>
  )
})
