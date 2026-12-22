/**
 * Temporary suppression after a legacy deletion and explicit browser-only
 * hiding share this table. Current entries belong to one relay, account
 * and device. Old bare ids remain readable until their original expiry.
 */
import type { SessionTarget } from "./sessionTarget.ts"
import { roomDeviceId } from "./devices.ts"

export type SessionOwner = Pick<SessionTarget, "accountId" | "relayId">
export const DELETED_SESSIONS_KEY = "pi_remote_deleted_sessions"
export const DELETED_SESSION_TTL_MS = 6 * 60 * 60 * 1000
/** Long retention for "remove from this list only" (1 year). */
export const HIDDEN_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000

export type DeletedSessionsStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function write(storage: DeletedSessionsStorage, live: ReadonlyMap<string, number>): boolean {
  try {
    if (live.size) storage.setItem(DELETED_SESSIONS_KEY, JSON.stringify(Object.fromEntries(live)))
    else storage.removeItem(DELETED_SESSIONS_KEY)
    return true
  } catch {
    return false
  }
}

/** Read non-expired records (session id → expiry ms). Prune expired/invalid entries and rewrite; delete key if empty */
export function readDeletedSessions(storage: DeletedSessionsStorage | null, now: number): Map<string, number> {
  const live = new Map<string, number>()
  if (!storage) return live
  let raw: string | null = null
  try {
    raw = storage.getItem(DELETED_SESSIONS_KEY)
  } catch {
    return live
  }
  if (!raw) return live
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }
  let dropped = !parsed || typeof parsed !== "object" || Array.isArray(parsed)
  if (!dropped) {
    for (const [id, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (id && typeof until === "number" && Number.isFinite(until) && until > now) live.set(id, until)
      else dropped = true
    }
  }
  if (dropped) write(storage, live)
  return live
}

/** Record a just-deleted session (expires after ttl, default 6h); return all still-valid records */
export function rememberDeletedSession(storage: DeletedSessionsStorage | null, id: string, now: number, ttl: number = DELETED_SESSION_TTL_MS): Map<string, number> {
  const live = readDeletedSessions(storage, now)
  if (!id) return live
  live.set(id, now + ttl)
  if (storage) write(storage, live)
  return live
}

export function hiddenKey(id: string, target: SessionTarget): string {
  return JSON.stringify([id, target.deviceId, target.accountId, target.relayId])
}

function readCurrent(storage: DeletedSessionsStorage | null): Map<string, number> | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(DELETED_SESSIONS_KEY)
    const data = raw === null ? {} : JSON.parse(raw)
    if (!data || typeof data !== "object" || Array.isArray(data)) return null
    const now = Date.now()
    return new Map(Object.entries(data).filter((entry): entry is [string, number] =>
      typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > now))
  } catch { return null }
}

export function rememberHidden(
  storage: DeletedSessionsStorage | null, id: string, target: SessionTarget,
): Map<string, number> | null {
  const entries = readCurrent(storage)
  if (!storage || !entries) return null
  entries.set(hiddenKey(id, target), Date.now() + HIDDEN_SESSION_TTL_MS)
  return write(storage, entries) ? entries : null
}

/** Clear only this device. Missing ids means a user chose to show all
 * manually hidden sessions. Short legacy deletion guards stay intact. */
export function clearHidden(
  storage: DeletedSessionsStorage | null, target: SessionTarget,
  ids?: readonly string[], legacy?: ReadonlySet<string>,
): number | null {
  const entries = readCurrent(storage)
  if (!storage || !entries) return null
  let count = 0
  const wanted = ids ? new Set(ids) : null
  for (const [key, until] of entries) {
    if (!ids && until <= Date.now() + DELETED_SESSION_TTL_MS) continue
    if (!key.startsWith("[")) {
      if (!legacy?.has(key)) continue
    } else {
      let record
      try { record = JSON.parse(key) } catch { continue }
      if (!Array.isArray(record) || !record[0] || key !== hiddenKey(record[0], target)) continue
      if (wanted && !wanted.has(record[0])) continue
    }
    entries.delete(key)
    count++
  }
  return !count || write(storage, entries) ? count : null
}

export function hiddenFor(deleted: ReadonlyMap<string, number>, target: SessionTarget) {
  return { size: deleted.size, has: (id: string) => deleted.has(id) || deleted.has(hiddenKey(id, target)) }
}

/**
 * Remove deleted sessions from session list (get_sessions): relay index is tombstoned so fresh lists omit them;
 * this covers stale lists in other tabs (filtered on storage event) and immediate refetches before index updates.
 * Return the same array reference if nothing is removed.
 */
export function withoutDeletedSessions<T extends { id: string }>(sessions: T[], deleted: { has(id: string): boolean; readonly size: number }): T[] {
  if (!deleted.size) return sessions
  const next = sessions.filter((session) => !deleted.has(session.id))
  return next.length === sessions.length ? sessions : next
}

/**
 * Remove deleted sessions offline rooms from roster: always keep online rooms and the open room (keepId).
 * Return the same array reference if nothing is removed (callers use it to skip setRooms).
 */
export function withoutDeletedRooms<T extends { id: string; online: boolean; deviceId?: string; accountId?: string }>(
  rooms: T[],
  deleted: { has(id: string): boolean; readonly size: number },
  keepId: string | null = null,
  owner?: SessionOwner,
): T[] {
  if (!deleted.size) return rooms
  const next = rooms.filter(room => {
    if (room.online || (keepId && room.id === keepId)) return true
    if (deleted.has(room.id)) return false
    return !owner || !deleted.has(hiddenKey(room.id, {
      deviceId: roomDeviceId(room), accountId: room.accountId || owner.accountId, relayId: owner.relayId,
    }))
  })
  return next.length === rooms.length ? rooms : next
}
