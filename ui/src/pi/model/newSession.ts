/**
 * New-session page (plan §7.3 new-session / new-session-picker, P5.5 lane c; decision 12: pick folder -> write first message -> start pi on send; M-04).
 * Pure functions tested with node --test. Reads only raw relay fields (devices, rooms, sessionsByDevice).
 * P9 C (spec §5.5): widens "allowed" folders from Device.projects to folderAllowed (allow-list + browseRoots),
 * and adds deviceScopeLabel ("On this Mac") and homeShort (`~/` display).
 */
import { folderAllowed, pathKeyOf, pickDefaultDevice, roomDeviceId, samePath, underRoots, type Device, type RoomInfo, type SessionEntry } from "../../relay/devices.ts"
import { t, tpl } from "../../i18n/index.ts"

/** Comparison key for folder exclusion sets: the shared device-path rule
 *  (pathKeyOf). Without a platform it is the loose legacy rule. */
export function folderKeyOf(value: string, platform?: string | null): string {
  return pathKeyOf(value, platform)
}

function excludedKeysOf(exclude?: ReadonlySet<string>, platform?: string | null): ReadonlySet<string> | null {
  if (!exclude || exclude.size === 0) return null
  return new Set([...exclude].map((path) => folderKeyOf(path, platform)))
}

/**
 * Preselection: use the selected device if online, else pickDefaultDevice (most recently active online device).
 * Folder = most recently used folder on this device without an online running room (attaching to a running cwd returns already_running; integration test 10);
 * if all recent folders have running rooms (or none exist), pick the first allow-listed project without a running room;
 * if all allow-listed projects are also running, fall back to the most recent allowed folder, or the first allowed folder
 * (P9 C: falls back to the first browseRoot, i.e., home directory, when no allow-list projects exist).
 * `exclude` (F3): folders proven missing on the device (see
 * folderExistence.ts) are never preselected -- the allow-list check alone
 * cannot tell a deleted folder from a live one.
 */
export function newSessionDefaultsOf(
  input: {
    devices: readonly Device[]
    rooms: readonly Pick<RoomInfo, "online" | "deviceId" | "lastActivity" | "cwd">[]
    sessionsByDevice: Readonly<Record<string, readonly SessionEntry[]>>
    selectedDeviceId: string | null
  },
  exclude?: ReadonlySet<string>,
): { deviceId: string | null; folder: string | null } {
  const selected = input.devices.find((d) => d.id === input.selectedDeviceId)
  const deviceId = selected?.online ? selected.id : (pickDefaultDevice([...input.devices], [...input.rooms]) ?? selected?.id ?? input.devices[0]?.id ?? null)
  const device = input.devices.find((d) => d.id === deviceId)
  if (!device) return { deviceId, folder: null }
  const excluded = excludedKeysOf(exclude, device.platform)
  const kept = (cwd: string | undefined): cwd is string => !!cwd && !(excluded && excluded.has(folderKeyOf(cwd, device.platform)))
  const recent = recentFoldersOf(input.sessionsByDevice[device.id] ?? [], device, Infinity, exclude)
  const active = new Set<string>()
  for (const room of input.rooms) {
    if (room.online && room.cwd && roomDeviceId(room) === device.id) active.add(folderKeyOf(room.cwd, device.platform))
  }
  const idle = (cwd: string) => !active.has(folderKeyOf(cwd, device.platform))
  const pick = recent.find(idle) ?? device.projects.find((cwd) => kept(cwd) && idle(cwd))
  return { deviceId, folder: pick ?? recent[0] ?? device.projects.find(kept) ?? device.browseRoots?.find(kept) ?? null }
}

/** Online room for this device + folder (matches attach findOnline: same cwd online = already_running), or null.
 *  platform = device platform; omitted uses the loose legacy rule (equivalent slashes, case-insensitive). */
export function runningRoomOf<R extends Pick<RoomInfo, "online" | "deviceId" | "cwd">>(rooms: readonly R[], deviceId: string, cwd: string, platform?: string | null): R | null {
  return rooms.find((room) => room.online && !!room.cwd && roomDeviceId(room) === deviceId && samePath(room.cwd, cwd, platform)) ?? null
}

export function hasRunningRoom(rooms: readonly Pick<RoomInfo, "online" | "deviceId" | "cwd">[], deviceId: string, cwd: string, platform?: string | null): boolean {
  return runningRoomOf(rooms, deviceId, cwd, platform) !== null
}

/**
 * P9 C: recentFoldersOf accepts a device instead of just projects, filtering with folderAllowed (allow-list + browseRoots).
 * Passing a string array preserves the legacy projects-only behavior for existing callers.
 */
export type FolderScope = Pick<Device, "projects" | "browseRoots" | "platform"> | string[]

/** "Recent": this device's session folders sorted by updatedAt desc and deduplicated (e.g. D:/x and D:\x keep only the newest), keeping only folderAllowed folders;
 *  `exclude` (F3) also drops folders proven missing. */
