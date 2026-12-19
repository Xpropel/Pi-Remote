/**
 * Copy, option tables, and small helpers for zone c (split from c/mock.ts in P3.3: UI conventions, not mock data).
 */
import type { CHostMessage } from "./types"
import { t, tpl } from "../../../i18n/index.ts"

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
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return tpl`${s} seconds ago`
  return tpl`${Math.floor(s / 60)} minutes ago`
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
