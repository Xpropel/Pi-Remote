/** Pure logic for composer / send state machine S0-S7 (Spec 5.2).
 *
 *  Derives "facts → renderable state" only, with no React, DOM, clock, or network:
 *  - `deriveComposer()` is the sole state exit; UI no longer computes its own `canSend` / `busy`;
 *  - `decideEnter()` / `decideEscape()` are the sole keyboard routers; components must not re-decide;
 *  - `createSendLock()` is a synchronous in-flight lock: a second send in the same tick is rejected before taking a snapshot.
 *
 *  S4 delivery mode comes from user sendMode (auto / steer / follow_up);
 *  omitting sendMode falls back to legacy `follow_up` for old callers and unit tests; product paths always pass it explicitly.
 */

import { deliveryPlan } from "./composerTools.ts"
import type { DeliveryPlan, SendMode } from "./composerTools.ts"
import { t, tpl } from "../i18n/index.ts"

/** Single source of truth for Chapter 5 interaction constants, re-exported so callers need not know layering. */
export {
  SENDING_HINT_DELAY_MS,
  sendingHintVisible,
  COPY_FEEDBACK_HOLD_MS,
  BACK_TO_BOTTOM_THRESHOLD_PX,
  BACK_TO_BOTTOM_SIZE_PX,
} from "./composer/interaction.ts"

export type ComposerStateId = "S0" | "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7"

/** Action to execute when clicking Send. none means no executable send action right now. */
export type SendKind = "none" | "send" | "queue" | "outbox"

/** Why Send is unavailable; used only for title/a11y descriptions, never for text matching. */
export type ComposerBlockReason =
  | "empty"
  | "sending"
  | "generating"
  | "revoked"
  | "readonly"
  | "overlong"
  | "attachment-uploading"
  | "attachment-failed"
  | "attachment-count"
  | "attachment-size"

export type ComposerAttachmentFacts = {
  /** Current attachment count in the bar (including uploading/failed) */
  count?: number
  /** Number of items currently uploading */
  uploading?: number
  /** Number of items whose upload failed */
  failed?: number
  /** Total attachment bytes */
  totalBytes?: number
}

export type ComposerFailureFacts = {
  /** Whether failure can be retried ("Retry" on sent bubble); defaults to true */
  retryable?: boolean
}

export type ComposerFacts = {
  draft?: string
  /** Pending images in the composer (P3-2): >0 counts as having content even when body is empty. */
  pendingImages?: number
  /** Pending file references in the composer (P3-4): >0 counts as having content even when body is empty. */
  pendingFiles?: number
  /** Relay connection usable (socket authenticated). Defaults to online when omitted. */
  online?: boolean
  /** Selected device online. Defaults to online when omitted. */
  deviceOnline?: boolean
  /** Device-level busy (not current turn generating); defaults to not busy when omitted. */
  deviceBusy?: boolean
  /** Current room is generating a reply. */
  generating?: boolean
  /** Busy delivery mode; product paths always pass from relay, omitting falls back to follow_up (legacy compat). */
  sendMode?: SendMode
  /** Frame sent and awaiting ack (S2). */
  sending?: boolean
  /** Device revoked / session read-only (S7). */
  revoked?: boolean
  readonly?: boolean
  /**
   * Pass true on the single frame when send fails → S6; must be cleared on the next frame.
   * Per spec, S6 immediately falls back to S1/S0 (based on current input); failed text goes only to the bubble, never back to the draft.
   */
  failurePulse?: boolean
  /** Most recent send failure; separated from failurePulse so the bubble can keep showing "Retry". */
  lastFailure?: ComposerFailureFacts | null
  attachments?: ComposerAttachmentFacts | null
  deviceName?: string | null
  mobile?: boolean
  textMax?: number
  attachmentMaxCount?: number
  attachmentMaxTotalBytes?: number
}

