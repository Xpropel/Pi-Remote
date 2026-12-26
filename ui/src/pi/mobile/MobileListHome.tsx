import { SessionRows } from "../sidebar/components/SessionRows.tsx"
import { OlderSessions } from "../sidebar/components/OlderSessions"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { hapticImpact, hapticSelection } from "@/platform/haptics"
import { PI_SIDEBAR_COPY, type PiSidebarActions, type PiSidebarData, type PiSidebarGroup, type PiSidebarSession } from "../sidebar/types.ts"
import { MOBILE_GROUP_TONE_LABEL, mobileGroupToneOf } from "./groupTone.ts"
import { IconArchive, IconChevronRight, IconCompose, IconFolder, IconGrid, IconHome, IconInbox, IconMonitor, IconPin, IconSearch, IconSettings } from "./icons"
import { LongPressCard } from "./LongPressCard"
import { MobileTopBar } from "./MobileTopBar"
import { SwipeRow } from "./SwipeRow"
import type { PiMobileNavProps } from "./types.ts"
import { t, tpl } from "../../i18n/index.ts"

function IconPlus() {
  return (
    <svg width={17} height={17} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

/** Mobile device switcher state and outside/Escape dismissal (returns focus to trigger). */
export function useMobileDeviceMenu(
  data: Pick<PiSidebarData, "devices" | "selectedDeviceId" | "deviceMenuOpen" | "online">,
  actions: Pick<PiSidebarActions, "toggleDeviceMenu">,
  enabled = true,
) {
  const [internalOpen, setInternalOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const activeDevice = data.devices.find((device) => device.id === data.selectedDeviceId) ?? data.devices.find((device) => device.current) ?? data.devices[0]
  const online = Boolean(data.online) && Boolean(activeDevice?.online ?? true)
  const open = data.deviceMenuOpen ?? internalOpen
  const toggle = (next: boolean) => {
    if (data.deviceMenuOpen === undefined) setInternalOpen(next)
    actions.toggleDeviceMenu?.(next)
  }
  const toggleRef = useRef(toggle)
  const openRef = useRef(open)
  useLayoutEffect(() => {
    toggleRef.current = toggle
    openRef.current = open
  })
  const closeIfOpen = useCallback(() => {
    if (openRef.current) toggleRef.current(false)
  }, [])
  useEffect(() => {
    if (!enabled || !open) return
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target)) return
      toggleRef.current(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      toggleRef.current(false)
      triggerRef.current?.focus()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("mousedown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("mousedown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }, [enabled, open])
  return { wrapRef, triggerRef, activeDevice, online, open, toggle, closeIfOpen }
}

/** Mobile device dropdown menu (shared by list home and drawer): device radio list + separator + "Device hub... / Add device..." primary actions. */
export function MobileDeviceMenu({
  data,
  actions,
  activeDeviceId,
  menuClassName,
  onClose,
  onLeave,
}: {
  data: Pick<PiSidebarData, "devices" | "online">
  actions: Pick<PiSidebarActions, "selectDevice" | "openDeviceHub" | "addDevice">
  activeDeviceId: string | undefined
  menuClassName?: string
  onClose: () => void
  onLeave?: () => void
}) {
  return (
    <div className={menuClassName ? `pm-device-menu ${menuClassName}` : "pm-device-menu"} role="menu" aria-label={t("Select device")}>
      {data.devices.map((device) => {
        const rowOnline = Boolean(data.online) && Boolean(device.online)
        return (
          <button
            key={device.id}
            type="button"
            role="menuitemradio"
            aria-checked={device.id === activeDeviceId}
            className="pm-device-menu-row"
            data-active={device.id === activeDeviceId ? "" : undefined}
            onClick={() => {
              actions.selectDevice(device.id)
              onClose()
            }}
          >
            <IconMonitor size={17} />
            <span className="pm-device-name">{device.name}</span>
            <span className="pm-device-state">{device.statusLabel ?? (rowOnline ? t("Online") : t("Offline"))}</span>
          </button>
        )
      })}
      {data.devices.length > 0 && (actions.openDeviceHub || actions.addDevice) ? <div className="pm-device-menu-sep" role="separator" /> : null}
      {actions.openDeviceHub ? (
        <button
          type="button"
          role="menuitem"
          className="pm-device-menu-row pm-device-menu-act"
          onClick={() => {
            actions.openDeviceHub?.()
            onClose()
            onLeave?.()
          }}
        >
          <IconMonitor size={17} />
          <span className="pm-device-name">{t("Device Center…")}</span>
        </button>
      ) : null}
      {actions.addDevice ? (
        <button
          type="button"
          role="menuitem"
          className="pm-device-menu-row pm-device-menu-act"
          onClick={() => {
            actions.addDevice?.()
            onClose()
            onLeave?.()
          }}
        >
          <IconPlus />
          <span className="pm-device-name">{t("Add device…")}</span>
        </button>
      ) : null}
    </div>
  )
}

/**
 * P11-MOB-04/05/06/07 list-style home (default): 54 top bar + 48 device switcher + 46 new session + 60 two-line group/session rows
 * + 148 swipe + long-press card + 30 bottom safe strip. All data/actions come from arch PiSidebarData/Actions.
 * Pending-reply rows appear above groups; archive entry (when local archives exist) appears below and swaps to archive view inline.
 */
export function MobileListHome({
  mode,
  data,
  actions,
  onOpenSession,
  onRowMenu,
  onRowRename,
  onRowDelete,
  archiveView = false,
  archivedCount = 0,
}: PiMobileNavProps) {
  const [preview, setPreview] = useState<{ session: PiSidebarSession; rect: DOMRect | null } | null>(null)
  const openPreview = useCallback((session: PiSidebarSession, rect?: DOMRect) => {
    setPreview({ session, rect: rect ?? null })
  }, [])
  const [showFolders, setShowFolders] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dev = useMobileDeviceMenu(data, actions)
  const groups = useMemo(() => data.groups.filter((group) => group.kind !== "archive"), [data.groups])
  const visibleCount = useMemo(() => groups.reduce((count, group) => count + group.count, 0), [groups])
  // Flat recent conversations list (ChatGPT mobile style): deduplicated, pinned first, newest eventAt first.
  const recentSessions = useMemo(() => {
    const seen = new Set<string>()
    const pinnedRows: PiSidebarSession[] = []
    const regularRows: PiSidebarSession[] = []
    for (const group of groups) {
      for (const session of group.sessions) {
        if (session.archived || seen.has(session.key)) continue
        seen.add(session.key)
        if (session.pinned) pinnedRows.push(session)
        else regularRows.push(session)
      }
    }
    const byRecent = (a: PiSidebarSession, b: PiSidebarSession) => (b.eventAt ?? 0) - (a.eventAt ?? 0)
    return [...pinnedRows.sort(byRecent), ...regularRows.sort(byRecent)]
  }, [groups])
  const inboxCount = data.inboxCount ?? 0
  const activeDeviceName = dev.activeDevice?.name ?? t("Local")
  return (
    <div
      className="pm-list-page"
      data-pi-mobile-mode={mode}
      data-pi-mobile-surface="P11-MOB-04"
      data-home-view={archiveView ? "archive" : showFolders ? "folders" : "chats"}
    >
      {archiveView ? (
        <MobileTopBar variant="page" title={t("Archived")} onBack={() => actions.openArchiveView?.()} />
      ) : null}
      <div className="pm-list-body">
        <div ref={scrollRef} className="pm-home-scroll pm-home-scroll-ambient">
          {!archiveView ? (
            <nav className="pm-home-nav" aria-label={t("Home")}>
              <button
                type="button"
                className="pm-home-nav-row"
                data-active={!showFolders ? "" : undefined}
                onClick={() => {
                  hapticSelection()
                  setShowFolders(false)
                  scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })
                }}
              >
                <IconHome size={25} className="pm-home-nav-icon" />
                <span className="pm-home-nav-label">{t("Home")}</span>
              </button>
              <div ref={dev.wrapRef} className="pm-device-strip-wrap" data-pi-mobile-surface="P11-MOB-05">
                <button
                  ref={dev.triggerRef}
                  type="button"
                  className="pm-home-nav-row pm-device-strip"
                  aria-expanded={dev.open}
                  aria-haspopup="menu"
                  aria-label={tpl`Switch device: current ${activeDeviceName}`}
                  onClick={() => {
                    hapticSelection()
                    dev.toggle(!dev.open)
                  }}
                >
                  <IconMonitor size={25} className="pm-home-nav-icon" />
                  <span className="pm-home-nav-label pm-device-name">{activeDeviceName}</span>
                  <span className="pm-online-dot" data-online={dev.online ? "" : undefined} aria-label={dev.online ? t("Online") : t("Offline")} />
                </button>
                {dev.open ? <MobileDeviceMenu data={data} actions={actions} activeDeviceId={dev.activeDevice?.id} onClose={() => dev.toggle(false)} /> : null}
              </div>
              {data.inboxCount !== undefined && actions.openInbox && (
                <button
                  type="button"
                  className="pm-home-nav-row"
                  aria-label={inboxCount > 0 ? tpl`Pending (${inboxCount})` : undefined}
                  onClick={() => { hapticSelection(); actions.openInbox?.() }}
                >
                  <IconInbox size={25} className="pm-home-nav-icon" />
                  <span className="pm-home-nav-label">{t("Pending")}</span>
                  {inboxCount > 0 && <span aria-hidden className="pm-nav-badge">{inboxCount > 99 ? "99+" : inboxCount}</span>}
                </button>
              )}
              <button
                type="button"
                className="pm-home-nav-row"
                data-active={showFolders ? "" : undefined}
                aria-expanded={showFolders}
                onClick={() => {
                  hapticSelection()
                  setShowFolders((prev) => !prev)
                }}
              >
                <IconGrid size={25} className="pm-home-nav-icon" />
                <span className="pm-home-nav-label">{t("More")}</span>
              </button>
            </nav>
          ) : null}

          {archiveView ? (
            groups.length === 0 ? (
              <div className="pm-empty">
                <p className="pm-empty-title">{PI_SIDEBAR_COPY.archiveEmpty}</p>
                <p className="pm-empty-hint">{PI_SIDEBAR_COPY.archiveHint}</p>
              </div>
            ) : (
              groups.map((group) => (
                <ListGroup key={group.id} group={group} actions={actions} onOpen={onOpenSession} activeMenuKey={preview?.session.key ?? null} onLongPress={openPreview} />
              ))
            )
          ) : showFolders ? (
            <div className="pm-home-folders">
              {!data.groups.length && !data.sessionPage?.error ? <p className="pm-home-note">{visibleCount === 0 && !data.sessionPage?.loading ? t("No sessions yet") : t("Loading sessions…")}</p> : null}
              {groups.map((group) => (
                <ListGroup key={group.id} group={group} actions={actions} onOpen={onOpenSession} activeMenuKey={preview?.session.key ?? null} onLongPress={openPreview} />
              ))}
              {archivedCount > 0 && actions.openArchiveView ? (
                <button type="button" className="pm-nav-row pm-nav-row-quiet" title={PI_SIDEBAR_COPY.archiveTitle} onClick={() => actions.openArchiveView?.()}>
                  <IconArchive size={17} />
                  <span className="pm-nav-row-label">{t("Archive")}</span>
                  <span className="pm-nav-row-meta">{archivedCount}</span>
                  <IconChevronRight size={15} className="pm-nav-row-chevron" />
                </button>
              ) : null}
            </div>
          ) : (
            <section className="pm-chats-section" aria-label={t("Chats")}>
              <h2 className="pm-chats-heading">{t("Chats")}</h2>
              {recentSessions.length === 0 ? (
                !data.sessionPage?.error ? (
                  <p className="pm-home-note pm-chats-empty">{data.sessionPage?.loading ? t("Loading sessions…") : t("No sessions yet")}</p>
                ) : null
              ) : (
                <SessionRows className="pm-chats-list" sessions={recentSessions}
                  render={(session, position) => (
                    <SwipeRow
                      key={session.key}
                      session={session}
                      position={position}
                      minimal
                      menuOpen={preview?.session.key === session.key}
                      onOpen={onOpenSession}
                      onLongPress={openPreview}
                    />
                  )} />
              )}
            </section>
          )}
          <OlderSessions data={data} actions={actions} />
          <div className="pm-home-dock-spacer" aria-hidden />
        </div>

        <div className="pm-home-dock">
          <button
            type="button"
            className="pm-new-pill"
            data-pi-mobile-surface="P11-MOB-06"
            aria-label={data.newSessionLabel ?? t("New session")}
            onClick={() => {
              hapticImpact("light")
              actions.newSession()
            }}
          >
            <IconCompose size={20} />
            <span>{t("New")}</span>
          </button>
          <div className="pm-dock-capsule" role="group">
            <button
              type="button"
              className="pm-dock-icon-btn"
              aria-label={t("Search")}
              onClick={() => {
                hapticSelection()
                actions.openSearch()
              }}
            >
              <IconSearch size={22} />
            </button>
            <button
              type="button"
              className="pm-dock-icon-btn"
              aria-label={t("Settings")}
              onClick={() => {
                hapticSelection()
                actions.openSettings()
              }}
            >
              <IconSettings size={22} />
            </button>
          </div>
        </div>
      </div>
      {preview ? (
        <LongPressCard
          session={preview.session}
          anchorRect={preview.rect}
          onPin={actions.togglePin}
          onArchive={actions.toggleArchive}
          onRename={onRowRename ? () => onRowRename(preview.session) : undefined}
          onMore={onRowMenu ? () => onRowMenu(preview.session) : undefined}
          onDelete={onRowDelete ? () => onRowDelete(preview.session) : undefined}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  )
}

function ListGroup({
  group,
  actions,
  onOpen,
  activeMenuKey,
  onLongPress,
}: {
  group: PiSidebarGroup
  actions: PiMobileNavProps["actions"]
  onOpen: (sessionKey: string) => void
  activeMenuKey: string | null
  onLongPress: (session: PiSidebarSession, rect?: DOMRect) => void
}) {
  const pinned = group.kind === "pinned"
  const collapsed = !pinned && group.collapsed
  const empty = !pinned && group.count === 0 && group.sessions.length === 0
  const tone = collapsed ? mobileGroupToneOf(group) : "idle"
  return (
    <section className="pm-group" data-pi-mobile-surface="P11-MOB-07" data-kind={group.kind} data-empty={empty ? "" : undefined}>
      {pinned ? (
        <div className="pm-group-head pm-group-static">
          <IconPin size={16} />
          <span className="pm-group-name">{group.label}</span>
        </div>
      ) : (
        <button type="button" className="pm-group-head pm-group-toggle" aria-expanded={!collapsed} title={group.cwd || undefined} onClick={() => actions.toggleGroup(group.id)}>
          <IconFolder size={16} open={!collapsed} />
          <span className="pm-group-name">{group.label}</span>
          {tone !== "idle" ? <span className="pm-group-tone" data-tone={tone} role="img" aria-label={MOBILE_GROUP_TONE_LABEL[tone]} /> : null}
        </button>
      )}
      {!collapsed
        ? <SessionRows className="pm-group-sessions" sessions={group.sessions} render={(session, position) => (
            <SwipeRow
              key={session.key}
              session={session}
              position={position}
              menuOpen={activeMenuKey === session.key}
              onOpen={onOpen}
              onLongPress={onLongPress}
            />
          )} />
        : null}
      {/* D-3: rows past the per-group cap need a visible way in on mobile too. */}
      {!collapsed && actions.toggleExpanded && group.more != null && group.more > 0 ? (
        <button type="button" className="pm-group-more" onClick={() => actions.toggleExpanded?.(group.id)}>{t("More ")}{group.more}
        </button>
      ) : null}
      {!collapsed && actions.toggleExpanded && group.expanded ? (
        <button type="button" className="pm-group-more" onClick={() => actions.toggleExpanded?.(group.id)}>{t("Collapse")}</button>
      ) : null}
    </section>
  )
}

/** Alias recommended by spec 7.1. */
export const ListHome = MobileListHome
