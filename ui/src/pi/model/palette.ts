/**
 * Command palette (plan §7.3 command-palette, P5.5 line c; design G01 G07 B14). Pure functions, loaded directly by node --test.
 * Command group uses the 9 design commands (keycaps computed via shortcuts.ts); session group merges sessions across all devices (mergeDeviceSessions),
 * leading markers reflect real attention (attentionForRoom + rowMarkerOf), group label "device/dir".
 */
import { attentionForRoom, type AttentionItem } from "../../relay/attention.ts"
import { attributeSessionsAcrossDevices, baseName, mergeDeviceSessions, pathKeyOf, type Device, type ListedSession, type RoomInfo, type SessionEntry } from "../../relay/devices.ts"
import type { BodySearchPage } from "../../shell/searchModel.ts"
import { paletteMatches } from "./composerInput.ts"
import { rowMarkerOf, type PiRowMarkerKind } from "./rowMarker.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiPaletteIcon = "new" | "sidebar" | "pane" | "compact" | "regenerate" | "tree" | "usage" | "inspect" | "settings"
export type PiPaletteCommand = { key: string; label: string; icon: PiPaletteIcon }

/** Command group (design c/command-palette). ⌘K opens only this (D-01) */
export const PI_PALETTE_COMMANDS: readonly PiPaletteCommand[] = [
  { key: "new", label: t("New session"), icon: "new" },
  { key: "sidebar", label: t("Toggle sidebar"), icon: "sidebar" },
  { key: "pane", label: t("Open / close right panel"), icon: "pane" },
  { key: "compact", label: t("Compact context"), icon: "compact" },
  { key: "regenerate", label: t("Regenerate answer"), icon: "regenerate" },
  { key: "tree", label: t("Session tree"), icon: "tree" },
  { key: "usage", label: t("Usage"), icon: "usage" },
  { key: "inspect", label: t("Inspect local information"), icon: "inspect" },
  { key: "settings", label: t("Settings"), icon: "settings" },
]

/** Recent session count when query is empty (design: 4); show the first 50 after matching */
export const PALETTE_RECENT = 4
export const PALETTE_SESSIONS_MAX = 50

export type PiPaletteSession = {
  id: string
  title: string
  marker: PiRowMarkerKind
  /** "device/dir" */
  group: string
  deviceId: string
  updatedAt: number
  /** Raw row (passed to selectRoom / selectListedSession on execute) */
  row: ListedSession
}

/**
 * Sessions across all devices (per-device mergeDeviceSessions): current session first (design c/command-palette leads with r-s1),
 * remainder sorted by most recent activity descending, capped at PALETTE_SESSIONS_MAX.
 */
export function paletteSessionsOf(input: {
  devices: readonly Device[]
  rooms: readonly RoomInfo[]
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[]>>
  attention: readonly AttentionItem[]
  currentRoomId?: string | null
  query?: string
  limit?: number
}): PiPaletteSession[] {
  // Same cross-device attribution as the sidebar (B-1): a session two
  // devices claim is offered once, under its owning device.
  const deviceById = new Map(input.devices.map((device) => [device.id, device]))
  const tagged: (ListedSession & { deviceId: string })[] = []
  for (const device of input.devices) {
    for (const s of mergeDeviceSessions(device, [...input.rooms], [...(input.sessionsByDevice[device.id] ?? [])])) {
      tagged.push({ ...s, deviceId: device.id })
    }
  }
  const rows: PiPaletteSession[] = []
  for (const s of attributeSessionsAcrossDevices(tagged)) {
    const { deviceId, ...row } = s
    const device = deviceById.get(deviceId)
    const group = `${device?.name ?? deviceId}/${baseName(s.cwd)}`
    if (input.query && !paletteMatches(input.query, s.title, group, s.cwd, s.firstMessage)) continue
    const marker = rowMarkerOf(attentionForRoom(input.attention, s.id), s.busy, s.online, s.openable)
    rows.push({ id: s.id, title: s.title, marker, group, deviceId, updatedAt: s.updatedAt ?? 0, row })
  }
  const current = input.currentRoomId ?? ""
  return rows
    .sort((a, b) => (a.id === current ? -1 : b.id === current ? 1 : b.updatedAt - a.updatedAt))
    .slice(0, input.limit ?? PALETTE_SESSIONS_MAX)
}

/** One body-search hit as a palette row (A-3: the palette's lower "body matches" section). */
export type PiPaletteBodyHit = {
  accessRevision?: string
  id: string
  title: string
  /** "device name / directory name", same shape as the session rows */
  group: string
  /** First matching snippet ("" when the extension sent none) */
  snippet: string
  matchCount: number
  /** Host-side session file path (the open fallback when the hit is outside the listed window) */
  session: string
  cwd: string
  mtime: number
  clearedAt: number
  fileRevision: string
  deviceId: string
}

/** Do not hide a match just because a different computer has the
 * same ID or a path with the same spelling. */
export function paletteBodyHitsOf(
  page: BodySearchPage,
  device: { id: string; name: string; accessRevision?: string; platform?: string | null },
  exclude: readonly { id: string; path?: string; deviceId?: string }[],
): PiPaletteBodyHit[] {
  const norm = (path: string) => pathKeyOf(path, device.platform)
  const listed = exclude.filter(row => !row.deviceId || row.deviceId === device.id)
  const shownIds = new Set(listed.map((x) => x.id))
  const shownPaths = new Set(listed.flatMap((x) => (x.path ? [norm(x.path)] : [])))
  return page.results
    .filter((hit) => !shownIds.has(hit.id) && !shownPaths.has(norm(hit.session)))
    .map((hit) => ({
      id: hit.id,
      title: hit.title,
      group: `${device.name}/${baseName(hit.cwd)}`,
      snippet: hit.snippets[0]?.text ?? "",
      matchCount: hit.matchCount,
      session: hit.session,
      cwd: hit.cwd,
      mtime: hit.mtime,
      clearedAt: hit.clearedAt,
      fileRevision: hit.fileRevision,
      ...(device.accessRevision && { accessRevision: device.accessRevision }),
      deviceId: device.id,
    }))
}

/** Reason commands are disabled when offline (settings, sidebar toggle, right pane toggle remain enabled) */
export function paletteOfflineReasonOf(input: {
  authed: boolean
  browserOnline: boolean
  roomId: string
  online: boolean
  /** false = locally selected, not yet loaded session */
  loaded: boolean
  deviceName?: string | null
}): string | null {
  if (!input.authed || !input.browserOnline) return t("Server not connected · Session commands temporarily unavailable")
  if (!input.roomId) return t("Select a session first · Session commands must be used within a session")
  if (!input.loaded) return t("Session not loaded · Session commands are available after sending the first message")
  if (!input.online) return tpl`${input.deviceName || t("Device")} not connected · Session commands temporarily unavailable`
  return null
}
