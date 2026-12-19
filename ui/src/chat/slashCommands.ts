/**
 * 19 built-in slash commands (P7 B2e: moved verbatim from chat/slash.tsx with unchanged names, descriptions, and order; plan §4.4 retained-list addition).
 * Pure data, loaded directly by node --test. Used by the new UI slash menu (pi/model/slashBuiltins.ts); legacy chat/slash.tsx was removed in P7 B3c.
 * dialog is a subset of legacy chat/ui.tsx DialogId (used by the old UI to open dialogs); the new UI ignores this column.
 */
import { t } from "../i18n/index.ts"
export type SlashCommandDialog =
  | "model"
  | "thinking"
  | "name"
  | "compact"
  | "regenerate"
  | "session"
  | "settings"
  | "system"
  | "resume"
  | "fork"
  | "clone"
  | "tree"
  | "stats"
  | "usage"
  | "tools"
  | "commands"
export type SlashCommandRow = {
  key: string
  name: string
  desc: string
  kind: "command"
  command?: string
  arg?: boolean
  menu?: "models" | "levels" | "sessions" | "forks" | "tree" | "commands"
  dialog?: SlashCommandDialog
}
export const COMMANDS: readonly SlashCommandRow[] = [
  { key: "model", name: "/model", desc: t("Switch model"), kind: "command", menu: "models", dialog: "model" },
  { key: "thinking", name: "/thinking", desc: t("Switch thinking level"), kind: "command", menu: "levels", dialog: "thinking" },
  { key: "name", name: "/name", desc: t("Rename session; type the new name after the command"), kind: "command", arg: true, command: "set_session_name", dialog: "name" },
  { key: "compact", name: "/compact", desc: t("Compact context"), kind: "command", arg: true, command: "compact", dialog: "compact" },
  { key: "regenerate", name: "/regenerate", desc: t("Retry previous response"), kind: "command", command: "regenerate", dialog: "regenerate" },
  { key: "session", name: "/session", desc: t("View current session"), kind: "command", command: "get_state", dialog: "session" },
  { key: "copy", name: "/copy", desc: t("Copy previous response"), kind: "command", command: "get_last_assistant_text" },
  { key: "settings", name: "/settings", desc: t("View setting names"), kind: "command", command: "get_settings", dialog: "settings" },
  { key: "system", name: "/system", desc: t("View current system prompt"), kind: "command", command: "get_system_prompt", dialog: "system" },
  { key: "follow", name: "/follow", desc: t("Send the following text after this turn ends"), kind: "command", arg: true, command: "follow_up" },
  { key: "new", name: "/new", desc: t("New session"), kind: "command", command: "new_session" },
  { key: "resume", name: "/resume", desc: t("Switch to another session"), kind: "command", menu: "sessions", dialog: "resume" },
  { key: "fork", name: "/fork", desc: t("Fork from a user message"), kind: "command", menu: "forks", dialog: "fork" },
  { key: "clone", name: "/clone", desc: t("Copy current branch as a new session"), kind: "command", command: "clone", dialog: "clone" },
  { key: "tree", name: "/tree", desc: t("Jump to a node in the session tree"), kind: "command", menu: "tree", dialog: "tree" },
  { key: "stats", name: "/stats", desc: t("Message count and token usage"), kind: "command", command: "get_session_stats", dialog: "stats" },
  { key: "usage", name: "/usage", desc: t("Context usage"), kind: "command", command: "get_context_usage", dialog: "usage" },
  { key: "tools", name: "/tools", desc: t("Manage enabled tools"), kind: "command", arg: true, command: "get_active_tools", dialog: "tools" },
  { key: "commands", name: "/commands", desc: t("Open command center"), kind: "command", menu: "commands", dialog: "commands" },
]