export type ComposerUi = {
  state: ComposerStateId
  /** State name for debugging/a11y; never used in business logic. */
  label: string
  canSend: boolean
  canType: boolean
  canAttach: boolean
  placeholder: string
  sendKind: SendKind
  /** Copy for Send button title / aria-label (including restriction reason). */
  sendTitle: string
  stopVisible: boolean
  /** First reason sending is blocked; null when allowed. */
  blockReason: ComposerBlockReason | null
  overLimit: boolean
  attachmentBlocked: boolean
  /** Delivery mode when clicking Send now; null when canSend=false or S5 (queued to outbox). */
  delivery: DeliveryPlan | null
  failure: { retryable: boolean } | null
  canRetry: boolean
  /** Non-null only in S6: stable state to fall back to after this frame failure bubble. */
  fallbackState: ComposerStateId | null
}

/** Spec 5.1.5: max composer length is 100000 chars; browser maxLength does not enforce business truncation. */
export const COMPOSER_TEXT_MAX = 100_000
/** Spec 5.1.4: max 5 attachments, total <= 25MB. */
export const ATTACHMENT_MAX_COUNT = 5
export const ATTACHMENT_MAX_TOTAL_BYTES = 25 * 1024 * 1024
/** Spec 5.2.1: ack timeout is 8000ms. */
export const ACK_TIMEOUT_MS = 8000

/** Legacy S4 default when sendMode is omitted (old callers/tests only); product default is in relay parseSendMode. */
export const S4_SEND_MODE = "follow_up" as const

const STATE_LABEL: Record<ComposerStateId, string> = {
  S0: t("Empty"),
  S1: t("Has content · Unsent"),
  S2: t("Sending"),
  S3: t("Generating · No new draft"),
  S4: t("Generating · Draft available"),
  S5: t("Offline · Unsent"),
  S6: t("Send failed"),
  S7: t("Disabled"),
}

const SEND_TITLE: Record<ComposerStateId, string> = {
  S0: t("Enter some content first"),
  S1: t("Send"),
  S2: t("Sending, please wait"),
  S3: t("Pi is responding"),
  S4: t("Queued to send: will send automatically when generation finishes"),
  S5: t("Pending send: will send automatically when connection is restored"),
  S6: t("Send failed"),
  S7: t("Unable to send"),
}

function nonEmpty(value: string | null | undefined): string {
  return (value || "").trim()
}

function deviceLabel(facts: ComposerFacts): string {
  return nonEmpty(facts.deviceName)
}

function isUnavailable(facts: ComposerFacts): boolean {
  return facts.online === false || facts.deviceOnline === false || facts.deviceBusy === true
}

function idlePlaceholder(facts: ComposerFacts): string {
  const name = deviceLabel(facts)
  if (facts.mobile) return name ? tpl`Message Pi on ${name}…` : t("Message local Pi…")
  return name ? tpl`Message Pi on ${name}, press Enter to send…` : t("Message local Pi, press Enter to send…")
}

function generatingPlaceholder(facts: ComposerFacts): string {
  if (facts.mobile) return t("Pi is replying; you can keep typing…")
  const mode = facts.sendMode ?? S4_SEND_MODE
  if (mode === "follow_up") return t("Pi is replying; press Enter to queue your message…")
  return t("Pi is replying; press Enter to insert into the current turn…")
}

function unavailablePlaceholder(facts: ComposerFacts): string {
  const name = deviceLabel(facts)
  if (facts.online === false) {
    return facts.mobile ? t("Offline; message will be queued…") : t("Offline; your message will be queued when ready and sent automatically when reconnected…")
  }
  if (facts.deviceOnline === false) {
    return name ? tpl`${name} is offline; you can draft a message now and send it when reconnected…` : t("Device is offline; you can draft a message now and send it when reconnected…")
  }
  if (facts.deviceBusy === true) return t("Device is busy; message will be queued and sent automatically when it’s idle…")
  return idlePlaceholder(facts)
}

