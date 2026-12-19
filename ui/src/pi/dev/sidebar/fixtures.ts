/**
 * P11 mock/gallery fixtures (task-37 M1, **dev-only**): data dictionary and scenarios for unified sidebar + mobile dual mode.
 *
 * - Samples taken from the design spec (desktop/mobile books): devices MacBook Pro / Windows PC, identity "Shanghai Relay",
 *   workspaces Pi-Remote / LLM Papers / Misc, 6 sessions (running/waiting/error/idle/selected) + summary/time/repo/path;
 * - Deterministic: fixed `DEV_NOW`, no Math.random/Date.now/wall clock; relative times supplied directly via `timeLabel`;
 * - Outputs only `PiSidebarData` (shared contract for desktop UnifiedSidebar and mobile MobileNavShell),
 *   with light/dark presets from `PI_SIDEBAR_GALLERY_PRESETS` (frozen gallery injection interface);
 * - Pure reducers (pin/archive/group/device/width/collapse/search) reused by interactive preview and unit tests;
 * - Production code never imports this directory (enforced by unit test scan).
 */
import {
  SIDEBAR_WIDTH_COLLAPSED,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  type PiSidebarActions,
  type PiSidebarData,
  type PiSidebarDevice,
  type PiSidebarGroup,
  type PiSidebarSearchResult,
  type PiSidebarSession,
  type PiSidebarStatus,
  type PiSidebarStyle,
  type PiSidebarTheme,
} from "../../sidebar/types.ts"
import { PI_SIDEBAR_GALLERY_PRESETS } from "../../sidebar/gallery.ts"
import { sidebarSessionKeyOf } from "../../sidebar/model.ts"

/** Fixed mock timestamp (2026-10-27 21:00 Asia/Shanghai; never reads system clock) */
export const P11_DEV_NOW = Date.UTC(2026, 9, 27, 13, 0, 0)
export const P11_DEV_DEVICE_ID = "dev-mbp"
export const P11_DEV_SERVER_NAME = "Shanghai Relay"
export const P11_DEV_SERVER_URL = "relay.example.com"

/** Design spec samples (shared by README and unit tests; keep stable) */
export const P11_DEV_SESSION_SPECS = [
  { id: "relay-reconnect", title: "Fix relay reconnect drop", tone: "running", timeLabel: "now", summary: "Running e2e, passed 34 steps", selected: true, groupId: "pi" },
  { id: "usage-build", title: "Settings usage activity buildout", tone: "waiting", timeLabel: "12m", summary: "Waiting for deploy plan confirmation", groupId: "pi" },
  { id: "deploy-perm", title: "Deploy script permission issue", tone: "error", timeLabel: "2h", summary: "Build failed: permission denied", groupId: "pi" },
  { id: "l194-compare", title: "L194 close-read comparison", tone: "running", timeLabel: "34m", summary: "Reading section 3, excerpted 12 passages", groupId: "papers" },
  { id: "backlog-clean", title: "Clean up reading backlog", tone: "idle", timeLabel: "Yesterday", summary: "Organized 18 items, no new updates", groupId: "papers" },
  { id: "server-inspect", title: "Server inspection", tone: "error", timeLabel: "Yesterday", summary: "Inspection script exited with code 3", groupId: "misc" },
] as const

const WORKSPACES: Record<string, { label: string; cwd: string; repo: string; deviceName: string }> = {
  pi: { label: "Pi-Remote", cwd: "~/CLI/Pi-Remote", repo: "your-org/Pi-Remote", deviceName: "MacBook Pro" },
  papers: { label: "LLM Papers", cwd: "~/docs/llm-papers", repo: "your-org/llm-paper", deviceName: "MacBook Pro" },
  misc: { label: "Misc", cwd: "~/ops", repo: "your-org/ops", deviceName: "MacBook Pro" },
}

const STATUS_LABEL: Record<string, string> = { running: "Running", waiting: "Waiting", error: "Error", idle: "Idle" }

function statusOf(tone: string, showChip?: boolean): PiSidebarStatus {
  const key = (["running", "waiting", "error", "idle"] as const).includes(tone as never) ? (tone as PiSidebarStatus["tone"]) : "idle"
  return { tone: key, showChip: showChip ?? key === "running", label: STATUS_LABEL[key] }
}

