/**
 * Human-readable display model for tool cards (pure functions, no React/DOM).
 *
 * Data discipline: only consumes fields that genuinely exist in the data layer.
 *   - Maps the four existing states preparing / running / succeeded / failed 1:1, never fabricating
 *     queued / waiting_approval / denied / cancelled;
 *   - Shows exitCode / stderr only when actually present on the message; leaves empty otherwise;
 *   - Never treats incomplete streamed JSON args as a summary.
 */

import { t, tpl } from "../i18n/index.ts"
export type ToolDisplayState = "preparing" | "running" | "succeeded" | "failed"

export type ToolLike = {
  name: string
  state?: string
  input?: Record<string, unknown>
  argsText?: string
  outputText?: string
  errorText?: string
  exitCode?: number
  stderr?: string
  /** Only present on tools declaring tasks in config: task list hoisted from details (populated by transcript). */
  tasks?: readonly { status: string }[]
}

export type ToolKind = "bash" | "read" | "write" | "edit" | "search" | "list" | "fetch" | "other"

export type ToolHeadline = {
  /** Verb; null on fallback, displaying the raw tool name directly as object. */
  verb: string | null
  object: string
  /** Raw-name fallback (unknown tool): object rendered in monospace + tertiary. */
  fallback: boolean
  /** Muted state (preparing): object rendered in tertiary so it doesn't compete with running/failed signals. */
  muted: boolean
}

