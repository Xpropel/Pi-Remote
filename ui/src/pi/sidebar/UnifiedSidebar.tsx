import { translate } from "@/i18n"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import "./tokens.css"
import "./sidebar.css"
import { SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN, type PiSidebarGroup, type PiSidebarProps, type PiSidebarSession } from "./types"
import { SidebarToolRow } from "./components/SidebarToolRow"
import { SidebarDeviceMenu } from "./components/SidebarDeviceMenu"
import { NewSessionPill } from "./components/NewSessionPill"
import { SidebarSections } from "./components/SidebarSections"
import { SidebarIdentity } from "./components/SidebarIdentity"
import { SidebarSearchOverlay } from "./components/SidebarSearchOverlay"
import { InboxIcon, SearchIcon, SendIcon } from "./components/icons"
import { t, tpl } from "../../i18n/index.ts"

const clampWidth = (width: number) => Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)))

/** Optional host view state (kept out of PiSidebarData: used only by desktop Cursor host) */
export interface UnifiedSidebarView {
  /** Archive view open (host-local state; clicking "Archive" again returns to workspace) */
  archiveView?: boolean
  /** Main pane is currently showing the inbox / awaiting-input view */
  inboxActive?: boolean
  /** Session row context menu content (right-click row / trailing ...); omit to disable menu */
  rowMenu?: (session: PiSidebarSession) => ReactNode
  /** Workspace header menu trigger and content (trailing ⋮); omit to disable menu */
  workspaceMenu?: (group: PiSidebarGroup) => ReactNode
  /** Static gallery mode target row id for open session menu: kept visible as menu anchor */
  menuTargetId?: string
  /** Shortcut display strings (used only in tooltips and trailing kbd hints) */
  shortcuts?: { newSession?: string; toggleSidebar?: string; settings?: string; search?: string }
  /** Persistent search bar at top of sidebar (replaces magnifying glass icon in tool row when enabled). */
  persistentSearch?: boolean
  /** Identity row "Display options" menu content (device filter / grouping / theme); omit to hide button */
  displayOptions?: ReactNode
  /** Static visual compare: Display options menu open (button styled active) */
  displayOptionsOpen?: boolean
}

/**
 * P11 unified desktop left sidebar (shared across three hosts, swapping only `data.style x theme` token sets):
 * tool row -> device picker (+menu) -> new session -> nav rows / section headers / workspace groups / session rows (hover pin/archive/... + hover card)
 * -> identity row; resizable 220-360 (double-click resets) / collapsible to 56px icon rail, persisted via host actions. Consumes only `--sb-*` colors.
 */
