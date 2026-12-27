import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { t } from "@/i18n/index"
import { SearchField } from "./controls"
import type { Page } from "./api"

type Position = { before: string } | { after: string }

// Phone navigation removes the whole list. Save only its position and
// three opaque row IDs on activation, never the list data or a scroll log.
export type ListPlace = {
  page: string; top: number; keyboard: boolean; rows: { id: string; offset: number }[]
}
export function useListReturn(page: string, ready: boolean, retainedRef?: RefObject<ListPlace | null>) {
  const frame = useRef<HTMLElement>(null)
  const localRef = useRef<ListPlace | null>(null)
  const placeRef = retainedRef ?? localRef
  // Tab changes have no invoking list row. Capture one offset before React
  // detaches the scroller. Preserve a full request's original list position
  // if it is open, without moving focus away from the selected tab.
  useLayoutEffect(() => {
    const root = frame.current
    if (!root || !retainedRef) return
    return () => {
      if (retainedRef.current) retainedRef.current.keyboard = false
      else if (root.scrollTop) retainedRef.current = { page, top: root.scrollTop, keyboard: false, rows: [] }
    }
  }, [page, retainedRef])
  function remember(target: HTMLButtonElement, keyboard: boolean) {
    const root = frame.current
    if (!root) return
    const top = root.getBoundingClientRect().top
    const rows = [target, target.nextElementSibling, target.previousElementSibling].flatMap(row =>
      row instanceof HTMLElement && row.dataset.listRow
        ? [{ id: row.dataset.listRow, offset: row.getBoundingClientRect().top - top }] : [])
    placeRef.current = { page, top: root.scrollTop, keyboard, rows }
  }
  useLayoutEffect(() => {
    const root = frame.current
    const saved = placeRef.current
    if (!root || !saved || !ready) return
    placeRef.current = null
    if (saved.page !== page) return
    const top = root.getBoundingClientRect().top
    const matches = saved.rows.flatMap(row => {
      const node = root.querySelector<HTMLElement>('[data-list-row="' + row.id + '"]')
      return node ? [{ node, y: root.scrollTop + node.getBoundingClientRect().top - top - row.offset }] : []
    })
    // A newly active session may have moved to the top while it was open.
    // Preserve the previous neighborhood if following it would jump a screen.
    const first = matches[0]
    const nearest = matches.find(row => Math.abs(row.y - saved.top) < root.clientHeight)
    const target = saved.keyboard ? first : nearest ?? first
    root.scrollTop = target?.y ?? saved.top
    if (saved.keyboard) target?.node.focus({ preventScroll: true })
  }, [page, ready, placeRef])
  return { frame, remember }
}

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
