import { roomDeviceId, type RoomInfo } from "./devices.ts"

/** Browser-local data follows a specific copy of a session. The account and
 * device are reported by the relay. Never use a token as a storage key. */
export type SessionTarget = { deviceId: string; accountId: string; relayId: string; clearedAt?: number; accessRevision?: string | null; enc?: boolean }

export type ExpectedSession = {
  expectedDeviceId: string
  expectedAccountId: string
  expectedClearedAt: number
  expectedAccessRevision?: string
}

/** The relay checks all four coordinates before delivering any operation.
 * An extension with no confirmed history policy can only serve a live room. */
export function expectedSession(target: Omit<SessionTarget, "relayId">): ExpectedSession {
  return {
    expectedDeviceId: target.deviceId,
    expectedAccountId: target.accountId,
    expectedClearedAt: target.clearedAt ?? 0,
    ...(target.accessRevision && { expectedAccessRevision: target.accessRevision }),
  }
}

export function relayStorageId(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url)
    return protocol + "//" + host + pathname
  } catch {
    return ""
  }
}

export function roomTarget(room: Pick<RoomInfo, "deviceId" | "accountId" | "clearedAt" | "accessRevision" | "enc"> | undefined, relayId: string): SessionTarget | null {
  return room ? {
    deviceId: roomDeviceId(room), accountId: room.accountId || "admin", relayId,
    ...(room.enc !== undefined && { enc: room.enc }),
    ...(room.clearedAt ? { clearedAt: room.clearedAt } : {}),
    ...("accessRevision" in room && { accessRevision: room.accessRevision ?? null }),
  } : null
}

export function sameOwner(a: Partial<SessionTarget>, b: SessionTarget | null): boolean {
  return !!b && a.deviceId === b.deviceId && a.accountId === b.accountId && a.relayId === b.relayId
}

export function sameSession(a: Partial<SessionTarget>, b: SessionTarget | null): boolean {
  return sameOwner(a, b) && (a.clearedAt || 0) === (b?.clearedAt || 0)
}

/** A persisted draft belongs to the same physical session, but automatic
 * delivery must also stay within the approval that created the message. */
export function sameTarget(a: Partial<SessionTarget>, b: SessionTarget | null): boolean {
  return sameSession(a, b) && a.accessRevision === b?.accessRevision && (!a.enc || b?.enc === true)
}
