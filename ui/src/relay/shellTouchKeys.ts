/**
 * Pure key definitions and sticky Ctrl modifier transforms for the mobile
 * interactive PTY touch accessory bar (`PiShellPane`). Zero React/DOM
 * dependencies so Node unit tests can exercise every key sequence directly.
 */

export interface ShellTouchKeyDef {
  id: string
  label: string
  data: string
  ariaLabel?: string
}

/** Essential terminal keys rendered in the phone touch accessory bar. */
export const SHELL_TOUCH_KEYS_BEFORE_CTRL: readonly ShellTouchKeyDef[] = [
  { id: "esc", label: "Esc", data: "\x1b", ariaLabel: "Escape" },
  { id: "tab", label: "Tab", data: "\t", ariaLabel: "Tab" },
]

export const SHELL_TOUCH_KEYS_AFTER_CTRL: readonly ShellTouchKeyDef[] = [
  { id: "ctrl-c", label: "^C", data: "\x03", ariaLabel: "Ctrl+C" },
  { id: "ctrl-d", label: "^D", data: "\x04", ariaLabel: "Ctrl+D" },
  { id: "ctrl-l", label: "^L", data: "\x0c", ariaLabel: "Ctrl+L" },
  { id: "up", label: "↑", data: "\x1b[A", ariaLabel: "Up" },
  { id: "down", label: "↓", data: "\x1b[B", ariaLabel: "Down" },
  { id: "left", label: "←", data: "\x1b[D", ariaLabel: "Left" },
  { id: "right", label: "→", data: "\x1b[C", ariaLabel: "Right" },
  { id: "pipe", label: "|", data: "|", ariaLabel: "Pipe" },
  { id: "slash", label: "/", data: "/", ariaLabel: "Slash" },
  { id: "tilde", label: "~", data: "~", ariaLabel: "Tilde" },
  { id: "dash", label: "-", data: "-", ariaLabel: "Dash" },
]

export const SHELL_TOUCH_KEYS: readonly ShellTouchKeyDef[] = [
  ...SHELL_TOUCH_KEYS_BEFORE_CTRL,
  ...SHELL_TOUCH_KEYS_AFTER_CTRL,
]

/**
 * Convert one ASCII character to its corresponding terminal Ctrl byte:
 *   - `@`..`_` (0x40..0x5F) and `a`..`z` (0x61..0x7A) -> `code & 0x1f`
 *     (e.g. `c`/`C` -> `\x03`, `d`/`D` -> `\x04`, `z`/`Z` -> `\x1a`, `l`/`L` -> `\x0c`, `r`/`R` -> `\x12`)
 *   - space (`0x20`) -> `\x00` (NUL)
 *   - `?` (`0x3f`) -> `\x7f` (DEL)
 * Returns null for characters that do not map to a Ctrl byte.
 */
export function ctrlByteOf(char: string): string | null {
  if (!char) return null
  const code = char.charCodeAt(0)
  if ((code >= 0x40 && code <= 0x5f) || (code >= 0x61 && code <= 0x7a)) {
    return String.fromCharCode(code & 0x1f)
  }
  if (code === 0x20) return "\x00"
  if (code === 0x3f) return "\x7f"
  return null
}

/**
 * Apply sticky Ctrl to the next terminal input chunk emitted by xterm `onData`.
 * Transforms the leading ASCII character when mappable and preserves any
 * remaining characters in the chunk.
 */
export function applyStickyCtrl(data: string): { out: string; transformed: boolean } {
  if (!data) return { out: "", transformed: false }
  const ctrl = ctrlByteOf(data[0])
  if (ctrl === null) return { out: data, transformed: false }
  return { out: ctrl + data.slice(1), transformed: true }
}
