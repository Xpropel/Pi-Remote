/**
 * Settings v2 → host consumption pure logic (no React / DOM, directly loadable with node --test).
 *
 * Settings only persists local prefs to `pi_remote_pi_settings_v2`; this module turns five categories
 * into host decisions wired by `pi/hooks/usePiSettingsHost.ts`:
 *   1. Default device: auto-select default device when connected with none selected or current offline (never overrides manual selection);
 *   2. Notifications: waiting / error / done x away-only / always x sound / badge x privacy mode;
 *   3. Shortcuts: match preferred keycaps <-> real KeyboardEvent, detect browser-reserved keys, protect inputs;
 *   4. Privacy: decide title/body redaction (real data untouched);
 *   5. Appearance: accent / font size / density / UI font → <html> attributes (pi-theme.css section 5 overrides tokens by attribute).
 *
 * Does not touch storage directly (storage is injected by caller), DOM, or settings pages.
 */
import { loadSettingsLocal } from "../settings/model.ts"
import { chordOf, chordSignature, SHORTCUT_ACTION_ROUTES } from "../settings/pages/shortcutsLogic.ts"
import type {
  SettingsPrefs,
  SettingsRetention,
  SettingsShortcutId,
  SettingsShortcutMap,
  SettingsStorage,
} from "../settings/types.ts"
import { t, tpl } from "../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* 1. Read local preferences                                            */
/* ------------------------------------------------------------------ */

/** Read settings v2 prefs from injected Storage; fall back to defaults on missing/corrupt data, never throw. */
export function readPiSettingsPrefs(storage: SettingsStorage | null | undefined): SettingsPrefs {
  return loadSettingsLocal(storage).prefs
}

/* ------------------------------------------------------------------ */
/* 2. Default device                                                   */
/* ------------------------------------------------------------------ */

export interface PiDefaultDeviceInput {
  devices: readonly { id: string; online: boolean }[]
  selectedDeviceId: string | null
  defaultDeviceId: string
  /** User already manually selected a device in this session (never overridden by default device). */
  manual: boolean
  /** Default device id already auto-applied (applied only once per id). */
  appliedDefaultId: string | null
  /** Return null when "Auto-connect default device on startup" is off; remember manual picks without hijacking selection. */
  autoConnectDevice?: boolean
}

/**
 * Default device decision: returns device id to auto-select, null = no-op.
 * Conditions (matching Settings > Devices "Default device"):
 *   - "Auto-connect default device on startup" is off: return null;
 *   - defaultDeviceId is set and that device is currently online;
 *   - no device selected, or selected device is offline / absent from roster;
 *   - user has not manually chosen a device this session; same default device applies only once.
 * "Consistent priority on new-session page" follows automatically once host selects it (NewSessionContainer checks selectedDeviceId first).
 */
export function defaultDevicePickOf(input: PiDefaultDeviceInput): string | null {
  if (input.autoConnectDevice === false) return null
  const want = String(input.defaultDeviceId || "").trim()
  if (!want || input.manual || input.appliedDefaultId === want) return null
  const target = input.devices.find((device) => device.id === want)
  if (!target?.online) return null
  const selected = input.selectedDeviceId ? input.devices.find((device) => device.id === input.selectedDeviceId) : null
  if (selected?.online) return null
  return want
}

/* ------------------------------------------------------------------ */
/* 3. Notifications                                                    */
/* ------------------------------------------------------------------ */

export type PiNotificationKind = "waiting" | "done" | "error"

/** Stable snapshot of notification prefs; hook rebuilds on pref changes, pure functions only read it. */
export interface PiNotificationGate {
  waiting: boolean
  error: boolean
  complete: boolean
  /** true = only while page is away (blurred / hidden); false = always notify. */
  onlyWhenAway: boolean
  sound: boolean
  badge: boolean
  system: boolean
  privacy: boolean
}

export type PiNotificationPrefs = Pick<
  SettingsPrefs,
  "notifyWaiting" | "notifyError" | "notifyComplete" | "notifyOnlyWhenAway" | "notifySound" | "notifyBadge" | "privacyMode"
> & { notifySystem?: boolean }

export function notificationGateOf(prefs: PiNotificationPrefs): PiNotificationGate {
  return {
    waiting: prefs.notifyWaiting,
    error: prefs.notifyError,
    complete: prefs.notifyComplete,
    onlyWhenAway: prefs.notifyOnlyWhenAway,
    sound: prefs.notifySound,
    badge: prefs.notifyBadge,
    system: prefs.notifySystem === true,
    privacy: prefs.privacyMode,
  }
}

