/**
 * Cursor host -> P11 unified sidebar adapter (B2 wrap-up; arch integration):
 * relay -> PiSidebarData/Actions; width/collapse go through PiPrefs (272 / 220-360 / 56), pin/archive/folder collapse go through arch storage;
 * visuals are rendered by UnifiedSidebar using the six style="cursor" x data-pi-theme --sb-* palettes. Legacy PiSidebar stays only for mobile list / static views.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react"
import { MenuItem, MenuSeparator, MenuSurface } from "@/components/kit"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { PiButton, PiDialog, PiMenu, usePiMenuSurface, usePiStatic } from "@/components/pi/shared"
import type { PiTheme } from "@/components/pi/shared/viewport"
import { clampSidebarWidth, UnifiedSidebar, type PiSidebarActions, type PiSidebarGroup, type PiSidebarSession } from "@/pi/sidebar"
import { MoreVerticalIcon } from "@/pi/sidebar/components/icons"
import { presetNewSession, resetNewSessionSelection } from "@/relay/newSessionState"
import { useSessionSidebar } from "@/pi/hooks/useSessionSidebar"
import { openBodySearchHit } from "@/pi/hooks/useBodySearch"
import type { SidebarDrawerControl } from "@/pi/hooks/useSidebarDrawer"
import { openSessionRow } from "@/pi/model/sidebarSource"
import { PI_SHORTCUT_KEYS, piPlatformOf } from "@/pi/model/shortcuts"
import { DisplayOptionsContainer } from "./DisplayOptionsContainer"
import { A_SESSION_MENU, SessionRowMenu } from "./SessionMenuContainer"
import { PI_UI_IDS, type PiContainerProps } from "./types"
import { translate as __piT, tpl } from "../../i18n/index.ts"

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

/** Only an open menu needs the current command, schedule and room state.
 * Keeping those subscriptions here lets an idle list skip transcript updates. */
const MenuContext = createContext<PiContainerProps | null>(null)
function LiveMenu({ session }: { session: PiSidebarSession }) {
  const p = useContext(MenuContext)
  return p && session.source ? <SessionRowMenu {...p} rowId={session.id} row={session.source} /> : null
}
const renderSessionMenu = (session: PiSidebarSession) => <LiveMenu session={session} />

