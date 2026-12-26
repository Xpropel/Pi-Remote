/**
 * Sidebar data source (plan section 7.1 session-list, P5.3; brief 16:45 G2 and cross-device sidebar). Pure functions, directly loadable by node --test.
 * - sidebarSessionsOf: sessions from all devices, calling mergeDeviceSessions per device with deviceId attached (without widening useRelay; relay.listedSessions covers selected device only).
 *   The selected computer owns the active catalog window. Other devices can retain previously visited sessions.
 * - attentionWithOfflineDevices (G2): attentionItemsOf emits "device-offline" only for the selected device; this adds one entry per unselected offline device,
 *   sorted identically to relay/attention.ts (waiting -> error -> device-offline -> done, then timestamp, then key). Leaves attention.ts untouched.
 */
import { attentionItemsOf, type AttentionItem, type AttentionKind, type AttentionSnapshot, type AttentionTurnEnd } from "../../relay/attention.ts"
import { attributeSessionsAcrossDevices, mergeDeviceSessions, roomActivityAt, UNREGISTERED_DEVICE_ID, type Device, type ListedSession, type RoomInfo, type SessionEntry } from "../../relay/devices.ts"
import { roomStatusLine, type RoomStatusLine } from "../../relay/roomStatus.ts"
import { sortShellDevices } from "../../shell/deviceStripModel.ts"
import { t } from "../../i18n/index.ts"

/** Sidebar session row: ListedSession + owning device */
export type PiDeviceListedSession = ListedSession & { deviceId: string }

/** Merge sessions across devices (preserves device order; per-device order from mergeDeviceSessions).
 *  Runs cross-device attribution last (B-1) so a session claimed by two devices appears once under its owner. */
export function sidebarSessionsOf(
  devices: readonly Device[],
  rooms: readonly RoomInfo[],
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[] | undefined>>,
  selected?: { deviceId: string; rows: readonly ListedSession[] },
): PiDeviceListedSession[] {
  const rows = devices.flatMap(device => {
    const list = device.id === selected?.deviceId ? selected.rows :
      mergeDeviceSessions(device, [...rooms], [...(sessionsByDevice[device.id] ?? [])])
    return list.map(row => ({ ...row, deviceId: device.id }))
  })
  return devices.length < 2 ? rows : attributeSessionsAcrossDevices(rows)
}

export type SessionDirectory = { devices: Device[]; sessions: PiDeviceListedSession[] }

/** One projection for the session list, page headers, launch checks,
 * global shortcuts and phone status. Rebuild only when a source changes. */
export function sessionDirectoryOf(
  devices: readonly Device[], rooms: readonly RoomInfo[], sessionsByDevice: PiSidebarSourceInput["sessionsByDevice"],
  selected?: { deviceId: string; rows: readonly ListedSession[] },
): SessionDirectory {
  const ordered = sortShellDevices(devices)
  return { devices: ordered, sessions: sidebarSessionsOf(ordered, rooms, sessionsByDevice, selected) }
}

/**
 * Resolve a sidebar session key ("<deviceId>::<sessionId>", or a bare
 * session id as passed by the search overlay) back to its merged row.
 * Returns null when the key names nothing currently listed (stale key,
 * device list not loaded yet). Callers must go through this instead of
 * handing a bare id to selectListedSession, whose contract requires the
 * row object itself.
 */
export function sidebarRowForKey(
  devices: readonly Device[],
  rooms: readonly RoomInfo[],
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[] | undefined>>,
  key: string,
): PiDeviceListedSession | null {
  const at = key.indexOf("::")
  const deviceId = at >= 0 ? key.slice(0, at) : null
  const id = at >= 0 ? key.slice(at + 2) : key
  if (!id) return null
  return sidebarSessionsOf(devices, rooms, sessionsByDevice).find((s) => s.id === id && (!deviceId || s.deviceId === deviceId)) ?? null
}

/** Session count per device (for device rows in display options) */
export function sessionCountsOf(sessions: readonly Pick<PiDeviceListedSession, "deviceId">[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of sessions) out[s.deviceId] = (out[s.deviceId] ?? 0) + 1
  return out
}

/** Matches KIND_PRIORITY in relay/attention.ts (not exported there) */
const PRIORITY: Record<AttentionKind, number> = { waiting: 0, error: 1, "device-offline": 2, done: 3 }

/** Detail copy for device-offline items (matches attention.ts) */
const OFFLINE_DETAIL = t("Device is disconnected; reopen attach on the computer to resume")

/**
 * G2: add one device-offline item per offline device (skipping any existing `device:<id>` and unregistered devices with no identity).
 * Items for unselected devices have no room association: roomId is "" (selected device follows attention.ts with current roomId).
 */