function sessionOf(spec: { id: string; title: string; tone: string; timeLabel: string; summary?: string; selected?: boolean; groupId: string }, overrides: Partial<PiSidebarSession> = {}): PiSidebarSession {
  const workspace = WORKSPACES[spec.groupId] ?? WORKSPACES.pi
  return {
    key: sidebarSessionKeyOf(P11_DEV_DEVICE_ID, spec.id),
    id: spec.id,
    title: spec.title,
    status: statusOf(spec.tone),
    eventAt: P11_DEV_NOW,
    timeLabel: spec.timeLabel,
    summary: spec.summary,
    cwd: workspace.cwd,
    repo: workspace.repo,
    deviceName: workspace.deviceName,
    selected: spec.selected ?? false,
    pinned: false,
    archived: false,
    groupId: spec.groupId,
    ...overrides,
  }
}

/** Devices: design spec lists 2 real devices; `devices-3` adds a gallery-only offline Linux box */
export const P11_DEV_DEVICES: readonly PiSidebarDevice[] = [
  { id: P11_DEV_DEVICE_ID, name: "MacBook Pro", online: true, current: true },
  { id: "dev-win", name: "Windows PC", online: true, current: false },
]
export const P11_DEV_DEVICES_THREE: readonly PiSidebarDevice[] = [
  ...P11_DEV_DEVICES,
  { id: "dev-linux", name: "Linux Workstation", online: false, current: false, statusLabel: "Offline" },
]

function groupOf(id: string, sessions: PiSidebarSession[], collapsed = false, label?: string): PiSidebarGroup {
  const workspace = WORKSPACES[id]
  return { id, kind: "workspace", label: label ?? workspace?.label ?? id, cwd: workspace?.cwd, collapsed, sessions, count: sessions.length }
}

function baseGroups(collapsedDefault = true): PiSidebarGroup[] {
  const specs = P11_DEV_SESSION_SPECS.map((spec) => ({ spec, session: sessionOf(spec) }))
  return [
    groupOf("pi", specs.filter(({ spec }) => spec.groupId === "pi").map(({ session }) => session), collapsedDefault),
    groupOf("papers", specs.filter(({ spec }) => spec.groupId === "papers").map(({ session }) => session), collapsedDefault),
    groupOf("misc", specs.filter(({ spec }) => spec.groupId === "misc").map(({ session }) => session), collapsedDefault),
  ]
}

function manySessions(count: number): PiSidebarSession[] {
  const tones = ["running", "waiting", "error", "idle"] as const
  const times = ["now", "3m", "12m", "26m", "48m", "1h", "2h", "3h", "5h", "Yesterday", "2d", "3d"]
  return Array.from({ length: count }, (_, index) => {
    const n = String(index + 1).padStart(2, "0")
    return sessionOf({
      id: `many-${n}`,
      title: `Long list session ${n}: ${["Unified sidebar wiring", "Mobile drawer gestures", "Six-theme token diff", "Session summary generation"][index % 4]}`,
      tone: tones[index % tones.length],
      timeLabel: times[index % times.length],
      summary: `Status event summary #${index + 1}`,
      groupId: ["pi", "papers", "misc"][index % 3],
      selected: index === 0,
    })
  })
}

function pinnedGroups(base: PiSidebarGroup[]): PiSidebarGroup[] {
  const all = base.flatMap((group) => group.sessions)
  const pinnedSessions = all.slice(0, 2).map((session) => ({ ...session, pinned: true }))
  const pinnedKeys = new Set(pinnedSessions.map((session) => session.key))
  const rest = base.map((group) => ({ ...group, sessions: group.sessions.filter((session) => !pinnedKeys.has(session.key)), count: group.sessions.filter((session) => !pinnedKeys.has(session.key)).length }))
  const pinned: PiSidebarGroup = { id: "pinned", kind: "pinned", label: "Pinned", collapsed: false, sessions: pinnedSessions, count: pinnedSessions.length }
  return [pinned, ...rest]
}

