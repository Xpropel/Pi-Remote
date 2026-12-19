/**
 * Settings > Extensions - pure data layer (no React / no DOM, directly loadable by node --test).
 *
 * Data sources (design appendix A):
 *   get_commands     -> skills / prompt templates list (source field distinguishes origin; sourceInfo is official pi metadata)
 *   get_mcp_servers  -> MCP list (name / transport / exposure / enabled / connected / toolCount / error)
 *   get_settings     -> master toggle for skill slash commands (enableSkillCommands; readable, writes need bridge)
 *
 * Lenient input, strict output: drop bad entries, apply safe defaults for missing fields, never report unread values as read.
 */

import { t } from "../../../i18n/index.ts"
type Obj = Record<string, unknown>

function obj(value: unknown): Obj | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/* ------------------------------------------------------------------ */
/* get_commands                                                        */
/* ------------------------------------------------------------------ */

export interface HostCommand {
  /** Registered pi name (skills often carry skill: prefix; templates use filename). */
  name: string
  description: string
  /** extension / prompt / skill / other; lowercase. */
  source: string
  /** disable-model-invocation from skill frontmatter. */
  manualOnly: boolean
  /** Source file path provided by pi (sourceInfo.path). */
  sourcePath?: string
}

const MANUAL_KEYS = [
  "manualOnly",
  "disableModelInvocation",
  "disable-model-invocation",
  "disableModel",
  "disable-model",
] as const

function manualFlag(record: Obj | null): boolean {
  if (!record) return false
  for (const key of MANUAL_KEYS) {
    if (record[key] === true || record[key] === "true") return true
  }
  return false
}

/** sourceInfo is official pi metadata; field names aren't locked in protocol, so check top-level, sourceInfo, and frontmatter. */
function manualOnlyOf(raw: Obj): boolean {
  if (manualFlag(raw)) return true
  const info = obj(raw.sourceInfo)
  if (manualFlag(info)) return true
  return manualFlag(obj(info?.frontmatter))
}

/** Any get_commands response -> non-builtin resource commands (deduped, malformed rows dropped). */
export function hostCommandsOf(data: unknown): HostCommand[] {
  const record = obj(data)
  const raw = Array.isArray(record?.commands) ? (record.commands as unknown[]) : []
  const seen = new Set<string>()
  const out: HostCommand[] = []
  for (const item of raw) {
    const rec = obj(item)
    if (!rec) continue
    const name = text(rec.name).replace(/^\/+/, "")
    if (!name || /\s/.test(name)) continue
    const source = text(rec.source).toLowerCase()
    const kind = text(rec.kind).toLowerCase()
    // Built-in commands don't belong in the resource list; hide even if older/newer pi mixes them in.
    if (source === "builtin" || kind === "builtin") continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const info = obj(rec.sourceInfo)
    const sourcePath = text(info?.path) || text(rec.path)
    out.push({
      name,
      description: text(rec.description),
      source,
      manualOnly: manualOnlyOf(rec),
      ...(sourcePath ? { sourcePath } : {}),
    })
  }
  return out
}

export function skillsOf(commands: readonly HostCommand[]): HostCommand[] {
  return commands.filter((command) => command.source === "skill")
}

export function promptsOf(commands: readonly HostCommand[]): HostCommand[] {
  return commands.filter((command) => command.source === "prompt")
}

/** Skill display name: `skill:code-review` -> `code-review`; unchanged without prefix. */
export function skillDisplayNameOf(name: string): string {
  return name.replace(/^\/+/, "").replace(/^skill:/i, "") || name
}

/** Prompt template display name: filename is command name, normalized with a single leading `/`. */
export function promptDisplayNameOf(name: string): string {
  return `/${name.replace(/^\/+/, "")}`
}

/** enableSkillCommands from get_settings; keeps design default (true) when unreadable. */
export function skillCommandsEnabledOf(data: unknown): boolean {
  const record = obj(data)
  const settings = obj(record?.settings) ?? record
  const value = settings?.enableSkillCommands
  return typeof value === "boolean" ? value : true
}

/* ------------------------------------------------------------------ */
/* get_mcp_servers                                                     */
/* ------------------------------------------------------------------ */

export interface McpServerRow {
  name: string
  transport: string
  /** pi exposure mode: direct / callable / codemode / search etc. */
  exposure: string
  enabled: boolean
  connected: boolean
  toolCount: number | null
  error: string
  command?: string
  args?: string[]
  url?: string
  hasUrlQuery?: boolean
  description?: string
  timeout?: number
  envKeys?: string[]
  headerKeys?: string[]
}

