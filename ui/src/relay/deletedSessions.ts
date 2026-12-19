/**
 * Sessions deleted from web UI (P8 R25, orch 10-26 00:40). Pure functions, directly loadable with node --test; storage injected (pass null if unavailable).
 * - Why: relay keeps offline rooms in roster until evicted (rooms.evictIdle: offline, no viewers, idle > roomIdleEvictMs, default 6h);
 *   deleting the session file and tombstoning the index does not remove it from roster. mergeDeviceSessions also shows unindexed offline rooms as viewable,
 *   so deleted sessions return to the sidebar under the pi label (remote R25 re-check B / C).
 * - Approach: record deleted session id in localStorage after success, expiring after 6h (pruned on read). Shared across all tabs in the same browser
 *   like P6 prefs. Hide offline rooms matching these ids in roster; never hide online rooms (pi has them open);
 *   also keep the room currently open in this tab (so deleting from another tab does not yank content mid-view; pruned on next roster after leaving).
 * - Limitation: other devices (e.g. phone) lack this record and still see the row for 6h. True fix belongs in relay (R2/protocol-followups.md "P5 add-on" F-R7).
 */
export const DELETED_SESSIONS_KEY = "pi_remote_deleted_sessions"
export const DELETED_SESSION_TTL_MS = 6 * 60 * 60 * 1000
/** Long retention for "remove from this list only" (1 year). */
export const HIDDEN_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000

export type DeletedSessionsStorage = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function write(storage: DeletedSessionsStorage, live: ReadonlyMap<string, number>): void {
  try {
    if (live.size) storage.setItem(DELETED_SESSIONS_KEY, JSON.stringify(Object.fromEntries(live)))
    else storage.removeItem(DELETED_SESSIONS_KEY)
  } catch {
    // Private mode / quota full: ignore write failure; at worst the row lingers slightly longer in sidebar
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
export function withoutDeletedRooms<T extends { id: string; online: boolean }>(
  rooms: T[],
  deleted: { has(id: string): boolean; readonly size: number },
  keepId: string | null = null,
): T[] {
  if (!deleted.size) return rooms
  const next = rooms.filter((room) => room.online || (!!keepId && room.id === keepId) || !deleted.has(room.id))
  return next.length === rooms.length ? rooms : next
}
