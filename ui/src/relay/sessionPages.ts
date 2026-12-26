import { t } from "../i18n/index.ts"
import { errorCode, parseSessionList, RelayError, type SessionEntry } from "./devices.ts"
import { hasCap, type ServerInfo } from "./protocol.ts"
import type { SendRelayQuery, SessionListReply } from "./relayQueries.ts"

const PAGE_LIMIT = 100
const CHANGE_LIMIT = 100 // protocol/v4.json limits.sessionChangesMax
export type SessionPageState = { loaded: number; total: number; hasMore: boolean; loading: boolean; expanded?: boolean; olderCursor?: string }
export type SessionLoad = "ensure" | "refresh" | "more"
type IndexWindow = {
  sessions: SessionEntry[]
  /** IDs whose content was purged locally ahead of the next server revision. */
  withheld?: ReadonlySet<string>
  truncated: boolean
  page?: { revision: string; total: number; nextCursor: string | null }
}
type Read = {
  deviceId: string
  mode: SessionLoad
  paged: boolean
  changes: boolean
  pace: { next: number }
  controller: AbortController
  queued?: SessionLoad
}

export function sessionChangesEnabled(server: ServerInfo) {
  return hasCap(server, "session.pages") && hasCap(server, "session.changes")
}

function invalid(): never {
  throw new RelayError("invalid_response", t("Incomplete server response. Please try again."))
}

function pageMetadata(msg: SessionListReply, deviceId: string) {
  const { revision, total, nextCursor } = msg
  if (msg.deviceId !== deviceId || typeof revision !== "string" || !revision ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      (nextCursor !== null && (typeof nextCursor !== "string" || !nextCursor)) ||
      msg.truncated !== (nextCursor !== null)) invalid()
  return { revision, total, nextCursor }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** Apply a change set to the exact raw window the relay saw. Positions
 * refer to the final window. Filtering hidden rows only happens afterwards.
 * Unmodified rows keep their object identity and their original ordering. */
function applyChanges(
  msg: SessionListReply, page: NonNullable<IndexWindow["page"]>, cached: IndexWindow, loaded: number, deviceId: string,
): IndexWindow {
  const delta = msg.changes
  const base = cached.page
  if (!base || !record(delta) || msg.sessions !== undefined || msg.unchanged !== undefined ||
      delta.baseRevision !== base.revision || page.revision === base.revision ||
      delta.baseCount !== loaded || loaded !== cached.sessions.length + (cached.withheld?.size ?? 0) ||
      !Array.isArray(delta.removed) || !Array.isArray(delta.upsert) ||
      delta.removed.length > CHANGE_LIMIT || delta.upsert.length > CHANGE_LIMIT) invalid()

  const target = loaded === base.total ? page.total : Math.min(loaded, page.total)
  if (msg.truncated !== (target < page.total)) invalid()
  const retained = new Map<string, SessionEntry>()
  for (const row of cached.sessions) retained.set(row.id, row)
  const touched = new Set<string>()
  for (const id of delta.removed) {
    if (typeof id !== "string" || !id || touched.has(id) || (!retained.delete(id) && !cached.withheld?.has(id))) invalid()
    touched.add(id)
  }
  const positions: number[] = []
  const updates: unknown[] = []
  for (const item of delta.upsert) {
    if (!record(item) || !record(item.session)) invalid()
    const { index, session } = item
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
        index >= target || index <= (positions.at(-1) ?? -1)) invalid()
    const id = session.id
    if (typeof id !== "string" || !id.trim() || touched.has(id) ||
        (session.deviceId !== undefined && session.deviceId !== deviceId)) invalid()
    touched.add(id)
    retained.delete(id)
    positions.push(index)
    updates.push(session)
  }
  // No stale preview can return from a hidden slot. Each slot must be
  // explicitly deleted or replaced with a fresh row, including on restore.
  for (const id of cached.withheld ?? []) if (!touched.has(id)) invalid()
  const changed = parseSessionList(updates)
  if (changed.length !== updates.length || retained.size + changed.length !== target) invalid()
  const sessions: SessionEntry[] = []
  let next = 0
  const insert = () => {
    while (positions[next] === sessions.length) sessions.push(changed[next++])
  }
  for (const row of retained.values()) {
    insert()
    sessions.push(row)
  }
  insert()
  if (sessions.length !== target) invalid()
  return { sessions, truncated: !!page.nextCursor, page }
}

function waitForRefill(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }, ms)
    function cancel() {
      clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  })
}

/** Retry only a paged read that the relay explicitly declined before
 * dispatch. Keep the same cursor and allow a small refill margin. */
async function requestPage<T>(read: () => Promise<T>, signal: AbortSignal) {
  for (let retry = 0; ; retry++) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError")
    try {
      return await read()
    } catch (error) {
      if (retry >= 2 || !(error instanceof RelayError) || error.code !== "rate_limited" || !error.retryAfterMs) throw error
      await waitForRefill(error.retryAfterMs + 25, signal)
    }
  }
}

