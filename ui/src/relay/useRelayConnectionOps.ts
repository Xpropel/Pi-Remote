/**
 * Connection control, query settlement, room-switch verification, and viewer
 * identity action callbacks extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { watchRelaySocket } from "./heartbeat.ts"
import type { RelayActions, SendRelayAction } from "./relayActions.ts"
import type { CommandChannel } from "./commands.ts"
import {
  RelayError,
  devicePlatformOf,
  roomDeviceId,
  samePath,
  type Device,
  type RoomInfo,
} from "./devices.ts"
import { parsePairLookup, type PairLookupInfo } from "./pairLink.ts"
import { pairLookupFrame } from "./protocol.ts"
import type { Notice } from "./relayTypes.ts"
import { viewerIdentity as viewerIdentityFacade, type ViewerIdentityCore } from "./viewerIdentity.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayConnectionOpsArgs {
  wsRef: MutableRefObject<WebSocket | null>
  authedRef: MutableRefObject<boolean>
  tokenRef: MutableRefObject<string>
  stopRef: MutableRefObject<boolean>
  genRef: MutableRefObject<number>
  setTrying: Dispatch<SetStateAction<boolean>>
  setStatus: Dispatch<SetStateAction<string>>
  setRetryAt: Dispatch<SetStateAction<number | null>>
  setRetryCount: Dispatch<SetStateAction<number>>
  backoffRef: MutableRefObject<number>
  roomRef: MutableRefObject<string>
  roomsRef: MutableRefObject<RoomInfo[]>
  devicesRef: MutableRefObject<Device[]>
  expectedSessionFileRef: MutableRefObject<string | null>
  switchTicketRef: MutableRefObject<number>
  actionsRef: MutableRefObject<RelayActions>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  keyAuthBlockedFpRef: MutableRefObject<string | null>
  pairLookupStashRef: MutableRefObject<{ code: string; info: PairLookupInfo } | null>
  channel: CommandChannel
  connectRef: MutableRefObject<() => void>
  ensureIdentityReady: () => Promise<ViewerIdentityCore | null>
  syncIdentityState: () => void
  setAuthed: Dispatch<SetStateAction<boolean>>
  setNotice: (next: Notice | ((prev: Notice) => Notice)) => void
}

export function useRelayConnectionOps(args: UseRelayConnectionOpsArgs) {
  const {
    wsRef,
    authedRef,
    tokenRef,
    stopRef,
    genRef, setTrying, setStatus, setRetryAt, setRetryCount,
    backoffRef,
    roomsRef,
    devicesRef,
    roomRef,
    expectedSessionFileRef,
    switchTicketRef,
    actionsRef,
    identityCoreRef,
    keyAuthBlockedFpRef,
    pairLookupStashRef,
    channel,
    connectRef,
    ensureIdentityReady,
    syncIdentityState,
    setAuthed,
    setNotice,
  } = args

  const settleAction = useCallback(
    (id: string, msg: Record<string, unknown> | null, error: Error | null) => actionsRef.current.settle(id, msg, error),
    [actionsRef],
  )
  const rejectActions = useCallback(
    (error: Error) => actionsRef.current.reject(error),
    [actionsRef],
  )
  const sendAction: SendRelayAction = useCallback(
    (frame, signal) => actionsRef.current.send(authedRef.current ? wsRef.current : null, channel, frame, signal),
    [authedRef, channel, actionsRef, wsRef],
  )

  const socketWatchRef = useRef<ReturnType<typeof watchRelaySocket> | null>(null)
  const reconnectRef = useRef<number | null>(null)
  const clearConnectionHandlers = useCallback(() => {
    if (reconnectRef.current !== null) window.clearTimeout(reconnectRef.current)
    reconnectRef.current = null
    socketWatchRef.current?.dispose()
    socketWatchRef.current = null
  }, [])
  const suspendConnection = useCallback(() => {
    socketWatchRef.current?.suspend()
    clearConnectionHandlers()
    setRetryAt(null)
  }, [clearConnectionHandlers, setRetryAt])

  /** A network outage waits for recovery. A server disconnect or a
   * handshake timeout uses normal backoff while the network is up. */
  const bindDisconnect = useCallback((ws: WebSocket, gen: number, clearLiveState: () => void) => {
    const disconnected = (suspended: boolean) => {
      if (gen !== genRef.current || wsRef.current !== ws) return
      socketWatchRef.current = null
      // Reject late frames immediately, including during the backoff window.
      ++genRef.current
      if (stopRef.current) {
        channel.dispose(t("Connection closed"))
        return
      }
      wsRef.current = null
      channel.attach(null)
      authedRef.current = false
      setAuthed(false)
      setTrying(false)
      clearLiveState()
      // Suspend in-flight commands: same relay process returns result via dedupeKey after reconnect without re-executing
      channel.disconnected()
      // An interrupted write has an unknown outcome.
      rejectActions(new RelayError("offline", t("Connection disconnected")))
      if (!tokenRef.current || keyAuthBlockedFpRef.current) {
        setStatus(t("Not connected"))
        setRetryAt(null)
        channel.dispose(t("Connection closed"))
        return
      }
      setStatus(t("Disconnected"))
      if (suspended) {
        setRetryAt(null)
        return
      }
      // Real retry counter: +1 per unexpected disconnect, reset on auth success. Never fabricate attempt 1.
      setRetryCount((count) => count + 1)
      const wait = backoffRef.current
      backoffRef.current = Math.min(wait * 2, 20000)
      setRetryAt(Date.now() + wait)
      reconnectRef.current = window.setTimeout(() => connectRef.current(), wait)
    }
    socketWatchRef.current = watchRelaySocket(ws, () => authedRef.current, disconnected)
  }, [authedRef, backoffRef, channel, connectRef, genRef, keyAuthBlockedFpRef, rejectActions, setAuthed,
    setRetryAt, setRetryCount, setStatus, setTrying, stopRef, tokenRef, wsRef])

  const reconnect = useCallback(
    (force: boolean) => {
      if (!tokenRef.current || stopRef.current) return
      const state = wsRef.current ? wsRef.current.readyState : WebSocket.CLOSED
      if (state === WebSocket.CONNECTING) return
      if (state === WebSocket.OPEN && !force) return
      // A CLOSED socket can still have a queued onclose event. Retire
      // it through the same path as an interruption before replacing it.
      if (wsRef.current) suspendConnection()
      backoffRef.current = 1000
      connectRef.current()
    },
    [backoffRef, connectRef, stopRef, suspendConnection, tokenRef, wsRef],
  )

  const reconnectNow = useCallback(() => reconnect(false), [reconnect])

  const checkSwitchedRoom = useCallback(
    async (roomId: string, sessionFile: string) => {
      const ticket = switchTicketRef.current
      const current = () => ticket === switchTicketRef.current && roomRef.current === roomId && expectedSessionFileRef.current === sessionFile
      try {
        const state = (await channel.command(roomId, "get_state", {}, t("Verification timed out"))) as { sessionFile?: string } | null
        const actual = state && state.sessionFile ? String(state.sessionFile).replace(/\\/g, "/") : ""
        if (!current()) return
        const switchedRoom = roomsRef.current.find((room) => room.id === roomId)
        const platform = switchedRoom ? devicePlatformOf(devicesRef.current, roomDeviceId(switchedRoom)) : undefined
        if (actual && !samePath(actual, sessionFile, platform)) {
          setNotice({ text: t("The switched session doesn't match expectations. Confirm which session to view in the list on the left."), tone: "warn" })
        }
      } catch {
        // Verification is best-effort. A newer switch still owns its own target.
      } finally {
        if (current()) expectedSessionFileRef.current = null
      }
    },
    [channel, devicesRef, expectedSessionFileRef, roomRef, roomsRef, setNotice, switchTicketRef],
  )

  const pairLookupSeq = useRef(0)
  const lookupPairLink = useCallback(
    async (code: string): Promise<PairLookupInfo> => {
      // The relay returns pair_lookup_result (or an id-bearing error), not
      // a generic ack. Keep the same query cancellation path as sessions.
      pairLookupStashRef.current = null
      const seq = ++pairLookupSeq.current
      const generation = genRef.current
      const data = await sendAction(pairLookupFrame(code))
      if (seq !== pairLookupSeq.current || generation !== genRef.current) throw new RelayError("closed", t("Connection closed"))
      const info = parsePairLookup(data)
      pairLookupStashRef.current = { code, info }
      return info
    },
    [genRef, sendAction, pairLookupStashRef],
  )

  const enableViewerIdentity = useCallback(async (registrationToken?: string) => {
    try {
      const state = await viewerIdentityFacade.enable(registrationToken)
      keyAuthBlockedFpRef.current = null
      reconnect(true)
      return state
    } finally {
      // Rejected registrations still leave a local key pair that the
      // owner can retry or discard from this same settings screen.
      syncIdentityState()
    }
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
    settleAction,
    rejectActions,
    sendAction,
    reconnect, bindDisconnect, clearConnectionHandlers, suspendConnection,
    reconnectNow,
    checkSwitchedRoom,
    lookupPairLink,
    enableViewerIdentity,
    disableViewerIdentity,
    retryViewerIdentityAuth,
    notify,
  }
}
