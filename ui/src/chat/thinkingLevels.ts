/** Parsing and display names for thinking levels. Only trust levels actually returned by pi; no hardcoded tier table. */

const DISPLAY: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

/** Return shape of get_available_thinking_levels: { levels: string[] } or { levels: {id|name|level}[] }. */
export function parseThinkingLevels(data: unknown): string[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return []
  const levels = (data as { levels?: unknown }).levels
  if (!Array.isArray(levels)) return []
  const out: string[] = []
  for (const item of levels) {
    let name = ""
    if (typeof item === "string") {
      name = item
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const row = item as Record<string, unknown>
      name = typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : typeof row.level === "string" ? row.level : ""
    }
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** Normalize display name; return unknown values verbatim without guessing tiers. */
export function thinkingLevelLabel(level: string): string {
  return DISPLAY[level.trim().toLowerCase()] ?? level
}

/** Current value must exist in available levels, otherwise return null (do not fabricate). Return the raw entry for sending. */
export function currentThinkingLevel(levels: string[], current: string): string | null {
  if (!current) return null
  const key = current.trim().toLowerCase()
  return levels.find((level) => level.trim().toLowerCase() === key) ?? null
}
