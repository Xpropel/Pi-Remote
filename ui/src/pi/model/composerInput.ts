/**
 * Pure logic for composer input and command palette (P4 lane c: PLAN 4.1 / 4.2 / 4.5; design E08 E09 G01, §1.10, §4.7).
 * No React / DOM; loadable directly with node --test (test/pi-p4-c.test.mjs). React wiring lives in components/pi/composer/useComposerAssist.ts.
 *
 * - composerTriggerOf: input + cursor → slash menu, @ menu, or neither.
 * - slashMenuGroups: slash menu grouping (empty query = browse groups; non-empty = prefix match, flat ungrouped).
 * - nextOptionIndex: ↑↓ / Home / End navigation across enabled rows (skipping disabled, wrapping at ends).
 * - removeMentionQuery: remove "@query" from draft when picking an @ candidate.
 * - paletteKeysOf / paletteCommandDisabled / paletteMatches: command palette keycaps (sole source PI_SHORTCUT_KEYS), offline disabling, filtering.
 * - turnEndAnnouncement: text announced once in status region when a turn ends.
 */
import { MAX_PENDING_FILES, parseMentionTrigger } from "../../chat/composer/mention.ts"
import { PI_SHORTCUT_KEYS, type PiModShortcut, type PiPlatform } from "./shortcuts.ts"
import { translate as __piT } from "../../i18n/index.ts"

/* ======================= Slash / @ triggers ======================= */

export type PiComposerTrigger = { kind: "slash"; query: string } | { kind: "mention"; start: number; query: string }

export interface PiComposerTriggerOptions {
  /** Whether slash menu exists (suppress if no command list) */
  slash?: boolean
  /** Whether @ menu exists (suppress if no candidate pool) */
  mention?: boolean
  /** Already-attached reference count: stop opening @ candidates once MAX_PENDING_FILES (10) is reached (design mention-menu states) */
  mentionCount?: number
}

/**
 * Input content + cursor offset → which menu to open:
 *   - Slash: whole input starts with / and is still typing command name (no whitespace) (slashParse.ts rule: leading / only, independent of cursor);
 *   - @: unclosed @token before cursor (chat/composer/mention.ts parseMentionTrigger: @ after line start / whitespace / non-ASCII).
 * Slash wins; returns null if neither.
 */
export function composerTriggerOf(draft: string, caret: number, options: PiComposerTriggerOptions = {}): PiComposerTrigger | null {
  const { slash = true, mention = true, mentionCount = 0 } = options
  if (slash) {
    const m = /^\/([^\s]*)$/.exec(draft)
    if (m) return { kind: "slash", query: m[1] ?? "" }
  }
  if (mention && mentionCount < MAX_PENDING_FILES) {
    const t = parseMentionTrigger(draft, caret)
    if (t) return { kind: "mention", start: t.start, query: t.query }
  }
  return null
}

/** Menu "signature": same trigger + same query = same menu (reset selected row on signature change; after Esc, do not reopen while signature is unchanged) */
export function triggerSignature(trigger: PiComposerTrigger | null): string {
  if (!trigger) return ""
  return trigger.kind === "slash" ? `/${trigger.query}` : `@${trigger.start}:${trigger.query}`
}

/* ======================= Slash menu grouping ======================= */

export interface PiSlashRowLike {
  key: string
  /** Command name with leading / ("/compact") */
  name: string
}

/**
 * Rows shown by slash menu (design slash-menu: empty query browses Frequent / Built-in / Local resources; "/co" → /compact, /copy, /clone, /commands flat ungrouped).
 * Non-empty query prefix-matches command name (case-insensitive, excluding /), preserves browse order, deduplicates by key, empty group name (no heading); returns [] if no match.
 */
