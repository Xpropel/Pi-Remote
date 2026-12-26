/** Device-bound removal and restoration. Only an authoritative update or
 * a checked answer can retire local data. An absent list item cannot. */
import { DATA_LIMITS, isUpdateFrame, type SessionCheck } from "./data/contract.generated.ts"
import type { DraftTable } from "./drafts.ts"
import { roomDeviceId, type RoomInfo, type SessionEntry } from "./devices.ts"

/** Internal set of IDs owned by one computer. */
export type SessionRemoved = { deviceId: string; ids: string[] }
export const SESSION_REMOVED_MAX_IDS = DATA_LIMITS.check

/** Reject a malformed event in full. In particular never trim an ID,
 * truncate the event, or allow one ID to be both deleted and restored. */
export function parseSessionUpdate(frame: unknown): SessionCheck | null {
  if (!isUpdateFrame(frame) || frame.op !== "sessions.check") return null
  const { removed, restored, pending } = frame.data
  const count = removed.length + restored.length
  if (pending.length || !count || count > SESSION_REMOVED_MAX_IDS) return null
  const ids = new Set([...removed, ...restored.map(([id]) => id)])
  return ids.size === count ? frame.data : null
}

/**
 * B1 (full-snapshot race under latency): session ids already purged by a removal update on each device.
 * Purge is permanent, so late sessions.list snapshots must never re-add them (kept for the lifetime of the page).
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
 * B1: strip already-purged sessions before applying a sessions.list snapshot.
 * Covers the race where a removal update arrives while sessions.list is in flight; the reverse order is handled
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

/** Only an authoritative state change or a new connection retires a
 * deletion fence. A partial sessions.list snapshot cannot do this. */
export function restoreSessions(table: PurgedSessionTable, restored: SessionRemoved): PurgedSessionTable {
  const current = table.get(restored.deviceId)
  if (!current || !restored.ids.some(id => current.has(id))) return table
  const next = new Map(table)
  const retained = new Set(current)
  for (const id of restored.ids) retained.delete(id)
  if (retained.size) next.set(restored.deviceId, retained)
  else next.delete(restored.deviceId)
  return next
}

type StoredBindings = { readonly byRoom: Readonly<Record<string, readonly {
  roomId: string; deviceId?: string; accountId?: string; relayId?: string
}[]>> }

export function sessionChecks(keys: string[], queue: StoredBindings, relay: string, account: string) {
  const groups = new Map<string, Set<string>>()
  const add = (id: unknown, device: unknown, owner: unknown, endpoint: unknown) => {
    if (!relay || relay !== endpoint || !account || account !== owner) return
    if (typeof device !== "string" || !device || device.length > 256) return
    if (typeof id !== "string" || !/^[\w.-]{1,128}$/.test(id) || id === "." || id === "..") return
    if (!groups.has(device)) groups.set(device, new Set())
    groups.get(device)!.add(id)
  }
  for (const key of keys) {
    try {
      const v = JSON.parse(key)
      if (Array.isArray(v) && (v.length === 4 || v.length === 5)) add(v[0], v[1], v[2], v[3])
    } catch { /* Old, unscoped drafts cannot establish ownership. */ }
  }
  for (const entries of Object.values(queue.byRoom)) {
    for (const item of entries) add(item.roomId, item.deviceId, item.accountId, item.relayId)
  }
  const frames: Array<{ deviceId: string; ids: string[] }> = []
  for (const [deviceId, ids] of groups) {
    const ordered = [...ids].sort()
    for (let i = 0; i < ordered.length; i += SESSION_REMOVED_MAX_IDS) {
      frames.push({ deviceId, ids: ordered.slice(i, i + SESSION_REMOVED_MAX_IDS) })
    }
  }
  return frames
}
