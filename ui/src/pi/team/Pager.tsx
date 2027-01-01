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
// A list that stays mounted can also pass the loaded page as its readiness
// signal so the same restoration runs after a background reorder.
export function useListReturn(page: string, ready: boolean | { items: unknown[] } | undefined, retainedRef?: RefObject<ListPlace | null>) {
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
  // If another session moves to the top, reuse the same three-row snapshot
  // as phone navigation. A refresh of the leading session needs no layout.
  function beforeRefresh(nextFirst?: string) {
    const root = frame.current
    if (!root || placeRef.current || !nextFirst) return
    const first = root.querySelector<HTMLButtonElement>("button[data-list-row]")
    if (!first || first.dataset.listRow === nextFirst || !root.scrollTop) return
    const area = root.getBoundingClientRect()
    const active = root.ownerDocument.activeElement
    if (active instanceof HTMLButtonElement && root.contains(active) && active.matches("[data-list-row]:focus-visible")) {
      const box = active.getBoundingClientRect()
      if (box.top >= area.top && box.bottom <= area.bottom) return remember(active, true)
    }
    if (first.getBoundingClientRect().top >= area.top) return
    const at = (y: number) => root.ownerDocument.elementFromPoint(area.left + area.width / 2, y)
      ?.closest<HTMLButtonElement>("button[data-list-row]")
    const center = area.top + area.height / 2
    // The center can land in the narrow gap between two rows.
    const row = at(center) ?? at(center + first.offsetHeight / 2)
    if (!row || !root.contains(row)) return
    const stable = row.dataset.listRow === nextFirst ? row.nextElementSibling ?? row.previousElementSibling : row
    if (stable instanceof HTMLButtonElement) remember(stable, false)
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
    const nextTop = target?.y ?? saved.top
    if (Math.abs(root.scrollTop - nextTop) >= 1) root.scrollTop = nextTop
    if (saved.keyboard && target && target.node !== root.ownerDocument.activeElement) target.node.focus({ preventScroll: true })
  }, [page, ready, placeRef])
  return { frame, remember, beforeRefresh }
}

// Keep the source page as a fallback if the last visible row disappears.
// Filter changes start from the first page. Cursors never cross filters.
export function usePager() {
  const [pages, setPages] = useState<Position[]>([])
  const [filter, setFilter] = useState("")
  const [resetId, setResetId] = useState(0)
  const position = pages.at(-1)
  const list = useRef<HTMLDivElement>(null)
  const pending = useRef<{ page: Position; keyboard: boolean } | null>(null)
  useLayoutEffect(() => {
    const move = pending.current
    if (!move) return
    if (move.page !== position) { pending.current = null; return }
    const root = list.current
    if (!root?.firstElementChild) return
    pending.current = null
    // A delayed page must not take focus from a filter or another view.
    const doc = root.ownerDocument
    if (doc.activeElement !== doc.body) return
    // Land before the first control. Holding Enter must not open a project
    // or a member editor just because a page button disappeared.
    if (move.keyboard) root.focus({ preventScroll: true })
    root.firstElementChild.scrollIntoView({ block: "nearest" })
  })
  const commit = useCallback((value: string) => { setPages([]); setFilter(value) }, [])
  const reset = () => { commit(""); setResetId(id => id + 1) }
  const visit = (next: Position, keyboard: boolean) => {
    if (list.current) pending.current = { page: next, keyboard }
    setPages(old => [...old.slice(-1), next])
  }
  return {
    results: (label: string) => ({ ref: list, tabIndex: -1, role: "group", "aria-label": label, "data-paged-list": "" }),
    query: { ...position, ...(filter ? { q: filter } : {}) },
    filter, position, reset, first: () => setPages([]),
    received: (result: { items: unknown[] }) => {
      if (position && !result.items.length) setPages(old => old.slice(0, -1))
    },
    search: (label: string) => <SearchField key={resetId} label={label} filter={filter} commit={commit} />,
    controls: (page?: Page, chronological = true) => (page?.previous || page?.next) ? (
      <div className="pt-pager">
        {page.previous && <button type="button" className="pt-link" onClick={event => visit({ after: page.previous! }, event.detail === 0)}>
          {chronological ? t("Newer") : t("Previous page")}
        </button>}
        {page.next && <button type="button" className="pt-link" onClick={event => visit({ before: page.next! }, event.detail === 0)}>
          {chronological ? t("Older") : t("Next page")}
        </button>}
      </div>
    ) : null,
  }
}
