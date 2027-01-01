import { OlderSessions } from "../sidebar/components/OlderSessions"
import { SessionRows, type RowPosition } from "../sidebar/components/SessionRows"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { PI_SIDEBAR_COPY, type PiSidebarSession } from "../sidebar/types.ts"
import { usePiMotion } from "../hooks/useReducedMotion.ts"
import { MOBILE_GROUP_TONE_LABEL, mobileGroupToneOf, mobileSessionMarkerOf } from "./groupTone.ts"
import { IconArchive, IconChevronDown, IconCompose, IconFolder, IconInbox, IconMonitor, IconPin, IconSearch, IconSettings } from "./icons"
import { LongPressCard } from "./LongPressCard"
import { useMobileLayer } from "./layers"
import { MobileDeviceMenu } from "./MobileListHome"
import { useMobileDeviceMenu } from "./useMobileDeviceMenu"
import type { PiMobileNavProps } from "./types.ts"
import { t, tpl } from "../../i18n/index.ts"

/** Exit duration of the drawer closing phase; the enter in mobile.css
 * (.pm-drawer / .pm-drawer-mask) runs the same 240ms on --pi-ease-sheet. */
const DRAWER_CLOSE_MS = 240

/**
 * P11-MOB-02/03 drawer sidebar: width clamp(vw - 68, 288, 340), full height left-docked, scrim z20 < drawer z30.
 * Contents: header 54 (Pi-Remote + search) / device row 48 / new session 48 (left-aligned) / plain row 44 / section 26 / workspace 40 / session 48 / identity row 48 + safe area 30.
 * onSearch is supplied by shell: it closes the drawer immediately before opening search (search replaces whole page before drawer close animation finishes).
 */
