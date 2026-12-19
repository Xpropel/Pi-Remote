import type { PiRemoteQueueStatus } from "@/components/pi/shared/types"

/**
 * Two small web-side guards for the remote send queue (UI perf M-6, pure logic tested directly with node --test).
 *
 * 1. `createSendNowLock`: "Send now" is a **command**, so double-clicking sends two inject commands. Lock the item by id until
 *    the prior response (success or failure) returns so it is only dispatched once; unlock on failure too so the user can retry.
 * 2. `queueEditInvalidationOf`: an edit draft is only valid while the item is still pending. Once injected, sent, failed, or cancelled
 *    elsewhere, invalidate the editor and notify the user (previously editability was only checked when opening, so drafts vanished silently).
 */

export type SendNowLock = {
  /** Acquire lock: first call returns true (send), duplicate calls return false (ignore) */
  begin(id: string): boolean
  /** Release lock: call on both success and failure so the user can retry after an error */
  end(id: string): void
  /** Whether a request is currently in flight (used by tests and button states) */
  has(id: string): boolean
}

/** Shared send-now lock: the queue panel and the in-transcript queued-bubble
 *  actions (F4) are two surfaces for the same command, so both use this one
 *  instance instead of per-component locks that cannot see each other. */
export const sharedSendNowLock: SendNowLock = createSendNowLock()

export function createSendNowLock(): SendNowLock {
  const inFlight = new Set<string>()
  return {
    begin(id) {
      if (!id || inFlight.has(id)) return false
      inFlight.add(id)
      return true
    },
    end(id) {
      inFlight.delete(id)
    },
    has(id) {
      return inFlight.has(id)
    },
  }
}

/** Reason an edit draft became invalid: sent = item left pending (injected / failed / cancelled), gone = item no longer in list */
export type QueueEditInvalidation = "sent" | "gone"

/**
 * Check whether the item currently being edited can still be edited: null = yes; otherwise returns the invalidation reason.
 * Only allows `status === "pending"` (matches canMutateRemoteQueueItem in relay/remoteQueue.ts).
 */
export function queueEditInvalidationOf(
  items: readonly { id: string; status: PiRemoteQueueStatus }[],
  id: string,
): QueueEditInvalidation | null {
  const item = items.find((entry) => entry.id === id)
  if (!item) return "gone"
  return item.status === "pending" ? null : "sent"
}
