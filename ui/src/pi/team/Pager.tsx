import { useCallback, useState } from "react"
import { t } from "@/i18n/index"
import { SearchField } from "./controls"
import type { Page } from "./api"

type Position = { before: string } | { after: string }

// Keep the source page as a fallback if the last visible row disappears.
// Filter changes start from the first page. Cursors never cross filters.
export function usePager() {
  const [pages, setPages] = useState<Position[]>([])
  const [filter, setFilter] = useState("")
  const [resetId, setResetId] = useState(0)
  const position = pages.at(-1)
  const commit = useCallback((value: string) => { setPages([]); setFilter(value) }, [])
  const reset = () => { commit(""); setResetId(id => id + 1) }
  const visit = (next: Position) => setPages(old => [...old.slice(-1), next])
  return {
    query: { ...position, ...(filter ? { q: filter } : {}) },
    filter, position, reset, first: () => setPages([]),
    received: (result: { items: unknown[] }) => {
      if (position && !result.items.length) setPages(old => old.slice(0, -1))
    },
    search: (label: string) => <SearchField key={resetId} label={label} filter={filter} commit={commit} />,
    controls: (page?: Page, chronological = true) => (page?.previous || page?.next) ? (
      <div className="pt-pager">
        {page.previous && <button type="button" className="pt-link" onClick={() => visit({ after: page.previous! })}>
          {chronological ? t("Newer") : t("Previous page")}
        </button>}
        {page.next && <button type="button" className="pt-link" onClick={() => visit({ before: page.next! })}>
          {chronological ? t("Older") : t("Next page")}
        </button>}
      </div>
    ) : null,
  }
}
