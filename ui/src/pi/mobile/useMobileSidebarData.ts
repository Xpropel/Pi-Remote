import { useCallback, useEffect, useMemo, useState } from "react"
import { sessionStatusLineOf, sidebarDataOf } from "@/pi/model/sidebarSource"
import { sidebarGroups } from "@/pi/model/sidebarGroups"
import { sidebarSearchSessionsOf } from "@/pi/model/sidebarSearch"
import type { VariantAppProps } from "@/pi/variants/types"
import {
  clearSidebarScope,
  emptySidebarLocalState,
  parseSidebarLocalState,
  PI_SIDEBAR_LOCAL_STORAGE_KEY,
  serializeSidebarLocalState,
  setSidebarFolderCollapsed,
  sidebarScopeStateOf,
  sidebarStorageScope,
  toggleSidebarArchive,
  toggleSidebarPin,
  clampSidebarWidth,
  type PiSidebarLocalState,
} from "../sidebar/storage.ts"
import {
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
} from "../sidebar/model.ts"
import type {
  PiSidebarGroup,
  PiSidebarLocalPage,
  PiSidebarSession,
  PiSidebarStyle,
  PiSidebarTheme,
  PiSidebarSearchState,
} from "../sidebar/types.ts"
import type { PiSidebarData, PiSidebarDevice } from "../sidebar/types.ts"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { effectiveSidebarArchivesOf, filterSessionsByRetention } from "@/pi/model/settingsHost"
import { publishSidebarLocal, subscribeSidebarLocal } from "../sidebar/useSidebarLocal.ts"
import { translate as __piT } from "../../i18n/index.ts"

export interface MobileSidebarDataInput {
  style: PiSidebarStyle
  theme: PiSidebarTheme
  search?: PiSidebarSearchState
  localPages?: PiSidebarLocalPage[]
  deviceMenuOpen?: boolean
  /** Archive view: list only locally archived rows with all groups expanded (matches desktop sidebar) */
  archiveView?: boolean
}

type GroupBuild = {
  key: string
  label: string
  deviceId: string
  cwd: string
  more?: number
  folderOnly?: boolean
  expanded?: boolean
  flat?: boolean
  rows: { id: string; title: string; marker: string; at?: number; deviceId?: string; subtitle?: string; trailingText?: string }[]
}

function markerStatus(marker: string) {
  return sidebarStatusOf({
    running: marker === "running",
    waiting: marker === "waiting",
    error: marker === "error",
  })
}

/**
 * B3 host adapter: relay (VariantAppProps, read-only fields) -> arch PiSidebarData.
 * Rows still flow through existing sidebarSource/sidebarGroups pure functions (no parallel data layer); pin/archive/folder collapse live in arch storage local state.
 * Account key uses the relay server name (not username); scope = server::device (switching devices or clearing storage does not sync; actions show honest notices).
 */
