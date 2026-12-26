import { useCallback, useEffect, type RefObject } from "react"
import { setRemoteImageLoader } from "@/conversation/remoteImage"
import { t } from "../i18n/index.ts"
import { protectedPreview, readFilePreview } from "./data/filePreview.ts"
import { COPY, RelayError, type Device, type RoomInfo } from "./devices.ts"
import { historyRevision } from "./data/sessionAccess.ts"
import type { LazySelection } from "./lazySession.ts"
import type { ServerInfo } from "./protocol.ts"
import type { ViewerIdentityCore } from "./viewerIdentity.ts"

type FileContext = {
  roomId: string
  draftKey: string
  roomRef: RefObject<string>
  draftOwnerRef: RefObject<string>
  lazySessionRef: RefObject<LazySelection | null>
  roomsRef: RefObject<RoomInfo[]>
  devicesRef: RefObject<Device[]>
  selectedDeviceRef: RefObject<string | null>
  wsRef: RefObject<WebSocket | null>
  authModeRef: RefObject<"key" | "token">
  authedRef: RefObject<boolean>
  onlineRef: RefObject<boolean>
  serverRef: RefObject<ServerInfo>
  identityCoreRef: RefObject<ViewerIdentityCore | null>
  captureDraft: () => { active: () => boolean }
  runCommand: (command: string, args: Record<string, unknown>, sessionId: string) => Promise<unknown>
  runDeviceCommand: (device: string, command: string, args: Record<string, unknown>) => Promise<unknown>
}

/** Keep the loader stable through stream updates. Capture and verify
 * the actual room, computer and key when the user opens a reference. */
export function useRelayFilePreview({
  roomId, draftKey, draftOwnerRef, lazySessionRef, roomsRef, roomRef, selectedDeviceRef, devicesRef,
  wsRef, authModeRef, authedRef, serverRef, identityCoreRef, onlineRef, captureDraft, runCommand, runDeviceCommand,
}: FileContext) {
  // A file citation belongs to the session that rendered it. An online
  // room in the same directory, or a different computer with the same
  // file name, is never a fallback. Recheck after asynchronous reads too.
  const readSession = useCallback((liveOnly: boolean) => {
    if (!authedRef.current) throw new RelayError("offline", t("Connection lost. Try again later"))
    const live = roomRef.current ? roomsRef.current.find(r => r.id === roomRef.current) : undefined
    const source = lazySessionRef.current || live
    const deviceId = source?.deviceId
    const device = devicesRef.current.find(row => row.id === deviceId)
    const cwd = source?.cwd
    const online = !!(live?.online && live === source && onlineRef.current)
    if (!source || !deviceId || !device || !cwd || source.id !== roomId || deviceId !== selectedDeviceRef.current ||
        !draftKey || draftOwnerRef.current !== draftKey || (!online && (liveOnly || !historyRevision(device))) ||
        source.accessRevision !== historyRevision(device)) {
      throw new RelayError("no_room", t("Target session changed; operation was not executed"))
    }
    if (!online && !device.online) throw new RelayError("device_offline", COPY.deviceOffline)
    const socket = wsRef.current
    const owner = captureDraft()
    const sealed = protectedPreview(device, source, online)
    const keyNow = () => {
      const core = identityCoreRef.current
      const account = serverRef.current.accountId
      if (!sealed || authModeRef.current !== "key" || !core || core.accountId() !== account || core.snapshot().keyMismatch) return null
      return core.ackCryptoKey(account)
    }
    const key = keyNow()
    const current = () => {
      const row = lazySessionRef.current || roomsRef.current.find(r => r.id === roomRef.current)
      const pc = devicesRef.current.find(d => d.id === deviceId)
      return wsRef.current === socket && authedRef.current && owner.active() && !!pc && pc.auth === device.auth &&
        row?.id === roomId && row.deviceId === deviceId && row.cwd === cwd && protectedPreview(pc, row, online) === sealed &&
        keyNow() === key && row.accessRevision === source.accessRevision && (row.clearedAt || 0) === (source.clearedAt || 0)
    }
    return { sessionId: source.id, deviceId, cwd, online, sealed, key, current }
  }, [authModeRef, authedRef, captureDraft, devicesRef, draftKey, draftOwnerRef, identityCoreRef, lazySessionRef,
    onlineRef, roomId, roomRef, roomsRef, selectedDeviceRef, serverRef, wsRef])

  const getFile = useCallback(async (path: string, opts?: { forceRefresh?: boolean }) => {
    const target = typeof path === "string" ? path.trim() : ""
    if (!target) throw new RelayError("path_required", t("Enter a file path"))
    const scope = readSession(false)
    const { deviceId, sessionId, online } = scope
    return readFilePreview(scope, { command: "get_file", path: target, forceRefresh: opts?.forceRefresh },
      args => online ? runCommand("get_file", args, sessionId) : runDeviceCommand(deviceId, "get_file", args))
  }, [readSession, runCommand, runDeviceCommand])

  /** Only an online session may resolve its own omitted image blocks. */
  const getImage = useCallback(async (entryId: string, blockIndex: number) => {
    const id = typeof entryId === "string" ? entryId.trim() : ""
    if (!id) throw new RelayError("bad_args", t("Missing image locator (entryId)"))
    if (!Number.isInteger(blockIndex) || blockIndex < 0) throw new RelayError("bad_args", t("Invalid image position (blockIndex)"))
    const scope = readSession(true)
    return readFilePreview(scope, { command: "get_image", entryId: id, blockIndex },
      args => runCommand("get_image", args, scope.sessionId))
  }, [readSession, runCommand])

  // Lightbox does not receive relay via props: register active session's loader channel, unregister on unmount/relay change.
  useEffect(() => {
    return setRemoteImageLoader((ref) => getImage(ref.entryId, ref.blockIndex))
  }, [getImage])

  return { getFile, getImage }
}
