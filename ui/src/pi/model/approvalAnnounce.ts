/**
 * Screen-reader announcements for "waiting for your answer" approval cards (design §4.7 live regions; PLAN 4.5). Pure functions tested directly in Node (test/pi-p4-b.test.mjs).
 *
 * Rules:
 * - When a card appears, announce once: "pi is waiting for your answer: <title>, <question>" (polite; "approval" for tool approvals); never tick remaining time every second.
 * - At 10s left, announce once more: "10 seconds remaining" (rounded up, since the 1s tick may land on 9.6s).
 * - If a card appears with <= 10s left, combine both into one announcement and skip the separate warning.
 * - On a new card (different dialogId), reset announcements and the 10s warning.
 * - Once inactive (timed out / answered elsewhere / denied, collapsed to a receipt row), leave unchanged; the receipt itself has role="status".
 * PiApprovalCard mounts an empty live region first and fills in this text later so screen readers detect the change.
 */

/** Warn again when this many milliseconds remain */
import { t, tpl } from "../../i18n/index.ts"
export const APPROVAL_WARN_MS = 10_000

export interface ApprovalAnnounceState {
  /** Card already announced; null = none yet */
  dialogId: string | null
  /** Text inside the live region */
  text: string
  /** Whether the "N seconds remaining" warning has fired for this card */
  warned: boolean
}

export const APPROVAL_ANNOUNCE_IDLE: ApprovalAnnounceState = Object.freeze({ dialogId: null, text: "", warned: false })

export interface ApprovalAnnounceInput {
  dialogId: string
  /** Answerable state (open / sending / failed) */
  active: boolean
  /** approvalQuestionOf(dialog) */
  question: string
  /** Remaining milliseconds; null when there is no timeout (elapsed wait only) */
  remainingMs: number | null
  /** Tool approval card (dialogIsApproval): announces "approval"; questions/dialogs announce "answer" */
  approval?: boolean
}

/** Text spoken after the card header: joins title and message with ", "; empty when neither is set */
export function approvalQuestionOf(dialog: { title?: string; message?: string }): string {
  return [dialog.title, dialog.message].filter((s): s is string => !!s && s.trim() !== "").join(t(", "))
}

const secondsLeft = (ms: number) => Math.max(1, Math.ceil(ms / 1000))
const inWarnWindow = (ms: number | null): ms is number => ms != null && ms > 0 && ms <= APPROVAL_WARN_MS

/** Next announcement state; returns prev unchanged when nothing updates (caller uses reference equality to decide whether to update the live region) */
export function approvalAnnounceStep(prev: ApprovalAnnounceState, input: ApprovalAnnounceInput): ApprovalAnnounceState {
  if (!input.active) return prev
  const { dialogId, question, remainingMs } = input
  if (prev.dialogId !== dialogId) {
    const waiting = input.approval ? t("pi is waiting for your approval") : t("pi is waiting for your answer")
    const head = question ? tpl`${waiting}: ${question}` : waiting
    if (inWarnWindow(remainingMs)) return { dialogId, text: tpl`${head}. ${secondsLeft(remainingMs)} seconds remaining`, warned: true }
    return { dialogId, text: head, warned: false }
  }
  if (!prev.warned && inWarnWindow(remainingMs)) return { dialogId, text: tpl`${secondsLeft(remainingMs)} seconds remaining`, warned: true }
  return prev
}
