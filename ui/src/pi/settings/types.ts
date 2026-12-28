/**
 * Pi-Remote Settings v2 · shared contract (pure types / constants, no React, DOM, or side effects).
 *
 * Design source: Settings v2 design spec/
 * - 11 desktop pages (SETTINGS_PAGE_IDS here is the canonical order);
 * - One component set x light / dark token themes (Cursor style);
 * - Four page states: ● existing / ○ local / ◐ bridge / ◌ reserved.
 *
 * Boundary: pages must not touch storage or hardcode colors. Prefs persist via SettingsActions
 * (pi_remote_pi_settings_v2); host capabilities run through PiContainerProps relay / act;
 * visuals consume --st-* from tokens.css only. Imported directly by phase-2 pages; append-only.
 */
import type { PiContainerProps } from "@/pi/containers/types"
import { t } from "../../i18n/index.ts"
import { LANGUAGE_LABELS, SUPPORTED_LANGUAGES } from "../../i18n/locale.ts"

/* ------------------------------------------------------------------ */
/* Page IA                                                             */
/* ------------------------------------------------------------------ */

/** 11 desktop settings pages; order matches left rail (design doc section 1). */
export const SETTINGS_PAGE_IDS = [
  "general",
  "model",
  "approval",
  "extensions",
  "appearance",
  "devices",
  "notifications",
  "shortcuts",
  "privacy",
  "usage",
  "about",
] as const

export type SettingsPageId = (typeof SETTINGS_PAGE_IDS)[number]

/** Semantic page groups; rail still renders 11 flat rows (no group headers in design), groups serve search/telemetry/future expansion. */
export type SettingsPageGroup = "session" | "experience" | "data" | "about"

export const SETTINGS_PAGE_GROUP_LABELS: Record<SettingsPageGroup, string> = {
  session: t("Sessions & capabilities"),
  experience: t("Local experience"),
  data: t("Devices & data"),
  about: t("About"),
}

/** lucide-react component names (component map lives in ui.tsx; keeps this file loadable by node --test). */
export type SettingsIconName =
  | "SlidersHorizontal"
  | "Cpu"
  | "ShieldCheck"
  | "Puzzle"
  | "Palette"
  | "Monitor"
  | "Bell"
  | "Keyboard"
  | "LockKeyhole"
  | "Activity"
  | "Info"

export interface SettingsPageMeta {
  id: SettingsPageId
  /** Left rail and page header copy (locked in design doc, do not alter). */
  label: string
  icon: SettingsIconName
  group: SettingsPageGroup
  /** Usage activity exception: content column 880 (others 692). */
  wide?: boolean
}

export const SETTINGS_PAGE_META: Record<SettingsPageId, SettingsPageMeta> = {
  general: { id: "general", label: t("General"), icon: "SlidersHorizontal", group: "session" },
  model: { id: "model", label: t("Models & sessions"), icon: "Cpu", group: "session" },
  approval: { id: "approval", label: t("Approval & execution"), icon: "ShieldCheck", group: "session" },
  extensions: { id: "extensions", label: t("Extensions"), icon: "Puzzle", group: "session" },
  appearance: { id: "appearance", label: t("Appearance"), icon: "Palette", group: "experience" },
  devices: { id: "devices", label: t("Device"), icon: "Monitor", group: "data" },
  notifications: { id: "notifications", label: t("Notifications"), icon: "Bell", group: "experience" },
  shortcuts: { id: "shortcuts", label: t("Keyboard shortcuts"), icon: "Keyboard", group: "experience" },
  privacy: { id: "privacy", label: t("Data & privacy"), icon: "LockKeyhole", group: "data" },
  usage: { id: "usage", label: t("Usage activity"), icon: "Activity", group: "data", wide: true },
  about: { id: "about", label: t("About"), icon: "Info", group: "about" },
}

/** Metadata for all 11 pages (left-rail order). */
export const SETTINGS_PAGES: readonly SettingsPageMeta[] = SETTINGS_PAGE_IDS.map((id) => SETTINGS_PAGE_META[id])

export function isSettingsPageId(value: unknown): value is SettingsPageId {
  return typeof value === "string" && (SETTINGS_PAGE_IDS as readonly string[]).includes(value)
}

/** Arbitrary value -> valid page id; invalid values fall back to "general" (used for URL / storage inputs). */
export function settingsPageIdOf(value: unknown): SettingsPageId {
  return isSettingsPageId(value) ? value : "general"
}

/* ------------------------------------------------------------------ */
/* Theme                                                               */
/* ------------------------------------------------------------------ */