export function UnifiedSidebar({ data, actions, slots, className, onHoverSession, view }: PiSidebarProps & { view?: UnifiedSidebarView }) {
  const endResize = useRef<(() => void) | null>(null)
  const wasSearchOpen = useRef(data.search.open)
  const [dragging, setDragging] = useState(false)
  const collapsed = data.collapsed
  useLayoutEffect(() => () => endResize.current?.(), [collapsed])
  const newLabel = data.newSessionLabel ?? t("New session")
  const shortcuts = view?.shortcuts
  // a11y: restore focus to the search button after closing search.
  useEffect(() => {
    if (wasSearchOpen.current && !data.search.open) {
      const button = document.querySelector<HTMLButtonElement>(`[data-pi-sidebar] [aria-label="${translate("Search sessions")}"]`)
      button?.focus()
    }
    wasSearchOpen.current = data.search.open
  }, [data.search.open])
  const style = { "--sb-width": `${collapsed ? 56 : data.width}px` } as React.CSSProperties
  const onResizeStart = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0 || endResize.current) return
    event.preventDefault()
    const { clientX: startX, pointerId, currentTarget: target } = event
    const startWidth = data.width
    let width = startWidth
    target.setPointerCapture?.(pointerId)
    setDragging(true)
    const body = document.body.style
    const restore = { cursor: body.cursor, userSelect: body.userSelect }
    body.cursor = "col-resize"
    body.userSelect = "none"
    const controller = new AbortController()
    const { signal } = controller
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return
      const requested = clampWidth(startWidth + next.clientX - startX)
      if (width === requested) return
      width = requested
      actions.resize(width)
    }
    const finish = () => {
      controller.abort()
      endResize.current = null
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      body.cursor = restore.cursor
      body.userSelect = restore.userSelect
      setDragging(false)
    }
    const up = (next: PointerEvent) => {
      if (next.pointerId === pointerId) finish()
    }
    endResize.current = finish
    window.addEventListener("pointermove", move, { signal })
    window.addEventListener("pointerup", up, { signal })
    window.addEventListener("pointercancel", up, { signal })
    window.addEventListener("blur", finish, { signal })
    target.addEventListener("lostpointercapture", up, { signal })
  }
  const showInbox = typeof data.inboxCount === "number" && !!actions.openInbox
  const inboxCount = data.inboxCount ?? 0
  return (
    <aside
      className={className ? `sb-root ${className}` : "sb-root"}
      data-pi-sidebar=""
      data-pi-sidebar-style={data.style}
      data-pi-theme={data.theme}
      data-sb-collapsed={collapsed ? "" : undefined}
      style={style}
      aria-label={t("Session and workspace navigation")}
    >
      <SidebarToolRow
        collapsed={collapsed}
        hideSearch={view?.persistentSearch}
        collapseShortcut={shortcuts?.toggleSidebar}
        onCollapse={actions.toggleCollapse}
        onSearch={actions.openSearch}
        onBack={actions.back}
        onForward={actions.forward}
        endSlot={slots?.toolbarEnd}
      />
      {collapsed ? (
        <nav className="sb-rail" aria-label={t("Quick access")}>
          <button
            type="button"
            className="sb-iconbtn"
            aria-label={newLabel}
            title={shortcuts?.newSession ? tpl`${newLabel} (${shortcuts.newSession})` : newLabel}
            onClick={actions.newSession}
          >
            <SendIcon size={16} />
          </button>
          {showInbox ? (
            <button
              type="button"
              className="sb-iconbtn sb-rail-inbox"
              data-active={view?.inboxActive ? "" : undefined}
              aria-current={view?.inboxActive ? "page" : undefined}
              aria-label={inboxCount > 0 ? tpl`Pending (${inboxCount})` : t("Pending")}
              title={t("Pending")}
              onClick={() => actions.openInbox?.()}
            >
              <InboxIcon size={16} />
              {inboxCount > 0 ? <span className="sb-rail-badge" aria-hidden>{inboxCount > 9 ? "9+" : inboxCount}</span> : null}
            </button>
          ) : null}
        </nav>
      ) : (
        <div className="sb-body">
          {slots?.beforePlainRows}
          <SidebarDeviceMenu data={data} actions={actions} />
          {view?.persistentSearch ? (
            <button
              type="button"
              className="sb-searchbar"
              aria-label={t("Search sessions")}
              title={shortcuts?.search ? tpl`Search sessions (${shortcuts.search})` : t("Search sessions")}
              onClick={actions.openSearch}
            >
              <SearchIcon size={15} />
              <span className="sb-searchbar-text">{data.search.query || t("Search sessions…")}</span>
              {shortcuts?.search ? <kbd className="sb-kbd sb-searchbar-kbd">{shortcuts.search}</kbd> : null}
            </button>
          ) : null}
          <NewSessionPill label={newLabel} shortcut={shortcuts?.newSession} onClick={actions.newSession} />
          <div className="sb-scroll">
            <SidebarSections
              data={data}
              actions={actions}
              onHover={onHoverSession}
              archiveView={view?.archiveView}
              inboxActive={view?.inboxActive}
              rowMenu={view?.rowMenu}
              workspaceMenu={view?.workspaceMenu}
              menuTargetId={view?.menuTargetId}
            />
            {slots?.beforeGroups}
            {slots?.afterGroups}
          </div>
        </div>
      )}
      <SidebarIdentity
        serverName={data.serverName}
        serverUrl={data.serverUrl}
        online={data.online}
        settingsShortcut={shortcuts?.settings}
        onSettings={actions.openSettings}
        optionsMenu={view?.displayOptions}
        optionsPressed={view?.displayOptionsOpen}
      />
      <SidebarSearchOverlay data={data} actions={actions} />
      {collapsed ? null : (
        <span
          className="sb-resize"
          role="separator"
          tabIndex={0}
          aria-label={t("Adjust sidebar width (arrow keys; double-click to reset)")}
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={Math.round(data.width)}
          data-dragging={dragging ? "" : undefined}
          data-p11-surface="P11-SIDE-12"
          onPointerDown={onResizeStart}
          onDoubleClick={() => actions.resize(SIDEBAR_WIDTH_DEFAULT)}
          onKeyDown={(event) => {
            if (event.key === "Home" || event.key === "End") {
              event.preventDefault()
              actions.resize(event.key === "Home" ? SIDEBAR_WIDTH_MIN : SIDEBAR_WIDTH_MAX)
              return
            }
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            event.preventDefault()
            const step = event.shiftKey ? 32 : 8
            actions.resize(clampWidth(data.width + (event.key === "ArrowRight" ? step : -step)))
          }}
        />
      )}
    </aside>
  )
}
