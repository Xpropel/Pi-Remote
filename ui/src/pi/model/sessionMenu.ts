/**
 * Session menu availability and disabled reasons (plan §7.1 session-menu, P5.3; extracted from legacy chat/sessionMenu.tsx rules). Pure functions loaded directly by node --test.
 * Key rules (matching chat/sessionMenu.tsx):
 *   - Current session cannot be deleted;
 *   - Loaded current session (active) uses room commands: rename / fork / clone / export / tree / compact require pi online;
 *   - Unloaded sessions (not active and not directly openable) use file commands: require file path, device roster, and device online;
 *   - Openable but non-current sessions must be opened first before room-level actions.
 * Additions in the new UI:
 *   - When busy (pi active in current session), rename / fork / clone / compact are disabled ("pi is busy; wait for this turn to finish", design session-menu states);
 *   - Unified multi-device sidebar: file commands target the selected device (useRelay.requireFileDevice), so rows on other devices must be opened first.
 * Deletion (P8 R25, 10-26 00:19): extension delete_session only deletes files in the answering pi's cwd session dir (cmdDeleteSession / jailSessionPath).
 *   So deletes route to an online room in the same cwd on that device (sessionDeleteRouteOf: prefer current room, else most recently active);
 *   sessions with their own online room (running) cannot be deleted.
/**
 * Deletion (P8 R25 -> P9 B, 10-26): after device confirms deletion, relay purges its copy (session.purge),
 * so deletion checks three paths in order:
 *   1. Target has its own online room (id === session id) -> running, cannot delete;
 *   2. Relay has session.purge, device is online, and attach advertises session.files -> send to device (attach deletes across the whole session root);
 *   3. Online room in the same cwd on that device -> legacy R25 path (extension deletes within its own session dir);
 *   4. Device offline -> "Device not connected; connect before deleting";
 *   5. Otherwise: relay has session.purge (old attach) -> "The attach window for this device needs updating",
 *      else legacy R25 "No pi is running in this project; can't delete it right now".
 * Refusals from extension / attach / relay are mapped to readable copy with raw message in parentheses (sessionDeleteErrorText).
 * Disabled reasons are exposed to screen readers via aria-describedby (see PiSessionMenu state).
 */
import { deviceErrorText, errorCode, roomDeviceId, samePath, type Device, type RoomInfo } from "../../relay/devices.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiSessionMenuKey = "open" | "rename" | "fork" | "clone" | "export" | "tab" | "tree" | "compact" | "copy-cwd" | "copy-id" | "delete"

export type PiSessionMenuItemState = { disabled: boolean; reason?: string }

export type PiSessionMenuInput = {
  row: { id: string; openable: boolean; path?: string; cwd?: string }
  /** relay.roomId ("" when no session selected) */
  currentRoomId: string
  /** relay.lazySession?.id: currently selected session is unloaded */
  lazySessionId: string | null
  authed: boolean
  /** pi in current room is online (relay.online) */
  online: boolean
  /** pi in current session is busy (relay.busy) */
  busy: boolean
  /** relay.deviceMode (device roster available) */
  deviceMode: boolean
  /** Device owning this row is online */
  deviceOnline: boolean
  /** Row belongs to the currently selected device */
  onSelectedDevice: boolean
  /** Whether to delete the session file on device disk too (false removes only from local list) */
  syncDeleteSession?: boolean
  /** Delete destination (output of sessionDeleteRouteOf) */
  deleteRoute: PiSessionDeleteRoute
}

/**
 * Deletion route (P9 B):
 * - running: an online room exists with the same id (pi currently has this session open);
 * - via: "device" = device-level delete_session (relay has session.purge, device online, attach has session.files);
 *   "room" = online room in the same cwd (legacy R25); null = cannot delete, reason in `reason`;
 * - roomId: target room when via="room" (prefers current room, else most recently active);
 * - reason: disabled reason when via=null (overridden by deleteRunning when running).
 */
export type PiSessionDeleteRoute = { running: boolean; via: "device" | "room" | null; roomId: string | null; reason?: string }

/** Room fields read by sessionDeleteRouteOf */
export type PiSessionDeleteRoom = Pick<RoomInfo, "id" | "online" | "deviceId" | "cwd" | "lastActivity">

/** Device fields read by sessionDeleteRouteOf (online flag and attach file capability) */
export type PiSessionDeleteDevice = (Pick<Device, "online" | "features"> & { platform?: string | null }) | null | undefined

export type PiSessionMenuModel = {
  /** Menu targets the currently selected session */
  current: boolean
  /** Current session and loaded (live room) */
  active: boolean
  items: Record<PiSessionMenuKey, PiSessionMenuItemState>
}

