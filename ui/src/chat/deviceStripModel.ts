/**
 * Pure presentation logic for the device icon strip / session rows (no React dependency).
 *
 * Device display order: group by online/offline first (online first), then ascending by first connection time within each group.
 * First connection time comes from relay's persistent firstSeenAt; older relays/rows without it fall back to lastAttachAt without fabricating values.
 * lastSeen is kept only for type compatibility and no longer affects ordering; clicking a device only updates selected, not order.
 */
import {
  platformLabel,
  relativeTime,
  windowRemainText,
  type Device,
  type ListedSession,
} from "../relay/devices.ts"
import { t, tpl, getLanguage } from "../i18n/index.ts"

export const DEVICE_STRIP_LIMIT = 5
/** Desktop shell device strip / rail device stack limit (Section 2.3.3: up to 6, overflow shown as +N). */
export const SHELL_DEVICE_LIMIT = 6

export type StripDevice = Device & {
  /** Compat field; no longer used for sorting. */
  lastSeen?: number | null
}

export type DeviceGlyph = "laptop" | "monitor" | "terminal"

export type DeviceTooltipData = {
  name: string
  platform: string
  online: boolean
  status: string
  details: string[]
}

function stamp(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

/** Last active time (tooltip / compat): prefer optional lastSeen, then fall back to lastAttachAt. */
export function deviceActivityAt(device: StripDevice): number {
  return Math.max(stamp(device.lastSeen), stamp(device.lastAttachAt))
}

/** First connection time: prefer firstSeenAt; older data without it falls back to lastAttachAt without fabricating values. */
export function deviceFirstSeenAt(device: StripDevice): number {
  return stamp(device.firstSeenAt) || stamp(device.lastAttachAt)
}

/** Devices missing first connection time sort after those with a timestamp (0 does not compete as "earliest"). */
function firstSeenRank(device: StripDevice): number {
  return deviceFirstSeenAt(device) || Number.POSITIVE_INFINITY
}

/** Online first; within each group sort ascending by first connection time; break ties by name and id for stability. */
export function sortDevicesForStrip(devices: readonly StripDevice[]): StripDevice[] {
  return [...devices].sort((a, b) => {
    const online = Number(b.online) - Number(a.online)
    if (online) return online
    const firstA = firstSeenRank(a)
    const firstB = firstSeenRank(b)
    if (firstA !== firstB) return firstA < firstB ? -1 : 1
    return a.name.localeCompare(b.name, getLanguage()) || a.id.localeCompare(b.id)
  })
}

/** Icon strip defaults to first 5 devices; desktop shell passes 6. overflow is the remaining device count shown as +N. */
export function stripDeviceSelection(
  devices: readonly StripDevice[],
  limit = DEVICE_STRIP_LIMIT,
): {
  visible: StripDevice[]
  overflow: number
} {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEVICE_STRIP_LIMIT
  const sorted = sortDevicesForStrip(devices)
  return {
    visible: sorted.slice(0, max),
    overflow: Math.max(0, sorted.length - max),
  }
}

/** Platform to icon: macOS laptop, Windows monitor, Linux terminal; other platforms fall back to monitor. */
export function deviceGlyph(platform: string | null | undefined): DeviceGlyph {
  const key = (platform || "").trim().toLowerCase()
  if (key === "macos" || key === "darwin") return "laptop"
  if (key === "linux") return "terminal"
  return "monitor"
}

/**
 * Tooltip reads only real relay fields.
 * - Online: platform / connected / connected how long ago / connection window remaining (when windowExpiresAt exists)
 * - Offline: platform / not connected / last online (when lastAttachAt exists)
 * No RTT, throughput, or extrapolated uptime: relay does not send those fields.
 */
export function deviceTooltipData(device: StripDevice, now = Date.now()): DeviceTooltipData {
  const details: string[] = []
  if (device.online) {
    if (device.lastAttachAt) details.push(tpl`Connected at ${relativeTime(device.lastAttachAt, now)}`)
    if (device.windowExpiresAt != null) {
      const remain = windowRemainText(device.windowExpiresAt - now)
      details.push(remain === t("Expired") ? t("Connection window expired") : tpl`Connection window: ${remain} remaining`)
    }
  } else if (device.lastAttachAt) {
    details.push(tpl`Last online ${relativeTime(device.lastAttachAt, now)}`)
  }
  return {
    name: device.name,
    platform: platformLabel(device.platform),
    online: device.online,
    status: device.online ? t("Connected") : t("Not connected"),
    details,
  }
}

/** Checks only whether this row should show a spinner: active session uses relay.busy; other rows only count online row.busy. */
export function sessionShowsSpinner(
  row: Pick<ListedSession, "id" | "openable" | "busy">,
  activeRoomId: string,
  activeBusy: boolean,
): boolean {
  if (row.id === activeRoomId) return activeBusy
  return row.openable && row.busy
}