function longTitleGroups(): PiSidebarGroup[] {
  const longWorkspace = "A very long project workspace name for testing ellipsis and hover tooltip truncation (Pi-Remote monorepo)"
  const longSessions = [
    sessionOf({ id: "long-1", title: "Pixel-diffing six unified sidebar themes and mobile dual-mode gesture threshold regression (long title truncation test)", tone: "running", timeLabel: "now", summary: "Diffing: six dark + light themes", groupId: "pi", selected: true }),
    sessionOf({ id: "long-2", title: "Fix relay reconnect drop: unsynced room state and message replay ordering after reconnect (long title ellipsis)", tone: "waiting", timeLabel: "12m", summary: "Waiting for reconnect replay confirmation", groupId: "pi" }),
  ]
  return [{ id: "pi-long", kind: "workspace", label: longWorkspace, cwd: "~/CLI/Pi-Remote", collapsed: false, sessions: longSessions, count: longSessions.length }]
}

/** Desktop scenarios (P11-SIDE-01..14 / covers verification D1–D8) */
export const P11_DESKTOP_SCENARIOS = [
  { id: "base", label: "Design baseline (collapsed)", desc: "Two online devices, three workspaces; no count in group headers" },
  { id: "base-expanded", label: "Expanded baseline", desc: "Same as base with all three groups expanded (6 sessions, 5 states, selected + hover)" },
  { id: "states-all", label: "All states", desc: "One workspace showing running/waiting/error/idle/selected" },
  { id: "devices-3", label: "3 devices + menu", desc: "Adds gallery-only offline Linux; device menu open" },
  { id: "long-titles", label: "Long titles", desc: "Overflowing workspace/session titles for ellipsis and tooltip checks" },
  { id: "widths", label: "Widths 220/272/360 + collapsed 56", desc: "Right-anchor invariant" },
  { id: "pin-archive", label: "Pinned section", desc: "Two pinned sessions moved into the Pinned section" },
  { id: "empty", label: "Empty state", desc: "No sessions (honest empty list)" },
  { id: "busy-many", label: "Long list", desc: "24 sessions across three groups" },
  { id: "menu", label: "Device menu open", desc: "Device switcher expanded" },
  { id: "search", label: "Search popover", desc: "⌘K search with results" },
  { id: "hover", label: "Hover tooltip", desc: "Row 2 hovered: pin/archive actions + 230px tooltip" },
  { id: "folders", label: "Folder states (collapsed + expanded)", desc: "One open folder + one closed folder" },
  { id: "identity-long", label: "Long identity name", desc: "Very long relay server name truncated" },
] as const
export type P11DesktopScenarioId = (typeof P11_DESKTOP_SCENARIOS)[number]["id"]

/** Mobile scenarios (P11-MOB-01..12) */
export const P11_MOBILE_SCENARIOS = [
  { id: "drawer-base", label: "Drawer: session page + open drawer", desc: "Device/new/plain rows/workspaces/sessions/identity row" },
  { id: "drawer-long", label: "Drawer: long list", desc: "12+ scrollable sessions" },
  { id: "list-base", label: "List home", desc: "Top bar/device bar/new/group headers/2-line session rows" },
  { id: "list-long", label: "List: long list", desc: "Multiple collapsible groups + long titles & summaries" },
  { id: "list-folded", label: "List: collapsed by default", desc: "No count in group headers (first expand in e2e)" },
  { id: "drawer-folded", label: "Drawer: collapsed by default", desc: "No count in group headers (first expand in e2e)" },
  { id: "list-swipe", label: "List: swipe left 148", desc: "Pin / Archive action buttons" },
  { id: "settings-nav", label: "Setting \"Mobile navigation UI\"", desc: "Two cards + default list mode" },
  { id: "search", label: "Mobile full-screen search", desc: "List-mode top bar search" },
  { id: "empty", label: "Mobile empty state", desc: "No sessions" },
  { id: "longpress", label: "Long-press preview card", desc: "Shared by both modes" },
] as const
export type P11MobileScenarioId = (typeof P11_MOBILE_SCENARIOS)[number]["id"]

export interface P11PreviewParams {
  view: "board" | "single"
  surface: "desktop" | "mobile"
  style: PiSidebarStyle
  theme: PiSidebarTheme
  scenario: string
  width: number
  collapsed: boolean
  deviceMenuOpen: boolean | null
  searchOpen: boolean | null
  hoverRow: number | null
  mode: "list" | "drawer"
  page: "list" | "session"
  drawerOpen: boolean
  settingValue: "list" | "drawer"
  vp: string
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)))
}

