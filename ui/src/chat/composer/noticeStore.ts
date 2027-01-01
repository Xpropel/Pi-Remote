/** Global singleton store for the notice stack so all pages (including mobile list and settings pages) share the same 1-visible-card limit.
 *
 *  Lifecycle is still entirely driven by noticeCore's pure reducer; this file only adds:
 *  - subscription (useSyncExternalStore)
 *  - expiry timer (scheduled once for the earliest visible expiry / queued staleness)
 *  - action callback table
 *  - page visibility -> set-hidden (freezes countdown in the background)
 */

import {
  emptyNotices,
  noticeActionCloses,
  noticeReducer,
  noticeStaleAt,
  type NoticeAction,
  type NoticeInput,
  type NoticeItem,
  type NoticePauseReason,
  type NoticeState,
} from "../noticeCore.ts"

let state: NoticeState = emptyNotices()
const listeners = new Set<() => void>()
const handlers = new Map<string, (action: NoticeAction) => void>()
let idSeq = 0
let tickTimer: ReturnType<typeof setTimeout> | null = null
let tickAt = 0

function emit() {
  for (const listener of listeners) listener()
}

/** Next timestamp that needs a tick: visible card expiry, or queued card staleness (N9: decrement "+N" on time even if a visible card lingers). */
function scheduleTick() {
  const deadlines = [...state.visible.map((item) => item.expiresAt), ...state.queue.map(noticeStaleAt)]
  const next = deadlines.reduce<number>((min, at) => (at !== null && at < min ? at : min), Number.POSITIVE_INFINITY)
  if (!Number.isFinite(next)) {
    if (tickTimer !== null) clearTimeout(tickTimer)
    tickTimer = null
    tickAt = 0
    return
  }
  // Keep an existing earlier/equal timer; a later one will be scheduled once this one fires.
  if (tickTimer !== null && tickAt <= next) return
  if (tickTimer !== null) clearTimeout(tickTimer)
  tickAt = next
  tickTimer = setTimeout(() => {
    tickTimer = null
    tickAt = 0
    dispatch({ type: "tick", now: Date.now() })
    // Timers occasionally fire 1ms early: commit won't reschedule if state didn't change, so reschedule here.
    scheduleTick()
  }, Math.max(0, next - Date.now()))
}

/** Keep only action callbacks for items still visible or queued so closures aren't retained after merge/overflow/dismiss. */
function pruneHandlers() {
  const live = new Set<string>()
  for (const item of [...state.visible, ...state.queue]) {
    live.add(item.id)
    if (item.dedupeKey) live.add(`key:${item.dedupeKey}`)
  }
  for (const key of handlers.keys()) {
    if (!live.has(key)) handlers.delete(key)
  }
}

function commit(next: NoticeState) {
  if (next === state) return
  state = next
  pruneHandlers()
  scheduleTick()
  emit()
}

function dispatch(event: Parameters<typeof noticeReducer>[1]) {
  commit(noticeReducer(state, event))
}

function syncPageHidden() {
  dispatch({ type: "set-hidden", hidden: document.visibilityState === "hidden", now: Date.now() })
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", syncPageHidden)
  syncPageHidden()
}

export function getNoticeSnapshot(): NoticeState {
  return state
}

export function subscribeNotices(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const noticeStore = {
  /** Enqueue; returns the actual id (explicit id wins, otherwise n1, n2...). */
  push(input: NoticeInput, onAction?: (action: NoticeAction) => void): string {
    const id = input.id?.trim() || `n${++idSeq}`
    const key = input.dedupeKey?.trim()
    if (onAction) {
      handlers.set(id, onAction)
      // On N3 merge the reducer keeps the old id, so also store the callback under dedupeKey.
      if (key) handlers.set(`key:${key}`, onAction)
    }
    dispatch({ type: "push", notice: { ...input, id }, now: Date.now() })
    return id
  },
  dismiss(id: string) {
    dispatch({ type: "dismiss", id, now: Date.now() })
  },
  dismissTop() {
    dispatch({ type: "dismiss-top", now: Date.now() })
  },
  pause(id: string, reason: NoticePauseReason) {
    dispatch({ type: "pause", id, reason, now: Date.now() })
  },
  resume(id: string, reason: NoticePauseReason) {
    dispatch({ type: "resume", id, reason, now: Date.now() })
  },
  retract(scope: string) {
    dispatch({ type: "retract-scope", scope, now: Date.now() })
  },
  retireRooms(rooms: ReadonlySet<string>) {
    dispatch({ type: "retire-rooms", rooms, now: Date.now() })
  },
  clear() {
    dispatch({ type: "clear" })
  },
  setMaxVisible(maxVisible: number) {
    dispatch({ type: "set-max-visible", maxVisible, now: Date.now() })
  },
  runAction(item: Pick<NoticeItem, "id" | "dedupeKey">, action: NoticeAction) {
    // On N3 merge the old id is kept, but the latest push's action callback is stored under dedupeKey; prefer it.
    const handler =
      (item.dedupeKey ? handlers.get(`key:${item.dedupeKey}`) : undefined) ?? handlers.get(item.id)
    handler?.(action)
    if (noticeActionCloses(action)) dispatch({ type: "dismiss", id: item.id, now: Date.now() })
  },
}

export type NoticeStore = typeof noticeStore

export type NoticesApi = NoticeStore & {
  visible: NoticeItem[]
  queue: NoticeItem[]
}

/** For tests: resets in-memory state only, without changing the UI limit. */
export function resetNoticeStoreForTest() {
  if (tickTimer !== null) clearTimeout(tickTimer)
  tickTimer = null
  tickAt = 0
  handlers.clear()
  idSeq = 0
  state = emptyNotices()
  emit()
}
