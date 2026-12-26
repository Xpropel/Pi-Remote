/**
 * Data parsing for the dialog family (plan §7.3 dialog-usage & dialogs, P5.5 lane c; extracted from HEAD chat/dialogs.tsx without modifying the original).
 * Pure functions, directly loadable via node --test. Missing response fields return null / empty without filling defaults (design §1.9).
 */

import { t, getLanguage } from "../../i18n/index.ts"
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/* ---------------- Usage & Cost (get_session_stats) ---------------- */

export type PiUsageStats = { userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number }

/** Five count fields from `get_session_stats`; if any is missing, return null for the whole group (cells render "-", never fabricated). */
export function usageStatsOf(data: unknown): PiUsageStats | null {
  if (!isRecord(data)) return null
  const userMessages = num(data.userMessages)
  const assistantMessages = num(data.assistantMessages)
  const toolCalls = num(data.toolCalls)
  const toolResults = num(data.toolResults)
  const totalMessages = num(data.totalMessages)
  if (userMessages == null || assistantMessages == null || toolCalls == null || toolResults == null || totalMessages == null) return null
  return { userMessages, assistantMessages, toolCalls, toolResults, totalMessages }
}

/* ---------------- Current State (get_state, G17) ---------------- */

function textOf(value: unknown): string {
  if (typeof value === "string" && value) return value
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "boolean") return value ? t("Yes") : t("No")
  return ""
}

function fullNumber(value: number | null): string {
  return value == null ? "" : value.toLocaleString(getLanguage())
}

/** `get_state` -> key/value rows (matching SessionDialog rows and order); empty values render "-". */
export function sessionStateRowsOf(data: unknown): [string, string][] {
  const d = isRecord(data) ? data : {}
  const model = isRecord(d.model) ? String(d.model.name || d.model.modelId || d.model.id || "") : ""
  const phase = d.isCompacting ? t("Compacting") : d.isStreaming || d.busy ? t("Generating output") : t("Idle")
  const mode = textOf(d.mode) || "—"
  const hasUi = typeof d.hasUI === "boolean" ? (d.hasUI ? t("With UI") : t("Without UI")) : "—"
  const count = num(d.messageCount) ?? num(d.entryCount)
  return [
    [t("Session name"), textOf(d.sessionName)],
    [t("Directory"), textOf(d.cwd)],
    [t("Model"), model],
    [t("Reasoning level"), textOf(d.thinkingLevel)],
    [t("Message count"), fullNumber(count)],
    [t("Queued messages"), fullNumber(num(d.pendingMessageCount))],
    ["mode · hasUI", `${mode} · ${hasUi}`],
    [t("Project trusted"), typeof d.projectTrusted === "boolean" ? (d.projectTrusted ? t("Yes") : t("No")) : ""],
    [t("steer mode"), textOf(d.steeringMode)],
    [t("followUp mode"), textOf(d.followUpMode)],
    [t("Auto-compaction"), typeof d.autoCompactionEnabled === "boolean" ? (d.autoCompactionEnabled ? t("On") : t("Off")) : ""],
    [t("Runtime"), isRecord(data) ? phase : ""],
  ]
}

/* ---------------- System Prompt (get_system_prompt, G15) ---------------- */

export type PiSystemPromptView = { kind: "prompt"; text: string; truncated: boolean; chars: number | null } | { kind: "reason"; text: string }

export function systemPromptViewOf(data: unknown): PiSystemPromptView {
  if (!isRecord(data)) return { kind: "reason", text: t("No system prompt returned") }
  if (data.supported === false) {
    const reason = typeof data.error === "string" && data.error.trim() ? data.error.trim() : t("Reading system prompts is not supported in the current session")
    return { kind: "reason", text: reason }
  }
  if (typeof data.prompt === "string") {
    return { kind: "prompt", text: data.prompt, truncated: data.truncated === true, chars: num(data.chars) }
  }
  const reason = typeof data.error === "string" && data.error.trim() ? data.error.trim() : t("No system prompt returned")
  return { kind: "reason", text: reason }
}

/** Character count: uses response `chars` when truncated, otherwise full string length. */
export function systemPromptChars(view: PiSystemPromptView): number | null {
  if (view.kind !== "prompt") return null
  return view.truncated ? view.chars : Array.from(view.text).length
}

/* ---------------- Tools (get_active_tools / get_all_tools / set_active_tools, G16) ---------------- */

export function toolNamesOf(data: unknown): string[] {
  if (!isRecord(data) || !Array.isArray(data.tools)) return []
  return data.tools.flatMap((item) => {
    if (typeof item === "string" && item) return [item]
    if (isRecord(item) && typeof item.name === "string" && item.name) return [item.name]
    return []
  })
}

export function toolDetailsOf(data: unknown): { name: string; description?: string }[] {
  if (!isRecord(data) || !Array.isArray(data.tools)) return []
  return data.tools.flatMap((item) => {
    if (typeof item === "string" && item) return [{ name: item }]
    if (!isRecord(item) || typeof item.name !== "string" || !item.name) return []
    const description = typeof item.description === "string" ? item.description.replace(/\s+/g, " ").slice(0, 120) : undefined
    return [description ? { name: item.name, description } : { name: item.name }]
  })
}

/** Full list + active tools: append active tools missing from the full list; `fallback` = full list unavailable, showing active only. */
export function toolRowsOf(active: unknown, all: unknown): { rows: { name: string; description?: string }[]; enabled: string[]; fallback: boolean } {
  const enabled = toolNamesOf(active)
  const full = toolDetailsOf(all)
  const rows = [...full]
  for (const name of enabled) if (!rows.some((row) => row.name === name)) rows.push({ name })
  return { rows, enabled, fallback: rows.length > 0 && full.length === 0 }
}

