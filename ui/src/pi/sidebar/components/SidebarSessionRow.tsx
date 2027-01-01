import type { RowPosition } from "./SessionRows.tsx"
import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from "react"
import { PiMenu } from "@/components/pi/shared/PiOverlay"
import { encBadgeLabelOf } from "../../../relay/devices.ts"
import { ArchiveIcon, MoreIcon, PinIcon, UnarchiveIcon } from "./icons"
import { SidebarHoverCard, type SidebarHoverAnchor } from "./SidebarHoverCard"
import type { PiSidebarSession, PiSidebarStyle, PiSidebarTheme } from "../types"
import { t } from "../../../i18n/index.ts"

/** Hover card: waits 400ms for pointer to settle; opens immediately when moving to another row within 600ms of viewing a card */
const HOVER_OPEN_MS = 400
const HOVER_WARM_MS = 600
let hoverWarmUntil = 0

/**
 * P11-SIDE-08/09/10: 30px row, left padding 34, status dot centered in folder icon column, title aligned with workspace name;
 * on hover / keyboard focus, trailing time swaps to pin · archive · ... (session menu); right-clicking the row opens the same session menu; hover card shows after delay.
 */
export function SidebarSessionRow({
  session,
  position,
  style,
  theme,
  selected,
  archiveView = false,
  menu,
  menuTarget = false,
  onOpen,
  onPin,
  onArchive,
  onHover,
}: {
  session: PiSidebarSession
  position?: RowPosition
  style: PiSidebarStyle
  theme?: PiSidebarTheme
  selected?: string
  /** Archive view: only "Unarchive" remains at row end */
  archiveView?: boolean
  /** Session menu content (called only when menu opens); omitted = no context menu or ... */
  menu?: () => ReactNode
  /** Static mode: this row is the target of the session menu (menu anchors beside it in gallery comparison) */
  menuTarget?: boolean
  onOpen: () => void
  onPin: () => void
  onArchive: () => void
  onHover?: (sessionKey: string | null) => void
}) {
  const [hover, setHover] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  // Mount menu content on first open (mounting on every row would recompute menu data on every roster update), then retain it so close animation finishes cleanly
  const [menuMounted, setMenuMounted] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const openTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const shown = useRef(false)
  const [anchor, setAnchor] = useState<SidebarHoverAnchor | null>(null)
  const isSelected = session.selected || selected === session.key
  const menuOpen = contextOpen || dropdownOpen
  const clearTimers = () => {
    if (openTimer.current) window.clearTimeout(openTimer.current)
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    openTimer.current = null
    closeTimer.current = null
  }
  const show = () => {
    clearTimers()
    const row = wrapRef.current?.getBoundingClientRect()
    const sidebar = wrapRef.current?.closest("[data-pi-sidebar]")?.getBoundingClientRect()
    if (row && sidebar) setAnchor({ rowTop: row.top, rowBottom: row.bottom, sidebarRight: sidebar.right })
    shown.current = true
    setHover(true)
  }
  const scheduleOpen = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = null
    if (shown.current || openTimer.current) return
    if (Date.now() < hoverWarmUntil) show()
    else openTimer.current = window.setTimeout(show, HOVER_OPEN_MS)
  }
  const hide = () => {
    clearTimers()
    if (shown.current) hoverWarmUntil = Date.now() + HOVER_WARM_MS
    shown.current = false
    setHover(false)
  }
  const scheduleClose = () => {
    if (openTimer.current) window.clearTimeout(openTimer.current)
    openTimer.current = null
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(hide, 120)
  }
  useEffect(() => {
    if (!hover) return
    const close = () => {
      hide()
      setAnchor(null)
    }
    window.addEventListener("scroll", close, true)
    window.addEventListener("resize", close)
    return () => {
      window.removeEventListener("scroll", close, true)
      window.removeEventListener("resize", close)
    }
  }, [hover])
  useEffect(() => () => {
    if (openTimer.current) window.clearTimeout(openTimer.current)
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
  }, [])
  // Show card only on keyboard focus; clicking a row with mouse also focuses the button, so suppress it then
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && event.target.matches(":focus-visible")) show()
  }
  // Phase 4 T-1: the badge names the plaintext reason when the relay derived
  // one; null keeps the row badge-free (relay never stated the enc state).
  const encBadge = encBadgeLabelOf(session.enc, session.encReason)
  const pinLabel = session.pinned ? t("Unpin") : t("Pin")
  const archiveLabel = archiveView ? t("Unarchive") : t("Archive")
  const row = (
    <div
      className="sb-row"
      data-row=""
      data-pi-row={session.id}
      data-context-target={menuTarget ? "" : undefined}
      data-menu-open={menuOpen ? "" : undefined}
      data-style={style}
      data-active={isSelected ? "" : undefined}
      data-tone={session.status.tone}
      data-p11-surface="P11-SIDE-08"
    >
      <button
        type="button"
        className="sb-row-main"
        data-pi-row-key={session.id}
        aria-current={isSelected ? "page" : undefined}
        onClick={onOpen}
        aria-label={session.dateTimeLabel ? `${session.title} · ${session.dateTimeLabel}` : session.title}
        aria-description={session.status.tone === "idle" ? undefined : session.status.label}
      >
        <span className="sb-marker" aria-hidden data-tone={session.status.tone} />
        <span className="sb-row-title">{session.title}</span>
        {encBadge ? <span className="sb-row-enc">{encBadge}</span> : null}
      </button>
      <span className="sb-row-right">
        <span className="sb-row-actions" data-p11-surface="P11-SIDE-09">
          {archiveView ? null : (
            <button type="button" className="sb-row-action" aria-label={pinLabel} title={pinLabel} onClick={onPin}>
              <PinIcon size={15} />
            </button>
          )}
          <button type="button" className="sb-row-action" data-action="archive" aria-label={archiveLabel} title={archiveLabel} onClick={onArchive}>
            {archiveView ? <UnarchiveIcon size={15} /> : <ArchiveIcon size={15} />}
          </button>
          {menu ? (
            <PiMenu
              kind="dropdown"
              side="bottom"
              align="end"
              open={dropdownOpen}
              onOpenChange={(next) => {
                setDropdownOpen(next)
                if (next) {
                  setMenuMounted(true)
                  hide()
                }
              }}
              trigger={
                <button type="button" className="sb-row-action" data-action="more" aria-label={t("More actions")} title={t("More actions")}>
                  <MoreIcon size={15} />
                </button>
              }
            >
              {menuMounted ? menu() : null}
            </PiMenu>
          ) : null}
        </span>
        {session.timeLabel ? <span className="sb-row-time" title={session.dateTimeLabel}>{session.timeLabel}</span> : null}
      </span>
    </div>
  )
  return (
    <div
      ref={wrapRef}
      {...position}
      className="sb-rowwrap"
      onMouseEnter={() => {
        scheduleOpen()
        onHover?.(session.key)
      }}
      onMouseLeave={() => {
        scheduleClose()
        onHover?.(null)
      }}
      onMouseDown={hide}
      onFocus={onFocus}
      onBlur={scheduleClose}
    >
      {menu ? (
        <PiMenu
          kind="context"
          onOpenChange={(next) => {
            setContextOpen(next)
            if (next) {
              setMenuMounted(true)
              hide()
            }
          }}
          trigger={row}
        >
          {menuMounted ? menu() : null}
        </PiMenu>
      ) : (
        row
      )}
      {hover && anchor && !menuOpen ? (
        <SidebarHoverCard session={session} style={style} theme={theme} anchor={anchor} onMouseEnter={scheduleOpen} onMouseLeave={scheduleClose} />
      ) : null}
    </div>
  )
}
