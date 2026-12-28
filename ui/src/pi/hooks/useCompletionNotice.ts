/**
 * Settings v2 - In-app notifications (host hook).
 *
 * Two real signals consuming prefs.notifications:
 *   - Turn end (active room relay.turnEnd and background device rooms relay.roomTurnEnds): error / done
 *     (manual stops emit no signal; see useRelay finishTurn);
 *   - Newly appearing waiting items (waiting keys from attentionItemsOf): waiting for answer; retracts card when all announced waits resolve.
 * Controlled by prefs.notifyOnlyWhenAway ("only when away / always notify");
 * copy contains only event type ("Turn error" / "Task complete" / "A task needs your response"), never session titles or bodies --
 * keeping one safe message across privacy and normal modes.
 *
 * Enters chapter 5 notice stack via relay.pushNotice (rendered by NoticeContainer); adds no OS notification permissions.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { pageAway } from "@/chat/composer/faviconBadge"
import { playCompletionSound } from "@/chat/composer/sound"
import { isNativeApp, nativeFireNotification } from "@/platform/android"
import {
  notificationNoticeOf,
  notificationSoundVisible,
  notificationSystemVisible,
  WAITING_NOTICE_SCOPE,
  waitingNoticeAnnounced,
  waitingNoticeStep,
  type PiNotificationGate,
  type PiNotificationNotice,
  type WaitingNoticeLedger,
} from "../model/settingsHost"
import { t } from "../../i18n/index.ts"

function fireSystemNotification(title: string, tag: string): void {
  if (isNativeApp()) {
    void nativeFireNotification("Pi-Remote", title, tag)
    return
  }
  if (typeof window === "undefined" || typeof Notification === "undefined") return
  if (Notification.permission !== "granted") return
  try {
    const notice = new Notification("Pi-Remote", { body: title, tag })
    notice.onclick = () => {
      try {
        window.focus()
        notice.close()
      } catch {
        // ignore focus errors
      }
    }
  } catch {
    // ignore Notification constructor errors
  }
}

/** Whether the page is away (shared rule with favicon badge, sound, and in-app notices). */
function usePageAwayState(): boolean {
  const [away, setAway] = useState(pageAway)
  useEffect(() => {
    const update = () => setAway(pageAway())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])
  return away
}

export interface TurnEndSignal {
  seq: number
  at: number
  roomId: string
  error: boolean
}

interface TurnEndRelay {
  roomId: string
  turnEnd: TurnEndSignal | null
  roomTurnEnds?: readonly TurnEndSignal[]
  rooms?: readonly { id: string; online?: boolean }[]
  authed?: boolean
  pushNotice: (input: PiNotificationNotice) => unknown
}

export interface UseCompletionNoticeOptions {
  gate: PiNotificationGate
  /** Host master switch (disabled in static gallery / legacy entry points). */
  enabled?: boolean
}

