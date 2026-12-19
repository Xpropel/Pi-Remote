/**
 * P11 sidebar local state persistence (pin/archive/folder collapse; arch-frozen, pure functions, loaded directly by node --test).
 *
 * - Storage key (named by p11-spec §6.4): `pi_remote_pi_sidebar_local`
 * - Isolation (Lead ruling): namespaced by **relay account + device** so switching accounts/devices never leaks; never stores titles/paths/usernames.
 * - Structure: { v:1, scopes: { "<account::device>": { pins:[], archives:[], folders:{groupId:bool}, updatedAt } } }
 * - Width/collapse belong to PiPrefs (device-local, see model/prefs.ts), not this store.
 * - Honest boundary: local memory only; never writes pi/relay or deletes session files; upper layer prefers provider (session-pin) when available, local as fallback.
 */
import { SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "./types.ts"

export const PI_SIDEBAR_LOCAL_STORAGE_KEY = "pi_remote_pi_sidebar_local"
export const PI_SIDEBAR_LOCAL_VERSION = 1
const MAX_KEYS_PER_SCOPE = 2000
const MAX_SCOPES = 64
const MAX_WORKSPACE_NAME_LEN = 80
const MAX_WORKSPACE_NAMES = 500

export interface PiSidebarScopeState {
  pins: string[]
  archives: string[]
  /** Workspace group collapse: groupId -> collapsed */
  folders: Record<string, boolean>
  /** Local custom workspace display name: groupId -> name (written only when non-empty, never sent to remote) */
  workspaceNames?: Record<string, string>
  updatedAt: number
}

export interface PiSidebarLocalState {
  v: typeof PI_SIDEBAR_LOCAL_VERSION
  scopes: Record<string, PiSidebarScopeState>
}

export function emptySidebarLocalState(): PiSidebarLocalState {
  return { v: PI_SIDEBAR_LOCAL_VERSION, scopes: {} }
}

/** account::device namespace; empty values use anonymous/local, encoded to prevent `::` injection. */
export function sidebarStorageScope(accountId: string | undefined | null, deviceId: string | undefined | null): string {
  const account = encodeURIComponent(String(accountId || "").trim() || "anonymous").slice(0, 120)
  const device = encodeURIComponent(String(deviceId || "").trim() || "local").slice(0, 120)
  return `${account}::${device}`
}

/** Width clamp (for PiPrefs migration): invalid/missing -> 272. */
export function clampSidebarWidth(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) return SIDEBAR_WIDTH_DEFAULT
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(n)))
}

function cleanKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string") continue
    const key = item.trim().slice(0, 200)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(key)
    if (out.length >= MAX_KEYS_PER_SCOPE) break
  }
  return out
}

function cleanFolders(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "boolean") continue
    const id = key.slice(0, 200)
    if (!id) continue
    out[id] = value
    if (++count >= MAX_KEYS_PER_SCOPE) break
  }
  return out
}

function cleanWorkspaceNames(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue
    const id = key.slice(0, 200)
    const name = value.trim().slice(0, MAX_WORKSPACE_NAME_LEN)
    if (!id || !name) continue
    out[id] = name
    if (++count >= MAX_WORKSPACE_NAMES) break
  }
  return out
}

function cleanScope(raw: unknown): PiSidebarScopeState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const pins = cleanKeys(rec.pins)
  const archives = cleanKeys(rec.archives)
  const folders = cleanFolders(rec.folders)
  const workspaceNames = cleanWorkspaceNames(rec.workspaceNames)
  const hasNames = Object.keys(workspaceNames).length > 0
  const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
  if (!pins.length && !archives.length && !Object.keys(folders).length && !hasNames && !updatedAt) return null
  return hasNames ? { pins, archives, folders, workspaceNames, updatedAt } : { pins, archives, folders, updatedAt }
}

/** Storage payload (JSON string or object) -> valid state; drops corrupt entries individually, never throws. */
export function parseSidebarLocalState(raw: unknown): PiSidebarLocalState {
  let value: unknown = raw
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw)
    } catch {
      return emptySidebarLocalState()
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptySidebarLocalState()
  const rec = value as Record<string, unknown>
  if (rec.v !== PI_SIDEBAR_LOCAL_VERSION) return emptySidebarLocalState()
  const scopes: Record<string, PiSidebarScopeState> = {}
  const rawScopes = rec.scopes
  if (rawScopes && typeof rawScopes === "object" && !Array.isArray(rawScopes)) {
    let count = 0
    for (const [scope, scopeRaw] of Object.entries(rawScopes as Record<string, unknown>)) {
      if (count >= MAX_SCOPES) break
      const clean = cleanScope(scopeRaw)
      if (!clean) continue
      scopes[scope.slice(0, 260)] = clean
      count += 1
    }
  }
  return { v: PI_SIDEBAR_LOCAL_VERSION, scopes }
}

export function serializeSidebarLocalState(state: PiSidebarLocalState): string {
  return JSON.stringify(parseSidebarLocalState(state))
}