export function attentionWithOfflineDevices(
  items: readonly AttentionItem[],
  devices: readonly Pick<Device, "id" | "name" | "online">[],
): AttentionItem[] {
  const have = new Set(items.map((item) => item.key))
  const extra: AttentionItem[] = []
  for (const device of devices) {
    if (device.online || device.id === UNREGISTERED_DEVICE_ID) continue
    const key = `device:${device.id}`
    if (have.has(key)) continue
    have.add(key)
    extra.push({ key, kind: "device-offline", roomId: "", deviceId: device.id, dialogId: null, title: device.name || t("Device"), detail: OFFLINE_DETAIL, at: 0 })
  }
  if (!extra.length) return [...items]
  return [...items, ...extra].sort(
    (a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )
}

/**
 * Badge count for mobile conversation back button (matches shared/adapters.ts piOtherAttentionCount): excludes current session items
 * and "device-offline" for the current session's device (already shown as offline on the page).
 */
export function otherAttentionCount(items: readonly AttentionItem[], currentRoomId: string, currentDeviceId: string | null): number {
  return items.filter((a) => a.roomId !== currentRoomId && !(a.kind === "device-offline" && currentDeviceId != null && a.deviceId === currentDeviceId)).length
}

/** Relay slice expected by sidebarDataOf (field names match useRelay return) */
export type PiSidebarSourceInput = {
  devices: readonly Device[]
  rooms: readonly RoomInfo[]
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[] | undefined>>
  roomId: string
  dialogs: AttentionSnapshot["dialogs"]
  uiPrompt: AttentionSnapshot["uiPrompt"]
  turnEnd: AttentionSnapshot["turnEnd"]
  roomTurnEnds: AttentionSnapshot["roomTurnEnds"]
  /** Inbox ledger slice (D-section 1): optional -- uses ledger when present, falls back to summary when omitted (legacy wiring) */
  inbox?: AttentionSnapshot["inbox"]
  selectedDevice: AttentionSnapshot["selectedDevice"]
}

export type PiSidebarData = {
  /** Devices ordered via sortShellDevices (online first, then earliest first-connect) */
  devices: Device[]
  /** Sessions across all devices (sidebarSessionsOf) */
  sessions: PiDeviceListedSession[]
  /** Attention items: attentionItemsOf (inputs match shell/Sidebar.tsx) + G2 */
  attention: AttentionItem[]
}

/**
 * Replace session titles on attention items with the matching sidebar row title (attentionItemsOf only sees rooms, whereas sidebar rows also merge
 * session list entries and same-folder timestamp suffixes) so both surfaces agree. Device-offline titles stay as device names.
 */
export function attentionTitledBySessions(items: readonly AttentionItem[], sessions: readonly PiDeviceListedSession[]): AttentionItem[] {
  if (!items.some((item) => item.kind !== "device-offline" && item.roomId)) return [...items]
  const rowById = new Map<string, PiDeviceListedSession>()
  for (const s of sessions) if (!rowById.has(s.id)) rowById.set(s.id, s)
  return items.map((item) => {
    if (item.kind === "device-offline" || !item.roomId) return item
    const row = rowById.get(item.roomId)
    if (!row || (item.deviceId && row.deviceId !== item.deviceId) || row.title === item.title) return item
    return { ...item, title: row.title }
  })
}

/** Shared slice for sidebar, search, session menu, and topbar: devices, all-device sessions, and attention */
export function sidebarDataOf(r: PiSidebarSourceInput, directory?: SessionDirectory): PiSidebarData {
  const { devices, sessions } = directory ?? sessionDirectoryOf(r.devices, r.rooms, r.sessionsByDevice)
  const attention = attentionWithOfflineDevices(
    attentionTitledBySessions(
      attentionItemsOf({
        currentRoomId: r.roomId,
        rooms: r.rooms,
        dialogs: r.dialogs,
        uiPrompt: r.uiPrompt,
        turnEnd: r.turnEnd,
        roomTurnEnds: r.roomTurnEnds,
        inbox: r.inbox,
        selectedDevice: r.selectedDevice,
      }),
      sessions,
    ),
    devices,
  )
  return { devices, sessions, attention }
}

/** Relay actions needed by openSessionRow (matches useRelay) */
export type PiOpenSessionRelay = {
  roomId: string
  selectedDeviceId: string | null
  selectDevice: (id: string) => void
  selectRoom: (id: string, expected?: PiDeviceListedSession) => void
  selectListedSession: (row: ListedSession) => void
}

/**
 * Open a session row (shared by sidebar, Needs Attention, search results, and session menu "Open session"):
 * if on another device, calls selectDevice first (sync); subscribes to openable rooms (selectRoom) or locally selects unloaded rows (selectListedSession, loaded on first send);
 * leaves relay alone if already active. Calls onOpened last (switches to session view).
 */
export function openSessionRow(relay: PiOpenSessionRelay, row: PiDeviceListedSession, onOpened: () => void): void {
  if (row.id !== relay.roomId || (!!row.deviceId && row.deviceId !== relay.selectedDeviceId)) {
    if (row.deviceId && row.deviceId !== relay.selectedDeviceId) relay.selectDevice(row.deviceId)
    if (row.openable) relay.selectRoom(row.id, row)
    else relay.selectListedSession(row)
  }
  onOpened()
}

/**
 * Input adapter for single-line status (design D sections 2.2/2.4), shared by desktop sidebar and mobile list:
 * prefers RoomInfo facts (online/busy/waiting/waitingPrompt/lastEvent), falling back to ListedSession online/busy/updatedAt when no room exists;
 * unread turn ends come from the other-room tracker AttentionTurnEnd (absent for active room, naturally null=read).
 * Pure roomStatusLine logic lives in relay/roomStatus.ts; this only assembles inputs.
 */
export function sessionStatusLineOf(input: {
  room?: RoomInfo | null
  session?: Pick<ListedSession, "online" | "busy" | "updatedAt"> | null
  turnEnd?: AttentionTurnEnd | null
  now: number
}): RoomStatusLine {
  const { room, session, turnEnd, now } = input
  return roomStatusLine(
    {
      online: room ? room.online : (session?.online ?? false),
      busy: room ? room.busy : (session?.busy ?? false),
      waiting: room?.waiting ?? null,
      waitingPrompt: room?.waitingPrompt ?? null,
      lastTurnEnd: turnEnd ? { kind: turnEnd.error ? "error" : "done", at: turnEnd.at } : null,
      lastEvent: room?.lastEvent ?? null,
      // Same timestamp as trailing time column: list rows already merge roomActivityAt into updatedAt; use room directly only when no list row exists
      lastActivity: session ? session.updatedAt : room ? roomActivityAt(room) : 0,
    },
    now,
  )
}