/** Placeholder copy per state (Spec 5.1.3). Mobile never shows key names. */
export function placeholderFor(state: ComposerStateId, facts: ComposerFacts = {}): string {
  if (state === "S7") {
    return facts.readonly && !facts.revoked ? t("This session is read-only; cannot send messages") : t("This device has been revoked; cannot send messages")
  }
  if (state === "S2") return t("Sending; you can keep typing…")
  if (state === "S3" || state === "S4") return generatingPlaceholder(facts)
  if (state === "S5" || isUnavailable(facts)) return unavailablePlaceholder(facts)
  return idlePlaceholder(facts)
}

function attachmentBlock(
  attachments: ComposerAttachmentFacts | null | undefined,
  maxCount: number,
  maxBytes: number,
): ComposerBlockReason | null {
  if (!attachments) return null
  if (Math.max(0, attachments.uploading ?? 0) > 0) return "attachment-uploading"
  if (Math.max(0, attachments.failed ?? 0) > 0) return "attachment-failed"
  if (Math.max(0, attachments.count ?? 0) > maxCount) return "attachment-count"
  if (Math.max(0, attachments.totalBytes ?? 0) > maxBytes) return "attachment-size"
  return null
}

function attachmentTitle(reason: ComposerBlockReason | null): string | null {
  if (reason === "attachment-uploading") return t("Attachments are still uploading; wait until they’re done before sending")
  if (reason === "attachment-failed") return t("Attachment upload failed; retry or remove the attachment first")
  if (reason === "attachment-count") return t("Maximum 5 attachments; remove some first")
  if (reason === "attachment-size") return t("Attachments cannot exceed 25MB in total; remove some first")
  return null
}

function sendTitleFor(state: ComposerStateId, reason: ComposerBlockReason | null, sendMode?: SendMode): string {
  const blocked = attachmentTitle(reason)
  if (blocked) return blocked
  if (reason === "overlong") return tpl`Content exceeds ${COMPOSER_TEXT_MAX} characters; shorten it first`
  if (reason === "empty") return t("Enter some content first")
  if (reason === "sending") return t("Sending, please wait")
  if (state === "S3") return t("Pi is responding")
  if (state === "S4") {
    const mode = sendMode ?? S4_SEND_MODE
    if (mode === "follow_up") return t("Queued to send: will send automatically when generation finishes")
    if (mode === "steer") return t("Insert into current turn: send after the current tool finishes")
    return t("Automatic: insert into current turn (send after the current tool finishes)")
  }
  return SEND_TITLE[state]
}

function deliveryForState(state: ComposerStateId, sendMode?: SendMode): DeliveryPlan | null {
  if (state === "S1") return deliveryPlan(sendMode ?? "auto", false)
  // S4 delivers per user selection; old callers omitting sendMode still fall back to pi native follow_up.
  if (state === "S4") return deliveryPlan(sendMode ?? S4_SEND_MODE, true)
  return null
}

/** Busy steer and follow_up have different Send semantics: steer interrupts immediately, follow_up queues. */
function sendKindFor(state: ComposerStateId, delivery: DeliveryPlan | null): "none" | "send" | "queue" | "outbox" {
  if (state === "S1") return "send"
  if (state === "S4") return delivery?.command === "follow_up" ? "queue" : "send"
  if (state === "S5") return "outbox"
  return "none"
}

/**
 * S0-S7 derivation. S6 exists for only one frame (failurePulse) while other fields match the fallback state,
 * so "Send button falls back immediately" requires no secondary component logic.
 */