export function slashMenuGroups<R extends PiSlashRowLike>(groups: readonly { title: string; rows: readonly R[] }[], query: string): { title: string; rows: R[] }[] {
  const q = query.toLowerCase()
  if (!q) return groups.filter((g) => g.rows.length > 0).map((g) => ({ title: g.title, rows: [...g.rows] }))
  const seen = new Set<string>()
  const rows: R[] = []
  for (const g of groups) {
    for (const r of g.rows) {
      if (seen.has(r.key)) continue
      if (r.name.replace(/^\//, "").toLowerCase().startsWith(q)) {
        seen.add(r.key)
        rows.push(r)
      }
    }
  }
  return rows.length > 0 ? [{ title: "", rows }] : []
}

/* ======================= ↑↓ active row ======================= */

export type PiListKey = "ArrowDown" | "ArrowUp" | "Home" | "End"

/**
 * Active row movement (for aria-activedescendant host): stops only on enabled rows; ↓ / ↑ wrap at ends; Home / End jump to first / last enabled row.
 * If current is not selectable (-1 or disabled), ↓ / Home go to first enabled row, ↑ / End go to last. Returns -1 if no enabled rows.
 */
export function nextOptionIndex(enabled: readonly boolean[], current: number, key: PiListKey): number {
  const ok = enabled.map((e, i) => (e ? i : -1)).filter((i) => i >= 0)
  if (ok.length === 0) return -1
  const first = ok[0]!
  const last = ok[ok.length - 1]!
  if (key === "Home") return first
  if (key === "End") return last
  const at = ok.indexOf(current)
  if (at < 0) return key === "ArrowDown" ? first : last
  if (key === "ArrowDown") return ok[(at + 1) % ok.length]!
  return ok[(at - 1 + ok.length) % ok.length]!
}

/** Effective active row: use wanted if selectable, otherwise first enabled row (-1 if none) */
export function activeOptionIndex(enabled: readonly boolean[], wanted: number): number {
  if (wanted >= 0 && wanted < enabled.length && enabled[wanted]) return wanted
  return enabled.findIndex((e) => e)
}

/* ======================= @ references ======================= */

/** Pick an @ candidate: remove [start, caret) ("@query") from draft and place caret at the original @ position */
export function removeMentionQuery(draft: string, start: number, caret: number): { draft: string; caret: number } {
  const s = Math.max(0, Math.min(start, draft.length))
  const e = Math.max(s, Math.min(caret, draft.length))
  return { draft: draft.slice(0, s) + draft.slice(e), caret: s }
}

/* ======================= Command palette ======================= */

/** Which command palette commands carry shortcuts (others show no keycaps, design G01: show only keys actually triggerable in browser) */
const PALETTE_SHORTCUT: Readonly<Record<string, PiModShortcut>> = {
  new: "new-session",
  sidebar: "toggle-sidebar",
  pane: "toggle-pane",
  settings: "settings",
}

/**
 * Trailing keycaps in command palette: read from shortcuts.ts PI_SHORTCUT_KEYS (single source of bindings and labels).
 * On mac split single symbols ("Shift+Cmd+O" glyphs → Shift Cmd O); on other platforms split on "+" ("Ctrl+Shift+O" → Ctrl Shift O). undefined if no shortcut.
 */
export function paletteKeysOf(commandKey: string, platform: PiPlatform): string[] | undefined {
  const action = PALETTE_SHORTCUT[commandKey]
  if (!action) return undefined
  const text = PI_SHORTCUT_KEYS[action][platform]
  return platform === "mac" ? Array.from(text) : text.split("+")
}

/** Commands disabled while offline (design command-palette states): settings, toggle sidebar, and toggle right pane need no connection and stay enabled */
export function paletteCommandDisabled(commandKey: string, offline: boolean): boolean {
  return offline && commandKey !== "settings" && commandKey !== "sidebar" && commandKey !== "pane"
}

/** Command palette filter: empty query keeps all; otherwise case-insensitive substring match (trimmed query) */
export function paletteMatches(query: string, ...texts: (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return texts.some((t) => t != null && t.toLowerCase().includes(q))
}

/* ======================= Turn-end announcement ======================= */

/** Two turn-end announcement sentences (design §4.7: persistent visually hidden polite region announced once when turn ends) */
export const TURN_DONE_TEXT = __piT("Turn completed")
export const TURN_ERROR_TEXT = __piT("This turn encountered an error")

/**
 * Sentence to announce when a turn transitions running → not running ("This turn failed" on error, otherwise "Turn complete");
 * returns "" on turn start (clears so identical text re-announces next time); returns null otherwise (leave unchanged).
 */
export function turnEndAnnouncement(wasRunning: boolean | null, running: boolean, error = false): string | null {
  if (wasRunning === null) return null
  if (wasRunning && !running) return error ? TURN_ERROR_TEXT : TURN_DONE_TEXT
  if (!wasRunning && running) return ""
  return null
}
