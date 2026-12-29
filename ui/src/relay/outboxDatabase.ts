import {
  EMPTY_OUTBOX, OUTBOX_ROOM_MAX, OUTBOX_STORAGE_KEY, outboxOf, parseOutboxData, serializeOutbox,
  type OutboxAction, type OutboxEntry, type OutboxState, type StorageLike,
} from "../pi/model/outbox.ts"
import { t } from "../i18n/index.ts"

export const QUEUE_SIGNAL = "pi_remote_outbox_changed_v2"
const DATABASE = "pi-remote:outbox"
const WAIT_MS = 5000

type Saved = { v: 2; relay: string; rows: string }
export type Transaction = { state: OutboxState; changed: boolean; legacyIssue: boolean }
type Mutation = (queue: OutboxState) => OutboxState

/** Tolerant rendering is fine, but never replace an unreadable queue
 * with a partially parsed copy on the next successful operation. */
export function completeOutbox(raw: string): OutboxState | null {
  try {
    const source = JSON.parse(raw)
    if (source?.v !== 1 || !source.rooms || typeof source.rooms !== "object" || Array.isArray(source.rooms)) return null
    const next = parseOutboxData(source)
    for (const [room, rows] of Object.entries(source.rooms)) {
      if (!Array.isArray(rows) || outboxOf(next, room).length !== rows.length) return null
    }
    return next
  } catch { return null }
}

/** Only the matching relay may import a bound item. A pre-binding
 * message stays visible for explicit review without an automatic send. */
export function importLegacyQueue(base: OutboxState, old: OutboxState, relay: string, migrated: Set<string>) {
  const byRoom = { ...base.byRoom }
  const known = Object.values(base.byRoom).flat()
  const ids = new Set(known.map(item => item.cid))
  const keys = new Set(known.map(item => item.dedupeKey))
  const left: Record<string, OutboxEntry[]> = Object.create(null)
  let changed = false
  for (const [room, list] of Object.entries(old.byRoom)) {
    const combined = [...outboxOf(base, room)]
    for (const item of list) {
      if (migrated.has(item.cid)) continue
      if ((item.deviceId && item.relayId !== relay) || combined.filter(row =>
          row.deviceId === item.deviceId && row.accountId === item.accountId && row.relayId === item.relayId).length >= OUTBOX_ROOM_MAX ||
          ids.has(item.cid) || keys.has(item.dedupeKey)) {
        (left[room] ??= []).push(item)
        continue
      }
      const entry: OutboxEntry = item.deviceId ? item : {
        cid: item.cid, roomId: room, dedupeKey: item.dedupeKey, at: item.at, text: item.text, status: "failed",
        unknown: item.status !== "queued",
        error: t("This older message has no confirmed device. Check the destination and history before retrying."),
      }
      combined.push(entry)
      ids.add(item.cid)
      keys.add(item.dedupeKey)
      migrated.add(item.cid)
      changed = true
    }
    if (combined.length) Object.defineProperty(byRoom, room, { value: combined, enumerable: true, configurable: true })
  }
  return { state: changed ? { byRoom } : base, left: { byRoom: left } }
}

/** Keep every field of unclaimed rows. Re-encoding them from our
 * normalized model would strip data added by another installation. */
export function legacyRemainder(raw: string, left: OutboxState): string | null {
  const source = JSON.parse(raw)
  let changed = false
  for (const room of Object.keys(source.rooms)) {
    // A recovered row may lack a wire id. Its original dedupe key is still unique.
    const keep = new Set(outboxOf(left, room).map(row => row.dedupeKey))
    const rows = source.rooms[room] as { dedupeKey: string }[]
    if (keep.size === rows.length) continue
    changed = true
    if (keep.size) source.rooms[room] = rows.filter(item => keep.has(item.dedupeKey))
    else delete source.rooms[room]
  }
  if (!changed) return raw
  return Object.keys(source.rooms).length ? JSON.stringify(source) : null
}

// Share one open connection within this tab, never rows or transactions.
// A late open after pagehide or a login change must not repopulate it.
export function outboxConnection() {
  let database: IDBDatabase | undefined
  let generation = 0
  function close() {
    generation++
    const previous = database
    database = undefined
    previous?.close()
  }
  return {
    close,
    get database() { return database },
    get generation() { return generation },
    keep(db: IDBDatabase, started: number) {
      if (generation !== started || database) return
      database = db
      db.onversionchange = db.onclose = () => { if (database === db) close() }
    },
  }
}

/** The login id is a random public identifier. No credential is used as
 * a database key. Each transaction reads the newest committed record and
 * publishes changes only on completion, never from a request's onsuccess.
 * Network waits, React updates and retry timers live outside the transaction. */