export const PI_MENU_REASON = {
  linkDown: t("Server disconnected"),
  busy: t("pi is busy; wait for this turn to finish"),
  hostDown: t("Local pi isn’t running"),
  openFirst: t("Open this session first"),
  noPath: t("This session has no file path"),
  noRoster: t("The current server doesn’t support operations on unloaded sessions"),
  deviceOffline: t("Device not connected"),
  otherDevice: t("Open the session on this device first"),
  current: t("Already the current session"),
  deleteCurrent: t("Can’t delete the current session; switch to another session first"),
  deleteRunning: t("Session is running and can’t be deleted"),
  deleteNoRoom: t("No pi is running in this project; can’t delete it right now"),
  deleteDeviceOffline: t("Device not connected; connect before deleting"),
  deleteNeedsUpdate: t("The attach window for this device needs updating"),
  noCwd: t("This session has no working directory"),
} as const

const ok: PiSessionMenuItemState = { disabled: false }
const off = (reason: string): PiSessionMenuItemState => ({ disabled: true, reason })

/**
 * Deletion route (P9 B, priority order matches file header):
 * 1. Target running (online room with same id) -> running;
 * 2. relay has session.purge, device online, features include session.files -> via "device";
 * 3. Online room on same device (roomDeviceId) and cwd (samePath, platform-aware) -> via "room" (current first, else most recent; R25);
 * 4. Device offline -> deleteDeviceOffline;
 * 5. Else: serverPurge true -> deleteNeedsUpdate, otherwise deleteNoRoom.
 */
export function sessionDeleteRouteOf(
  row: { id: string; deviceId: string; cwd?: string },
  rooms: readonly PiSessionDeleteRoom[],
  currentRoomId: string,
  device: PiSessionDeleteDevice,
  serverPurge: boolean,
): PiSessionDeleteRoute {
  if (rooms.some((room) => room.id === row.id && room.online)) return { running: true, via: null, roomId: null }
  const features = device?.features ?? []
  if (serverPurge && device?.online && features.includes("session.files")) return { running: false, via: "device", roomId: null }
  const cwd = row.cwd ?? ""
  const candidates = cwd
    ? rooms.filter((room) => room.online && room.id !== row.id && !!room.cwd && roomDeviceId(room) === row.deviceId && samePath(room.cwd, cwd, device?.platform))
    : []
  const current = currentRoomId ? candidates.find((room) => room.id === currentRoomId) : undefined
  const pick = current ?? candidates.reduce<PiSessionDeleteRoom | null>((best, room) => (!best || (room.lastActivity || 0) >= (best.lastActivity || 0) ? room : best), null)
  if (pick) return { running: false, via: "room", roomId: pick.id }
  if (!device?.online) return { running: false, via: null, roomId: null, reason: PI_MENU_REASON.deleteDeviceOffline }
  return { running: false, via: null, roomId: null, reason: serverPurge ? PI_MENU_REASON.deleteNeedsUpdate : PI_MENU_REASON.deleteNoRoom }
}

/**
 * Delete failure copy (R25 (c)): rewrite extension refusals into clear copy with the raw message in parentheses;
 * link/timeout errors reuse deviceErrorText prefixed with "Delete failed:".
 * See cmdDeleteSession, jailSessionPath, and sessionFileError in extension/pi-remote-sync.ts.
 */
export function sessionDeleteErrorText(error: unknown): string {
  const code = errorCode(error)
  // P9 B: three new device-level delete codes (relay routeDeleteSession / attach) per §4.1 table
  if (code === "cleanup_pending") return t("The session was removed on the host. Relay cleanup is pending and will retry automatically.")
  if (code === "session_running") return t("Delete failed: session is running and cannot be deleted")
  if (code === "device_update_required") return t("Delete failed: this device's connection window (attach) needs to be updated")
  if (code === "device_offline") return t("Delete failed: device is disconnected; reconnect it before deleting")
  // Extension internal error already starts with "Delete failed:" (cmdDeleteSession); strip so it isn't duplicated in parentheses
  const sourceMessage =
    error instanceof Error
      ? (typeof (error as Error & { rawMessage?: unknown }).rawMessage === "string"
          ? String((error as Error & { rawMessage?: unknown }).rawMessage)
          : error.message)
      : ""
  const rawOriginal = sourceMessage.replace(/^Delete failed:\s*/i, "")
  const raw = rawOriginal ? localizeServerMessage(rawOriginal) : ""
  let what: string | null = null
  if (code === "bad_args") {
    if (/out of bounds|outside (?:the )?(?:allowed|session)/i.test(rawOriginal)) what = t("Session is outside the deletable range")
    else if (/cannot delete (?:the )?current session/i.test(rawOriginal)) what = t("Session is running and can’t be deleted")
    else if (/\.jsonl|not a regular session file|target is a directory/i.test(rawOriginal)) what = t("This is not a session file")
    else what = t("Pi on the computer rejected this deletion")
  } else if (code === "not_found") what = t("The session file is already gone")
  else if (code === "not_ready") what = t("Pi for this project isn't ready yet")
  else if (code === "internal") what = /permission denied|EACCES|EPERM/i.test(rawOriginal) ? t("You don't have permission to delete this file") : t("Error deleting file on the computer")
  if (what) return raw ? tpl`Delete failed: ${what} (${raw})` : tpl`Delete failed: ${what}`
  const text = deviceErrorText(error)
  const localizedPrefix = t("Delete failed")
  const hasPrefix = text.toLowerCase().startsWith(localizedPrefix.toLowerCase()) || text.toLowerCase().startsWith("delete failed")
  return hasPrefix ? text : tpl`Delete failed: ${text}`
}

