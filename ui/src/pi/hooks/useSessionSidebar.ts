import { useMemo } from "react"
import { t } from "../../i18n/index.ts"
import { roomDeviceId } from "../../relay/devices.ts"
import type { PiContainerProps } from "../containers/types.ts"
import { effectiveSidebarArchivesOf, filterSessionsByRetention, type AutoArchiveSessionCandidate } from "../model/settingsHost.ts"
import { sidebarGroups, sidebarLimits } from "../model/sidebarGroups.ts"
import { sidebarSearchSessionsOf } from "../model/sidebarSearch.ts"
import { sessionStatusLineOf, sidebarDataOf } from "../model/sidebarSource.ts"
import {
  fullTimeLabel, relativeTimeLabel, sidebarDeviceRows, sidebarGroupsWithOverlay, sidebarIdentityNameOf,
  sidebarSessionKeyOf, sidebarStatusOf, storedTimeLabel, sidebarWorkspaceGroupId, sidebarWorkspaceLabel,
} from "../sidebar/model.ts"
import { clampSidebarWidth } from "../sidebar/storage.ts"
import type { PiSidebarData, PiSidebarGroup, PiSidebarSession, PiSidebarTheme } from "../sidebar/types.ts"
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
  const paged = !!page
  const showAll = searching || !!listHome || archiveView || !!page?.expanded
  const { byKey, archives, groups, archivedCount } = useMemo(() => {
    const sessions = filterSessionsByRetention(base.sessions, retention, now, roomId)
      .filter(row => !selectedDeviceId || row.deviceId === selectedDeviceId)
    const byKey = new Map<string, (typeof sessions)[number]>()
    const candidates: AutoArchiveSessionCandidate[] = []
    for (const row of sessions) {
      const key = sidebarSessionKeyOf(row.deviceId, row.id)
      byKey.set(key, row)
      if (visibility.autoArchive !== "never" && !row.online && row.id !== roomId) {
        candidates.push({ key, updatedAt: row.updatedAt })
      }
    }
    const archives = effectiveSidebarArchivesOf({ ...visibility, sessions: candidates })
    const archived = new Set(archives)
    const pinned = new Set(scopeState.pins)
    const deviceNames = new Map(base.devices.map(device => [device.id, device.name]))
    const live = new Map<string, (typeof rooms)[number]>()
    for (const room of rooms) {
      const owner = roomDeviceId(room)
      if (!selectedDeviceId || owner === selectedDeviceId) live.set(sidebarSessionKeyOf(owner, room.id), room)
    }
    const ends = new Map<string, (typeof roomTurnEnds)[number]>()
    for (const turn of roomTurnEnds) ends.set(turn.roomId, turn)
    const limits = sidebarLimits(paged ? {} : undefined, showAll)
    const grouped = sidebarGroups(sessions, base.devices, base.attention, { grouping, filter: selectedDeviceId, expanded, ...limits })
    const source: PiSidebarGroup[] = grouped.groups.map(group => {
      const cwd = group.cwd ?? ""
      const flat = group.flat === true
      const defaultLabel = group.label || sidebarWorkspaceLabel(cwd)
      const custom = flat ? undefined : workspaceName(group.key)
      const folderId = cwd ? sidebarWorkspaceGroupId(cwd) : undefined
      const rows: PiSidebarSession[] = group.rows.map(row => {
        const id = row.deviceId ?? group.deviceId ?? deviceId
        const key = sidebarSessionKeyOf(id, row.id)
        const session = byKey.get(key)
        const room = live.get(key)
        const status = sessionStatusLineOf({ room: room?.previewOnly ? null : room, session,
          turnEnd: room && !room.previewOnly ? ends.get(row.id) : null, now })
        const marker = row.marker === "idle" ? status.tone : row.marker
        return {
          key, id: row.id, title: row.title, source: session,
          status: sidebarStatusOf({ running: marker === "running", waiting: marker === "waiting", error: marker === "error" }),
          unread: row.marker === "unread" || status.tone === "done",
          eventAt: row.at,
          timeLabel: row.trailingText ?? (session && !session.online ? storedTimeLabel(now, row.at) : relativeTimeLabel(now, row.at)),
          dateTimeLabel: fullTimeLabel(row.at),
          summary: phone && (status.tone !== "idle" || !row.subtitle) ? status.text : row.subtitle ?? "",
          statusLine: status.text,
          cwd: session?.cwd ?? cwd,
          deviceName: deviceNames.get(id) ?? "",
          selected: roomId === row.id,
          pinned: pinned.has(key), archived: archived.has(key),
          groupId: folderId ?? sidebarWorkspaceGroupId(session?.cwd),
          enc: session?.enc, encReason: session?.encReason,
        }
      })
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
    const archivedCount = archives.reduce((n, key) => n + Number(byKey.has(key)), 0)
    return { byKey, archives, groups, archivedCount }
  }, [base, retention, now, roomId, selectedDeviceId, visibility, scopeState, rooms, roomTurnEnds, paged, showAll,
    archiveView, grouping, expanded, workspaceName, deviceId, phone, menuTargetId])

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
