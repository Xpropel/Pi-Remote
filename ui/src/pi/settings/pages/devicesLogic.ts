/**
 * Settings > Devices · pure display logic (no React / no DOM; directly loadable via node --test).
 *
 * Formats roster fields only: online/offline, last seen, platform, heartbeat latency.
 * Latency comes from relay keepalive ping/pong (`devices[].latencyMs`); missing sample / offline / old relay
 * always renders "Latency -", never fabricating latency or extrapolating from prior connections.
 */
import type { RoomEncReason } from "../../../relay/devices.ts"
import { t, tpl } from "../../../i18n/index.ts"

export type DevicePlatformKind = "mac" | "windows" | "linux" | "other"

export interface DeviceLike {
  name?: string | null
  platform?: string | null
  online?: boolean
  bridgeOnline?: boolean
  lastAttachAt?: number | null
  latencyMs?: number | null
}

/** "Test connection" round-trip scope: browser -> relay -> device -> back, not raw relay HTTP latency. */
export const DEVICE_RTT_SCOPE = t("Device ↔ server")

/** Device heartbeat latency: integer ms when online with a relay sample, else "Latency -". */
export function deviceLatencyTextOf(latencyMs: number | null | undefined): string {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) return t("Latency —")
  return tpl`Latency ${Math.round(latencyMs)}ms`
}

/** Display value for one "Test connection" RTT; clamp negative/non-finite values to 0 (guards odd performance clock skew). */
export function deviceRoundTripTextOf(ms: number | null | undefined): string {
  const value = typeof ms === "number" && Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0
  return `${value} ms`
}

/** Relay normalizes darwin/win32 to macos/windows; handle legacy values and casing here. */
export function devicePlatformKindOf(platform: string | null | undefined): DevicePlatformKind {
  const value = (platform ?? "").trim().toLowerCase()
  if (value === "macos" || value === "darwin" || value === "mac") return "mac"
  if (value === "windows" || value === "win32") return "windows"
  if (value === "linux") return "linux"
  return "other"
}

/** Platform display name; unknown platforms show raw relay value verbatim (or "Device" if empty). */
export function platformLabelOf(platform: string | null | undefined): string {
  const kind = devicePlatformKindOf(platform)
  if (kind === "mac") return "macOS"
  if (kind === "windows") return "Windows"
  if (kind === "linux") return "Linux"
  return (platform ?? "").trim() || t("Device")
}

export function deviceNameOf(device: DeviceLike): string {
  const name = (device.name ?? "").trim()
  return name || platformLabelOf(device.platform)
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function startOfDay(value: number): number {
  const date = new Date(value)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * Last seen: today / yesterday / M-D / YYYY-M-D + HH:mm.
 * Invalid timestamps return empty string so callers display "Offline" only without inventing a time.
 */
export function lastOnlineTextOf(at: number | null | undefined, now: number): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0 || !Number.isFinite(now)) return ""
  const date = new Date(at)
  const current = new Date(now)
  if (Number.isNaN(date.getTime())) return ""
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000)
  if (days === 0) return tpl`Today ${time}`
  if (days === 1) return tpl`Yesterday ${time}`
  if (date.getFullYear() === current.getFullYear()) return tpl`${date.getMonth() + 1}/${date.getDate()} ${time}`
  return tpl`${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${time}`
}

/* ---------------- Phase 4 T-1: plaintext-room list (settings > devices) ---------------- */

/** Structural subset of RoomInfo the plaintext list reads. */
export interface PlaintextRoomLike {
  id: string
  name?: string | null
  label?: string | null
  firstMessage?: string | null
  cwd?: string | null
  deviceId?: string
  enc?: boolean
  encReason?: RoomEncReason
}

/** The settings actions bound to a plaintext class (phase-4 design 2.5, action column). */
export type PlaintextRoomAction = "upgrade_device" | "view_backlog" | "orphan_disposal"

export interface PlaintextRoomGroup {
  /** Reason key, or "unknown" when the relay derived no class for the room. */
  key: RoomEncReason | "unknown"
  action: PlaintextRoomAction | null
  rooms: PlaintextRoomLike[]
}

/** The bound actions' button copy (phase-4 design 2.5, verbatim where the design quotes one). */
export const PLAINTEXT_ACTION_LABELS: Record<PlaintextRoomAction, string> = {
  upgrade_device: t("Upgrade this device"),
  view_backlog: t("View migration backlog"),
  orphan_disposal: t("Handle as an orphan room"),
}

const PLAINTEXT_GROUP_ORDER: Array<{ key: PlaintextRoomGroup["key"]; action: PlaintextRoomAction | null }> = [
  { key: "host_keyless", action: "upgrade_device" },
  { key: "awaiting_key", action: "view_backlog" },
  { key: "no_source", action: "orphan_disposal" },
  { key: "orphan", action: "orphan_disposal" },
  { key: "unknown", action: null },
]

/**
 * Plaintext rooms for the settings list, grouped by the relay's encReason.
 * Only enc === false rooms are listed: enc === undefined means the relay
 * never stated a state (old relay), so the room is not presented as
 * plaintext at all. A missing reason -- or "sealed" on a plaintext room,
 * which cannot hold -- lands in the undetermined group, which the page
 * titles with the legacy fallback label.
 */
export function plaintextRoomGroupsOf(rooms: readonly PlaintextRoomLike[] | null | undefined): PlaintextRoomGroup[] {
  const byKey = new Map<PlaintextRoomGroup["key"], PlaintextRoomLike[]>()
  for (const room of rooms ?? []) {
    if (!room || room.enc !== false) continue
    const reason = room.encReason
    const key: PlaintextRoomGroup["key"] = reason && reason !== "sealed" ? reason : "unknown"
    const list = byKey.get(key)
    if (list) list.push(room)
    else byKey.set(key, [room])
  }
  const out: PlaintextRoomGroup[] = []
  for (const { key, action } of PLAINTEXT_GROUP_ORDER) {
    const list = byKey.get(key)
    if (list && list.length) out.push({ key, action, rooms: list })
  }
  return out
}

/** Row title for the plaintext list: session name, else first message, else label, else folder name, else short id. */
export function plaintextRoomTitleOf(room: PlaintextRoomLike): string {
  const name = (room.name ?? "").trim()
  if (name) return name
  const first = (room.firstMessage ?? "").trim()
  if (first) return first
  const label = (room.label ?? "").trim()
  if (label) return label
  const cwd = (room.cwd ?? "").trim()
  if (cwd) return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd
  return room.id.slice(0, 8)
}

/** Device row status: e.g. `Online · Current device` / `Offline · Last seen yesterday 21:40`. */
export function deviceStatusTextOf(device: DeviceLike, current: boolean, now: number): string {
  if (device.online === true) {
    // Attach window connected but no pi bridge (extension) authenticated:
    // the device cannot mirror or deliver anything, so it must not read as
    // plainly online (A3-F1). Old relays omit bridgeOnline; only an explicit
    // false is the degraded state.
    if (device.bridgeOnline === false) return current ? t("Online only in remote window · Current device") : t("Online in remote window only")
    return current ? t("Online · Current device") : t("Online")
  }
  const last = lastOnlineTextOf(device.lastAttachAt, now)
  return last ? tpl`Offline · Last online ${last}` : t("Offline")
}
