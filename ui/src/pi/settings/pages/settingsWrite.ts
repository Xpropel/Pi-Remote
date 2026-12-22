/**
 * Settings > `settings_set` write bridge · pure data layer (no React / DOM / side effects), loaded directly by node --test.
 *
 * Contract in DOC/76-settings-write-bridge.md:
 *   - Request: `settings_set` + `{ patch: {...} }` (14 allowlisted keys);
 *   - Success: `{ ok:true, applied:<dot-flat>, restartRequired:true, restartReason, reloadHint }`;
 *   - Failure: `bad_args` / `internal`; legacy extensions return `unknown_command` (forwarded verbatim by relay).
 *
 * This module does three things only without touching relay or storage:
 *   1. Map UI interactions into valid patches (paired fields, enums, non-negative ints);
 *   2. Read `get_settings` replies into display values, overlaid by post-write `applied` (including cross-page overlay) so old values never flicker back;
 *   3. Translate replies / error codes into "Saved, restart pi to apply" or "Update extension / device offline".
 */

import { localizeServerMessage } from "../../../i18n/serverMessages.ts"
import { t } from "../../../i18n/index.ts"

type Obj = Record<string, unknown>

function recordOf(value: unknown): Obj | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : null
}

function own(record: Obj, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/* ------------------------------------------------------------------ */
/* Copy / allowlist                                                    */
/* ------------------------------------------------------------------ */

/** Only guarantee allowed after success: written to disk, applies on restart. */
export const SETTINGS_WRITE_OK_TEXT = t("Saved. Takes effect after restarting pi")

/** Feedback copy after triggering Pi restart in Settings and reconciling. */
export const SETTINGS_RESTART_APPLIED_TEXT = t("Pi has restarted. Saved settings are now in effect")

/** Persistent note when revisiting page: overlay shows written value while running pi still holds the old one. */
export const SETTINGS_WRITE_PENDING_RESTART_TEXT =
  t("Some settings have been written to the settings file and will take effect after restarting pi; the running pi is still using the old values.")

/** Fallback hint when extension omits reloadHint (matches DOC/76 §2.3). */
export const SETTINGS_WRITE_RELOAD_FALLBACK =
  t("Takes effect after restarting pi. Running /reload in the local TUI reloads settings and extensions, but startup settings (theme / TUI mode, etc.) still require a restart.")

export const SETTINGS_WRITE_UNSUPPORTED_TEXT = t("Extension update required: the current extension does not support reading and writing settings")

export const SETTINGS_WRITE_OFFLINE_TEXT = t("Device must be online")

export const SETTINGS_WRITE_READ_FAILED_TEXT = t("Failed to read settings. Read-only for now")

export const SETTINGS_WRITE_READING_TEXT = t("Reading device settings…")

/** 21 UI-writable keys (matches extension / attach allowlist 1:1, verified statically by tests). */
export const SETTINGS_WRITE_KEYS = [
  "steeringMode",
  "followUpMode",
  "compaction.enabled",
  "compaction.reserveTokens",
  "compaction.keepRecentTokens",
  "hideThinkingBlock",
  "defaultProjectTrust",
  "enableInstallTelemetry",
  "enableSkillCommands",
  "images.blockImages",
  "images.autoResize",
  "defaultThinkingLevel",
  "defaultModel",
  "defaultProvider",
  "enabledModels",
  "modelThinkingLevels",
  "defaultTools",
  "skills",
  "prompts",
  "extensions",
  "packages",
] as const

export type SettingsWriteKey = (typeof SETTINGS_WRITE_KEYS)[number]

/* ------------------------------------------------------------------ */
/* pi schema defaults (display & allow edits even when key is absent)  */
/* ------------------------------------------------------------------ */

/**
 * Defaults from pi 1.3 `settings-schema` for keys commonly omitted in minimal settings.json that this bridge reads.
 *
 * Missing key != uneditable: previously `effectiveSettingsBoolOf` returned null for absent keys and disabled controls,
 * locking down Extensions skill toggle, Model thinking/compaction, General image resize, and Privacy telemetry on clean configs.
 * Affects display and disabled checks only; `settings_set` still patches only changed keys without dumping defaults to disk.
 */
export const SETTINGS_SCHEMA_DEFAULTS = {
  enableSkillCommands: true,
  hideThinkingBlock: false,
  "images.autoResize": true,
  enableInstallTelemetry: true,
  "compaction.enabled": true,
  "compaction.reserveTokens": 16384,
  "compaction.keepRecentTokens": 20000,
} as const satisfies Readonly<Record<string, boolean | number>>

/** pi default for a dotted path; returns undefined if none (keeps "unknown"). */
export function settingsDefaultValueOf(path: string): boolean | number | undefined {
  return Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA_DEFAULTS, path)
    ? SETTINGS_SCHEMA_DEFAULTS[path as keyof typeof SETTINGS_SCHEMA_DEFAULTS]
    : undefined
}

