import { isCid } from "./protocol.ts"
import { transactOutbox } from "./outboxDatabase.ts"

// Markers contain public IDs only. One key per login/operation keeps a
// second tab from overwriting a pending cancellation or a logout.
const PENDING = "pi_remote_outbox_pending_v2:"
const RETIRED = "pi_remote_outbox_retired_v2:"
export const CANCELED = "pi_remote_outbox_cancel_v2:"

function keys(prefix: string): string[] {
  try {
    const result = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(prefix)) result.push(key)
    }
    return result
  } catch { return [] }
}

// If the database is temporarily unavailable on a cold start, do
// not allow a direct send to overtake work known to be on disk.
export function hasQueuedWork(login: string): boolean {
  try { return localStorage.getItem(PENDING + login) === "1" }
  catch { return false }
}

export function noteQueuedWork(login: string, any: boolean): void {
  try {
    if (any) localStorage.setItem(PENDING + login, "1")
    else localStorage.removeItem(PENDING + login)
  } catch { /* Advisory only. The database remains authoritative. */ }
}

export function retiring(login: string): boolean {
  try { return localStorage.getItem(RETIRED + login) === "1" }
  catch { return false }
}

export async function discardLoginQueue(login: string, relay: string) {
  if (!login) return
  const mark = RETIRED + login
  try { localStorage.setItem(mark, "1") } catch { /* The login id still isolates re-entry. */ }
  const result = await transactOutbox(login, relay, () => true, "discard")
  if (!result) return
  try {
    for (const key of keys(CANCELED + login + ":")) localStorage.removeItem(key)
    noteQueuedWork(login, false)
    localStorage.removeItem(mark)
  } catch { /* A later pass can safely repeat the delete. */ }
}

export async function retryDiscardedQueues(activeLogin: string, relay: string) {
  for (const key of keys(RETIRED)) {
    const id = key.slice(RETIRED.length)
    if (id !== activeLogin && isCid(id) && retiring(id)) await discardLoginQueue(id, relay)
  }
}
