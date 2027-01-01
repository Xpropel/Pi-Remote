import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { SessionLibrary } from "./data/sessionLibrary.ts"
import {
  DELETED_SESSIONS_KEY,
  rememberHidden,
  clearHidden,
  readDeletedSessions,
  withoutDeletedRooms,
} from "./deletedSessions.ts"
import {
  RelayError,
  pendingStartHint,
  SESSION_ONLINE_WATCH_MS,
  type Device,
  type PendingStart,
  type RoomInfo,
} from "./devices.ts"
import type { LazySend } from "./lazySession.ts"
import { deletedStorage, omitRecordKeyWhen } from "./relayHelpers.ts"
import type { Notice } from "./relayTypes.ts"
import { t } from "../i18n/index.ts"

export interface UseRelaySessionOpsArgs {
  relayId: string
  accountId: string
  library: SessionLibrary
  refreshRoster: () => void
  roomRef: MutableRefObject<string>
  roomsRef: MutableRefObject<RoomInfo[]>
  devicesRef: MutableRefObject<Device[]>
  setRooms: Dispatch<SetStateAction<RoomInfo[]>>
  pendingStarts: Record<string, PendingStart>
  setPendingStarts: Dispatch<SetStateAction<Record<string, PendingStart>>>
  pendingWatchRef: MutableRefObject<Record<string, PendingStart & { seen: Set<string> }>>
  onPendingTimeout: (pending: PendingStart) => void
  lazySendRef: MutableRefObject<LazySend | null>
  failLazySendRef: MutableRefObject<(error: string, restore?: boolean) => void>
  setNotice: (next: Notice | ((prev: Notice) => Notice)) => void
}

export function useRelaySessionOps(args: UseRelaySessionOpsArgs) {
  const {
    relayId, accountId, library, refreshRoster, roomRef, roomsRef, setRooms,
    pendingStarts,
    setPendingStarts,
    pendingWatchRef,
    onPendingTimeout,
    lazySendRef,
    failLazySendRef,
    setNotice,
  } = args

  const hideSession = useCallback(
    async ({ deviceId, sessionId }: { deviceId?: string; sessionId: string }) => {
      const id = typeof sessionId === "string" ? sessionId.trim() : ""
      if (!id) throw new RelayError("bad_args", t("Missing session ID"))
      if (!deviceId || !relayId) throw new RelayError("bad_args", t("Missing device ID"))
      const target = { deviceId, accountId, relayId }
      const hidden = rememberHidden(deletedStorage(), id, target)
      if (!hidden) throw new RelayError("storage", t("Could not save hidden sessions. Check browser storage."))
      const rest = withoutDeletedRooms(roomsRef.current, hidden, roomRef.current || null, target)
      if (rest !== roomsRef.current) {
        roomsRef.current = rest
        setRooms(rest)
      }
      library.setHidden(hidden)
      return { status: "hidden" as const }
    },
    [roomRef, roomsRef, setRooms, library, accountId, relayId],
  )

  const showHiddenSessions = useCallback((deviceId: string): number | null => {
    if (!deviceId || !relayId) return null
    const restored = clearHidden(deletedStorage(), { deviceId, accountId, relayId })
    if (restored) {
      library.setHidden(readDeletedSessions(deletedStorage(), Date.now()))
      refreshRoster()
    }
    return restored
  }, [accountId, relayId, library, refreshRoster])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== DELETED_SESSIONS_KEY && event.key !== null) return
      const deleted = readDeletedSessions(deletedStorage(), Date.now())
      const owner = { accountId, relayId }
      const rest = withoutDeletedRooms(roomsRef.current, deleted, roomRef.current || null, owner)
      if (rest !== roomsRef.current) {
        roomsRef.current = rest
        setRooms(rest)
      }
      library.setHidden(deleted)
      // Restoring visibility affects one shared roster. The cached wire
      // pages already contain hidden rows, including on offline devices.
      if (event.key === null || (event.oldValue && event.oldValue !== event.newValue)) refreshRoster()
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [roomRef, roomsRef, setRooms, library, accountId, relayId, refreshRoster])

  const onPendingTimeoutRef = useRef(onPendingTimeout)
  useEffect(() => { onPendingTimeoutRef.current = onPendingTimeout }, [onPendingTimeout])

  useEffect(() => {
    const entries = Object.entries(pendingStarts)
    if (!entries.length) return
    const timers = entries.map(([deviceId, pending]) => {
      const left = SESSION_ONLINE_WATCH_MS - (Date.now() - pending.at)
      return window.setTimeout(() => {
        const current = pendingWatchRef.current[deviceId]
        if (!current || current.at !== pending.at) return
        onPendingTimeoutRef.current(pending)
        delete pendingWatchRef.current[deviceId]
        setPendingStarts((prev) => omitRecordKeyWhen(prev, deviceId, (entry) => entry?.at === pending.at))
        const queued = lazySendRef.current
        if (queued && queued.deviceId === deviceId && queued.sessionId === pending.key) {
          failLazySendRef.current(pendingStartHint(pending.tmuxSession), true)
        } else {
          setNotice({ text: pendingStartHint(pending.tmuxSession), tone: "bad" })
        }
      }, Math.max(0, left))
    })
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [failLazySendRef, lazySendRef, pendingStarts, pendingWatchRef, setNotice, setPendingStarts])

  return { hideSession, showHiddenSessions }
}
