import { useMemo, useState } from "react"

/**
 * UI state for interactive route #/play/<id> (P4, R2/p4-lanes.md §4). Gallery data only, no relay; P5 DesktopApp / PhoneApp
 * swap in real containers and usePiUiState. State here is shell-level (view, sidebar, right pane, command palette, turn running, phone page, open sheet / dialog);
 * per-lane menu toggles live inside each lane's widgets or play/<lane>.tsx.
 */

export type PlayView = "session" | "new" | "settings"
export type PlayPane = "changes" | "terminal" | "shell" | "file" | null
export type PlayPhonePage = "list" | "chat"

export interface PlayUi {
  /** Initial state id on mount (= route <id>); lanes arrange their own initial data from this (e.g. lane b shows approval card on "approval-waiting") */
  screen: string
  view: PlayView
  /** Active session */
  roomId: string
  sidebar: "expanded" | "rail"
  pane: PlayPane
  paletteOpen: boolean
  /** Turn running (S3, primary round button is Stop) */
  running: boolean
  phonePage: PlayPhonePage
  /** Open phone sheet / desktop dialog: lane-owned id prefixed with lane name ("a:session-info", "c:model") */
  sheet: string | null
  dialog: string | null
  /** Last shell action (human-readable, also used by ui-interact text assertions) */
  lastAction: string | null
}

export interface PlayActions {
  newSession(): void
  openSettings(): void
  openSession(roomId?: string): void
  toggleSidebar(): void
  togglePane(): void
  setPane(pane: PlayPane): void
  setPaletteOpen(open: boolean): void
  stop(): void
  setPhonePage(page: PlayPhonePage): void
  openSheet(id: string): void
  closeSheet(): void
  openDialog(id: string): void
  closeDialog(): void
}

/** Props received by each lane's play widgets */
export interface PlaySlotProps {
  ui: PlayUi
  act: PlayActions
  variant: "desktop" | "phone"
}

/** Initial preset (excludes `screen`, filled by the route) */
export type PlayPreset = Partial<Omit<PlayUi, "screen">>

/**
 * Shell initial presets: ids match design screens so ui-interact opens them by screen id (--route "#/play/{id}?vp={vp}&theme={theme}").
 * Per-lane presets live in PLAY_PRESETS_<lane> inside play/<lane>.tsx and are merged by PlayRoute (lane overrides shell on matching id).
 */
export const PLAY_PRESETS: Record<string, PlayPreset> = {
  "session-list": { phonePage: "list" },
  conversation: {},
  "conversation-streaming": { running: true },
  "new-session": { view: "new" },
  "changes-pane": { pane: "changes" },
  settings: { view: "settings" },
}

/** Shell overlay primitives self-test page (PiDialog / PiSheet / PiMenu focus, Esc, background inert), not a design screen */
export const PLAY_PRIMITIVES_ID = "overlays"

const BASE: Omit<PlayUi, "screen"> = {
  view: "session",
  roomId: "r-s1",
  sidebar: "expanded",
  pane: null,
  paletteOpen: false,
  running: false,
  phonePage: "chat",
  sheet: null,
  dialog: null,
  lastAction: null,
}

export function usePlayUi(screen: string, preset: PlayPreset): [PlayUi, PlayActions] {
  const [ui, setUi] = useState<PlayUi>(() => ({ ...BASE, ...preset, screen }))
  const act = useMemo<PlayActions>(() => {
    const patch = (lastAction: string, next: (ui: PlayUi) => Partial<PlayUi>) => setUi((cur) => ({ ...cur, ...next(cur), lastAction }))
    return {
      newSession: () => patch("new-session", () => ({ view: "new", pane: null, phonePage: "chat" })),
      openSettings: () => patch("settings", () => ({ view: "settings", pane: null })),
      openSession: (roomId) => patch("open-session", (cur) => ({ view: "session", roomId: roomId ?? cur.roomId, phonePage: "chat" })),
      toggleSidebar: () => patch("toggle-sidebar", (cur) => ({ sidebar: cur.sidebar === "expanded" ? "rail" : "expanded" })),
      // Right pane only exists in session view; when closed, Cmd+. opens the default Changes view
      togglePane: () => patch("toggle-pane", (cur) => (cur.view !== "session" ? {} : { pane: cur.pane ? null : "changes" })),
      setPane: (pane) => patch("set-pane", () => ({ pane })),
      setPaletteOpen: (paletteOpen) => patch(paletteOpen ? "open-palette" : "close-palette", () => ({ paletteOpen })),
      stop: () => patch("stop", () => ({ running: false })),
      setPhonePage: (phonePage) => patch(`phone-${phonePage}`, () => ({ phonePage })),
      openSheet: (sheet) => patch(`sheet:${sheet}`, () => ({ sheet })),
      closeSheet: () => patch("close-sheet", () => ({ sheet: null })),
      openDialog: (dialog) => patch(`dialog:${dialog}`, () => ({ dialog })),
      closeDialog: () => patch("close-dialog", () => ({ dialog: null })),
    }
  }, [])
  return [ui, act]
}
