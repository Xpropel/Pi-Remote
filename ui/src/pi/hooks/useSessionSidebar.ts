import { useMemo } from "react"
import { t } from "../../i18n/index.ts"
import type { PiContainerProps } from "../containers/types.ts"
import { effectiveSidebarArchivesOf, filterSessionsByRetention, type AutoArchiveSessionCandidate } from "../model/settingsHost.ts"
import { mapSidebarGroups, sidebarLimits } from "../model/sidebarGroups.ts"
import { sidebarSearchSessionsOf } from "../model/sidebarSearch.ts"
import { sidebarDataOf } from "../model/sidebarSource.ts"
import { createSidebarRowFormatter, sidebarRoomLookup, sidebarSessionLookup } from "../sidebar/sessionRows.ts"
import {
  sidebarDeviceRows, sidebarGroupsWithOverlay, sidebarIdentityNameOf,
  sidebarSessionKeyOf, sidebarWorkspaceGroupId, sidebarWorkspaceLabel,
} from "../sidebar/model.ts"
import { clampSidebarWidth } from "../sidebar/storage.ts"
import type { PiSidebarData, PiSidebarGroup, PiSidebarTheme } from "../sidebar/types.ts"
import { useSidebarLocalState } from "../sidebar/useSidebarLocal.ts"
import { bodyResults, useBodySearch } from "./useBodySearch.ts"
import { useNow } from "./useNow.ts"
import { useOlderSessionSearch } from "./useOlderSessionSearch.ts"
import { usePiSettingsPrefs } from "./usePiSettingsPrefs.ts"

interface Input {
  theme: PiSidebarTheme
  collapsed?: boolean
  deviceMenuOpen?: boolean
  archiveView: boolean
  listHome?: boolean
  menuTargetId?: string
}

/** Desktop, drawer and phone project the same device window. A typing or
 * streaming render must not repeat the session merge and folder sort.
 * The map used for display is also the map used to resolve selections. */
