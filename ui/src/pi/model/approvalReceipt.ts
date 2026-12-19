/**
 * Approval card receipt assembly (ApprovalContainer, PLAN 5.4 / §7.2 approval-waiting; design §5 "Waiting for answer", M-06). Pure functions, directly loadable with node --test.
 * Relay provides only two things: dialogs (open cards) and dialogReceipts (dialog_close reason = denied). Remaining receipts are built locally:
 * - Local answer progress (sendDialogAnswer result): sending → sent (bridge accepted, awaiting close frame) / answered-elsewhere (gone) / failed (send error);
 * - Card closed (removed from dialogs): denied receipt wins (including denied locally); locally answered cards disappear directly; past deadline = timed out; rest provisionally marked answered elsewhere,
 *   then checked at render time for whether the turn was stopped (endedReceiptView).
 */
import type { PiDialogLike, PiDialogReceiptView } from "./dialogCard.ts"
import { turnErrorOf } from "./turnError.ts"

/** Local answer progress for a single card */
export type PiLocalAnswer = { status: "sending" | "sent" | "failed" | "answered-elsewhere"; at: number }

/** Open card → receipt expected by dialogCardState: sent is still awaiting close frame, so draw as sending (options disabled); null if unanswered */
export function approvalReceiptOf(dialogId: string, mine: PiLocalAnswer | null | undefined): PiDialogReceiptView | null {
  if (!mine) return null
  return { dialogId, status: mine.status === "sent" ? "sending" : mine.status, at: mine.at }
}

/** Minor clock skew with close frame: closures within 1s of deadline also count as timed out */
export const APPROVAL_EXPIRE_SLACK_MS = 1000

/**
 * Card vanished from dialogs → which receipt to keep (null = remove immediately with no receipt).
 * denied: relay.dialogReceipts (dialog_close reason denied), carrying raw reason text.
 */
export function approvalEndedOf(
  dialog: PiDialogLike,
  mine: PiLocalAnswer | null | undefined,
  denied: readonly { dialogId: string; note?: string }[],
  now: number,
): { receipt: PiDialogReceiptView; note?: string } | null {
  const deny = denied.find((r) => r.dialogId === dialog.dialogId)
  if (deny) return { receipt: { dialogId: dialog.dialogId, status: "denied", at: now }, ...(deny.note ? { note: deny.note } : {}) }
  if (mine && (mine.status === "sending" || mine.status === "sent")) return null
  const deadline = typeof dialog.timeout === "number" && dialog.timeout > 0 ? dialog.startedAt + dialog.timeout : null
  const status = deadline !== null && now >= deadline - APPROVAL_EXPIRE_SLACK_MS ? "expired" : "answered-elsewhere"
  return { receipt: { dialogId: dialog.dialogId, status, at: now } }
}

/** Fields from a transcript entry needed to judge how the turn ended (subset of relay Item) */
export type PiTurnEndLike = { kind: string; stopReason?: string; errorMessage?: string; startedAt?: number; timestamp?: number }

/** Wait at most this long after card close to see whether the turn stopped; otherwise render "Answered on another device" */
export const APPROVAL_REASON_WAIT_MS = 1000

/**
 * Stopped ending: aborted, or error + AbortSignal text. When stopped during tool execution (card open), pi logs the subsequent model call as
 * stopReason "error", errorMessage "The operation was aborted."; matches transcript footer rule (turnErrorOf treats as "Stopped generating", not error).
 */
function stopEnded(item: PiTurnEndLike): boolean {
  if (item.stopReason === "aborted") return true
  return item.stopReason === "error" && turnErrorOf("error", item.errorMessage)?.error === false
}

/** Turn was stopped after card opened: last assistant message in stream is a stopped ending after card open (pi pulls card before emitting closing message) */
export function stoppedAfter(dialog: PiDialogLike, items: readonly PiTurnEndLike[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== "assistant") continue
    const at = item.startedAt ?? item.timestamp
    return stopEnded(item) && typeof at === "number" && at >= dialog.startedAt - APPROVAL_EXPIRE_SLACK_MS
  }
  return false
}

/**
 * Receipt text to show now for a closed card (recomputed each render; null = wait). "Answered on another device" is inferred: close frame omits reason (observed card) or relay dropped it,
 * and stopping a turn also closes the card before the closing message arrives. So once a stopped ending appears after card open → "Turn stopped" (stopped);
 * before APPROVAL_REASON_WAIT_MS elapses without clarity → hide temporarily to avoid flashing "answered elsewhere" then switching; show it after wait.
 */
export function endedReceiptView(
  receipt: PiDialogReceiptView,
  dialog: PiDialogLike,
  items: readonly PiTurnEndLike[],
  now: number,
): PiDialogReceiptView | null {
  if (receipt.status !== "answered-elsewhere") return receipt
  if (stoppedAfter(dialog, items)) return { ...receipt, status: "stopped" }
  return now - receipt.at < APPROVAL_REASON_WAIT_MS ? null : receipt
}
