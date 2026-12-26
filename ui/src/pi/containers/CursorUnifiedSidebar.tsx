/**
 * Cursor host -> P11 unified sidebar adapter (B2 wrap-up; arch integration):
 * relay -> PiSidebarData/Actions; width/collapse go through PiPrefs (272 / 220-360 / 56), pin/archive/folder collapse go through arch storage;
 * visuals are rendered by UnifiedSidebar using the six style="cursor" x data-pi-theme --sb-* palettes. Legacy PiSidebar stays only for mobile list / static views.
 */
import { useEffect, useMemo, useState } from "react"
import { MenuItem, MenuSeparator, MenuSurface } from "@/components/kit"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { PiButton, PiDialog, PiMenu, usePiMenuSurface, usePiStatic } from "@/components/pi/shared"
import type { PiTheme } from "@/components/pi/shared/viewport"
import {
  clampSidebarWidth,
  fullTimeLabel,
  relativeTimeLabel,
  sidebarDeviceRows,
  sidebarGroupsWithOverlay,
  sidebarIdentityNameOf,
  sidebarSessionKeyOf,
  sidebarStatusOf,
  storedTimeLabel,
  sidebarWorkspaceGroupId,
  sidebarWorkspaceLabel,
  UnifiedSidebar,
  useSidebarLocalState,
  type PiSidebarActions,
  type PiSidebarData,
  type PiSidebarDevice,
  type PiSidebarGroup,
  type PiSidebarSession,
} from "@/pi/sidebar"
import { MoreVerticalIcon } from "@/pi/sidebar/components/icons"
import { presetNewSession, resetNewSessionSelection } from "./NewSessionContainer"
import { useNow } from "@/pi/hooks/useNow"
import { useOlderSessionSearch } from "@/pi/hooks/useOlderSessionSearch"
import { sidebarSearchSessionsOf } from "@/pi/model/sidebarSearch"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { bodySearchNoteOf, openBodySearchHit, useBodySearch } from "@/pi/hooks/useBodySearch"
import type { SidebarDrawerControl } from "@/pi/hooks/useSidebarDrawer"
import { paletteBodyHitsOf } from "@/pi/model/palette"
import { effectiveSidebarArchivesOf, filterSessionsByRetention } from "@/pi/model/settingsHost"
import { sessionStatusLineOf, sidebarDataOf, sidebarRowForKey, openSessionRow } from "@/pi/model/sidebarSource"
import { sidebarGroups, sidebarLimits } from "@/pi/model/sidebarGroups"
import { PI_SHORTCUT_KEYS, piPlatformOf } from "@/pi/model/shortcuts"
import { searchSessions } from "@/shell/searchModel"
import { DisplayOptionsContainer } from "./DisplayOptionsContainer"
import { A_SESSION_MENU, SessionRowMenu } from "./SessionMenuContainer"
import { PI_UI_IDS, type PiContainerProps } from "./types"
import { translate as __piT, tpl } from "../../i18n/index.ts"

const TICK_MS = 30_000
const RENAME_FIELD_CLASS =
  "h-(--cw-pi-field-h) w-full min-w-0 rounded-(--cw-radius-input) border border-solid border-(--cw-border-strong) bg-(--cw-surface) px-2.5 text-(length:--cw-text-md) text-(--cw-text) outline-none focus-visible:border-(--cw-pi-field-focus-border)"

function WorkspaceMenuSurface({
  group,
  onNewSession,
  onRename,
  onResetName,
  onCopyCwd,
}: {
  group: PiSidebarGroup
  onNewSession: (group: PiSidebarGroup) => void
  onRename: (group: PiSidebarGroup) => void
  onResetName: (group: PiSidebarGroup) => void
  onCopyCwd: (group: PiSidebarGroup) => void
}) {
  const surface = usePiMenuSurface()
  return (
    <MenuSurface {...surface} aria-label={tpl`${group.label} workspace actions`} elevation="menu" className="w-[184px]">
      <MenuItem onSelect={() => onNewSession(group)}>{__piT("New session in this directory")}</MenuItem>
      <MenuItem onSelect={() => onRename(group)}>{__piT("Rename workspace…")}</MenuItem>
      {group.customLabel ? <MenuItem onSelect={() => onResetName(group)}>{__piT("Restore default name")}</MenuItem> : null}
      {group.cwd ? (
        <>
          <MenuSeparator />
          <MenuItem onSelect={() => onCopyCwd(group)}>{__piT("Copy directory path")}</MenuItem>
        </>
      ) : null}
    </MenuSurface>
  )
}