export function useSessionSidebar({ relay, ui, variant }: PiContainerProps, input: Input) {
  const { archiveView, listHome, menuTargetId, theme, collapsed, deviceMenuOpen } = input
  const { devices, rooms, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, inbox, selectedDevice, selectedDeviceId } = relay
  const phone = variant === "phone"
  const deviceId = selectedDeviceId ?? ""
  const now = useNow(30_000)
  const formatRow = useMemo(() => createSidebarRowFormatter(now, phone), [now, phone])
  const settingsPrefs = usePiSettingsPrefs()
  const { retention, autoArchive } = settingsPrefs
  const localStore = useSidebarLocalState(relay.serverName || "local", deviceId, relay.sidebarOwner)
  const { scopeState, workspaceName } = localStore
  const { grouping, sidebarWidth, sidebarCollapsed } = ui.prefs
  const { expanded } = ui
  const searching = ui.search != null
  const term = ui.search ?? ""
  const content = useBodySearch(relay, term, searching)
  const older = useOlderSessionSearch(relay, ui.search)
  const { sessionsByDevice } = older
  const page = relay.sessionPages[deviceId]
  const directory = sessionsByDevice === relay.sessionsByDevice ? relay.sessionDirectory : undefined
  const base = useMemo(() => sidebarDataOf({
    devices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, inbox, selectedDevice,
  }, directory), [directory, devices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, inbox, selectedDevice])

  const choices = useMemo(() => sidebarDeviceRows(base.devices.map(device => ({
    id: device.id, name: device.name, online: device.online, platform: device.platform, current: device.id === deviceId,
  })), selectedDeviceId), [base.devices, deviceId, selectedDeviceId])

  const visibility = useMemo(() => ({
    restored: scopeState.restored, manualArchives: scopeState.archives, autoArchive, now, pins: scopeState.pins,
  }), [scopeState, autoArchive, now])
  const live = useMemo(() => sidebarRoomLookup(rooms, selectedDeviceId), [rooms, selectedDeviceId])
  const ends = useMemo(() => new Map(roomTurnEnds.map(turn => [turn.roomId, turn])), [roomTurnEnds])
  const paged = !!page
  const showAll = searching || !!listHome || archiveView || !!page?.expanded
  const { byKey, archives, groups, archivedCount } = useMemo(() => {
    const sessions = filterSessionsByRetention(base.sessions, retention, now, roomId)
      .filter(row => !selectedDeviceId || row.deviceId === selectedDeviceId)
    const byKey = sidebarSessionLookup(sessions)
    const candidates: AutoArchiveSessionCandidate[] = []
    if (visibility.autoArchive !== "never") {
      for (const row of sessions) {
        if (row.online || row.id === roomId) continue
        candidates.push({ key: sidebarSessionKeyOf(row.deviceId, row.id), updatedAt: row.updatedAt })
      }
    }
    const archives = effectiveSidebarArchivesOf({ ...visibility, sessions: candidates })
    const archived = new Set(archives)
    const pinned = new Set(scopeState.pins)
    const limits = sidebarLimits(paged ? {} : undefined, showAll)
    const folderIds = new Map<string, string>()
    const grouped = mapSidebarGroups(sessions, base.devices, base.attention, {
      grouping, filter: selectedDeviceId, expanded, ...limits,
    }, (row, session, device, cwd) => {
      const key = sidebarSessionKeyOf(device.id, row.id)
      const room = live(device.id, row.id)
      const path = cwd || session.cwd
      let groupId = folderIds.get(path)
      if (!groupId) {
        groupId = sidebarWorkspaceGroupId(path)
        folderIds.set(path, groupId)
      }
      return formatRow(row, {
        key, source: session, room, turnEnd: room ? ends.get(row.id) : undefined,
        cwd: session.cwd ?? cwd, deviceName: device.name ?? "", groupId,
        selected: roomId === row.id, pinned: pinned.has(key), archived: archived.has(key),
      })
    })
    const source: PiSidebarGroup[] = grouped.groups.map(group => {
      const cwd = group.cwd ?? ""
      const flat = group.flat === true
      const defaultLabel = group.label || sidebarWorkspaceLabel(cwd)
      const custom = flat ? undefined : workspaceName(group.key)
      const rows = group.rows
      return {
        id: group.key, kind: flat ? "flat" : "workspace", label: flat && !phone ? "" : custom || defaultLabel,
        defaultLabel: flat ? undefined : defaultLabel, customLabel: !!custom,
        deviceId: group.deviceId || selectedDeviceId || undefined, cwd,
        collapsed: !flat && !archiveView && scopeState.folders[group.key] !== false &&
          !group.rows.some(row => row.id === menuTargetId),
        sessions: rows, count: rows.length, more: group.more, expanded: group.expanded,
      }
    })
    const visible = sidebarGroupsWithOverlay({ groups: source, pins: scopeState.pins, archives, archiveView, folders: scopeState.folders })
    const groups = visible.filter(group => group.sessions.length || group.kind === "pinned" ||
      (!archiveView && group.kind === "workspace" && !!group.cwd))
    const archivedCount = archives.reduce((n, key) => n + Number(!!byKey.get(key)), 0)
    return { byKey, archives, groups, archivedCount }
  }, [base, retention, now, roomId, selectedDeviceId, visibility, scopeState, live, ends, paged, showAll,
    archiveView, grouping, expanded, workspaceName, phone, formatRow, menuTargetId])

  const results = useMemo(() => term.trim()
    ? sidebarSearchSessionsOf(groups, term, row => byKey.get(row.key)?.firstMessage) : undefined, [term, groups, byKey])
  const { body, hits } = useMemo(() => {
    const listed = results?.flatMap(row => byKey.get(row.id) ?? []) ?? []
    const candidates = content.state.page?.results.map(hit => {
      const key = sidebarSessionKeyOf(deviceId, hit.id)
      const session = byKey.get(key)
      return { key, id: hit.id, updatedAt: hit.mtime, active: hit.id === roomId, online: session?.online }
    }) ?? []
    const retained = filterSessionsByRetention(candidates, retention, now, roomId)
    const hidden = new Set(effectiveSidebarArchivesOf({ ...visibility, sessions: retained }))
    const visible = new Set(retained.filter(row => hidden.has(row.key) === archiveView).map(row => row.id))
    return bodyResults(content, listed, hit => visible.has(hit.id))
  }, [results, byKey, content, deviceId, roomId, retention, now, visibility, archiveView])
  const data = useMemo<PiSidebarData>(() => ({
    style: "cursor", theme,
    serverName: sidebarIdentityNameOf(relay.serverName, relay.relayDisplayHost || (typeof location === "undefined" ? "" : location.hostname)),
    online: relay.authed && relay.browserOnline, devices: choices, selectedDeviceId, sessionPage: page, deviceMenuOpen, groups,
    inboxCount: inbox.length, newSessionLabel: t("New session"), width: clampSidebarWidth(sidebarWidth),
    collapsed: collapsed ?? sidebarCollapsed, search: { open: searching, query: term, results, older: older.phase, body }, now,
  }), [theme, relay.serverName, relay.relayDisplayHost, relay.authed, relay.browserOnline, choices, selectedDeviceId,
    page, deviceMenuOpen, groups, inbox.length, sidebarWidth, collapsed, sidebarCollapsed, searching, term, results, older.phase, body, now])

  return {
    data, byKey, archives, archivedCount, hits, settingsPrefs, localStore,
    searchContent: content.run, searchOlderSessions: older.run,
  }
}
