/**
 * Display formatting helpers (design §6.3 format.ts). Pure functions shared by screens and mocks; all relative times use the supplied `now` instead of the system clock.
 */

import type { PiDevice, PiRowMarkerKind } from "./types.ts"
import { sessionTime } from "../../../i18n/relative.ts"
import { t, tpl } from "../../../i18n/index.ts"

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** Row trailing relative time (pending confirmation 9): Just now / 5m / 5h / 1d / 10/21. Future timestamps show "Just now". */
export function piRelativeTime(ts: number, now: number): string {
  const diff = now - ts
  if (diff < MIN) return t("Just now")
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * Human-readable relative time (matching ui/src/relay/devices.ts relativeTime): Just now / 5 minutes ago / 3 hours ago / 1 day ago / 10/21.
 * Also used for full timestamp text in session row accessible names (v1.3 §12.3-3), using the same buckets as piRelativeTime.
 */
export function piAgo(ts: number | null | undefined, now: number): string {
  return sessionTime(ts, now)
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** First instant at which this label can change. Dated replies no longer
 * need a clock; future timestamps remain "just now" through their first minute. */
export function nextReplyTime(at: number, now: number): number | null {
  if (!at || !Number.isFinite(at)) return null
  const diff = Math.max(0, now - at)
  if (diff >= 7 * DAY) return null
  const step = diff < HOUR ? MIN : diff < DAY ? HOUR : DAY
  return at + (Math.floor(diff / step) + 1) * step
}

/** English relative timestamp for conversation reply metadata: just now / 5m ago / 3h ago / 1d ago / Oct 21. */
export function piAgoEn(ts: number | null | undefined, now: number): string {
  const at = Number(ts) || 0
  if (!at) return ""
  const diff = now - at
  if (diff < MIN) return "just now"
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m ago`
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d ago`
  const d = new Date(at)
  return tpl`${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`
}

/**
 * Duration: "42s" / "2m 14s" / "5h 12m" (sub-second rounds to 1s); drops zero secondary unit on exact units: "21h", "3m" (v1.2 M-09).
 * opts.zero: timers starting from 0 (stream elapsed, running, waiting), rendering 0 as "0s" (merged from b/format.ts bDuration in P3.2).
 */
export function piDuration(ms: number, opts?: { zero?: boolean }): string {
  const s = Math.max(opts?.zero ? 0 : 1, Math.round(ms / SEC))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

/** Countdown "9:12" (min:sec) */
export function piClock(ms: number): string {
  const s = Math.max(0, Math.round(ms / SEC))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

/** Bytes: "96 KB" / "2.4 MB" / "512 B" */
export function piBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) {
    const kb = n / 1024
    return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`
  }
  return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`
}

/** Token count: "29.6k" / "1.20M" / "812" */
export function piTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) {
    const k = n / 1000
    return `${k >= 100 ? Math.round(k * 10) / 10 : Math.round(k * 10) / 10}k`
  }
  return `${(n / 1_000_000).toFixed(2)}M`
}

/** Percentage points (pi contextUsage.percent, 100 = full): "30.9" / "0.6" / "34", up to 1 decimal place (design session-info "Context 30.9%") */
export function piPercent(points: number): string {
  return String(Math.round(points * 10) / 10)
}
/** Directory basename (last segment of cwd; handles Windows paths too) */
export function piBaseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** Shortened form of a long ID: "5c1e...a07" */
export function piShortId(id: string, head = 4, tail = 3): string {
  if (id.length <= head + tail + 1) return id
  return `${id.slice(0, head)}…${id.slice(-tail)}`
}

/** Thinking duration: "6s", "1m 12s", "2m" */
export function piThinkSeconds(ms: number): string {
  const s = Math.max(1, Math.round(ms / SEC))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
}

/** Short model name (reply action row): "claude-sonnet-4-5" -> "sonnet-4.5" (formerly b/format.ts bModelShort) */
export function piModelShort(modelId: string): string {
  const id = modelId.replace(/^claude-/, "")
  return id.replace(/-(\d+)-(\d+)$/, "-$1.$2")
}

/** Localized accessible label for the leading marker (design §4.7); `idle` is silent (aria-hidden). */
export const PI_ROW_MARKER_LABEL: Record<PiRowMarkerKind, string | null> = {
  waiting: t("Waiting for your response"),
  error: t("Unread errors"),
  unread: t("Unread completions"),
  running: t("Running"),
  idle: null,
  unloaded: t("Not loaded"),
}

export function piDeviceStatusText(device: Pick<PiDevice, "online" | "lastAttachAt">, now: number): string {
  if (device.online) return t("Online")
  const ago = piAgo(device.lastAttachAt, now)
  return ago ? tpl`Disconnected · ${ago} online` : t("Not connected")
}