/* ------------------------------------------------------------------ */
/* Enums                                                               */
/* ------------------------------------------------------------------ */

export const SETTINGS_DELIVERY_MODES = ["one-at-a-time", "all"] as const
export type SettingsDeliveryMode = (typeof SETTINGS_DELIVERY_MODES)[number]

export const SETTINGS_PROJECT_TRUSTS = ["ask", "always", "never"] as const
export type SettingsProjectTrust = (typeof SETTINGS_PROJECT_TRUSTS)[number]

export const SETTINGS_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type SettingsThinkingLevel = (typeof SETTINGS_THINKING_LEVELS)[number]

export function deliveryModeOf(value: unknown): SettingsDeliveryMode | null {
  return value === "one-at-a-time" || value === "all" ? value : null
}

export function projectTrustOf(value: unknown): SettingsProjectTrust | null {
  return value === "ask" || value === "always" || value === "never" ? value : null
}

export function thinkingLevelOf(value: unknown): SettingsThinkingLevel | null {
  return typeof value === "string" && (SETTINGS_THINKING_LEVELS as readonly string[]).includes(value)
    ? (value as SettingsThinkingLevel)
    : null
}

/* ------------------------------------------------------------------ */
/* Read: get_settings -> display value (overlaid by applied)           */
/* ------------------------------------------------------------------ */

/** Accepts either `{ settings }` or a bare settings object from `get_settings`. */
export function settingsDocumentOf(value: unknown): Obj {
  const outer = recordOf(value)
  if (!outer) return {}
  return recordOf(outer.settings) ?? outer
}

/**
 * Whether the reply is a usable settings document: object, and `settings` (if present) is also an object.
 * Prevents empty gallery / legacy relay replies from enabling writable controls as if an empty config were loaded.
 */
export function isSettingsDocumentResponse(value: unknown): boolean {
  const outer = recordOf(value)
  if (!outer) return false
  if (!own(outer, "settings")) return true
  return recordOf(outer.settings) !== null
}

/** Read a dotted path; returns undefined if any intermediate value is not an object. */
export function settingsAt(source: unknown, path: string): unknown {
  let current: unknown = source
  for (const key of path.split(".")) {
    const record = recordOf(current)
    if (!record || !own(record, key)) return undefined
    current = record[key]
  }
  return current
}

export function settingsValueOf(data: unknown, path: string): unknown {
  return settingsAt(settingsDocumentOf(data), path)
}

/** `applied` field from successful write bridge reply (dot-flattened); also tolerates nested objects. */
export type SettingsApplied = Record<string, unknown>

const SETTINGS_LEAF_RECORD_KEYS = new Set(["modelThinkingLevels"])

