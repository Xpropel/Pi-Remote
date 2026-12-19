/**
 * Presentation adapters (P3.3: pure functions moved from shared/mock.ts; all params are required and read no gallery data).
 * Converts relay-shaped data (PiDeviceSession, PiAttentionItem, PiDevice, PiLinkView) into sidebar / account view data.
 * Gallery screens fill gallery defaults via same-named wrappers in fixtures/gallery/shared.ts.
 * Product grouping lives in ui/src/pi/model/sidebarGroups.ts; since P5 (lane a), piSessionGroups delegates there to share one implementation.
 */
import { sidebarGroups, type PiSidebarGroup, type PiSidebarRow } from "@/pi/model/sidebarGroups"
import { piAgo, piRelativeTime } from "./format"
import type {
  PiAttentionItem,
  PiDevice,
  PiDeviceSession,
  PiGrouping,
  PiLinkSummary,
  PiLinkView,
  PiListedSession,
  PiRowMarkerKind,
  PiSessionGroup,
  PiSessionRowData,
} from "./types"
import { t, tpl } from "../../../i18n/index.ts"

/**
 * Leading row marker (rowMarkerOf(attention, busy, online, loaded) in product, design section 10):
 * waiting > error > running > unread > unloaded > idle.
 */
export function piRowMarkerOf(row: Pick<PiListedSession, "id" | "busy" | "openable">, attention: PiAttentionItem[]): PiRowMarkerKind {
  const mine = attention.filter((a) => a.roomId === row.id)
  if (mine.some((a) => a.kind === "waiting")) return "waiting"
  if (mine.some((a) => a.kind === "error")) return "error"
  if (row.busy) return "running"
  if (mine.some((a) => a.kind === "done")) return "unread"
  if (!row.openable) return "unloaded"
  return "idle"
}

/** Session row: marker, trailing relative time (plus full timeLabel for screen readers); dimmed when its device is offline (not dimmed if device isn't in devices list) */
export function piSessionRow(x: PiDeviceSession, now: number, attention: PiAttentionItem[], devices: PiDevice[]): PiSessionRowData {
  const device = devices.find((d) => d.id === x.deviceId)
  return {
    id: x.id,
    title: x.title,
    marker: piRowMarkerOf(x, attention),
    time: piRelativeTime(x.updatedAt, now),
    timeLabel: piAgo(x.updatedAt, now) || undefined,
    deviceId: x.deviceId,
    dimmed: device ? !device.online : false,
  }
}

/** Rows for the Needs Attention group (one row per attention item; offline device items swap marker to device icon with trailing gray "Not connected") */
export function piAttentionRows(attention: PiAttentionItem[], now: number, devices: PiDevice[]): PiSessionRowData[] {
  return attention.map((a) => {
    if (a.kind === "device-offline") {
      const device = devices.find((x) => x.id === a.deviceId)
      return { id: a.key, title: a.title, marker: "idle", platform: device?.platform ?? "", trailingText: t("Not connected"), deviceId: a.deviceId ?? undefined }
    }
    const marker: PiRowMarkerKind = a.kind === "waiting" ? "waiting" : a.kind === "error" ? "error" : "unread"
    return {
      id: a.roomId,
      title: a.title,
      marker,
      time: a.at ? piRelativeTime(a.at, now) : undefined,
      timeLabel: a.at ? piAgo(a.at, now) : undefined,
      deviceId: a.deviceId ?? undefined,
      // Design D section 2.4 layer 2: error rows yield trailing time slot to status copy (row component prefers trailingText); full time stays in time/timeLabel
      ...(a.kind === "error" ? { trailingText: t("Something went wrong") } : {}),
    }
  })
}

export interface PiGroupOptions {
  sessions: PiDeviceSession[]
  devices: PiDevice[]
  attention: PiAttentionItem[]
  now: number
  /** Filter to this device only: group headers show directory name only */
  deviceId?: string | null
  /** Max rows per group; remainder folds into "More N" (default 5) */
  maxRows?: number
  /** v1.2 (D-07): grouping mode, default "device"; "flat" = single list sorted descending by updatedAt */
  grouping?: PiGrouping
  /** v1.2 (M-08): group keys (`${deviceId}:${cwd}`) with "More N" expanded, showing all rows plus a "Collapse" footer; ignored in flat mode */
  expanded?: string[]
  /** Row cap in flat mode (default 200, design section 3.3) */
  limit?: number
}
/** Key for the single group in flat mode */
export const PI_FLAT_GROUP_KEY = "flat"
/** Model row (trailing timestamp) -> component row (piRelativeTime short string + piAgo full string for screen readers) */
export function piSidebarRowData(row: PiSidebarRow, now: number): PiSessionRowData {
  const { at, ...rest } = row
  return at ? { ...rest, time: piRelativeTime(at, now), timeLabel: piAgo(at, now) || undefined } : rest
}

/** Model group -> component group (maps rows only; group fields share names) */
export function piSidebarGroupData(group: PiSidebarGroup, now: number): PiSessionGroup {
  return { ...group, rows: group.rows.map((row) => piSidebarRowData(row, now)) }
}

/**
 * Groups by (device, cwd): since P5 delegates to pi/model/sidebarGroups.ts (one implementation shared by gallery and product), only formatting timestamps here
 * into short/full strings. Rules: devices follow devices order (online first), groups follow device projects order; online rows first, then updatedAt desc;
 * with one device or an active device filter, headers show directory name only (design section 1.2); flat (D-07) sorts descending by updatedAt with "device/dir" subtitles.
 */
export function piSessionGroups(opts: PiGroupOptions): PiSessionGroup[] {
  const { sessions, devices, attention, now, deviceId = null, maxRows = 5, grouping = "device", expanded = [], limit = 200 } = opts
  const model = sidebarGroups(sessions, devices, attention, { filter: deviceId, grouping, expanded, maxRows, limit })
  return model.groups.map((group) => piSidebarGroupData(group, now))
}

/** Connection summary for account area / list status */
export function piLinkSummary(link: PiLinkView, devices: PiDevice[]): PiLinkSummary {
  switch (link.kind) {
    case "ok": {
      if (devices.length === 0) return { kind: "ok", text: t("Connected · no devices yet") }
      const online = devices.filter((x) => x.online).length
      return { kind: "ok", text: online ? tpl`Connected · ${online} devices online` : tpl`Connected · all ${devices.length} devices offline` }
    }
    case "first":
      return { kind: "first", text: t("Connecting…") }
    case "waiting":
      return { kind: "waiting", text: t("Disconnected from server") }
    case "reconnecting":
      return { kind: "reconnecting", text: t("Reconnecting…") }
  }
}

/**
 * Attention list after opening roomId (design section 5): entering a session clears its "done / error" items; "waiting" stays until answered.
 * When a screen has an active session, pass this to both PiSidebar attention and piSessionGroups({ attention }).
 */
export function piAttentionOnOpen(roomId: string | null | undefined, attention: PiAttentionItem[]): PiAttentionItem[] {
  if (!roomId) return attention
  return attention.filter((a) => !(a.roomId === roomId && a.kind !== "waiting"))
}

/**
 * Attention count for other sessions (badge on mobile conversation back button): excludes current session items;
 * when currentDeviceId is supplied, also excludes "device-offline" for the current session's device (the page already states it is offline).
 */
export function piOtherAttentionCount(currentRoomId: string, attention: PiAttentionItem[], currentDeviceId?: string | null): number {
  return attention.filter(
    (a) => a.roomId !== currentRoomId && !(a.kind === "device-offline" && currentDeviceId != null && a.deviceId === currentDeviceId),
  ).length
}
