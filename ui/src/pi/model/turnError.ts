/**
 * Turn end reason -> one-line message in stream (design §3.4 stream-errors, D18; PLAN 5.4 lane b). Pure functions loaded directly by node --test.
 * Errors read plainly: "This turn failed: <short reason> (<HTTP status>)"; masked service message goes in detail (expanded via "Details" in stream), never raw JSON inline.
 * pi's AssistantMessage.errorMessage has several formats (pi-ai formatProviderError, provider SDKs):
 * - Error type itself: "overloaded_error";
 * - Status code + raw body: `529 {"type":"error","error":{"type":"overloaded_error",...}}`, `401: {"message":"Incorrect API key provided",...}`,
 *   `OpenAI API error (429): ...`, `429 status code (no body)`;
 * - Network layer: `Connection error.`, `Request timed out.`, `fetch failed`, `terminated`, `socket hang up`, ECONNRESET / ENOTFOUND...
 * Match order: context overflow, quota, key, busy (more specific than status codes) -> error type in text -> status code -> common phrasing (rate limit, timeout, offline).
 * If unmatched: keep short plain text as-is; for long text or JSON use message from service (else "Model service error"), raw text goes in detail. If empty, use "Unknown reason" without guessing.
 * stopReasonText in components/pi/conversation/tools.ts delegates here (used by PiTurnError / PiReceipt in stream).
 */

/** Recognized error reason -> localized text (short reason shown inline) */
import { redactDiagnosticText } from "../../relay/diagnosticText.ts"
import { t, tpl } from "../../i18n/index.ts"
import { httpStatusOf, turnErrorKindOf } from "../../relay/providerFailure.generated.ts"
export { httpStatusOf, turnErrorKindOf }
export const TURN_ERROR_TEXT: Readonly<Record<string, string>> = {
  overloaded_error: t("Model provider is busy"),
  rate_limit_error: t("Too many requests"),
  api_error: t("Model provider error"),
  service_unavailable: t("Model provider is temporarily unavailable"),
  timeout_error: t("Request timed out"),
  network_error: t("Network connection interrupted"),
  connect_error: t("Can't connect to model provider"),
  proxy_denied: t("The proxy denied the model connection"),
  authentication_error: t("API key is invalid or expired"),
  billing_error: t("Insufficient account quota"),
  permission_error: t("You don't have permission to use this model"),
  invalid_request_error: t("Invalid request"),
  not_found_error: t("Model not found"),
  request_too_large: t("Request is too large"),
  context_length_exceeded: t("Context exceeds the model's limit"),
  content_filter: t("Reply blocked by content moderation"),
  request_rejected: t("Request was rejected"),
}

/** Recognized error kinds in English for the conversation stream */
export const TURN_ERROR_TEXT_EN: Readonly<Record<string, string>> = {
  overloaded_error: "Model service overloaded",
  rate_limit_error: "Rate limit reached",
  api_error: "Model service error",
  service_unavailable: "Model service unavailable",
  timeout_error: "Request timed out",
  network_error: "Network connection interrupted",
  connect_error: "Unable to connect to model service",
  proxy_denied: "The proxy denied the model connection",
  authentication_error: "Invalid or expired API key",
  billing_error: "Insufficient quota or balance",
  permission_error: "Permission denied for this model",
  invalid_request_error: "Invalid request",
  not_found_error: "Model not found",
  request_too_large: "Request too large",
  context_length_exceeded: "Context length exceeded",
  content_filter: "Blocked by content filter",
  request_rejected: "Request rejected",
}

/** When unmatched, write raw text inline only up to this length; truncate longer text (full raw text stays in detail) */
export const TURN_ERROR_RAW_MAX = 60

function shorten(text: string): string {
  const one = text.replace(/\s+/g, " ").trim()
  return one.length > TURN_ERROR_RAW_MAX ? `${one.slice(0, TURN_ERROR_RAW_MAX)}…` : one
}

