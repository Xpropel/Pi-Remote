/**
 * Local preferences and migration for the new UI (plan §7.3 settings / quick-settings, design §1.13, §3.5; replaces style/prefs.ts). Pure functions, loaded directly by node --test.
 * P5 hook handles localStorage I/O; this module only converts "stored value -> valid prefs".
 * Preferences are user settings, not telemetry: missing fields use defaults (does not conflict with §1.9 "never fabricate data").
 * Only the Cursor UI remains: legacy `ui` (cursor / claude / codex) and platform tabs `uiPlatformTab` / `deviceByPlatform`
 * are silently dropped as unknown fields during migration without bumping schema version (bumping would reset everyone's prefs).
 */
import type { PiGrouping } from "./sidebarGroups.ts"
import type { PiDensity } from "./toolWeight.ts"
import { PI_MOBILE_NAV_DEFAULT, PI_MOBILE_NAV_MODES, type PiMobileNavMode } from "../mobile/types.ts"
import { writePreferenceRecord } from "./localPreferences.ts"
import { clampSidebarWidth } from "../sidebar/storage.ts"

export const PI_PREFS_KEY = "pi_remote_pi_prefs"
/** Legacy UI preference key (style/prefs.ts styleKey); read-only, for migration */
export const LEGACY_STYLE_KEY = "pi_remote_style"
/** Legacy theme key (index.html boot script: "light" / "dark" = manual, absent = follow system); read-only migration source (P6.4) */
export const LEGACY_THEME_KEY = "pi-remote.theme"
export const PI_PREFS_VERSION = 1

export type PiThemePref = "system" | "light" | "dark"
export type PiDeliveryPref = "steer" | "follow_up"
/** G2 approval gate tiers (matches bridge APPROVAL_GATE_TIERS and relay forwarding allowlist) */
export type PiApprovalGateTier = "high-risk" | "all-non-readonly" | "list"
export const PI_APPROVAL_GATE_TIERS: readonly PiApprovalGateTier[] = ["high-risk", "all-non-readonly", "list"]

export type PiPrefs = {
  v: typeof PI_PREFS_VERSION
  /** Theme: defaults to follow system (§1.11) */
  theme: PiThemePref
  /** Tool display density: defaults to balanced (§1.5) */
  density: PiDensity
  /** List grouping: defaults to device + directory (D-07) */
  grouping: PiGrouping
  /** Default delivery mode: "steer" (decision 10) */
  delivery: PiDeliveryPref
  /** Turn completion sound, default off */
  completionSound: boolean
  /** Remote dialog answering (O2), default on (same as ask_user; bridge falls back to local terminal when no viewer is online, explicit off still applies) */
  dialogRemoteAnswer: boolean
  /** G1 ask_user tool switch (sent to the bridge via ask_user_switch).
   *  Default ON since the fix wave of 2026-10-30 (ruling D): the device-side
   *  gate defaults on too, and this pref is re-sent on every room entry, so
   *  an off default here would mask the device default end to end. A stored
   *  explicit false still wins -- only the fallback changed. */
  askUserEnabled: boolean
  /** G2 tool execution approval gate toggle (sent to bridge via approval_gate_switch), default off */
  approvalGateEnabled: boolean
  /** G2 approval gate tier (matches bridge APPROVAL_GATE_TIERS), default high-risk only */
  approvalGateTier: PiApprovalGateTier
  /** P11 sidebar width (px, 220-360; device-local, unsynced; default 272) */
  sidebarWidth: number
  /** P11 sidebar collapsed state (56px icon rail; device-local, unsynced; default expanded) */
  sidebarCollapsed: boolean
  /** P11 mobile nav mode (default list; **the only P11 field synced via prefs-sync**, follows account across devices) */
  mobileNav: PiMobileNavMode
  /** P11 persistent search input in sidebar tool row (default off; device-local) */
  sidebarPersistentSearch: boolean
}

export const DEFAULT_PI_PREFS: PiPrefs = {
  v: PI_PREFS_VERSION,
  theme: "system",
  density: "balanced",
  grouping: "device",
  delivery: "steer",
  completionSound: false,
  dialogRemoteAnswer: true,
  askUserEnabled: true,
  approvalGateEnabled: false,
  approvalGateTier: "high-risk",
  sidebarWidth: 272,
  sidebarCollapsed: false,
  mobileNav: PI_MOBILE_NAV_DEFAULT,
  sidebarPersistentSearch: false,
}

