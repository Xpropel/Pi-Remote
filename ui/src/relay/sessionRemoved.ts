/**
 * Local cleanup when a session is purged on the server (P9 B, session.purge / session_removed): pure functions tested with node --test.
 *
 * After the device confirms deletion, relay purges all server copies and broadcasts `session_removed{deviceId,ids}` to
 * session.purge viewers. Clients remove the session from five surfaces: sessionsByDevice, offline rooms, archives cache,
 * room-keyed drafts (drafts.ts), and redirect away if the deleted session is currently open.
 *
 * This file handles pure data transforms only (returning input references unchanged when unmodified so callers can skip setState)
 * plus frame validation (invalid frames dropped whole). Side effects stay in useRelay.
 */
import type { DraftTable } from "./drafts.ts"
import { roomDeviceId, type RoomInfo, type SessionEntry } from "./devices.ts"

/** session_removed frame payload (`{ type, deviceId, ids }`, protocol §4.3). */
export type SessionRemoved = { deviceId: string; ids: string[] }

/** Max ids accepted per frame to guard against malformed payloads. */
export const SESSION_REMOVED_MAX_IDS = 200

/**
 * Validate a session_removed frame: non-empty deviceId and deduplicated array of valid session ids
 * (alphanumeric, `_`, `-`, length 1-200).
 */
export function parseSessionRemoved(msg: { deviceId?: unknown; ids?: unknown }): SessionRemoved | null {
  const deviceId = typeof msg.deviceId === "string" ? msg.deviceId.trim() : ""
  if (!deviceId) return null
  const raw = Array.isArray(msg.ids) ? msg.ids : []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (ids.length >= SESSION_REMOVED_MAX_IDS) break
    if (typeof item !== "string" || !item || seen.has(item)) continue
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(item)) continue
    seen.add(item)
    ids.push(item)
  }
  return ids.length ? { deviceId, ids } : null
}

/**
 * B1 (full-snapshot race under latency): session ids already purged by session_removed on each device.
 * Purge is permanent, so late get_sessions snapshots must never re-add them (kept for the lifetime of the page).
 */
export type PurgedSessionTable = ReadonlyMap<string, ReadonlySet<string>>

export function createPurgedSessionTable(): PurgedSessionTable {
  return new Map()
}

/**
 * Record purged session ids without mutating input; returns original table reference if nothing was added.
 * Duplicate idempotent notices are no-ops.
 */
export function rememberPurgedSessions(table: PurgedSessionTable, deviceId: string, ids: readonly string[]): PurgedSessionTable {
  const key = String(deviceId || "").trim()
  if (!key || !ids.length) return table
  const prev = table.get(key)
  let added: Set<string> | null = null
  let seen: ReadonlySet<string> | undefined = prev
  for (const id of ids) {
    if (!id || seen?.has(id)) continue
    added ??= new Set(prev)
    added.add(id)
    seen = added
  }
  if (!added) return table
  const next = new Map(table)
  next.set(key, added)
  return next
}

/** Purged id set for a device (or undefined), passed directly to withoutPurgedSessions. */
export function purgedIdsOf(table: PurgedSessionTable, deviceId: string): ReadonlySet<string> | undefined {
  return table.get(String(deviceId || "").trim())
}

/**
 * B1: strip already-purged sessions before applying a get_sessions snapshot.
 * Covers the race where session_removed arrives while get_sessions is in flight; the reverse order is handled
 * by withoutRemovedSessions. Returns the original array reference when unchanged.
 */
export function withoutPurgedSessions<T extends Pick<SessionEntry, "id">>(
  list: readonly T[] | undefined,
  ids: ReadonlySet<string> | undefined,
): readonly T[] | undefined {
  if (!ids || !ids.size || !list?.length) return list
  const kept = list.filter((item) => !ids.has(item.id))
  return kept.length === list.length ? list : kept
}

/** Filter removed ids from a session list; returns the original array reference if unchanged. */
export function withoutRemovedSessions<T extends Pick<SessionEntry, "id">>(list: readonly T[] | undefined, ids: ReadonlySet<string>): readonly T[] | undefined {
  if (!list || !list.length) return list
  const kept = list.filter((item) => !ids.has(item.id))
  return kept.length === list.length ? list : kept
}

/**
 * Roster cleanup: drop offline rooms matching these ids on the given device (keep online rooms and other devices intact;
 * matches relay purgeSessions). Returns the original array reference if unchanged.
 */
export function withoutRemovedRooms(rooms: readonly RoomInfo[], deviceId: string, ids: ReadonlySet<string>): RoomInfo[] {
  if (!rooms.length) return rooms as RoomInfo[]
  const kept = rooms.filter((room) => room.online || !ids.has(room.id) || roomDeviceId(room) !== deviceId)
  return kept.length === rooms.length ? (rooms as RoomInfo[]) : kept
}

/** Cache keys for session archive bodies (useRelay archivesRef uses `${deviceId}\n${id}`). */
export function archiveKeysOf(deviceId: string, ids: readonly string[]): string[] {
  return ids.map((id) => `${deviceId}\n${id}`)
}

/** Room-keyed drafts table: delete entries for removed sessions; returns original reference if unchanged. */
export function withoutRemovedDrafts(table: DraftTable, ids: ReadonlySet<string>): DraftTable {
  const keys = Object.keys(table)
  if (!keys.length) return table
  const next: DraftTable = { ...table }
  let changed = false
  for (const id of ids) {
    if (next[id]) {
      delete next[id]
      changed = true
    }
  }
  return changed ? next : table
}

/**
 * Pick fallback session when the active one is deleted: most recent remaining session on the same device
 * (preferring one with a room), or null if none remain. Used by removalTargetOf.
 */
export function fallbackSessionOf(
  sessions: readonly Pick<SessionEntry, "id">[] | undefined,
  knownRoomIds: ReadonlySet<string>,
  removed: ReadonlySet<string>,
): string | null {
  const rest = (sessions ?? []).filter((item) => item.id && !removed.has(item.id))
  if (!rest.length) return null
  const withRoom = rest.find((item) => knownRoomIds.has(item.id))
  return (withRoom ?? rest[0]).id
}

/**
 * Destination after the active session is deleted (spec §4.7.1 #5): switch to another session on the same device,
 * or open the new-session view if none remain. Pure decision; caller performs side effects (PiAppBody switches ui.view).
 */
export type RemovalTarget = { kind: "switch"; id: string } | { kind: "new-session" }

export function removalTargetOf(
  sessions: readonly Pick<SessionEntry, "id">[] | undefined,
  knownRoomIds: ReadonlySet<string>,
  removed: ReadonlySet<string>,
): RemovalTarget {
  const id = fallbackSessionOf(sessions, knownRoomIds, removed)
  return id ? { kind: "switch", id } : { kind: "new-session" }
}
