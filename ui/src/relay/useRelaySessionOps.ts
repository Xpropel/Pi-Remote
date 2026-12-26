/**
 * Session lifecycle helpers & side-effect watchers extracted from `useRelay.ts`:
 *   - `deleteSessionFile` (legacy room-routed session file deletion)
 *   - `hideSession` (local-only browser sidebar removal)
 *   - cross-tab `DELETED_SESSIONS_KEY` storage synchronization
 *   - `pendingStarts` online watch timeout effect
 */
import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { CommandChannel } from "./commands.ts"
import {
  DELETED_SESSIONS_KEY,
  hiddenKey,
  rememberHidden,
  clearHidden,
  readDeletedSessions,
  rememberDeletedSession,
  withoutDeletedRooms,
} from "./deletedSessions.ts"
import {
  COPY,
  RelayError,
  pendingStartHint,
  SESSION_ONLINE_WATCH_MS,
  devicePlatformOf,
  roomDeviceId,
  samePath,
  type Device,
  type PendingStart,
  type RoomInfo,
  type SessionEntry,
} from "./devices.ts"
import type { LazySend } from "./lazySession.ts"
import { deletedStorage, filterSessionsMapByDeleted, omitRecordKeyWhen } from "./relayHelpers.ts"
import type { Notice } from "./relayTypes.ts"
import { t } from "../i18n/index.ts"

export interface UseRelaySessionOpsArgs {
  socket: MutableRefObject<WebSocket | null>
  relayId: string
  accountId: string
  channel: CommandChannel
  authedRef: MutableRefObject<boolean>
  roomRef: MutableRefObject<string>
  roomsRef: MutableRefObject<RoomInfo[]>
  devicesRef: MutableRefObject<Device[]>
  setRooms: Dispatch<SetStateAction<RoomInfo[]>>
  setSessionsByDevice: Dispatch<SetStateAction<Record<string, SessionEntry[]>>>
  loadSessionsRef: MutableRefObject<(deviceId: string) => void>
  scheduleSessionRefresh: (deviceId: string, delay: number) => void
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
    socket, relayId, accountId,
    channel,
    authedRef,
    roomRef,
    roomsRef,
    devicesRef,
    setRooms,
    setSessionsByDevice,
    loadSessionsRef, scheduleSessionRefresh,
    pendingStarts,
    setPendingStarts,
    pendingWatchRef,
    onPendingTimeout,
    lazySendRef,
    failLazySendRef,
    setNotice,
  } = args

  const deleteSessionFile = useCallback(
    async ({ sessionId, sessionPath, roomId }: { sessionId: string; sessionPath: string; roomId: string }) => {
      const target = typeof sessionPath === "string" ? sessionPath.trim() : ""
      if (!target) throw new RelayError("bad_args", t("Missing session path"))
      if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
      const room = roomId ? roomsRef.current.find((item) => item.id === roomId) : undefined
      if (!room?.online) throw new RelayError("room_offline", t("pi is no longer running in this project"))
      const data = await channel.command(room.id, "delete_session", { sessionPath: target }, COPY.requestTimeout)
      const deviceId = roomDeviceId(room)
      const platform = devicePlatformOf(devicesRef.current, deviceId)
      setSessionsByDevice((prev) => {
        const list = prev[deviceId]
        if (!list) return prev
        return { ...prev, [deviceId]: list.filter((item) => !samePath(item.path, target, platform)) }
      })
      const owner = { deviceId, accountId: room.accountId || accountId, relayId }
      const legacy = rememberDeletedSession(deletedStorage(), hiddenKey(sessionId, owner), Date.now())
      const rest = withoutDeletedRooms(roomsRef.current, legacy, roomRef.current || null, owner)
      if (rest !== roomsRef.current) {
        roomsRef.current = rest
        setRooms(rest)
      }
      scheduleSessionRefresh(deviceId, 800)
      return data
    },
    [authedRef, channel, devicesRef, scheduleSessionRefresh, roomRef, roomsRef, setRooms, setSessionsByDevice, accountId, relayId],
  )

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
      setSessionsByDevice(prev => filterSessionsMapByDeleted(prev, hidden, deviceId, target))
      return { status: "hidden" as const }
    },
    [roomRef, roomsRef, setRooms, setSessionsByDevice, accountId, relayId],
  )

  const refresh = useCallback((deviceId: string) => {
    if (!authedRef.current || socket.current?.readyState !== WebSocket.OPEN) return
    loadSessionsRef.current(deviceId)
    try { socket.current.send(JSON.stringify({ type: "list_rooms" })) } catch { /* Reconnect refreshes the roster. */ }
  }, [socket, authedRef, loadSessionsRef])
  const showHiddenSessions = useCallback((deviceId: string): number | null => {
    if (!deviceId || !relayId) return null
    const restored = clearHidden(deletedStorage(), { deviceId, accountId, relayId })
    if (restored) refresh(deviceId)
    return restored
  }, [accountId, relayId, refresh])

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
      setSessionsByDevice(prev => filterSessionsMapByDeleted(prev, deleted, undefined, owner))
      if (event.oldValue && (!event.newValue || event.newValue.length < event.oldValue.length)) {
        for (const device of devicesRef.current) {
          if (!device.roomOnly && device.online) refresh(device.id)
        }
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [roomRef, roomsRef, setRooms, setSessionsByDevice, devicesRef, accountId, relayId, refresh])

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

  return { deleteSessionFile, hideSession, showHiddenSessions }
}
