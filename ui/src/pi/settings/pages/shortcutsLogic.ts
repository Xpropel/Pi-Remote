/**
 * Settings > Shortcuts - pure logic (no React / no DOM, directly loadable by node --test).
 *
 * The page handles recording and persistence; this file covers only three things:
 *   1. Key event -> keycaps (normalized modifier order for comparison);
 *   2. Conflict detection (same chord bound to two actions -> flag both);
 *   3. Search filtering + mapping table from shortcut actions to existing app actions (used when wiring).
 *
 * Unrelated to pi's keybindings.json: these are the web app's own bindings (design book section 10).
 */

import { t, tpl } from "../../../i18n/index.ts"
export interface ShortcutKeyInput {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS", "CapsLock"])

/** Normalized modifier order; affects comparison only, not the user's stored display order. */
const MODIFIER_ORDER = ["⌘", "Ctrl", "⌥", "⇧"]

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key)
}

/** Keycap labels: matches the recorder in ui.tsx. */
export function keycapOf(key: string): string {
  switch (key) {
    case " ":
      return "Space"
    case "Escape":
      return "Esc"
    case "ArrowUp":
      return "↑"
    case "ArrowDown":
      return "↓"
    case "ArrowLeft":
      return "←"
    case "ArrowRight":
      return "→"
    case "Backspace":
      return "⌫"
    case "Delete":
      return "⌦"
    case "CapsLock":
      return "Caps Lock"
    default:
      return key.length === 1 ? key.toUpperCase() : key
  }
}

/**
 * Key event -> keycap array; returns null when only modifiers are pressed (waiting for main key).
 * Up to 4 keycaps (matches persistence cap in model.ts); keeps main key and drops extra modifiers if exceeded.
 */
export function chordOf(input: ShortcutKeyInput): string[] | null {
  if (!input.key || isModifierKey(input.key)) return null
  const modifiers: string[] = []
  if (input.metaKey) modifiers.push("⌘")
  if (input.ctrlKey) modifiers.push("Ctrl")
  if (input.altKey) modifiers.push("⌥")
  if (input.shiftKey) modifiers.push("⇧")
  const key = keycapOf(input.key)
  const keys = [...modifiers, key]
  return keys.length > 4 ? [modifiers[0], modifiers[1], modifiers[2], key] : keys
}

/** Signature for conflict checks: fixed modifier order, case-insensitive main key. */
export function chordSignature(keys: readonly string[]): string {
  const modifiers = keys.filter((key) => MODIFIER_ORDER.includes(key)).sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b))
  const rest = keys.filter((key) => !MODIFIER_ORDER.includes(key)).map((key) => key.toLowerCase())
  return [...modifiers, ...rest].join("\u0000")
}

/**
 * Conflict map: id -> other action ids sharing the same chord (excluding itself).
 * Empty / invalid chords are ignored; order follows object traversal and the renderer maps ids to action labels.
 */
export function shortcutConflictsOf(map: Record<string, readonly string[]>): Record<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const [id, keys] of Object.entries(map)) {
    if (!Array.isArray(keys) || keys.length === 0) continue
    const signature = chordSignature(keys)
    if (!signature) continue
    const list = groups.get(signature)
    if (list) list.push(id)
    else groups.set(signature, [id])
  }
  const out: Record<string, string[]> = {}
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    for (const id of ids) out[id] = ids.filter((other) => other !== id)
  }
  return out
}

/** Search: matches action label, group label, or current keycaps; empty query always matches. */
export function matchesShortcutQuery(label: string, groupLabel: string, keys: readonly string[], query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return `${label} ${groupLabel} ${keys.join(" ")}`.toLowerCase().includes(needle)
}

/** Conflict tooltip copy: `Conflicts with "Global search"`; multiple items joined by comma. */
export function shortcutConflictTextOf(labels: readonly string[]): string {
  return tpl`Conflicts with “${labels.join(t(","))}”`
}

/**
 * Action -> existing app action / command mapping (for wiring; not dispatched directly from this page).
 * First four match pi/model/shortcuts.ts bindings; the rest map to existing composer / relay / sidebar actions.
 */
export const SHORTCUT_ACTION_ROUTES = {
  newSession: "new-session",
  globalSearch: "command-palette",
  archiveSession: "sidebar.archive",
  pinSession: "sidebar.pin",
  previousSession: "sidebar.previous",
  nextSession: "sidebar.next",
  toggleSidebar: "toggle-sidebar",
  openSettings: "settings",
  sendMessage: "composer.send",
  insertNewline: "composer.newline",
  stopGeneration: "abort",
  switchModel: "set_model",
  cycleThinkingLevel: "set_thinking_level",
  toggleThinkingBlock: "thinking.toggle",
  queueSend: "queue.send",
  steerSend: "queue.steer",
} as const
