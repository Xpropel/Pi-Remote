import type { PiDeviceListedSession } from "../model/sidebarSource.ts"
/**
 * P11 unified left sidebar (desktop) shared contract — the single sidebar component, cursor style only (light/dark token sets).
 *
 * Boundary: types/constants/verbatim copy only (no React components, no DOM/localStorage side effects); loadable directly by node --test.
 * Components & styles: UnifiedSidebar.tsx + SidebarSections/... (claude-dev, P11.3); arch-frozen, API append-only.
 * Data flow: host -> useSidebarModel (dev data adapter) -> UnifiedSidebar(data/actions/slots);
 *       visuals come only from `data.style x theme` selecting the `--sb-*` tokens (tokens.css).
 * Design source: unified left sidebar design spec (single numeric source of truth).
 *
 * Surface: P11-SIDE-01..14 (impl attaches data-p11-surface); verify/screenshots by data-p11-surface + data-pi-sidebar-style.
 */
import type { ReactNode } from "react"
import type { RoomEncReason } from "../../relay/devices.ts"
import { t } from "../../i18n/index.ts"

/** The one visual style left; mirrors PiUiVariant one-to-one (drift asserted by test/pi-p11-framework). */
export const PI_SIDEBAR_STYLES = ["cursor"] as const
export type PiSidebarStyle = (typeof PI_SIDEBAR_STYLES)[number]

/** Themes: 2 sets = 1 style × dark/light. */
export const PI_SIDEBAR_THEMES = ["dark", "light"] as const
export type PiSidebarTheme = (typeof PI_SIDEBAR_THEMES)[number]

/** Sidebar geometry (P11-SIDE-12): resize width 220-360, default 272, collapsed 56. */
export const SIDEBAR_WIDTH_MIN = 220
export const SIDEBAR_WIDTH_DEFAULT = 272
export const SIDEBAR_WIDTH_MAX = 360
export const SIDEBAR_WIDTH_COLLAPSED = 56

/** Desktop design geometry constants (for build/assertions; matches --sb-* geometry vars in tokens.css). */
export const PI_SIDEBAR_METRICS = {
  widthDefault: SIDEBAR_WIDTH_DEFAULT,
  widthMin: SIDEBAR_WIDTH_MIN,
  widthMax: SIDEBAR_WIDTH_MAX,
  widthCollapsed: SIDEBAR_WIDTH_COLLAPSED,
  padX: 12,
  toolbarH: 34,
  deviceH: 34,
  newSessionH: 34,
  plainRowH: 30,
  sectionH: 22,
  workspaceH: 28,
  sessionH: 28,
  identityContainerH: 50,
  identityH: 36,
  bubbleW: 230,
  alignX: 29.5,
  titleGap: 9,
  pinBox: 19,
  archiveBox: 14,
  pinArchiveGap: 3,
  archiveTimeGap: 4,
} as const

/** P11-SIDE-01..14 (aligned with p11-spec §0.3). */
export const PI_SIDEBAR_SURFACES = [
  { id: "P11-SIDE-01", name: t("Toolbar row (collapse/search/back/forward; no traffic lights)") },
  { id: "P11-SIDE-02", name: t("Collapsed device selector row") },
  { id: "P11-SIDE-03", name: t("Expanded device selector menu") },
  { id: "P11-SIDE-04", name: t("New session pill") },
  { id: "P11-SIDE-05", name: t("Plain row (workspace/archive)") },
  { id: "P11-SIDE-06", name: t("Section header row (workspace)") },
  { id: "P11-SIDE-07", name: t("Workspace row + two folder states") },
  { id: "P11-SIDE-08", name: t("Session row + status glyph + alignment line") },
  { id: "P11-SIDE-09", name: t("Hover actions (pin/archive)") },
  { id: "P11-SIDE-10", name: t("Info bubble") },
  { id: "P11-SIDE-11", name: t("Bottom identity row (relay name + settings)") },
  { id: "P11-SIDE-12", name: t("Resize 220–360 / collapse 56 / right-anchored") },
  { id: "P11-SIDE-13", name: t("Pinned section") },
  { id: "P11-SIDE-14", name: t("Search entry/overlay") },
] as const
export type PiSidebarSurfaceId = (typeof PI_SIDEBAR_SURFACES)[number]["id"]

