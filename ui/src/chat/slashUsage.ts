/**
 * P3-5 slash "Frequent" usage counter: stores only commandName -> { count, at } in localStorage.
 *
 * Privacy and size rules (ROUND3-PLAN R3-4):
 *  - The API accepts only command names with **no argument parameter** -- args like `/name` values or `/follow`
 *    queued text structurally cannot enter storage rather than relying on caller filtering;
 *  - Command names normalize to "no leading slash, lowercase, no whitespace": strings containing whitespace are rejected,
 *    so accidentally passing a full draft line records nothing and never persists argument fragments;
 *  - Entry cap + LRU eviction prevents unbounded storage growth over time.
 *
 * Storage I/O follows drafts.ts safe wrappers: swallow all exceptions and degrade silently in private mode / quota full /
 * disabled storage (Frequent group disappears; rest of menu is unaffected).
 */

export type SlashUsageEntry = { count: number; at: number }
export type SlashUsageTable = Record<string, SlashUsageEntry>

export const SLASH_USAGE_STORAGE_KEY = "pi_remote_slash_usage_v1"
/** Same-tab broadcast event for counter updates (mirrors prefs "pi-style"): `storage` events only fire across tabs,
 * so multiple composer instances in the same tab re-read counts via this event (round 3 review B-4). */
export const SLASH_USAGE_EVENT = "pi-slash-usage"
/** Maximum command names retained in the counter table; oldest `at` entries are evicted. */
export const SLASH_USAGE_MAX_ENTRIES = 64
/** Maximum entries shown in the "Frequent" section (about one screen; other commands stay in lower sections). */
export const SLASH_FREQUENT_LIMIT = 5

/** Normalize command name: strip leading slash, trim, lowercase. Whitespace / empty / non-string -> "" (not recorded). */
export function normalizeSlashName(name: unknown): string {
  if (typeof name !== "string") return ""
  const clean = name.trim().replace(/^\/+/, "").toLowerCase()
  if (!clean || /\s/.test(clean)) return ""
  return clean
}

/** Defensively parse raw stored value: drop malformed entries individually so dirty data never poisons the table. */
export function parseSlashUsage(raw: string | null): SlashUsageTable {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const table: SlashUsageTable = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const name = normalizeSlashName(key)
    if (!name || name !== key) continue
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    const count = typeof rec.count === "number" && Number.isFinite(rec.count) ? Math.floor(rec.count) : 0
    const at = typeof rec.at === "number" && Number.isFinite(rec.at) ? rec.at : 0
    if (count <= 0) continue
    table[name] = { count, at }
  }
  return table
}

export function serializeSlashUsage(table: SlashUsageTable): string {
  return JSON.stringify(table)
}

/** Record one use: returns a new map without mutating input. Invalid name -> unchanged map. Evicts smallest `at` above cap. */
export function recordSlashUsage(table: SlashUsageTable, name: unknown, now: number): SlashUsageTable {
  const key = normalizeSlashName(name)
  if (!key) return table
  const next: SlashUsageTable = { ...table }
  const prev = next[key]
  next[key] = { count: (prev ? prev.count : 0) + 1, at: now }
  const keys = Object.keys(next)
  if (keys.length > SLASH_USAGE_MAX_ENTRIES) {
    keys
      .sort((a, b) => (next[a]!.at - next[b]!.at) || (next[a]!.count - next[b]!.count))
      .slice(0, keys.length - SLASH_USAGE_MAX_ENTRIES)
      .forEach((victim) => delete next[victim])
  }
  return next
}

/** Sort for Frequent group: count desc, then most recent `at` desc, then name asc for determinism. */
export function frequentSlashNames(table: SlashUsageTable, limit: number = SLASH_FREQUENT_LIMIT): string[] {
  return Object.entries(table)
    .sort(([nameA, a], [nameB, b]) => b.count - a.count || b.at - a.at || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0))
    .slice(0, Math.max(0, limit))
    .map(([name]) => name)
}

export type SlashUsageStore = {
  get(key: string): string | null
  set(key: string, value: string): boolean
  remove(key: string): void
}

function browserStore(): SlashUsageStore {
  return {
    get(key) {
      try {
        return window.localStorage.getItem(key)
      } catch {
        return null
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(key, value)
        return true
      } catch {
        return false
      }
    },
    remove(key) {
      try {
        window.localStorage.removeItem(key)
      } catch {}
    },
  }
}

let defaultStore: SlashUsageStore | null = null
function store(): SlashUsageStore {
  if (!defaultStore) defaultStore = browserStore()
  return defaultStore
}

export function loadSlashUsage(from: SlashUsageStore = store()): SlashUsageTable {
  try {
    return parseSlashUsage(from.get(SLASH_USAGE_STORAGE_KEY))
  } catch {
    return {}
  }
}

export function saveSlashUsage(table: SlashUsageTable, to: SlashUsageStore = store()): void {
  try {
    to.set(SLASH_USAGE_STORAGE_KEY, serializeSlashUsage(table))
  } catch {
    /* Keep in memory only when storage is unavailable */
  }
}

/** Broadcast update after recording so other composer instances in the same tab re-read (`storage` handles cross-tab). */
function announceSlashUsageChanged() {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SLASH_USAGE_EVENT))
  } catch {
    /* Broadcast failure must not affect recording */
  }
}

/**
 * Single entry point at the execution-success receipt site: read -> record -> save -> broadcast, returning the updated map for immediate UI refresh.
 * Accepts command name only -- arguments can never be passed in.
 */
export function noteSlashCommandUsed(name: unknown, from: SlashUsageStore = store(), now: number = Date.now()): SlashUsageTable {
  const next = recordSlashUsage(loadSlashUsage(from), name, now)
  saveSlashUsage(next, from)
  announceSlashUsageChanged()
  return next
}