export function MobileDrawerNav({
  mode,
  data,
  actions,
  open,
  onClose,
  onSearch,
  onOpenSession,
  onRowMenu,
  onRowRename,
  onRowDelete,
  archiveView = false,
}: PiMobileNavProps & { open: boolean; onClose: () => void; onSearch?: () => void }) {
  const [preview, setPreview] = useState<{ session: PiSidebarSession; rect: DOMRect | null } | null>(null)
  const openPreview = useCallback((session: PiSidebarSession, rect?: DOMRect) => {
    setPreview({ session, rect: rect ?? null })
  }, [])
  const asideRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const previousTop = useRef(0)
  const { sheetSlide } = usePiMotion()
  /*
   * Closing phase (anim audit B2b): a close request no longer unmounts the
   * drawer on the spot. The layer stays mounted while the phase is
   * "closing" (mobile.css plays the slide/fade out under [data-closing]),
   * and only when the phase ends is the parent's onClose reported and the
   * layer unmounted. It mirrors the PiSheet closing phase in PiOverlay.tsx,
   * including the reduced-motion gate: sheetSlide === false skips the phase
   * entirely, so closes are immediate in both directions.
   */
  const [phase, setPhase] = useState<"open" | "closing" | "closed">(open ? "open" : "closed")
  const interactive = phase === "open"
  const { wrapRef, triggerRef, closeIfOpen, activeDevice, online, open: menuOpen, toggle, dismiss, onTriggerKeyDown } = useMobileDeviceMenu(data, actions, interactive)
  const phaseRef = useRef(phase)
  const onCloseRef = useRef(onClose)
  const slideRef = useRef(sheetSlide)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
    slideRef.current = sheetSlide
  })
  const closeTimerRef = useRef<number | null>(null)
  const finishClose = useCallback(() => {
    closeTimerRef.current = null
    phaseRef.current = "closed"
    setPhase("closed")
    onCloseRef.current?.()
  }, [])
  const beginClose = useCallback(() => {
    if (phaseRef.current !== "open") return
    previousTop.current = scrollRef.current?.scrollTop ?? 0
    closeIfOpen()
    if (!slideRef.current) {
      finishClose()
      return
    }
    phaseRef.current = "closing"
    setPhase("closing")
    closeTimerRef.current = window.setTimeout(finishClose, DRAWER_CLOSE_MS)
  }, [closeIfOpen, finishClose])
  const beginCloseRef = useRef(beginClose)
  useMobileLayer(interactive, beginClose)
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!interactive || !scroll || !previousTop.current) return
    const top = previousTop.current
    queueMicrotask(() => {
      if (scroll === scrollRef.current) scroll.scrollTop = top
    })
  }, [interactive])
  useLayoutEffect(() => {
    beginCloseRef.current = beginClose
  })
  /*
   * Parent-driven changes ride the same phase machine: open=false is a
   * close request too (a no-op when the flip is the parent answering
   * finishClose, which already moved the phase past "open"), and open=true
   * (re)opens, cancelling a pending close.
   */
  useEffect(() => {
    if (open && phaseRef.current !== "open") {
      if (closeTimerRef.current != null) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      phaseRef.current = "open"
      setPhase("open")
    } else if (!open && phaseRef.current === "open") {
      beginClose()
    }
  }, [open, beginClose])
  useEffect(
    () => () => {
      if (closeTimerRef.current != null) clearTimeout(closeTimerRef.current)
    },
    [],
  )
  // a11y: trap focus inside + Tab loop + Esc dismiss with focus restore on open; scrim button handles backdrop click
  // (focus returns at close start, matching legacy behavior that cleans up the instant parent open turns false)
  useEffect(() => {
    if (!interactive) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = asideRef.current
    const focusables = () => [...(root?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])]
    focusables()[0]?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        beginCloseRef.current()
        return
      }
      if (event.key !== "Tab") return
      const items = focusables()
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
      previous?.focus?.()
    }
  }, [interactive])
  const pick = useCallback((sessionKey: string) => {
    onOpenSession(sessionKey)
    beginClose()
  }, [onOpenSession, beginClose])
  const menuKey = preview?.session.key
  const renderRow = useCallback((session: PiSidebarSession, position?: RowPosition) => (
    <DrawerSessionRow key={session.key} session={session} position={position}
      menuOpen={menuKey === session.key} onOpen={pick} onLongPress={openPreview} />
  ), [menuKey, pick, openPreview])
  if (phase === "closed") return null
  const pinnedGroup = data.groups.find((group) => group.kind === "pinned")
  const workspaceGroups = data.groups.filter((group) => group.kind !== "pinned" && group.kind !== "archive")
  const showInbox = typeof data.inboxCount === "number" && !!actions.openInbox
  const inboxCount = data.inboxCount ?? 0
  return (
    <div className="pm-drawer-layer" data-pi-mobile-mode={mode} data-pi-mobile-surface="P11-MOB-02" data-closing={phase === "closing" ? "" : undefined}>
      <button type="button" className="pm-drawer-mask" data-pi-mobile-drawer-close="" aria-label={t("Close sidebar")} onClick={beginClose} />
      <aside ref={asideRef} className="pm-drawer" role="dialog" aria-modal="true" aria-label={t("Sidebar")} data-pi-mobile-surface="P11-MOB-03">
        <div className="pm-drawer-head">
          <span className="pm-topbar-title">Pi-Remote</span>
          {onSearch ? (
            <button type="button" className="pm-icon-btn" aria-label={t("Search")} onClick={onSearch}>
              <IconSearch size={20} />
            </button>
          ) : null}
        </div>
        <div ref={scrollRef} className="pm-drawer-scroll">
          <div ref={wrapRef} className="pm-drawer-device-wrap">
            <button
              ref={triggerRef}
              type="button"
              className="pm-drawer-device"
              onKeyDown={onTriggerKeyDown}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label={tpl`Switch device: current ${activeDevice?.name ?? t("Local")}`}
              onClick={() => toggle(!menuOpen)}
            >
              <IconMonitor size={19} />
              <span className="pm-device-name">{activeDevice?.name ?? t("Local")}</span>
              <span className="pm-online-dot" data-online={online ? "" : undefined} aria-label={online ? t("Online") : t("Offline")} />
              <IconChevronDown size={15} className="pm-device-chevron" />
            </button>
            {menuOpen ? (
              <MobileDeviceMenu
                data={data}
                actions={actions}
                activeDeviceId={activeDevice?.id}
                menuClassName="pm-drawer-device-menu"
                onClose={dismiss}
                onLeave={beginClose}
              />
            ) : null}
          </div>
          <button type="button" className="pm-drawer-new" onClick={() => { actions.newSession(); beginClose() }}>
            <IconCompose size={18} />
            {data.newSessionLabel ?? t("New session")}
          </button>
          <nav className="pm-drawer-naive" aria-label={t("Sidebar navigation")}>
            {showInbox ? (
              <button
                type="button"
                className="pm-drawer-naive-row"
                aria-label={inboxCount > 0 ? tpl`Pending (${inboxCount})` : undefined}
                onClick={() => {
                  actions.openInbox?.()
                  beginClose()
                }}
              >
                <IconInbox size={17} />{t("Pending")}{inboxCount > 0 ? (
                  <span className="pm-nav-badge" aria-hidden>
                    {inboxCount > 99 ? "99+" : inboxCount}
                  </span>
                ) : null}
              </button>
            ) : null}
            <button
              type="button"
              className="pm-drawer-naive-row"
              data-active={archiveView ? "" : undefined}
              aria-pressed={archiveView}
              title={PI_SIDEBAR_COPY.archiveTitle}
              onClick={() => actions.togglePlainRow?.("archive")}
            >
              <IconArchive size={17} />{t("Archive")}</button>
            {(data.localPages ?? []).map((page) => (
              <button
                key={page.id}
                type="button"
                className="pm-drawer-naive-row"
                data-active={page.active ? "" : undefined}
                onClick={() => {
                  actions.selectLocalPage?.(page.id)
                  beginClose()
                }}
              >
                {page.icon ?? <IconFolder size={17} />}
                {page.label}
              </button>
            ))}
          </nav>
          {pinnedGroup && pinnedGroup.sessions.length > 0 ? (
            <section className="pm-drawer-section" aria-label={pinnedGroup.label}>
              <div className="pm-drawer-section-head">
                <IconPin size={14} />
                <span>{pinnedGroup.label}</span>
              </div>
              <SessionRows className="pm-drawer-sessions" sessions={pinnedGroup.sessions} render={renderRow} />
            </section>
          ) : null}
          <section className="pm-drawer-section" aria-label={archiveView ? t("Archived") : t("Workspace")}>
            <div className="pm-drawer-section-head">
              <span>{archiveView ? t("Archived") : t("Workspace")}</span>
              {archiveView ? (
                <button type="button" className="pm-section-action" onClick={() => actions.togglePlainRow?.("archive")}>{t("Back")}</button>
              ) : null}
            </div>
            {archiveView && workspaceGroups.length === 0 ? (
              <div className="pm-empty">
                <p className="pm-empty-title">{PI_SIDEBAR_COPY.archiveEmpty}</p>
                <p className="pm-empty-hint">{PI_SIDEBAR_COPY.archiveHint}</p>
              </div>
            ) : null}
            {workspaceGroups.map((group) => {
              const tone = group.collapsed ? mobileGroupToneOf(group) : "idle"
              return (
                <div className="pm-drawer-group" key={group.id}>
                  <button type="button" className="pm-drawer-workspace" aria-expanded={!group.collapsed} title={group.cwd || undefined} onClick={() => actions.toggleGroup(group.id)}>
                    <span className="pm-workspace-icon">
                      <IconFolder size={17} open={!group.collapsed} />
                    </span>
                    <span className="pm-workspace-name">{group.label}</span>
                    {tone !== "idle" ? <span className="pm-group-tone" data-tone={tone} role="img" aria-label={MOBILE_GROUP_TONE_LABEL[tone]} /> : null}
                  </button>
                  {!group.collapsed && group.sessions.length > 0 ? (
                    <SessionRows className="pm-drawer-sessions" sessions={group.sessions} render={renderRow} />
                  ) : null}
                  {/* D-3: rows past the per-group cap need a visible way in. */}
                  {!group.collapsed && actions.toggleExpanded && group.more != null && group.more > 0 ? (
                    <button type="button" className="pm-group-more" onClick={() => actions.toggleExpanded?.(group.id)}>{t("More ")}{group.more}
                    </button>
                  ) : null}
                  {!group.collapsed && actions.toggleExpanded && group.expanded ? (
                    <button type="button" className="pm-group-more" onClick={() => actions.toggleExpanded?.(group.id)}>{t("Collapse")}</button>
                  ) : null}
                </div>
              )
            })}
          </section>
          <OlderSessions data={data} actions={actions} />
          <div className="pm-drawer-gap" aria-hidden />
        </div>
        <div className="pm-drawer-identity">
          <span className="pm-identity-tile" aria-hidden>
            <IconMonitor size={14} />
          </span>
          <span className="pm-identity-text" title={data.serverUrl ?? data.serverName}>
            <span className="pm-identity-name">{data.serverName || "Pi-Remote"}</span>
          </span>
          <button type="button" className="pm-icon-btn" aria-label={t("Settings")} onClick={() => { actions.openSettings(); beginClose() }}>
            <IconSettings size={20} />
          </button>
        </div>
        <div className="pm-safe-bottom" aria-hidden />
      </aside>
      {preview ? (
        <LongPressCard
          session={preview.session}
          anchorRect={preview.rect}
          onPin={actions.togglePin}
          onArchive={actions.toggleArchive}
          onRename={
            onRowRename
              ? () => {
                  onRowRename(preview.session)
                  beginClose()
                }
              : undefined
          }
          onMore={
            onRowMenu
              ? () => {
                  onRowMenu(preview.session)
                  beginClose()
                }
              : undefined
          }
          onDelete={
            onRowDelete
              ? () => {
                  onRowDelete(preview.session)
                  beginClose()
                }
              : undefined
          }
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  )
}

/** Touch long-press threshold for drawer rows; matches the list rows
 * (SwipeRow LONG_PRESS_MS) so both mobile shells answer a hold the same way. */
const DRAWER_LONG_PRESS_MS = 480
/** A hold that travels further than this is a drawer scroll, not a long-press. */
const DRAWER_LONG_PRESS_SLOP = 10

function DrawerSessionRow({
  session,
  position,
  menuOpen,
  onOpen,
  onLongPress,
}: {
  session: PiSidebarSession
  position?: RowPosition
  menuOpen: boolean
  onOpen: (sessionKey: string) => void
  onLongPress: (session: PiSidebarSession, rect?: DOMRect) => void
}) {
  /*
   * Touch long-press: before this, the row only answered contextmenu and
   * Shift+F10, so a touch user had no way to reach the action card in
   * drawer mode (verified on the live rig: a 1.3s touch hold produced no
   * card and no contextmenu). The timer mirrors the list-row behaviour:
   * touch/pen only (the mouse keeps the contextmenu path), movement past
   * the slop cancels (drawer scroll), and the click the browser fires on
   * release is swallowed so the session does not also open.
   */
  const timerRef = useRef<number | null>(null)
  const originRef = useRef<{ x: number; y: number } | null>(null)
  const suppressClickRef = useRef(false)
  const { marker, label } = mobileSessionMarkerOf(session)
  const clearTimer = () => {
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
    timerRef.current = null
    originRef.current = null
  }
  useEffect(() => clearTimer, [])
  return (
    <div {...position} className="pm-drawer-session">
      <button
        type="button"
        className="pm-drawer-session-btn"
        data-pi-row-key={session.id}
        data-selected={session.selected ? "" : undefined}
        data-menu-open={menuOpen ? "" : undefined}
        aria-haspopup="dialog"
        aria-current={session.selected ? "page" : undefined}
        aria-keyshortcuts="Shift+F10"
        aria-description={label}
        aria-label={tpl`${session.title}${session.dateTimeLabel ? ` · ${session.dateTimeLabel}` : ""} (long-press or press Shift+F10 to open the action card)`}
        onClick={() => onOpen(session.key)}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return
          suppressClickRef.current = false
          if (event.detail === 0) return // Keyboard or assistive activation
          event.preventDefault()
          event.stopPropagation()
        }}
        onPointerDown={(event) => {
          clearTimer()
          suppressClickRef.current = false
          if (event.pointerType === "mouse" || !event.isPrimary || event.button !== 0) return
          originRef.current = { x: event.clientX, y: event.clientY }
          const rect = event.currentTarget.getBoundingClientRect()
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null
            originRef.current = null
            suppressClickRef.current = true
            onLongPress(session, rect)
          }, DRAWER_LONG_PRESS_MS)
        }}
        onPointerMove={(event) => {
          const origin = originRef.current
          if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > DRAWER_LONG_PRESS_SLOP) clearTimer()
        }}
        onPointerUp={clearTimer}
        onPointerCancel={clearTimer}
        onPointerLeave={clearTimer}
        onContextMenu={(event) => {
          event.preventDefault()
          // A platform contextmenu delivered after our own timer fired
          // (Android long-press) must not reopen the card a second time.
          if (suppressClickRef.current) return
          clearTimer()
          onLongPress(session, event.currentTarget.getBoundingClientRect())
        }}
        onKeyDown={(event) => {
          if (event.key === "F10" && event.shiftKey) {
            event.preventDefault()
            onLongPress(session, event.currentTarget.getBoundingClientRect())
          }
        }}
      >
        <span className="pm-drawer-slot" aria-hidden>
          <span className="pm-row-dot" data-marker={marker}>
            <span className="pm-dot-core" />
          </span>
        </span>
        <span className="pm-drawer-session-title">{session.title}</span>
        {session.timeLabel ? <span className="pm-drawer-session-time" title={session.dateTimeLabel}>{session.timeLabel}</span> : null}
      </button>
    </div>
  )
}

/** Suggested alias from spec 7.1 */
export const DrawerNav = MobileDrawerNav