/** P11-MOB-01..12 (aligned with p11-spec §0.3; mobile shared shell). */
export const PI_MOBILE_SURFACES = [
  { id: "P11-MOB-01", name: t("Session page top bar 54") },
  { id: "P11-MOB-02", name: t("Drawer shell (width=screen width−68, 288–340; backdrop/gestures/layering)") },
  { id: "P11-MOB-03", name: t("Drawer sections") },
  { id: "P11-MOB-04", name: t("List-style home") },
  { id: "P11-MOB-05", name: t("Device switcher bar") },
  { id: "P11-MOB-06", name: t("New session primary button") },
  { id: "P11-MOB-07", name: t("Group header / session row 60, two lines / summary / time") },
  { id: "P11-MOB-08", name: t("Swipe-left actions (148=74+74)") },
  { id: "P11-MOB-09", name: t("Long-press preview card") },
  { id: "P11-MOB-10", name: t("Two cards for the “Mobile interaction UI” setting") },
  { id: "P11-MOB-11", name: t("Mobile full-screen search page") },
  { id: "P11-MOB-12", name: t("Breakpoint 767 / safe area 30 / touch ≥44") },
] as const
export type PiMobileSurfaceId = (typeof PI_MOBILE_SURFACES)[number]["id"]

/** Status semantics (design D §10): running=accent, waiting=amber, error=red, idle=gray; **always idle when indeterminate** (never emit fake chips). */
export type PiSessionTone = "running" | "waiting" | "error" | "idle"

export interface PiSidebarStatus {
  tone: PiSessionTone
  /** Main header "Running" chip shows only when true (shared by mobile top bar / desktop main area) */
  showChip: boolean
  /** Accessible name (aria-label) */
  label: string
}

export interface PiSidebarDevice {
  id: string
  name: string
  online: boolean
  platform?: string
  /** Device currently bound to the sidebar */
  current: boolean
  /** Trailing status text in device menu (Online/Offline/Current); defaults from online/current in component */
  statusLabel?: string
}

export interface PiSidebarSession {
  /** The long-press card keeps this exact selection even if the index
   * refreshes before the user chooses a menu action. */
  source?: PiDeviceListedSession
  /** Stable local key = deviceId::roomId/sessionId (for pin/archive persistence) */
  key: string
  id: string
  title: string
  status: PiSidebarStatus
  /** Absolute time; time label produced by relativeTimeLabel in model (see timeLabel) */
  eventAt?: number
  timeLabel: string
  /** Full timestamp (model's fullTimeLabel, e.g. "Nov 4, 2026 21:07") for the hover
   *  card and the accessible row label, so same-title stored rows stay
   *  distinguishable (D-3). Absent = host did not fill it; label falls back
   *  to the title alone. */
  dateTimeLabel?: string
  /** Concise session event summary (second line of mobile list / hover card subline); must be empty when no events, never fabricated */
  summary?: string
  /** Full live status sentence (roomStatusLine output from design D §2.2; extra line in hover card). Omitted = host hasn't wired status surface, skip line */
  statusLine?: string
  cwd: string
  /** Full repo name (e.g. your-org/Pi-Remote); empty if unknown */
  repo?: string
  deviceName?: string
  /** Unread completed reply indicator (model finished replying while user hasn't viewed this session yet) */
  unread?: boolean
  /** Currently selected session (hollow circle / neutral row bg) */
  selected: boolean
  pinned: boolean
  archived: boolean
  /** Group id (workspace / ungrouped); pinned group reordered by model */
  groupId: string
  /** Content encryption state from the relay roster (crypto Phase 3): true = end-to-end encrypted room,
   *  false = legacy plaintext room (old device, bodies readable by the relay), undefined = relay did not say. */
  enc?: boolean
  /** Plaintext reason from the relay roster (crypto Phase 4 T-1): why a plaintext room is
   *  plaintext (keyless host / migration backlog / orphan); undefined = relay did not say. */
  encReason?: RoomEncReason
}

