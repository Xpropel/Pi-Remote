import { t } from "../../../i18n/index.ts"
import { errorCode } from "../../../relay/devices.ts"
import type { McpEditIntent } from "../../../relay/data/computerMcp.ts"
import type { McpChange, McpEdit, McpExposure, McpRow } from "../../../relay/data/contract.generated.ts"

export const exposures = {
  codemode: t("codemode (recommended · on-demand code)"),
  deferred: t("deferred (on-demand search)"),
  direct: t("direct (full injection)"),
  hidden: t("hidden (save config only)"),
} satisfies Record<McpExposure, string>

export type Variable = { key: string; value: string; remove: boolean }
export type McpForm = {
  name: string
  transport: "stdio" | "http"
  enabled: "on" | "off" | "inherit"
  exposure: McpExposure | "inherit"
  timeout: string
  command: string
  url: string
  args: string
  clearArgs: boolean
  description: string
  clearDescription: boolean
  variables: Variable[]
  clearVariables: boolean
}

export function mcpForm(row?: McpRow): McpForm {
  return {
    name: row?.name ?? "", transport: row?.transport === "http" ? "http" : "stdio",
    enabled: row?.enabled ? "on" : "off", exposure: row?.exposure ?? "codemode",
    timeout: row?.timeout?.toString() ?? "", command: "", url: "", args: "", clearArgs: false,
    description: "", clearDescription: false, variables: [], clearVariables: false,
  }
}

export const inheritsSettings = (row?: McpRow) => row?.source === "inherited" || row?.source === "override"

export function editsProcess(change: McpEditIntent, row?: McpRow): boolean {
  if (change.kind === "remove") return false
  if (change.kind === "settings") return row?.transport === "stdio" && change.patch.enabled === true
  return change.transport === "stdio" && (change.kind === "create" || change.enabled === true ||
    change.command !== undefined || change.args !== undefined || change.env !== undefined)
}

export function mcpError(error: unknown, process = false): string {
  switch (errorCode(error)) {
    case "revision_conflict":
    case "stale_cursor":
    case "not_found": return t("The saved MCP servers changed. Review the latest list.")
    case "result_unknown":
    case "already_applied": return t("The computer may have saved this change. Check the refreshed list before trying again.")
    case "name_conflict": return t("Choose a different name. Dashes and underscores count as the same character.")
    case "access_changed":
    case "session_switched":
    case "cwd_not_allowed": return t("Session access changed. Review the list and try again.")
    case "device_offline":
    case "no_device":
    case "offline": return t("Device must be online")
    case "crypto_required":
    case "key_mismatch": return t("Private settings require a matching content key on both devices.")
    case "admin_required": return t("Admin access is required to change computer settings.")
    case "credential_locked": return t("Remove existing credentials on the computer before changing this connection.")
    case "payload_too_large": return t("This change is too large.")
    case "unsupported": return process
      ? t("This computer or relay restricts remote commands. Check the remote command settings.")
      : t("Review this configuration on the computer.")
    case "fs_denied": return t("Review this configuration on the computer.")
    case "busy": return t("Request in progress")
    case "bad_args": return t("Check the MCP server settings.")
    default: return t("Could not verify the MCP configuration. Check the computer and try again.")
  }
}

function mapPatch(form: McpForm) {
  if (form.clearVariables) return null
  if (!form.variables.length) return
  const seen = new Set<string>()
  const pairs: [string, string | null][] = []
  for (const { key, value, remove } of form.variables) {
    const http = form.transport === "http"
    const normalized = http ? key.toLowerCase() : key
    if (key.length > 120 || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) ||
        ["constructor", "prototype", "__proto__"].includes(normalized) || seen.has(normalized)) {
      throw new Error(t("Enter a unique name for each variable or header."))
    }
    if (!remove && (value.length > 2000 || /[\p{Cc}$]/u.test(value) || value.trimStart().startsWith("!"))) {
      throw new Error(t("Enter literal values without commands, environment references or line breaks."))
    }
    seen.add(normalized)
    pairs.push([key, remove ? null : value])
  }
  if (pairs.length > 64) throw new Error(t("Use at most 64 entries."))
  return Object.fromEntries(pairs)
}

