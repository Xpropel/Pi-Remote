/**
 * Remote queue command helpers (`queue_get`, full-text fetch, `queue_send`,
 * `queue_cancel`) extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type MutableRefObject } from "react"
import { RelayError } from "./devices.ts"
import { isRecord } from "./relayHelpers.ts"
import { parseRemoteQueueItem, parseRemoteQueueState, type RemoteQueueState } from "./remoteQueue.ts"
import type { TranscriptAction } from "./transcript.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayRemoteQueueArgs {
  commands: { get: string; send: string; cancel: string }
  roomRef: MutableRefObject<string>
  onlineRef: MutableRefObject<boolean>
  remoteQueueRef: MutableRefObject<RemoteQueueState>
  runCommand: (command: string, args?: Record<string, unknown>, targetRoomId?: string) => Promise<unknown>
  applyRemoteQueueSnapshot: (next: RemoteQueueState) => void
  dispatch: (action: TranscriptAction) => void
}

export function useRelayRemoteQueue(args: UseRelayRemoteQueueArgs) {
  const { commands, roomRef, onlineRef, remoteQueueRef, runCommand, applyRemoteQueueSnapshot, dispatch } = args

  const refreshSeq = useRef(0)
  const refreshRemoteQueue = useCallback(async () => {
    if (!roomRef.current || !onlineRef.current) return null
    const room = roomRef.current
    const before = remoteQueueRef.current
    const seq = ++refreshSeq.current
    const data = await runCommand(commands.get)
    if (room !== roomRef.current || seq !== refreshSeq.current || before !== remoteQueueRef.current) return null
    const next = parseRemoteQueueState(data)
    if (next && next.rev >= before.rev) applyRemoteQueueSnapshot(next)
    return data
  }, [applyRemoteQueueSnapshot, commands.get, onlineRef, remoteQueueRef, roomRef, runCommand])

  const queueFetchFullText = useCallback(
    async (id: string) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", t("Pending message ID is empty"))
      const room = roomRef.current
      const data = await runCommand(commands.get, { id: target, full: true })
      const item = isRecord(data) ? parseRemoteQueueItem(data.item) : null
      if (room !== roomRef.current || !item || item.id !== target || item.status !== "pending") {
        throw new RelayError("internal", t("Full-text fetch response is incomplete"))
      }
      if (item.truncated !== false || (item.textLen != null && item.textLen !== item.text.length)) throw new RelayError("payload_too_large", t("Response is still truncated; unable to retrieve the full text"))
      return { text: item.text, textHash: item.textHash }
    },
    [commands.get, roomRef, runCommand],
  )

  const queueSendNow = useCallback(
    async (id: string, interrupt = true) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", t("Pending message ID is empty"))
      return runCommand(commands.send, { id: target, interrupt })
    },
    [commands.send, runCommand],
  )

  const queueCancel = useCallback(
    async (id: string) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", t("Pending message ID is empty"))
      const room = roomRef.current
      const item = remoteQueueRef.current.items.find((entry) => entry.id === target)
      const data = await runCommand(commands.cancel, { id: target })
      if (item?.cid && room === roomRef.current) dispatch({ type: "queue-drop", cid: item.cid })
      return data
    },
    [commands.cancel, dispatch, remoteQueueRef, roomRef, runCommand],
  )

  return {
    refreshRemoteQueue,
    queueFetchFullText,
    queueSendNow,
    queueCancel,
  }
}