/** Resolved light/dark mode ("system" resolves to one of these outside SettingsPage). */
export const SETTINGS_THEMES = ["dark", "light"] as const
export type SettingsTheme = (typeof SETTINGS_THEMES)[number]

/** Appearance page theme options; system is a pref value and must be resolved before rendering. */
export type SettingsThemePref = SettingsTheme | "system"

export function settingsThemeOf(value: unknown): SettingsTheme | null {
  return typeof value === "string" && (SETTINGS_THEMES as readonly string[]).includes(value) ? (value as SettingsTheme) : null
}

export function settingsThemePrefOf(value: unknown): SettingsThemePref {
  return value === "dark" || value === "light" ? value : "system"
}

/** Desktop geometry (matches --st-* in settings.css; used by phase-2 layout assertions). */
export const SETTINGS_METRICS = {
  railWidth: 260,
  navRowHeight: 30,
  navIconSize: 15,
  contentWidth: 692,
  contentWidthWide: 880,
  pagePaddingTop: 24,
  pagePaddingX: 34,
} as const

/* ------------------------------------------------------------------ */
/* Implementation status legend                                        */
/* ------------------------------------------------------------------ */

/**
 * existing = ● live bridge / local = ○ local only / bridge = ◐ read-only, write needs bridge / reserved = ◌ design reserved.
 * Show badges only for bridge and reserved (keep existing/local quiet).
 */
export type SettingsItemStatus = "existing" | "local" | "bridge" | "reserved"

export const SETTINGS_STATUS_BADGE: Partial<Record<SettingsItemStatus, string>> = {
  bridge: t("Relay bridge required"),
  reserved: t("Reserved for design"),
}

/** ◐ / ◌ rows are non-writable: uniformly downgraded visually and for a11y by atomic components. */
export function settingsItemInert(status: SettingsItemStatus | undefined, disabled = false): boolean {
  return disabled || status === "bridge" || status === "reserved"
}

/* ------------------------------------------------------------------ */
/* Preference enums                                                    */
/* ------------------------------------------------------------------ */

export const SETTINGS_START_VIEWS = ["last", "list", "hub"] as const
export type SettingsStartView = (typeof SETTINGS_START_VIEWS)[number]

export const SETTINGS_NEW_SESSION_MODES = ["agent", "ask"] as const
export type SettingsNewSessionMode = (typeof SETTINGS_NEW_SESSION_MODES)[number]

/** Interface languages; values are stable persisted preference IDs. */
export const SETTINGS_LANGUAGES = SUPPORTED_LANGUAGES
export type SettingsLanguage = (typeof SETTINGS_LANGUAGES)[number]
export const DICTATION_LANGUAGES = ["auto", ...SETTINGS_LANGUAGES] as const
export const DICTATION_OPTIONS = DICTATION_LANGUAGES.map(value => ({
  value, label: value === "auto" ? t("System default") : LANGUAGE_LABELS[value],
}))

export const SETTINGS_SEND_KEYS = ["enter", "ctrl-enter"] as const
export type SettingsSendKey = (typeof SETTINGS_SEND_KEYS)[number]

export const SETTINGS_AUTO_ARCHIVE = ["never", "7d", "30d"] as const
export type SettingsAutoArchive = (typeof SETTINGS_AUTO_ARCHIVE)[number]

/** Delivery enum for profile.update (matches pi settings.json); write bridge lives in pages/settingsWrite.ts. */
export const SETTINGS_DELIVERY_MODES = ["one-at-a-time", "all"] as const
export type SettingsDeliveryMode = (typeof SETTINGS_DELIVERY_MODES)[number]

export const SETTINGS_ACCENTS = ["violet", "blue", "clay", "green", "graphite"] as const
export type SettingsAccent = (typeof SETTINGS_ACCENTS)[number]
export const SETTINGS_ACCENT_LABELS: Record<SettingsAccent, string> = {
  violet: t("Purple"),
  blue: t("Blue"),
  clay: t("Terracotta"),
  green: t("Green"),
  graphite: t("Graphite"),
}

export const SETTINGS_FONT_SIZES = ["small", "standard", "large"] as const
export type SettingsFontSize = (typeof SETTINGS_FONT_SIZES)[number]

export const SETTINGS_DENSITIES = ["compact", "standard", "relaxed"] as const
export type SettingsDensity = (typeof SETTINGS_DENSITIES)[number]
export const SETTINGS_DENSITY_LABELS: Record<SettingsDensity, string> = {
  compact: t("Compact"),
  standard: t("Standard"),
  relaxed: t("Relaxed"),
}