/** URL/hash params -> preview params (invalid values fall back to defaults; shared by devPreview and tests) */
export function p11PreviewParamsOf(params: URLSearchParams): P11PreviewParams {
  const style: PiSidebarStyle = "cursor"
  const theme = params.get("theme") === "light" ? "light" : "dark"
  const scenario = params.get("scenario") ?? (params.get("surface") === "mobile" ? "list-base" : "base")
  const widthRaw = Number(params.get("width") ?? SIDEBAR_WIDTH_DEFAULT)
  const view = params.get("view") === "single" ? "single" : "board"
  const surface = params.get("surface") === "mobile" ? "mobile" : "desktop"
  const hoverRaw = params.get("hoverRow")
  const vpRaw = params.get("vp") ?? (surface === "mobile" ? "390x844" : "1440x900")
  return {
    view,
    surface,
    style,
    theme,
    scenario,
    width: params.has("collapsed") && params.get("collapsed") !== "0" ? SIDEBAR_WIDTH_COLLAPSED : clampWidth(widthRaw),
    collapsed: params.has("collapsed") && params.get("collapsed") !== "0",
    deviceMenuOpen: params.has("deviceMenuOpen") ? params.get("deviceMenuOpen") !== "0" : null,
    searchOpen: params.has("searchOpen") ? params.get("searchOpen") !== "0" : null,
    hoverRow: hoverRaw != null && hoverRaw !== "" && Number.isFinite(Number(hoverRaw)) ? Math.max(0, Math.round(Number(hoverRaw))) : null,
    mode: (params.get("mobileNav") ?? params.get("mode")) === "drawer" ? "drawer" : "list",
    page: params.get("page") === "session" || params.get("page") === "list" ? (params.get("page") as "list" | "session") : (params.get("mobileNav") ?? params.get("mode")) === "drawer" ? "session" : "list",
    drawerOpen: params.get("drawerOpen") === "1",
    settingValue: (params.get("pref") ?? params.get("mobileNav")) === "drawer" ? "drawer" : "list",
    vp: /^\d{3,4}x\d{3,4}$/.test(vpRaw) ? vpRaw : "1440x900",
  }
}

function searchResultsOf(groups: readonly PiSidebarGroup[]): PiSidebarSearchResult[] {
  return groups.flatMap((group) => group.sessions.slice(0, 2).map((session) => ({ kind: "session" as const, id: session.key, label: session.title, detail: group.label })))
}

/** Desktop data (single source of truth: PiSidebarData) */
export function p11SidebarDataOf(params: P11PreviewParams, overrides: { style?: PiSidebarStyle; theme?: PiSidebarTheme } = {}): PiSidebarData {
  const style = overrides.style ?? params.style
  const theme = overrides.theme ?? params.theme
  const scenario = params.scenario
  let groups = baseGroups(true)
  let devices: PiSidebarDevice[] = [...P11_DEV_DEVICES]
  let deviceMenuOpen = params.deviceMenuOpen ?? false
  let searchOpen = params.searchOpen ?? false
  let serverName: string = P11_DEV_SERVER_NAME
  switch (scenario) {
    case "base-expanded":
      groups = baseGroups(false)
      break
    case "states-all":
      groups = [groupOf("pi", P11_DEV_SESSION_SPECS.map((spec) => sessionOf(spec)))]
      break
    case "devices-3":
    case "menu":
      devices = [...P11_DEV_DEVICES_THREE]
      deviceMenuOpen = scenario === "menu" ? true : params.deviceMenuOpen ?? true
      break
    case "long-titles":
      groups = longTitleGroups()
      break
    case "pin-archive":
      groups = pinnedGroups(baseGroups(false))
      break
    case "empty":
      groups = []
      break
    case "busy-many":
      groups = [
        groupOf("pi", manySessions(10)),
        groupOf("papers", manySessions(8)),
        groupOf("misc", manySessions(6)),
      ]
      break
    case "search":
      searchOpen = true
      break
    case "hover":
      groups = baseGroups(false)
      break
    case "folders":
      groups = [groupOf("pi", baseGroups(false)[0].sessions), groupOf("papers", baseGroups(false)[1].sessions, true)]
      break
    case "identity-long":
      serverName = `${P11_DEV_SERVER_NAME} · ${P11_DEV_SERVER_URL} (East China Primary Node)`
      break
    default:
      break
  }
  const allSessions = groups.flatMap((group) => group.sessions)
  return {
    style,
    theme,
    serverName,
    serverUrl: P11_DEV_SERVER_URL,
    online: true,
    devices,
    selectedDeviceId: P11_DEV_DEVICE_ID,
    deviceMenuOpen,
    groups,
    width: params.width,
    collapsed: params.collapsed,
    search: { open: searchOpen, query: searchOpen ? "relay" : "", results: searchOpen ? searchResultsOf(groups) : undefined },
    now: P11_DEV_NOW,
    newSessionLabel: "New session",
    localPages: allSessions.length ? undefined : undefined,
  }
}

