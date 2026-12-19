/**
 * Dialog answering, inbox dismissal, and per-room schedule operations
 * extracted from `useRelay.ts`.
 */
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { DialogAnswer, DialogAnswerResult, DialogCard, DialogReceipt } from "@/chat/composer/promptModel"
import { RelayError, errorCode } from "./devices.ts"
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
  wsRef: MutableRefObject<WebSocket | null>
  dialogsRef: MutableRefObject<DialogCard[]>
  schedulesRef: MutableRefObject<Record<string, ScheduleEntry[]>>
  setSchedulesByRoom: Dispatch<SetStateAction<Record<string, ScheduleEntry[]>>>
  setDialogReceipts: Dispatch<SetStateAction<DialogReceipt[]>>
  awaitRoomKey: (roomId: string, park: boolean) => Promise<CryptoKey | null>
  sendQuery: (frame: Record<string, unknown>) => Promise<Record<string, unknown>>
  pushNotice: (input: { level: "error" | "warning" | "info"; title: string }) => unknown
}

export function useRelayDialogsAndSchedules(args: UseRelayDialogsAndSchedulesArgs) {
  const {
    roomRef,
    wsRef,
    dialogsRef,
    schedulesRef,
    setSchedulesByRoom,
    setDialogReceipts,
    awaitRoomKey,
    sendQuery,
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
    (room: string, dialogId: string, answer: DialogAnswer): Promise<DialogAnswerResult> => {
      if (!room) return Promise.resolve("error")
      const fail = (): DialogAnswerResult => {
        pushNotice({ level: "error", title: t("Failed to send answer. Please try again") })
        return "error"
      }
      const run = async (): Promise<DialogAnswerResult> => {
        const card = room === roomRef.current ? dialogsRef.current.find((item) => item.dialogId === dialogId) : undefined
        const sealed = card?.sealed === true
        let sealKey: CryptoKey | null = null
        if (sealed) {
          sealKey = await awaitRoomKey(room, false)
          if (!sealKey) return fail()
        }
        const frame = await dialogAnswerFrame({ room, dialogId, answer, sealed, sealKey })
        if (!frame) return fail()
        return sendQuery(frame).then(
          () => "ok" as const,
          (error: unknown) => {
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
    [awaitRoomKey, dialogsRef, pushNotice, roomRef, sendQuery],
  )

  const sendDialogAnswer = useCallback(
    (dialogId: string, answer: DialogAnswer): Promise<DialogAnswerResult> => sendDialogAnswerTo(roomRef.current, dialogId, answer),
    [roomRef, sendDialogAnswerTo],
  )

  const dismissInbox = useCallback(
    (key: string) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN || !key) return
      try {
        ws.send(JSON.stringify({ type: "inbox_dismiss", key }))
      } catch {}
    },
    [wsRef],
  )

  const createSchedule = useCallback(
    (input: ScheduleCreateInput): Promise<ScheduleEntry | null> => {
      const room = roomRef.current
      if (!room) return Promise.reject(new RelayError("no_room", t("No session is open")))
      return sendQuery({ type: "schedule_create", roomId: room, ...input }).then((msg) => {
        const entries = parseScheduleEntries([msg.data])
        return entries[0] ?? null
      })
    },
    [roomRef, sendQuery],
  )

  const cancelSchedule = useCallback(
    (scheduleId: string): Promise<void> => sendQuery({ type: "schedule_cancel", scheduleId }).then(() => undefined),
    [sendQuery],
  )

  const fetchScheduleText = useCallback(
    (scheduleId: string): Promise<string | null> =>
      sendQuery({ type: "schedule_text", scheduleId }).then(
        (msg) => parseScheduleTextData(msg.data)?.text ?? null,
        () => null,
      ),
    [sendQuery],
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
