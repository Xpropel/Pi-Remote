import { historyRevision, replacedRoomIds, retiredHistory, type HistoryDevice } from "./data/sessionAccess.ts"
import { roomDeviceId, type RoomInfo, type SessionEntry } from "./devices.ts"
import type { InboxEntry } from "./inbox.ts"
import type { ArchiveSession } from "./sessionArchive.ts"
import type { SessionTarget } from "./sessionTarget.ts"

export type RosterView = {
  list: readonly RoomInfo[]
  nextDevices: readonly HistoryDevice[]
  positions?: ReadonlyMap<string, number>
}

type Selection = {
  roomId: string
  selectedDeviceId: string | null
  draft: SessionTarget | null
  lazy: { id: string; deviceId: string; clearedAt?: number; firstMessageEnc?: string | null } | null
}

function findRoom(view: RosterView, id: string) {
  if (!id) return
  if (!view.positions) return view.list.find(room => room.id === id)
  const slot = view.positions.get(id)
  return slot === undefined ? undefined : view.list[slot]
}

/** Determine all changes before any listener can observe the new roster.
 * A missing room may still be an authorized archived conversation.
 * A newer generation on the same computer is a different conversation. */
export function rosterAccess(
  rooms: readonly RoomInfo[], devices: readonly HistoryDevice[], next: RosterView,
  { roomId, selectedDeviceId, draft, lazy }: Selection, limited: boolean,
) {
  const retired = retiredHistory(devices, next.nextDevices)
  const expired = replacedRoomIds(rooms, next.list, next.positions)
  const previous = roomId ? rooms.find(room => room.id === roomId) : undefined
  const current = findRoom(next, roomId)
  const owner = draft ?? previous
  const activeDevice = lazy?.deviceId || owner?.deviceId || selectedDeviceId
  const ownerChanged = owner && current && (owner.deviceId !== current.deviceId ||
    owner.accountId !== current.accountId || (owner.clearedAt ?? 0) !== (current.clearedAt ?? 0))
  const unverified = roomId && !current && (limited || !historyRevision(next.nextDevices.find(d => d.id === activeDevice)))
  // An unloaded preview deliberately has no socket room. A live copy
  // on another computer can have the same session ID.
  const live = lazy && findRoom(next, lazy.id)
  const replaced = lazy && live && roomDeviceId(live) === lazy.deviceId &&
    (live.clearedAt ?? 0) > (lazy.clearedAt ?? 0) ? lazy : null
  const withdrawn = !!(ownerChanged || unverified || replaced || (activeDevice && retired.has(activeDevice)))
  if (retired.size) for (const room of rooms) if (retired.has(roomDeviceId(room))) expired.add(room.id)
  if (withdrawn && roomId) expired.add(roomId)
  if (replaced) expired.add(replaced.id)
  return { previous, current, retired, expired, withdrawn, replaced }
}

type Change = ReturnType<typeof rosterAccess>

/** Only evict confirmed obsolete copies. Disappearing from a partial list
 * is insufficient evidence to discard an offline preview. */
export function pruneRosterArchives(
  archives: Map<string, ArchiveSession>, next: RosterView, retired: ReadonlySet<string>,
) {
  const size = archives.size
  for (const [key, entry] of archives) {
    const deviceId = key.slice(0, key.indexOf("\n"))
    const room = findRoom(next, entry.id)
    if (retired.has(deviceId) || (room && roomDeviceId(room) === deviceId &&
        (room.clearedAt ?? 0) > (entry.clearedAt ?? 0))) archives.delete(key)
  }
  return archives.size !== size
}

export function retiredCiphertexts(
  { retired, expired, replaced }: Change, rooms: readonly RoomInfo[],
  histories: Readonly<Record<string, readonly SessionEntry[]>>, inbox: readonly InboxEntry[],
) {
  const texts = new Set<string>()
  if (replaced?.firstMessageEnc) texts.add(replaced.firstMessageEnc)
  for (const room of rooms) {
    if (!expired.has(room.id)) continue
    if (room.firstMessageEnc) texts.add(room.firstMessageEnc)
    if (room.waitingPrompt?.titleEnc) texts.add(room.waitingPrompt.titleEnc)
    for (const item of room.waiting ?? []) if (item.titleEnc) texts.add(item.titleEnc)
  }
  for (const id of retired) {
    for (const row of histories[id] ?? []) if (row.firstMessageEnc) texts.add(row.firstMessageEnc)
  }
  for (const item of inbox) {
    if (item.titleEnc && (expired.has(item.roomId) || (item.deviceId && retired.has(item.deviceId)))) texts.add(item.titleEnc)
  }
  return texts
}
