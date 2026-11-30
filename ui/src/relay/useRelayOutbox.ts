/**
 * Local outbox persistence, browser online/offline tracking, and send-readiness
 * helpers extracted from `useRelay.ts` (P5.6).
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react"
import {
  OUTBOX_STORAGE_KEY,
  loadOutbox,
  newOutboxOwner,
  outboxReducer,
  saveOutbox,
  type OutboxAction,
  type OutboxState,
} from "../pi/model/outbox.ts"
import { rosterActive, type Device, type RoomInfo } from "./devices.ts"
import { outboxStorage } from "./relayHelpers.ts"
import type { Transcript, TranscriptAction } from "./transcript.ts"

/** Load persisted outbox on boot, transitioning any mid-flight entries to unknown failure. */
export function initialOutbox(recoverAction: OutboxAction): OutboxState {
  const storage = outboxStorage()
  const loaded = loadOutbox(storage)
  const next = outboxReducer(loaded, recoverAction)
  if (next !== loaded) saveOutbox(storage, next)
  return next
}

export interface UseRelayOutboxArgs {
  recoverAction: OutboxAction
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
    recoverAction,
    authedRef,
    onlineRef,
    deviceModeRef,
    devicesRef,
    roomsRef,
    selectedDeviceRef,
    transcriptRef,
    dispatch,
  } = args

  const [outboxState, setOutboxState] = useState<OutboxState>(() => initialOutbox(recoverAction))
  const outboxRef = useRef(outboxState)
  const outboxOwnerRef = useRef(newOutboxOwner())
  const [browserOnline, setBrowserOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false,
  )

  const commitOutbox = useCallback((action: OutboxAction): OutboxState | null => {
    const storage = outboxStorage()
    const base = storage ? loadOutbox(storage) : outboxRef.current
    const next = outboxReducer(base, action)
    if (next === base) return base
    if (!saveOutbox(storage, next) && action.type === "enqueue") return null
    outboxRef.current = next
    setOutboxState(next)
    return next
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === OUTBOX_STORAGE_KEY) {
        const next = loadOutbox(outboxStorage())
        outboxRef.current = next
        setOutboxState(next)
      }
    }
    const up = () => setBrowserOnline(true)
    const down = () => setBrowserOnline(false)
    window.addEventListener("storage", onStorage)
    window.addEventListener("online", up)
    window.addEventListener("offline", down)
    return () => {
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("online", up)
      window.removeEventListener("offline", down)
    }
  }, [])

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

  const sendOffline = useCallback((): boolean => {
    if (!authedRef.current || !onlineRef.current) return true
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true
    if (rosterActive({ deviceMode: deviceModeRef.current, devices: devicesRef.current, rooms: roomsRef.current })) {
      const device = devicesRef.current.find((item) => item.id === selectedDeviceRef.current)
      if (!device?.online) return true
    }
    return false
  }, [authedRef, deviceModeRef, devicesRef, onlineRef, roomsRef, selectedDeviceRef])

  return {
    outboxState,
    setOutboxState,
    outboxRef,
    outboxOwnerRef,
    browserOnline,
    commitOutbox,
    bubbleCid,
    dropFailedBubble,
    sendOffline,
  }
}