/** Mobile data (same PiSidebarData; mobile shell renders data.summary on line 2) */
export function p11MobileDataOf(params: P11PreviewParams): PiSidebarData {
  const scenario = params.scenario
  const desktopParams: P11PreviewParams = { ...params, scenario: ["list-base", "list-swipe", "settings-nav", "search", "longpress", "list-folded", "drawer-folded"].includes(scenario) ? "base-expanded" : scenario }
  const data = p11SidebarDataOf(desktopParams)
  if (scenario === "list-folded" || scenario === "drawer-folded") {
    return { ...data, groups: data.groups.map((group) => ({ ...group, collapsed: true })) }
  }
  if (scenario === "list-long") {
    const longify = (session: PiSidebarSession, index: number): PiSidebarSession => ({
      ...session,
      title: `Group ${index + 1} extra-long session title: six unified sidebar themes and mobile dual-mode gesture regression (ellipsis test)`,
      summary: `Long summary ${index + 1}: verifying six light/dark themes, drawer width formula, swipe threshold, and long-press card placement (single-line clamp)`,
    })
    return {
      ...data,
      groups: [
        groupOf("pi", manySessions(10).map(longify)),
        groupOf("papers", manySessions(8).map(longify), true),
        groupOf("misc", manySessions(6).map(longify)),
      ],
    }
  }
  if (scenario === "empty") return { ...data, groups: [] }
  if (scenario === "search") return { ...data, search: { open: true, query: "relay", results: searchResultsOf(data.groups) } }
  return data
}

/* ------------------------------------------------------------------------------------------------
 * Pure reducers (preview interaction + unit tests; always return a new PiSidebarData without mutating input)
 * ---------------------------------------------------------------------------------------------- */

function cloneGroups(groups: readonly PiSidebarGroup[]): PiSidebarGroup[] {
  return groups.map((group) => ({ ...group, sessions: group.sessions.map((session) => ({ ...session, status: { ...session.status } })) }))
}

export function p11SelectSession(data: PiSidebarData, sessionKey: string): PiSidebarData {
  const groups = cloneGroups(data.groups)
  for (const group of groups) for (const session of group.sessions) session.selected = session.key === sessionKey
  return { ...data, groups, search: data.search.open ? { ...data.search, open: false } : data.search }
}

export function p11TogglePin(data: PiSidebarData, sessionKey: string): PiSidebarData {
  const groups = cloneGroups(data.groups)
  let target: PiSidebarSession | null = null
  let sourceGroupId: string | null = null
  for (const group of groups) {
    const index = group.sessions.findIndex((session) => session.key === sessionKey)
    if (index >= 0 && group.kind !== "pinned") {
      target = group.sessions[index]
      sourceGroupId = group.id
      group.sessions.splice(index, 1)
      group.count = group.sessions.length
      break
    }
    if (index >= 0 && group.kind === "pinned") {
      // Unpin: return to original group
      const session = group.sessions[index]
      group.sessions.splice(index, 1)
      group.count = group.sessions.length
      const home = groups.find((candidate) => candidate.id === session.groupId)
      if (home) {
        home.sessions.push({ ...session, pinned: false })
        home.count = home.sessions.length
      }
      return { ...data, groups: groups.filter((candidate) => candidate.kind !== "pinned" || candidate.sessions.length > 0) }
    }
  }
  if (!target || !sourceGroupId) return data
  const pinned = groups.find((group) => group.kind === "pinned")
  const pinnedSession: PiSidebarSession = { ...target, pinned: true, groupId: sourceGroupId }
  if (pinned) {
    pinned.sessions.unshift(pinnedSession)
    pinned.count = pinned.sessions.length
  } else {
    groups.unshift({ id: "pinned", kind: "pinned", label: "Pinned", collapsed: false, sessions: [pinnedSession], count: 1 })
  }
  return { ...data, groups }
}