function obj(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      return obj(JSON.parse(raw))
    } catch {
      return null
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

const THEME_PREFS: readonly PiThemePref[] = ["system", "light", "dark"]

/** Theme inside new key (invalid / missing = null) */
export function storedThemeOf(stored: unknown): PiThemePref | null {
  const theme = obj(stored)?.theme
  return typeof theme === "string" && (THEME_PREFS as readonly string[]).includes(theme) ? (theme as PiThemePref) : null
}

/**
 * Theme preference (P6.4, R2/p6-lanes.md §2.6): uses valid theme in PI_PREFS_KEY if present; otherwise reads legacy LEGACY_THEME_KEY
 * light / dark (legacy key only has these two, absent = follow system); otherwise "system". ui/index.html boot script duplicates this rule (verified by test/pi-p6-a).
 */
export function piThemePrefOf(stored: unknown, legacyTheme?: unknown): PiThemePref {
  return storedThemeOf(stored) ?? (legacyTheme === "light" || legacyTheme === "dark" ? legacyTheme : "system")
}

/** Theme preference + system dark flag -> resolved theme */
export function resolvePiTheme(pref: PiThemePref, systemDark: boolean): "light" | "dark" {
  return pref === "system" ? (systemDark ? "dark" : "light") : pref
}

/**
 * Stored value -> valid preferences.
 * - stored: contents of new key PI_PREFS_KEY (JSON string or object); validates each field, falls back to defaults on invalid values, drops extra fields.
 * - legacy: contents of legacy key pi_remote_style; used only when new key is absent (null / undefined), migrating only completionSound and dialogRemoteAnswer
 *   (semantics unchanged). Legacy theme / skin / font are dropped (new UI has light + dark only, §1.3); legacy queueSend meant "send immediately" interrupt, not default delivery, so dropped.
 * - legacyTheme (P6.4): contents of legacy theme key pi-remote.theme; migrates light / dark via piThemePrefOf when new key lacks a valid theme. Omit to skip (same as P5).
 */
export function migratePiPrefs(stored: unknown, legacy?: unknown, legacyTheme?: unknown): PiPrefs {
  const cur = obj(stored)
  if (cur) {
    return {
      v: PI_PREFS_VERSION,
      theme: piThemePrefOf(cur, legacyTheme),
      density: pick(cur.density, ["compact", "balanced", "detailed"], DEFAULT_PI_PREFS.density),
      grouping: pick(cur.grouping, ["device", "flat"], DEFAULT_PI_PREFS.grouping),
      delivery: pick(cur.delivery, ["steer", "follow_up"], DEFAULT_PI_PREFS.delivery),
      completionSound: bool(cur.completionSound, DEFAULT_PI_PREFS.completionSound),
      dialogRemoteAnswer: bool(cur.dialogRemoteAnswer, DEFAULT_PI_PREFS.dialogRemoteAnswer),
      askUserEnabled: bool(cur.askUserEnabled, DEFAULT_PI_PREFS.askUserEnabled),
      approvalGateEnabled: bool(cur.approvalGateEnabled, DEFAULT_PI_PREFS.approvalGateEnabled),
      approvalGateTier: pick(cur.approvalGateTier, PI_APPROVAL_GATE_TIERS, DEFAULT_PI_PREFS.approvalGateTier),
      sidebarWidth: clampSidebarWidth(cur.sidebarWidth),
      sidebarCollapsed: bool(cur.sidebarCollapsed, DEFAULT_PI_PREFS.sidebarCollapsed),
      mobileNav: pick(cur.mobileNav, PI_MOBILE_NAV_MODES, DEFAULT_PI_PREFS.mobileNav),
      sidebarPersistentSearch: bool(cur.sidebarPersistentSearch, DEFAULT_PI_PREFS.sidebarPersistentSearch),
    }
  }
  const old = obj(legacy)
  return {
    ...DEFAULT_PI_PREFS,
    theme: piThemePrefOf(null, legacyTheme),
    completionSound: bool(old?.completionSound, DEFAULT_PI_PREFS.completionSound),
    dialogRemoteAnswer: bool(old?.dialogRemoteAnswer, DEFAULT_PI_PREFS.dialogRemoteAnswer),
    askUserEnabled: bool(old?.askUserEnabled, DEFAULT_PI_PREFS.askUserEnabled),
    approvalGateEnabled: bool(old?.approvalGateEnabled, DEFAULT_PI_PREFS.approvalGateEnabled),
    approvalGateTier: pick(old?.approvalGateTier, PI_APPROVAL_GATE_TIERS, DEFAULT_PI_PREFS.approvalGateTier),
  }
}

/** Merge only the fields changed by this tab. Themes adopted through a
 * storage event belong to the originating tab, even on a batched update. */
export function persistPiPrefs(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  prev: PiPrefs | null,
  next: PiPrefs,
  adoptedTheme: PiThemePref | null = null,
) {
  const changed = (Object.keys(next) as (keyof PiPrefs)[]).filter(key =>
    (!prev || prev[key] !== next[key]) && (key !== "theme" || next.theme !== adoptedTheme))
  if (changed.length === 0) return { ok: true } as const
  return writePreferenceRecord(storage, PI_PREFS_KEY, PI_PREFS_VERSION, current => {
    const output: Record<string, unknown> = current ? { ...current } : { ...next }
    for (const key of changed) output[key] = next[key]
    delete output.ui
    delete output.uiPlatformTab
    delete output.deviceByPlatform
    output.v = PI_PREFS_VERSION
    return output
  }, { initialize: !prev, unversioned: true })
}

/** Update one preference: changing groupBy requires clearing "Show N more" expansion state (§3.3) in usePiUiState.expanded by caller */
export function setPiPref<K extends Exclude<keyof PiPrefs, "v">>(prefs: PiPrefs, key: K, value: PiPrefs[K]): { prefs: PiPrefs; clearExpanded: boolean } {
  const next = migratePiPrefs({ ...prefs, [key]: value })
  return { prefs: next, clearExpanded: key === "grouping" && next.grouping !== prefs.grouping }
}

/**
 * P11 prefs-sync (additive): `mobileNav` is the sole synced field.
 * - Upstream: sends only {mobileNav}, never revives the legacy R4-1 five-field appearance channel;
 * - Downstream: validates list|drawer, returns null on invalid values (preserves local value), unknown/missing field = legacy relay;
 * - width/collapsed/persistent search are device-local prefs and **must never** enter the synced subset.
 */
export function mobileNavFromPrefsSubset(raw: unknown): PiMobileNavMode | null {
  const rec = obj(raw)
  const value = rec?.mobileNav
  return typeof value === "string" && (PI_MOBILE_NAV_MODES as readonly string[]).includes(value) ? (value as PiMobileNavMode) : null
}

export function prefsSyncSubsetOf(prefs: Pick<PiPrefs, "mobileNav">): { mobileNav: PiMobileNavMode } {
  return { mobileNav: prefs.mobileNav }
}
