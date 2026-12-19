import { useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { BranchIcon, ClockIcon, FolderTinyIcon, MonitorIcon } from "./icons"
import type { PiSidebarSession, PiSidebarStyle, PiSidebarTheme } from "../types"

export type SidebarHoverAnchor = { rowTop: number; rowBottom: number; sidebarRight: number }

/** P11-SIDE-10: hover info card (264px wide, radius 10).
 * Overlay strategy: createPortal + position:fixed + z-index 1000 anchored to hovered row.
 * Defaults to sidebarRight + 8px aligned to row top; flips left/up near viewport edges to prevent clipping.
 */
export function SidebarHoverCard({
  session,
  style,
  theme,
  anchor,
  onMouseEnter,
  onMouseLeave,
}: {
  session: PiSidebarSession
  style: PiSidebarStyle
  theme?: PiSidebarTheme
  anchor: SidebarHoverAnchor | null
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    if (!anchor) return
    const bubble = ref.current
    const height = bubble?.offsetHeight ?? 120
    const width = bubble?.offsetWidth ?? 264
    const margin = 8
    let left = anchor.sidebarRight + margin
    if (left + width + margin > window.innerWidth) left = Math.max(margin, anchor.sidebarRight - width - margin)
    let top = anchor.rowTop - 4
    if (top + height + margin > window.innerHeight) top = Math.max(margin, anchor.rowBottom - height)
    setPos({ left, top })
  }, [anchor])
  if (typeof document === "undefined") return null
  // Portal into .sb-root (not body): escapes .sb-scroll clipping while still inheriting --sb-* tokens
  const container = document.querySelector("[data-pi-sidebar]") ?? document.body
  const tone = session.status.tone
  return createPortal(
    <div
      ref={ref}
      className="sb-bubble"
      data-pi-sidebar=""
      data-pi-sidebar-style={style}
      data-pi-theme={theme ?? document.documentElement.dataset.piTheme ?? "dark"}
      data-p11-surface="P11-SIDE-10"
      role="tooltip"
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <p className="sb-bubble-title">{session.title}</p>
      {/* Design D §2.4 tier 3: full status sentence (from roomStatusLine); falls back to short label for non-idle sessions */}
      {session.statusLine || tone !== "idle" ? (
        <p className="sb-bubble-status" data-tone={tone}>
          <span className="sb-bubble-dot" aria-hidden />
          <span>{session.statusLine || session.status.label}</span>
        </p>
      ) : null}
      <div className="sb-bubble-meta">
        {session.repo ? <p className="sb-bubble-line"><BranchIcon /><span>{session.repo}</span></p> : null}
        {session.cwd ? <p className="sb-bubble-line"><FolderTinyIcon /><span>{session.cwd}</span></p> : null}
        {/* D-3: full timestamp line — same-title stored rows are told apart by it. */}
        {session.dateTimeLabel ? <p className="sb-bubble-sub"><ClockIcon /><span>{session.dateTimeLabel}</span></p> : null}
        {session.deviceName ? <p className="sb-bubble-sub"><MonitorIcon size={12} /><span>{session.deviceName}</span></p> : null}
      </div>
    </div>,
    container,
  )
}
