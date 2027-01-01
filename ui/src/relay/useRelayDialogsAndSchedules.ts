/**
 * Dialog answering, inbox dismissal, and per-room schedule operations
 * extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { DialogAnswer, DialogAnswerResult, DialogCard, DialogReceipt } from "@/chat/composer/promptModel"
import { expectedSession, sameTarget, type SessionTarget } from "./sessionTarget.ts"
import type { SendRelayAction } from "./relayActions.ts"
import { errorCode } from "./devices.ts"
import { hasCap, type ServerInfo } from "./protocol.ts"
import type { LoginSession } from "./loginSession.ts"
import type { QueryClient } from "./data/queryClient.ts"
import { markReminder, type InboxEntry } from "./inbox.ts"
import { ScheduleClient } from "./data/schedules.ts"
import { dialogAnswerFrame } from "./dialogCrypto.ts"
import {
  scheduleMapOfRooms,
  type ScheduleEntry,
  type ScheduleCreateInput,
} from "./schedule.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayDialogsAndSchedulesArgs {
  dataClient: QueryClient
  loginSession: LoginSession
  roomRef: MutableRefObject<string>
  targetOf: (room: string) => SessionTarget | null
  serverRef: MutableRefObject<ServerInfo>
  wsRef: MutableRefObject<WebSocket | null>
  inboxRef: MutableRefObject<InboxEntry[]>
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
    dataClient,
    loginSession,
    roomRef,
    targetOf,
    serverRef,
    wsRef,
    dialogsRef,
    inboxRef,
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
    (key: string, receiptId: string | undefined, seenIn?: string) => {
      const seen = seenIn !== undefined
      const row = inboxRef.current.find(item => item.key === key && item.receiptId === receiptId)
      if (!row || !receiptId || !hasCap(serverRef.current, "room.inbox")) return
      const ws = wsRef.current
      const current = () => ws === wsRef.current && row.accountId === serverRef.current.accountId &&
        (!seen || (seenIn === row.roomId && seenIn === roomRef.current)) &&
        inboxRef.current.some(item => item.key === key && item.receiptId === receiptId)
      if (!current()) return
      void markReminder(dataClient.mutate, row, seen, current).catch(error => {
        // A passive read can retry on the next focus. Avoid interrupting
        // a different login or a conversation that the viewer has left.
        if (seen || !current()) return
        pushNotice({ level: "error", title: error instanceof Error && error.message
          ? error.message : t("Connection lost. Try again later") })
      })
    },
    [dataClient, inboxRef, serverRef, wsRef, pushNotice, roomRef],
  )

  // Construct the client on first use so every state read happens inside
  // an action, including a later authorization or response callback.
  const scheduleClientRef = useRef<ScheduleClient | null>(null)
  const schedules = useCallback(() => {
    return scheduleClientRef.current ??= new ScheduleClient(dataClient, {
      room: () => roomRef.current,
      target: targetOf,
      login: () => loginSession.id,
      socket: () => wsRef.current,
      entries: () => schedulesRef.current,
    })
  }, [dataClient, loginSession, roomRef, schedulesRef, targetOf, wsRef])
  const createSchedule = useCallback((input: ScheduleCreateInput, room?: string) =>
    schedules().create(input, room), [schedules])
  const cancelSchedule = useCallback((id: string) => schedules().cancel(id), [schedules])
  const fetchScheduleText = useCallback((id: string) => schedules().text(id), [schedules])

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
