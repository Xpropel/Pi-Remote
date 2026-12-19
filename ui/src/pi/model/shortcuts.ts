/**
 * Desktop shortcuts for the new Pi UI (PLAN 4.2; design B14, section 1.10, D-01, K06). Pure functions, no DOM,
 * wired to window by `pi/hooks/usePiShortcuts.ts`; directly loaded by Node unit tests.
 *
 * Bindings (on Windows / Linux, Cmd maps to Ctrl):
 *   Shift+Cmd+O  New session (browsers reserve Cmd+N, section 1.10)
 *   Cmd+K        Command palette (sole meaning, D-01; sidebar search row has no shortcut)
 *   Cmd+B        Toggle sidebar
 *   Cmd+.        Toggle right pane
 *   Cmd+,        Settings
 *   Esc          Layered: close menu -> close overlay -> stop generation (K06); see escTargetOf
 *
 * Rules:
 * - Modifier must match only the platform primary key: mac accepts Cmd only (not with Ctrl); others accept Ctrl only (not with Cmd/Win);
 *   Alt always disqualifies (Alt combos are often grabbed by IMEs / OS).
 * - Shift belongs exclusively to Shift+Cmd+O; Cmd+K / Cmd+B / Cmd+. / Cmd+, ignore Shift (leaving Shift+Cmd+. etc. to the browser).
 * - During IME composition (isComposing or Safari keyCode 229), all shortcuts including Esc are ignored:
 *   Esc cancels candidates and must not dismiss menus or stop a turn.
 * - Held-key repeats (repeat) are ignored to avoid rapid open/close flickering.
 * - Inside text inputs (input / textarea / select / contenteditable): the five Cmd combos still work
 *   (they have no text-editing meaning, so Cmd+K works while typing); Esc enters layering,
 *   but "stop generation" applies only when focus is in the composer or outside inputs --
 *   Esc inside rename/search inputs belongs to those inputs instead of stopping a running turn.
 *   There are no unmodified single-key shortcuts in this UI.
 * - While a menu or overlay (dialog, sheet, command palette, lightbox) is open, the five Cmd combos are blocked:
 *   focus belongs to the overlay, so only Esc runs through layering.
 *   Inferred: design didn't specify Cmd combos with overlays open; matches legacy shell/useShortcuts.ts.
 */

export type PiPlatform = "mac" | "other"

/** Only fields needed for matching; callers derive `editable` from event.target (see usePiShortcuts). */
export interface PiKeyInput {
  key: string
  /** Physical key code (KeyO / Period / Comma...), fallback when keyboard layout remaps key */
  code?: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
  /** Safari may emit keyCode 229 with isComposing false during IME composition */
  keyCode?: number
  repeat?: boolean
  /** Whether focus is inside an editable element */
  editable?: boolean
}

export type PiShortcutAction =
  | "new-session"
  | "command-palette"
  | "toggle-sidebar"
  | "toggle-pane"
  | "settings"
  | "escape"

/** Modifier shortcuts (excluding Esc) */
export type PiModShortcut = Exclude<PiShortcutAction, "escape">

/** Display labels for command palette rows / settings shortcuts table; matches piShortcutOf rules */
export const PI_SHORTCUT_KEYS: Record<PiModShortcut, { mac: string; other: string }> = {
  "new-session": { mac: "⇧⌘O", other: "Ctrl+Shift+O" },
  "command-palette": { mac: "⌘K", other: "Ctrl+K" },
  "toggle-sidebar": { mac: "⌘B", other: "Ctrl+B" },
  "toggle-pane": { mac: "⌘.", other: "Ctrl+." },
  settings: { mac: "⌘,", other: "Ctrl+," },
}

const MAC_RE = /Mac|iPhone|iPad|iPod/i

/** Detect platform from navigator; defaults to non-mac (Ctrl) when unavailable. */
export function piPlatformOf(nav?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } | null): PiPlatform {
  if (!nav) return "other"
  const hint = nav.userAgentData?.platform || nav.platform || nav.userAgent || ""
  return MAC_RE.test(hint) ? "mac" : "other"
}

function isComposing(event: PiKeyInput): boolean {
  return event.isComposing === true || event.keyCode === 229
}

/** Key event -> action; returns null if not a shortcut of this UI. */
export function piShortcutOf(event: PiKeyInput, platform: PiPlatform): PiShortcutAction | null {
  if (isComposing(event) || event.repeat) return null

  if (event.key === "Escape") {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null
    return "escape"
  }

  const mod = platform === "mac" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!mod || event.altKey) return null

  const key = event.key.toLowerCase()
  const code = event.code ?? ""

  if (event.shiftKey) {
    return key === "o" || code === "KeyO" ? "new-session" : null
  }
  if (key === "k" || code === "KeyK") return "command-palette"
  if (key === "b" || code === "KeyB") return "toggle-sidebar"
  if (key === "." || code === "Period") return "toggle-pane"
  if (key === "," || code === "Comma") return "settings"
  return null
}

/** Inputs for Esc layering. */
export interface PiEscState {
  /** Anchored menu open: session, +, model/delivery/device/folder, slash/@, or display options */
  menuOpen: boolean
  /** Overlay open: PiDialog, PiSheet, command palette, lightbox, or title hover card */
  overlayOpen: boolean
  /** Current turn can be stopped: composerBlockOf gives stop, or S4 bare stop button is shown */
  canStop: boolean
  /** Focus location: composer input / other editable / elsewhere */
  focus: "composer" | "editable" | "other"
}

export type PiEscTarget = "menu" | "overlay" | "stop" | "none"

/**
 * Esc handles one layer at a time: menu -> overlay -> stop generation (K06) -> none.
 * Menu precedes overlay because a menu opened inside a sheet sits on top and closes first.
 * "stop" applies only when focus is in the composer or outside editable fields (see file header).
 */
export function escTargetOf(state: PiEscState): PiEscTarget {
  if (state.menuOpen) return "menu"
  if (state.overlayOpen) return "overlay"
  if (state.canStop && state.focus !== "editable") return "stop"
  return "none"
}

/** Modifier combos are blocked while a menu or overlay is open (see file header); Esc always goes to escTargetOf. */
export function piShortcutAllowed(action: PiShortcutAction, state: Pick<PiEscState, "menuOpen" | "overlayOpen">): boolean {
  if (action === "escape") return true
  return !state.menuOpen && !state.overlayOpen
}
