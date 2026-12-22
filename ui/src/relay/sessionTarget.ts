import { roomDeviceId, type RoomInfo } from "./devices.ts"

/** Browser-local data follows a specific copy of a session. The account and
 * device are reported by the relay. Never use a token as a storage key. */
export type SessionTarget = { deviceId: string; accountId: string; relayId: string; clearedAt?: number }

export function relayStorageId(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url)
    return protocol + "//" + host + pathname
  } catch {
    return ""
  }
}

export function roomTarget(room: Pick<RoomInfo, "deviceId" | "accountId" | "clearedAt"> | undefined, relayId: string): SessionTarget | null {
  return room ? {
    deviceId: roomDeviceId(room), accountId: room.accountId || "admin", relayId,
    ...(room.clearedAt ? { clearedAt: room.clearedAt } : {}),
  } : null
}

export function sameOwner(a: Partial<SessionTarget>, b: SessionTarget | null): boolean {
  return !!b && a.deviceId === b.deviceId && a.accountId === b.accountId && a.relayId === b.relayId
}

export function sameTarget(a: Partial<SessionTarget>, b: SessionTarget | null): boolean {
  return sameOwner(a, b) && (a.clearedAt || 0) === (b?.clearedAt || 0)
}
