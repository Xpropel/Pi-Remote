/**
 * Pure decision logic for the send-message key (Settings > General > Send message).
 *
 * `pi_remote_pi_settings_v2.prefs.sendKey` is written only by Settings; all composer keyboard paths
 * funnel through here to map (preference + keypress) -> action, avoiding duplicated logic across desktop/mobile composers.
 *
 * Contract (matches Settings copy 1:1):
 *  - enter: Enter sends; Ctrl/Cmd+Enter inserts newline;
 *  - ctrl-enter: Enter inserts newline; Ctrl/Cmd+Enter sends;
 *  - Shift+Enter always inserts newline (native browser insert, ignores preference);
 *  - IME composition (including Safari keyCode 229) never sends or inserts newline;
 *  - Phone soft keyboard keeps existing rule (Enter without Ctrl/Cmd inserts newline, button sends), unaffected by desktop pref;
 *  - Phone hardware keyboard Ctrl/Cmd+Enter follows desktop pref (enter = newline, ctrl-enter = send);
 *    with Shift it still always inserts newline;
 *  - Alt / other keys are untouched and fall through to browser defaults.
 *
 * Zero React / zero DOM; loaded directly by node --test.
 */

export const PI_SEND_KEYS = ["enter", "ctrl-enter"] as const
export type PiSendKey = (typeof PI_SEND_KEYS)[number]
export const PI_SEND_KEY_DEFAULT: PiSendKey = "enter"

/** Any stored value -> valid preference; missing / invalid falls back to default (same per-field check as settings/model). */
export function normalizeSendKey(value: unknown): PiSendKey {
  return value === "ctrl-enter" ? "ctrl-enter" : PI_SEND_KEY_DEFAULT
}

/**
 * Key action:
 *  - send   : trigger send;
 *  - newline: composer inserts newline at caret (Ctrl/Cmd+Enter does not natively insert newline in Chrome);
 *  - native : allow browser default (Shift+Enter and phone soft keyboard Enter insert newline natively);
 *  - ignore : do nothing (other keys / IME composition / Alt combos).
 */
export type ComposerEnterAction = "send" | "newline" | "native" | "ignore"

export interface ComposerEnterInput {
  key: string
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  /** nativeEvent.isComposing from React synthetic event */
  isComposing?: boolean
  /** Safari sets keyCode 229 on keydown during IME composition */
  keyCode?: number
  /** Phone soft keyboard / mobile shell: Enter without Ctrl/Cmd stays newline; Ctrl/Cmd+Enter follows desktop pref */
  mobile?: boolean
}

/**
 * Single decision point for Enter. Priority order: non-Enter -> composing -> phone (no Ctrl/Cmd) -> Shift -> Alt ->
 * Ctrl/Cmd -> bare Enter. Callers handle only three cases: send (preventDefault + send);
 * newline (preventDefault + insert newline at caret); native / ignore (do nothing).
 */
export function decideComposerEnter(input: ComposerEnterInput, sendKey: PiSendKey): ComposerEnterAction {
  if (input.key !== "Enter") return "ignore"
  if (input.isComposing === true || input.keyCode === 229) return "ignore"
  const modified = input.ctrlKey === true || input.metaKey === true
  // Phone Enter natively inserts newline; keep desktop pref out of soft keyboards.
  // Exception: hardware keyboard Ctrl/Cmd+Enter on phone has no native newline, so follow desktop pref (P3-1).
  if (input.mobile === true && !modified) return "native"
  // Shift+Enter always inserts newline manually (browsers only do native newline on bare Shift+Enter,
  // not Ctrl/Cmd+Shift+Enter; manual insert keeps all three shells and browsers consistent).
  if (input.shiftKey === true) return "newline"
  // Leave Alt combos and other browser / IME shortcuts untouched.
  if (input.altKey === true) return "ignore"
  if (modified) return sendKey === "ctrl-enter" ? "send" : "newline"
  return sendKey === "ctrl-enter" ? "newline" : "send"
}

export interface ComposerNewlineResult {
  draft: string
  /** Caret position after inserting a newline (also applies when replacing a selection). */
  caret: number
}

/** Insert a newline over selection [start, end); clamps out-of-range or reversed bounds. */
export function insertComposerNewline(draft: string, start: number, end: number): ComposerNewlineResult {
  const length = draft.length
  const from = Math.max(0, Math.min(length, Number.isFinite(start) ? Math.floor(start) : length))
  const to = Math.max(from, Math.min(length, Number.isFinite(end) ? Math.floor(end) : from))
  return { draft: `${draft.slice(0, from)}\n${draft.slice(to)}`, caret: from + 1 }
}
