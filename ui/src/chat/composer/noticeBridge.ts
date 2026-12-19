/** Transition routing from legacy single-slot `Notice` to chapter 5 notice stack V2 (pure logic, unit-testable).
 *
 *  Route strictly by stable code; **never guess category from title/body text**:
 *  - connectivity -> connection status chip
 *  - progress / compaction / summarization / truncated / lazy-send -> composer status line
 *  - everything else -> noticeCore notice stack (slot admission is double-checked inside noticeCore)
 *
 *  That way existing call-site copy doesn't need to change, and copy changes won't alter lifecycle.
 */

import { NOTICE_CONNECTIVITY_CODES, NOTICE_PROGRESS_CODES, type NoticeInput } from "../noticeCore.ts"
import { httpStatusOf, TURN_ERROR_TEXT, turnErrorKindOf } from "../../pi/model/turnError.ts"
import { t, tpl } from "../../i18n/index.ts"

export type NoticeChannel = "connectivity" | "progress" | "stack"

/** Spec 5.5 transition channel: these transient notices stay in StatusLine instead of the notice stack. */
export const PROGRESS_NOTICE_CODES = NOTICE_PROGRESS_CODES

const PROGRESS = new Set<string>(PROGRESS_NOTICE_CODES)

export function noticeChannel(codes?: readonly string[] | null): NoticeChannel {
  const list = codes ?? []
  if (list.some((code) => (NOTICE_CONNECTIVITY_CODES as readonly string[]).includes(code))) return "connectivity"
  for (const code of list) {
    if (PROGRESS.has(code)) return "progress"
  }
  return "stack"
}

export type LegacyNoticeTone = "warn" | "bad"

/** Legacy tone -> noticeCore level: bad=error (12s), warn=warning (8s). */
export function noticeLevelForTone(tone: LegacyNoticeTone): "warning" | "error" {
  return tone === "bad" ? "error" : "warning"
}

/** Notices pushed while disconnected (e.g. command rejected "connection unavailable") share this scope: newer replaces older in the same scope, and reconnecting retracts them all. */
export const NOTICE_LINK_DOWN_SCOPE = "link-down"

/**
 * Stack input for legacy setNotice. Legacy call sites lack stable codes: same level + exact same text = repeated emission of the same notice,
 * used as the merge key (xN counter instead of taking another queue slot); no fuzzy matching or category inference.
 * Respects caller-supplied scope; otherwise notices pushed while disconnected fall under link-down. Preserves context verbatim (noticeCore N9).
 */
export function legacyNoticeInput(
  notice: { text: string; tone: LegacyNoticeTone; scope?: string; context?: string },
  linkDown: boolean,
): NoticeInput {
  const level = noticeLevelForTone(notice.tone)
  return {
    level,
    title: notice.text,
    scope: notice.scope ?? (linkDown ? NOTICE_LINK_DOWN_SCOPE : undefined),
    dedupeKey: `legacy:${level}:${notice.text}`,
    ...(notice.context ? { context: notice.context } : {}),
  }
}

/** Notices for pi automatic retries share one scope: next attempt, success, or give-up replaces the previous card instead of queueing a chain. */
export const AUTO_RETRY_NOTICE_SCOPE = "auto-retry"

type AutoRetryNotice = { text: string; tone: LegacyNoticeTone; codes?: ["progress"]; scope?: string }
/** Raw pi event frame passed through (fields are unknown and validated here) */
type RetryEvent = Readonly<Record<string, unknown>>

/** Human-readable model service error, using the same detection as stream error rows (turnErrorOf): e.g. "Model service busy (529)"; returns null if unrecognized. */
function modelErrorReasonOf(errorMessage: unknown): string | null {
  const raw = typeof errorMessage === "string" ? errorMessage.trim() : ""
  const kind = turnErrorKindOf(raw)
  if (!kind) return null
  const status = httpStatusOf(raw)
  return `${TURN_ERROR_TEXT[kind]}${status != null ? tpl` (${status})` : ""}`
}

/**
 * Human-readable retry reason: falls back to "Model service error" when unrecognized -- raw text (often English or JSON) stays out of the notice and remains in the error row's "Details".
 */
export function autoRetryReasonOf(errorMessage: unknown): string {
  return modelErrorReasonOf(errorMessage) ?? t("Model service error")
}

