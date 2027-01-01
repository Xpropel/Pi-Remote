/**
 * Settings v2 · pure data layer (no React / no DOM; directly loadable via node --test).
 *
 * Main persistence key: `pi_remote_pi_settings_v2` (versioned + validated per field).
 * Never reads or writes legacy preference keys (those belong to host shell theme / sidebar width etc.);
 * settings v2 preferences stay isolated without cross-pollution.
 * Legacy `appearanceStyle` (cursor / claude / codex) is dropped as an unknown field without bumping schema version.
 */
import { preferenceObject, writePreferenceRecord } from "../model/localPreferences.ts"
import { DEFAULT_LANGUAGE } from "../../i18n/locale.ts"
import {
  SETTINGS_ACCENTS,
  SETTINGS_APPROVAL_ALLOWLIST_DEFAULT,
  SETTINGS_APPROVAL_SCOPES,
  SETTINGS_AUTO_ARCHIVE,
  SETTINGS_CONTENT_WIDTH_DEFAULT,
  SETTINGS_CONTENT_WIDTH_MAX,
  SETTINGS_CONTENT_WIDTH_MIN,
  SETTINGS_DENSITIES,
  DICTATION_LANGUAGES,
  SETTINGS_DICTATION_SHORTCUT_DEFAULT,
  SETTINGS_FONT_SIZES,
  SETTINGS_LANGUAGES,
  SETTINGS_LOCAL_VERSION,
  SETTINGS_MONO_FONTS,
  SETTINGS_MONTHLY_TOKEN_BUDGET_MAX,
  SETTINGS_NEW_SESSION_MODES,
  SETTINGS_RETENTION,
  SETTINGS_SEND_KEYS,
  SETTINGS_SHORTCUT_ACTIONS,
  SETTINGS_START_VIEWS,
  SETTINGS_UI_FONTS,
  SETTINGS_USAGE_METRICS,
  SETTINGS_USAGE_RANGES,
  SETTINGS_THEMES,
  type SettingsPrefs,
  type SettingsLocal,
  type SettingsShortcutId,
  type SettingsShortcutMap,
  type SettingsStorage,
  type SettingsThemePref,
} from "./types.ts"

export const SETTINGS_STORAGE_KEY = "pi_remote_pi_settings_v2"
export const SETTINGS_STORAGE_VERSION = SETTINGS_LOCAL_VERSION

/**
 * Same-tab preference change broadcast: dispatched after settings writes storage so `PiSettingsHost` re-reads immediately.
 * Signal only (carries no payload); cross-tab sync uses the storage event and foreground checks.
 */
export const SETTINGS_PREFS_EVENT = "pi-remote:settings-prefs"

const THEME_PREFS: readonly SettingsThemePref[] = [...SETTINGS_THEMES, "system"]

/** Create a fresh default shortcut map (independent copy per page to avoid shared mutation). */
export function defaultSettingsShortcuts(): SettingsShortcutMap {
  return Object.fromEntries(
    SETTINGS_SHORTCUT_ACTIONS.map((action) => [action.id, [...action.defaultKeys]]),
  ) as SettingsShortcutMap
}

/** Default preferences. Update defaults only here; `normalize` falls back per field to `base`. */
export const DEFAULT_SETTINGS_PREFS: SettingsPrefs = {
  startView: "last",
  sidebarPersistentSearch: true,
  language: DEFAULT_LANGUAGE,
  sendKey: "enter",
  autoScroll: true,
  autoArchive: "never",
  micDevice: "system",
  speechToText: true,
  dictationLanguage: "auto",
  dictationShortcut: SETTINGS_DICTATION_SHORTCUT_DEFAULT,
  newSessionMode: "agent",
  newSessionAutoTitle: true,
  syncDeleteSession: true,

  appearanceTheme: "system",
  accent: "violet",
  fontSize: "standard",
  density: "compact",
  reducedMotion: false,
  contentWidth: SETTINGS_CONTENT_WIDTH_DEFAULT,
  uiFont: "system",
  monoFont: "jetbrains-mono",

  notifyWaiting: true,
  notifyError: true,
  notifyComplete: false,
  notifyOnlyWhenAway: true,
  notifySound: false,
  notifyBadge: true,
  notifySystem: false,

  shortcuts: defaultSettingsShortcuts(),

  approvalUseAllowlist: true,
  approvalScope: "workspace",
  approvalUnlockHighRisk: false,
  approvalAllowlist: [...SETTINGS_APPROVAL_ALLOWLIST_DEFAULT],

  retention: "forever",
  privacyMode: false,
  autoConnectDevice: true,
  defaultDeviceId: "",
  usageMetric: "tokens",
  usageRange: "daily",
  monthlyTokenBudget: 0,
}

