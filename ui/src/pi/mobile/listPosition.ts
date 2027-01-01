import { createContext, useContext, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react"

type ListPosition = {
  folders: boolean
  archive: boolean
  top: number
  row?: string
  control?: string
}

type ListVisit = {
  position?: ListPosition
  save: (position: ListPosition) => void
}

export const MobileListContext = createContext<ListVisit | null>(null)

/** Keep just the last list position in the interactive phone shell. No
 * historical titles, DOM nodes or scroll listeners survive a visit. */
export function useMobileListVisit(device: string | null, epoch: number, picked?: string): ListVisit {
  const [position, setPosition] = useState<ListPosition & { device: string | null; epoch: number }>()
  if (position && (position.device !== device || position.epoch !== epoch)) setPosition(undefined)
  return useMemo(() => ({
    position: picked && picked === device ? { top: 0, archive: false, folders: false, control: "device" } : position,
    save: (next: ListPosition) => setPosition({ ...next, device, epoch }),
  }), [position, device, epoch, picked])
}

export function useMobileListPosition(archive: boolean) {
  const visit = useContext(MobileListContext)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [initial] = useState(() => visit?.position)
  const [showFolders, setShowFolders] = useState(initial?.folders ?? false)
  const save = useEffectEvent((scroll: HTMLElement) => {
    const active = document.activeElement
    const target = active instanceof HTMLElement && scroll.closest(".pm-list-page")?.contains(active) ? active.dataset : null
    visit?.save({
      folders: showFolders, archive, top: scroll.scrollTop,
      row: target?.piRowKey, control: target?.piListControl,
    })
  })
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    // Virtual rows measure their pitch at mount. Restore after that commit
    // but before the browser delivers scroll events for the first paint.
    let live = true
    if (initial) queueMicrotask(() => {
      if (!live) return
      scroll.scrollTop = initial.top
      if (document.activeElement !== document.body) return
      const target = initial.row
        ? scroll.querySelector<HTMLElement>(`[data-pi-row-key="${CSS.escape(initial.row)}"]`)
        : initial.control ? scroll.closest(".pm-list-page")?.querySelector<HTMLElement>(`[data-pi-list-control="${CSS.escape(initial.control)}"]`) : null
      target?.focus({ preventScroll: true })
    })
    return () => {
      live = false
      save(scroll)
    }
  }, [initial])
  return { scrollRef, showFolders, setShowFolders }
}