export function recentFoldersOf(sessions: readonly Pick<SessionEntry, "cwd" | "updatedAt">[], scope: FolderScope, limit = 5, exclude?: ReadonlySet<string>): string[] {
  const platform = Array.isArray(scope) ? null : scope.platform
  const excluded = excludedKeysOf(exclude, platform)
  const projects = Array.isArray(scope) ? scope : scope.projects
  const roots = Array.isArray(scope) ? undefined : scope.browseRoots
  const allowed = new Set((projects ?? []).map(path => folderKeyOf(path, platform)))
  const seen = new Set<string>()
  const sorted = sessions.filter(s => s.cwd).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const out: string[] = []
  for (const s of sorted) {
    const key = folderKeyOf(s.cwd, platform)
    if (!key || seen.has(key) || excluded?.has(key)) continue
    seen.add(key)
    if (!allowed.has(key) && !underRoots(roots, s.cwd, platform)) continue
    out.push(s.cwd)
    if (out.length >= limit) break
  }
  return out
}

/** Session count per device (gray count on device menu rows; also used in display options device rows) */
export function sessionCountsOf(
  sessionsByDevice: Readonly<Record<string, readonly unknown[]>>,
  devices: readonly Pick<Device, "id">[],
  pages: Readonly<Record<string, { loaded: number; total: number }>> = {},
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const d of devices) {
    const page = pages[d.id]
    const remaining = page ? Math.max(0, page.total - page.loaded) : 0
    out[d.id] = (sessionsByDevice[d.id]?.length ?? 0) + remaining
  }
  return out
}

/** Keep folder after switching device if still allowed (allow-list or browseRoots); else pick first project (or first browseRoot).
 *  `exclude` (F3) treats missing folders as disallowed and skips them in fallback. */
export function folderForDevice(
  device: Pick<Device, "projects" | "browseRoots" | "platform"> | null | undefined,
  folder: string | null,
  exclude?: ReadonlySet<string>,
): string | null {
  if (!device) return null
  const excluded = excludedKeysOf(exclude, device.platform)
  const kept = (cwd: string | undefined): cwd is string => !!cwd && !(excluded && excluded.has(folderKeyOf(cwd, device.platform)))
  if (folder && kept(folder) && folderAllowed(device, folder)) return folder
  return device.projects.find(kept) ?? device.browseRoots?.find(kept) ?? null
}

/** Display name for platform (P9 D9): Relay-normalized macos / windows / linux, plus legacy darwin / win32 aliases */
const PLATFORM_NAME: Record<string, string> = {
  macos: "Mac",
  darwin: "Mac",
  mac: "Mac",
  windows: "Windows",
  win32: "Windows",
  win: "Windows",
  linux: "Linux",
}

function platformNameOf(platform: string | null | undefined): string {
  return PLATFORM_NAME[(platform || "").trim().toLowerCase()] ?? ""
}

/**
 * Device scope label (P9 D9 / spec §5.5):
 * "On this Mac" (or Windows / Linux) when it's the only device of that platform; "On MacBook Pro" when multiple devices share the platform.
 */
export function deviceScopeLabel(
  device: Pick<Device, "id" | "name" | "platform">,
  devices: readonly Pick<Device, "id" | "platform">[],
): string {
  const p = platformNameOf(device.platform)
  const key = p || (device.platform || "").trim().toLowerCase()
  const alone = !!p && devices.filter((d) => (platformNameOf(d.platform) || (d.platform || "").trim().toLowerCase()) === key).length === 1
  return alone ? tpl`On this ${p}` : tpl`On ${device.name || p || t("This device")}`
}

/** Display path: normalize backslashes to / and strip trailing slashes (preserving case) */
function displayPath(value: string): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
}

/**
 * Display helper (spec §5.5): shortens a path inside a browseRoot by replacing that root prefix with `~/` (default browseRoot is the home directory).
 * Paths outside browseRoots are returned as-is. Display only; never send the shortened result in commands.
 */
export function homeShort(path: string, roots: readonly string[] | null | undefined, platform?: string | null): string {
  const want = displayPath(path)
  if (!want) return ""
  let best = ""
  for (const root of roots || []) {
    const base = displayPath(root)
    if (!base || base === "/") continue
    if (underRoots([root], path, platform) && base.length > best.length) best = base
  }
  if (!best) return want
  const rest = want.slice(best.length).replace(/^\/+/, "")
  return rest ? `~/${rest}` : "~"
}

/** Starting status text: "Starting pi on MacBook Pro... 12s" (seconds omitted below 1s) */
export function startingText(deviceName: string, startedAt: number, now: number): string {
  const s = Math.max(0, Math.floor((now - startedAt) / 1000))
  return tpl`Starting pi on ${deviceName}…${s > 0 ? ` ${s}s` : ""}`
}

/** Disabled-send reason when device is offline */
export function offlineReasonOf(deviceName: string): string {
  return tpl`${deviceName} not connected · Go online to create a session`
}