function countOf(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

export type AutoRetryState = {
  attempt: number | null
  maxAttempts: number | null
  retryAt: number | null
  reason: string | null
  /** True when inferred client-side on an older host that omitted auto_retry_start. */
  synthetic?: boolean
}

const RETRYABLE_TURN_ERROR_KINDS = new Set([
  "overloaded_error",
  "rate_limit_error",
  "service_unavailable",
  "timeout_error",
  "network_error",
  "connect_error",
  "api_error",
])

/** True only for transient provider/network failures where pi automatically retries. */
export function isRetryableTurnError(errorMessage: unknown): boolean {
  const raw = typeof errorMessage === "string" ? errorMessage.trim() : ""
  if (!raw) return false
  const kind = turnErrorKindOf(raw)
  return kind != null && RETRYABLE_TURN_ERROR_KINDS.has(kind)
}

/** Extract structured auto-retry state without leaking raw provider error payloads into UI state. */
export function autoRetryStateOf(event: RetryEvent, now = Date.now()): AutoRetryState {
  const delayMs = Number(event.delayMs)
  const retryAt = Number.isFinite(delayMs) && delayMs > 0 ? now + delayMs : null
  const reason = event.errorMessage ? autoRetryReasonOf(event.errorMessage) : null
  return {
    attempt: countOf(event.attempt),
    maxAttempts: countOf(event.maxAttempts),
    retryAt,
    reason,
  }
}

/** Concise terminal-style retry status without ticking countdown digits. */
export function autoRetryActivityText(state: AutoRetryState): string {
  const hasCount = state.attempt != null && state.maxAttempts != null
  if (hasCount) {
    return state.reason
      ? tpl`Retrying (${state.attempt}/${state.maxAttempts}) · ${state.reason}`
      : tpl`Retrying (${state.attempt}/${state.maxAttempts})…`
  }
  return state.reason ? tpl`Retrying · ${state.reason}` : t("Retrying…")
}

/** auto_retry_start -> "Model service busy (529), retrying (1/3)"; without raw error text it is just a transient composer status line hint. */
export function autoRetryStartNotice(event: RetryEvent): AutoRetryNotice {
  if (!event.errorMessage) return { text: t("Retrying"), tone: "warn", codes: ["progress"] }
  const attempt = countOf(event.attempt)
  const max = countOf(event.maxAttempts)
  const count = attempt && max ? tpl` (${attempt}/${max})` : ""
  return { text: tpl`${autoRetryReasonOf(event.errorMessage)}, retrying${count}`, tone: "warn", scope: AUTO_RETRY_NOTICE_SCOPE }
}

/** finalError emitted when pi is stopped during the retry wait interval */
const RETRY_CANCELLED = /^retry (?:was )?cancell?ed\.?$/i

/** auto_retry_end -> success / stopped / "Failed after 3 retries: Model service busy (529)". */
export function autoRetryEndNotice(event: RetryEvent): AutoRetryNotice {
  if (event.success) return { text: t("Retry succeeded"), tone: "warn", scope: AUTO_RETRY_NOTICE_SCOPE }
  const raw = typeof event.finalError === "string" ? event.finalError.trim() : ""
  if (RETRY_CANCELLED.test(raw)) return { text: t("Stopped retrying"), tone: "warn", scope: AUTO_RETRY_NOTICE_SCOPE }
  const attempt = countOf(event.attempt)
  const head = attempt ? tpl`Failed after ${attempt} retries` : t("Automatic retry failed")
  return { text: raw ? tpl`${head}: ${autoRetryReasonOf(raw)}` : head, tone: "bad", scope: AUTO_RETRY_NOTICE_SCOPE }
}

/** Prefixes on pi compaction failure errorMessage (manual / threshold auto / overflow recovery); the reason follows the colon */
const COMPACTION_FAILED_PREFIX = /^(?:(?:auto-)?compaction|context overflow recovery) failed:\s*/i
/** Hardcoded pi compaction outcomes (not model service errors), with dedicated user-facing copy */
const COMPACTION_OUTCOMES: readonly (readonly [RegExp, string, LegacyNoticeTone])[] = [
  [/^already compacted\b/i, t("Context was just compacted; nothing new to compact"), "warn"],
  [/^nothing to compact\b/i, t("Session is still short; no compaction needed"), "warn"],
  [/^(?:auto-)?compaction cancell?ed\b/i, t("Context compaction aborted"), "warn"],
  [/^context overflow recovery failed after\b/i, t("Context still exceeds the model's limit after compaction. Try a model with a larger context window"), "bad"],
  [/^truncated response recovery failed\b/i, t("Reply was truncated and did not recover after retrying with compaction"), "bad"],
]

/**
 * Notice for compaction_end failures; raw errorMessage stays out of the notice: pi's own outcomes get dedicated copy,
 * and the rest use the same detection as turn errors -- "Context compaction failed: Model service busy (529)", or just "Context compaction failed" if unrecognized.
 */
export function compactionErrorNotice(errorMessage: unknown): { text: string; tone: LegacyNoticeTone } {
  const raw = typeof errorMessage === "string" ? errorMessage.trim() : ""
  const reason = raw.replace(COMPACTION_FAILED_PREFIX, "")
  for (const [pattern, text, tone] of COMPACTION_OUTCOMES) if (pattern.test(reason)) return { text, tone }
  const said = modelErrorReasonOf(reason)
  return { text: said ? tpl`Context compaction failed: ${said}` : t("Context compaction failed"), tone: "bad" }
}