/** Any get_mcp_servers response -> renderable list. Never fabricates missing fields. */
export function mcpServersOf(data: unknown): McpServerRow[] {
  const record = obj(data)
  const raw = Array.isArray(data)
    ? data
    : Array.isArray(record?.servers)
      ? (record.servers as unknown[])
      : []
  const out: McpServerRow[] = []
  for (const item of raw) {
    const rec = obj(item)
    if (!rec) continue
    const name = text(rec.name) || text(rec.id)
    if (!name) continue
    const toolCount = typeof rec.toolCount === "number" && Number.isFinite(rec.toolCount) ? Math.max(0, Math.round(rec.toolCount)) : null
    const row: McpServerRow = {
      name,
      transport: text(rec.transport),
      exposure: text(rec.exposure).toLowerCase(),
      enabled: rec.enabled === true,
      connected: rec.connected === true,
      toolCount,
      error: text(rec.error),
    }
    const command = text(rec.command)
    if (command) row.command = command
    if (Array.isArray(rec.args)) row.args = rec.args.filter((x): x is string => typeof x === "string")
    const url = text(rec.url)
    if (url) row.url = url
    if (rec.hasUrlQuery === true) row.hasUrlQuery = true
    const description = text(rec.description)
    if (description) row.description = description
    if (typeof rec.timeout === "number" && Number.isFinite(rec.timeout)) row.timeout = rec.timeout
    if (Array.isArray(rec.envKeys)) row.envKeys = rec.envKeys.filter((x): x is string => typeof x === "string")
    if (Array.isArray(rec.headerKeys)) row.headerKeys = rec.headerKeys.filter((x): x is string => typeof x === "string")
    out.push(row)
  }
  return out
}

/** Tool exposure mode -> display label. direct = tools available directly; all others find on demand. */
export function mcpExposureTextOf(exposure: string): string {
  return exposure === "direct" ? t("Tools available directly") : t("Find tools on demand")
}

/** Single-line status copy: `Connected · Tools available directly`. */
export function mcpStatusTextOf(server: McpServerRow): string {
  return `${server.connected ? t("Connected") : t("Not connected")} · ${mcpExposureTextOf(server.exposure)}`
}

export function mcpToneOf(server: McpServerRow): "online" | "offline" {
  return server.connected ? "online" : "offline"
}

/** Parse MCP server startup arg string; supports single/double quotes and backslash escapes. */
export function splitCommandArgs(raw: string): string[] {
  const out: string[] = []
  let current = ""
  let quote: '"' | "'" | null = null
  let hasToken = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1]
        i += 1
        hasToken = true
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current)
        current = ""
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) out.push(current)
  return out
}