export function useMobileSidebarData(p: VariantAppProps, input: MobileSidebarDataInput) {
  const { relay } = p
  const now = useNow(30_000)
  const settingsPrefs = usePiSettingsPrefs()
  const [local, setLocal] = useState<PiSidebarLocalState>(() => {
    if (typeof window === "undefined") return emptySidebarLocalState()
    try {
      return parseSidebarLocalState(window.localStorage.getItem(PI_SIDEBAR_LOCAL_STORAGE_KEY))
    } catch {
      return emptySidebarLocalState()
    }
  })
  useEffect(() => {
    const unsub = subscribeSidebarLocal(setLocal)
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PI_SIDEBAR_LOCAL_STORAGE_KEY) return
      try {
        setLocal(parseSidebarLocalState(event.newValue))
      } catch {
        setLocal(emptySidebarLocalState())
      }
    }
    window.addEventListener("storage", onStorage)
    return () => {
      unsub()
      window.removeEventListener("storage", onStorage)
    }
  }, [])
  const account = relay.serverName || "local"
  const deviceId = relay.selectedDeviceId ?? ""
  const scope = sidebarStorageScope(account, deviceId)
  const scopeState = useMemo(() => sidebarScopeStateOf(local, scope), [local, scope])
  const persist = useCallback((next: PiSidebarLocalState) => {
    setLocal(next)
    try {
      window.localStorage.setItem(PI_SIDEBAR_LOCAL_STORAGE_KEY, serializeSidebarLocalState(next))
    } catch {
      // Quota/private-mode write failure: remains usable in-session without pretending it persisted
    }
    publishSidebarLocal(next)
  }, [])
  const archiveView = input.archiveView === true
  const { data, archivedCount } = useMemo(() => {
    const base = sidebarDataOf({
      devices: relay.devices,
      rooms: relay.rooms,
      sessionsByDevice: relay.sessionsByDevice,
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
    const sortedDevices = sidebarDeviceRows(
      [...base.devices].map((device) => ({ id: device.id, name: device.name, online: device.online, platform: device.platform, current: device.id === relay.selectedDeviceId })),
      relay.selectedDeviceId ?? null,
    )
    // Search page filters from this data: uncap row limits while open so sessions hidden behind "More N" stay searchable (list/drawer are covered)
    const uncapped = input.search?.open ? { maxRows: Number.POSITIVE_INFINITY } : {}
    // Same scoping as the desktop sidebar: the list belongs to the
    // selected device — only its folders, headers without the device
    // prefix. No selection yet -> no filter.
    const legacy = sidebarGroups(sessions, base.devices, base.attention, { grouping: p.ui.prefs.grouping, filter: relay.selectedDeviceId ?? null, expanded: p.ui.expanded, ...uncapped })
    const sessionOf = new Map(sessions.map((session) => [session.id, session]))
    // Design D §2.2: inputs for one-line live status (roomStatusLine) -- rooms indexed by id, unread turn ends by roomId
    const roomById = new Map(relay.rooms.map((r) => [r.id, r]))
    const turnEndByRoom = new Map(relay.roomTurnEnds.map((t) => [t.roomId, t]))
    const groups: PiSidebarGroup[] = (legacy.groups as unknown as GroupBuild[]).map((group: GroupBuild) => {
      const cwd = group.cwd ?? ""
      const isFlat = group.flat === true
      const defaultLabel = isFlat ? "" : group.label || sidebarWorkspaceLabel(cwd)
      const customName = !isFlat ? (scopeState.workspaceNames?.[group.key] ?? scopeState.workspaceNames?.[`workspace:${group.key}`]) : undefined
      const label = isFlat ? (group.label || sidebarWorkspaceLabel(cwd)) : (customName || defaultLabel)
      const folderCollapsed = !isFlat && scopeState.folders[group.key] !== false
      const sessions: PiSidebarSession[] = group.rows.map((row) => {
        const listed = sessionOf.get(row.id)
        const dev = base.devices.find((d) => d.id === (row.deviceId ?? deviceId))
        const key = sidebarSessionKeyOf(row.deviceId ?? deviceId, row.id)
        // Status line recomputes with this container's 30s useNow tick and roster broadcasts (no extra timer per design D §2.2)
        const status = sessionStatusLineOf({ room: roomById.get(row.id), session: listed, turnEnd: turnEndByRoom.get(row.id), now })
        const rowStatus =
          row.marker === "idle" && (status.tone === "waiting" || status.tone === "error" || status.tone === "running")
            ? markerStatus(status.tone)
            : markerStatus(row.marker)
        return {
          key,
          id: row.id,
          title: row.title,
          status: rowStatus,
          unread: row.marker === "unread" || status.tone === "done",
          eventAt: row.at,
          // D-3: stored (not live) rows get date+time once past an hour;
          // live rows keep the relative label.
          timeLabel: row.trailingText ?? (listed && !listed.online ? storedTimeLabel(now, row.at) : relativeTimeLabel(now, row.at)),
          dateTimeLabel: fullTimeLabel(row.at),
          // Design D §2.4 layer 4: line 2 holds the full status sentence (waiting/running/error/done/offline);
          // idle yields to the subtitle (path/device) so "idle" never displaces useful info;
          // fall back to status.text only when no subtitle exists so line 2 is never blank
          summary: status.tone === "idle" ? (row.subtitle || status.text) : status.text,
          statusLine: status.text,
          cwd: listed?.cwd ?? cwd,
          deviceName: dev?.name ?? "",
          selected: relay.roomId === row.id,
          pinned: scopeState.pins.includes(key),
          archived: effectiveArchiveSet.has(key),
          groupId: sidebarWorkspaceGroupId(cwd || listed?.cwd),
          enc: listed?.enc,
          encReason: listed?.encReason,
        }
      })
      return {
        id: group.key,
        kind: "workspace",
        label,
        defaultLabel: isFlat ? undefined : defaultLabel,
        customLabel: Boolean(customName),
        deviceId: group.deviceId || relay.selectedDeviceId || undefined,
        cwd,
        collapsed: !archiveView && folderCollapsed,
        sessions,
        count: sessions.length,
        more: group.more,
        expanded: group.expanded,
      }
    })
    // Count only sessions still present in the roster so deleted archived entries do not show a phantom count
    const archivedCount = groups.reduce((count, group) => count + group.sessions.filter((session) => session.archived).length, 0)
    const overlaid = sidebarGroupsWithOverlay({ groups, pins: scopeState.pins, archives: effectiveArchives, archiveView, folders: scopeState.folders })
    const shownGroups = overlaid.filter((group) => group.sessions.length > 0 || group.kind === "pinned" || (!archiveView && group.kind === "workspace" && Boolean(group.cwd)))
    const search = input.search ?? { open: false, query: "" }
    const data = {
      style: input.style,
      theme: input.theme,
      serverName: sidebarIdentityNameOf(relay.serverName, relay.relayDisplayHost || (typeof location === "undefined" ? "" : location.host)),
      serverUrl: undefined,
      online: relay.status === __piT("Connected"),
      devices: sortedDevices.map((device: PiSidebarDevice) => ({ ...device, current: device.id === relay.selectedDeviceId })),
      selectedDeviceId: relay.selectedDeviceId ?? null,
      deviceMenuOpen: input.deviceMenuOpen,
      groups: shownGroups,
      // Pending-answer count (design D section 1): without it the drawer
      // never renders the inbox row on any phone shell.
      inboxCount: base.attention.filter((item) => item.kind === "waiting" || item.kind === "error" || item.kind === "done").length,
      localPages: input.localPages,
      newSessionLabel: __piT("New session"),
      width: clampSidebarWidth(p.ui.prefs.sidebarWidth),
      collapsed: p.ui.prefs.sidebarCollapsed,
      // Search results share the desktop rule (sidebarSearchSessionsOf: searchSessions matching in group order)
      search: search.open && search.query.trim() ? { ...search, results: sidebarSearchSessionsOf(shownGroups, search.query, (session) => sessionOf.get(session.id)?.firstMessage) } : search,
      now,
    } satisfies PiSidebarData
    return { data, archivedCount }
  }, [relay, p.ui.prefs, p.ui.expanded, input, scopeState, settingsPrefs.autoArchive, settingsPrefs.retention, now, archiveView, deviceId])
  const togglePin = useCallback((key: string) => persist(toggleSidebarPin(local, scope, key)), [local, persist, scope])
  const toggleArchive = useCallback((key: string) => persist(toggleSidebarArchive(local, scope, key)), [local, persist, scope])
  const toggleGroup = useCallback((groupId: string) => {
    const current = sidebarScopeStateOf(local, scope)
    // Toggle against displayed collapse state (attention-expanded groups have no stored value); archive view keeps all groups expanded so toggle stored state
    const shown = archiveView ? undefined : data.groups.find((group) => group.id === groupId && group.kind === "workspace")
    const next = setSidebarFolderCollapsed(local, scope, groupId, shown ? !shown.collapsed : !(current.folders[groupId] ?? true))
    persist(next)
  }, [archiveView, data.groups, local, persist, scope])
  /** Update multiple groups atomically (separate writes would overwrite each other, keeping only the last) */
  const setGroupsCollapsed = useCallback((groupIds: readonly string[], collapsed: boolean) => {
    persist(groupIds.reduce((state, groupId) => setSidebarFolderCollapsed(state, scope, groupId, collapsed), local))
  }, [local, persist, scope])
  // New sessions often land in collapsed groups: auto-expand if never manually toggled (matches useSidebarLocalState.revealFolder)
  const revealFolder = useCallback((groupId: string) => {
    if (sidebarScopeStateOf(local, scope).folders[groupId] !== undefined) return
    persist(setSidebarFolderCollapsed(local, scope, groupId, false))
  }, [local, persist, scope])
  // Group row-cap expansion lives in the shared UI state (same key space as
  // the desktop shells: sidebarGroups group key), not in this local store.
  const toggleExpanded = useCallback((groupId: string) => p.act.toggleExpanded(groupId), [p.act])
  const clearLocal = useCallback(() => persist(clearSidebarScope(local, scope)), [local, persist, scope])
  useEffect(() => {
    // Ensure storage key exists on first visit (parse already drops corrupt legacy data)
    if (typeof window === "undefined") return
    try {
      if (window.localStorage.getItem(PI_SIDEBAR_LOCAL_STORAGE_KEY) == null) {
        window.localStorage.setItem(PI_SIDEBAR_LOCAL_STORAGE_KEY, serializeSidebarLocalState(emptySidebarLocalState()))
      }
    } catch {
      // Ignore
    }
  }, [])
  return {
    data,
    archivedCount,
    pins: scopeState.pins,
    archives: scopeState.archives,
    togglePin,
    toggleArchive,
    toggleGroup,
    setGroupsCollapsed,
    toggleExpanded,
    revealFolder,
    clearLocal,
  }
}
