export interface TabletopShellKey {
  id: string
  label: string
  data: string
  ariaLabel: string
}

export const TABLETOP_SHELL_KEYS: readonly TabletopShellKey[] = [
  { id: "esc", label: "Esc", data: "\u001b", ariaLabel: "Escape" },
  { id: "tab", label: "Tab", data: "\t", ariaLabel: "Tab" },
  { id: "ctrl-c", label: "^C", data: "\u0003", ariaLabel: "Control C" },
  { id: "up", label: "↑", data: "\u001b[A", ariaLabel: "Up arrow" },
  { id: "down", label: "↓", data: "\u001b[B", ariaLabel: "Down arrow" },
  { id: "left", label: "←", data: "\u001b[D", ariaLabel: "Left arrow" },
  { id: "right", label: "→", data: "\u001b[C", ariaLabel: "Right arrow" },
  { id: "enter", label: "Enter", data: "\r", ariaLabel: "Enter" },
] as const

export const TABLETOP_SLASH_CHIPS: readonly string[] = [
  "/status",
  "/compact",
  "/diff",
  "/model",
] as const
