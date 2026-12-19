/**
 * Connection control, query settlement, room-switch verification, and viewer
 * identity action callbacks extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { CommandChannel } from "./commands.ts"
import {
  COPY,
  GET_SESSIONS_TIMEOUT_MS,
  RelayError,
  devicePlatformOf,
  roomDeviceId,
  samePath,
  type Device,
  type RoomInfo,
} from "./devices.ts"
import { parsePairLookup, type PairLookupInfo } from "./pairLink.ts"
import { pairLookupFrame } from "./protocol.ts"
import { safeStore } from "./relayHelpers.ts"
import { PROBE_TIMEOUT_MS, type Notice, type RelayQueryWaiter } from "./relayTypes.ts"
import { viewerIdentity as viewerIdentityFacade, type ViewerIdentityCore } from "./viewerIdentity.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayConnectionOpsArgs {
  wsRef: MutableRefObject<WebSocket | null>
  authedRef: MutableRefObject<boolean>
  tokenRef: MutableRefObject<string>
  stopRef: MutableRefObject<boolean>
  backoffRef: MutableRefObject<number>
  lastRxRef: MutableRefObject<number>
  probeTimerRef: MutableRefObject<number | null>
  roomRef: MutableRefObject<string>
  roomsRef: MutableRefObject<RoomInfo[]>
  devicesRef: MutableRefObject<Device[]>
  expectedSessionFile: MutableRefObject<string | null>
  expectedRoomId: MutableRefObject<string | null>
  queriesRef: MutableRefObject<Map<string, RelayQueryWaiter>>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  keyAuthBlockedFpRef: MutableRefObject<string | null>
  pairLookupStashRef: MutableRefObject<{ code: string; info: PairLookupInfo } | null>
  channel: CommandChannel
  connectRef: MutableRefObject<() => void>
  ensureIdentityReady: () => Promise<ViewerIdentityCore | null>
  syncIdentityState: () => void
  setAuthed: Dispatch<SetStateAction<boolean>>
  setToken: Dispatch<SetStateAction<string>>
  setEverConnected: Dispatch<SetStateAction<boolean>>
  setAuthError: Dispatch<SetStateAction<string>>
  setNotice: (next: Notice | ((prev: Notice) => Notice)) => void
}

export function useRelayConnectionOps(args: UseRelayConnectionOpsArgs) {
  const {
    wsRef,
    authedRef,
    tokenRef,
    stopRef,
    backoffRef,
    lastRxRef,
    probeTimerRef,
    roomsRef,
    devicesRef,
    expectedSessionFile,
    expectedRoomId,
    queriesRef,
    identityCoreRef,
    keyAuthBlockedFpRef,
    pairLookupStashRef,
    channel,
    connectRef,
    ensureIdentityReady,
    syncIdentityState,
    setAuthed,
    setToken,
    setEverConnected,
    setAuthError,
    setNotice,
  } = args

  const querySeq = useRef(0)

  const settleQuery = useCallback(
    (id: string, msg: Record<string, unknown> | null, error: Error | null) => {
      const pending = queriesRef.current.get(id)
      if (!pending) return
      queriesRef.current.delete(id)
      window.clearTimeout(pending.timer)
      if (error) pending.reject(error)
      else pending.resolve(msg || {})
    },
    [queriesRef],
  )

  const rejectQueries = useCallback(
    (error: Error, onlyId = "") => {
      if (onlyId) {
        settleQuery(onlyId, null, error)
        return
      }
      for (const id of [...queriesRef.current.keys()]) settleQuery(id, null, error)
    },
    [queriesRef, settleQuery],
  )

  const sendQuery = useCallback(
    (frame: Record<string, unknown>) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new RelayError("offline", t("Connection unavailable")))
      const id = "q" + (++querySeq.current) + "_" + Math.random().toString(36).slice(2, 8)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          queriesRef.current.delete(id)
          reject(new RelayError("timeout", COPY.requestTimeout))
        }, GET_SESSIONS_TIMEOUT_MS)
        queriesRef.current.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ ...frame, id }))
        } catch {
          window.clearTimeout(timer)
          queriesRef.current.delete(id)
          reject(new RelayError("offline", t("Send failed")))
        }
      })
    },
    [queriesRef, wsRef],
  )

  const reconnect = useCallback(
    (force: boolean) => {
      if (!tokenRef.current || stopRef.current) return
      const state = wsRef.current ? wsRef.current.readyState : WebSocket.CLOSED
      if (state === WebSocket.CONNECTING) return
      if (state === WebSocket.OPEN && !force) return
      if (state !== WebSocket.CLOSED) {
        authedRef.current = false
        setAuthed(false)
        channel.disconnected()
        rejectQueries(new RelayError("offline", t("Connection disconnected")))
      }
      backoffRef.current = 1000
      connectRef.current()
    },
    [authedRef, backoffRef, channel, connectRef, rejectQueries, setAuthed, stopRef, tokenRef, wsRef],
  )

  const probe = useCallback(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || !authedRef.current || probeTimerRef.current) return
    const sentAt = Date.now()
    try {
      ws.send(JSON.stringify({ type: "ping" }))
    } catch {
      reconnect(true)
      return
    }
    probeTimerRef.current = window.setTimeout(() => {
      probeTimerRef.current = null
      if (wsRef.current === ws && lastRxRef.current < sentAt) reconnect(true)
    }, PROBE_TIMEOUT_MS)
  }, [authedRef, lastRxRef, probeTimerRef, reconnect, wsRef])

  const reconnectNow = useCallback(() => reconnect(false), [reconnect])

  const login = useCallback(
    (value: string) => {
      const next = value.trim()
      if (!next) {
        setAuthError(t("Enter viewerToken"))
        return
      }
      safeStore.set("pi_remote_viewer_token", next)
      tokenRef.current = next
      setToken(next)
      setEverConnected(false)
      setAuthError("")
    },
    [setAuthError, setEverConnected, setToken, tokenRef],
  )

  const checkSwitchedRoom = useCallback(
    async (roomId: string, sessionFile: string) => {
      try {
        const state = (await channel.command(roomId, "get_state", {}, t("Verification timed out"))) as { sessionFile?: string } | null
        const actual = state && state.sessionFile ? String(state.sessionFile).replace(/\\/g, "/") : ""
        expectedSessionFile.current = null
        expectedRoomId.current = null
        const switchedRoom = roomsRef.current.find((room) => room.id === roomId)
        const platform = switchedRoom ? devicePlatformOf(devicesRef.current, roomDeviceId(switchedRoom)) : undefined
        if (actual && !samePath(actual, sessionFile, platform)) {
          setNotice({ text: t("The switched session doesn't match expectations. Confirm which session to view in the list on the left."), tone: "warn" })
        }
      } catch {
        expectedSessionFile.current = null
        expectedRoomId.current = null
      }
    },
    [channel, devicesRef, expectedRoomId, expectedSessionFile, roomsRef, setNotice],
  )

  const lookupPairLink = useCallback(
    async (code: string): Promise<PairLookupInfo> => {
      const data = await channel.raw(pairLookupFrame(code), t("No response received. Please try again."))
      const info = parsePairLookup(data)
      pairLookupStashRef.current = { code, info }
      return info
    },
    [channel, pairLookupStashRef],
  )

  const enableViewerIdentity = useCallback(async () => {
    const state = await viewerIdentityFacade.enable()
    keyAuthBlockedFpRef.current = null
    syncIdentityState()
    reconnect(true)
    return state
  }, [keyAuthBlockedFpRef, reconnect, syncIdentityState])

  const disableViewerIdentity = useCallback(async () => {
    const core = identityCoreRef.current ?? (await ensureIdentityReady())
    await core?.forget()
    keyAuthBlockedFpRef.current = null
    syncIdentityState()
    reconnect(true)
  }, [ensureIdentityReady, identityCoreRef, keyAuthBlockedFpRef, reconnect, syncIdentityState])

  const retryViewerIdentityAuth = useCallback(() => {
    keyAuthBlockedFpRef.current = null
    reconnect(true)
  }, [keyAuthBlockedFpRef, reconnect])

  const notify = useCallback(
    (text: string, tone: "warn" | "bad" = "warn") => {
      if (!text) setNotice(null)
      else setNotice({ text, tone })
    },
    [setNotice],
  )

  return {
    settleQuery,
    rejectQueries,
    sendQuery,
    reconnect,
    probe,
    reconnectNow,
    login,
    checkSwitchedRoom,
    lookupPairLink,
    enableViewerIdentity,
    disableViewerIdentity,
    retryViewerIdentityAuth,
    notify,
  }
}