/** Whether this event type is enabled (waiting / error / done). */
export function notificationEventOn(gate: PiNotificationGate, kind: PiNotificationKind): boolean {
  if (kind === "waiting") return gate.waiting
  if (kind === "error") return gate.error
  return gate.complete
}

/** Whether to also notify while the page is focused. */
export function notificationAwayOk(gate: PiNotificationGate, away: boolean): boolean {
  return !gate.onlyWhenAway || away
}

/** Whether tab title / favicon badge should show this notification type. */
export function notificationBadgeVisible(gate: PiNotificationGate, kind: PiNotificationKind, away: boolean): boolean {
  return gate.badge && notificationEventOn(gate, kind) && notificationAwayOk(gate, away)
}

/** Whether the notification chime should play. */
export function notificationSoundVisible(gate: PiNotificationGate, kind: PiNotificationKind, away: boolean): boolean {
  return gate.sound && notificationEventOn(gate, kind) && notificationAwayOk(gate, away)
}

/** Browser system desktop notification: fires only when enabled and user is away from this page. */
export function notificationSystemVisible(gate: PiNotificationGate, kind: PiNotificationKind, away: boolean): boolean {
  return gate.system && away && notificationEventOn(gate, kind)
}

export interface PiNotificationNotice {
  level: "success" | "error" | "warning"
  title: string
  /** Coalesce same type: consecutive events of the same type keep a single card (xN). */
  dedupeKey: string
  /** Shared by turn outcomes (done / error): a new outcome replaces the previous one. */
  scope?: string
  /** Originating session (`room:<id>`): cancel if user leaves that session before it renders (noticeCore N9). */
  context?: string
}

/** Shared scope for turn-outcome notices. */
export const TURN_END_NOTICE_SCOPE = "notify:turn-end"
/** Scope for waiting notices: retract when all notified waits finish (answered / cancelled / turn stopped). */
export const WAITING_NOTICE_SCOPE = "notify:waiting"

/**
 * In-app notice copy: event type only, never session title or body text.
 * Safe in both privacy and non-privacy modes; body prose never enters notices.
 * Waiting term matches sidebar: "Waiting for your answer".
 */
export function notificationNoticeOf(gate: PiNotificationGate, kind: PiNotificationKind, away: boolean): PiNotificationNotice | null {
  if (!notificationEventOn(gate, kind) || !notificationAwayOk(gate, away)) return null
  if (kind === "waiting") return { level: "warning", title: t("A task needs your response"), dedupeKey: "notify:waiting", scope: WAITING_NOTICE_SCOPE }
  return kind === "error"
    ? { level: "error", title: t("Turn error"), dedupeKey: "notify:error", scope: TURN_END_NOTICE_SCOPE }
    : { level: "success", title: t("Task complete"), dedupeKey: "notify:done", scope: TURN_END_NOTICE_SCOPE }
}

/**
 * Newly appearing waiting keys: keys present now that were absent from previous set.
 * First snapshot (previous = null) always returns empty: do not backfill notices for dialogs already open on load.
 * When one closes and another opens, count may stay flat, but key sets still catch the new event.
 */
export function freshWaitingKeys(previous: readonly string[] | null, current: readonly string[]): string[] {
  if (previous === null) return []
  const seen = new Set(previous)
  return current.filter((key) => !seen.has(key))
}

/**
 * Waiting-notice ledger: baseline = keys already open when first real data arrived; seen = previous waiting keys;
 * notified = keys counted by the active notice card (notified and still waiting); retract card when all vanish.
 */
export interface WaitingNoticeLedger {
  baseline: readonly string[]
  seen: readonly string[]
  notified: readonly string[]
}

/**
 * Advance the waiting-notice ledger one step, returning new keys to notify and whether to retract an existing card.
 * - ready=false (not connected / disconnected): do not build ledger or notify; rebuild baseline on reconnect.
 * - First real snapshot: record already-open keys in baseline without backfilling. knownKeys holds waiting keys across all sessions
 *   (including current session ledger), so delayed live dialogs are recognized as old.
 * - Thereafter: only keys absent from previous, baseline, and notified count as new; vanished baseline keys are removed (re-appearing same id counts as new).
 * - Retract: when all notified keys stop waiting (answered / cancelled / turn stopped closes dialog) → retract immediately without waiting for ttl.
 *   "Still waiting" checks both live dialogs and roster / ledger so a delayed dialog on session switch does not retract then re-pop.
 */
