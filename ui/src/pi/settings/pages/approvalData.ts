/**
 * Settings > Approval & Execution - pure data adapter (no React / no DOM / no side effects), directly loadable by node --test.
 *
 *   - When to ask / scope / high-risk unlock / allowlist: synced live to current session (set_approval_policy);
 *   - Project trust: current project trust read from get_state.projectTrusted; default policy written to profile.update.defaultProjectTrust;
 *   - Available tools: read via get_active_tools + get_all_tools, write via set_active_tools,
 *     **scoped to current session** (writes defaultTools when no session is open).
 */
import { toolNamesOf } from "../../model/dialogsData.ts"
import { t } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* Behavior notes                                                      */
/* ------------------------------------------------------------------ */

export const APPROVAL_BRIEF =
  t("pi doesn't have Codex-style permission levels; this page enforces boundaries through the extension's tool_call permission gate and project trust. “When to ask / What it can access (scope) / High-risk unlock / Commands exempt from approval” syncs in real time with the current session.")

/* ------------------------------------------------------------------ */
/* When to ask                                                         */
/* ------------------------------------------------------------------ */

export const APPROVAL_ASK_OPTIONS = [
  { value: "ask", label: t("Ask every time"), description: t("Ask for confirmation before commands and tool calls") },
  { value: "allowlist", label: t("Auto-approve allowlisted commands"), description: t("Run allowlisted commands directly; ask about all others") },
  {
    value: "never",
    label: t("Never ask"),
    description: t("Run everything directly"),
    note: t("High risk; only recommended in a trusted environment"),
  },
] as const

export type ApprovalAskMode = (typeof APPROVAL_ASK_OPTIONS)[number]["value"]

export const APPROVAL_ASK_DEFAULT: ApprovalAskMode = "ask"

/* ------------------------------------------------------------------ */
/* Project trust (partial)                                             */
/* ------------------------------------------------------------------ */

export const APPROVAL_TRUST_OPTIONS = [
  { value: "ask", label: t("Ask before opening a new project") },
  { value: "always", label: t("Always trust") },
  { value: "never", label: t("Never trust") },
] as const

export type ApprovalTrust = (typeof APPROVAL_TRUST_OPTIONS)[number]["value"]

/** Default value of pi defaultProjectTrust (docs/settings.md). */
export const APPROVAL_TRUST_DEFAULT: ApprovalTrust = "ask"

export const APPROVAL_TRUST_NOTE = t("Project-level configurations, extensions, and MCP servers are loaded only after being trusted.")

export type ApprovalProjectTrust = "trusted" | "untrusted" | "unknown"

export const APPROVAL_TRUST_STATE_LABELS: Record<ApprovalProjectTrust, string> = {
  trusted: t("Trusted"),
  untrusted: t("Untrusted"),
  unknown: t("Unknown"),
}

/** get_state.projectTrusted is the "current project" trust state, not the default policy; returns unknown when missing. */
export function projectTrustOf(value: unknown): ApprovalProjectTrust {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown"
  const trusted = (value as Record<string, unknown>).projectTrusted
  return typeof trusted === "boolean" ? (trusted ? "trusted" : "untrusted") : "unknown"
}

/* ------------------------------------------------------------------ */
/* What can it access                                                  */
/* ------------------------------------------------------------------ */

export const APPROVAL_SCOPE_OPTIONS = [
  { value: "read-only", label: t("Read-only"), description: t("Can read but not make changes") },
  { value: "workspace", label: t("Can edit within workspace"), description: t("Can edit files in the current workspace") },
  { value: "full", label: t("Full access"), description: t("Can modify any file on the device"), note: t("Must be unlocked below first") },
] as const

export type ApprovalScope = (typeof APPROVAL_SCOPE_OPTIONS)[number]["value"]

export const APPROVAL_SCOPE_DEFAULT: ApprovalScope = "workspace"

/* ------------------------------------------------------------------ */
/* High-risk unlock                                                    */
/* ------------------------------------------------------------------ */

export const APPROVAL_UNLOCK_LABEL = t("Allow “Full Access” and “Never Ask”")
export const APPROVAL_UNLOCK_DESCRIPTION = t("When enabled, the high-risk levels in the two groups above become selectable, to prevent accidental activation")

/* ------------------------------------------------------------------ */
/* Auto-approve command list                                           */
/* ------------------------------------------------------------------ */

export const APPROVAL_ALLOWLIST = ["git status", "cat *", "npm run test"] as const

export const APPROVAL_ALLOWLIST_NOTE = t("Commands on the list are automatically approved according to the policy above, and are still recorded in the session.")

export function approvalAskModeOf(approvalGateEnabled: boolean, useAllowlist: boolean): ApprovalAskMode {
  if (!approvalGateEnabled) return "never"
  return useAllowlist ? "allowlist" : "ask"
}