export function sameToolSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((name) => set.has(name))
}

/* ---------------- Fork (get_fork_messages, G08) ---------------- */

export function forkMessagesOf(data: unknown): { id: string; text: string }[] {
  const messages = isRecord(data) && Array.isArray(data.messages) ? data.messages : []
  return messages.flatMap((item) =>
    isRecord(item) && typeof item.entryId === "string" ? [{ id: item.entryId, text: String(item.text || t("User messages")).replace(/\s+/g, " ").slice(0, 80) }] : [],
  )
}

/* ---------------- Live session export ---------------- */

/** Single export size limit (extension enforces 512KB; errors instead of exporting half a file). */
export const EXPORT_MAX_BYTES = 512 * 1024

export function exportViewOf(data: unknown): { text: string; truncated: boolean; chars: number | null; bytes: number | null } {
  const rec = isRecord(data) ? data : {}
  return { text: typeof rec.text === "string" ? rec.text : "", truncated: rec.truncated === true, chars: num(rec.chars), bytes: num(rec.bytes) }
}

export function fileBaseName(filePath: string): string {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "session"
}

/** "512 KB" / "1.2 MB" / "800 B" (mirrors dialogs.tsx formatBytesLabel). */
export function bytesLabel(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

/* ---------------- Host Settings / Inspect (profile.read etc., G14 / G18) ---------------- */

/** Full JSON text (<= 200k chars; truncated and flagged beyond that). */
export function jsonTextOf(value: unknown): { text: string; clipped: boolean } {
  let text = ""
  try {
    text = JSON.stringify(value, null, 2) ?? "null"
  } catch {
    text = String(value)
  }
  if (text.length > 200_000) return { text: text.slice(0, 200_000), clipped: true }
  return { text, clipped: false }
}

/** Settings object inside `profile.read` response (`{ settings }` or the object directly). */
export function settingsOf(data: unknown): unknown {
  return isRecord(data) && "settings" in data ? data.settings : data
}

/** Inspector output is a projection of the live room. Configuration
 * values, extension paths and raw server errors never enter the viewer. */
export function mcpRuntimeOf(value: unknown, roomId: string) {
  const name = (item: unknown): item is string => typeof item === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(item)
  if (!isRecord(value) || value.sessionId !== roomId || typeof value.available !== "boolean" ||
      typeof value.truncated !== "boolean" || !Array.isArray(value.registrations) || !Array.isArray(value.namespaces)) return null
  const namespaces = value.namespaces.slice(0, 100).flatMap(row =>
    isRecord(row) && name(row.name) && typeof row.toolCount === "number" && Number.isSafeInteger(row.toolCount) && row.toolCount >= 0
      ? [{ name: row.name, toolCount: row.toolCount }] : [])
  const registrations = value.registrations.slice(0, 100).filter(name)
  return {
    sessionId: roomId, available: value.available,
    projectTrusted: typeof value.projectTrusted === "boolean" ? value.projectTrusted : null,
    namespaces, registrations,
    truncated: value.truncated || namespaces.length !== value.namespaces.length || registrations.length !== value.registrations.length,
  }
}

/** Tab definitions for inspecting host info (mirrors INSPECT in dialogs.tsx). */
export const INSPECT_PAGES: readonly { id: string; label: string; command: string; args?: Record<string, unknown> }[] = [
  { id: "tools", label: t("Full tool list"), command: "get_all_tools" },
  { id: "mcp", label: "MCP", command: "get_mcp_runtime" },
  { id: "scoped", label: t("Model scope"), command: "get_scoped_models" },
  { id: "routing", label: t("Virtual routing"), command: "get_routing" },
  { id: "flags", label: t("Extension flags"), command: "get_flags", args: { names: [] } },
  { id: "children", label: t("Session tree children"), command: "get_children" },
  { id: "labels", label: t("Bookmarks"), command: "get_labels" },
  { id: "git", label: t("Git branches"), command: "get_git_branch" },
  { id: "projection", label: t("Context seen by the model"), command: "get_projection" },
]

/* ---------------- Session Tree (get_tree, G10) ---------------- */

export const TREE_FILTER_OPTIONS: readonly { value: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; label: string }[] = [
  { value: "default", label: t("Default") },
  { value: "no-tools", label: t("No tools") },
  { value: "user-only", label: t("User only") },
  { value: "labeled-only", label: t("Bookmarks only") },
  { value: "all", label: t("All") },
]

/** `tree` / `leafId` from `get_tree` response. */
export function treeDataOf(data: unknown): { tree: unknown; leafId: string } {
  const rec = isRecord(data) ? data : {}
  return { tree: rec.tree ?? [], leafId: rec.leafId != null ? String(rec.leafId) : "" }
}

/** `navigate_tree` response -> one-line receipt message. */
export function treeJumpNotice(data: unknown, summarize: boolean): string {
  const summarized = isRecord(data) && data.summary === true
  const noop = isRecord(data) && data.noop === true
  if (summarized) return t("Summarized the branch you left and jumped to the selected node")
  if (noop) return summarize ? t("Already at the current leaf; no summary needed") : t("Jumped to the selected node")
  return summarize ? t("Jumped to the selected node (no branch needed summarizing)") : t("Jumped to the selected node")
}