export function waitingNoticeStep(
  ledger: WaitingNoticeLedger | null,
  input: { ready: boolean; waitingKeys: readonly string[]; knownKeys: readonly string[] },
): { ledger: WaitingNoticeLedger | null; fresh: string[]; retract: boolean } {
  if (!input.ready) return { ledger: null, fresh: [], retract: false }
  if (ledger === null) {
    return {
      ledger: { baseline: [...new Set([...input.knownKeys, ...input.waitingKeys])], seen: input.waitingKeys, notified: [] },
      fresh: [],
      retract: false,
    }
  }
  const baseline = new Set(ledger.baseline)
  const live = new Set([...input.knownKeys, ...input.waitingKeys])
  const notified = ledger.notified.filter((key) => live.has(key))
  const announced = new Set(notified)
  const fresh = freshWaitingKeys(ledger.seen, input.waitingKeys).filter((key) => !baseline.has(key) && !announced.has(key))
  return {
    ledger: { baseline: ledger.baseline.filter((key) => live.has(key)), seen: input.waitingKeys, notified },
    fresh,
    retract: ledger.notified.length > 0 && notified.length === 0,
  }
}

/** Record shown waiting keys: waitingNoticeStep emits retract once all vanish. No-op when ledger uninitialized. */
export function waitingNoticeAnnounced(ledger: WaitingNoticeLedger | null, keys: readonly string[]): WaitingNoticeLedger | null {
  if (ledger === null || keys.length === 0) return ledger
  return { ...ledger, notified: [...new Set([...ledger.notified, ...keys])] }
}

/**
 * Session name for tab title: return empty string in privacy mode (pageTitle falls back to "pi"),
 * raw string otherwise. Never mutates real data.
 */
export function titleRoomOf(roomTitle: string, gate: PiNotificationGate): string {
  return gate.privacy ? "" : roomTitle
}

/** Input for "Waiting for answer" prefix: zeroed when badge or waiting notifications are off. */
export function titleWaitingCountOf(gate: PiNotificationGate, waiting: number): number {
  return gate.waiting && gate.badge ? waiting : 0
}

/** Whether background-done prefix / badge is enabled (also requires away / always). */
export function titleCompletionEnabled(gate: PiNotificationGate): boolean {
  return gate.complete && gate.badge
}

/** Whether error prefix / badge is enabled. */
export function titleErrorEnabled(gate: PiNotificationGate): boolean {
  return gate.error && gate.badge
}

/* ------------------------------------------------------------------ */
/* 4. Shortcuts                                                        */
/* ------------------------------------------------------------------ */

export type PiShortcutPlatform = "mac" | "other"

export interface PiShortcutBinding {
  id: SettingsShortcutId
  route: string
  keys: readonly string[]
  signature: string
}

export interface PiShortcutEvent {
  key: string
  code?: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
  repeat?: boolean
}

export interface PiShortcutHit extends PiShortcutBinding {
  /** Conflicts with browser built-in shortcuts (new tab / new window / address bar, etc.): still runs, host prompts user to rebind. */
  browserConflict: boolean
}

/** Preference key map → comparable binding list; skip empty / invalid values. */
export function shortcutBindingsOf(map: SettingsShortcutMap): PiShortcutBinding[] {
  const out: PiShortcutBinding[] = []
  for (const [id, keys] of Object.entries(map || {}) as [SettingsShortcutId, readonly string[]][]) {
    if (!Array.isArray(keys) || keys.length === 0) continue
    const signature = chordSignature(keys)
    if (!signature) continue
    out.push({ id, route: SHORTCUT_ACTION_ROUTES[id] ?? id, keys: [...keys], signature })
  }
  return out
}

/** Browser built-in shortcuts (split by mac / other platforms; common combos that conflict with web apps). */
const BROWSER_RESERVED: Record<PiShortcutPlatform, readonly (readonly string[])[]> = {
  mac: [
    ["⌘", "N"],
    ["⌘", "T"],
    ["⌘", "W"],
    ["⌘", "Q"],
    ["⌘", "R"],
    ["⌘", "P"],
    ["⌘", "S"],
    ["⌘", "F"],
    ["⌘", "O"],
    ["⌘", "L"],
  ],
  other: [
    ["Ctrl", "N"],
    ["Ctrl", "T"],
    ["Ctrl", "W"],
    ["Ctrl", "R"],
    ["Ctrl", "P"],
    ["Ctrl", "S"],
    ["Ctrl", "F"],
    ["Ctrl", "O"],
    ["Ctrl", "L"],
  ],
}

