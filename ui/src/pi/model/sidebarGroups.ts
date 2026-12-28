/**
 * Sidebar grouping (design §1.2, §3.3 session-list, §10; v1.2 D-07 / M-08, v1.3 R2-M-09). Single source of truth for product grouping:
 * since P3, piSessionGroups in adapters.ts delegates here where they overlap. Pure functions loaded directly by node --test.
 */
import { indexRoomAttention, type AttentionItem, type AttentionLookup } from "../../relay/attention.ts"
import { baseName, pathKeyOf, type Device, type ListedSession } from "../../relay/devices.ts"
import { rowMarkerOf, type PiRowMarkerKind } from "./rowMarker.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiGrouping = "device" | "flat"

/** Session needed by sidebar: ListedSession plus owning device (assembled per device by container). */
export type PiSidebarSession = Pick<ListedSession, "id" | "title" | "cwd" | "online" | "busy" | "updatedAt" | "openable"> & {
  deviceId: string
}
/** Devices passed in display order (sorted beforehand by sortShellDevices in container). */
export type PiSidebarDevice = Pick<Device, "id" | "name" | "online" | "projects" | "platform">

/** One session row; field names align with PiSessionRowData in components/pi/shared/types.ts (time filled by container via piRelativeTime(at, now)). */
export type PiSidebarRow = {
  id: string
  title: string
  marker: PiRowMarkerKind
  /** Raw timestamp for trailing time; omitted when absent (0 / missing) so trailing time is hidden (§1.9) */
  at?: number
  deviceId?: string
  dimmed?: boolean
  subtitle?: string
  trailingText?: string
  /** Tone of trailing text (P9 A, D1): attention = colored with --cw-pi-attention ("Needs reply"). */
  trailingTone?: "attention"
  platform?: string
}

export type PiSidebarGroup<Row = PiSidebarRow> = {
  key: string
  label: string
  deviceId: string
  cwd: string
  offline?: boolean
  rows: Row[]
  more?: number
  folderOnly?: boolean
  expanded?: boolean
  flat?: boolean
}

export type PiSidebarModel = {
  /** Needs-attention group rows (placed at top in both modes) */
  attentionRows: PiSidebarRow[]
  groups: PiSidebarGroup[]
  /** flat mode truncated past cap: trailing gray note "Showing latest 200 sessions" */
  truncated: boolean
}

export type PiSidebarOptions = {
  /** Device filter (device id); null = all devices */
  filter?: string | null
  grouping?: PiGrouping
  /** Group keys expanded past "More N" (`${deviceId}:${cwd}`); ignored in flat mode */
  expanded?: readonly string[]
  /** Visible rows per group in device mode (default 5) */
  maxRows?: number
  /** Row cap in flat mode (default 200) */
  limit?: number
}

export const PI_FLAT_GROUP_KEY = "flat"
export const PI_GROUP_ROWS = 5
export const PI_FLAT_LIMIT = 200

/** The server bounds a paged window. A second flat cap would silently
 * hide rows the user just requested. Keep normal folder folding until
 * the user expands the library, searches, or opens a complete list. */
export function sidebarLimits(page: { expanded?: boolean } | undefined, showAll: boolean): PiSidebarOptions {
  return {
    ...(showAll || page?.expanded ? { maxRows: Infinity } : {}),
    ...(showAll || page ? { limit: Infinity } : {}),
  }
}

/**
 * Group header text in device mode (v1.3 R2-M-09: removed grouping param): "Device/Dir"; Dir only when single device or filtered to one.
 * Reused directly as row subtitle in flat mode. When dir name is missing: short form returns null, long form returns device name only.
 */
export function groupHeaderOf(deviceCount: number, filter: string | null | undefined, device: Pick<Device, "name">, cwd: string): string | null {
  const dir = cwd ? baseName(cwd) : ""
  const short = deviceCount <= 1 || Boolean(filter)
  if (short) return dir || null
  return dir ? `${device.name}/${dir}` : device.name
}

/** Group key: same format as expanded stored in usePiUiState */
export function sidebarGroupKey(deviceId: string, cwd: string): string {
  return `${deviceId}:${cwd}`
}

/**
 * Trailing copy for waiting-for-reply rows (P9 A, D1): defaults to "Needs reply"; when this waiting item cannot be answered on web
 * (desktop only), shows "Reply on computer".
 */