const VERBS: Record<Exclude<ToolKind, "other">, string> = {
  bash: t("Run"),
  read: t("Read"),
  write: t("Write"),
  edit: t("Edit"),
  search: t("Search"),
  list: t("List"),
  fetch: t("Capture"),
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "target"] as const
const PATTERN_KEYS = ["pattern", "query", "regex", "search"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function stringField(input: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!input) return undefined
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

/** Input params: prefer structured input; only parse argsText if complete JSON, never summarizing partial JSON. */
export function toolInputOf(tool: ToolLike): Record<string, unknown> | undefined {
  if (tool.input && Object.keys(tool.input).length) return tool.input
  const text = (tool.argsText || "").trim()
  if (!text) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function toolKind(name: string): ToolKind {
  const value = (name || "").toLowerCase()
  // MCP tool names use server__tool format; don't misclassify by trailing list/read words.
  if (/^mcp[_:]/.test(value)) return "other"
  if (/bash|shell|terminal|exec|command|\brun\b|powershell/.test(value)) return "bash"
  if (/write|create|save|append|mkdir|touch/.test(value)) return "write"
  if (/edit|patch|apply|replace|update|insert/.test(value)) return "edit"
  if (/read|view|\bcat\b|open_file|openfile/.test(value)) return "read"
  if (/grep|search|glob|find|query|\brg\b/.test(value)) return "search"
  if (/\bls\b|list|dir|entries/.test(value)) return "list"
  if (/fetch|http|web|url|browser|curl|download/.test(value)) return "fetch"
  return "other"
}

/** First line of command: whitespace collapsed, capped at 96 chars. */
export function commandSummary(value: string): string {
  return value.replace(/\r\n?/g, "\n").split("\n")[0].replace(/\s+/g, " ").trim().slice(0, 96)
}

/** Middle-truncated path: first two segments + last segment (full filename kept). */
export function pathSummary(value: string): string {
  const cleaned = value.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  const parts = cleaned.split("/").filter(Boolean)
  if (parts.length <= 3) return cleaned
  return `${parts.slice(0, 2).join("/")}/…/${parts[parts.length - 1]}`
}

/** Directory: keep readable trailing segment with trailing `/`. */
export function directorySummary(value: string): string {
  const cleaned = value.trim().replace(/\\/g, "/")
  if (!cleaned) return ""
  const parts = cleaned.split("/").filter(Boolean)
  const shown = parts.length > 2 ? `${parts[0]}/…/${parts[parts.length - 1]}` : parts.join("/")
  return shown ? `${shown}/` : "./"
}

/** URL host + first path segment, e.g. example.com/docs. */
export function urlSummary(value: string): string {
  const text = value.trim()
  try {
    const url = new URL(text)
    const first = url.pathname.split("/").filter(Boolean)[0]
    return first ? `${url.host}/${first}` : url.host
  } catch {
    return text.slice(0, 96)
  }
}

function objectOf(kind: ToolKind, input: Record<string, unknown> | undefined, name: string): string {
  if (!input) return kind === "other" ? name : ""
  if (kind === "bash") {
    const command = input.command ?? input.cmd ?? input.script
    return typeof command === "string" ? commandSummary(command) : ""
  }
  if (kind === "read" || kind === "write" || kind === "edit") {
    const path = stringField(input, PATH_KEYS)
    return path ? pathSummary(path) : ""
  }
  if (kind === "search") {
    const pattern = stringField(input, PATTERN_KEYS)
    if (!pattern) return ""
    const scope = stringField(input, ["glob", "include", "file", "path"])
    return scope ? `"${pattern}" · ${scope}` : `"${pattern}"`
  }
  if (kind === "list") {
    const path = stringField(input, [...PATH_KEYS, "dir", "directory"])
    return path ? directorySummary(path) : "."
  }
  if (kind === "fetch") {
    const url = stringField(input, ["url", "href", "endpoint"])
    return url ? urlSummary(url) : ""
  }
  return name
}

/**
 * Header "verb + object" grammar. Shows "Preparing parameters..." before args arrive (preparing without input);
 * falls back to raw tool name (mono 500 tertiary, also in title) when category is unknown.
 */
export function toolHeadline(tool: ToolLike, display: ToolDisplayState = "preparing"): ToolHeadline {
  const input = toolInputOf(tool)
  if (!input && display === "preparing") {
    return { verb: null, object: t("Preparing parameters…"), fallback: false, muted: true }
  }
  const kind = toolKind(tool.name)
  const verb = kind === "other" ? null : VERBS[kind]
  const object = objectOf(kind, input, tool.name)
  if (!verb || !object) {
    return { verb: null, object: tool.name, fallback: true, muted: false }
  }
  return { verb, object, fallback: false, muted: false }
}

export type OutputScale = {
  lines: number
  bytes: number
  size: string
}

/** Counts raw data text only: line count excludes trailing newline, size is UTF-8 bytes. */
export function outputScale(text: string): OutputScale {
  const normalized = (text || "").replace(/\r\n?/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  const lines = trimmed ? trimmed.split("\n").length : 0
  const bytes = new TextEncoder().encode(normalized).length
  const size = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`
  return { lines, bytes, size }
}

export type DiffCounts = { additions: number; deletions: number }

/** U-3: tool elapsed and usage duration share m:ss format; positive sub-second rounds up to 0:01 instead of 0:00. */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00"
  const seconds = ms < 1000 ? 1 : Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

/** U-3: compact token count, 1_000 -> 1k, 3_200 -> 3.2k, 12_345 -> 12.3k. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ""
  if (value < 1000) return String(Math.round(value))
  const k = value / 1000
  const digits = k >= 100 ? 0 : 1
  return `${Number(k.toFixed(digits))}k`
}

type SearchHits = { hits: number; files: number }

/** Count hits from real grep/find output; returns null if format doesn't match (falls back to output scale). */
export function searchHitsOf(text: string): SearchHits | null {
  const files = new Set<string>()
  let hits = 0
  for (const line of (text || "").split("\n")) {
    const match = /^(.+?):(\d+)(?::|$)/.exec(line)
    if (!match) continue
    hits += 1
    files.add(match[1])
  }
  return hits > 0 ? { hits, files: files.size } : null
}

/**
 * Collapsed result summary. Called only when succeeded/failed and collapsed; uses output scale without structured data,
 * "No output" for empty output, and null for denied/cancelled/running (never fabricated).
 */
export function toolResultDigest(
  tool: ToolLike,
  display: ToolDisplayState,
  diff?: DiffCounts | null,
): string | null {
  if (display !== "succeeded" && display !== "failed") return null
  const text = tool.outputText || (display === "failed" ? tool.errorText || "" : "")
  const scale = outputScale(text)
  const exit = typeof tool.exitCode === "number" ? tool.exitCode : null
  const hasStderr = !!tool.stderr?.trim()

  if (display === "failed") {
    if (exit !== null) return scale.lines ? tpl`Exited ${exit} · ${scale.lines} lines` : tpl`Exited ${exit}`
    return scale.lines ? tpl`${scale.lines} lines` : null
  }

  if (tool.tasks && tool.tasks.length) {
    const done = tool.tasks.filter((task) => task.status === "completed").length
    return tpl`Manifest ${done}/${tool.tasks.length}`
  }
  const kind = toolKind(tool.name)
  if ((kind === "edit" || kind === "write") && diff) {
    return `+${diff.additions} −${diff.deletions}`
  }
  if (kind === "search") {
    const hits = searchHitsOf(text)
    if (hits) return tpl`${hits.hits} locations · ${hits.files} files`
  }
  if (kind === "bash") {
    const code = exit !== null && (exit !== 0 || hasStderr) ? tpl`Exited ${exit}` : ""
    const scaleText = scale.lines ? tpl`${scale.lines} lines · ${scale.size}` : t("No output")
    return code ? `${code} · ${scaleText}` : scaleText
  }
  if (!scale.lines) return t("No output")
  if (kind === "read") return tpl`${scale.lines} lines`
  return tpl`${scale.lines} lines · ${scale.size}`
}

/** Output split into lines: keeps blank lines, drops the single trailing newline. */
export function outputLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  return lines
}

/** Fold threshold: >10 lines or >6000 chars (either triggers folding). */
export function outputNeedsFold(text: string): boolean {
  return outputLines(text).length > 10 || (text || "").length > 6000
}

/** Per-line stderr marking: only marks when data layer provides stderr; never guesses on merged output. */
export function stderrLineSet(stderr: string | undefined): Set<string> {
  return new Set(stderr ? outputLines(stderr) : [])
}

export function languageForPath(path: string | undefined): string {
  if (!path) return "plaintext"
  const match = /\.([A-Za-z0-9]+)$/.exec(path)
  const ext = match?.[1]?.toLowerCase() || ""
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    css: "css",
    scss: "scss",
    less: "less",
    html: "html",
    md: "markdown",
    markdown: "markdown",
    py: "python",
    rb: "ruby",
    go: "go",
    rs: "rust",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
    sql: "sql",
    xml: "xml",
    svg: "xml",
  }
  return map[ext] || "plaintext"
}