/** Fresh object safe for pages to hold without sharing references with DEFAULT. */
export function createDefaultSettingsPrefs(): SettingsPrefs {
  return {
    ...DEFAULT_SETTINGS_PREFS,
    shortcuts: defaultSettingsShortcuts(),
    approvalAllowlist: [...SETTINGS_APPROVAL_ALLOWLIST_DEFAULT],
  }
}

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

/** Strip control characters from untrusted stored/imported strings (avoids control-char regex lint warnings). */
function printable(value: string): string {
  let out = ""
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f) out += char
  }
  return out
}

function text(value: unknown, fallback: string, max = 160): string {
  if (typeof value !== "string") return fallback
  const clean = printable(value).trim().slice(0, max)
  return clean || fallback
}

function width(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(SETTINGS_CONTENT_WIDTH_MAX, Math.max(SETTINGS_CONTENT_WIDTH_MIN, Math.round(value)))
}

function nonNegBudget(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback
  return Math.min(SETTINGS_MONTHLY_TOKEN_BUDGET_MAX, Math.round(value))
}

function allowlistOf(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const clean = printable(item).trim().slice(0, 160)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 64) break
  }
  return out
}

function shortcutKeys(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const keys: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const key = printable(item).trim().slice(0, 24)
    if (!key) continue
    keys.push(key)
    if (keys.length >= 4) break
  }
  return keys.length > 0 ? keys : [...fallback]
}

function shortcutsOf(raw: unknown, base: SettingsShortcutMap): SettingsShortcutMap {
  const source = obj(raw)
  const out = {} as SettingsShortcutMap
  for (const action of SETTINGS_SHORTCUT_ACTIONS) {
    const fallback = base[action.id] ?? action.defaultKeys
    out[action.id] = shortcutKeys(source?.[action.id], fallback)
  }
  return out
}

/**
 * Arbitrary value -> complete valid prefs. Validates per field; bad values fall back to `base`'s matching field (not blindly system defaults);
 * unknown fields are dropped. Parses JSON strings first (supports tests / imported files).
 */
