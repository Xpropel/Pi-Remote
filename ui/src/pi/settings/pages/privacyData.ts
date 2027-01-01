import { t } from "../../../i18n/index.ts"
import { LANGUAGE_LABELS } from "../../../i18n/locale.ts"
import { roomDeviceId } from "../../../relay/devices.ts"
import { historyRevision } from "../../../relay/data/sessionAccess.ts"
import type { Relay } from "../../../relay/useRelay.ts"
import {
  SETTINGS_ACCENT_LABELS, SETTINGS_DENSITY_LABELS, SETTINGS_RETENTION_LABELS, SETTINGS_SHORTCUT_ACTIONS, type SettingsPrefs,
} from "../types.ts"
import { PORTABLE_FIELDS, type ExportSessionLike, type PortableField, type PortablePrefs } from "./dataTools.ts"

type View = Pick<Relay, "selectedDevice" | "selectedDeviceId" | "rooms" | "online" | "browserOnline" | "authed" |
  "roomId" | "roomCryptoStatus" | "lazySession" | "sidebarOwner" | "settingsSession" | "listedSessions" | "sessionsByDevice">

export const RETENTION_NOTE = t("This range hides older inactive sessions in lists and search. It does not delete files.")
export const DELETE_NOTE = t("When on, deleting a session asks to remove its Pi file. When off, the session is hidden only in this browser.")

export const EXPORT_CHARS = 500_000

/** Only accept the complete response Pi reported. An error object or an
 * inconsistent length must never become a successful empty download. */
export function branchForExport(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("format" in raw) || raw.format !== "text" ||
      !("chars" in raw) || typeof raw.chars !== "number" || !Number.isSafeInteger(raw.chars) ||
      !("truncated" in raw) || raw.truncated !== (raw.chars > EXPORT_CHARS) ||
      !("text" in raw) || typeof raw.text !== "string" || raw.text.length !== Math.min(raw.chars, EXPORT_CHARS)) return null
  return { text: raw.text, truncated: raw.truncated }
}

/** Only report encryption for a confirmed live room, never infer it from
 * the viewer login, a saved preview or another computer's preferences. */
export function transferTarget(relay: View) {
  const device = relay.selectedDevice
  const revision = historyRevision(device ?? undefined)
  const room = relay.authed && relay.online && !relay.lazySession
    ? relay.rooms.find(row => row.id === relay.roomId && row.online && !row.previewOnly)
    : undefined
  const ownerMatches = !device?.accountId || device.accountId === relay.sidebarOwner?.accountId
  const live = room && ownerMatches && (!device || roomDeviceId(room) === device.id) &&
    (!room.accountId || room.accountId === relay.sidebarOwner?.accountId) ? room : undefined
  const owner = JSON.stringify([
    relay.settingsSession.id, relay.sidebarOwner?.relayId, relay.sidebarOwner?.accountId, relay.authed,
    relay.selectedDeviceId, revision, relay.roomId, live?.hostRevision, live?.clearedAt, live?.enc, relay.roomCryptoStatus,
  ])
  return {
    owner, live,
    index: ownerMatches && relay.authed && !!revision && !!device && device.id === relay.selectedDeviceId &&
      relay.listedSessions.some(row => row.accessRevision === revision),
    body: !!live && relay.browserOnline && (live.enc === false || (live.enc === true && relay.roomCryptoStatus === "ready")),
  }
}

/** A displayed title may be derived from the first message or a folder.
 * Metadata-only exports can contain explicit names, never those fallbacks. */
export function indexForExport(relay: View): ExportSessionLike[] {
  const deviceId = relay.selectedDeviceId
  const revision = historyRevision(relay.selectedDevice ?? undefined)
  if (!deviceId || !revision || !transferTarget(relay).index) return []
  const names = new Map<string, string>()
  for (const entry of relay.sessionsByDevice[deviceId] ?? []) {
    if (entry.name) names.set(entry.id, entry.name)
  }
  for (const room of relay.rooms) {
    if (room.previewOnly || !room.name || roomDeviceId(room) !== deviceId) continue
    if (room.accountId && room.accountId !== relay.sidebarOwner?.accountId) continue
    names.set(room.id, room.name)
  }
  return relay.listedSessions.filter(row => row.accessRevision === revision).map(row => ({
    id: row.id, deviceId, title: names.get(row.id), online: row.online, updatedAt: row.updatedAt,
  }))
}

const LABEL = {
  startView: t("Open on launch"), sidebarPersistentSearch: t("Keep search box visible in sidebar"),
  language: t("Interface language"), sendKey: t("Send messages"), autoScroll: t("Automatically scroll to bottom while generating"),
  autoArchive: t("Automatically archive completed sessions"), newSessionAutoTitle: t("Automatically generate titles for new sessions"),
  appearanceTheme: t("Light / dark"), accent: t("Accent color"), fontSize: t("Font size"), density: t("Interface density"),
  reducedMotion: t("Reduce animations"), contentWidth: t("Content column width"), uiFont: t("Interface font"), monoFont: t("Monospace font"),
  notifyWaiting: t("When waiting for your response"), notifyError: t("On error"), notifyComplete: t("When task is complete"),
  notifyOnlyWhenAway: t("Only when I’m away from the page"), notifySound: t("Notification sound"), notifyBadge: t("Unread tab badge"),
  retention: t("Local history retention"), privacyMode: t("Privacy mode"), usageMetric: t("Metric"), usageRange: t("View"),
  monthlyTokenBudget: t("Monthly token budget"),
} satisfies Record<Exclude<PortableField, "shortcuts">, string>

const DISPLAY: Record<string, string> = {
  ...LANGUAGE_LABELS, ...SETTINGS_ACCENT_LABELS, ...SETTINGS_DENSITY_LABELS, ...SETTINGS_RETENTION_LABELS,
  light: t("Light"), dark: t("Dark"), system: t("Follow system"), small: t("Small"), large: t("Large"),
  last: t("Last session"), list: t("New session page"), hub: t("Device selection page"),
  enter: t("Enter to send"), "ctrl-enter": t("Ctrl + Enter to send"), never: t("Never"),
  tokens: "Token", messages: t("Message count"), sessions: t("Session count"), daily: t("Daily"),
  weekly: t("Weekly"), cumulative: t("Total"), inter: "Inter", geist: "Geist", "jetbrains-mono": "JetBrains Mono",
}

function settingValue(key: PortableField, value: unknown) {
  if (typeof value === "boolean") return value ? t("Enabled") : t("Disabled")
  if (key === "autoArchive" && value === "7d") return t("After 7 days")
  if (key === "autoArchive" && value === "30d") return t("After 30 days")
  return DISPLAY[String(value)] ?? String(value)
}

export function preferenceChanges(current: SettingsPrefs, patch: PortablePrefs) {
  const changes: { id: string; label: string; before: string; after: string }[] = []
  for (const field of PORTABLE_FIELDS) {
    if (!Object.hasOwn(patch, field)) continue
    if (field === "shortcuts") {
      for (const { id, label } of SETTINGS_SHORTCUT_ACTIONS) {
        const before = current.shortcuts[id].join(" + ")
        const after = patch.shortcuts?.[id]?.join(" + ")
        if (after && before !== after) changes.push({ id, label, before, after })
      }
    } else if (current[field] !== patch[field]) {
      changes.push({ id: field, label: LABEL[field], before: settingValue(field, current[field]), after: settingValue(field, patch[field]) })
    }
  }
  return changes
}
