/**
 * Turn end reason -> one-line message in stream (design §3.4 stream-errors, D18; PLAN 5.4 lane b). Pure functions loaded directly by node --test.
 * Errors read plainly: "This turn failed: <short reason> (<HTTP status>)"; raw service message goes in detail (expanded via "Details" in stream), never raw JSON inline.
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
import { t, tpl } from "../../i18n/index.ts"
export const TURN_ERROR_TEXT: Readonly<Record<string, string>> = {
  overloaded_error: t("Model provider is busy"),
  rate_limit_error: t("Too many requests"),
  api_error: t("Model provider error"),
  service_unavailable: t("Model provider is temporarily unavailable"),
  timeout_error: t("Request timed out"),
  network_error: t("Network connection interrupted"),
  connect_error: t("Can't connect to model provider"),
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

const KNOWN = Object.keys(TURN_ERROR_TEXT)

/** Common phrasings for context overflow: Anthropic uses invalid_request_error + "prompt is too long", OpenAI-compatible services use code context_length_exceeded / "maximum context length" */
const CONTEXT_OVERFLOW = /context_length_exceeded|maximum context length|prompt is too long|context window (exceeded|is full)|exceeds? the context window/
/** Phrasings more specific than status codes (429 can be quota, 400 can be context overflow, 503 can be busy); match first */
const SPECIFIC: readonly (readonly [string, RegExp])[] = [
  ["context_length_exceeded", CONTEXT_OVERFLOW],
  ["billing_error", /insufficient_quota|exceeded your current quota|quota exceeded|billing|available balance|insufficient balance|credit balance|out of budget|usage limit/],
  ["authentication_error", /invalid_api_key|invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|api key not valid|unauthorized|unauthenticated/],
  ["overloaded_error", /\boverloaded\b|server_busy|servers are currently busy|high demand|at capacity/],
]
/** Common phrasings matched when neither type name nor status code is present (same set used by pi auto-retry, see pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN); timeout precedes network */
const PHRASES: readonly (readonly [string, RegExp])[] = [
  ["rate_limit_error", /\brate[ _-]?limit|too many requests|resource_?exhausted/],
  ["service_unavailable", /service (?:is )?(?:temporarily )?unavailable|bad gateway/],
  ["timeout_error", /timed? ?out|deadline exceeded/],
  ["connect_error", /econnrefused|connection refused|enotfound|eai_again|getaddrinfo|unable to connect|failedtoopensocket/],
  [
    "network_error",
    /connection error|network ?error|fetch failed|socket hang up|econnreset|other side closed|socket connection was closed|connection (?:lost|closed|reset)|\bterminated\b|stream (?:was interrupted|disconnected|ended)|ended without|reset before headers|upstream connect/,
  ],
  ["content_filter", /content[ _-]?filter|content[ _]policy/],
  ["api_error", /internal (?:server )?error|server error/],
]

/** HTTP status code in raw text (4xx / 5xx only): "401: {...}", "529 {...}", "OpenAI API error (429): ...", "status code 503", {"code":429}, "HTTP 502" */
const STATUS_PATTERNS = [
  /^(\d{3})(?=[\s:]|$)/,
  /\((\d{3})\):/,
  /\bstatus(?:[ _]?code)?["']?\s*[:=]?\s*(\d{3})\b/i,
  /"code"\s*:\s*(\d{3})\b/,
  /\bHTTP\/?[\d.]*\s+(\d{3})\b/i,
]
export function httpStatusOf(message: string | null | undefined): number | null {
  const raw = typeof message === "string" ? message.trim() : ""
  for (const re of STATUS_PATTERNS) {
    const m = re.exec(raw)
    const status = m ? Number(m[1]) : 0
    if (status >= 400 && status < 600) return status
  }
  return null
}

function kindOfStatus(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return "invalid_request_error"
    case 401:
      return "authentication_error"
    case 402:
      return "billing_error"
    case 403:
      return "permission_error"
    case 404:
      return "not_found_error"
    case 408:
    case 504:
      return "timeout_error"
    case 413:
      return "request_too_large"
    case 429:
      return "rate_limit_error"
    case 529:
      return "overloaded_error"
    case 502:
    case 503:
    case 520:
    case 521:
    case 522:
    case 523:
    case 524:
      return "service_unavailable"
    default:
      return status >= 500 ? "api_error" : "request_rejected"
  }
}

/** Detect error reason (TURN_ERROR_TEXT key) from raw error text; order described at file top */
export function turnErrorKindOf(message: string | null | undefined): string | null {
  const raw = typeof message === "string" ? message.trim() : ""
  if (!raw) return null
  if (TURN_ERROR_TEXT[raw]) return raw
  const lower = raw.toLowerCase()
  for (const [kind, re] of SPECIFIC) if (re.test(lower)) return kind
  for (const kind of KNOWN) if (lower.includes(kind)) return kind
  const status = httpStatusOf(raw)
  if (status != null) return kindOfStatus(status)
  for (const [kind, re] of PHRASES) if (re.test(lower)) return kind
  return null
}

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
  for (const m of [nested, b.message, b.error, b.detail]) if (typeof m === "string" && m.trim()) return m.trim()
  return null
}

/** Details: raw text with error body pretty-printed as indented JSON for readability */
function detailOf(raw: string): string {
  const json = jsonBodyOf(raw)
  if (!json) return raw
  return [json.head, JSON.stringify(json.body, null, 2), json.tail].filter(Boolean).join("\n")
}

/** text = inline line; detail = expandable raw text (provided only on error when inline text doesn't print it verbatim) */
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
      const raw = typeof errorMessage === "string" ? errorMessage.trim() : ""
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