/** Flatten `{compaction:{enabled:true}}` to `{"compaction.enabled":true}` for optimistic overlay; preserves leaf dicts like `modelThinkingLevels`. */
export function flattenSettingsPatch(patch: Obj, prefix = ""): SettingsApplied {
  const out: SettingsApplied = {}
  for (const [key, value] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${key}` : key
    const nested = recordOf(value)
    if (nested && Object.keys(nested).length > 0 && !SETTINGS_LEAF_RECORD_KEYS.has(path)) {
      Object.assign(out, flattenSettingsPatch(nested, path))
    } else {
      out[path] = value
    }
  }
  return out
}

function hasApplied(applied: SettingsApplied, path: string): boolean {
  return own(applied, path)
}

/**
 * Precedence: confirmed written `applied` (in-session + persisted pending-restart overlay), then `get_settings`,
 * finally pi schema defaults (absent key is not "unknown").
 */
export function effectiveSettingsValue(data: unknown, applied: SettingsApplied, path: string): unknown {
  if (hasApplied(applied, path)) return applied[path]
  const value = settingsValueOf(data, path)
  return value === undefined ? settingsDefaultValueOf(path) : value
}

export function effectiveSettingsStringOf(data: unknown, applied: SettingsApplied, path: string): string | null {
  const value = effectiveSettingsValue(data, applied, path)
  return typeof value === "string" && value.trim() ? value.trim() : null
}

export function effectiveSettingsBoolOf(data: unknown, applied: SettingsApplied, path: string): boolean | null {
  const value = effectiveSettingsValue(data, applied, path)
  return typeof value === "boolean" ? value : null
}

export function effectiveSettingsIntOf(data: unknown, applied: SettingsApplied, path: string): number | null {
  const value = effectiveSettingsValue(data, applied, path)
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** pi's built-in default for both delivery modes when settings.json carries
 *  no explicit value (the extension resolves unset steeringMode /
 *  followUpMode to "one-at-a-time"). */
export const SETTINGS_DELIVERY_MODE_DEFAULT: SettingsDeliveryMode = "one-at-a-time"

export function effectiveSettingsDeliveryModeOf(
  data: unknown,
  applied: SettingsApplied,
  path: "steeringMode" | "followUpMode",
): SettingsDeliveryMode {
  // F6: with no explicit value the radio groups used to render with nothing
  // selected, hiding the mode pi is actually using. Fall back to pi's own
  // default so the effective mode is always shown as selected; the fallback
  // is display-only -- nothing is written until the user picks a mode.
  return deliveryModeOf(effectiveSettingsValue(data, applied, path)) ?? SETTINGS_DELIVERY_MODE_DEFAULT
}

export function effectiveProjectTrustOf(data: unknown, applied: SettingsApplied): SettingsProjectTrust | null {
  return projectTrustOf(effectiveSettingsValue(data, applied, "defaultProjectTrust"))
}

export function mergeSettingsApplied(base: SettingsApplied, next: SettingsApplied): SettingsApplied {
  return { ...base, ...next }
}

/* ------------------------------------------------------------------ */
/* Pending-restart overlay: saved on disk, running pi still has old    */
/* ------------------------------------------------------------------ */

/**
 * Background: settings_set writes to disk only; running pi reads settings from memory (P2-2).
 * Leaving and revisiting the page causes `get_settings` to return stale in-memory values, looking like a rollback.
 * Persist **confirmed written** `applied` keys into a local overlay so reads prefer overlay;
 * display-only -- failed or unconfirmed writes never enter overlay.
 *
 * Clear conditions:
 *   1. After pi restarts and `get_settings` returns the new value matching overlay (reconciled);
 *   2. Extension / pi version changes (first seen hostVersion differs from current);
 *   3. Manual clear: overlay is scoped per device (room fallback), so switching devices hides it naturally.
 */
export const SETTINGS_OVERLAY_STORAGE_KEY = "pi_remote_pi_settings_v2.write_overlay"
export const SETTINGS_OVERLAY_VERSION = 1

export interface SettingsOverlayEntry {
  /** Confirmed written fields. A non-running host needs no restart. */
  restartRequired?: boolean
  applied: SettingsApplied
  /** Write timestamp (ms); stored locally only, not displayed. */
  writtenAt: number
  /** First host version observed after write (pi + extension); version change invalidates entire overlay. */
  hostVersion?: string
}

export type SettingsOverlayBook = Record<string, SettingsOverlayEntry>

export interface SettingsOverlayTarget {
  relayId?: string
  accountId?: string
  deviceId?: string | null
  roomId?: string | null
}

/**
 * settings.json is global per device, so scope overlay by device first (room fallback when absent).
 * JSON-array key prevents collisions if device or room ids contain separators like `|`.
 */
export function settingsOverlayTargetKey(target: SettingsOverlayTarget): string {
  const deviceId = textOf(target.deviceId)
  const roomId = textOf(target.roomId)
  const relayId = textOf(target.relayId)
  const accountId = textOf(target.accountId)
  return JSON.stringify([relayId, accountId, deviceId, deviceId ? "" : roomId])
}

const EMPTY_SETTINGS_APPLIED: SettingsApplied = {}

/** Overlay for a target; returns shared empty object if none (preserves reference stability). */
export function settingsOverlayAppliedOf(book: SettingsOverlayBook, target: string): SettingsApplied {
  return book[target]?.applied ?? EMPTY_SETTINGS_APPLIED
}

const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

function stringArrayOf(value: unknown, maxItems: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const clean = nonEmptyText(item)
    if (!clean) return null
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function enabledModelsOf(value: unknown): string[] | null {
  return stringArrayOf(value, 200)
}

export function defaultToolsOf(value: unknown): string[] | null {
  return stringArrayOf(value, 100)
}

export function resourceListOf(value: unknown): string[] | null {
  return stringArrayOf(value, 200)
}

export type PackageSettingEntry =
  | string
  | {
      source: string
      extensions?: string[]
      skills?: string[]
      prompts?: string[]
      themes?: string[]
    }

const PACKAGE_FILTER_FIELDS = ["extensions", "skills", "prompts", "themes"] as const

export function packageEntryOf(value: unknown): PackageSettingEntry | null {
  if (typeof value === "string") return nonEmptyText(value, 400)
  const record = recordOf(value)
  if (!record) return null
  const source = nonEmptyText(record.source, 400)
  if (!source) return null
  const out: Extract<PackageSettingEntry, object> = { source }
  for (const field of PACKAGE_FILTER_FIELDS) {
    if (!own(record, field) || record[field] === undefined) continue
    const list = stringArrayOf(record[field], 200)
    if (!list) return null
    out[field] = list
  }
  return out
}

export function packagesListOf(value: unknown): PackageSettingEntry[] | null {
  if (!Array.isArray(value) || value.length > 200) return null
  const out: PackageSettingEntry[] = []
  for (const item of value) {
    const clean = packageEntryOf(item)
    if (!clean) return null
    out.push(clean)
  }
  return out
}

export function modelThinkingLevelsMapOf(value: unknown): Record<string, SettingsThinkingLevel> | null {
  const record = recordOf(value)
  if (!record) return null
  const keys = Object.keys(record)
  if (keys.length > 200) return null
  const out: Record<string, SettingsThinkingLevel> = {}
  for (const rawKey of keys) {
    if (SETTINGS_FORBIDDEN_KEYS.has(rawKey)) return null
    const cleanKey = nonEmptyText(rawKey)
    if (!cleanKey) return null
    const rawLevel = record[rawKey]
    if (rawLevel === null || rawLevel === undefined) continue
    const level = thinkingLevelOf(rawLevel)
    if (!level) return null
    out[cleanKey] = level
  }
  return out
}

export function effectiveSettingsArrayOf(
  data: unknown,
  applied: SettingsApplied,
  path: "enabledModels" | "defaultTools" | "skills" | "prompts" | "extensions",
): string[] | null {
  const value = effectiveSettingsValue(data, applied, path)
  if (value === null || value === undefined) return null
  if (path === "enabledModels") return enabledModelsOf(value)
  if (path === "defaultTools") return defaultToolsOf(value)
  return resourceListOf(value)
}

export function effectiveRawPackagesOf(data: unknown, applied: SettingsApplied): PackageSettingEntry[] | null {
  const value = effectiveSettingsValue(data, applied, "packages")
  if (value === null || value === undefined) return null
  return packagesListOf(value)
}

export function effectivePackagesListOf(data: unknown, applied: SettingsApplied): string[] {
  const raw = effectiveRawPackagesOf(data, applied)
  if (!raw) return []
  return raw.map((entry) => (typeof entry === "string" ? entry : entry.source))
}

export function effectiveModelThinkingLevelsOf(
  data: unknown,
  applied: SettingsApplied,
): Record<string, SettingsThinkingLevel> {
  const value = effectiveSettingsValue(data, applied, "modelThinkingLevels")
  return modelThinkingLevelsMapOf(value) ?? {}
}

/** Accept only valid allowlisted values so corrupted localStorage entries are never rendered. */
export function settingsWriteValueValidOf(path: string, value: unknown): boolean {
  switch (path) {
    case "steeringMode":
    case "followUpMode":
      return deliveryModeOf(value) !== null
    case "defaultProjectTrust":
      return projectTrustOf(value) !== null
    case "defaultThinkingLevel":
      return value === null || thinkingLevelOf(value) !== null
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      return typeof value === "boolean"
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    case "defaultModel":
    case "defaultProvider":
      return nonEmptyText(value) !== null
    case "enabledModels":
      return value === null || enabledModelsOf(value) !== null
    case "defaultTools":
      return value === null || defaultToolsOf(value) !== null
    case "modelThinkingLevels":
      return value === null || modelThinkingLevelsMapOf(value) !== null
    case "skills":
    case "prompts":
    case "extensions":
      return value === null || resourceListOf(value) !== null
    case "packages":
      return value === null || packagesListOf(value) !== null
    default:
      return false
  }
}

/** Filter applied / localStorage entries to valid allowlisted key-value pairs only. */
function settingsAppliedOf(value: unknown): SettingsApplied {
  const record = recordOf(value)
  if (!record) return {}
  const out: SettingsApplied = {}
  for (const [path, item] of Object.entries(record)) {
    if (!settingsWriteValueValidOf(path, item)) continue
    let normalized: unknown = item
    if (path === "defaultModel" || path === "defaultProvider") normalized = nonEmptyText(item)
    else if (path === "enabledModels") normalized = item === null ? null : enabledModelsOf(item)
    else if (path === "defaultTools") normalized = item === null ? null : defaultToolsOf(item)
    else if (path === "modelThinkingLevels") normalized = item === null ? null : modelThinkingLevelsMapOf(item)
    else if (path === "skills" || path === "prompts" || path === "extensions") {
      normalized = item === null ? null : resourceListOf(item)
    } else if (path === "packages") {
      normalized = item === null ? null : packagesListOf(item)
    }
    if (normalized === undefined) continue
    if (
      normalized === null &&
      path !== "enabledModels" &&
      path !== "defaultTools" &&
      path !== "modelThinkingLevels" &&
      path !== "defaultThinkingLevel" &&
      path !== "skills" &&
      path !== "prompts" &&
      path !== "extensions" &&
      path !== "packages"
    ) continue
    out[path] = normalized
  }
  return out
}

/** Parse overlay JSON from localStorage; silently discard bad JSON / old version / invalid keys. */
export function parseSettingsOverlayBook(value: unknown): SettingsOverlayBook {
  const outer = recordOf(value)
  if (!outer) return {}
  if (own(outer, "v") && outer.v !== SETTINGS_OVERLAY_VERSION) return {}
  const rawEntries = own(outer, "entries") ? recordOf(outer.entries) : outer
  if (!rawEntries) return {}
  const out: SettingsOverlayBook = {}
  for (const [target, rawEntry] of Object.entries(rawEntries)) {
    if (!target || target === "__proto__" || target === "constructor" || target === "prototype") continue
    const entry = recordOf(rawEntry)
    if (!entry) continue
    const applied = settingsAppliedOf(entry.applied)
    if (Object.keys(applied).length === 0) continue
    const writtenAt =
      typeof entry.writtenAt === "number" && Number.isFinite(entry.writtenAt) ? entry.writtenAt : 0
    const hostVersion = textOf(entry.hostVersion)
    out[target] = { applied, writtenAt, ...(hostVersion ? { hostVersion } : {}), ...(entry.restartRequired === false ? { restartRequired: false } : {}) }
  }
  return out
}

export function settingsOverlayEnvelopeOf(book: SettingsOverlayBook): string {
  return JSON.stringify({ v: SETTINGS_OVERLAY_VERSION, entries: book })
}

export function settingsOverlayBookOf(text: string | null | undefined): SettingsOverlayBook {
  if (typeof text !== "string" || !text.trim()) return {}
  try {
    return parseSettingsOverlayBook(JSON.parse(text))
  } catch {
    return {}
  }
}

export interface SettingsOverlayRecordOptions {
  writtenAt?: number
  hostVersion?: string
  restartRequired?: boolean
}

/** Call after settings_set succeeds: merge reply `applied` into target overlay without mutating input. */
export function recordSettingsOverlayApplied(
  book: SettingsOverlayBook,
  target: string,
  applied: unknown,
  options: SettingsOverlayRecordOptions = {},
): SettingsOverlayBook {
  const confirmed = settingsAppliedOf(applied)
  if (!target || Object.keys(confirmed).length === 0) return book
  const previous = book[target]
  const hostVersion = textOf(options.hostVersion) || previous?.hostVersion || ""
  const writtenAt =
    typeof options.writtenAt === "number" && Number.isFinite(options.writtenAt) ? options.writtenAt : Date.now()
  return {
    ...book,
    [target]: {
      ...(options.restartRequired === false ? { restartRequired: false } : {}),
      applied: { ...(previous?.applied ?? {}), ...confirmed },
      writtenAt,
      ...(hostVersion ? { hostVersion } : {}),
    },
  }
}

export interface SettingsOverlayReconcileInput {
  book: SettingsOverlayBook
  target: string
  /** Fresh get_settings reply (raw shape); runtime values determine convergence. */
  data: unknown
  /** Current runtime pi / extension version signature; used to clear on version change. */
  hostVersion?: string
}

export interface SettingsOverlayReconcileResult {
  book: SettingsOverlayBook
  /** Keys confirmed by new runtime value and removed from overlay. */
  cleared: string[]
  /** Keys whose runtime value is still stale and remain pending. */
  pending: string[]
  /** Whether the entire overlay was invalidated by a host version change. */
  versionChanged: boolean
}

/**
 * Reconcile overlay against a fresh get_settings reply:
 *   - Runtime value matches overlay -> key took effect (restart / hot reload), remove;
 *   - Missing key equals pi default -> also treated as active (get_settings may omit defaults);
 *   - Runtime still stale -> keep pending so UI continues showing written value;
 *   - Host version changed -> invalidate whole overlay (avoid showing stale writes across versions).
 */
function settingsValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, idx) => settingsValuesEqual(item, right[idx]))
  }
  const lRec = recordOf(left)
  const rRec = recordOf(right)
  if (lRec && rRec) {
    const lKeys = Object.keys(lRec)
    const rKeys = Object.keys(rRec)
    if (lKeys.length !== rKeys.length) return false
    return lKeys.every((k) => own(rRec, k) && settingsValuesEqual(lRec[k], rRec[k]))
  }
  return false
}

export function reconcileSettingsOverlay(input: SettingsOverlayReconcileInput): SettingsOverlayReconcileResult {
  const { book, target, data } = input
  const entry = book[target]
  if (!entry) return { book, cleared: [], pending: [], versionChanged: false }

  // The fallback host reported no running process at save time. After
  // a fresh read the computer is authoritative, including external edits.
  if (entry.restartRequired === false) {
    const next = { ...book }
    delete next[target]
    return { book: next, cleared: Object.keys(entry.applied), pending: [], versionChanged: false }
  }

  const hostVersion = textOf(input.hostVersion)
  if (hostVersion && entry.hostVersion && hostVersion !== entry.hostVersion) {
    const next = { ...book }
    delete next[target]
    return { book: next, cleared: Object.keys(entry.applied), pending: [], versionChanged: true }
  }

  const cleared: string[] = []
  const pending: SettingsApplied = {}
  for (const [path, written] of Object.entries(entry.applied)) {
    const current = settingsValueOf(data, path)
    if (written === null) {
      if (current === undefined || current === null) cleared.push(path)
      else pending[path] = written
      continue
    }
    const runtime = current === undefined ? settingsDefaultValueOf(path) : current
    if (runtime !== undefined && settingsValuesEqual(runtime, written)) cleared.push(path)
    else pending[path] = written
  }

  const pendingPaths = Object.keys(pending)
  if (pendingPaths.length === 0) {
    const next = { ...book }
    delete next[target]
    return { book: next, cleared, pending: [], versionChanged: false }
  }

  const nextHostVersion = hostVersion || entry.hostVersion || ""
  const nextEntry: SettingsOverlayEntry = {
    applied: pending,
    writtenAt: entry.writtenAt,
    ...(nextHostVersion ? { hostVersion: nextHostVersion } : {}),
  }
  const unchanged = cleared.length === 0 && (entry.hostVersion ?? "") === nextHostVersion
  return {
    book: unchanged ? book : { ...book, [target]: nextEntry },
    cleared,
    pending: pendingPaths,
    versionChanged: false,
  }
}

/** Version signature from get_host_diag (pi + extension); returns "" if missing or malformed. */
export function settingsHostVersionOf(value: unknown): string {
  const record = recordOf(value)
  if (!record) return ""
  const piVersion = textOf(record.piVersion)
  const extensionVersion = textOf(record.extensionVersion)
  if (!piVersion && !extensionVersion) return ""
  return `pi:${piVersion || "unknown"}|ext:${extensionVersion || "unknown"}`
}

/** error field in get_settings reply (extension may return settings:{} on read error); skip reconciling overlay when set. */
export function settingsReadErrorOf(value: unknown): string {
  const outer = recordOf(value)
  return outer && typeof outer.error === "string" ? outer.error.trim() : ""
}

/* ------------------------------------------------------------------ */
/* Write: UI interaction -> patch                                      */
/* ------------------------------------------------------------------ */

function nonEmptyText(value: unknown, max = 200): string | null {
  const text = textOf(value)
  if (!text || text.length > max) return null
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return null
  }
  return text
}

export function steeringModePatch(mode: unknown): Obj | null {
  return deliveryModeOf(mode) ? { steeringMode: mode } : null
}

export function followUpModePatch(mode: unknown): Obj | null {
  return deliveryModeOf(mode) ? { followUpMode: mode } : null
}

export function autoResizeImagesPatch(enabled: boolean): Obj {
  return { images: { autoResize: enabled } }
}

export function blockImagesPatch(blocked: boolean): Obj {
  return { images: { blockImages: blocked } }
}

/** defaultProvider and defaultModel must be paired; returns null if only one is provided so UI won't send a malformed request. */
export function defaultModelPatch(provider: unknown, model: unknown): Obj | null {
  const providerText = nonEmptyText(provider)
  const modelText = nonEmptyText(model)
  if (!providerText || !modelText) return null
  return { defaultProvider: providerText, defaultModel: modelText }
}

export function defaultThinkingLevelPatch(level: unknown): Obj | null {
  if (level === null) return { defaultThinkingLevel: null }
  const value = thinkingLevelOf(level)
  return value ? { defaultThinkingLevel: value } : null
}

export function hideThinkingBlockPatch(hidden: boolean): Obj {
  return { hideThinkingBlock: hidden }
}

export function compactionEnabledPatch(enabled: boolean): Obj {
  return { compaction: { enabled } }
}

export function tokenBudgetPatch(field: "reserveTokens" | "keepRecentTokens", tokens: unknown): Obj | null {
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) return null
  return { compaction: { [field]: tokens } }
}

export function installTelemetryPatch(enabled: boolean): Obj {
  return { enableInstallTelemetry: enabled }
}

export function skillCommandsPatch(enabled: boolean): Obj {
  return { enableSkillCommands: enabled }
}

export function defaultProjectTrustPatch(trust: unknown): Obj | null {
  const value = projectTrustOf(trust)
  return value ? { defaultProjectTrust: value } : null
}

export function enabledModelsPatch(models: readonly string[] | null): Obj | null {
  if (models === null) return { enabledModels: null }
  const clean = enabledModelsOf(models)
  return clean ? { enabledModels: clean } : null
}

export function defaultToolsPatch(tools: readonly string[] | null): Obj | null {
  if (tools === null) return { defaultTools: null }
  const clean = defaultToolsOf(tools)
  return clean ? { defaultTools: clean } : null
}

export function modelThinkingLevelsPatch(map: Record<string, unknown> | null): Obj | null {
  if (map === null) return { modelThinkingLevels: null }
  const clean = modelThinkingLevelsMapOf(map)
  return clean ? { modelThinkingLevels: clean } : null
}

export function skillsPatch(list: readonly string[] | null): Obj | null {
  if (list === null) return { skills: null }
  const clean = resourceListOf(list)
  return clean ? { skills: clean } : null
}

export function promptsPatch(list: readonly string[] | null): Obj | null {
  if (list === null) return { prompts: null }
  const clean = resourceListOf(list)
  return clean ? { prompts: clean } : null
}

export function extensionsPatch(list: readonly string[] | null): Obj | null {
  if (list === null) return { extensions: null }
  const clean = resourceListOf(list)
  return clean ? { extensions: clean } : null
}

export function packagesPatch(list: readonly PackageSettingEntry[] | null): Obj | null {
  if (list === null) return { packages: null }
  const clean = packagesListOf(list)
  return clean ? { packages: clean } : null
}

/** `settings_set` args: always wrap in `{ patch }` so `settings` never appears alongside it. */
export function settingsSetArgs(patch: Obj): { patch: Obj } {
  return { patch }
}

/* ------------------------------------------------------------------ */
/* Reply / errors                                                      */
/* ------------------------------------------------------------------ */

export interface SettingsSetSuccess {
  ok: true
  applied: SettingsApplied
  restartRequired: boolean
  restartReason: string
  reloadHint: string
}

/**
 * Parse a successful settings_set reply. `ok !== true` / non-object -> null (caller treats as "unconfirmed result"
 * rather than claiming save succeeded).
 */
export function settingsSetResultOf(value: unknown): SettingsSetSuccess | null {
  const record = recordOf(value)
  if (!record || record.ok !== true) return null
  return {
    ok: true,
    applied: flattenSettingsPatch(recordOf(record.applied) ?? {}),
    restartRequired: record.restartRequired === true,
    restartReason: localizeServerMessage(textOf(record.restartReason)),
    reloadHint: localizeServerMessage(textOf(record.reloadHint)),
  }
}

export type SettingsWriteFailureKind = "unsupported" | "offline" | "bad_args" | "internal" | "unknown_result" | "error"

export interface SettingsWriteFailure {
  kind: SettingsWriteFailureKind
  code: string
  /** One-line user-facing message. */
  text: string
  /** Raw message placed under "Details"; omits settings body and file paths. */
  detail: string
}

function errorCodeOf(error: unknown): string {
  const record = recordOf(error)
  return record && typeof record.code === "string" ? record.code : ""
}

function errorTextOf(error: unknown): string {
  if (error instanceof Error) return error.message.trim()
  return typeof error === "string" ? error.trim() : ""
}

/** Relay / extension error -> display category. Never treat unknown errors as success. */
export function settingsFailureOf(error: unknown): SettingsWriteFailure {
  const code = errorCodeOf(error)
  const detail = localizeServerMessage(errorTextOf(error))
  switch (code) {
    case "unknown_command":
    case "unknown_type":
    case "unsupported":
      return { kind: "unsupported", code, text: SETTINGS_WRITE_UNSUPPORTED_TEXT, detail }
    case "device_offline":
    case "room_offline":
    case "no_room":
    case "not_loaded":
      return { kind: "offline", code, text: SETTINGS_WRITE_OFFLINE_TEXT, detail }
    case "bad_args":
      return { kind: "bad_args", code, text: t("Invalid setting value. Not written"), detail }
    case "internal":
      return { kind: "internal", code, text: t("Failed to write settings to device. No changes made"), detail }
    case "result_unknown":
      return { kind: "unknown_result", code, text: t("Write result unknown. Restart pi to confirm whether the settings took effect"), detail }
    default:
      return { kind: "error", code, text: detail || t("Failed to save"), detail }
  }
}

export interface SettingsRelayLike {
  settingsSession?: { id: string; current: () => boolean }
  sidebarOwner?: { relayId: string; accountId: string }
  authed?: boolean
  browserOnline?: boolean
  online?: boolean
  roomId?: string | null
  lazySession?: { id?: string } | null
  selectedDeviceId?: string | null
  devices?: readonly { id: string; online?: boolean; roomOnly?: boolean }[]
  rooms?: readonly { id: string; deviceId?: string }[]
  runCommand?: (command: string, args?: Record<string, unknown>, targetRoomId?: string) => Promise<unknown>
  runDeviceCommand?: (deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>
}

const DIRECT_DEVICE_COMMANDS = new Set(["get_prevent_sleep", "set_prevent_sleep"])

/** Returns true when an online, loaded session room currently exists. */
export function settingsRoomReady(relay: SettingsRelayLike): boolean {
  return Boolean(
    relay.authed &&
      relay.browserOnline !== false &&
      relay.online &&
      relay.roomId &&
      !(relay.lazySession && relay.lazySession.id === relay.roomId),
  )
}

function settingsRoom(relay: SettingsRelayLike) {
  return relay.rooms?.find(item => item.id === relay.roomId)
}

/** An explicit selection or a known room owner is binding, including when
 * offline. Guessing among several online computers can change the wrong one. */
export function settingsFallbackDeviceIdOf(relay: SettingsRelayLike): string | null {
  if (!relay.authed || relay.browserOnline === false) return null
  const list = relay.devices ?? []
  const owner = relay.selectedDeviceId || settingsRoom(relay)?.deviceId
  const available = list.filter(item => item.online && !item.roomOnly && (!owner || owner === item.id))
  return available.length === 1 ? available[0].id : null
}

export function settingsTargetOf(relay: SettingsRelayLike, deviceId?: string | null): string {
  const owner = deviceId || relay.selectedDeviceId || settingsRoom(relay)?.deviceId || settingsFallbackDeviceIdOf(relay)
  return settingsOverlayTargetKey({ ...relay.sidebarOwner, deviceId: owner, roomId: relay.roomId })
}

/** A selection change retires in-progress forms, even across accounts on
 * servers that picked the same short device or session identifiers. */
export function settingsEditorKey(relay: SettingsRelayLike): string {
  return JSON.stringify([settingsTargetOf(relay), relay.roomId || ""])
}

function settingsRoute(relay: SettingsRelayLike, command = "") {
  if (relay.settingsSession?.current() === false) return null
  if (!DIRECT_DEVICE_COMMANDS.has(command) && settingsRoomReady(relay) && typeof relay.runCommand === "function") {
    const owner = settingsRoom(relay)?.deviceId
    const selected = relay.selectedDeviceId
    const standalone = !owner && (!relay.devices?.length || relay.devices.some(item => item.roomOnly && item.id === selected))
    if (!selected || selected === owner || standalone) return { room: relay.roomId! }
  }
  const device = settingsFallbackDeviceIdOf(relay)
  if (device && typeof relay.runDeviceCommand === "function") return { device }
  return null
}

export function settingsCommandsReady(relay: SettingsRelayLike, command?: string): boolean {
  return !!settingsRoute(relay, command)
}

export function settingsRunCommand(
  relay: SettingsRelayLike,
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  const route = settingsRoute(relay, command)
  if (route?.room) return relay.runCommand!(command, args, route.room)
  if (route?.device) return relay.runDeviceCommand!(route.device, command, args)
  return Promise.reject(Object.assign(new Error(t("Device must be online")), { code: "device_offline" }))
}

export interface SettingsReadOnlyHintInput {
  ready: boolean
  phase: "idle" | "loading" | "ready" | "error"
  failure?: SettingsWriteFailure | null
  unsupported?: boolean
}

/**
 * Read-only reason shown at top/bottom of page; returns null when writable.
 * Separates read failures from write failures so "unreadable" is never phrased as "saved".
 */
export function settingsReadOnlyHintOf(input: SettingsReadOnlyHintInput): string | null {
  if (input.unsupported) return SETTINGS_WRITE_UNSUPPORTED_TEXT
  if (input.phase === "error") {
    if (input.failure?.kind === "unsupported") return SETTINGS_WRITE_UNSUPPORTED_TEXT
    if (input.failure?.kind === "offline") return SETTINGS_WRITE_OFFLINE_TEXT
    return SETTINGS_WRITE_READ_FAILED_TEXT
  }
  if (input.phase === "loading") return SETTINGS_WRITE_READING_TEXT
  if (!input.ready || input.phase === "idle") return SETTINGS_WRITE_OFFLINE_TEXT
  return null
}

/** Notes for settings applying only to new sessions / after restart (two rows on Model page). */
export const SETTINGS_WRITE_NEW_SESSION_NOTE = t("Only affects new sessions; after saving, pi must still be restarted to ensure the changes take effect.")