export function sessionMenuOf(input: PiSessionMenuInput): PiSessionMenuModel {
  const { row } = input
  const current = row.id === input.currentRoomId && !!input.currentRoomId
  const active = current && !input.lazySessionId
  const busyOps = active && input.busy

  /** Why file-level commands on an unloaded session are blocked (null = allowed) */
  const fileBlock = (): string | null => {
    if (!input.authed) return PI_MENU_REASON.linkDown
    if (row.openable) return PI_MENU_REASON.openFirst
    if (!row.path) return PI_MENU_REASON.noPath
    if (!input.deviceMode) return PI_MENU_REASON.noRoster
    if (!input.deviceOnline) return PI_MENU_REASON.deviceOffline
    if (!input.onSelectedDevice) return PI_MENU_REASON.otherDevice
    return null
  }
  /** Why room commands on the current session are blocked (null = allowed) */
  const roomBlock = (): string | null => {
    if (!input.authed) return PI_MENU_REASON.linkDown
    if (!input.online) return PI_MENU_REASON.hostDown
    return null
  }
  /** Room command when active, otherwise file-level command (rename / fork / export) */
  const either = (withBusy: boolean): PiSessionMenuItemState => {
    if (withBusy && busyOps) return off(PI_MENU_REASON.busy)
    const why = active ? roomBlock() : fileBlock()
    return why ? off(why) : ok
  }
  /** Allowed only on the loaded current session (clone / tree / compact) */
  const roomOnly = (withBusy: boolean): PiSessionMenuItemState => {
    if (withBusy && busyOps) return off(PI_MENU_REASON.busy)
    if (!active) return off(PI_MENU_REASON.openFirst)
    const why = roomBlock()
    return why ? off(why) : ok
  }

  const open: PiSessionMenuItemState = active
    ? off(PI_MENU_REASON.current)
    : row.openable || input.deviceOnline
      ? ok
      : off(PI_MENU_REASON.deviceOffline)

  // P9 round 1 review B3: check "session running" before "no file path". Running sessions are active rooms whose
  // list row may omit path, so reversing the order would show "no path" instead of "running".
  // Disconnected (linkDown) still takes precedence; list-only removal needs neither device online nor path.
  const syncDelete = input.syncDeleteSession !== false
  const del: PiSessionMenuItemState = current
    ? off(PI_MENU_REASON.deleteCurrent)
    : syncDelete && !input.authed
      ? off(PI_MENU_REASON.linkDown)
      : input.deleteRoute.running
        ? off(PI_MENU_REASON.deleteRunning)
        : !syncDelete
          ? ok
          : !row.path
            ? off(PI_MENU_REASON.noPath)
            : !input.deleteRoute.via
              ? off(input.deleteRoute.reason ?? PI_MENU_REASON.deleteNoRoom)
              : ok

  return {
    current,
    active,
    items: {
      open,
      rename: either(true),
      fork: either(true),
      clone: roomOnly(true),
      export: either(false),
      tab: ok,
      tree: roomOnly(false),
      compact: roomOnly(true),
      "copy-cwd": row.cwd ? ok : off(PI_MENU_REASON.noCwd),
      "copy-id": ok,
      delete: del,
    },
  }
}

/** Item count shown in menu header / sheet subtitle (e.g. "31 items"); omitted when 0 or absent */
export function sessionMenuCountText(messageCount: number | null | undefined): string | null {
  return typeof messageCount === "number" && messageCount > 0 ? tpl`${messageCount} items` : null
}

/**
 * Whether the menu target sits in a cross-device context: its row is not on
 * the currently selected device (or no device is selected yet, so nothing is
 * filtered away). Same scoping rule as the sidebar (v2.1.22 ruling): inside
 * one device the device name is redundant; in cross-device mixes (pending
 * inbox, global search) it is what identifies where the session lives.
 */
export function sessionMenuCrossDeviceOf(rowDeviceId: string, selectedDeviceId: string | null | undefined): boolean {
  return rowDeviceId !== (selectedDeviceId ?? null)
}

/**
 * Phone session-menu sheet subtitle: "directory · 31 items" in a single-device
 * context, "device/directory · 31 items" across devices. Returns null when
 * there is nothing to show.
 */
export function sessionMenuSubtitleOf(input: {
  deviceName?: string | null
  directoryName?: string | null
  messageCount?: number | null
  crossDevice: boolean
}): string | null {
  const where = (input.crossDevice ? [input.deviceName, input.directoryName] : [input.directoryName]).filter((part): part is string => !!part).join("/")
  const count = sessionMenuCountText(input.messageCount)
  const text = [where || null, count].filter((part): part is string => !!part).join(" · ")
  return text || null
}