export type PiSidebarGroupKind = "pinned" | "workspace" | "flat" | "archive" | "custom"

export interface PiSidebarGroup {
  id: string
  kind: PiSidebarGroupKind
  label: string
  /** Default workspace display name (retained after rename for placeholder and reset) */
  defaultLabel?: string
  /** Whether a local custom workspace name is active */
  customLabel?: boolean
  /** Owning device id (for quick new session in workspace) */
  deviceId?: string
  /** Workspace group = project folder; groups without cwd use "Ungrouped" */
  cwd?: string
  collapsed: boolean
  sessions: PiSidebarSession[]
  /** Group count (sessions in group; pinned group = pinned count; archive group = archived count) */
  count: number
  /** Rows hidden by the per-group cap (sidebarGroups "more"); > 0 renders a
   *  "More N" expand row (D-3: capped groups were unreachable past row 5). */
  more?: number
  /** The group is currently expanded past the cap; renders a "Collapse" row. */
  expanded?: boolean
}

/** Codex extension slot: RunLocation / local page entries (extensions / code review / schedules / skills) injected as row data without duplicating shared core. */
export interface PiSidebarLocalPage {
  id: string
  label: string
  icon?: ReactNode
  active?: boolean
}

export interface PiSidebarSearchResult {
  kind: "session" | "command" | "workspace"
  id: string
  label: string
  detail?: string
}

/** One body-search hit for the search overlay / phone search page (A-3). */
export interface PiSidebarSearchBodyHit {
  id: string
  label: string
  snippet: string
  matchCount: number
}

/**
 * Body-search block for the search surfaces (A-3): the host runs the search
 * on the selected device and hands down display-ready state. Body search
 * requires a deliberate action and gives file coverage with each page.
 */
export interface PiSidebarSearchBody {
  deviceName: string
  phase: "ready" | "unavailable" | "searching" | "done" | "error"
  action?: string
  hits: PiSidebarSearchBodyHit[]
  /** Status line: searching / error / partial / truncated / not found. */
  note?: string
}

export interface PiSidebarSearchState {
  open: boolean
  query: string
  results?: PiSidebarSearchResult[]
  older?: "ready" | "loading" | "more" | "done" | "error" | "limit"
  /** A-3: body match blocks (supplied by host after searching bodies on selected device; omitted = no body group) */
  body?: PiSidebarSearchBody
}

/** Full sidebar inputs (host passes data/actions/slots only; visuals determined by style x theme). */
export interface PiSidebarData {
  /** Visual style = host UI (always "cursor"). */
  style: PiSidebarStyle
  /** Light/dark follows host theme (PiRoot data-pi-theme) */
  theme: PiSidebarTheme
  /** Bottom identity row = relay server name (not username); when empty, component/model falls back to hostname */
  serverName: string
  /** Full URL tooltip (optional; not shown inline) */
  serverUrl?: string
  /** Relay online status (real data used for identity row / device online dots; never fabricated) */
  online: boolean
  devices: PiSidebarDevice[]
  selectedDeviceId: string | null
  sessionPage?: { loaded: number; total: number; loading: boolean; loadingMore: boolean; hasMore: boolean; error?: string }
  /** Device menu open state (controlled, host/component state) */
  deviceMenuOpen?: boolean
  groups: PiSidebarGroup[]
  /** Number of pending rows in the ledger. Omit to hide the inbox entry. */
  inboxCount?: number
  /** Codex extension slot: local page entries (nullable) */
  localPages?: PiSidebarLocalPage[]
  newSessionLabel?: string
  /** Current sidebar width (px, clamped) and collapsed state */
  width: number
  collapsed: boolean
  search: PiSidebarSearchState
  /** Periodic refresh for time labels (useNow); defaults to Date.now() */
  now?: number
}

