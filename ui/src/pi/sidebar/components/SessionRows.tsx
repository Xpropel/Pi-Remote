import { memo, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { sessionRanges, sessionWindow } from "../../model/sessionWindow.ts"
import type { PiSidebarSession } from "../types.ts"

export type RowPosition = {
  role: "listitem"
  "aria-posinset": number
  "aria-setsize": number
  "data-session-index": number
}

interface Props {
  className: string
  sessions: readonly PiSidebarSession[]
  render: (row: PiSidebarSession, position?: RowPosition) => ReactNode
  children?: ReactNode
}

// Compare the actual row and renderer references plus the logical position.
// Constructing position objects before this boundary would invalidate every
// mounted row on each scroll. Keep the same component across the threshold.
const SessionItem = memo(function SessionItem({ row, render, index, size }: {
  row: PiSidebarSession
  render: Props["render"]
  index?: number
  size: number
}) {
  return render(row, index === undefined ? undefined : {
    role: "listitem", "aria-posinset": index + 1, "aria-setsize": size, "data-session-index": index,
  })
})

/** Keep the user's real scroll container, row keys and ordinary layout.
 * The spacers replace only the rows outside the mounted ranges. */
export const SessionRows = memo(function SessionRows({ className, sessions, render, children }: Props) {
  const count = sessions.length
  const windowed = count > 80
  const host = useRef<HTMLDivElement>(null)
  const [view, setView] = useState(() => sessionWindow(count, 0, 900, 38, 2))
  const [focused, setFocused] = useState<string | null>(null)
  const [menu, setMenu] = useState<string | null>(null)

  // Keep the observer attached when a roster update changes only row data.
  // A menu opened after a reorder must still resolve against the latest list.
  const openMenuKey = useEffectEvent((root: HTMLElement) => {
    const active = root.querySelector("[data-menu-open]")?.closest<HTMLElement>("[data-session-index]")
    return active ? sessions[Number(active.dataset.sessionIndex)]?.key ?? null : null
  })

  useLayoutEffect(() => {
    if (!windowed) return
    const root = host.current
    const scroll = root?.closest<HTMLElement>(".sb-scroll,.pm-home-scroll,.pm-drawer-scroll")
    if (!root || !scroll) return

    let pitch = 0, gap = 0, height = 0, top = 0
    let lastStart = -1, lastEnd = -1
    const update = (scrolling: boolean) => {
      const offset = scroll.scrollTop - top
      const next = sessionWindow(count, offset, height, pitch, gap)
      if (scrolling && lastStart === next.start && lastEnd === next.end) return
      // A scrollbar jump can skip the entire buffer in a single frame.
      // Only that case needs an immediate paint before returning.
      const jump = scrolling && offset < count * pitch && offset + height > 0 &&
        ((lastStart > 0 && offset < lastStart * pitch) || (lastEnd < count && offset + height > lastEnd * pitch))
      lastStart = next.start
      lastEnd = next.end
      const key = openMenuKey(root)
      const apply = () => {
        setMenu(key)
        setView(prev => prev.start === next.start && prev.end === next.end &&
          prev.pitch === pitch && prev.gap === gap ? prev : next)
      }
      if (jump) flushSync(apply)
      else apply()
    }
    const measure = () => {
      const first = root.querySelector<HTMLElement>("[data-session-index]")
      const firstHeight = first?.getBoundingClientRect().height
      if (!firstHeight || !scroll.clientHeight) return
      gap = parseFloat(getComputedStyle(root).rowGap) || 0
      pitch = firstHeight + gap
      height = scroll.clientHeight
      top = root.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      update(false)
    }
    measure()
    const onScroll = () => { if (pitch) update(true) }
    scroll.addEventListener("scroll", onScroll, { passive: true })
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null
    observer?.observe(scroll)
    // The list includes its mounted rows. Observing it survives the first
    // row moving out of the window and catches density or font changes.
    observer?.observe(root)
    const layout = root.closest(".sb-sections,.pm-home-folders,.pm-drawer-section")
    if (layout) observer?.observe(layout)
    if (!observer) window.addEventListener("resize", measure)
    return () => {
      scroll.removeEventListener("scroll", onScroll)
      observer?.disconnect()
      if (!observer) window.removeEventListener("resize", measure)
    }
  }, [windowed, count])

  const keep = useMemo(() => {
    if (!windowed) return []
    const rows: number[] = []
    sessions.forEach((item, i) => {
      // Scrolling can move the focused row far outside the visible range.
      // Keep both Tab destinations mounted so navigation stays sequential.
      if (item.key === focused) rows.push(i - 1, i, i + 1)
      else if (item.selected || item.key === menu) rows.push(i)
    })
    return rows
  }, [sessions, windowed, focused, menu])
  const content: ReactNode[] = []
  const item = (row: PiSidebarSession, index?: number) => (
    <SessionItem key={row.key} row={row} render={render} index={index} size={count} />
  )
  if (!windowed) {
    sessions.forEach(row => content.push(item(row)))
  } else {
    let cursor = 0
    for (const { start, end } of sessionRanges(count, view, keep)) {
      if (start > cursor) {
        const height = (start - cursor) * view.pitch - view.gap
        content.push(<div key={"gap-" + cursor} aria-hidden="true" style={{ height, flexShrink: 0, overflowAnchor: "none" }} />)
      }
      for (let i = start; i < end; i++) {
        content.push(item(sessions[i], i))
      }
      cursor = end
    }
  }

  return (
    <div ref={host} className={className}
      role={windowed ? "list" : undefined}
      onFocusCapture={windowed ? event => {
        const row = (event.target as HTMLElement).closest<HTMLElement>("[data-session-index]")
        setFocused(row ? sessions[Number(row.dataset.sessionIndex)]?.key ?? null : null)
      } : undefined}
      onBlurCapture={windowed ? event => {
        // Let the next focus event advance the range. Clearing it here
        // would unmount the destination between blur and focus.
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        // An action card temporarily owns focus and returns it to this row.
        if ((event.target as HTMLElement).closest("[data-menu-open]")) return
        setFocused(null)
      } : undefined}>
      {content}
      {children}
    </div>
  )
})