export function normalizeSettingsPrefs(value: unknown, base: SettingsPrefs = DEFAULT_SETTINGS_PREFS): SettingsPrefs {
  let raw = obj(value)
  if (!raw && typeof value === "string") {
    try {
      raw = obj(JSON.parse(value))
    } catch {
      raw = null
    }
  }
  const source = raw ?? {}
  return {
    startView: pick(source.startView, SETTINGS_START_VIEWS, base.startView),
    sidebarPersistentSearch: bool(source.sidebarPersistentSearch, base.sidebarPersistentSearch),
    language: pick(source.language, SETTINGS_LANGUAGES, base.language),
    sendKey: pick(source.sendKey, SETTINGS_SEND_KEYS, base.sendKey),
    autoScroll: bool(source.autoScroll, base.autoScroll),
    autoArchive: pick(source.autoArchive, SETTINGS_AUTO_ARCHIVE, base.autoArchive),
    micDevice: text(source.micDevice, base.micDevice),
    speechToText: bool(source.speechToText, base.speechToText),
    dictationLanguage: pick(source.dictationLanguage, DICTATION_LANGUAGES, base.dictationLanguage),
    dictationShortcut: text(source.dictationShortcut, base.dictationShortcut, 60),
    newSessionMode: pick(source.newSessionMode, SETTINGS_NEW_SESSION_MODES, base.newSessionMode),
    newSessionAutoTitle: bool(source.newSessionAutoTitle, base.newSessionAutoTitle),
    syncDeleteSession: bool(source.syncDeleteSession, base.syncDeleteSession),

    appearanceTheme: pick(source.appearanceTheme, THEME_PREFS, base.appearanceTheme),
    accent: pick(source.accent, SETTINGS_ACCENTS, base.accent),
    fontSize: pick(source.fontSize, SETTINGS_FONT_SIZES, base.fontSize),
    density: pick(source.density, SETTINGS_DENSITIES, base.density),
    reducedMotion: bool(source.reducedMotion, base.reducedMotion),
    contentWidth: width(source.contentWidth, width(base.contentWidth, SETTINGS_CONTENT_WIDTH_DEFAULT)),
    uiFont: pick(source.uiFont, SETTINGS_UI_FONTS, base.uiFont),
    monoFont: pick(source.monoFont, SETTINGS_MONO_FONTS, base.monoFont),

    notifyWaiting: bool(source.notifyWaiting, base.notifyWaiting),
    notifyError: bool(source.notifyError, base.notifyError),
    notifyComplete: bool(source.notifyComplete, base.notifyComplete),
    notifyOnlyWhenAway: bool(source.notifyOnlyWhenAway, base.notifyOnlyWhenAway),
    notifySound: bool(source.notifySound, base.notifySound),
    notifyBadge: bool(source.notifyBadge, base.notifyBadge),
    notifySystem: bool(source.notifySystem, base.notifySystem),

    shortcuts: shortcutsOf(source.shortcuts, base.shortcuts),

    approvalUseAllowlist: bool(source.approvalUseAllowlist, base.approvalUseAllowlist),
    approvalScope: pick(source.approvalScope, SETTINGS_APPROVAL_SCOPES, base.approvalScope),
    approvalUnlockHighRisk: bool(source.approvalUnlockHighRisk, base.approvalUnlockHighRisk),
    approvalAllowlist: allowlistOf(source.approvalAllowlist, base.approvalAllowlist),

    retention: pick(source.retention, SETTINGS_RETENTION, base.retention),
    privacyMode: bool(source.privacyMode, base.privacyMode),
    autoConnectDevice: bool(source.autoConnectDevice, base.autoConnectDevice),
    defaultDeviceId: text(source.defaultDeviceId, base.defaultDeviceId, 200),
    usageMetric: pick(source.usageMetric, SETTINGS_USAGE_METRICS, base.usageMetric),
    usageRange: pick(source.usageRange, SETTINGS_USAGE_RANGES, base.usageRange),
    monthlyTokenBudget: nonNegBudget(source.monthlyTokenBudget, base.monthlyTokenBudget),
  }
}

/** Update one field (pure): invalid value falls back to existing prefs value; returns a new object. */
export function setSettingsPref<K extends keyof SettingsPrefs>(prefs: SettingsPrefs, key: K, value: SettingsPrefs[K]): SettingsPrefs {
  return normalizeSettingsPrefs({ ...prefs, [key]: value }, prefs)
}

/** Field-by-field equality (including every shortcut action and approvalAllowlist); used by cross-tab storage events to skip no-ops. */
export function settingsPrefsEqual(left: SettingsPrefs, right: SettingsPrefs): boolean {
  if (left === right) return true
  for (const key of Object.keys(DEFAULT_SETTINGS_PREFS) as (keyof SettingsPrefs)[]) {
    if (key === "shortcuts" || key === "approvalAllowlist") continue
    if (left[key] !== right[key]) return false
  }
  if (!keysEqual(left.approvalAllowlist, right.approvalAllowlist)) return false
  return SETTINGS_SHORTCUT_ACTIONS.every((action) => {
    const a = left.shortcuts[action.id]
    const b = right.shortcuts[action.id]
    return a.length === b.length && a.every((key, index) => key === b[index])
  })
}

