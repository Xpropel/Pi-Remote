import type { RosterData } from "./data/contract.generated.ts"
import { historyRevision } from "./data/sessionAccess.ts"
import { withoutDeletedRooms, type SessionOwner } from "./deletedSessions.ts"
import { parseDevice, parseRoom, roomDeviceId, withRoomDevices, type Device, type RoomInfo } from "./devices.ts"
import { parseInboxEntry, type InboxEntry } from "./inbox.ts"

type Hidden = Pick<ReadonlySet<string>, "size" | "has">
type Removed = (device: string, room: string) => boolean

function retain<T>(before: T[], next: T[]) {
  return before.length === next.length && next.every((row, index) => row === before[index]) ? before : next
}

// One cache per authenticated connection. A roster patch preserves wire
// row identity only for untouched records. Never match by room ID alone.
function views({ relayId, accountId }: SessionOwner) {
  return {
    relayId, accountId,
    positions: new Map<string, number>(),
    rawRooms: [] as RosterData["rooms"],
    devices: new WeakMap<RosterData["devices"][number], Device>(),
    inbox: new WeakMap<RosterData["inbox"][number], InboxEntry>(),
    list: [] as RoomInfo[],
    nextDevices: [] as Device[],
    entries: [] as InboxEntry[],
  }
}

export function createRosterProjection() {
  let view: ReturnType<typeof views> | undefined
  return function project(
    roster: RosterData, owner: SessionOwner, hidden: Hidden, openId: string | null, isRemoved: Removed,
  ) {
    if (!view || view.relayId !== owner.relayId || view.accountId !== owner.accountId) view = views(owner)
    const attached: Device[] = []
    const allowed = new Map<string, string>()
    for (const raw of roster.devices) {
      let device = view.devices.get(raw)
      if (!device) {
        const parsed = parseDevice(raw)
        if (!parsed) continue
        parsed.accountId = owner.accountId
        device = parsed
        view.devices.set(raw, device)
      }
      attached.push(device)
      const revision = historyRevision(device)
      if (revision) allowed.set(device.id, revision)
    }
    view.nextDevices = retain(view.nextDevices, withRoomDevices(attached, roster.rooms))

    // Recheck visibility every time. Hidden sessions, purges, and grants
    // can change without replacing a single wire room.
    const candidates = withoutDeletedRooms(roster.rooms, hidden, openId, owner)
    const list: RoomInfo[] = []
    let sameOrder = true
    for (const raw of candidates) {
      const deviceId = roomDeviceId(raw)
      const revision = allowed.get(deviceId)
      if (!raw.online && (!revision || isRemoved(deviceId, raw.id))) continue
      // A regular patch keeps the same slot. On removal or reorder use
      // the previous ID index to find a candidate, then check wire identity.
      const slot = list.length
      if (sameOrder && view.rawRooms[slot]?.id !== raw.id) sameOrder = false
      const prior = sameOrder ? slot : view.positions.get(raw.id)
      let room = prior !== undefined && view.rawRooms[prior] === raw ? view.list[prior] : undefined
      if (!room || room.accessRevision !== revision) {
        room = parseRoom(raw)
        room.accessRevision = revision
      }
      list.push(room)
    }
    const positions = sameOrder && list.length === view.list.length ? view.positions : new Map<string, number>()
    if (positions !== view.positions) {
      for (let i = 0; i < list.length; i++) positions.set(list[i].id, i)
    }
    view.positions = positions
    view.rawRooms = list.length === candidates.length ? candidates : candidates.filter(row => positions.has(row.id))
    view.list = retain(view.list, list)

    const entries: InboxEntry[] = []
    for (const raw of roster.inbox) {
      const cached = view.inbox.get(raw)
      const item = cached ?? parseInboxEntry(raw)
      if (!item || item.accountId !== owner.accountId) continue
      const slot = positions.get(item.roomId)
      if (slot === undefined) {
        if (!item.deviceId || !allowed.has(item.deviceId)) continue
      } else if (item.deviceId && item.deviceId !== roomDeviceId(list[slot])) continue
      if (!cached) view.inbox.set(raw, item)
      entries.push(item)
    }
    view.entries = retain(view.entries, entries)
    return {
      list: view.list, nextDevices: view.nextDevices, rawRooms: view.rawRooms, entries: view.entries,
      positions: view.positions as ReadonlyMap<string, number>,
    }
  }
}
