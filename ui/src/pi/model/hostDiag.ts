/**
 * Host diagnostics (`get_host_diag`) semantics (PLAN §7.3 settings / dialog family, design B07 "Settings > Devices > device > Diagnostics").
 *
 * Upper half holds pure helpers moved verbatim from conversation/HostDiagView.tsx (P5 round 2, review P5-R1-1):
 *  - Consumes only allowlisted `get_host_diag` fields: piVersion / nodeVersion / platform / arch / extensionVersion / attach / tap / recentErrors / logTail;
 *  - Backend handles redaction; frontend still ignores unknown fields and applies conservative token masking to logs/errors;
 *  - Copy diagnostics includes allowlisted fields only.
 * Legacy HostDiagView.tsx re-exports from here (single implementation); new UI cannot import legacy .tsx (test/pi-structure rule 7).
 *
 * Lower half defines PiHostDiagDialog view states: offline / loading / unsupported / error / ready; missing fields show "Not provided" (design §1.9).
 * Directly loadable via node --test: relative imports include .ts extension and never import tsx.
 */
import { errorCode } from "../../relay/devices.ts"
import { t, tpl } from "../../i18n/index.ts"

export type HostDiagAttach = {
  active: boolean | null
  expiresAt: number | null
  deviceId: string
}

export type HostDiagRecentError = {
  code: string
  message: string
  at: number | null
}

/** Dialog observation tap health (`tap` field of `get_host_diag`): `failed` = self-check failed, fell back to signal mode. */
export type HostDiagTap = {
  state: string
  captures: number | null
  missed: number | null
  open: number | null
}

export type HostDiag = {
  piVersion: string
  nodeVersion: string
  platform: string
  arch: string
  extensionVersion: string
  attach: HostDiagAttach
  tap: HostDiagTap | null
  recentErrors: HostDiagRecentError[]
  logTail: string
}

