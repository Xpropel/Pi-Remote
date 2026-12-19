/**
 * Approval card state (design section 6.4 PiApprovalCard, section 5 "Waiting for your answer", section 10; v1.2 M-06 adds expired and observe). Pure functions, directly loadable by node --test.
 */

/** Compatible with DialogCard in chat/composer/PromptWaiting.tsx; keeps only needed fields */
import { t, tpl } from "../../i18n/index.ts"
export type PiDialogLike = { dialogId: string; startedAt: number; timeout?: number; answerable?: boolean }

export type PiDialogCardStatus = "open" | "sending" | "failed" | "answered-elsewhere" | "denied" | "expired" | "stopped"

/**
 * Receipt for this card (assembled by container from sendDialogAnswer progress, dialog_close reason, and dialogReceipts).
 * Relay's existing DialogReceipt only covers "denied"; sending / failed / answered-elsewhere / expired / stopped (turn stopped unanswered) are supplied by container.
 */
export type PiDialogReceiptView = { dialogId: string; status: Exclude<PiDialogCardStatus, "open">; at: number }

export type PiDialogCardView = {
  state: PiDialogCardStatus
  /** Remaining seconds; null if host gave no timeout (never invent a countdown) */
  remainingSec: number | null
  /** answerable !== true: read-only observer ("Can only answer on a computer", no options) */
  observe: boolean
  /** Causes composer to enter blockedBy: "approval" (answerable and still open) */
  blocksComposer: boolean
  /** Hide timestamp for terminal receipts (expired / denied / answered-elsewhere / stopped); null otherwise */
  hideAt: number | null
}

/** Expired / denied receipts stay for 8s (or disappear when the next card arrives, handled by container) */
export const PI_DIALOG_RECEIPT_MS = 8000

/** (b+) read-only copy for a sealed card this end cannot read: the key
 *  not having arrived yet and the key never matching are different
 *  states, so the copy differs. Single source for all three shells. */
export function dialogSealedBlockedText(blocked: "waiting" | "failed"): string {
  return blocked === "waiting" ? t("Encrypted · Waiting for content key") : t("Encrypted · Unable to decrypt")
}

/** The fields the approval-gate detection reads (structural subset of the
 *  dialog card types used by the three shells). */
export type PiDialogApprovalLike = { kind: string; title?: string; options?: string[]; message?: string }

const APPROVAL_OPTION_FIRST = "Allow once"
const APPROVAL_OPTION_DENY = "Deny"
export const ASK_FREE_TEXT_SENTINEL = "Other (type your own)..."
const APPROVAL_OPTION_SESSION: readonly string[] = ["Allow for this session"]

/**
 * Approval-gate dialogs (the bridge's tool_call gate) arrive as ordinary
 * select dialogs; the only reliable marker is their fixed option triple
 * (allow once / allow for this session / deny). ask_user questions carry
 * arbitrary options, so they never match this.
 */
export function dialogIsApproval(card: PiDialogApprovalLike | null | undefined): boolean {
  if (!card || card.kind !== "select") return false
  const options = card.options ?? []
  return options.length === 3 && options[0] === APPROVAL_OPTION_FIRST && options[2] === APPROVAL_OPTION_DENY && APPROVAL_OPTION_SESSION.includes(options[1])
}

/**
 * Split a gate dialog into its question line and the command it asks
 * about. Shipped frames embed the summary in the title
 * ("Allow <tool>? <summary>") and carry no message; gallery frames carry
 * the command in message under a free-form question title.
 */
export function approvalPartsOf(card: PiDialogApprovalLike): { question: string; command: string } {
  const title = card.title ?? ""
  const english = /^Allow\s+(\S+?)(\s+outside the workspace)?\?\s*([\s\S]*)$/.exec(title)
  if (english) {
    const tool = english[1]
    const question = english[2] ? tpl`Allow ${tool} outside the workspace?` : tpl`Allow ${tool}?`
    return { question, command: (card.message || english[3] || "").trim() }
  }
  return { question: title, command: (card.message ?? "").trim() }
}

/** Card + receipt + now -> one of six states. Returns null when dialog is absent. */
export function dialogCardState(dialog: PiDialogLike | null | undefined, receipt: PiDialogReceiptView | null | undefined, now: number): PiDialogCardView | null {
  if (!dialog) return null
  const observe = dialog.answerable !== true
  const deadline = typeof dialog.timeout === "number" && dialog.timeout > 0 ? dialog.startedAt + dialog.timeout : null
  const mine = receipt && receipt.dialogId === dialog.dialogId ? receipt : null
  let state: PiDialogCardStatus = mine ? mine.status : "open"
  let endedAt = mine ? mine.at : null
  if ((state === "open" || state === "failed") && deadline !== null && now >= deadline) {
    state = "expired"
    endedAt = deadline
  }
  const remainingSec = deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000))
  const final = state === "expired" || state === "denied" || state === "answered-elsewhere" || state === "stopped"
  return {
    state,
    remainingSec: final ? null : remainingSec,
    observe,
    blocksComposer: !observe && !final,
    hideAt: final && endedAt !== null ? endedAt + PI_DIALOG_RECEIPT_MS : null,
  }
}