export function transactOutbox(
  login: string, relay: string, current: () => boolean, mutate: Mutation | "discard" | "read",
  legacy?: StorageLike | null, connection?: ReturnType<typeof outboxConnection>,
): Promise<Transaction | null> {
  if (!login || !relay || (legacy && mutate === "read")) return Promise.resolve(null)
  return new Promise(resolve => {
    const started = connection?.generation
    let done = false
    let db: IDBDatabase | undefined
    let tx: IDBTransaction | undefined
    let output: Transaction | null = null
    let imported: { raw: string; left: OutboxState } | undefined
    const finish = (result: Transaction | null) => {
      if (done) return
      done = true
      clearTimeout(deadline)
      if (db && db !== connection?.database) db.close()
      resolve(result)
    }
    const fail = () => {
      try { tx?.abort() } catch { /* inactive transaction */ }
      finish(null)
    }
    const deadline = setTimeout(() => {
      // If commit has already started, wait for the actual outcome.
      if (!tx) return finish(null)
      try { tx.abort() } catch { /* oncomplete or onabort will settle */ }
    }, WAIT_MS)
    try {
      const begin = (opened: IDBDatabase) => {
        db = opened
        if (done) { db.close(); return }
        try {
          if (!current()) return finish(null)
          if (started !== undefined) connection?.keep(db, started)
          if (db !== connection?.database) db.onversionchange = () => opened.close()
          tx = db.transaction(legacy ? ["queue", "meta"] : ["queue"], mutate === "read" ? "readonly" : "readwrite")
          tx.onabort = tx.onerror = () => finish(null)
          tx.oncomplete = () => {
            if (output && imported && legacy) {
              try {
                // Never erase a concurrent legacy writer's newer version.
                if (legacy.getItem(OUTBOX_STORAGE_KEY) === imported.raw) {
                  const remaining = legacyRemainder(imported.raw, imported.left)
                  if (remaining === null) legacy.removeItem(OUTBOX_STORAGE_KEY)
                  else if (remaining !== imported.raw) legacy.setItem(OUTBOX_STORAGE_KEY, remaining)
                }
              } catch { output.legacyIssue = true }
            }
            finish(output)
          }
          const store = tx.objectStore("queue")
          const read = store.get(login)
          const meta = legacy ? tx.objectStore("meta") : null
          const seen = meta?.get("legacy")
          const apply = () => {
            try {
              if (!current()) return fail()
              const saved: Saved | undefined = read.result
              if (mutate === "discard") {
                // Explicit sign-out identifies just the retired login.
                // Its former relay URL may no longer be the active one.
                if (saved) store.delete(login)
                output = { state: EMPTY_OUTBOX, changed: !!saved, legacyIssue: false }
                return
              }
              if (saved && (saved.v !== 2 || saved.relay !== relay || typeof saved.rows !== "string")) return fail()
              const before = saved ? completeOutbox(saved.rows) : EMPTY_OUTBOX
              if (!before) return fail()
              if (mutate === "read") {
                output = { state: before, changed: false, legacyIssue: false }
                return
              }
              let base = before
              let legacyIssue = false
              if (legacy && meta && seen) {
                const raw = legacy.getItem(OUTBOX_STORAGE_KEY)
                if (raw) {
                  const old = completeOutbox(raw)
                  if (!old) legacyIssue = true
                  else {
                    const migrated = new Set<string>(seen.result ?? [])
                    const result = importLegacyQueue(before, old, relay, migrated)
                    base = result.state
                    if (base !== before) meta.put([...migrated], "legacy")
                    imported = { raw, left: result.left }
                  }
                }
              }
              const state = mutate(base)
              const changed = state !== before
              if (changed) {
                if (Object.keys(state.byRoom).length) store.put({ v: 2, relay, rows: serializeOutbox(state) }, login)
                else store.delete(login)
              }
              output = { state, changed, legacyIssue }
            } catch { fail() }
          }
          // Requests within a transaction complete in submission order.
          if (seen) seen.onsuccess = apply
          else read.onsuccess = apply
        } catch {
          if (opened === connection?.database) connection.close()
          fail()
        }
      }
      if (connection?.database) return begin(connection.database)
      const request = indexedDB.open(DATABASE, 2)
      request.onerror = request.onblocked = fail
      request.onupgradeneeded = () => {
        if (done) { request.transaction?.abort(); return }
        const database = request.result
        if (!database.objectStoreNames.contains("queue")) database.createObjectStore("queue")
        if (!database.objectStoreNames.contains("meta")) database.createObjectStore("meta")
      }
      request.onsuccess = () => begin(request.result)
    } catch { fail() }
  })
}

/** Keep only the result of an already claimed send while storage is
 * unavailable. Never retain an enqueue, manual retry or network request
 * here. The owner check in the reducer protects a later browser claim. */
export function pendingSettlements() {
  type Settlement = Extract<OutboxAction,
    { type: "handoff" | "fail" | "requeue" }>
  const pending = new Map<string, Settlement>()
  return {
    note(action: OutboxAction | null) {
      if (action && (action.type === "handoff" || action.type === "fail" || action.type === "requeue") &&
          action.owner) pending.set(action.cid, action)
    },
    snapshot: () => [...pending.values()],
    applied(actions: Settlement[]) {
      for (const item of actions) if (pending.get(item.cid) === item) pending.delete(item.cid)
    },
    clear: () => pending.clear(),
  }
}

// Peer changes are invalidations, never commands. An overlapping signal
// may describe a write after this read began, so always check once more.
export function queueRefresh(read: () => Promise<unknown>) {
  let active = true
  let reading = false
  let again = false
  async function refresh() {
    if (!active) return
    if (reading) { again = true; return }
    reading = true
    try {
      do {
        again = false
        await read()
      } while (active && again)
    } finally {
      reading = false
    }
  }
  return { refresh, close() { active = false } }
}
