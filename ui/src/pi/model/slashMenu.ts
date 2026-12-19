/**
 * Slash menu grouping (plan section 7.3 slash-menu, P5.5 lane c). Pure functions, directly loadable by node --test.
 * Grouping follows chat/slashParse.ts groupSlashBrowse (frequent by local count, built-ins take name priority, resource commands grouped separately),
 * titled "Common / Built-in / Local resources" per design (legacy UI had untitled built-in group and called resources "Resource commands").
 * Resource row desc matches chat/slash.tsx resourceRow: [Execute | Not executable, source, desc].join(" · ").
 */
import { groupSlashBrowse, resourceSourceLabel, type ResourceCommand } from "../../chat/slashParse.ts"
import { t } from "../../i18n/index.ts"

/** One menu row (matches SlashRow in components/pi/composer) */
export type PiSlashRow = { key: string; name: string; desc: string }
export type PiSlashGroup = { title: string; rows: PiSlashRow[] }

/**
 * Built-in commands whose description changes in the new UI (different behavior): /commands opens the command palette (G01) instead of legacy command center.
 * Others keep COMMANDS text verbatim.
 */
export const PI_SLASH_DESC_OVERRIDE: Readonly<Record<string, string>> = { commands: t("Open command palette") }

export const PI_SLASH_GROUP_FREQUENT = t("Common")
export const PI_SLASH_GROUP_BUILTIN = t("Built-in")
export const PI_SLASH_GROUP_RESOURCES = t("Local resources")

/** Built-in commands (COMMANDS from chat/slash.tsx) -> menu rows; keeps key / name / desc only */
export function slashBuiltinRows(commands: readonly { key: string; name: string; desc: string }[]): PiSlashRow[] {
  return commands.map((c) => ({ key: c.key, name: c.name, desc: PI_SLASH_DESC_OVERRIDE[c.key] ?? c.desc }))
}

/** One resource command from get_commands -> menu row (key prefixed with resource: to locate on execute) */
export function slashResourceRow(command: ResourceCommand): PiSlashRow {
  const action = command.executable ? t("Execute") : t("Not executable")
  const desc = [action, resourceSourceLabel(command.source), command.description].filter(Boolean).join(" · ")
  return { key: `resource:${command.name}`, name: `/${command.name}`, desc }
}

/**
 * Three browse groups for empty query (empty groups omitted). usageOrder comes from slashUsage.frequentSlashNames (sorted by count / recency);
 * "Common" group is omitted when no local counts exist.
 */
export function slashBrowseGroupsOf(
  builtins: readonly PiSlashRow[],
  resources: readonly ResourceCommand[],
  usageOrder: readonly string[],
  frequentLimit = 5,
): PiSlashGroup[] {
  const groups = groupSlashBrowse(builtins, resources.map(slashResourceRow), usageOrder, frequentLimit)
  return groups.map((g) => ({
    title: g.title === null ? PI_SLASH_GROUP_BUILTIN : g.title === t("Common") ? PI_SLASH_GROUP_FREQUENT : PI_SLASH_GROUP_RESOURCES,
    rows: g.rows,
  }))
}

/** Matched resource command (key = "resource:<name>"); returns null for non-resource rows */
export function slashResourceOf(resources: readonly ResourceCommand[], key: string): ResourceCommand | null {
  if (!key.startsWith("resource:")) return null
  const name = key.slice("resource:".length)
  return resources.find((r) => r.name === name) ?? null
}