/** Search results never move the ordinary cursor or extend the delta
 * baseline. A concurrently edited library permits one fresh search. */
export async function readSessionMatches(
  send: SendRelayQuery, deviceId: string, query: string, cursor: string, signal: AbortSignal,
) {
  const load = (start?: string) => requestPage(() => send({
    type: "search_sessions", deviceId, query, ...(start && { cursor: start }),
  }, signal), signal)
  let restarted = false
  const page = await load(cursor).catch(error => {
    if (signal.aborted || errorCode(error) !== "stale_cursor") throw error
    restarted = true
    return load()
  })
  const sessions = parseSessionList(page.sessions)
  if (sessions.length !== page.sessions.length || page.nextCursor === cursor) invalid()
  return { sessions, revision: page.revision, nextCursor: page.nextCursor, restarted }
}

/** Assemble an entire window before publishing it. An interrupted refresh,
 * bad cursor or invalid second page must leave all previously visible rows
 * intact. A user asking for more must advance even after a revision change. */
async function readWindow(
  read: Read, cached: IndexWindow | undefined, depth: number, send: SendRelayQuery, restart = false,
): Promise<IndexWindow> {
  const { deviceId, mode, paged, controller: { signal } } = read
  if (!paged) {
    const msg = await send({ type: "get_sessions", deviceId }, signal)
    if (msg.changes !== undefined || !Array.isArray(msg.sessions)) invalid()
    return { sessions: parseSessionList(msg.sessions), truncated: msg.truncated === true }
  }
  const append = !restart && mode === "more" && cached?.page?.nextCursor
  const target = Math.max(1, depth + (mode === "more" ? 1 : 0))
  let previous = append ? cached?.page : undefined
  const rows = previous && cached ? cached.sessions.slice() : []
  const ids = new Set(rows.map(row => row.id))
  const cursors = new Set<string>()
  for (;;) {
    const cursor = previous?.nextCursor
    if (cursor) cursors.add(cursor)
    const ifRevision = !cursor && !restart ? cached?.page?.revision : undefined
    const loaded = read.changes && ifRevision && depth > 0 ? depth : undefined
    const pause = read.pace.next - performance.now()
    if (pause > 0) await waitForRefill(Math.ceil(pause), signal)
    const msg = await requestPage(() => send({
      type: "get_sessions", deviceId, limit: PAGE_LIMIT,
      ...(cursor ? { cursor } : ifRevision ? { ifRevision, ...(loaded && { loaded }) } : {}),
    }, signal), signal)
    const hint = msg.nextReadAfterMs
    if (typeof hint === "number" && Number.isSafeInteger(hint) && hint > 0 && hint <= 1000) {
      read.pace.next = Math.max(read.pace.next, performance.now() + hint + 2)
    }
    const page = pageMetadata(msg, deviceId)
    if (msg.changes !== undefined) {
      if (!loaded || !cached) invalid()
      return applyChanges(msg, page, cached, loaded, deviceId)
    }
    if (msg.unchanged === true) {
      if (!ifRevision || !cached?.page || cached.withheld?.size || msg.sessions !== undefined ||
          page.revision !== ifRevision || page.total !== cached.page.total) invalid()
      // An unchanged reply describes the FIRST page. Keep the deepest
      // cursor, including the end marker if every page was already read.
      return cached
    }
    if (previous && (page.revision !== previous.revision || page.total !== previous.total)) invalid()
    if (!Array.isArray(msg.sessions) || msg.sessions.length > PAGE_LIMIT) invalid()
    const batch = parseSessionList(msg.sessions)
    if (batch.length !== msg.sessions.length) invalid()
    for (const row of batch) {
      if (ids.has(row.id)) invalid()
      ids.add(row.id)
      rows.push(row)
    }
    if (rows.length > page.total || (rows.length < page.total) !== !!page.nextCursor ||
        (page.nextCursor && (!batch.length || cursors.has(page.nextCursor)))) invalid()
    if (!page.nextCursor || rows.length >= target) {
      return { sessions: rows, truncated: !!page.nextCursor, page }
    }
    previous = page
  }
}

function redact(window: IndexWindow, gone?: ReadonlySet<string>): IndexWindow {
  if (!gone?.size) return window
  const withheld = new Set(window.withheld)
  const sessions = window.sessions.filter(row => {
    if (!gone.has(row.id)) return true
    withheld.add(row.id)
    return false
  })
  return sessions.length === window.sessions.length ? window : { ...window, sessions, withheld }
}

/** One active read per device. A refresh triggered by a write or a library
 * change gets one follow-up read. Repeated load-more clicks fetch one page. */
export class SessionPageLoader {
  // Session queries share one connection budget. Never delay a command
  // or carry a previous socket's pacing into the next login.
  private pace = { next: 0 }
  private active = new Map<string, Read>()
  private cache = new Map<string, IndexWindow>()
  private depths = new Map<string, number>()
  private expanded = new Set<string>()
  private scheduled: Set<string> | null = null