function httpUrl(raw: string, headers: boolean): string {
  let parsed
  try { parsed = new URL(raw) } catch { throw new Error(t("Enter a valid HTTP or HTTPS address.")) }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || /\p{Cc}/u.test(raw)) {
    throw new Error(t("Enter a valid HTTP or HTTPS address."))
  }
  if (headers && parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
    throw new Error(t("Use HTTPS for remote addresses with private headers."))
  }
  return raw
}

/** Keep unedited values entirely on the computer. Public edits are built
 * solely from these three fields. Secret input never enters that document. */
export function mcpIntent(form: McpForm, row?: McpRow): McpEditIntent {
  if (row && !row.editable) throw new Error(t("Review this configuration on the computer."))
  const inherited = inheritsSettings(row)
  const name = form.name.trim()
  if (!/^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{1,120}$/.test(name)) {
    throw new Error(t("Use letters, numbers, dashes or underscores for the server name."))
  }
  const patch: Extract<McpChange, { kind: "settings" }>["patch"] = {}
  const enabled = form.enabled === "inherit" ? null : form.enabled === "on"
  const exposure = form.exposure === "inherit" ? null : form.exposure
  if (!row || enabled !== row.enabled) patch.enabled = enabled
  if (!row || exposure !== row.exposure) patch.exposure = exposure
  if (form.timeout !== (row?.timeout?.toString() ?? "")) {
    const timeout = form.timeout === "" ? null : Number(form.timeout)
    if (inherited || (timeout !== null && (!/^\d{1,5}$/.test(form.timeout) || timeout < 1 || timeout > 86400))) {
      throw new Error(t("Use a timeout from 1 to 86,400 seconds."))
    }
    patch.timeout = timeout
  }
  const transport = form.transport
  if (row && transport !== row.transport) throw new Error(t("Choose a new server to use another transport."))
  if ((!inherited || !row) && (enabled === null || exposure === null)) throw new Error(t("Check the MCP server settings."))
  const extras: Partial<McpEdit> = {}
  if (row && name !== row.name) extras.newName = name
  if (form.clearDescription) extras.description = null
  else if (form.description.trim()) extras.description = form.description.trim()
  const variables = mapPatch(form)
  if (transport === "stdio") {
    if (!row && !form.command.trim()) throw new Error(t("Startup command is required for stdio transport"))
    if (form.command.trim()) extras.command = form.command.trim()
    if (form.clearArgs) extras.args = []
    else if (form.args) {
      const args = form.args.split(/\r?\n/)
      if (args.length > 64) throw new Error(t("Use at most 64 entries."))
      if (args.some(arg => arg.length > 1000 || /\p{Cc}/u.test(arg))) throw new Error(t("Check the MCP server settings."))
      extras.args = args
    }
    if (variables !== undefined) extras.env = variables
  } else {
    if (!row || form.url.trim()) extras.url = httpUrl(form.url.trim(), !!variables)
    if (variables !== undefined) extras.headers = variables
  }
  if (row && !Object.keys(extras).length) {
    if (!Object.keys(patch).length) throw new Error(t("No changes to save."))
    return { kind: "settings", patch }
  }
  if (inherited) throw new Error(t("Edit inherited connection details in the computer settings."))
  if (row) {
    const retarget = extras.command !== undefined || extras.args !== undefined || extras.url !== undefined
    if ((row.hasManagedAuth && (retarget || extras.newName || extras.headers !== undefined || extras.env !== undefined)) ||
        (retarget && (row.envCount || row.headerCount) && !form.clearVariables)) {
      throw new Error(t("Remove existing credentials on the computer before changing this connection."))
    }
  }
  return { ...patch, ...extras, kind: row ? "edit" : "create", transport }
}