/** Whether this key combo conflicts with a browser built-in shortcut (per platform). */
export function browserShortcutConflictOf(keys: readonly string[], platform: PiShortcutPlatform): boolean {
  const signature = chordSignature(keys)
  if (!signature) return false
  return BROWSER_RESERVED[platform].some((reserved) => chordSignature(reserved) === signature)
}

/** Resolve shortcuts once per preference change. The app executes this
 * lookup on every keydown, including ordinary typing in the composer. */
export function shortcutIndex(map: SettingsShortcutMap, platform: PiShortcutPlatform) {
  const bindings = new Map<string, PiShortcutHit>()
  for (const item of shortcutBindingsOf(map)) {
    if (bindings.has(item.signature)) continue
    bindings.set(item.signature, { ...item, browserConflict: browserShortcutConflictOf(item.keys, platform) })
  }
  // The platform default is Ctrl+K on Linux and Windows. Respect any
  // explicit binding that already occupies that shortcut.
  const command = bindings.get(chordSignature(["⌘", "K"]))
  const keys = ["Ctrl", "K"]
  const signature = chordSignature(keys)
  if (platform === "other" && command?.id === "globalSearch" && !bindings.has(signature)) {
    bindings.set(signature, { ...command, keys, signature, browserConflict: false })
  }
  return bindings
}

export function shortcutHitOf(map: SettingsShortcutMap, event: PiShortcutEvent, platform: PiShortcutPlatform,
  index?: ReadonlyMap<string, PiShortcutHit>): PiShortcutHit | null {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return null
  const chord = chordOf(event)
  return chord ? (index ?? shortcutIndex(map, platform)).get(chordSignature(chord)) ?? null : null
}

/** Whether combo contains a strong modifier (Cmd / Ctrl / Alt); Shift alone does not count -- Shift+Enter etc. are input editing keys. */
export function shortcutHasStrongModifier(keys: readonly string[]): boolean {
  return keys.some((key) => key === "⌘" || key === "Ctrl" || key === "⌥")
}

export type PiShortcutFocus = "composer" | "editable" | "other"

/**
 * Focus protection:
 *   - In non-composer inputs: strong-modifier combos still dispatch; bare / Shift-only editing keys go to the input;
 *   - In composer: everything except Esc (stop generating, matching Esc layering) and strong-modifier combos goes to the input
 *     (Enter / Shift+Enter / Alt+Enter send / newline / queue are handled by the input itself);
 *   - Elsewhere: unrestricted.
 */
export function shortcutBlockedByFocus(keys: readonly string[], focus: PiShortcutFocus): boolean {
  if (focus === "other") return false
  if (shortcutHasStrongModifier(keys)) return false
  if (focus === "composer") {
    // Esc = stop generating (existing Esc layering); Tab / Shift+Tab = focus navigation, produces no text (default "Cycle thinking level" is Shift+Tab).
    return !(keys.includes("Esc") || keys.includes("Tab"))
  }
  return true
}

export interface PiShortcutOverlayState {
  menu: boolean
  sheet: boolean
  dialog: boolean
  palette: boolean
  /** Settings is a full-page push/overlay that handles its own keyboard (including shortcut recording); host yields. */
  settings: boolean
}

/** While a menu / dialog / panel / settings page is open, global host shortcuts yield to the overlay. */
export function shortcutBlockedByOverlay(state: PiShortcutOverlayState): boolean {
  return state.menu || state.sheet || state.dialog || state.palette || state.settings
}

/** Format keycaps as text: mac modifier symbols hug next key (CmdN, ShiftTab style), others join with "+" (Ctrl+L). */
function chordText(keys: readonly string[]): string {
  return keys.reduce((text, key, index) => (index === 0 || /^[⌘⇧⌥⌃]$/.test(keys[index - 1]) ? text + key : `${text}+${key}`), "")
}

/** Conflict notice text (shown once per combo per session, deduplicated by hook). */
export function browserShortcutHintOf(binding: PiShortcutBinding): string {
  return tpl`Shortcut ${chordText(binding.keys)} conflicts with a browser default shortcut and may be handled by the browser first; remap it in Settings › Shortcuts`
}

/* ------------------------------------------------------------------ */
/* 5. Appearance                                                       */
/* ------------------------------------------------------------------ */

export type PiAppearancePrefs = Pick<SettingsPrefs, "accent" | "fontSize" | "density" | "uiFont">

