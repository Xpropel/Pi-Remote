/**
 * Dialog answering, inbox dismissal, and per-room schedule operations
 * extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { DialogAnswer, DialogAnswerResult, DialogCard, DialogReceipt } from "@/chat/composer/promptModel"
import { expectedSession, sameTarget, type SessionTarget } from "./sessionTarget.ts"
import type { SendRelayAction } from "./relayActions.ts"
import { RelayError, errorCode } from "./devices.ts"
import { hasCap, type ServerInfo } from "./protocol.ts"
import { dialogAnswerFrame } from "./dialogCrypto.ts"
import {
  parseScheduleEntries,
  parseScheduleTextData,
  scheduleMapOfRooms,
  type ScheduleCreateInput,
  type ScheduleEntry,
} from "./schedule.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayDialogsAndSchedulesArgs {
  roomRef: MutableRefObject<string>
  targetOf: (room: string) => SessionTarget | null
  serverRef: MutableRefObject<ServerInfo>
  wsRef: MutableRefObject<WebSocket | null>
  dialogsRef: MutableRefObject<DialogCard[]>
  schedulesRef: MutableRefObject<Record<string, ScheduleEntry[]>>
  setSchedulesByRoom: Dispatch<SetStateAction<Record<string, ScheduleEntry[]>>>
  setDialogReceipts: Dispatch<SetStateAction<DialogReceipt[]>>
  awaitRoomKey: (roomId: string, park: boolean) => Promise<CryptoKey | null>
  sendAction: SendRelayAction
  pushNotice: (input: { level: "error" | "warning" | "info"; title: string }) => unknown
}

export function useRelayDialogsAndSchedules(args: UseRelayDialogsAndSchedulesArgs) {
  const {
    roomRef,
    targetOf,
    serverRef,
    wsRef,
    dialogsRef,
    schedulesRef,
    setSchedulesByRoom,
    setDialogReceipts,
    awaitRoomKey,
    sendAction,
    pushNotice,
  } = args

  const applySchedulesSnapshot = useCallback(
    (rawRooms: unknown): boolean => {
      const { map, seen } = scheduleMapOfRooms(rawRooms)
      if (!seen) return false
      schedulesRef.current = map
      setSchedulesByRoom(map)
      return true
    },
    [schedulesRef, setSchedulesByRoom],
  )

  const sendDialogAnswerTo = useCallback(
    (room: string, dialogId: string, answer: DialogAnswer, expectedDevice?: string | null): Promise<DialogAnswerResult> => {
      if (!room) return Promise.resolve("error")
      const fail = (): DialogAnswerResult => {
        pushNotice({ level: "error", title: t("Failed to send answer. Please try again") })
        return "error"
      }
      const run = async (): Promise<DialogAnswerResult> => {
        const socket = wsRef.current
        const target = targetOf(room)
        if (!target || (expectedDevice && target.deviceId !== expectedDevice)) return "gone"
        const card = room === roomRef.current ? dialogsRef.current.find((item) => item.dialogId === dialogId) : undefined
        const sealed = card?.sealed === true
        let sealKey: CryptoKey | null = null
        if (sealed) {
          sealKey = await awaitRoomKey(room, false)
          if (!sealKey) return fail()
        }
        const frame = await dialogAnswerFrame({ room, dialogId, answer, sealed, sealKey })
        if (!frame || wsRef.current !== socket) return fail()
        if (!sameTarget(target, targetOf(room))) return "gone"
        return sendAction({ ...frame, ...expectedSession(target) }).then(
          () => "ok" as const,
          (error: unknown) => {
            if (errorCode(error) === "result_unknown") {
              pushNotice({ level: "warning", title: t("No response received; result unknown. Please check again later") })
              return "error" as const
            }
            if (errorCode(error) === "dialog_gone") {
              pushNotice({ level: "info", title: t("This dialog has already been handled") })
              return "gone" as const
            }
            return fail()
          },
        )
      }
      return run()
    },
    [awaitRoomKey, dialogsRef, pushNotice, roomRef, sendAction, targetOf, wsRef],
  )

  const sendDialogAnswer = useCallback(
    (dialogId: string, answer: DialogAnswer): Promise<DialogAnswerResult> => sendDialogAnswerTo(roomRef.current, dialogId, answer),
    [roomRef, sendDialogAnswerTo],
  )

  const dismissInbox = useCallback(
    (key: string, expectedAt: number, seenIn?: string) => {
      if (!key) return
      if (seenIn !== undefined) {
        if (seenIn !== roomRef.current || !hasCap(serverRef.current, "inbox.read")) return
        // A passive read receipt can be retried on the next focus. Do not
        // interrupt the conversation if the link drops during page changes.
        void sendAction({ type: "inbox_dismiss", key, expectedAt, seenIn }).catch(() => {})
        return
      }
      const report = (error?: unknown) => {
        pushNotice({ level: "error", title: error instanceof Error && error.message
          ? error.message : t("Connection lost. Try again later") })
      }
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return report()
      if (hasCap(serverRef.current, "inbox.dismiss")) {
        void sendAction({ type: "inbox_dismiss", key, expectedAt }).catch(report)
        return
      }
      try {
        ws.send(JSON.stringify({ type: "inbox_dismiss", key }))
      } catch { report() }
    },
    [sendAction, serverRef, wsRef, pushNotice, roomRef],
  )

  // Keep an ambiguous result with its form. Never replay a creation against
  // a server that did not guarantee deduplication on both attempts.
  const uncertain = useRef(new WeakMap<ScheduleCreateInput, boolean>())
  const createSchedule = useCallback(
    async (input: ScheduleCreateInput, expectedRoom?: string): Promise<ScheduleEntry | null> => {
      const room = roomRef.current
      if (!room) throw new RelayError("no_room", t("No session is open"))
      if (expectedRoom !== undefined && room !== expectedRoom) {
        throw new RelayError("no_room", t("Target session changed; operation was not executed"))
      }
      const supported = !!input.creationKey && hasCap(serverRef.current, "schedule.createKey")
      const prior = uncertain.current.get(input)
      const unknown = () => new RelayError("result_unknown", t("Creation unconfirmed. Check the schedule list before creating another task."))
      if (prior === false || (prior && !supported)) throw unknown()
      try {
        const target = targetOf(room)
        if (!target) throw new RelayError("no_room", t("Target session changed; operation was not executed"))
        const msg = await sendAction({ ...input, type: "schedule_create", roomId: room, ...expectedSession(target) })
        const [entry] = parseScheduleEntries([msg.data])
        if (!entry || entry.roomId !== room) throw unknown()
        uncertain.current.delete(input)
        return entry
      } catch (error) {
        if (!["offline", "timeout", "closed", "result_unknown"].includes(errorCode(error))) throw error
        uncertain.current.set(input, supported)
        if (!supported) throw unknown()
        throw new RelayError("result_unknown", t("Creation unconfirmed. Retry with the same settings to check this schedule."))
      }
    },
    [roomRef, sendAction, serverRef, targetOf],
  )

  const cancelSchedule = useCallback(
    (scheduleId: string): Promise<void> => sendAction({ type: "schedule_cancel", scheduleId }).then(() => undefined),
    [sendAction],
  )

  const fetchScheduleText = useCallback(
    (scheduleId: string): Promise<string | null> =>
      sendAction({ type: "schedule_text", scheduleId }).then(
        (msg) => {
          const body = parseScheduleTextData(msg.data)
          return body?.id === scheduleId ? body.text : null
        },
        () => null,
      ),
    [sendAction],
  )

  const dismissDialogReceipt = useCallback(
    (dialogId: string) => {
      setDialogReceipts((current) => current.filter((item) => item.dialogId !== dialogId))
    },
    [setDialogReceipts],
  )

  return {
    applySchedulesSnapshot,
    sendDialogAnswerTo,
    sendDialogAnswer,
    dismissInbox,
    createSchedule,
    cancelSchedule,
    fetchScheduleText,
    dismissDialogReceipt,
  }
}
