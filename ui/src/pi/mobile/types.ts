/**
 * Shared mobile navigation contract for P11 (dual-mode shell shared by all three UIs; implemented by codex-dev, P11.4).
 * Breakpoint: <=767 mobile, >=768 desktop (PI_LAYOUT_BREAKPOINT=768).
 * Dual modes: `list` (default, home = session list) / `drawer` (chat page home, sidebar drawer).
 * Data/actions shared with desktop (PiSidebarData/Actions); no duplicated data layer.
 */
import type { PiSidebarActions, PiSidebarData, PiSidebarSession } from "../sidebar/types.ts"
import { t } from "../../i18n/index.ts"

export const PI_MOBILE_NAV_MODES = ["list", "drawer"] as const
export type PiMobileNavMode = (typeof PI_MOBILE_NAV_MODES)[number]
export const PI_MOBILE_NAV_DEFAULT: PiMobileNavMode = "list"

export const PI_MOBILE_METRICS = {
  topBarH: 54,
  deviceBarH: 48,
  newSessionH: 46,
  drawerMinWidth: 288,
  drawerMaxWidth: 340,
  drawerRightInset: 68,
  groupHeaderH: 34,
  sessionRowH: 60,
  swipeActionsW: 148,
  swipeActionW: 74,
  safeAreaBottom: 30,
  touchMin: 44,
  longPressCardMaxW: 320,
  /** Content column cap on wide mobile layouts (e.g. iPad mini portrait 744): list / chat / search / inbox / notices center at equal width (--pm-column-gutter in mobile.css) */
  columnMaxW: 640,
} as const

/** Mobile shell props: same data/actions, mode swaps only the navigation shell. */
export interface PiMobileNavProps {
  mode: PiMobileNavMode
  data: PiSidebarData
  actions: PiSidebarActions
  /** Mobile shell route (list home / chat page); component never touches relay directly */
  page: "list" | "session"
  onOpenSession: (sessionKey: string) => void
  onBackToList: () => void
  /** Mode switch (settings / debugging; official entry is MobileNavSetting) */
  onModeChange?: (mode: PiMobileNavMode) => void
  /** Drawer open state (passed when controlled) */
  drawerOpen?: boolean
  onDrawerOpenChange?: (open: boolean) => void
  /** Chat page top bar: current session title and subtitle (device name); title falls back to data.serverName when omitted */
  sessionTitle?: string
  sessionSubtitle?: string
  /** Count on chat page top bar left button: items waiting on you in other sessions */
  sessionAttentionCount?: number
  /** Click session title (session info) / panels & tools / trailing ... (session menu); entries omitted when absent */
  onSessionInfo?: () => void
  onSessionPane?: () => void
  onSessionMenu?: () => void
  /** Long-press menu "More": opens full session menu for that row (fork / clone / export / tree...); otherwise pin / archive only */
  onRowMenu?: (session: PiSidebarSession) => void
  /** Long-press menu direct rename action */
  onRowRename?: (session: PiSidebarSession) => void
  /** Long-press menu direct delete action */
  onRowDelete?: (session: PiSidebarSession) => void
  /** Archive view (local archive list, matching desktop sidebar plain "Archive" row): list shows archived rows only, toggled by actions.openArchiveView */
  archiveView?: boolean
  /** Count of locally archived sessions ("Archive" entry on list home shows only when > 0) */
  archivedCount?: number
}

/** Two cards for the "Mobile interaction UI" setting (shared across all three settings pages; verbatim copy in design M §6). */
export interface PiMobileNavSettingProps {
  value: PiMobileNavMode
  onChange: (mode: PiMobileNavMode) => void
  disabled?: boolean
}

/** Verbatim copy (design M §6; do not rewrite) */
export const PI_MOBILE_NAV_COPY = {
  title: t("Mobile interaction UI"),
  drawerName: t("Drawer"),
  drawerDesc: t("Session page is primary; sidebar slides in from the left"),
  listName: t("List view"),
  listDesc: t("Home is a session list; see each session’s status at a glance"),
  footnote: t("Takes effect immediately after switching; only affects mobile."),
} as const

/* ---- Mobile shell display model (Codex/Cursor mobile shell host mapping; task-36) ---- */

/**
 * P11 shared mobile framework data/action contract (task-36, owned by codex-dev).
 *
 * Defines only the **display model** needed by the mobile shell, without importing relay/variant code: hosts (Cursor/Claude/Codex mobile shells)
 * map relay data to MobileModel and bind actions to act/relay; shared module handles shell and interactions only.
 * Once arch B0 sidebar model/prefs land, host mapping can reuse `@/pi/model/sidebarSource`.
 */

export type MobileRowMarker = "running" | "waiting" | "error" | "idle" | "none"

export interface MobileDevice {
  id: string
  name: string
  online: boolean
  platform?: string
}

export interface MobileSession {
  id: string
  title: string
  /** Second-line summary: one concise line from the latest status event; empty if none (row height unchanged) */
  summary?: string
  /** Right-side time label (Just now / Nm / Nh / Yesterday / date) */
  timeLabel?: string
  marker?: MobileRowMarker
  deviceId?: string
  /** For long-press card: repo / path / device */
  repo?: string | null
  path?: string | null
  deviceName?: string | null
  pinned?: boolean
}

export interface MobileGroup {
  key: string
  label: string
  sessions: readonly MobileSession[]
  collapsed?: boolean
  /** Right-side group header text (N sessions) */
  countLabel?: string
}

export interface MobileModel {
  devices: readonly MobileDevice[]
  activeDeviceId?: string | null
  groups: readonly MobileGroup[]
  pinned?: readonly MobileSession[]
  /** Bottom identity row: relay server name (P11 convention, no username shown) */
  serverName?: string
  loading?: boolean
  emptyText?: string
  /** Device menu open state (optional controlled) */
  deviceMenuOpen?: boolean
}

export interface MobileActions {
  onNewSession: () => void
  onOpenSettings: () => void
  onOpenSearch: () => void
  onOpenSession: (session: MobileSession) => void
  onSelectDevice?: (device: MobileDevice) => void
  onToggleDeviceMenu?: (open: boolean) => void
  onToggleGroup?: (group: MobileGroup) => void
  onPin: (session: MobileSession) => void
  onArchive: (session: MobileSession) => void
  /** Close current overlay from long-press card / drawer */
  onCloseOverlay?: () => void
}

/** List-mode swipe-left action layer width: two buttons of 74 each, total 148 (mobile book §4.5) */
export const MOBILE_SWIPE_WIDTH = 148
/** List page top bar / drawer top bar inset */
export const MOBILE_TOPBAR_HEIGHT = 54
/** Bottom safe area: Home indicator bar zone */
export const MOBILE_SAFE_BOTTOM = 30