/** Appearance attributes mirrored by host onto <html>; pi-theme.css section 5 overrides tokens by attribute. */
export const PI_APPEARANCE_ATTRS = ["data-pi-accent", "data-pi-font-size", "data-pi-density", "data-pi-ui-font"] as const
export type PiAppearanceAttr = (typeof PI_APPEARANCE_ATTRS)[number]

/**
 * Appearance pref → <html> attribute value; null = omit. Original tokens are violet, standard size, compact, system font;
 * omitting those four leaves unchanged views pixel-identical.
 */
export function appearanceAttrsOf(prefs: PiAppearancePrefs): Record<PiAppearanceAttr, string | null> {
  return {
    "data-pi-accent": prefs.accent === "violet" ? null : prefs.accent,
    "data-pi-font-size": prefs.fontSize === "standard" ? null : prefs.fontSize,
    "data-pi-density": prefs.density === "compact" ? null : prefs.density,
    "data-pi-ui-font": prefs.uiFont === "system" ? null : prefs.uiFont,
  }
}

/* ------------------------------------------------------------------ */
/* 6. Auto-archive old sessions                                        */
/* ------------------------------------------------------------------ */

const DAY_MS = 86_400_000

/** Cutoff timestamp for auto-archive (ms); "never" or invalid timestamp returns null. */
export function autoArchiveCutoffMsOf(autoArchive: SettingsPrefs["autoArchive"], now: number): number | null {
  const days = autoArchive === "7d" ? 7 : autoArchive === "30d" ? 30 : 0
  if (days <= 0 || !Number.isFinite(now)) return null
  return now - days * DAY_MS
}

export interface AutoArchiveSessionCandidate {
  key: string
  updatedAt?: number | null
  active?: boolean
  online?: boolean
  pinned?: boolean
}

/**
 * Merge manually archived list + stale offline sessions matched by auto-archive policy.
 * Never auto-archive the open session, online/running sessions, pinned sessions, or sessions missing valid timestamps.
 */
export function effectiveSidebarArchivesOf(input: {
  restored?: Readonly<Record<string, number>>
  manualArchives: readonly string[]
  autoArchive: SettingsPrefs["autoArchive"]
  now: number
  sessions: readonly AutoArchiveSessionCandidate[]
  pins?: readonly string[]
}): string[] {
  const cutoff = autoArchiveCutoffMsOf(input.autoArchive, input.now)
  if (cutoff == null) return [...input.manualArchives]
  const seen = new Set(input.manualArchives)
  const pinnedSet = new Set(input.pins ?? [])
  const out = [...input.manualArchives]
  for (const session of input.sessions) {
    if (!session.key || seen.has(session.key)) continue
    if (session.active || session.online || session.pinned || pinnedSet.has(session.key)) continue
    const at = session.updatedAt
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue
    const restoredAt = input.restored?.[session.key] ?? 0
    if (at < cutoff && (restoredAt < cutoff || restoredAt > input.now + 60_000)) {
      seen.add(session.key)
      out.push(session.key)
    }
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 7. Session history retention filter                                 */
/* ------------------------------------------------------------------ */

/** Cutoff timestamp for retention duration (ms); forever or invalid value returns null. */
export function retentionCutoffMsOf(retention: SettingsRetention | string, nowMs: number): number | null {
  const days =
    retention === "30d"
      ? 30
      : retention === "90d"
        ? 90
        : retention === "180d"
          ? 180
          : retention === "1y"
            ? 365
            : 0
  if (days <= 0 || !Number.isFinite(nowMs)) return null
  return nowMs - days * DAY_MS
}

export interface RetentionSessionCandidate {
  id: string
  online?: boolean
  busy?: boolean
  updatedAt?: number | null
}

/**
 * Filter history sessions in sidebar/search by Settings > Data & Privacy retention period.
 * Always retain the open session, online/busy sessions, or entries lacking valid timestamps; never delete remote files.
 */
export function filterSessionsByRetention<T extends RetentionSessionCandidate>(
  sessions: readonly T[],
  retention: SettingsRetention | string,
  nowMs: number,
  currentRoomId?: string,
): T[] {
  const cutoff = retentionCutoffMsOf(retention, nowMs)
  if (cutoff === null) return [...sessions]
  return sessions.filter((session) => {
    if (currentRoomId && session.id === currentRoomId) return true
    if (session.online === true || session.busy === true) return true
    const at = session.updatedAt
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return true
    return at >= cutoff
  })
}