function recordSeen(set: Set<string>, key: string): void {
  set.add(key)
  if (set.size > 500) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

export function completionSignalsOf(
  relay: Pick<TurnEndRelay, "roomId" | "turnEnd" | "roomTurnEnds" | "rooms">,
): TurnEndSignal[] {
  if (!relay.turnEnd && !relay.roomTurnEnds?.length) return []
  const activeRoomIds = relay.rooms?.length ? new Set<string>() : null
  if (activeRoomIds) {
    for (const room of relay.rooms ?? []) if (room.online !== false) activeRoomIds.add(room.id)
  }
  const byRoom = new Map<string, TurnEndSignal>()
  for (const entry of relay.roomTurnEnds ?? []) {
    if (!entry || !entry.roomId) continue
    if (activeRoomIds && !activeRoomIds.has(entry.roomId)) continue
    byRoom.set(entry.roomId, entry)
  }
  if (relay.turnEnd && relay.turnEnd.roomId) {
    if (!activeRoomIds || activeRoomIds.has(relay.turnEnd.roomId) || relay.turnEnd.roomId === relay.roomId) {
      byRoom.set(relay.turnEnd.roomId, relay.turnEnd)
    }
  }
  return [...byRoom.values()].sort((a, b) => a.at - b.at)
}

export function useCompletionNotice(relay: TurnEndRelay, options: UseCompletionNoticeOptions): void {
  const { gate, enabled = true } = options
  const away = usePageAwayState()
  const lastSeenRef = useRef(new Set<string>())
  const seededRef = useRef(false)

  const signals = useMemo(
    () =>
      completionSignalsOf({
        roomId: relay.roomId,
        turnEnd: relay.turnEnd,
        roomTurnEnds: relay.roomTurnEnds,
        rooms: relay.rooms,
      }),
    [relay.roomId, relay.turnEnd, relay.roomTurnEnds, relay.rooms],
  )
  const authed = relay.authed
  const roomId = relay.roomId
  const pushNotice = relay.pushNotice

  useEffect(() => {
    if (authed === false) {
      seededRef.current = false
      return
    }
    if (!seededRef.current) {
      seededRef.current = true
      // Initial connect / reconnect sends historical turn ends in roomTurnEnds (seedRoomTurnEnds):
      // seed the baseline so old turns aren't popped as alerts; future background completions still trigger.
      if (authed === true) {
        for (const entry of relay.roomTurnEnds ?? []) {
          if (entry?.roomId) recordSeen(lastSeenRef.current, `${entry.roomId}:${entry.at}`)
        }
      }
    }
    for (const signal of signals) {
      const seenKey = `${signal.roomId}:${signal.at}`
      // Record roomId:at whether notified or not, so turning prefs off then on won't replay old turns.
      if (lastSeenRef.current.has(seenKey)) continue
      recordSeen(lastSeenRef.current, seenKey)
      if (!enabled) continue
      const kind = signal.error ? "error" : "done"
      const notice = notificationNoticeOf(gate, kind, away)
      if (notice) pushNotice({ ...notice, context: `room:${signal.roomId}` })
      if (notificationSystemVisible(gate, kind, away)) {
        fireSystemNotification(kind === "error" ? t("Turn error") : t("Task complete"), `pi-remote:${kind}:${signal.roomId}`)
      }
      if (signal.roomId !== roomId && notificationSoundVisible(gate, kind, away)) {
        playCompletionSound(kind, { enabled: gate.sound, requireAway: gate.onlyWhenAway })
      }
    }
  }, [signals, authed, roomId, away, enabled, gate, pushNotice, relay.roomTurnEnds])
}

interface WaitingRelay {
  pushNotice: (input: PiNotificationNotice) => unknown
  retractNoticeScope: (scope: string) => void
}

export interface UseWaitingNoticeOptions {
  gate: PiNotificationGate
  /** Host master switch (disabled in static gallery / legacy entry points). */
  enabled?: boolean
  /** Stable keys for all current waiting items (order-independent). */
  waitingKeys: readonly string[]
  /** Waiting keys across all sessions (including current session ledger): used only for baseline seeding. */
  knownKeys: readonly string[]
  /** True once initial real data arrives (connected with roster / ledger). Skips baseline while false; rebuilds after reconnect. */
  ready: boolean
}

/**
 * Waiting notice: fires once when new waiting keys appear (a turn may open multiple dialogs simultaneously).
 * Baseline seeds after first real data arrives so waits already pending on open/reconnect don't fire;
 * when prefs are off or away-only isn't met, keys are recorded silently so enabling prefs later won't replay old waits.
 * Announced waits are recorded in the ledger and retracted by scope as soon as they all resolve (answered / cancelled / stopped), without waiting for ttl.
 */
export function useWaitingNotice(relay: WaitingRelay, options: UseWaitingNoticeOptions): void {
  const { gate, enabled = true, waitingKeys, knownKeys, ready } = options
  const away = usePageAwayState()
  const ledgerRef = useRef<WaitingNoticeLedger | null>(null)
  const pushNotice = relay.pushNotice
  const retractNoticeScope = relay.retractNoticeScope

  useEffect(() => {
    const step = waitingNoticeStep(ledgerRef.current, { ready, waitingKeys, knownKeys })
    ledgerRef.current = step.ledger
    if (step.retract) retractNoticeScope(WAITING_NOTICE_SCOPE)
    if (!enabled || step.fresh.length === 0) return
    const notice = notificationNoticeOf(gate, "waiting", away)
    const systemVisible = notificationSystemVisible(gate, "waiting", away)
    if (notice) pushNotice(notice)
    if (systemVisible) fireSystemNotification(t("A task needs your response"), "pi-remote:waiting")
    if (notice || systemVisible) {
      ledgerRef.current = waitingNoticeAnnounced(ledgerRef.current, step.fresh)
    }
    if (notificationSoundVisible(gate, "waiting", away)) {
      playCompletionSound("waiting", { enabled: gate.sound, requireAway: gate.onlyWhenAway })
    }
  }, [waitingKeys, knownKeys, ready, away, enabled, gate, pushNotice, retractNoticeScope])
}
