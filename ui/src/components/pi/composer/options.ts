/**
 * Copy, option tables, and small helpers for zone c (split from c/mock.ts in P3.3: UI conventions, not mock data).
 */
import type { CHostMessage } from "./types"
import { t } from "../../../i18n/index.ts"
import { elapsedText } from "../../../i18n/relative.ts"

/** Default placeholder; non-defaults only use the three short strings from section 1.6 ("Queue while busy", "Input disabled", "Load on send"), with details in the status row below */
export const FOLLOW_UP_PLACEHOLDER = t("Continue asking…")
/** S7 and approval-blocked placeholder */
export const BLOCKED_PLACEHOLDER = t("Input disabled")

/** First message of a new session can only be plain text: no slash / @ menu here (available after session starts in follow-up composer) */
export const EMPTY_PLACEHOLDER = t("What should pi do?")

/** Fallback when device default model name is unavailable */
export const EMPTY_MODEL_FALLBACK = t("Device default model")

/** K08 extension statuses cap: max 2 segments, 24 chars each (truncate with "..." beyond) */
export const STATUS_EXTRA_MAX = 2
export const STATUS_EXTRA_CHARS = 24

export function statusExtraOf(extra: readonly string[] | undefined): string[] {
  const labels: string[] = []
  for (const entry of extra ?? []) {
    const text = entry.trim()
    if (!text) continue
    // A Unicode code point occupies at most two UTF-16 code units.
    const chars = Array.from(text.slice(0, (STATUS_EXTRA_CHARS + 1) * 2))
    labels.push(chars.length > STATUS_EXTRA_CHARS ? `${chars.slice(0, STATUS_EXTRA_CHARS - 1).join("")}…` : text)
    if (labels.length === STATUS_EXTRA_MAX) break
  }
  return labels
}

/** Settings categories (H01): Appearance / Conversation / Notifications & sounds / Device / Connection & help / About */
export const SETTINGS_SECTIONS = [
  { id: "appearance", label: t("Appearance") },
  { id: "conversation", label: t("Conversation") },
  { id: "notify", label: t("Notifications & sounds") },
  { id: "devices", label: t("Device") },
  { id: "mobile", label: t("Mobile") },
  { id: "usage", label: t("Usage activity") },
  { id: "connection", label: t("Connection & help") },
  { id: "about", label: t("About") },
] as const

/** Delivery mode labels (E04; protocol terms steer / follow_up do not appear in UI) */
export const DELIVERY_LABEL: Record<"steer" | "follow_up", string> = {
  steer: t("Insert into current turn"),
  follow_up: t("Wait for this turn to finish"),
}

export const THEME_OPTIONS = [
  { value: "system", label: t("Follow system") },
  { value: "light", label: t("Light") },
  { value: "dark", label: t("Dark") },
]
export const FONT_OPTIONS = [
  { value: "small", label: t("Small") },
  { value: "standard", label: t("Standard") },
  { value: "large", label: t("Large") },
]
export const DENSITY_OPTIONS = [
  { value: "compact", label: t("Compact") },
  { value: "balanced", label: t("Balanced") },
  { value: "detailed", label: t("Detailed") },
]

export function mentionLabel(path: string): string {
  const parts = path.trim().split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

export function mentionDir(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  return i > 0 ? path.slice(0, i + 1) : ""
}

/** filterMentionFiles ranking: filename prefix > filename contains > path contains; preserve order within tier; case-insensitive; cap 8 */
export function filterMentions(pool: readonly string[], query: string, exclude: readonly string[] = []): string[] {
  const q = query.toLowerCase()
  const tiers: string[][] = [[], [], []]
  for (const path of pool) {
    if (exclude.includes(path)) continue
    const name = mentionLabel(path).toLowerCase()
    if (name.startsWith(q)) tiers[0]!.push(path)
    else if (name.includes(q)) tiers[1]!.push(path)
    else if (path.toLowerCase().includes(q)) tiers[2]!.push(path)
  }
  return tiers.flat().slice(0, 8)
}

/** Body text of a queued message (text blocks only; shared rule across product) */
export function hostMessageText(m: CHostMessage): string {
  if (typeof m.content === "string") return m.content
  return m.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("")
}

/** "40s ago" / "3m ago" (inline timestamp in queue panel) */
export function agoText(ts: number, now: number): string {
  return elapsedText(now - ts, true)
}

const OVERFLOW_EXPAND_SLACK = 2
const OVERFLOW_SHRINK_HYSTERESIS = 48

/**
 * Desktop single-line <-> multi-line (two-tier) text overflow state machine:
 * - Empty draft immediately collapses to single-line;
 * - In single-line mode, upgrade to two-tier when unwrapped probe width exceeds available slot width (2px margin);
 * - In two-tier mode, never snap back to single-line during IME composition;
 *   after composition ends, require at least 48px hysteresis margin before collapsing to avoid flicker near the boundary.
 */
export function nextComposerTextOverflow(opts: {
  prev: boolean
  value: string
  textWidth: number
  singleSlotWidth: number
  composing: boolean
}): boolean {
  const { prev, value, textWidth, singleSlotWidth, composing } = opts
  if (!value || singleSlotWidth <= 0) return false
  if (!prev) {
    return textWidth > Math.max(0, singleSlotWidth - OVERFLOW_EXPAND_SLACK)
  }
  if (composing) return true
  return textWidth >= Math.max(0, singleSlotWidth - OVERFLOW_SHRINK_HYSTERESIS)
}