/** First JSON object in raw text (service error body); returns null if truncated by pi or not JSON */
function jsonBodyOf(raw: string): { head: string; body: unknown; tail: string } | null {
  const start = raw.search(/[{[]/)
  const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"))
  if (start < 0 || end <= start) return null
  try {
    return { head: raw.slice(0, start).trim(), body: JSON.parse(raw.slice(start, end + 1)), tail: raw.slice(end + 1).trim() }
  } catch {
    return null
  }
}

/** Message string supplied by service in error body (error.message / message / error / detail) */
function providerMessageOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null
  const b = body as { error?: unknown; message?: unknown; detail?: unknown }
  const nested = typeof b.error === "object" && b.error !== null ? (b.error as { message?: unknown }).message : undefined
  for (const m of [nested, b.message, b.error, b.detail]) if (typeof m === "string" && m.trim()) return redactDiagnosticText(m).trim()
  return null
}

/** Details: masked text with error body pretty-printed as indented JSON for readability */
function detailOf(raw: string): string {
  const json = jsonBodyOf(raw)
  if (!json) return raw
  return [json.head, JSON.stringify(json.body, null, 2), json.tail].filter(Boolean).join("\n")
}

/** text = inline line; detail = expandable diagnostic text (provided only on error when inline text doesn't print it verbatim) */
export type PiTurnEnd = { text: string; error: boolean; detail?: string }
/** Raw text for AbortSignal / AbortError (DOMException, undici, pi's own format) */
const ABORT_MESSAGE = /^(?:(?:this |the )?operation (?:was )?aborted|request was aborted|aborterror|aborted)\.?$/i
/** Placeholder raw text when pi received no reason */
const UNKNOWN_MESSAGE = /^an unknown error occurred\.?$/i

type TurnErrorCopy = {
  table: Readonly<Record<string, string>>
  prefix: string
  unknown: string
  stopped: string
  length: string
  fallbackRaw: string
  formatStatus: (status: number) => string
}

const COPY_ZH: TurnErrorCopy = {
  table: TURN_ERROR_TEXT,
  prefix: t("Error in this turn:"),
  unknown: t("Unknown reason"),
  stopped: t("Generation stopped"),
  length: t("Length limit reached; reply was truncated"),
  fallbackRaw: t("Model service error"),
  formatStatus: (status) => tpl` (${status})`,
}

const COPY_EN: TurnErrorCopy = {
  table: TURN_ERROR_TEXT_EN,
  prefix: "Error: ",
  unknown: "Unknown error",
  stopped: "Stopped",
  length: "Response truncated (length limit)",
  fallbackRaw: "Model service error",
  formatStatus: (status) => ` (${status})`,
}

function resolveTurnError(stopReason: string | null | undefined, errorMessage: string | null | undefined, copy: TurnErrorCopy): PiTurnEnd | null {
  switch (stopReason) {
    case "error": {
      const raw = typeof errorMessage === "string" ? redactDiagnosticText(errorMessage).trim() : ""
      if (!raw || UNKNOWN_MESSAGE.test(raw)) return { text: `${copy.prefix}${copy.unknown}`, error: true }
      // On user interrupt (queued "Send immediately" = abort then send), pi 1.3 sometimes records the interrupted model call as stopReason "error"
      // with AbortSignal text as errorMessage. That is a stop, not an error (D18)
      if (ABORT_MESSAGE.test(raw)) return { text: copy.stopped, error: false }
      const kind = turnErrorKindOf(raw)
      if (kind) {
        const status = httpStatusOf(raw)
        return {
          text: `${copy.prefix}${copy.table[kind]}${status != null ? copy.formatStatus(status) : ""}`,
          error: true,
          detail: detailOf(raw),
        }
      }
      const json = jsonBodyOf(raw)
      if (!json && !/[{[]/.test(raw) && raw.length <= TURN_ERROR_RAW_MAX) return { text: `${copy.prefix}${shorten(raw)}`, error: true }
      const said = json ? providerMessageOf(json.body) : null
      return { text: `${copy.prefix}${shorten(said ?? (/[{[]/.test(raw) ? copy.fallbackRaw : raw))}`, error: true, detail: detailOf(raw) }
    }
    case "aborted":
      return { text: copy.stopped, error: false }
    case "length":
      return { text: copy.length, error: false }
    default:
      return null
  }
}

/**
 * stopReason (+ errorMessage) -> one-line text; returns null for normal end (stop / toolUse / missing).
 * - error: "This turn failed: Model service busy (529)" (detail = raw); short unmatched text shown verbatim; empty -> "This turn failed: Unknown reason".
 * - aborted: "Generation stopped"; length: "Length limit reached, reply truncated".
 */
export function turnErrorOf(stopReason: string | null | undefined, errorMessage?: string | null): PiTurnEnd | null {
  return resolveTurnError(stopReason, errorMessage, COPY_ZH)
}

/** English turn-end text for conversation stream rendering */
export function turnErrorEnOf(stopReason: string | null | undefined, errorMessage?: string | null): PiTurnEnd | null {
  return resolveTurnError(stopReason, errorMessage, COPY_EN)
}
