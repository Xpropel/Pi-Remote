import { useSyncExternalStore } from "react"

/**
 * Tracks newly-created rooms that have jumped into the chat screen while the
 * initial setup commands (set_model / set_thinking_level / set_active_tools)
 * and first prompt handoff to the terminal are still in flight.
 */
const launching = new Map<string, number>()
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function markSessionLaunching(roomId: string, at = Date.now()): void {
  if (!roomId) return
  launching.set(roomId, at)
  emit()
}

export function clearSessionLaunching(roomId: string): void {
  if (!roomId || !launching.delete(roomId)) return
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useSessionLaunching(roomId: string | null | undefined): number | null {
  return useSyncExternalStore(
    subscribe,
    () => (roomId ? (launching.get(roomId) ?? null) : null),
    () => null,
  )
}
