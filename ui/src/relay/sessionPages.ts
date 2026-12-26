import { DATA_LIMITS, type SessionList, type SessionRow } from "./data/contract.generated.ts"
import { invalidData, type Query } from "./data/queryClient.ts"
import { errorCode, type SessionEntry } from "./devices.ts"

export const PAGE_SIZE = 100
export type IndexWindow = {
  sessions: SessionEntry[]
  /** Keep only the IDs of erased rows for the next change set. */
  withheld?: ReadonlySet<string>
  page: { revision: string; total: number; nextCursor: string | null }
}
export type WindowRequest = {
  deviceId: string
  accessRevision: string
  mode: "refresh" | "more"
  signal: AbortSignal
  background?: boolean
  cached?: IndexWindow
}

export function toEntry(row: SessionRow): SessionEntry {
  const { firstMessage, ...fields } = row
  return {
    ...fields,
    firstMessage: typeof firstMessage === "string" ? firstMessage : "",
    ...(firstMessage && typeof firstMessage === "object" && { firstMessageEnc: firstMessage.ct }),
  }
}

function pageMetadata(msg: SessionList, deviceId: string) {
  const { revision, total, nextCursor } = msg
  if (msg.deviceId !== deviceId || msg.truncated !== (nextCursor !== null)) throw invalidData()
  return { revision, total, nextCursor }
}

/** Validate changes against the cached wire window before applying any
 * local filters. Only changed rows need new objects. */
function applyChanges(
  msg: Extract<SessionList, { kind: "changes" }>, page: IndexWindow["page"], cached: IndexWindow, loaded: number,
): IndexWindow {
  const { changes } = msg
  const base = cached.page
  if (changes.baseRevision !== base.revision || page.revision === base.revision ||
      changes.baseCount !== loaded || changes.removed.length > DATA_LIMITS.changes ||
      changes.upsert.length > DATA_LIMITS.changes) throw invalidData()

  const target = loaded === base.total ? page.total : Math.min(loaded, page.total)
  if (msg.truncated !== (target < page.total)) throw invalidData()
  const retained = new Map(cached.sessions.map(row => [row.id, row]))
  const touched = new Set<string>()
  for (const id of changes.removed) {
    if (touched.has(id) || (!retained.delete(id) && !cached.withheld?.has(id))) throw invalidData()
    touched.add(id)
  }
  let previous = -1
  for (const { index, session } of changes.upsert) {
    if (index >= target || index <= previous || touched.has(session.id)) throw invalidData()
    touched.add(session.id)
    retained.delete(session.id)
    previous = index
  }
  // A purge or restoration must account for every redacted slot.
  for (const id of cached.withheld ?? []) if (!touched.has(id)) throw invalidData()
  if (retained.size + changes.upsert.length !== target) throw invalidData()
  const sessions: SessionEntry[] = []
  const untouched = retained.values()
  let next = 0
  while (sessions.length < target) {
    const change = changes.upsert[next]
    if (change?.index === sessions.length) {
      sessions.push(toEntry(change.session))
      next++
    } else {
      const current = untouched.next()
      if (current.done) throw invalidData()
      sessions.push(current.value)
    }
  }
  return { sessions, page }
}

/** Search has its own cursor and never extends a normal page window. */
export async function readSessionMatches(
  query: Query, deviceId: string, accessRevision: string, term: string, cursor: string, signal: AbortSignal,
) {
  const load = (start?: string) => query("sessions.search", {
    deviceId, accessRevision, query: term, ...(start && { cursor: start }),
  }, { signal })
  let restarted = false
  const page = await load(cursor).catch(error => {
    if (signal.aborted || !cursor || errorCode(error) !== "stale_cursor") throw error
    restarted = true
    return load()
  })
  signal.throwIfAborted()
  const { sessions, revision, nextCursor } = page
  if (page.deviceId !== deviceId || page.truncated !== !!nextCursor || nextCursor === cursor ||
      new Set(sessions.map(row => row.id)).size !== sessions.length) throw invalidData()
  return { sessions: sessions.map(toEntry), revision, nextCursor, restarted }
}

async function assemble(query: Query, request: WindowRequest, restart: boolean): Promise<IndexWindow> {
  const { deviceId, mode, signal, background, cached } = request
  const depth = (cached?.sessions.length ?? 0) + (cached?.withheld?.size ?? 0)
  const target = Math.max(1, depth + (mode === "more" ? 1 : 0))
  let previous = !restart && mode === "more" && cached?.page.nextCursor ? cached.page : undefined
  const rows = previous && cached ? cached.sessions.slice() : []
  const ids = new Set(rows.map(row => row.id))
  const cursors = new Set<string>()
  for (;;) {
    signal.throwIfAborted()
    const cursor = previous?.nextCursor
    if (cursor) cursors.add(cursor)
    const ifRevision = !cursor && !restart ? cached?.page.revision : undefined
    const msg = await query("sessions.list", {
      deviceId, accessRevision: request.accessRevision, limit: PAGE_SIZE,
      ...(cursor ? { cursor } : ifRevision ? { ifRevision, ...(depth && { loaded: depth }) } : {}),
    }, { signal, background })
    signal.throwIfAborted()
    const page = pageMetadata(msg, deviceId)
    if (msg.kind === "changes") {
      if (!ifRevision || !cached || !depth) throw invalidData()
      return applyChanges(msg, page, cached, depth)
    }
    if (msg.kind === "unchanged") {
      if (!ifRevision || !cached || cached.withheld?.size ||
          page.revision !== ifRevision || page.total !== cached.page.total) throw invalidData()
      // The response describes page one. Preserve the deepest cursor.
      return cached
    }
    if (previous && (page.revision !== previous.revision || page.total !== previous.total)) throw invalidData()
    if (msg.kind !== "page" || msg.sessions.length > PAGE_SIZE) throw invalidData()
    for (const row of msg.sessions) {
      if (ids.has(row.id)) throw invalidData()
      ids.add(row.id)
      rows.push(toEntry(row))
    }
    if (rows.length > page.total || (rows.length < page.total) !== !!page.nextCursor ||
        (page.nextCursor && (!msg.sessions.length || cursors.has(page.nextCursor)))) throw invalidData()
    if (!page.nextCursor || rows.length >= target) return { sessions: rows, page }
    previous = page
  }
}

/** Publish only a complete, consistent window. A stale continuation or
 * rejected change set can trigger one unconditional rebuild at the same
 * depth. An interrupted "more" still needs a row beyond the old depth. */
export async function readSessionWindow(query: Query, request: WindowRequest): Promise<IndexWindow> {
  const { cached, mode, signal } = request
  const force = !!cached?.withheld?.size && mode === "more"
  try {
    return await assemble(query, request, force)
  } catch (error) {
    const code = errorCode(error)
    const invalidRefresh = code === "invalid_response" && cached && mode === "refresh"
    if (signal.aborted || force || (code !== "stale_cursor" && !invalidRefresh)) throw error
    return assemble(query, request, true)
  }
}

export function redactWindow(window: IndexWindow, gone?: ReadonlySet<string>): IndexWindow {
  if (!gone?.size) return window
  const withheld = new Set(window.withheld)
  const sessions = window.sessions.filter(row => {
    if (!gone.has(row.id)) return true
    withheld.add(row.id)
    return false
  })
  return sessions.length === window.sessions.length ? window : { ...window, sessions, withheld }
}
