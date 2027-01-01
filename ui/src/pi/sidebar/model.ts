/**
 * Pure sidebar data adapters for P11 (frozen by arch; dev useSidebarModel hook only wires relay to this file with no duplicate rules).
 *
 * Sources: p11-spec §6 (adapter decisions) + design doc D §3/§8/§10. **No React / DOM / localStorage**, directly loadable with node --test.
 * Honest degradation (spec §6.8): running/waiting/error show only when relay supplies real state; unknown defaults to idle with no fake chip/progress;
 * summary with no event = empty string (row height unchanged), never fabricated.
 */
import type {
  PiSessionTone,
  PiSidebarDevice,
  PiSidebarGroup,
  PiSidebarSession,
  PiSidebarStatus,
} from "./types.ts"
import { t, tpl } from "../../i18n/index.ts"

const STATUS_LABEL: Record<PiSessionTone, string> = {
  running: t("Running"),
  waiting: t("Waiting"),
  error: t("Error"),
  idle: t("Idle"),
}

export interface PiSidebarTurnStateInput {
  /** relay room is processing (busy/turn in progress) */
  running?: boolean
  /** Waiting for approval/answer (attention) */
  waiting?: boolean
  /** Most recent turn failed */
  error?: boolean
}

/**
 * Status priority: error > waiting > running > idle.
 * `showChip` is true only for confirmed running ("Running" chip in main view / mobile top bar); hidden otherwise.
 */
export function sidebarStatusOf(input: PiSidebarTurnStateInput = {}): PiSidebarStatus {
  const tone: PiSessionTone = input.error ? "error" : input.waiting ? "waiting" : input.running ? "running" : "idle"
  return { tone, showChip: tone === "running", label: STATUS_LABEL[tone] }
}

export function sidebarToneLabel(tone: PiSessionTone): string {
  return STATUS_LABEL[tone]
}

/** Stable session key (pin/archive persistence): deviceId::roomOrSessionId; empty segment uses "-", never title/path. */
export function sidebarSessionKeyOf(deviceId: string, sessionId: string): string {
  const d = String(deviceId || "").trim() || "-"
  const s = String(sessionId || "").trim() || "-"
  return `${d}::${s}`
}

/** Relative time (matching desktop semantics): Just now / Nm / Nh / Yesterday / M/D. */
export function relativeTimeLabel(now: number, at: number | undefined | null): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return ""
  const diff = Math.max(0, now - at)
  if (diff < 60_000) return t("Just now")
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`
  const d = new Date(at)
  const n = new Date(now)
  const startOfToday = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()
  if (at >= startOfToday - 86_400_000 && at < startOfToday) return t("Yesterday")
  return tpl`${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * Full unambiguous timestamp: "2026-11-4 21:07" -- year always shown,
 * hour/minute zero-padded. Used by the hover card and the accessible row
 * label so rows that share a title stay distinguishable (D-3).
 */
export function fullTimeLabel(at: number | undefined | null): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return ""
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return tpl`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${hh}:${mm}`
}

/**
 * Visible time label for a stored (not loaded) session row: relative while
 * fresh (under an hour: Just now / Nm), then date + time so a run of same-title
 * rows in one workspace stays distinguishable at a glance (D-3). Same year
 * drops the year prefix; other years keep the full label.
 */