export const SETTINGS_UI_FONTS = ["system", "inter", "geist"] as const
export type SettingsUiFont = (typeof SETTINGS_UI_FONTS)[number]

export const SETTINGS_MONO_FONTS = ["jetbrains-mono", "system"] as const
export type SettingsMonoFont = (typeof SETTINGS_MONO_FONTS)[number]

export const SETTINGS_RETENTION = ["forever", "180d", "90d", "30d"] as const
export type SettingsRetention = (typeof SETTINGS_RETENTION)[number]
export const SETTINGS_RETENTION_LABELS: Record<SettingsRetention, string> = {
  forever: t("Forever"),
  "180d": t("180 days"),
  "90d": t("90 days"),
  "30d": t("30 days"),
}

export const SETTINGS_USAGE_METRICS = ["tokens", "messages", "sessions"] as const
export type SettingsUsageMetric = (typeof SETTINGS_USAGE_METRICS)[number]

export const SETTINGS_USAGE_RANGES = ["daily", "weekly", "cumulative"] as const
export type SettingsUsageRange = (typeof SETTINGS_USAGE_RANGES)[number]

export const SETTINGS_DICTATION_SHORTCUT_DEFAULT = "Caps Lock"
export const SETTINGS_CONTENT_WIDTH_MIN = 620
export const SETTINGS_CONTENT_WIDTH_MAX = 1120
export const SETTINGS_CONTENT_WIDTH_DEFAULT = 860
export const SETTINGS_APPROVAL_SCOPES = ["read-only", "workspace", "full"] as const
export type SettingsApprovalScope = (typeof SETTINGS_APPROVAL_SCOPES)[number]
export const SETTINGS_APPROVAL_ALLOWLIST_DEFAULT: readonly string[] = []
export const SETTINGS_MONTHLY_TOKEN_BUDGET_MAX = 1_000_000_000_000

/* ------------------------------------------------------------------ */
/* Shortcuts                                                           */
/* ------------------------------------------------------------------ */

export type SettingsShortcutGroupId = "session" | "navigation" | "send" | "model" | "queue"

export const SETTINGS_SHORTCUT_GROUP_LABELS: Record<SettingsShortcutGroupId, string> = {
  session: t("Sessions"),
  navigation: t("Navigation"),
  send: t("Send"),
  model: t("Model & thinking"),
  queue: t("Message queue"),
}

export type SettingsShortcutId =
  | "newSession"
  | "globalSearch"
  | "archiveSession"
  | "pinSession"
  | "previousSession"
  | "nextSession"
  | "toggleSidebar"
  | "openSettings"
  | "sendMessage"
  | "insertNewline"
  | "stopGeneration"
  | "switchModel"
  | "cycleThinkingLevel"
  | "toggleThinkingBlock"
  | "queueSend"
  | "steerSend"

export interface SettingsShortcutAction {
  id: SettingsShortcutId
  group: SettingsShortcutGroupId
  label: string
  /** Displayed keycaps, not a parseable accelerator; defaults match design doc section 10 verbatim. */
  defaultKeys: readonly string[]
}

export const SETTINGS_SHORTCUT_ACTIONS: readonly SettingsShortcutAction[] = [
  { id: "newSession", group: "session", label: t("New session"), defaultKeys: ["⌘", "N"] },
  { id: "globalSearch", group: "session", label: t("Global search"), defaultKeys: ["⌘", "K"] },
  { id: "archiveSession", group: "session", label: t("Archive session"), defaultKeys: ["⇧", "⌘", "A"] },
  { id: "pinSession", group: "session", label: t("Pin session"), defaultKeys: ["⌥", "⌘", "P"] },
  { id: "previousSession", group: "navigation", label: t("Previous session"), defaultKeys: ["⌘", "["] },
  { id: "nextSession", group: "navigation", label: t("Next session"), defaultKeys: ["⌘", "]"] },
  { id: "toggleSidebar", group: "navigation", label: t("Toggle sidebar"), defaultKeys: ["⌘", "B"] },
  { id: "openSettings", group: "navigation", label: t("Open settings"), defaultKeys: ["⌘", ","] },
  { id: "sendMessage", group: "send", label: t("Send messages"), defaultKeys: ["Enter"] },
  { id: "insertNewline", group: "send", label: t("New line"), defaultKeys: ["⇧", "Enter"] },
  { id: "stopGeneration", group: "send", label: t("Stop generating"), defaultKeys: ["Esc"] },
  { id: "switchModel", group: "model", label: t("Switch model"), defaultKeys: ["Ctrl", "L"] },
  { id: "cycleThinkingLevel", group: "model", label: t("Cycle thinking mode"), defaultKeys: ["⇧", "Tab"] },
  { id: "toggleThinkingBlock", group: "model", label: t("Expand or collapse thinking block"), defaultKeys: ["Ctrl", "O"] },
  { id: "queueSend", group: "queue", label: t("Queue message"), defaultKeys: ["⌥", "Enter"] },
  { id: "steerSend", group: "queue", label: t("Send with steering"), defaultKeys: ["⌥", "⇧", "Enter"] },
] as const