export function deriveComposer(facts: ComposerFacts = {}): ComposerUi {
  const draft = facts.draft ?? ""
  const hasDraft = draft.trim().length > 0
  // P3-2: pending images count as content. Old callers omitting pendingImages fall back to attachments.count.
  const imageCount = Math.max(0, facts.pendingImages ?? facts.attachments?.count ?? 0)
  // P3-4: pending file references also count as content (chips present with empty body can still send).
  const fileCount = Math.max(0, facts.pendingFiles ?? 0)
  const hasContent = hasDraft || imageCount > 0 || fileCount > 0
  const textMax = facts.textMax ?? COMPOSER_TEXT_MAX
  const overLimit = draft.length > textMax
  const maxCount = facts.attachmentMaxCount ?? ATTACHMENT_MAX_COUNT
  const maxBytes = facts.attachmentMaxTotalBytes ?? ATTACHMENT_MAX_TOTAL_BYTES
  const attachProblem = attachmentBlock(facts.attachments, maxCount, maxBytes)
  const attachmentBlocked = attachProblem !== null
  const attachmentCount = Math.max(0, facts.attachments?.count ?? 0)
  const attachmentBytes = Math.max(0, facts.attachments?.totalBytes ?? 0)
  const failure = facts.lastFailure ? { retryable: facts.lastFailure.retryable !== false } : null
  const terminal: "revoked" | "readonly" | null = facts.revoked ? "revoked" : facts.readonly ? "readonly" : null

  if (terminal === null && !facts.sending && facts.failurePulse) {
    const fallback = deriveComposer({ ...facts, failurePulse: false })
    return {
      ...fallback,
      state: "S6",
      label: STATE_LABEL.S6,
      fallbackState: fallback.state,
      failure,
      canRetry: failure?.retryable === true,
    }
  }

  let state: ComposerStateId
  if (terminal) state = "S7"
  else if (facts.sending) state = "S2"
  else if (facts.generating) state = hasContent ? "S4" : "S3"
  else if (isUnavailable(facts)) state = hasContent ? "S5" : "S0"
  else if (hasContent) state = "S1"
  else state = "S0"

  let blockReason: ComposerBlockReason | null = null
  if (state === "S7") blockReason = terminal
  else if (state === "S2") blockReason = "sending"
  else if (state === "S3") blockReason = "generating"
  else if (attachProblem) blockReason = attachProblem
  else if (overLimit) blockReason = "overlong"
  else if (!hasContent) blockReason = "empty"

  const sendable = (state === "S1" || state === "S4" || state === "S5") && blockReason === null
  const canAttach =
    state !== "S7" && attachmentCount < maxCount && attachmentBytes < maxBytes
  const delivery = sendable ? deliveryForState(state, facts.sendMode) : null

  return {
    state,
    label: STATE_LABEL[state],
    canSend: sendable,
    // Keep typing enabled in S5 too: disconnected/offline only locks sending, not input (unlike legacy composerGate canType=canSend).
    canType: state !== "S7",
    canAttach,
    placeholder: placeholderFor(state, facts),
    sendKind: sendKindFor(state, delivery),
    sendTitle: sendTitleFor(state, blockReason, facts.sendMode),
    // Stop button must always remain visible while generating; even if S2 overlaps generating (e.g. queued send awaiting ack), do not hide Stop.
    stopVisible: state === "S3" || state === "S4" || (state === "S2" && facts.generating === true),
    blockReason,
    overLimit,
    attachmentBlocked,
    delivery,
    failure,
    canRetry: failure?.retryable === true,
    fallbackState: null,
  }
}

export type EnterAction = "send" | "queue" | "enqueue" | "noop" | "newline" | "menu" | "ime"

export type EnterDecision = {
  action: EnterAction
  reason: string
}

export type EnterContext = {
  ui: ComposerUi
  shiftKey?: boolean
  mobile?: boolean
  isComposing?: boolean
  /** Enter within the same event loop turn as compositionend still counts as IME commit. */
  compositionJustEnded?: boolean
  menuOpen?: boolean
}

/** Single keyboard entry point (Spec 5.2.2). Components only pass event fields and stop re-checking busy/IME. */
export function decideEnter(input: EnterContext): EnterDecision {
  if (input.isComposing || input.compositionJustEnded) return { action: "ime", reason: "ime" }
  if (input.menuOpen) return { action: "menu", reason: "menu" }
  if (input.shiftKey) return { action: "newline", reason: "shift" }
  if (input.mobile) return { action: "newline", reason: "mobile" }

  const state = input.ui.state === "S6" ? input.ui.fallbackState ?? "S0" : input.ui.state
  if (!input.ui.canSend) return { action: "noop", reason: `locked:${input.ui.blockReason ?? state}` }
  if (state === "S1") return { action: "send", reason: "send" }
  if (state === "S4") return { action: "queue", reason: "queue" }
  if (state === "S5") return { action: "enqueue", reason: "outbox" }
  return { action: "noop", reason: `idle:${state}` }
}