export function CursorUnifiedSidebar({ p, theme, drawer }: { p: PiContainerProps; theme?: PiTheme; drawer?: SidebarDrawerControl }) {
  const { relay, ui, act } = p
  // Tablet tier: rail / expanded follows the drawer only; never read or write desktop sidebarCollapsed pref
  const collapsed = drawer ? !drawer.open : ui.prefs.sidebarCollapsed
  const isStatic = usePiStatic()
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [renameGroup, setRenameGroup] = useState<PiSidebarGroup | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  // Archive view is just the sidebar's own local list toggle (local archives), not a route
  const [archiveView, setArchiveView] = useState(false)
  // Row targeted by the static-mode (#/live visual comparison) session menu: expand its group and anchor the menu on that row
  const menuTargetId = isStatic && ui.menu?.id === A_SESSION_MENU ? ui.menu.arg : undefined
  const resolvedTheme = theme ?? themeOf()
  const { data, byKey, localStore, settingsPrefs, hits, searchOlderSessions, searchContent } = useSessionSidebar(p, {
    theme: resolvedTheme, archiveView, menuTargetId, collapsed, deviceMenuOpen,
  })

  // New sessions often land in a collapsed default group where the selected row is hidden: expand it if never manually toggled
  const currentGroupId = useMemo(() =>
    data.groups.find(g => g.kind === "workspace" && g.sessions.some(s => s.selected))?.id, [data.groups])
  const revealFolder = localStore.revealFolder
  useEffect(() => {
    if (!isStatic && !archiveView && currentGroupId) revealFolder(currentGroupId)
  }, [isStatic, archiveView, currentGroupId, revealFolder])

  // Sidebar callbacks share a closure. Keep the transcript out of it
  // when memoized rows survive several updates to the conversation.
  const { roomId, selectedDeviceId, selectRoom, selectListedSession, selectDevice, pushNotice } = relay
  const { devices, rooms, sessionsByDevice, notify } = relay
  const closeDrawer = drawer?.close
  const openRowByKey = useCallback((key: string) => {
    const session = byKey.get(key)
    if (!session) return
    closeDrawer?.()
    act.setSearch(null)
    openSessionRow({ roomId, selectedDeviceId, selectRoom, selectListedSession, selectDevice }, session, act.openSession)
  }, [byKey, closeDrawer, act, roomId, selectedDeviceId, selectRoom, selectListedSession, selectDevice])
  const { toggleArchive, toggleFolder, renameWorkspace } = localStore
  const archive = useCallback((key: string) => toggleArchive(key, archiveView), [toggleArchive, archiveView])
  const toggleGroup = useCallback((groupId: string) => {
    const group = archiveView ? undefined : data.groups.find(g => g.id === groupId && g.kind === "workspace")
    toggleFolder(groupId, group?.collapsed)
  }, [archiveView, data.groups, toggleFolder])

  const openBodyHitById = (hitId: string) => {
    const hit = hits.find((h) => h.id === hitId)
    if (hit) {
      act.setSearch(null)
      openBodySearchHit({
        roomId, selectedDeviceId, selectRoom, selectListedSession, selectDevice, devices, rooms, sessionsByDevice, notify,
      }, hit, act.openSession)
    }
  }

  // Close tablet drawer first when navigating to a destination (session, new session, settings, inbox)
  const leave =
    <A extends unknown[]>(run: (...args: A) => void) =>
    (...args: A) => {
      drawer?.close()
      run(...args)
    }
  const newSessionInGroup = useCallback((group: PiSidebarGroup) => {
    closeDrawer?.()
    if (group.deviceId && group.cwd) presetNewSession(group.deviceId, group.cwd)
    act.newSession()
  }, [act, closeDrawer])
  const actions: PiSidebarActions = {
    selectSession: openRowByKey,
    loadMoreSessions: relay.loadMoreSessions,
    retrySessions: relay.retrySessions,
    searchOlderSessions, searchContent,
    selectBodyHit: leave(openBodyHitById),
    newSession: leave(() => {
      resetNewSessionSelection()
      act.newSession()
    }),
    newSessionInGroup,
    selectDevice: (id) => { selectDevice(id); act.openSession() },
    toggleDeviceMenu: (open) => setDeviceMenuOpen(open ?? !deviceMenuOpen),
    addDevice: () => act.openDialog({ id: PI_UI_IDS.pairing }),
    openDeviceHub: leave(() => act.openDeviceHub()),
    togglePin: localStore.togglePin,
    toggleArchive: archive,
    toggleGroup,
    toggleExpanded: act.toggleExpanded,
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
      search: platform === "other" && settingsPrefs.shortcuts.globalSearch.join("") === "⌘K"
        ? PI_SHORTCUT_KEYS["command-palette"].other
        : formatShortcutLabel(settingsPrefs.shortcuts.globalSearch, PI_SHORTCUT_KEYS["command-palette"][platform]),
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
  const renderWorkspaceMenu = useCallback((group: PiSidebarGroup) => (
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
        onResetName={(g) => renameWorkspace(g.id, "")}
        onCopyCwd={(g) => {
          if (!g.cwd) return
          void piCopyText(g.cwd).then((ok) => {
            if (ok) pushNotice({ level: "info", title: __piT("Directory path copied"), dedupeKey: "sidebar.copy-cwd" })
          })
        }}
      />
    </PiMenu>
  ), [newSessionInGroup, renameWorkspace, pushNotice])
  return (
    <MenuContext.Provider value={p}>
      <UnifiedSidebar
        className={drawer ? "sb-tablet" : undefined}
        data={data}
        actions={actions}
        view={{
          archiveView,
          inboxActive: ui.view === "inbox",
          persistentSearch: settingsPrefs.sidebarPersistentSearch,
          rowMenu: isStatic ? undefined : renderSessionMenu,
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
    </MenuContext.Provider>
  )
}