/** Format MCP server startup args array into an editable command-line string. */
export function formatCommandArgs(args?: readonly string[]): string {
  if (!args?.length) return ""
  return args
    .map((arg) => (/[\s"'\\]/.test(arg) || arg === "" ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg))
    .join(" ")
}

/* ------------------------------------------------------------------ */
/* Skill / Prompt / Extension / Pi package add, remove & toggle        */
/* ------------------------------------------------------------------ */

export type ExtensionResourceKind = "skill" | "prompt" | "extension" | "package"

export interface BuiltinExtensionSpec {
  id: string
  target: string
  label: string
  defaultEnabled: boolean
}

export const BUILTIN_EXTENSION_SPECS: readonly BuiltinExtensionSpec[] = [
  { id: "mcp", target: "builtin:mcp", label: t("MCP support"), defaultEnabled: true },
  { id: "codemode", target: "builtin:codemode", label: t("Code mode codemode"), defaultEnabled: true },
  { id: "tool-search", target: "builtin:tool-search", label: t("Tool search"), defaultEnabled: true },
  { id: "llama.cpp", target: "builtin:llama.cpp", label: t("Local model llama.cpp"), defaultEnabled: false },
]

export function stripResourcePrefix(entry: string): { prefix: "" | "+" | "-" | "!"; bare: string } {
  const trimmed = entry.trim()
  if (trimmed.startsWith("+") || trimmed.startsWith("-") || trimmed.startsWith("!")) {
    return { prefix: trimmed[0] as "+" | "-" | "!", bare: trimmed.slice(1).trim() }
  }
  return { prefix: "", bare: trimmed }
}

function resourceTargetMatches(entryBare: string, candidate: string): boolean {
  const cleanEntry = entryBare.trim().toLowerCase()
  const cleanCand = candidate.trim().toLowerCase()
  if (!cleanEntry || !cleanCand) return false
  if (cleanEntry === cleanCand) return true
  if (cleanEntry.endsWith(`/${cleanCand}`) || cleanCand.endsWith(`/${cleanEntry}`)) return true
  return false
}

export function isResourceEnabled(
  entries: readonly string[] | null,
  candidates: readonly string[],
  defaultOn = true,
): boolean {
  const list = entries ?? []
  let result = defaultOn
  for (const raw of list) {
    const { prefix, bare } = stripResourcePrefix(raw)
    if (!candidates.some((cand) => resourceTargetMatches(bare, cand))) continue
    if (prefix === "-" || prefix === "!") result = false
    else result = true
  }
  return result
}

export function toggleResourceEntry(
  entries: readonly string[] | null,
  target: string,
  enabled: boolean,
  defaultOn = true,
  matchCandidates: readonly string[] = [target],
): string[] {
  const list = entries ?? []
  const filtered = list.filter((raw) => {
    const { bare } = stripResourcePrefix(raw)
    return !matchCandidates.some((cand) => resourceTargetMatches(bare, cand))
  })
  if (defaultOn) {
    return enabled ? filtered : [...filtered, `-${target}`]
  }
  return enabled ? [...filtered, `+${target}`] : filtered
}

export function addResourceEntry(entries: readonly string[] | null, rawTarget: string): string[] | null {
  const clean = rawTarget.trim()
  if (!clean) return null
  const { prefix, bare } = stripResourcePrefix(clean)
  if (!bare || /[\r\n]/.test(clean)) return null
  const list = entries ?? []
  const filtered = list.filter((raw) => {
    const existing = stripResourcePrefix(raw)
    return existing.bare.toLowerCase() !== bare.toLowerCase()
  })
  return [...filtered, prefix === "-" || prefix === "!" ? bare : clean]
}

export function removeResourceEntry(
  entries: readonly string[] | null,
  target: string,
  matchCandidates: readonly string[] = [target],
): string[] {
  const list = entries ?? []
  return list.filter((raw) => {
    const { bare } = stripResourcePrefix(raw)
    return !matchCandidates.some((cand) => resourceTargetMatches(bare, cand))
  })
}

export interface CustomResourceRow {
  raw: string
  target: string
  enabled: boolean
}

export function customResourceRowsOf(
  entries: readonly string[] | null,
  excludeTargets: readonly string[] = [],
): CustomResourceRow[] {
  const list = entries ?? []
  const byTarget = new Map<string, CustomResourceRow>()
  for (const raw of list) {
    const { prefix, bare } = stripResourcePrefix(raw)
    if (!bare) continue
    if (bare.toLowerCase().startsWith("builtin:")) continue
    if (excludeTargets.some((ex) => resourceTargetMatches(bare, ex))) continue
    byTarget.set(bare.toLowerCase(), {
      raw,
      target: bare,
      enabled: prefix !== "-" && prefix !== "!",
    })
  }
  return [...byTarget.values()]
}

export type PackageSettingInput =
  | string
  | {
      source: string
      extensions?: string[]
      skills?: string[]
      prompts?: string[]
      themes?: string[]
    }

export interface PackageRow {
  key: string
  index: number
  source: string
  enabled: boolean
}

export function packageRowsOf(entries: readonly PackageSettingInput[] | null): PackageRow[] {
  const list = entries ?? []
  return list
    .map((entry, index) => {
      const rawSource = typeof entry === "string" ? entry : entry.source
      const { prefix, bare } = stripResourcePrefix(rawSource)
      if (!bare) return null
      return {
        key: `${index}:${bare}`,
        index,
        source: bare,
        enabled: prefix !== "-" && prefix !== "!",
      }
    })
    .filter((row): row is PackageRow => row !== null)
}

export function togglePackageEntry(
  entries: readonly PackageSettingInput[] | null,
  index: number,
  enabled: boolean,
): PackageSettingInput[] {
  const list = [...(entries ?? [])]
  const current = list[index]
  if (current === undefined) return list
  const rawSource = typeof current === "string" ? current : current.source
  const { bare } = stripResourcePrefix(rawSource)
  if (!bare) return list
  const nextSource = enabled ? bare : `-${bare}`
  list[index] = typeof current === "string" ? nextSource : { ...current, source: nextSource }
  return list
}

export function addPackageEntry(entries: readonly PackageSettingInput[] | null, rawSource: string): PackageSettingInput[] | null {
  const clean = rawSource.trim()
  if (!clean || /[\r\n]/.test(clean)) return null
  const { bare } = stripResourcePrefix(clean)
  if (!bare) return null
  const list = entries ?? []
  const filtered = list.filter((item) => {
    const src = typeof item === "string" ? item : item.source
    return stripResourcePrefix(src).bare.toLowerCase() !== bare.toLowerCase()
  })
  return [...filtered, bare]
}

export function removePackageEntry(entries: readonly PackageSettingInput[] | null, index: number): PackageSettingInput[] {
  const list = entries ?? []
  return list.filter((_, i) => i !== index)
}