export function p11ToggleArchive(data: PiSidebarData, sessionKey: string): PiSidebarData {
  const groups = cloneGroups(data.groups)
  for (const group of groups) {
    const index = group.sessions.findIndex((session) => session.key === sessionKey)
    if (index >= 0) {
      group.sessions.splice(index, 1)
      group.count = group.sessions.length
    }
  }
  return { ...data, groups: groups.filter((group) => group.kind !== "pinned" || group.sessions.length > 0) }
}

export function p11ToggleGroup(data: PiSidebarData, groupId: string): PiSidebarData {
  const groups = cloneGroups(data.groups).map((group) => (group.id === groupId ? { ...group, collapsed: !group.collapsed } : group))
  return { ...data, groups }
}

export function p11SelectDevice(data: PiSidebarData, deviceId: string): PiSidebarData {
  return { ...data, selectedDeviceId: deviceId, deviceMenuOpen: false, devices: data.devices.map((device) => ({ ...device, current: device.id === deviceId })) }
}

export function p11ToggleDeviceMenu(data: PiSidebarData, open?: boolean): PiSidebarData {
  return { ...data, deviceMenuOpen: open ?? !data.deviceMenuOpen }
}

export function p11Resize(data: PiSidebarData, width: number): PiSidebarData {
  return { ...data, width: clampWidth(width), collapsed: false }
}

export function p11ToggleCollapse(data: PiSidebarData): PiSidebarData {
  return { ...data, collapsed: !data.collapsed }
}

export function p11OpenSearch(data: PiSidebarData): PiSidebarData {
  return { ...data, search: { ...data.search, open: true } }
}

export function p11CloseSearch(data: PiSidebarData): PiSidebarData {
  return { ...data, search: { ...data.search, open: false } }
}

export function p11SetSearchQuery(data: PiSidebarData, query: string): PiSidebarData {
  const results = data.groups
    .flatMap((group) => group.sessions.map((session) => ({ kind: "session" as const, id: session.key, label: session.title, detail: group.label })))
    .filter((row) => !query.trim() || row.label.includes(query.trim()))
  return { ...data, search: { ...data.search, query, results: results.length ? results : undefined } }
}

/** Preview actions (bound to React setState; production host supplies its own) */
export function p11DevActions(setData: (updater: (data: PiSidebarData) => PiSidebarData) => void, hooks: { onNewSession?: () => void; onSettings?: () => void } = {}): PiSidebarActions {
  return {
    selectSession: (key) => setData((data) => p11SelectSession(data, key)),
    newSession: () => hooks.onNewSession?.(),
    selectDevice: (deviceId) => setData((data) => p11SelectDevice(data, deviceId)),
    toggleDeviceMenu: (open) => setData((data) => p11ToggleDeviceMenu(data, open)),
    addDevice: () => hooks.onNewSession?.(),
    togglePin: (key) => setData((data) => p11TogglePin(data, key)),
    toggleArchive: (key) => setData((data) => p11ToggleArchive(data, key)),
    toggleGroup: (groupId) => setData((data) => p11ToggleGroup(data, groupId)),
    togglePlainRow: () => {},
    openSearch: () => setData((data) => p11OpenSearch(data)),
    closeSearch: () => setData((data) => p11CloseSearch(data)),
    setSearchQuery: (query) => setData((data) => p11SetSearchQuery(data, query)),
    openSettings: () => hooks.onSettings?.(),
    resize: (width) => setData((data) => p11Resize(data, width)),
    toggleCollapse: () => setData((data) => p11ToggleCollapse(data)),
    openArchiveView: () => {},
    back: () => {},
    forward: () => {},
    selectLocalPage: () => {},
  }
}

/** Sidebar presets (arch gallery injection interface; preview uses cursor light / dark only) */
export { PI_SIDEBAR_GALLERY_PRESETS }