export function waitingTrailingText(answerable: boolean | undefined): string {
  return answerable === false ? t("Waiting for your reply on the computer") : t("Waiting for your response")
}

function rowOf(session: PiSidebarSession, device: PiSidebarDevice, lookup: AttentionLookup): PiSidebarRow {
  const item = lookup(session.id, session.deviceId)
  const row: PiSidebarRow = {
    id: session.id,
    title: session.title,
    marker: rowMarkerOf(item, session.busy, session.online, session.openable),
    deviceId: device.id,
  }
  if (item?.kind === "waiting") {
    row.trailingText = waitingTrailingText(item.answerable)
    row.trailingTone = "attention"
  } else if (item?.kind === "error") {
    // Design D §2.4 tier 2: besides waiting, error rows also yield trailing time slot to status word; full timestamp goes in hover tooltip
    row.trailingText = t("Something went wrong")
  }
  if (session.updatedAt > 0) row.at = session.updatedAt
  if (!device.online) row.dimmed = true
  return row
}

/** Needs-attention group: one row per attention item; waiting shows "Needs reply" / "Reply on computer", disconnected device shows "Disconnected". */
function attentionRowsOf(attention: readonly AttentionItem[], devices: readonly PiSidebarDevice[]): PiSidebarRow[] {
  return attention.map((item) => {
    if (item.kind === "device-offline") {
      const device = devices.find((x) => x.id === item.deviceId)
      const row: PiSidebarRow = { id: item.key, title: item.title, marker: "idle", trailingText: t("Not connected") }
      if (device?.platform) row.platform = device.platform
      if (item.deviceId) row.deviceId = item.deviceId
      return row
    }
    const marker: PiRowMarkerKind = item.kind === "waiting" ? "waiting" : item.kind === "error" ? "error" : "unread"
    const row: PiSidebarRow = { id: item.roomId, title: item.title, marker }
    if (item.kind === "waiting") {
      row.trailingText = waitingTrailingText(item.answerable)
      row.trailingTone = "attention"
    } else if (item.kind === "error") {
      // Design D §2.4 tier 2: error rows also yield trailing time slot to status word; full timestamp goes in hover tooltip
      row.trailingText = t("Something went wrong")
    }
    if (item.at > 0) row.at = item.at
    if (item.deviceId) row.deviceId = item.deviceId
    return row
  })
}

/**
 * Rows shown in a collapsed group: first maxRows rows, plus trailing pending rows (needs reply / error, matching auto-expand rules) in original order;
 * remainder goes into "More N". Otherwise a pending row past maxRows would stay hidden even after auto-expanding.
 */
export function cappedGroupRows<T extends { id: string; deviceId?: string }>(sorted: readonly T[], maxRows: number, attention: readonly AttentionItem[]): T[] {
  return visibleGroupRows(sorted, maxRows, indexRoomAttention(attention))
}

function visibleGroupRows<T extends { id: string; deviceId?: string }>(sorted: readonly T[], maxRows: number, lookup: AttentionLookup) {
  if (sorted.length <= maxRows) return [...sorted]
  return sorted.filter((session, index) => {
    if (index < maxRows) return true
    const kind = lookup(session.id, session.deviceId)?.kind
    return kind === "waiting" || kind === "error"
  })
}

/**
 * Sessions -> sidebar model.
 * - device: grouped by (device, cwd), devices in input order, dirs in projects order (extra session dirs appended);
 *   within each group online first then updatedAt desc; shows maxRows (plus trailing pending rows, see cappedGroupRows) + more;
 *   groups in expanded show all rows (last row rendered as "Collapse" by PiSidebar);
 *   empty dirs become folder rows; offline devices dim the whole group (offline, rows dimmed).
 * - flat: single list sorted by updatedAt desc, no folding, no folder rows, capped at limit; rows carry subtitle (groupHeaderOf, appending " · Disconnected" when offline).
 * Sessions whose device is not in devices are omitted (no device means no owner; never guess).
 */
export function sidebarGroups(
  sessions: readonly PiSidebarSession[],
  devices: readonly PiSidebarDevice[],
  attention: readonly AttentionItem[],
  options: PiSidebarOptions = {},
): PiSidebarModel {
  const grouped = mapSidebarGroups(sessions, devices, attention, options, row => row)
  return { attentionRows: attentionRowsOf(attention, devices), ...grouped }
}