export function sidebarScopeStateOf(state: PiSidebarLocalState, scope: string): PiSidebarScopeState {
  const rec = state.scopes[scope]
  if (!rec) return { pins: [], archives: [], folders: {}, updatedAt: 0 }
  const next: PiSidebarScopeState = { pins: [...rec.pins], archives: [...rec.archives], folders: { ...rec.folders }, updatedAt: rec.updatedAt }
  if (rec.workspaceNames && Object.keys(rec.workspaceNames).length > 0) next.workspaceNames = { ...rec.workspaceNames }
  return next
}

function withScope(state: PiSidebarLocalState, scope: string, scopeState: PiSidebarScopeState): PiSidebarLocalState {
  const next = parseSidebarLocalState(state)
  const workspaceNames = cleanWorkspaceNames(scopeState.workspaceNames)
  const rec: PiSidebarScopeState = { pins: cleanKeys(scopeState.pins), archives: cleanKeys(scopeState.archives), folders: cleanFolders(scopeState.folders), updatedAt: scopeState.updatedAt || Date.now() }
  if (Object.keys(workspaceNames).length > 0) rec.workspaceNames = workspaceNames
  next.scopes[scope] = rec
  return next
}

/** Pin toggle: pinning automatically removes from archives; returns new immutable state. */
export function toggleSidebarPin(state: PiSidebarLocalState, scope: string, sessionKey: string, now = Date.now()): PiSidebarLocalState {
  const key = String(sessionKey || "").trim()
  if (!key) return parseSidebarLocalState(state)
  const cur = sidebarScopeStateOf(state, scope)
  const pinned = !cur.pins.includes(key)
  cur.pins = pinned ? [...cur.pins, key] : cur.pins.filter((k) => k !== key)
  if (pinned) cur.archives = cur.archives.filter((k) => k !== key)
  cur.updatedAt = now
  return withScope(state, scope, cur)
}

/** Archive toggle: archiving automatically removes from pins; archive hides locally only and never deletes files. */
export function toggleSidebarArchive(state: PiSidebarLocalState, scope: string, sessionKey: string, now = Date.now()): PiSidebarLocalState {
  const key = String(sessionKey || "").trim()
  if (!key) return parseSidebarLocalState(state)
  const cur = sidebarScopeStateOf(state, scope)
  const archived = !cur.archives.includes(key)
  cur.archives = archived ? [...cur.archives, key] : cur.archives.filter((k) => k !== key)
  if (archived) cur.pins = cur.pins.filter((k) => k !== key)
  cur.updatedAt = now
  return withScope(state, scope, cur)
}

/** Persist workspace group collapse (by groupId; same scope as pin/archive). */
export function setSidebarFolderCollapsed(state: PiSidebarLocalState, scope: string, groupId: string, collapsed: boolean, now = Date.now()): PiSidebarLocalState {
  const id = String(groupId || "").trim()
  if (!id) return parseSidebarLocalState(state)
  const cur = sidebarScopeStateOf(state, scope)
  cur.folders[id] = collapsed === true
  cur.updatedAt = now
  return withScope(state, scope, cur)
}

/** Look up custom workspace display name; supports exact id or workspace:<id> key. */
export function workspaceCustomName(state: PiSidebarLocalState, scope: string, groupKey: string): string | undefined {
  const id = String(groupKey || "").trim().slice(0, 200)
  if (!id) return undefined
  const names = state.scopes[scope]?.workspaceNames
  if (!names) return undefined
  const direct = names[id]
  if (direct) return direct
  const prefixed = names[`workspace:${id}`.slice(0, 200)]
  return prefixed || undefined
}

/** Persist custom workspace display name; empty string clears custom name (restores default) and omits empty workspaceNames. */
export function setWorkspaceCustomName(state: PiSidebarLocalState, scope: string, groupKey: string, name: string, now = Date.now()): PiSidebarLocalState {
  const id = String(groupKey || "").trim().slice(0, 200)
  if (!id) return parseSidebarLocalState(state)
  const cur = sidebarScopeStateOf(state, scope)
  const nextNames = { ...cur.workspaceNames }
  const trimmed = String(name || "").trim().slice(0, MAX_WORKSPACE_NAME_LEN)
  if (trimmed) {
    nextNames[id] = trimmed
    delete nextNames[`workspace:${id}`.slice(0, 200)]
  } else {
    delete nextNames[id]
    delete nextNames[`workspace:${id}`.slice(0, 200)]
  }
  cur.workspaceNames = Object.keys(nextNames).length > 0 ? nextNames : undefined
  cur.updatedAt = now
  return withScope(state, scope, cur)
}

/** Clear a scope (account switch / device removal); unknown scope returned unchanged. */
export function clearSidebarScope(state: PiSidebarLocalState, scope: string): PiSidebarLocalState {
  const next = parseSidebarLocalState(state)
  delete next.scopes[scope]
  return next
}

/** Clean up local records for stale sessions (when pin/archive accumulates too many old keys). */
export function pruneSidebarScopeKeys(state: PiSidebarLocalState, scope: string, validKeys: readonly string[], now = Date.now()): PiSidebarLocalState {
  const valid = new Set(validKeys)
  const cur = sidebarScopeStateOf(state, scope)
  const pins = cur.pins.filter((key) => valid.has(key))
  const archives = cur.archives.filter((key) => valid.has(key))
  if (pins.length === cur.pins.length && archives.length === cur.archives.length) return parseSidebarLocalState(state)
  return withScope(state, scope, { ...cur, pins, archives, updatedAt: now })
}
