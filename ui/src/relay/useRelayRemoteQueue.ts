/**
 * Remote queue command helpers (`queue_get`, full-text fetch, `queue_send`,
 * `queue_cancel`) extracted from `useRelay.ts`.
 */
import { useCallback, type MutableRefObject } from "react"
import { RelayError } from "./devices.ts"
import { isRecord } from "./relayHelpers.ts"
import { parseRemoteQueueItem, parseRemoteQueueState, type RemoteQueueState } from "./remoteQueue.ts"
import type { TranscriptAction } from "./transcript.ts"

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

  const refreshRemoteQueue = useCallback(async () => {
    if (!roomRef.current || !onlineRef.current) return null
    const data = await runCommand(commands.get)
    const next = parseRemoteQueueState(data)
    if (next) applyRemoteQueueSnapshot(next)
    return data
  }, [applyRemoteQueueSnapshot, commands.get, onlineRef, roomRef, runCommand])

  const queueFetchFullText = useCallback(
    async (id: string) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", "待发消息 id 为空")
      const data = await runCommand(commands.get, { id: target, full: true })
      const item = isRecord(data) ? parseRemoteQueueItem(data.item) : null
      if (!item) throw new RelayError("internal", "全文拉取回包不完整")
      if (item.truncated) throw new RelayError("payload_too_large", "回包仍是截断文本，未能取得全文")
      return { text: item.text, textHash: item.textHash }
    },
    [commands.get, runCommand],
  )

  const queueSendNow = useCallback(
    async (id: string, interrupt = true) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", "待发消息 id 为空")
      return runCommand(commands.send, { id: target, interrupt })
    },
    [commands.send, runCommand],
  )

  const queueCancel = useCallback(
    async (id: string) => {
      const target = String(id || "").trim()
      if (!target) throw new RelayError("bad_args", "待发消息 id 为空")
      const item = remoteQueueRef.current.items.find((entry) => entry.id === target)
      const data = await runCommand(commands.cancel, { id: target })
      if (item?.cid) dispatch({ type: "queue-drop", cid: item.cid })
      return data
    },
    [commands.cancel, dispatch, remoteQueueRef, runCommand],
  )

  return {
    refreshRemoteQueue,
    queueFetchFullText,
    queueSendNow,
    queueCancel,
  }
}