export type SettingsShortcutMap = Record<SettingsShortcutId, string[]>

/* ------------------------------------------------------------------ */
/* Local preferences                                                   */
/* ------------------------------------------------------------------ */

/**
 * All fields are browser-local preferences (○), persisted solely in pi_remote_pi_settings_v2.
 * Never store ◐ / ◌ / ● runtime values here: read from relay / get_state, write via extension bridge.
 */
export interface SettingsPrefs {
  /* General */
  startView: SettingsStartView
  sidebarPersistentSearch: boolean
  language: SettingsLanguage
  sendKey: SettingsSendKey
  autoScroll: boolean
  autoArchive: SettingsAutoArchive
  micDevice: string
  speechToText: boolean
  dictationLanguage: (typeof DICTATION_LANGUAGES)[number]
  dictationShortcut: string
  newSessionMode: SettingsNewSessionMode
  newSessionAutoTitle: boolean
  syncDeleteSession: boolean

  /* Appearance */
  appearanceTheme: SettingsThemePref
  accent: SettingsAccent
  fontSize: SettingsFontSize
  density: SettingsDensity
  reducedMotion: boolean
  contentWidth: number
  uiFont: SettingsUiFont
  monoFont: SettingsMonoFont

  /* Notifications (local only) */
  notifyWaiting: boolean
  notifyError: boolean
  notifyComplete: boolean
  notifyOnlyWhenAway: boolean
  notifySound: boolean
  notifyBadge: boolean
  notifySystem: boolean

  /* Shortcuts (local only; unrelated to pi keybindings.json) */
  shortcuts: SettingsShortcutMap

  /* Existing local drafts only. A live policy requires an explicit, versioned room edit. */
  approvalUseAllowlist: boolean
  approvalScope: SettingsApprovalScope
  approvalUnlockHighRisk: boolean
  approvalAllowlist: string[]

  /* Browser-owned portions of Data & Privacy / Devices / Usage Activity */
  retention: SettingsRetention
  /**
   * Privacy mode (local pref, host-consumed): hides sidebar session titles / summaries / header text
   * and omits session text from notifications and tab titles. Does not mutate data; rendering layer only.
   */
  privacyMode: boolean
  autoConnectDevice: boolean
  /** Default device id (browser-local pref, independent of relay active device; "" = unset). */
  defaultDeviceId: string
  usageMetric: SettingsUsageMetric
  usageRange: SettingsUsageRange
  monthlyTokenBudget: number
}

/** Persistence schema version; bump on breaking changes so older payloads fall back to defaults. */
export const SETTINGS_LOCAL_VERSION = 1

export interface SettingsLocal {
  v: typeof SETTINGS_LOCAL_VERSION
  prefs: SettingsPrefs
  updatedAt: number
}

/** Uses getItem/setItem only so Node tests can inject an in-memory store. */
export interface SettingsStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/* ------------------------------------------------------------------ */
/* Context / actions                                                   */
/* ------------------------------------------------------------------ */

/** Generic setter: binds K to value type so strings cannot be written to boolean fields. */
export type SettingsSetPref = <K extends keyof SettingsPrefs>(key: K, value: SettingsPrefs[K]) => boolean

/** Local pref writers; supplied by useSettingsLocalState(). */
export interface SettingsPrefsActions {
  setPref: SettingsSetPref
  mergePrefs: (patch: Partial<SettingsPrefs>, reviewed?: SettingsPrefs) => boolean
  resetPrefs: () => void
}

/** Unified Settings actions: thin wrapper over local prefs + real relay / overlays. */
export interface SettingsActions extends SettingsPrefsActions {
  /** Return to previous session (without creating a new one or dropping active session). */
  back: () => void
  notify: (text: string, tone?: "warn" | "bad") => void
  openPairing: () => void
  openHostDiag: (deviceId: string) => void
  reconnect: () => void
}

/** Full context returned by useSettings(). */
export interface SettingsContextValue {
  p: PiContainerProps
  theme: SettingsTheme
  page: SettingsPageId
  setPage: (page: SettingsPageId) => void
  prefs: SettingsPrefs
  act: SettingsActions
}