function keysEqual(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (!left || !right) return left === right
  return left.length === right.length && left.every((key, index) => key === right[index])
}

/**
 * Merge shortcuts per action: apply only actions that actually changed between `current` and `next` onto `latest`, preserving all other actions.
 * Pages submit the whole map (`{ ...prefs.shortcuts, [id]: keys }`), so cross-tab writes must not overwrite newer unrelated bindings.
 */
export function mergeSettingsShortcuts(
  current: SettingsShortcutMap,
  latest: SettingsShortcutMap,
  next: SettingsShortcutMap,
): SettingsShortcutMap {
  const merged: SettingsShortcutMap = { ...latest }
  for (const action of SETTINGS_SHORTCUT_ACTIONS) {
    const nextKeys = next[action.id] ?? latest[action.id]
    if (!keysEqual(current[action.id], nextKeys)) merged[action.id] = [...nextKeys]
  }
  return merged
}

/** Patch multiple fields (pure); deep-merges `shortcuts` so updating one action preserves the rest. */
export function mergeSettingsPrefs(prefs: SettingsPrefs, patch: Partial<SettingsPrefs>): SettingsPrefs {
  const next: Obj = { ...prefs, ...patch }
  if (patch.shortcuts) {
    next.shortcuts = { ...prefs.shortcuts, ...patch.shortcuts }
  }
  return normalizeSettingsPrefs(next, prefs)
}

/** Reset all preferences to defaults. */
export function resetSettingsPrefs(): SettingsPrefs {
  return createDefaultSettingsPrefs()
}

/** Storage envelope (`updatedAt` is for local audit / import hints only, not rendered in UI). */
export function settingsLocalEnvelopeOf(prefs: SettingsPrefs, now = Date.now()): SettingsLocal {
  return {
    v: SETTINGS_LOCAL_VERSION,
    prefs: normalizeSettingsPrefs(prefs),
    updatedAt: Number.isFinite(now) && now > 0 ? now : 0,
  }
}

/**
 * JSON / object -> storage envelope.
 * Version mismatch / corrupt shape / parse failure: fall back wholesale to defaults (never guess legacy schemas), `updatedAt = 0`.
 */
export function parseSettingsLocal(value: unknown): SettingsLocal {
  let raw = obj(value)
  if (!raw && typeof value === "string") {
    try {
      raw = obj(JSON.parse(value))
    } catch {
      raw = null
    }
  }
  if (!raw || raw.v !== SETTINGS_LOCAL_VERSION) {
    return { v: SETTINGS_LOCAL_VERSION, prefs: createDefaultSettingsPrefs(), updatedAt: 0 }
  }
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? raw.updatedAt : 0
  return {
    v: SETTINGS_LOCAL_VERSION,
    prefs: normalizeSettingsPrefs(raw.prefs),
    updatedAt,
  }
}

/** A running UI keeps the last readable snapshot on failure. An explicit
 * deletion is a valid reset. */
export function liveSettingsPrefs(raw: string | null | undefined): SettingsPrefs | null {
  if (raw === null) return createDefaultSettingsPrefs()
  if (raw === undefined) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!preferenceObject(value) || value.v !== SETTINGS_LOCAL_VERSION || !preferenceObject(value.prefs)) return null
    return normalizeSettingsPrefs(value.prefs)
  } catch { return null }
}

/** Read from injected Storage; never throws on access/parse failure, falling back to defaults. */
export function loadSettingsLocal(storage: SettingsStorage | null | undefined): SettingsLocal {
  if (!storage) return { v: SETTINGS_LOCAL_VERSION, prefs: createDefaultSettingsPrefs(), updatedAt: 0 }
  try {
    return parseSettingsLocal(storage.getItem(SETTINGS_STORAGE_KEY))
  } catch {
    return { v: SETTINGS_LOCAL_VERSION, prefs: createDefaultSettingsPrefs(), updatedAt: 0 }
  }
}

