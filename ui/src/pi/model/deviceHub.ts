/**
 * Pure-function model for post-login DeviceHub (directly loadable by node --test).
 * - Decides whether to show the device picker after login / on initial root open in product mode;
 * - Summarizes each device's online status, running/past session counts, workspace labels, and latest session title.
 */
import { piBaseName } from "../../components/pi/shared/format.ts"
import type { Device, RoomInfo, SessionEntry } from "../../relay/devices.ts"
import { sortShellDevices } from "../../shell/deviceStripModel.ts"
import { sidebarSessionsOf, type PiDeviceListedSession } from "./sidebarSource.ts"
import { t, tpl } from "../../i18n/index.ts"

export const DEVICE_HUB_PICKED_KEY = "pi_remote_hub_picked"

export type PiDevicePlatformKind = "mac" | "linux" | "windows" | "other"

export interface PiDeviceHubCard {
  id: string
  name: string
  platform: string
  platformKind: PiDevicePlatformKind
  platformLabel: string
  online: boolean
  selected: boolean
  runningCount: number
  liveRoomCount: number
  sessionCount: number
  folders: string[]
  recentTitle: string | null
  activityLabel: string
}

/** Whether the URL query contains a deep link (non-empty ?session= or ?device=). */
export function hasHubDeepLink(search: string): boolean {
  const raw = search.startsWith("?") ? search.slice(1) : search
  if (!raw) return false
  const params = new URLSearchParams(raw)
  const session = (params.get("session") ?? "").trim()
  const device = (params.get("device") ?? "").trim()
  return Boolean(session || device)
}

/** Auto-opens DeviceHub only in product mode, non-static stage, authenticated, no deep link, and either startView="hub" or no device picked yet in this tab. */
export function shouldAutoOpenDeviceHub(input: {
  isProduct: boolean
  isStatic: boolean
  token: string
  search: string
  hubPicked: boolean
  startView?: string
}): boolean {
  if (!(input.isProduct && !input.isStatic && input.token.trim().length > 0 && !hasHubDeepLink(input.search))) {
    return false
  }
  if (input.hubPicked) return false
  if (input.startView === "last" || input.startView === "list") return false
  return true
}

export function readDeviceHubPicked(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    return storage?.getItem(DEVICE_HUB_PICKED_KEY) === "1"
  } catch {
    return false
  }
}

export function writeDeviceHubPicked(picked: boolean, storage?: Pick<Storage, "setItem" | "removeItem"> | null): void {
  try {
    if (!storage) return
    if (picked) storage.setItem(DEVICE_HUB_PICKED_KEY, "1")
    else storage.removeItem(DEVICE_HUB_PICKED_KEY)
  } catch {
    // Ignore private mode or restricted storage
  }
}

export function platformKindOf(platform?: string | null): PiDevicePlatformKind {
  const p = (platform ?? "").trim().toLowerCase()
  if (p === "darwin" || p.includes("mac")) return "mac"
  if (p.includes("win")) return "windows"
  if (p.includes("linux")) return "linux"
  return "other"
}

export function platformLabelOf(platform?: string | null): string {
  switch (platformKindOf(platform)) {
    case "mac":
      return "macOS"
    case "windows":
      return "Windows"
    case "linux":
      return "Linux"
    default:
      return t("Remote host")
  }
}

function collectFolders(device: Device, sessions: readonly PiDeviceListedSession[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string | null | undefined) => {
    const clean = (raw ?? "").trim()
    if (!clean) return
    const label = piBaseName(clean) || clean
    if (seen.has(label)) return
    seen.add(label)
    out.push(label)
  }
  for (const s of sessions) push(s.cwd)
  for (const p of device.projects) push(p)
  for (const r of device.browseRoots) push(r)
  return out.slice(0, 3)
}

/** Build display card models for each device, ordered online-first then by first connection. */
export function deviceHubCardsOf(input: {
  devices: readonly Device[]
  rooms: readonly RoomInfo[]
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[] | undefined>>
  selectedDeviceId: string | null
}): PiDeviceHubCard[] {
  const sorted = sortShellDevices(input.devices)
  const allSessions = sidebarSessionsOf(sorted, input.rooms, input.sessionsByDevice)
  const sessionsByDev = new Map<string, PiDeviceListedSession[]>()
  for (const s of allSessions) {
    const list = sessionsByDev.get(s.deviceId)
    if (list) list.push(s)
    else sessionsByDev.set(s.deviceId, [s])
  }
  return sorted.map((device) => {
    const devSessions = sessionsByDev.get(device.id) ?? []
    const devRooms = input.rooms.filter((r) => r.deviceId === device.id && r.online)
    const runningCount = devRooms.filter((r) => r.busy).length
    const liveRoomCount = devRooms.length
    const sessionCount = devSessions.length
    const recentTitle = devSessions[0]?.title?.trim() || null
    const folders = collectFolders(device, devSessions)
    const activityLabel =
      runningCount > 0
        ? tpl`${runningCount} sessions running`
        : device.online && sessionCount > 0
          ? tpl`${sessionCount} sessions · Ready anytime`
          : device.online
            ? t("Online · You can create a new session")
            : sessionCount > 0
              ? tpl`Offline · ${sessionCount} past sessions`
              : t("Not currently connected")
    return {
      id: device.id,
      name: device.name,
      platform: device.platform || "other",
      platformKind: platformKindOf(device.platform),
      platformLabel: platformLabelOf(device.platform),
      online: device.online,
      selected: device.id === input.selectedDeviceId,
      runningCount,
      liveRoomCount,
      sessionCount,
      folders,
      recentTitle,
      activityLabel,
    }
  })
}