/** Fallback when host doesn't pass theme: read <html data-pi-theme> (written in layout effect, so prefer host prop) */
function themeOf(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.dataset.piTheme === "light" ? "light" : "dark"
}

function formatShortcutLabel(keys: readonly string[] | undefined, fallback: string): string {
  if (!keys || keys.length === 0) return fallback
  let out = ""
  for (const raw of keys) {
    const token = raw.trim()
    if (!token) continue
    if (!out) {
      out = token
    } else {
      const prevWord = /[A-Za-z0-9]$/.test(out)
      const nextWord = token.length > 1
      out += prevWord || nextWord ? `+${token}` : token
    }
  }
  return out || fallback
}

export function CursorUnifiedSidebar({ p, theme, drawer }: { p: PiContainerProps; theme?: PiTheme; drawer?: SidebarDrawerControl }) {
  const { relay, ui, act } = p
  // Tablet tier: rail / expanded follows the drawer only; never read or write desktop sidebarCollapsed pref
  const collapsed = drawer ? !drawer.open : ui.prefs.sidebarCollapsed
  const now = useNow(TICK_MS)
  const isStatic = usePiStatic()
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [renameGroup, setRenameGroup] = useState<PiSidebarGroup | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  // Archive view is just the sidebar's own local list toggle (local archives), not a route
  const [archiveView, setArchiveView] = useState(false)
  // Row targeted by the static-mode (#/live visual comparison) session menu: expand its group and anchor the menu on that row
  const menuTargetId = isStatic && ui.menu?.id === A_SESSION_MENU ? ui.menu.arg : undefined
  const resolvedTheme = theme ?? themeOf()
  const account = relay.serverName || "local"
  const deviceId = relay.selectedDeviceId ?? ""
  const localStore = useSidebarLocalState(account, deviceId, relay.sidebarOwner)
  const scopeState = localStore.scopeState
  const settingsPrefs = usePiSettingsPrefs()
  // Body search (A-3): search message bodies on the selected device while sidebar search is open; hits feed data.search.body
  const bodySearch = useBodySearch(relay, ui.search ?? "", ui.search != null)
  const older = useOlderSessionSearch(relay, ui.search)

  const data = useMemo<PiSidebarData>(() => {
    const base = sidebarDataOf({
      devices: relay.devices,
      rooms: relay.rooms,
      sessionsByDevice: older.sessionsByDevice,
      roomId: relay.roomId,
      dialogs: relay.dialogs,
      uiPrompt: relay.uiPrompt,
      turnEnd: relay.turnEnd,
      roomTurnEnds: relay.roomTurnEnds,
      inbox: relay.inbox,
      selectedDevice: relay.selectedDevice,
    })
    const sessions = filterSessionsByRetention(base.sessions, settingsPrefs.retention, now, relay.roomId)
    const effectiveArchives = effectiveSidebarArchivesOf({
      restored: scopeState.restored,
      manualArchives: scopeState.archives,
      autoArchive: settingsPrefs.autoArchive,
      now,
      sessions: sessions
        .filter((s) => !relay.selectedDeviceId || !s.deviceId || s.deviceId === relay.selectedDeviceId)
        .map((s) => ({
          key: sidebarSessionKeyOf(s.deviceId ?? deviceId, s.id),
          updatedAt: s.updatedAt,
          active: s.id === relay.roomId,
          online: s.online,
        })),
      pins: scopeState.pins,
    })
    const effectiveArchiveSet = new Set(effectiveArchives)
    const devices: PiSidebarDevice[] = sidebarDeviceRows(
      base.devices.map((d) => ({ id: d.id, name: d.name, online: d.online, platform: d.platform, current: d.id === relay.selectedDeviceId })),
      relay.selectedDeviceId ?? null,
    )
    const sessionIds = new Map(sessions.map((s) => [sidebarSessionKeyOf(s.deviceId, s.id), s]))
    // Design D section 2.2: inputs for single-line live status (roomStatusLine) -- rooms indexed by id, unread turn ends by roomId
    const roomById = new Map(relay.rooms.map((r) => [r.id, r]))
    const turnEndByRoom = new Map(relay.roomTurnEnds.map((t) => [t.roomId, t]))
    // Don't cap rows while searching so sessions folded behind "More N" stay searchable
    const sessionPage = relay.sessionPages[deviceId]
    const limits = sidebarLimits(sessionPage, ui.search != null || archiveView)
    // The sidebar belongs to the selected device: only its folders are
    // listed, and group headers drop the device-name prefix (the device
    // is already named at the top of the sidebar). No selection yet ->
    // no filter, so every device shows until one is picked.
    const legacy = sidebarGroups(sessions, base.devices, base.attention, { grouping: ui.prefs.grouping, expanded: ui.expanded, filter: relay.selectedDeviceId ?? null, ...limits })
    const groups: PiSidebarGroup[] = legacy.groups.map((group) => {
      const cwd = group.cwd ?? ""
      const isFlat = group.flat === true
      const defaultLabel = isFlat ? "" : group.label || sidebarWorkspaceLabel(cwd)
      const customName = !isFlat ? localStore.workspaceName(group.key) : undefined
      // Expand all groups in archive view (typically short); also expand the group containing the static menu target row
      const collapsed = !isFlat && !archiveView && scopeState.folders[group.key] !== false && !group.rows.some((row) => row.id === menuTargetId)
      const sessions: PiSidebarSession[] = group.rows.map((row) => {
        const devId = row.deviceId ?? deviceId
        const key = sidebarSessionKeyOf(devId, row.id)
        const session = sessionIds.get(key)
        // Status line recomputes with this container's 30s tick (useNow) and roster broadcasts (design D section 2.2 adds no new timer)
        const status = sessionStatusLineOf({ room: roomById.get(row.id), session, turnEnd: turnEndByRoom.get(row.id), now })
        return {
          key, id: row.id, title: row.title,
          status: sidebarStatusOf({ running: row.marker === "running", waiting: row.marker === "waiting", error: row.marker === "error" }),
          eventAt: row.at,
          // D-3: stored (not live) rows get date+time once past an hour so
          // same-title rows stay tellable apart; live rows keep relative.
          timeLabel: row.trailingText ?? (session && !session.online ? storedTimeLabel(now, row.at) : relativeTimeLabel(now, row.at)),
          dateTimeLabel: fullTimeLabel(row.at),
          summary: row.subtitle ?? "",
          // Extra hover-card line with full status sentence (design D section 2.4 layer 3)
          statusLine: status.text,
          cwd: session?.cwd ?? cwd,
          deviceName: base.devices.find((d) => d.id === devId)?.name ?? "",
          selected: relay.roomId === row.id,
          pinned: scopeState.pins.includes(key),
          archived: effectiveArchiveSet.has(key),
          groupId: sidebarWorkspaceGroupId(cwd || session?.cwd),
          enc: session?.enc,
          encReason: session?.encReason,
        }
      })
      return {
        id: group.key,
        kind: isFlat ? ("flat" as const) : ("workspace" as const),
        label: isFlat ? "" : (customName || defaultLabel),
        defaultLabel: isFlat ? undefined : defaultLabel,
        customLabel: Boolean(customName),
        deviceId: group.deviceId || relay.selectedDeviceId || undefined,
        cwd,
        collapsed,
        sessions,
        count: sessions.length,
        more: group.more,
        expanded: group.expanded,
      }
    })
    const overlaid = sidebarGroupsWithOverlay({ groups, pins: scopeState.pins, archives: effectiveArchives, archiveView, folders: scopeState.folders })
    const shownGroups = overlaid.filter((g) => g.sessions.length > 0 || g.kind === "pinned" || (!archiveView && g.kind === "workspace" && Boolean(g.cwd)))
    const results = ui.search?.trim() ? sidebarSearchSessionsOf(shownGroups, ui.search, row => sessionIds.get(row.key)?.firstMessage) : undefined
    // Body match section (A-3): omit sessions already matched by title; status text follows searchModel honest copy
    const bodyBlock = ((): PiSidebarData["search"]["body"] => {
      const { state, deviceId: bodyDeviceId, deviceName } = bodySearch
      if (state.phase === "idle" || bodyDeviceId == null) return undefined
      if (state.phase === "searching") {
        return { deviceName, phase: "searching", hits: [], note: deviceName ? tpl`Searching the body on ${deviceName}…` : __piT("Searching the body…") }
      }
      if (state.phase === "error") return { deviceName, phase: "error", hits: [], note: state.text }
      const query = (ui.search ?? "").trim()
      const titleMatched = searchSessions(sessions, query)
      const hits = paletteBodyHitsOf(state.page, { id: bodyDeviceId, name: deviceName }, titleMatched.map((s) => ({ id: s.id, path: s.path })))
      return {
        deviceName,
        phase: "done",
        hits: hits.map((hit) => ({ id: hit.id, label: hit.title, snippet: hit.snippet, matchCount: hit.matchCount })),
        note: bodySearchNoteOf(state, hits.length) ?? undefined,
      }
    })()
    return {
      style: "cursor", theme: resolvedTheme,
      serverName: sidebarIdentityNameOf(relay.serverName, relay.relayDisplayHost || (typeof location === "undefined" ? "" : location.hostname)),
      // Server connection state (relay.online is current session's pi connection, not this)
      online: relay.status === __piT("Connected"),
      devices,
      selectedDeviceId: relay.selectedDeviceId ?? null,
      sessionPage,
      deviceMenuOpen,
      groups: shownGroups,
      newSessionLabel: __piT("New session"),
      width: clampSidebarWidth(ui.prefs.sidebarWidth),
      collapsed,
      search: { open: ui.search != null, query: ui.search ?? "", body: bodyBlock, results, older: older.phase },
      // Count exactly the rows the user can see on the Pending page,
      // including offline alerts and the current session.
      inboxCount: relay.inbox.length,
      now,
    }
  }, [relay, older.sessionsByDevice, older.phase, ui.prefs.grouping, ui.prefs.sidebarWidth, collapsed, ui.expanded, ui.search, scopeState, localStore.workspaceName, settingsPrefs.autoArchive, settingsPrefs.retention, now, deviceMenuOpen, account, deviceId, bodySearch, resolvedTheme, archiveView, menuTargetId])

  // New sessions often land in a collapsed default group where the selected row is hidden: expand it if never manually toggled
  const currentGroupId = data.groups.find((g) => g.kind === "workspace" && g.sessions.some((s) => s.selected))?.id
  const revealFolder = localStore.revealFolder
  useEffect(() => {
    if (!isStatic && !archiveView && currentGroupId) revealFolder(currentGroupId)
  }, [isStatic, archiveView, currentGroupId, revealFolder])

  const openRowByKey = (key: string) => {
    const session = sidebarRowForKey(relay.devices, relay.rooms, older.sessionsByDevice, key)
    if (session) {
      act.setSearch(null)
      openSessionRow(relay, session, act.openSession)
    }
  }

  const openBodyHitById = (hitId: string) => {
    const { state, deviceId: bodyDeviceId, deviceName } = bodySearch
    if (state.phase !== "done" || bodyDeviceId == null) return
    const base = sidebarDataOf({
      devices: relay.devices, rooms: relay.rooms, sessionsByDevice: older.sessionsByDevice, roomId: relay.roomId,
      dialogs: relay.dialogs, uiPrompt: relay.uiPrompt, turnEnd: relay.turnEnd, roomTurnEnds: relay.roomTurnEnds, inbox: relay.inbox, selectedDevice: relay.selectedDevice,
    })
    const query = (ui.search ?? "").trim()
    const titleMatched = searchSessions(filterSessionsByRetention(base.sessions, settingsPrefs.retention, now, relay.roomId), query)
    const hits = paletteBodyHitsOf(state.page, { id: bodyDeviceId, name: deviceName }, titleMatched.map((s) => ({ id: s.id, path: s.path })))
    const hit = hits.find((h) => h.id === hitId)
    if (hit) {
      act.setSearch(null)
      openBodySearchHit(relay, hit, () => act.openSession())
    }
  }

  // Close tablet drawer first when navigating to a destination (session, new session, settings, inbox)
  const leave =
    <A extends unknown[]>(run: (...args: A) => void) =>
    (...args: A) => {
      drawer?.close()
      run(...args)
    }
  const newSessionInGroup = leave((group: PiSidebarGroup) => {
    if (group.deviceId && group.cwd) presetNewSession(group.deviceId, group.cwd)
    act.newSession()
  })
  const actions: PiSidebarActions = {
    selectSession: leave(openRowByKey),
    loadMoreSessions: relay.loadMoreSessions,
    searchOlderSessions: older.run,
    selectBodyHit: leave(openBodyHitById),
    newSession: leave(() => {
      resetNewSessionSelection()
      act.newSession()
    }),
    newSessionInGroup,
    selectDevice: (id) => { relay.selectDevice(id); act.openSession() },
    toggleDeviceMenu: (open) => setDeviceMenuOpen(open ?? !deviceMenuOpen),
    addDevice: () => act.openDialog({ id: PI_UI_IDS.pairing }),
    openDeviceHub: leave(() => act.openDeviceHub()),
    togglePin: localStore.togglePin,
    toggleArchive: key => localStore.toggleArchive(key, archiveView),
    // Flip based on visible collapse state: groups auto-expanded for pending items have no stored value
    toggleGroup: (groupId) => localStore.toggleFolder(groupId, archiveView ? undefined : data.groups.find((g) => g.id === groupId && g.kind === "workspace")?.collapsed),
    toggleExpanded: (groupId) => act.toggleExpanded(groupId),
    openSearch: () => act.setSearch(ui.search ?? ""),
    closeSearch: () => act.setSearch(null),
    setSearchQuery: (query) => act.setSearch(query),
    openSettings: leave(act.openSettings),
    openInbox: leave(act.openInbox),
    openArchiveView: () => setArchiveView((open) => !open),
    resize: (width) => act.setPref("sidebarWidth", clampSidebarWidth(width)),
    toggleCollapse: drawer ? drawer.toggle : () => act.setPref("sidebarCollapsed", !ui.prefs.sidebarCollapsed),
    // No browse history: show "Back" only when away from session view to return to active session; no duplicate forward button
    back: ui.view === "session" ? undefined : leave(() => act.openSession()),
  }
  const shortcuts = useMemo(() => {
    const platform = piPlatformOf(typeof navigator === "undefined" ? null : navigator)
    return {
      search: formatShortcutLabel(settingsPrefs.shortcuts.globalSearch, PI_SHORTCUT_KEYS["command-palette"][platform]),
      newSession: formatShortcutLabel(settingsPrefs.shortcuts.newSession, PI_SHORTCUT_KEYS["new-session"][platform]),
      toggleSidebar: formatShortcutLabel(settingsPrefs.shortcuts.toggleSidebar, PI_SHORTCUT_KEYS["toggle-sidebar"][platform]),
      settings: formatShortcutLabel(settingsPrefs.shortcuts.openSettings, PI_SHORTCUT_KEYS.settings[platform]),
    }
  }, [settingsPrefs.shortcuts])
  const saveWorkspaceRename = () => {
    if (!renameGroup) return
    const next = renameDraft.trim()
    if (!next) return
    localStore.renameWorkspace(renameGroup.id, next)
    setRenameGroup(null)
  }
  const renderWorkspaceMenu = (group: PiSidebarGroup) => (
    <PiMenu
      side="bottom"
      align="end"
      trigger={
        <button
          type="button"
          className="sb-iconbtn sb-wsact"
          aria-label={tpl`${group.label} workspace menu`}
          title={__piT("Workspace actions")}
          onClick={(event) => event.stopPropagation()}
        >
          <MoreVerticalIcon />
        </button>
      }
    >
      <WorkspaceMenuSurface
        group={group}
        onNewSession={newSessionInGroup}
        onRename={(g) => {
          setRenameDraft(g.label)
          setRenameGroup(g)
        }}
        onResetName={(g) => localStore.renameWorkspace(g.id, "")}
        onCopyCwd={(g) => {
          if (!g.cwd) return
          void piCopyText(g.cwd).then((ok) => {
            if (ok) relay.pushNotice({ level: "info", title: __piT("Directory path copied"), dedupeKey: "sidebar.copy-cwd" })
          })
        }}
      />
    </PiMenu>
  )
  return (
    <>
      <UnifiedSidebar
        className={drawer ? "sb-tablet" : undefined}
        data={data}
        actions={actions}
        view={{
          archiveView,
          inboxActive: ui.view === "inbox",
          persistentSearch: settingsPrefs.sidebarPersistentSearch,
          rowMenu: isStatic ? undefined : (session) => <SessionRowMenu {...p} rowId={session.id} />,
          workspaceMenu: isStatic ? undefined : renderWorkspaceMenu,
          menuTargetId,
          shortcuts,
          displayOptions: <DisplayOptionsContainer {...p} />,
          displayOptionsOpen: isStatic && ui.menu?.id === PI_UI_IDS.displayOptions,
        }}
      />
      {renameGroup ? (
        <PiDialog
          key={renameGroup.id}
          title={__piT("Rename workspace")}
          viewport="desktop"
          width={360}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setRenameGroup(null)
          }}
          footer={
            <>
              <PiButton kind="outline" variant="desktop" onClick={() => setRenameGroup(null)}>{__piT("Cancel")}</PiButton>
              <PiButton variant="desktop" disabled={!renameDraft.trim()} onClick={saveWorkspaceRename}>{__piT("Save")}</PiButton>
            </>
          }
        >
          <input
            aria-label={__piT("Workspace name")}
            autoFocus
            value={renameDraft}
            placeholder={renameGroup.defaultLabel || renameGroup.label}
            maxLength={80}
            spellCheck={false}
            onChange={(event) => setRenameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return
              event.preventDefault()
              saveWorkspaceRename()
            }}
            onFocus={(event) => event.currentTarget.select()}
            className={RENAME_FIELD_CLASS}
          />
        </PiDialog>
      ) : null}
    </>
  )
}