/** Edit the latest readable version. Keep fields added by other builds,
 * including shortcut actions unknown to this build. Never patch defaults
 * over a failed read or a document written by another schema version. */
export function editSettingsLocal(
  storage: SettingsStorage | null | undefined,
  change: (latest: SettingsPrefs) => SettingsPrefs,
  now = Date.now(),
  reviewed?: SettingsPrefs,
) {
  let prefs = createDefaultSettingsPrefs()
  let changed = false
  const result = writePreferenceRecord(storage, SETTINGS_STORAGE_KEY, SETTINGS_LOCAL_VERSION, current => {
    const raw = obj(current?.prefs)
    const before = normalizeSettingsPrefs(raw)
    // Imports are reviewed as a diff. Repeat the comparison inside every
    // read-before-write attempt, including a concurrent tab's retry.
    if (reviewed && !settingsPrefsEqual(before, reviewed)) {
      prefs = before
      changed = true
      return null
    }
    const envelope = settingsLocalEnvelopeOf(change(before), now)
    prefs = envelope.prefs
    const merged: Obj = { ...raw, ...prefs, shortcuts: { ...obj(raw?.shortcuts), ...prefs.shortcuts } }
    delete merged.appearanceStyle
    return { ...current, ...envelope, prefs: merged }
  }, { envelope: true })
  return changed ? { ok: false as const, reason: "busy" as const, prefs } : { ...result, prefs }
}

/** Explicit replacement. Private mode, quota errors, read failures and
 * incompatible versions all return false. */
export function saveSettingsLocal(storage: SettingsStorage | null | undefined, prefs: SettingsPrefs, now = Date.now()): boolean {
  return editSettingsLocal(storage, () => prefs, now).ok
}

/** Merge only this patch. Return persisted prefs, or the last readable state on failure. */
export function patchSettingsLocal(
  storage: SettingsStorage | null | undefined,
  patch: Partial<SettingsPrefs>,
  now = Date.now(),
): SettingsPrefs {
  const result = editSettingsLocal(storage, latest => mergeSettingsPrefs(latest, patch), now)
  return result.ok ? result.prefs : loadSettingsLocal(storage).prefs
}

/** Replace all local preferences (reset / import); returns normalized object. */
export function replaceSettingsLocal(
  storage: SettingsStorage | null | undefined,
  prefs: SettingsPrefs,
  now = Date.now(),
): SettingsPrefs {
  const next = normalizeSettingsPrefs(prefs)
  return saveSettingsLocal(storage, next, now) ? next : loadSettingsLocal(storage).prefs
}

/* ------------------------------------------------------------------ */
/* Device online state                                                  */
/* ------------------------------------------------------------------ */

export interface SettingsDeviceState {
  /** `relay.deviceMode`: gate on device online state only when roster mode is active. */
  deviceMode?: boolean
  selectedDevice?: { online?: boolean } | null
  selectedDeviceId?: string | null
  devices?: readonly { id: string; online?: boolean }[]
}

/**
 * Whether the currently selected device is offline. Checks only relay's `devices` / `selectedDevice.online` fields,
 * never substituting `navigator.onLine` for device heartbeat; no selected device is not treated as offline.
 */
export function settingsDeviceOfflineOf(input: SettingsDeviceState): boolean {
  if (!input.deviceMode) return false
  const selected =
    input.selectedDevice ?? (input.devices ?? []).find((device) => device.id === input.selectedDeviceId) ?? null
  return selected?.online === false
}

/** Serialize (for import/export); always emits normalized current version. */
export function serializeSettingsLocal(prefs: SettingsPrefs, now = Date.now()): string {
  return JSON.stringify(settingsLocalEnvelopeOf(prefs, now))
}

/** Default keycaps for a shortcut action (used by Shortcuts page "Reset default"). */
export function defaultShortcutKeysOf(id: SettingsShortcutId): string[] {
  const action = SETTINGS_SHORTCUT_ACTIONS.find((item) => item.id === id)
  return action ? [...action.defaultKeys] : []
}