  /** A library event and an immediate reconnect can request the same
   * refresh. Only events newer than the next first-page read need a timer. */
  schedule(deviceId: string): boolean {
    const first = !this.scheduled
    this.scheduled ??= new Set()
    this.scheduled.add(deviceId)
    return first
  }

  takeScheduled(): string[] {
    const ids = this.scheduled ? [...this.scheduled] : []
    this.scheduled = null
    return ids
  }

  get loading() { return this.active.size > 0 }

  snapshot(): Record<string, SessionPageState> {
    const entries = new Map<string, SessionPageState>()
    for (const [id, { page, sessions }] of this.cache) {
      if (page) entries.set(id, {
        loaded: sessions.length, total: page.total, hasMore: !!page.nextCursor, loading: false,
        ...(this.expanded.has(id) && { expanded: true }),
        ...(page.nextCursor && { olderCursor: page.nextCursor }),
      })
    }
    for (const [id, read] of this.active) {
      if (read.paged) entries.set(id, { loaded: 0, total: 0, hasMore: false, ...entries.get(id), loading: true })
    }
    return Object.fromEntries(entries)
  }

  begin(deviceId: string, mode: SessionLoad, paged: boolean, changes = false): Read | null {
    const running = this.active.get(deviceId)
    if (running) {
      if (mode === "refresh") running.queued = mode
      else if (mode === "more" && running.mode !== "more" && !running.queued) running.queued = mode
      return null
    }
    if (mode === "more" && (!paged || !this.cache.get(deviceId)?.page?.nextCursor)) return null
    if (mode !== "more") this.scheduled?.delete(deviceId)
    const read = { deviceId, mode, paged, changes: paged && changes, pace: this.pace, controller: new AbortController() }
    this.active.set(deviceId, read)
    return read
  }

  async fetch(read: Read, send: SendRelayQuery): Promise<IndexWindow> {
    const cached = this.cache.get(read.deviceId)
    const depth = this.depths.get(read.deviceId) ?? 0
    if (cached?.withheld?.size && (!read.changes || read.mode === "more")) {
      return readWindow(read, undefined, depth, send, true)
    }
    try {
      return await readWindow(read, cached, depth, send)
    } catch (error) {
      const code = errorCode(error)
      const badDelta = code === "invalid_response" && read.changes && read.mode !== "more" && cached?.page && depth > 0
      if (!read.paged || (code !== "stale_cursor" && !badDelta) || read.controller.signal.aborted) throw error
      // Exactly one clean restart. A bad delta or stale cursor must not
      // leave the user with a partially assembled window or a retry loop.
      return readWindow(read, undefined, depth, send, true)
    }
  }

  commit(read: Read, result: IndexWindow, purged?: ReadonlySet<string>) {
    if (this.active.get(read.deviceId) !== read) return
    if (result.page) {
      if (read.mode === "more" && result.sessions.length > (this.depths.get(read.deviceId) ?? 0)) this.expanded.add(read.deviceId)
      this.cache.set(read.deviceId, redact(result, purged))
      this.depths.set(read.deviceId, result.sessions.length)
    } else {
      this.cache.delete(read.deviceId)
      this.depths.delete(read.deviceId)
      this.expanded.delete(read.deviceId)
    }
  }

  finish(read: Read) {
    if (this.active.get(read.deviceId) !== read) return
    this.active.delete(read.deviceId)
    return read.queued
  }

  cancel(deviceId: string) {
    const pending = this.active.get(deviceId)
    this.active.delete(deviceId)
    pending?.controller.abort()
  }

  /** Drop purged content immediately. A peer that can send a delta only
   * needs the old revision, original count and the IDs of the erased rows. */
  invalidate(deviceId: string, erase?: readonly string[]) {
    this.cancel(deviceId)
    const cached = this.cache.get(deviceId)
    if (!erase?.length || !cached?.page) {
      this.cache.delete(deviceId)
      return
    }
    this.cache.set(deviceId, redact(cached, new Set(erase)))
  }

  forget(deviceId: string) {
    this.invalidate(deviceId)
    this.depths.delete(deviceId)
    this.expanded.delete(deviceId)
    this.scheduled?.delete(deviceId)
  }

  interrupt(): Set<string> {
    this.pace = { next: 0 }
    // A recently completed read can still be followed by a library event
    // awaiting its timer. Revalidate both sets on an immediate reconnect.
    const interrupted = this.scheduled ?? new Set<string>()
    this.scheduled = null
    for (const read of this.active.values()) {
      interrupted.add(read.deviceId)
      read.controller.abort()
    }
    this.active.clear()
    return interrupted
  }

  reset() {
    this.interrupt()
    this.cache.clear()
    this.depths.clear()
    this.expanded.clear()
  }
}
