import { useEffect, useRef, useState, type ReactNode } from "react"
import { IconMore, IconTerminal } from "./icons"
import { MobileDrawerNav } from "./MobileDrawerNav"
import { MobileListHome } from "./MobileListHome"
import { MobileSearchPage } from "./MobileSearchPage"
import { MobileTopBar } from "./MobileTopBar"
import type { PiMobileNavProps } from "./types.ts"
import { t } from "../../i18n/index.ts"

/**
 * P11 shared mobile shell assembly (host integration point, MobileNavShell):
 * - Root carries data-pi-sidebar / data-pi-mobile / data-pi-sidebar-style / data-pi-theme so --sb-* tokens apply;
 * - list mode: page=list -> list home; page=session -> top bar (back to list) + children chat page;
 * - drawer mode: page=session -> top bar (drawer toggle) + children chat page + drawer; left-edge swipe opens, selection closes;
 * - Chat top bar title / device / pending count / session info / session menu are passed in by host from active session;
 * - Search is hosted by shell (data.search.open swaps to full-screen search in both modes; entry points: list top bar, drawer header); never touches relay directly.
 */
export function MobileNavShell({
  mode,
  data,
  actions,
  page,
  onOpenSession,
  onBackToList,
  drawerOpen,
  onDrawerOpenChange,
  sessionTitle,
  sessionSubtitle,
  sessionBadge,
  sessionAttentionCount,
  onSessionInfo,
  onSessionPane,
  onSessionMenu,
  onRowMenu,
  onRowRename,
  onRowDelete,
  archiveView,
  archivedCount,
  children,
}: PiMobileNavProps & { children?: ReactNode; sessionBadge?: ReactNode }) {
  const [innerDrawer, setInnerDrawer] = useState(false)
  const open = drawerOpen ?? innerDrawer
  const setOpen = (next: boolean) => {
    if (drawerOpen === undefined) setInnerDrawer(next)
    onDrawerOpenChange?.(next)
  }
  const edge = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  // A navigation or a mode change from a peer can unmount an open drawer
  // before its closing animation runs. Do not reopen it on the next chat.
  const canShowDrawer = mode === "drawer" && page === "session" && !data.search.open
  if (!canShowDrawer && innerDrawer) setInnerDrawer(false)
  useEffect(() => {
    if (!canShowDrawer) edge.current = null
  }, [canShowDrawer])
  const rootProps = {
    className: "pi-mobile pm-mobile-shell",
    "data-pi-sidebar": "",
    "data-pi-mobile": "",
    "data-pi-sidebar-style": data.style,
    "data-pi-theme": data.theme,
    "data-pi-mobile-mode": mode,
    "data-pi-mobile-surface": "P11-MOB-12",
  } as const
  if (data.search.open) {
    return (
      <div {...rootProps}>
        <MobileSearchPage mode={mode} data={data} actions={actions} page={page} onOpenSession={onOpenSession} onBackToList={onBackToList} />
      </div>
    )
  }
  if (page === "list") {
    return (
      <div {...rootProps}>
        <MobileListHome
          mode={mode}
          data={data}
          actions={actions}
          page={page}
          onOpenSession={onOpenSession}
          onBackToList={onBackToList}
          onRowMenu={onRowMenu}
          onRowRename={onRowRename}
          onRowDelete={onRowDelete}
          archiveView={archiveView}
          archivedCount={archivedCount}
        />
      </div>
    )
  }
  return (
    <div
      {...rootProps}
      onPointerDown={(event) => {
        edge.current = null
        if (mode !== "drawer" || open || !event.isPrimary || event.button !== 0 || event.clientX > 24) return
        edge.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
      }}
      onPointerMove={(event) => {
        const start = edge.current
        if (start && (start.pointerId !== event.pointerId || Math.abs(event.clientY - start.y) >= 40)) edge.current = null
      }}
      onPointerCancel={() => { edge.current = null }}
      onLostPointerCapture={() => { edge.current = null }}
      onPointerUp={(event) => {
        const start = edge.current
        edge.current = null
        if (!start || event.pointerId !== start.pointerId || open || mode !== "drawer") return
        if (event.clientX - start.x > 44 && Math.abs(event.clientY - start.y) < 40) setOpen(true)
      }}
    >
      <MobileTopBar
        variant="chat"
        title={sessionTitle || data.serverName}
        subtitle={sessionTitle ? sessionSubtitle : undefined}
        titleBadge={sessionTitle ? sessionBadge : undefined}
        attentionCount={sessionAttentionCount}
        onTitleClick={onSessionInfo}
        onOpenDrawer={mode === "drawer" ? () => setOpen(true) : undefined}
        onBack={mode === "list" ? onBackToList : undefined}
        actions={
          onSessionPane || onSessionMenu ? (
            <>
              {onSessionPane ? (
                <button
                  type="button"
                  className="pm-icon-btn"
                  data-cw-id="pi-phone-pane-trigger"
                  aria-label={t("Panels & tools")}
                  title={t("Open Shell / Changes / Files")}
                  aria-haspopup="dialog"
                  onClick={onSessionPane}
                >
                  <IconTerminal size={19} />
                </button>
              ) : null}
              {onSessionMenu ? (
                <button type="button" className="pm-icon-btn" aria-label={t("Session menu")} aria-haspopup="dialog" data-pi-session-more="" onClick={onSessionMenu}>
                  <IconMore size={20} />
                </button>
              ) : null}
            </>
          ) : null
        }
      />
      <div className="pm-session-host">{children ?? null}</div>
      {mode === "drawer" ? (
        <MobileDrawerNav
          mode={mode}
          data={data}
          actions={actions}
          page={page}
          open={open}
          onClose={() => setOpen(false)}
          onSearch={() => {
            setOpen(false)
            actions.openSearch()
          }}
          onOpenSession={onOpenSession}
          onBackToList={onBackToList}
          onRowMenu={onRowMenu}
          onRowRename={onRowRename}
          onRowDelete={onRowDelete}
          archiveView={archiveView}
        />
      ) : null}
    </div>
  )
}

/** Suggested alias from spec 7.1 (chat top bar + existing chat page composed by host) */
export const MobileSessionPage = MobileTopBar
