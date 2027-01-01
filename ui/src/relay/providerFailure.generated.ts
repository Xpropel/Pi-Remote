// Generated from extension/src/provider-failure.ts. Run npm run build:extension.
// One set of rules for Pi events, the personal transcript and the team
// worker. Keep this module independent of the DOM, Pi and Node APIs.
// Inspect a bounded prefix. Diagnostic bodies can be much larger.
const PROVIDER_ERROR_LIMIT = 8192
const KNOWN = [
  "overloaded_error",
  "rate_limit_error",
  "api_error",
  "service_unavailable",
  "timeout_error",
  "network_error",
  "connect_error",
  "proxy_denied",
  "authentication_error",
  "billing_error",
  "permission_error",
  "invalid_request_error",
  "not_found_error",
  "request_too_large",
  "context_length_exceeded",
  "content_filter",
  "request_rejected",
]

/** Common phrasings for context overflow: Anthropic uses invalid_request_error + "prompt is too long", OpenAI-compatible services use code context_length_exceeded / "maximum context length" */
const CONTEXT_OVERFLOW = /context_length_exceeded|maximum context length|prompt is too long|context window (exceeded|is full)|exceeds? the context window/
/** Phrasings more specific than status codes (429 can be quota, 400 can be context overflow, 503 can be busy); match first */
/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const SPECIFIC: readonly (readonly [string, RegExp])[] = [
  ["context_length_exceeded", CONTEXT_OVERFLOW],
  ["billing_error", /insufficient_quota|usage_limit_reached|exceeded your current quota|quota exceeded|billing|available balance|insufficient balance|credit balance|out of budget|usage limit/],
  ["authentication_error", /invalid_api_key|no api key found|invalid[ _-]?(?:x-)?api[ _-]?key|incorrect api key|api key not valid|unauthorized|unauthenticated/],
  ["overloaded_error", /\boverloaded\b|server_busy|servers are currently busy|high demand|at capacity/],
]
/** Common phrasings matched when neither type name nor status code is present (same set used by pi auto-retry, see pi-ai RETRYABLE_PROVIDER_ERROR_PATTERN); timeout precedes network */
/** @type {ReadonlyArray<readonly [string, RegExp]>} */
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
const PROXY_STATUS = /\b(?:proxy response\s*\(|CONNECT tunnel failed,\s*response\s+)(\d{3})\b/i
const STATUS_PATTERNS = [
  PROXY_STATUS,
  /^(\d{3})(?=[\s:]|$)/,
  /\((\d{3})\):/,
  /\bstatus(?:[ _]?code)?["']?\s*[:=]?\s*(\d{3})\b/i,
  /"code"\s*:\s*(\d{3})\b/,
  /\bHTTP\/?[\d.]*\s+(\d{3})\b/i,
]
/** @param {string | null | undefined} message */
export function httpStatusOf(message: string | null | undefined): number | null {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  for (const re of STATUS_PATTERNS) {
    const m = re.exec(raw)
    const status = m ? Number(m[1]) : 0
    if (status >= 400 && status < 600) return status
  }
  return null
}

/** @param {number} status */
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
    case 407:
      return "proxy_denied"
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

/** @param {string | null | undefined} message */
export function turnErrorKindOf(message: string | null | undefined): string | null {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  if (!raw) return null
  if (KNOWN.includes(raw)) return raw
  // A CONNECT denial precedes a request to the model service. Never
  // attribute it to model permissions or suggest retrying unchanged.
  const proxy = PROXY_STATUS.exec(raw)
  if (proxy && ["401", "403", "407"].includes(proxy[1])) return "proxy_denied"
  const lower = raw.toLowerCase()
  for (const [kind, re] of SPECIFIC) if (re.test(lower)) return kind
  for (const kind of KNOWN) if (lower.includes(kind)) return kind
  const status = httpStatusOf(raw)
  if (status != null) return kindOfStatus(status)
  for (const [kind, re] of PHRASES) if (re.test(lower)) return kind
  return null
}

// Mirrors pi-ai's retry classification so extension-only hosts still surface auto_retry_* progress.
const NON_RETRYABLE_ERROR_RE = /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached|is not available on the Google AI Ultra plan|context.?length|prompt is too long|too many tokens|maximum context/i;
const RETRYABLE_ERROR_RE = /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|^throttling error:|rate increased too quickly|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|provider.?(?:is.?)?temporarily.?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|"type"\s*:\s*"api_error"|exceeded request buffer limit while retrying upstream|unable to forward upstream|upstream.?request.?failed|upstream_stream_read_error|stream was interrupted|http\/?2 stream failed|upstream.?sse.?stream.?failed|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|request to \S+ failed, reason:|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|websocket.?connection.?limit.?reached|stream ended (?:without|before)/i;

const RETRYABLE_TURN_ERROR_KINDS = new Set([
  "overloaded_error",
  "rate_limit_error",
  "service_unavailable",
  "timeout_error",
  "network_error",
  "connect_error",
  "api_error",
])

/** Only infer retry progress when Pi did not report native retry events.
 * @param {unknown} message
 */
export function retryableProviderError(message: unknown): boolean {
  const raw = typeof message === "string" ? message.slice(0, PROVIDER_ERROR_LIMIT).trim() : ""
  if (!raw || NON_RETRYABLE_ERROR_RE.test(raw)) return false
  const kind = turnErrorKindOf(raw)
  return kind === null ? RETRYABLE_ERROR_RE.test(raw) : RETRYABLE_TURN_ERROR_KINDS.has(kind)
}