export type EscapeAction = "menu" | "popover" | "modal" | "notice" | "stop" | "none"

export type EscapeContext = {
  menuOpen?: boolean
  popoverOpen?: boolean
  modalOpen?: boolean
  noticeCount?: number
  generating?: boolean
}

/**
 * Single Esc priority (aligned with chat/escape.ts stack):
 * menu → popover → modal → notice → stop generating → no-op.
 */
export function decideEscape(input: EscapeContext = {}): EscapeAction {
  if (input.menuOpen) return "menu"
  if (input.popoverOpen) return "popover"
  if (input.modalOpen) return "modal"
  if ((input.noticeCount ?? 0) > 0) return "notice"
  if (input.generating) return "stop"
  return "none"
}

export type InFlight = {
  token: string
  startedAt: number
  timeoutMs: number
}

export type InFlightState = InFlight | null

export type AcquireResult = {
  next: InFlightState
  acquired: boolean
  /** Stale token displaced by this acquisition (null if none). */
  expired: string | null
}

function timeoutOf(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : ACK_TIMEOUT_MS
}

export function inFlightExpired(current: InFlightState, now: number): boolean {
  return !!current && now - current.startedAt >= current.timeoutMs
}

export function isInFlight(current: InFlightState, now: number): boolean {
  return !!current && !inFlightExpired(current, now)
}

/**
 * Pure synchronous lock: a second acquire in the same tick sees the first write in current and therefore fails.
 * Calls no async API; snapshotting, clearing draft, and generating cid must happen after acquire succeeds.
 */
export function acquireInFlight(
  current: InFlightState,
  token: string,
  now: number,
  timeoutMs: number = ACK_TIMEOUT_MS,
): AcquireResult {
  if (!token) return { next: current, acquired: false, expired: null }
  if (current && !inFlightExpired(current, now)) return { next: current, acquired: false, expired: null }
  const expired = current && inFlightExpired(current, now) ? current.token : null
  return {
    next: { token, startedAt: now, timeoutMs: timeoutOf(timeoutMs) },
    acquired: true,
    expired,
  }
}

/** A late ack must not release the next send lock: return unchanged if token does not match. */
export function releaseInFlight(current: InFlightState, token: string): InFlightState {
  return current && current.token === token ? null : current
}

export function expireInFlight(
  current: InFlightState,
  now: number,
): { next: InFlightState; expired: string | null } {
  if (!inFlightExpired(current, now)) return { next: current, expired: null }
  return { next: null, expired: current?.token ?? null }
}

export type SendLockOptions = {
  now?: () => number
  timeoutMs?: number
}

/** Mutable wrapper for send controller; internal state transitions remain the pure functions above for easy testing and future reducer wiring. */
export type SendLock = {
  acquire(token: string): boolean
  release(token: string): boolean
  expire(): string | null
  locked(): boolean
  current(): InFlight | null
  reset(): void
}

export function createSendLock(options: SendLockOptions = {}): SendLock {
  const now = options.now ?? (() => Date.now())
  const timeoutMs = timeoutOf(options.timeoutMs ?? ACK_TIMEOUT_MS)
  let state: InFlightState = null

  const dropExpired = (): void => {
    if (state && inFlightExpired(state, now())) state = null
  }

  return {
    acquire(token: string): boolean {
      const result = acquireInFlight(state, token, now(), timeoutMs)
      state = result.next
      return result.acquired
    },
    release(token: string): boolean {
      const next = releaseInFlight(state, token)
      const changed = next !== state
      state = next
      return changed
    },
    expire(): string | null {
      const result = expireInFlight(state, now())
      state = result.next
      return result.expired
    },
    locked(): boolean {
      dropExpired()
      return state !== null
    },
    current(): InFlight | null {
      dropExpired()
      return state
    },
    reset(): void {
      state = null
    },
  }
}