/** Keep the original grant and file attached through filtering and sorting.
 * A consumer can build just the visible rows without rejoining by session ID. */
export function mapSidebarGroups<T extends PiSidebarSession, Row>(
  sessions: readonly T[],
  devices: readonly PiSidebarDevice[],
  attention: readonly AttentionItem[],
  options: PiSidebarOptions,
  project: (row: PiSidebarRow, source: T, device: PiSidebarDevice, groupCwd: string) => Row,
): { groups: PiSidebarGroup<Row>[]; truncated: boolean } {
  const { filter = null, grouping = "device", expanded = [], maxRows = PI_GROUP_ROWS, limit = PI_FLAT_LIMIT } = options
  const shown = filter ? devices.filter((x) => x.id === filter) : devices
  const lookup = indexRoomAttention(attention)

  if (grouping === "flat") {
    const byDevice = new Map(shown.map(device => [device.id, device]))
    const all: { session: T; device: PiSidebarDevice }[] = []
    for (const session of sessions) {
      const device = byDevice.get(session.deviceId)
      if (device) all.push({ session, device })
    }
    all.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
    const visible = all.length <= limit ? all : all.slice(0, limit)
    const rows = visible.map(({ session, device }) => {
      const row = rowOf(session, device, lookup)
      const where = groupHeaderOf(shown.length, filter, device, session.cwd)
      if (where) row.subtitle = device.online ? where : tpl`${where} · Disconnected`
      return project(row, session, device, "")
    })
    const groups: PiSidebarGroup<Row>[] = rows.length ? [{ key: PI_FLAT_GROUP_KEY, label: "", deviceId: filter ?? "", cwd: "", rows, flat: true }] : []
    return { groups, truncated: all.length > limit }
  }

  // Large session lists (R4 perf): bucket sessions by device+cwd in one pass and record "cwds not in projects" in appearance order,
  // then assemble in device/dir order. Previously repeated filter over device*dir*sessions (2000 sessions / 20 devices ≈ 9.5ms, expand ≈ 18.6ms);
  // now O(sessions + groups).
  // Different spellings of the same dir (D:/x, D:\x, d:\x) merge by device platform (pathKeyOf); group cwd / key use allowlisted spelling, or first seen if absent.
  const platformOf = new Map(devices.map((device) => [device.id, device.platform]))
  const folderOf = (deviceId: string, cwd: string) => `${deviceId}\u0000${pathKeyOf(cwd, platformOf.get(deviceId))}`
  const byKey = new Map<string, T[]>()
  const extraCwdsOf = new Map<string, string[]>()
  for (const session of sessions) {
    const key = folderOf(session.deviceId, session.cwd)
    const bucket = byKey.get(key)
    if (bucket) {
      bucket.push(session)
      continue
    }
    byKey.set(key, [session])
    let extras = extraCwdsOf.get(session.deviceId)
    if (!extras) {
      extras = []
      extraCwdsOf.set(session.deviceId, extras)
    }
    extras.push(session.cwd)
  }

  const open = new Set(expanded)
  const groups: PiSidebarGroup<Row>[] = []
  for (const device of shown) {
    const extraCwds = extraCwdsOf.get(device.id) ?? []
    const cwds: string[] = []
    const listed = new Set<string>()
    for (const cwd of [...device.projects, ...extraCwds]) {
      const key = folderOf(device.id, cwd)
      if (listed.has(key)) continue
      listed.add(key)
      cwds.push(cwd)
    }
    for (const cwd of cwds) {
      const mine = byKey.get(folderOf(device.id, cwd)) ?? []
      mine.sort((a, b) => Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt)
      const key = sidebarGroupKey(device.id, cwd)
      const unfolded = open.has(key) && mine.length > maxRows
      const visible = unfolded || mine.length <= maxRows ? mine : visibleGroupRows(mine, maxRows, lookup)
      const group: PiSidebarGroup<Row> = {
        key,
        label: groupHeaderOf(shown.length, filter, device, cwd) ?? "",
        deviceId: device.id,
        cwd,
        rows: visible.map(session => project(rowOf(session, device, lookup), session, device, cwd)),
      }
      if (!device.online) group.offline = true
      if (mine.length > visible.length) group.more = mine.length - visible.length
      if (mine.length === 0) group.folderOnly = true
      if (unfolded) group.expanded = true
      groups.push(group)
    }
  }
  return { groups, truncated: false }
}