export function storedTimeLabel(now: number, at: number | undefined | null): string {
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return ""
  const diff = Math.max(0, now - at)
  if (diff < 60_000) return t("Just now")
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
  const d = new Date(at)
  if (d.getFullYear() === new Date(now).getFullYear()) {
    const hh = String(d.getHours()).padStart(2, "0")
    const mm = String(d.getMinutes()).padStart(2, "0")
    return tpl`${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
  }
  return fullTimeLabel(at)
}

/** Accessible row label: title + full timestamp, so screen readers and tooltips can tell same-title rows apart (D-3). */
export function sidebarRowLabel(title: string, at: number | undefined | null): string {
  const full = fullTimeLabel(at)
  return full ? `${title} · ${full}` : title
}

/** Session summary line: one human-readable phrase for a real event only; empty string otherwise (mobile row height unchanged). */
export function sidebarSummaryLineOf(summary: unknown): string {
  const text = typeof summary === "string" ? summary.trim() : ""
  return text.slice(0, 160)
}

/** Workspace group id: keyed by project cwd; no cwd groups under ungrouped. */
export function sidebarWorkspaceGroupId(cwd: string | undefined): string {
  const path = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "").trim()
  return path ? `cwd:${path}` : "ungrouped"
}

/** Workspace display name: last cwd segment (keep "/" for root). */
export function sidebarWorkspaceLabel(cwd: string | undefined): string {
  const path = String(cwd || "").replace(/\\/g, "/").replace(/\/+$/, "").trim()
  if (!path) return t("Ungrouped")
  if (path === "/") return "/"
  return path.split("/").filter(Boolean).pop() || path
}

export interface PiSidebarPinArchiveOverlay {
  pins?: readonly string[]
  archives?: readonly string[]
}

export interface PiSidebarGroupsInput extends PiSidebarPinArchiveOverlay {
  groups: readonly PiSidebarGroup[]
  /** Archive view (true when plain "Archived" row is open: shows archives without special pin handling) */
  archiveView?: boolean
  /**
   * Persisted workspace open/close map (true collapsed / false expanded / absent = never toggled manually). Enables auto-expand for pending items;
   * toggling must flip the visible state (toggleFolder collapsedNow) or the first click on an auto-expanded group does nothing.
   */
  folders?: Readonly<Record<string, boolean>>
}

/** Pending = waiting for answer / error: auto-expand untouched workspace groups containing such a session */
export function sidebarSessionNeedsYou(session: Pick<PiSidebarSession, "status">): boolean {
  return session.status.tone === "waiting" || session.status.tone === "error"
}

/**
 * Whether a workspace group is collapsed: use stored value if toggled manually; default collapsed otherwise, expanding when pending sessions exist.
 * Auto-expanding the active session group records false via revealFolder, counting as toggled.
 */
export function sidebarFolderCollapsedOf(stored: boolean | undefined, needsYou: boolean): boolean {
  return stored ?? !needsYou
}

/**
 * Overlay pin/archive onto base groups:
 * - Normal view: hide archived rows; move pinned rows out of their base group into Pinned in pins order (P11-SIDE-13), between plain rows and workspaces;
 *   when folders is supplied, untouched workspace groups auto-expand based on remaining rows (pinned pending rows are already visible);
 * - Archive view: keep archived rows only (hide empty groups).
 * Group count always equals currently visible row count.
 */
export function sidebarGroupsWithOverlay(input: PiSidebarGroupsInput): PiSidebarGroup[] {
  const pins = Array.isArray(input.pins) ? input.pins : []
  const archives = Array.isArray(input.archives) ? input.archives : []
  const archiveSet = new Set(archives)
  const pinIndex = new Map(pins.map((key, i) => [key, i]))
  const archiveView = input.archiveView === true
  const pinnedSessions: PiSidebarSession[] = []
  const groups: PiSidebarGroup[] = []
  for (const group of input.groups) {
    const sessions: PiSidebarSession[] = []
    for (const session of group.sessions) {
      const isArchived = archiveSet.has(session.key) || session.archived
      if (archiveView) {
        if (isArchived) sessions.push(session.archived && !session.pinned ? session : { ...session, pinned: false, archived: true })
        continue
      }
      if (isArchived) continue
      if (pinIndex.has(session.key) || session.pinned) {
        pinnedSessions.push(session.pinned && !session.archived ? session : { ...session, pinned: true, archived: false })
      } else sessions.push(session)
    }
    if (archiveView && sessions.length === 0) continue
    const collapsed =
      group.collapsed && !archiveView && input.folders && group.kind === "workspace"
        ? sidebarFolderCollapsedOf(input.folders[group.id], sessions.some(sidebarSessionNeedsYou))
        : group.collapsed
    groups.push({ ...group, collapsed, sessions, count: sessions.length })
  }
  if (archiveView) return groups
  pinnedSessions.sort((a, b) => {
    const ia = pinIndex.has(a.key) ? (pinIndex.get(a.key) as number) : Number.MAX_SAFE_INTEGER
    const ib = pinIndex.has(b.key) ? (pinIndex.get(b.key) as number) : Number.MAX_SAFE_INTEGER
    return ia - ib || a.key.localeCompare(b.key)
  })
  if (pinnedSessions.length === 0) return groups
  const pinnedGroup: PiSidebarGroup = {
    id: "pinned",
    kind: "pinned",
    label: t("Pin"),
    collapsed: false,
    sessions: pinnedSessions,
    count: pinnedSessions.length,
  }
  return [pinnedGroup, ...groups]
}

/**
 * Selected device (current binding; falls back to first device if unset or missing), producing the current flag on device rows.
 * Real devices only (never fabricated); empty roster → null.
 */
export function selectedDeviceOf(devices: readonly PiSidebarDevice[], selectedDeviceId: string | null | undefined): PiSidebarDevice | null {
  if (!devices.length) return null
  const wanted = String(selectedDeviceId || "")
  return devices.find((device) => device.id === wanted) ?? devices[0]
}

/** Device menu row: active device has statusLabel "Current"; others online/offline. Real devices only. */
export function sidebarDeviceRows(devices: readonly PiSidebarDevice[], selectedDeviceId: string | null | undefined): PiSidebarDevice[] {
  const selected = selectedDeviceOf(devices, selectedDeviceId)
  return devices.map((device) => ({
    ...device,
    current: !!selected && device.id === selected.id,
    statusLabel: !!selected && device.id === selected.id ? t("Current") : device.online ? t("Online") : t("Offline"),
  }))
}

/**
 * Build shared mobile/desktop identity text: relay server name (not username).
 * Empty serverName → hostname (without port); both empty → fixed fallback. Matches model/serverName.ts rules (avoids cross-layer import).
 */
export function sidebarIdentityNameOf(serverName: string | undefined | null, hostname: string | undefined | null): string {
  const name = String(serverName || "").trim()
  if (name) return name.slice(0, 64)
  const host = String(hostname || "").trim()
  if (host) return host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "") || host
  return t("Local relay")
}

/** Total visible sessions (excludes hidden archived; for header count/tests). */
export function sidebarVisibleSessionCount(groups: readonly PiSidebarGroup[]): number {
  return groups.reduce((sum, group) => sum + group.sessions.length, 0)
}

/** Stable sorted order after pin/archive (returns key list only, for local state tests). */
export function sidebarPinOrderOf(sessions: readonly PiSidebarSession[], pins: readonly string[]): string[] {
  const indexed = new Map(pins.map((key, i) => [key, i]))
  return sessions
    .filter((session) => indexed.has(session.key))
    .sort((a, b) => (indexed.get(a.key) as number) - (indexed.get(b.key) as number) || a.key.localeCompare(b.key))
    .map((session) => session.key)
}