export type PiSidebarPlainRow = "workspace" | "archive"

/** Sidebar actions (host implements data/routing; component never touches relay/localStorage directly). */
export interface PiSidebarActions {
  selectSession: (sessionKey: string) => void
  newSession: () => void
  selectDevice: (deviceId: string) => void
  loadMoreSessions?: (deviceId: string) => void
  retrySessions?: (deviceId: string) => void
  toggleDeviceMenu?: (open?: boolean) => void
  addDevice?: () => void
  openDeviceHub?: () => void
  back?: () => void
  forward?: () => void
  /** Pin/archive (local state; honest notice in PI_SIDEBAR_COPY) */
  togglePin: (sessionKey: string) => void
  toggleArchive: (sessionKey: string) => void
  /** Create new session in workspace directory (group header + / workspace menu) */
  newSessionInGroup?: (group: PiSidebarGroup) => void
  /** Group collapse; plain row "Workspaces" = expand/collapse all */
  toggleGroup: (groupId: string) => void
  /** Expand/collapse a group's capped row list ("More N" / "Collapse"); groupId is
   *  the sidebarGroups key (deviceId:cwd). Optional: shells that never cap
   *  their groups may omit it, and the sections render no expand row. */
  toggleExpanded?: (groupId: string) => void
  togglePlainRow?: (row: PiSidebarPlainRow) => void
  /** Search = existing command palette/search (spec §6.7); no persistent input box by default */
  openSearch: () => void
  closeSearch: () => void
  setSearchQuery?: (query: string) => void
  searchOlderSessions?: () => void
  searchContent?: () => void
  /** A-3: open a body match (by hit id; host retains last page of hits and navigates to session) */
  selectBodyHit?: (hitId: string) => void
  openSettings: () => void
  /** Resize (end of drag / keyboard nudge); component clamps before callback */
  resize: (width: number) => void
  toggleCollapse: () => void
  /** Codex extension slot: select local page (optional) */
  selectLocalPage?: (pageId: string) => void
  /** Archive view (local archive list; optional) */
  openArchiveView?: () => void
  /** Inbox view (design D §1: global needs-reply list; optional) */
  openInbox?: () => void
}

/** Extension slots (Codex title bar tab / RunLocation / variant custom entries); shared core exposes mount points only. */
export interface PiSidebarSlots {
  beforePlainRows?: ReactNode
  beforeGroups?: ReactNode
  afterGroups?: ReactNode
  toolbarEnd?: ReactNode
  identityExtra?: ReactNode
}

/** UnifiedSidebar component props (implemented by claude-dev; all three hosts pass style=self). */
export interface PiSidebarProps {
  data: PiSidebarData
  actions: PiSidebarActions
  slots?: PiSidebarSlots
  className?: string
  /** Hovered row changed (tooltip/preview card handled internally by component; host may prefetch) */
  onHoverSession?: (sessionKey: string | null) => void
}

/** Alias: component name UnifiedSidebar in spec. */
export type UnifiedSidebarProps = PiSidebarProps

/** Verbatim honest notices (spec §6.4/§6.5; shared by settings footer / row title / archive empty state). */
export const PI_SIDEBAR_COPY = {
  pinHint: t("Pinned"),
  pinTitle: t("Pins are saved only in this local browser and are not synced to other devices"),
  archiveHint: t("Archived"),
  archiveTitle: t("Archived sessions are hidden only on this device and are not modified or synced to other devices"),
  archiveEmpty: t("No local archives yet"),
  archiveViewTitle: t("Archived sessions appear here (this device only)"),
  settingsFootnote: t("Pins and archives are currently saved only in this local browser; they are not modified or synced to other devices. Connect to the actual functionality once pi support is available."),
} as const
