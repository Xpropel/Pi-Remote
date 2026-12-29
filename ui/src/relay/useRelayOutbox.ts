/**
 * Local outbox persistence, browser online/offline tracking, and send-readiness
 * helpers extracted from `useRelay.ts` (P5.6).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import {
  EMPTY_OUTBOX,
  OUTBOX_DISCARD_KEY,
  createOutboxLoginGuard,
  OUTBOX_STORAGE_KEY,
  reconcileOutbox,
  sameOutbox,
  createOutboxCancellationGuard,
  createOutboxReceipts,
  newOutboxOwner,
  outboxOf,
  type FinalFrame,
  type OutboxAction,
  type OutboxState,
} from "../pi/model/outbox.ts"
import { CANCELED, discardLoginQueue, hasQueuedWork, noteQueuedWork, retiring, retryDiscardedQueues } from "./outboxCleanup.ts"
import { QUEUE_SIGNAL, outboxConnection, pendingSettlements, queueRefresh, transactOutbox } from "./outboxDatabase.ts"
import { roomDeviceId, rosterActive, type Device, type RoomInfo } from "./devices.ts"
import { newDedupeKey, outboxStorage, safeStore } from "./relayHelpers.ts"
import { newCid } from "./protocol.ts"
import { roomTarget } from "./sessionTarget.ts"
import type { Notice } from "./relayTypes.ts"
import type { SessionRemoved } from "./sessionRemoved.ts"
import { t } from "../i18n/index.ts"
import type { Transcript, TranscriptAction } from "./transcript.ts"

export interface UseRelayOutboxArgs {
  loginId: string
  authed: boolean
  relayId: string
  roomRef: MutableRefObject<string>
  setNotice: (notice: Notice) => void
  recoveryMessage: string
  authedRef: MutableRefObject<boolean>
  onlineRef: MutableRefObject<boolean>
  deviceModeRef: MutableRefObject<boolean>
  devicesRef: MutableRefObject<Device[]>
  roomsRef: MutableRefObject<RoomInfo[]>
  selectedDeviceRef: MutableRefObject<string | null>
  transcriptRef: MutableRefObject<Transcript>
  dispatch: (action: TranscriptAction) => void
}

export function useRelayOutbox(args: UseRelayOutboxArgs) {
  const {
    loginId, authed, relayId, roomRef, setNotice,
    recoveryMessage,
    authedRef,
    onlineRef,
    deviceModeRef,
    devicesRef,
    roomsRef,
    selectedDeviceRef,
    transcriptRef,
    dispatch,
  } = args

  const targetOf = useCallback((id: string) => roomTarget(roomsRef.current.find(item => item.id === id), relayId), [roomsRef, relayId])
  const [receipts] = useState(() => createOutboxReceipts())
  const [login] = useState(() => createOutboxLoginGuard(outboxStorage, safeStore.session))
  const pendingOutboxCancels = useMemo(() => createOutboxCancellationGuard(safeStore.session, {
    prefix: CANCELED + loginId + ":", open: outboxStorage,
  }), [loginId])
  const [outboxState, setOutboxState] = useState<OutboxState>(EMPTY_OUTBOX)
  const [repairs] = useState(pendingSettlements)
  const [connection] = useState(outboxConnection)
  const timer = useRef<number | null>(null)
  const attempts = useRef(0)
  const cancelRetry = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
    attempts.current = 0
  }, [])
  const outboxRef = useRef(outboxState)
  const outboxOwnerRef = useRef(newOutboxOwner())
  const [browserOnline, setBrowserOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false,
  )

  const generation = useRef(Symbol())
  // A newly opened tab must not put a direct send in front of an
  // earlier tab's queued message while its first database read is pending.
  const loadingQueue = useRef(true)
  const bus = useRef<BroadcastChannel | null>(null)
  const activeLogin = useRef("")
  const changed = useCallback(() => {
    try {
      if (bus.current) bus.current.postMessage("refresh")
      else outboxStorage()?.setItem(QUEUE_SIGNAL, newCid())
    } catch { /* Peers also refresh when they become active. */ }
  }, [])
  const pendingPurges = useRef<OutboxAction[]>([])
  const clearLoginOutbox = useCallback(() => {
    generation.current = Symbol()
    pendingPurges.current = []
    receipts.clear()
    cancelRetry()
    repairs.clear()
    activeLogin.current = ""
    connection.close()
    pendingOutboxCancels.clear()
    // New sessions receive a new id, even if durable cleanup is blocked.
    void discardLoginQueue(loginId, relayId)
    outboxRef.current = EMPTY_OUTBOX
    setOutboxState(EMPTY_OUTBOX)
  }, [loginId, relayId, pendingOutboxCancels, receipts, cancelRetry, repairs, connection])

  const commitShared = useCallback(async function commit(action: OutboxAction | null, current?: () => boolean, mode?: "migrate" | "refresh"): Promise<OutboxState | null> {
    const started = generation.current
    const valid = () => !!loginId && activeLogin.current === loginId && started === generation.current && !retiring(loginId)
    if (!valid()) return null
    const migrate = mode === "migrate"
    const pending = repairs.snapshot()
    const passive = mode === "refresh" && !action && !pending.length
    const result = await transactOutbox(loginId, relayId, () => valid() && (!current || current()), passive ? "read" : before => {
      let state = before
      for (const settlement of pending) state = reconcileOutbox(state, settlement, receipts)
      return reconcileOutbox(state, action, receipts)
    }, migrate ? login.open() : null, connection)
    if (!valid()) return null
    // A receipt can arrive before a peer publishes its queued entry.
    // If it applies, reconcile against the newest record inside a fresh
    // write transaction. A passive read never writes its snapshot back.
    if (passive && result && receipts.reconcile(result.state) !== result.state) return commit(null)
    if (!result) {
      // Explicit sends and retries need a new user action. A failed
      // cancellation already has a separate marker across tabs.
      if (action?.type === "enqueue" || action?.type === "retry" || action?.type === "cancel") return null
      repairs.note(action)
      if (timer.current === null) {
        const count = ++attempts.current
        if (count === 3) setNotice({ text: t("Browser queue unavailable. Check browser storage before retrying any messages."), tone: "warn" })
        // Retry the state transition against fresh data. Never repeat a
        // network write or reuse the snapshot read before a failed claim.
        timer.current = window.setTimeout(() => {
          timer.current = null
          if (valid()) void commit({ type: "recover", now: Date.now(), error: recoveryMessage }, undefined, authedRef.current ? "migrate" : undefined)
        }, Math.min(15_000, 250 * 2 ** Math.min(count - 1, 6)))
      }
      return null
    }
    repairs.applied(pending)
    // A successful read of the same queued item does not demonstrate
    // write access. Retain the backoff until a mutation succeeds.
    if (result.changed || !Object.keys(result.state.byRoom).length) cancelRetry()
    if (result.legacyIssue) setNotice({ text: t("Some older queued messages could not be migrated. The original data was kept."), tone: "warn" })
    if (result.changed) {
      noteQueuedWork(loginId, Object.keys(result.state.byRoom).length > 0)
      changed()
    }
    if (migrate) loadingQueue.current = false
    if (passive && sameOutbox(outboxRef.current, result.state)) return outboxRef.current
    // Other tabs can cancel or replace a failed queue entry while this
    // tab is reviewing its retry. Remove only obsolete local failures,
    // never a direct send or a bubble that a late receipt already settled.
    const roomId = roomRef.current
    const previous = outboxOf(outboxRef.current, roomId)
    if (previous.some(entry => entry.status === "failed")) {
      const retained = new Set(outboxOf(result.state, roomId).map(entry => entry.cid))
      const gone = previous.filter(entry => entry.status === "failed" && !retained.has(entry.cid))
      if (gone.length) dispatch({ type: "outbox-settled", ids: new Set(gone.map(entry => entry.cid)) })
    }
    outboxRef.current = result.state
    setOutboxState(result.state)
    return result.state
  }, [loginId, login, relayId, connection, receipts, changed, setNotice, cancelRetry, repairs, recoveryMessage, authedRef, roomRef, dispatch])

  useEffect(() => {
    activeLogin.current = loginId
    window.addEventListener("pagehide", connection.close)
    return () => {
      window.removeEventListener("pagehide", connection.close)
      connection.close()
      activeLogin.current = ""
      generation.current = Symbol()
      cancelRetry()
      repairs.clear()
    }
  }, [loginId, relayId, cancelRetry, repairs, connection])

  useEffect(() => {
    if (!authed || !loginId) return
    void retryDiscardedQueues(loginId, relayId)
    let active = true
    loadingQueue.current = true
    void commitShared({ type: "recover", now: Date.now(), error: recoveryMessage }, undefined, "migrate").then(result => {
      if (active && !result) loadingQueue.current = hasQueuedWork(loginId)
    })
    return () => { active = false }
  }, [authed, loginId, relayId, commitShared, recoveryMessage])

  type SnapshotReceipts = { type: "receipts"; roomId: string; frames: FinalFrame[] }
  // Every tab receives the receipt. A late read-modify-write for the
  // previous message can otherwise undo the next claim. Serialize the
  // storage transactions, leaving the network outside the critical section.
  const commitFlight = useCallback(async (action: OutboxAction | SnapshotReceipts): Promise<OutboxState | null> => {
    // Note the receipt before opening a new transaction. A claim may
    // already be reading a stale copy in another task.
    if (action.type === "receipts") receipts.noteFrames(action.roomId, targetOf(action.roomId), action.frames)
    else if ("roomId" in action) receipts.note(action, targetOf(action.roomId))
    return commitShared(action.type === "receipts" ? null : action)
  }, [commitShared, receipts, targetOf])

  useEffect(() => {
    if (!loginId) return
    const { refresh, close } = queueRefresh(() => commitShared(null, undefined, "refresh"))
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === QUEUE_SIGNAL) refresh()
      if (authed && event.newValue && (event.key === OUTBOX_STORAGE_KEY || event.key === OUTBOX_DISCARD_KEY)) {
        void commitShared(null, undefined, "migrate")
      }
    }
    const up = () => { setBrowserOnline(true); refresh() }
    const down = () => setBrowserOnline(false)
    const visible = () => {
      if (document.hidden) return
      setBrowserOnline(navigator.onLine !== false)
      refresh()
    }
    try {
      const channel = new BroadcastChannel(QUEUE_SIGNAL + ":" + loginId)
      channel.onmessage = refresh
      bus.current = channel
    } catch { /* Fallback to a content-free localStorage notification. */ }
    window.addEventListener("storage", onStorage)
    window.addEventListener("online", up)
    window.addEventListener("offline", down)
    window.addEventListener("pageshow", visible)
    document.addEventListener("visibilitychange", visible)
    return () => {
      close()
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("online", up)
      window.removeEventListener("offline", down)
      window.removeEventListener("pageshow", visible)
      document.removeEventListener("visibilitychange", visible)
      bus.current?.close()
      bus.current = null
    }
  }, [authed, commitShared, loginId])

  const bubbleCid = useCallback(
    (key: string): string => {
      const item = transcriptRef.current.items.find((entry) => entry.key === key)
      return item && item.kind === "user" && item.cid ? item.cid : ""
    },
    [transcriptRef],
  )

  const dropFailedBubble = useCallback(
    (cid: string) => {
      const item = transcriptRef.current.items.find((entry) => entry.kind === "user" && entry.cid === cid)
      if (item && item.kind === "user" && item.failed) dispatch({ type: "drop", key: item.key })
    },
    [dispatch, transcriptRef],
  )

  const flushPurges = useCallback(async () => {
    while (pendingPurges.current.length) {
      const action = pendingPurges.current[0]!
      if (!await commitShared(action)) return false
      if (pendingPurges.current[0] === action) pendingPurges.current.shift()
    }
    return true
  }, [commitShared])
  const purgeOutbox = useCallback((removed: SessionRemoved, legacyIds: ReadonlySet<string>, retainFrom?: ReadonlyMap<string, number>, accountId?: string) => {
    const device = devicesRef.current.find(device => device.id === removed.deviceId)
    const target = { deviceId: removed.deviceId, accountId: device?.accountId || accountId || "admin", relayId }
    pendingPurges.current.push({ type: "purge", roomIds: new Set(removed.ids), legacyIds, target, retainFrom })
    return flushPurges()
  }, [devicesRef, flushPurges, relayId])

  // A storage failure must not turn a cancel click into a send on reconnect.
  const cancelOutboxEntry = useCallback(async (roomId: string, cid: string) => {
    const target = targetOf(roomId)
    if (!target) return false
    pendingOutboxCancels.add(cid)
    const next = await commitShared({ type: "cancel", target, roomId, cid })
    if (!next) {
      changed()
      setNotice({ text: t("Could not save cancellation. Retry before reloading or opening another tab."), tone: "bad" })
      return false
    }
    pendingOutboxCancels.delete(cid)
    if (outboxOf(next, roomId).some((entry) => entry.cid === cid)) return false
    dropFailedBubble(cid)
    return true
  }, [commitShared, changed, dropFailedBubble, pendingOutboxCancels, setNotice, targetOf])

  /** Queue panel "Retry": failed -> queued with fresh cid + dedupeKey (equivalent to resending), replays immediately if sendable */
  const outboxRetry = useCallback(async (cid: string, reviewed = false) => {
    const roomId = roomRef.current
    const target = targetOf(roomId)
    if (!target) return
    const next = await commitShared({ type: "retry", reviewed, target, roomId, cid, nextCid: newCid(), nextDedupeKey: newDedupeKey() })
    if (!next) setNotice({ text: t("Unable to save the queue. Check browser storage and retry."), tone: "bad" })
    else if (!outboxOf(next, roomId).some((entry) => entry.cid === cid)) dropFailedBubble(cid)
  }, [commitShared, dropFailedBubble, roomRef, setNotice, targetOf])

  const sendOffline = useCallback((): boolean => {
    if (!authedRef.current || !onlineRef.current) return true
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true
    if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
      const device = devicesRef.current.find((item) => item.id === selectedDeviceRef.current)
      const room = roomsRef.current.find(item => item.id === roomRef.current)
      if (!device?.online || !room || roomDeviceId(room) !== device.id) return true
    }
    return false
  }, [authedRef, deviceModeRef, devicesRef, onlineRef, roomRef, roomsRef, selectedDeviceRef])

  return {
    outboxState,
    pendingOutboxCancels,
    hasReceipt: receipts.has,
    clearLoginOutbox,
    loadingQueue,
    outboxRef,
    outboxOwnerRef,
    browserOnline,
    commitShared,
    commitFlight,
    bubbleCid,
    targetOf, cancelOutboxEntry, outboxRetry, purgeOutbox, flushPurges,
    sendOffline,
  }
}