const SHELL_COMPOUND_RE = /&&|\|\||[;|`<>]|&\s*$|\$\(|[\r\n]/

export function validateAllowlistCommand(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim()
  if (!value) return { ok: false, error: t("Enter a command pattern (e.g. git status or npm run test)") }
  if (value.length > 160) return { ok: false, error: t("Command pattern is too long (maximum 160 characters)") }
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return { ok: false, error: t("Command pattern cannot contain control characters or line breaks") }
  }
  if (SHELL_COMPOUND_RE.test(value)) {
    return { ok: false, error: t("For security reasons, commands exempt from approval cannot use pipes, redirection, command substitution, or chaining symbols (|, &&, ||, ;, >, <, $())") }
  }
  return { ok: true, value }
}

/* ------------------------------------------------------------------ */
/* Available tools (scoped to current session)                         */
/* ------------------------------------------------------------------ */

export interface ApprovalToolSpec {
  id: string
  /** Design row title (verbatim). */
  label: string
  /** Candidate pi tool names (built-in names in docs/settings.md section Tools). */
  names: readonly string[]
  /** Tool names like "Script tools codemode" render in monospace. */
  mono?: boolean
  /** Trailing muted badge ("Off by default"). */
  note?: string
}

export const APPROVAL_TOOL_SPECS: readonly ApprovalToolSpec[] = [
  { id: "read", label: t("Read file"), names: ["read", "read_file"] },
  { id: "bash", label: t("Run command"), names: ["bash", "run_command"] },
  { id: "edit", label: t("Edit file"), names: ["edit", "edit_file"] },
  { id: "write", label: t("Write file"), names: ["write", "write_file"] },
  { id: "grep", label: t("Search files"), names: ["grep", "search_files"] },
  { id: "ls", label: t("File list"), names: ["ls", "find", "list_files"] },
  { id: "codemode", label: t("Script tools"), names: ["codemode"], mono: true, note: t("Off by default") },
  { id: "tool_search", label: t("Tool search"), names: ["tool_search", "searchTools", "search_tools"], note: t("Off by default") },
]

export interface ApprovalToolRow {
  id: string
  label: string
  /** Actual tool name matched in local registry; null if missing (UI marks "Unregistered" without substituting another tool). */
  toolName: string | null
  /** Display tool name in row: real name when matched, otherwise design spec name ("Script tools codemode" still holds). */
  displayName: string
  available: boolean
  enabled: boolean
  mono: boolean
  note: string | null
}

export interface ApprovalToolView {
  rows: ApprovalToolRow[]
  /** Full list of tools enabled in the current session (keeps tools beyond the 8 design rows untouched when toggling). */
  enabled: string[]
}

export const DEFAULT_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "ls"] as const

/**
 * Default available tools view when no session is open: read from settings.json defaultTools (defaults to the 6 built-ins enabled).
 */
export function approvalDefaultToolRowsOf(configuredTools: readonly string[] | null): ApprovalToolView {
  const enabledList = configuredTools ? [...configuredTools] : [...DEFAULT_BUILTIN_TOOLS]
  return {
    enabled: enabledList,
    rows: APPROVAL_TOOL_SPECS.map((spec) => {
      const matched = spec.names.find((name) => enabledList.includes(name))
      return {
        id: spec.id,
        label: spec.label,
        toolName: matched ?? spec.names[0],
        displayName: spec.names[0],
        available: true,
        enabled: matched !== undefined,
        mono: spec.mono === true,
        note: spec.note ?? null,
      }
    }),
  }
}

/**
 * Map the 8 design rows to real tool names: picks the first candidate present in the local registry.
 * Missing tools render unavailable (never substitutes a different tool).
 */
export function approvalToolRowsOf(activeData: unknown, allData: unknown): ApprovalToolView {
  const activeNames = toolNamesOf(activeData)
  const known = new Set([...toolNamesOf(allData), ...activeNames])
  return {
    enabled: activeNames,
    rows: APPROVAL_TOOL_SPECS.map((spec) => {
      const toolName = spec.names.find((name) => known.has(name)) ?? null
      return {
        id: spec.id,
        label: spec.label,
        toolName,
        displayName: toolName ?? spec.names[0],
        available: toolName !== null,
        enabled: toolName !== null && activeNames.includes(toolName),
        mono: spec.mono === true,
        note: spec.note ?? null,
      }
    }),
  }
}

/** tools from set_active_tools response (falls back to locally computed next set if array is missing). */
export function toolsFromResponse(value: unknown, fallback: readonly string[]): string[] {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  return record && Array.isArray(record.tools) ? toolNamesOf(value) : [...fallback]
}

/**
 * Toggle only this row's tool while keeping all other enabled items untouched:
 * the design lists only 8 built-in tools, so other registered tools must not be dropped when toggling here.
 */
export function toggledToolSet(enabled: readonly string[], toolName: string, next: boolean): string[] {
  if (next) return enabled.includes(toolName) ? [...enabled] : [...enabled, toolName]
  return enabled.filter((name) => name !== toolName)
}

export const APPROVAL_TOOLS_NOTE =
  t("Changes apply only to the current session and are not persistent defaults. Disabled tools aren't passed to the model; this is separate from “What it can access” above.")

export const APPROVAL_TOOLS_EMPTY_HINT = t("Unable to read the current session's tool list (not connected to the host, or read-only commands unavailable).")
