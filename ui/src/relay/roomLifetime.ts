import type { RoomCryptoEntry } from "./relayTypes.ts"

/** Keep a pending operation until it settles. Only the active session
 * can receive further bodies, so release hidden snapshots immediately. */
export function pruneRoomEntries(
  entries: Map<string, RoomCryptoEntry>, chains: ReadonlyMap<string, Promise<void>>,
  retain: Set<string>, currentRoom: string,
): void {
  for (const [id, entry] of entries) {
    if (id !== currentRoom) entry.deferred = null
    if (retain.has(id)) continue
    if (entry.drainingDeferred || chains.has(id) || entry.keyWaiters.length) retain.add(id)
    else entries.delete(id)
  }
}

/** A newer roster can arrive before cleanup runs. Combine churn into
 * one pass over the current roster without committing obsolete state. */
export function schedulePruning(run: () => void) {
  let current = true
  queueMicrotask(() => { if (current) run() })
  return () => { current = false }
}

/** Temporary subscribers waiting for a snapshot header. A timeout is
 * also a completion. Never keep its resolver until a future header. */
export function waitForHeader(waiters: Array<() => void>, timeoutMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      const index = waiters.indexOf(finish)
      if (index !== -1) waiters.splice(index, 1)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    waiters.push(finish)
  })
}

export function releaseHeaderWaiters(waiters: Array<() => void>): void {
  for (const wake of waiters.splice(0)) wake()
}

/** Preserve React identity if nothing has left the current roster. */
export function retainRoomFacts<T>(previous: Readonly<Record<string, T>>, live: ReadonlySet<string>): Readonly<Record<string, T>> {
  const keys = Object.keys(previous)
  if (keys.every(id => live.has(id))) return previous
  return Object.fromEntries(keys.filter(id => live.has(id)).map(id => [id, previous[id]]))
}

export function retainKeys<T>(cache: ReadonlyMap<string, T>, live: ReadonlySet<string>): ReadonlyMap<string, T> {
  let next: Map<string, T> | undefined
  for (const key of cache.keys()) {
    if (live.has(key)) continue
    next ??= new Map(cache)
    next.delete(key)
  }
  return next ?? cache
}