const MAX_RECENT_ERRORS = 20

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function versionField(value: unknown): string {
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

/**
 * Normalize timestamps to milliseconds: contract omits unit so real JSON may contain 10-digit seconds or 13-digit ms.
 * Also accepts ISO strings; unparseable values stay null (UI shows "Not provided").
 */
function timestampField(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value < 1e11 ? value * 1000 : value)
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Conservative redaction: backend already redacts; this catches common `key=value` / `Bearer` forms so logs never accidentally leak tokens.
 * Leaves bare tokens in free text to the backend; replaces only explicit key-value / Bearer contexts.
 */
export function redactSecrets(text: string): string {
  if (!text) return ""
  return text
    .replace(
      /\b(admin[_-]?token|access[_-]?token|viewer[_-]?token|token|secret|password|passwd|api[_-]?key)\b(\s*[:=]\s*)(["']?)([^\s"',;]+)/gi,
      (_match, key: string, separator: string, quote: string) => `${key}${separator}${quote}[redacted]`,
    )
    .replace(
      /\b(authorization|proxy-authorization)\b(\s*[:=]\s*)((?:bearer|basic)\s+)?(["']?)([^\s"',;]+)/gi,
      (_match, key: string, separator: string, scheme: string | undefined, quote: string) =>
        `${key}${separator}${scheme ?? ""}${quote}[redacted]`,
    )
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
}

function normalizeRecentErrors(value: unknown): HostDiagRecentError[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : []
  const errors: HostDiagRecentError[] = []
  for (const item of raw) {
    if (errors.length >= MAX_RECENT_ERRORS) break
    if (typeof item === "string") {
      const message = redactSecrets(item.trim())
      if (message) errors.push({ code: "", message, at: null })
      continue
    }
    if (!isRecord(item)) continue
    const message = redactSecrets(textField(item.message) || textField(item.text) || textField(item.error))
    if (!message) continue
    errors.push({
      code: textField(item.code),
      message,
      at: timestampField(item.at ?? item.time ?? item.timestamp),
    })
  }
  return errors
}

function normalizeLogTail(value: unknown): string {
  const raw = Array.isArray(value)
    ? value.filter((line): line is string => typeof line === "string").join("\n")
    : typeof value === "string"
      ? value
      : ""
  return redactSecrets(raw.replace(/\s+$/, ""))
}

/**
 * Parse `get_host_diag` response. Returns null if no displayable fields exist (no-data state);
 * missing individual fields stay empty (UI shows "Not provided") rather than fabricating defaults.
 */
function countField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function normalizeTap(value: unknown): HostDiagTap | null {
  if (!isRecord(value)) return null
  const state = textField(value.state)
  if (!state) return null
  return {
    state,
    captures: countField(value.captures),
    missed: countField(value.missed),
    open: countField(value.open),
  }
}

export function normalizeHostDiag(value: unknown): HostDiag | null {
  if (!isRecord(value)) return null
  const attachRaw = isRecord(value.attach) ? value.attach : {}
  const attach: HostDiagAttach = {
    active: typeof attachRaw.active === "boolean" ? attachRaw.active : null,
    expiresAt: timestampField(attachRaw.expiresAt),
    deviceId: textField(attachRaw.deviceId),
  }
  const diag: HostDiag = {
    piVersion: versionField(value.piVersion),
    nodeVersion: versionField(value.nodeVersion),
    platform: versionField(value.platform),
    arch: versionField(value.arch),
    extensionVersion: versionField(value.extensionVersion),
    attach,
    tap: normalizeTap(value.tap),
    recentErrors: normalizeRecentErrors(value.recentErrors),
    logTail: normalizeLogTail(value.logTail),
  }
  const hasAny =
    !!diag.piVersion ||
    !!diag.nodeVersion ||
    !!diag.platform ||
    !!diag.arch ||
    !!diag.extensionVersion ||
    diag.attach.active !== null ||
    diag.attach.expiresAt !== null ||
    !!diag.attach.deviceId ||
    diag.tap !== null ||
    diag.recentErrors.length > 0 ||
    !!diag.logTail
  return hasAny ? diag : null
}

export function tapStateText(state: string): string {
  if (state === "ok") return t("Normal (popup content visible)")
  if (state === "failed") return t("Expired (falling back to waiting for signal)")
  if (state === "off") return t("Not enabled")
  return state || t("Unknown")
}

export function attachStateText(active: boolean | null): string {
  if (active === true) return t("Connected")
  if (active === false) return t("Not connected")
  return t("Unknown")
}

const pad2 = (value: number) => String(value).padStart(2, "0")

/** Fixed format to keep screenshots/tests locale-independent; uses browser local timezone. */
export function formatDiagTimestamp(value: number | null): string {
  if (value == null) return ""
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ""
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function formatErrorLine(error: HostDiagRecentError): string {
  const time = formatDiagTimestamp(error.at)
  const code = error.code ? `[${error.code}] ` : ""
  return `${time ? `${time} ` : ""}${code}${error.message}`
}

/** Single copy-diagnostics output: allowlisted fields only; unknown fields (including tokens) cannot leak. */
export function formatHostDiag(diag: HostDiag): string {
  const lines: string[] = [t("Pi-Remote host diagnostics"), ""]
  lines.push(tpl`Pi: ${diag.piVersion || t("Not provided")}`)
  lines.push(tpl`Node: ${diag.nodeVersion || t("Not provided")}`)
  lines.push(tpl`Platform: ${diag.platform || t("Not provided")}${diag.arch ? ` · ${diag.arch}` : ""}`)
  lines.push(tpl`Extension: ${diag.extensionVersion || t("Not provided")}`)
  lines.push("")
  lines.push(tpl`Attach: ${attachStateText(diag.attach.active)}`)
  if (diag.attach.expiresAt != null) lines.push(tpl`Expires: ${formatDiagTimestamp(diag.attach.expiresAt)}`)
  if (diag.attach.deviceId) lines.push(tpl`Device ID: ${diag.attach.deviceId}`)
  if (diag.tap) {
    const counts = [
      diag.tap.captures != null ? tpl`Captured ${diag.tap.captures}` : "",
      diag.tap.open != null ? tpl`Active ${diag.tap.open}` : "",
    ].filter(Boolean)
    lines.push(tpl`Popup capture: ${tapStateText(diag.tap.state)}${counts.length ? tpl` (${counts.join(" · ")})` : ""}`)
  }
  lines.push("")
  lines.push(tpl`Recent errors (${diag.recentErrors.length}):`)
  if (diag.recentErrors.length) {
    for (const error of diag.recentErrors) lines.push(`- ${formatErrorLine(error)}`)
  } else {
    lines.push(t("- None"))
  }
  lines.push("")
  lines.push(t("Log tail:"))
  lines.push(diag.logTail || t("(empty)"))
  return lines.join("\n")
}

const DIAG_ERROR_COPY: Record<string, string> = {
  unknown_command: t("The current Pi extension doesn't have the get_host_diag command yet; update the extension and try again"),
  unknown_type: t("The current Pi extension doesn't have the get_host_diag command yet; update the extension and try again"),
  unsupported: t("Host diagnostics aren't supported in the current environment; update the Pi extension and try again"),
  internal: t("Failed to read diagnostics locally; please try again later"),
  bad_args: t("Invalid diagnostic request parameters: please try again"),
  not_found: t("No diagnostic data found on this device"),
  not_loaded: t("This session hasn't been loaded yet: send a message first to load the session"),
  no_room: t("Select a session first"),
  room_offline: t("This session has ended; local diagnostics can’t be read"),
  device_offline: t("Device not connected: open the attach window on your computer first"),
  offline: t("Connection lost: reconnect before reading"),
  timeout: t("No response from this device: please try again"),
  result_unknown: t("No diagnostic results received; the command may have already run: please try again"),
  closed: t("Connection closed: reconnect before reading"),
}

/** These error codes carry more specific server reasons; prefer showing the server text verbatim. */
const DIAG_SPECIFIC_MESSAGE_CODES = new Set(["unsupported", "internal", "bad_args"])

export function hostDiagErrorText(error: unknown): string {
  const code = errorCode(error)
  const message = error instanceof Error ? error.message.trim() : ""
  if (code && DIAG_SPECIFIC_MESSAGE_CODES.has(code) && message) return message
  if (code && DIAG_ERROR_COPY[code]) return DIAG_ERROR_COPY[code]
  return message || t("Failed to read host diagnostics: please try again later")
}

export function hostDiagErrorCode(error: unknown): string {
  return errorCode(error)
}

/* ======================= New UI: Settings > Devices > device > Diagnostics (PiHostDiagDialog) ======================= */

/** Extension lacks this command (older version) or environment is unsupported: report as unsupported (not an error, no retry). */
const HOST_DIAG_UNSUPPORTED_CODES = new Set(["unknown_command", "unknown_type", "unsupported"])
/** Device dropped after command was sent: report as offline (not an error). */
const HOST_DIAG_OFFLINE_CODES = new Set(["device_offline"])

/** Response had no displayable fields (normalizeHostDiag -> null): matches legacy "no data" state. */
export const HOST_DIAG_EMPTY_TEXT = t("No diagnostic data to display. This device may not have been upgraded to an extension version that supports get_host_diag.")

/** Ensure trailing punctuation on sentences (including server-provided text). */
function sentence(text: string): string {
  return /[。.！!？?）)]$/.test(text) ? text : tpl`${text}.`
}

/**
 * Reason command cannot be sent (device offline / relay disconnected / missing from roster); null when sendable.
 * `get_host_diag` is a read-only device command (READONLY_DEVICE_COMMANDS in relay/commands.js): addressed by deviceId with no open session needed.
 */
export function hostDiagUnavailableOf(input: {
  authed: boolean
  browserOnline: boolean
  device: { name: string; online: boolean } | null
}): string | null {
  if (!input.authed || !input.browserOnline) return t("Server not connected: connect before reading host diagnostics.")
  if (!input.device) return t("This device is no longer in the roster (it may have been revoked).")
  if (!input.device.online) return tpl`${input.device.name} not connected: open the attach window on this computer first, then read diagnostics.`
  return null
}

export type HostDiagViewState =
  | { kind: "offline"; text: string }
  | { kind: "loading" }
  | { kind: "unsupported"; text: string }
  | { kind: "error"; text: string; code: string }
  /** refreshing = reload in flight (keeps previous result below); note = refresh error note (keeps previous successful result below). */
  | { kind: "ready"; diag: HostDiag; refreshing: boolean; note: string | null }

/**
 * Dialog state: `unavailable` (`hostDiagUnavailableOf`) wins; keep previous result while refreshing;
 * handle "unsupported / offline" separately on error; other errors keep previous result with a refresh-failed note (matching legacy HostDiagView).
 */
export function hostDiagViewOf(input: {
  unavailable: string | null
  phase: "idle" | "loading" | "ready" | "error"
  data?: unknown
  error?: unknown
  /** Previous successful result (after `normalizeHostDiag`). */
  last?: HostDiag | null
}): HostDiagViewState {
  if (input.unavailable) return { kind: "offline", text: input.unavailable }
  const last = input.last ?? null
  if (input.phase === "idle" || input.phase === "loading") {
    return last ? { kind: "ready", diag: last, refreshing: true, note: null } : { kind: "loading" }
  }
  if (input.phase === "error") {
    const code = hostDiagErrorCode(input.error)
    const text = hostDiagErrorText(input.error)
    if (HOST_DIAG_OFFLINE_CODES.has(code)) return { kind: "offline", text: sentence(text) }
    if (HOST_DIAG_UNSUPPORTED_CODES.has(code)) return { kind: "unsupported", text: sentence(text) }
    if (last) return { kind: "ready", diag: last, refreshing: false, note: tpl`Refresh failed: ${text}; showing the results from the last successful read below.` }
    return { kind: "error", text, code }
  }
  const diag = normalizeHostDiag(input.data)
  return diag ? { kind: "ready", diag, refreshing: false, note: null } : { kind: "unsupported", text: HOST_DIAG_EMPTY_TEXT }
}

export interface HostDiagErrorRow {
  key: string
  code: string
  message: string
  /** Local time YYYY-MM-DD HH:mm:ss; empty string when no timestamp. */
  time: string
  /** `<time dateTime>`; undefined when no timestamp. */
  iso?: string
}

export interface HostDiagSections {
  /** Key/value row (label, value); missing values show "Not provided". */
  version: [string, string][]
  attach: [string, string][]
  errors: HostDiagErrorRow[]
  /** Log tail; shows "(empty)" when blank. */
  logTail: string
}

const MISSING = t("Not provided")

function isoOf(value: number | null): string | undefined {
  if (value == null) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** Four dialog groups (Versions / Attach / Recent errors / Log tail), matching legacy HostDiagView. */
export function hostDiagSectionsOf(diag: HostDiag): HostDiagSections {
  const tap = diag.tap
  return {
    version: [
      ["Pi", diag.piVersion || MISSING],
      ["Node", diag.nodeVersion || MISSING],
      [t("Extensions"), diag.extensionVersion || MISSING],
      [t("Platform"), `${diag.platform || MISSING}${diag.arch ? ` · ${diag.arch}` : ""}`],
    ],
    attach: [
      [t("Status"), attachStateText(diag.attach.active)],
      ...(diag.attach.expiresAt != null ? ([[t("Expires"), formatDiagTimestamp(diag.attach.expiresAt) || MISSING]] as [string, string][]) : []),
      [t("Device ID"), diag.attach.deviceId || MISSING],
      [
        t("Popup capture"),
        tap
          ? `${tapStateText(tap.state)}${tap.captures != null ? tpl` · Captured ${tap.captures}` : ""}${tap.open != null ? tpl` · Open ${tap.open}` : ""}`
          : MISSING,
      ],
    ],
    errors: diag.recentErrors.map((e, i) => ({ key: `${i}-${e.at ?? "na"}-${e.code}`, code: e.code, message: e.message, time: formatDiagTimestamp(e.at), iso: isoOf(e.at) })),
    logTail: diag.logTail || t("(empty)"),
  }
}
