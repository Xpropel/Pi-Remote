import type { ReactNode } from "react"
import type { PiUi, PiUiActions, PiUiOverlay } from "@/pi/hooks/usePiUiState"
import { selectedRow, sessionIntent } from "../model/sessionActions.ts"
import type { Relay } from "@/relay/useRelay"

/*
 * Shared container contract (plan §7.0, P5.3-5.5; defined by p5-base, R2/p5-lanes.md §2).
 * Data flow: `useRelay()` is called once in PiApp -> containers read their slice -> pure functions in pi/model -> widget props. Widgets stay relay-agnostic (D10).
 * Owned by p5-base: read-only to lanes; propose edits in R2/lane-requests/p5-<lane>.md.
 */

export type { Relay }

export type PiVariant = "desktop" | "phone"

/** Props handed from PiAppBody to DesktopApp / PhoneApp. */
export interface PiAppProps {
  relay: Relay
  ui: PiUi
  act: PiUiActions
  /** Phone keyboard open (production: P6.1 useMobileViewport; gallery #/live: screen keyboard flag). Always false on desktop. */
  keyboardOpen: boolean
  /** Move from sign-in to the explicit computer review on the selected relay. */
  onReviewPair?: (code: string) => void
}

/** Props received by all containers. */
export interface PiContainerProps extends PiAppProps {
  variant: PiVariant
}

/**
 * Extra chrome computed by lane a (DeviceOfflineContainer) from device/room state for transcript (b) and composer (c).
 * Example: offline top notice "ThinkPad disconnected, history only", desktop attach copy box, phone full-width copy box under status row.
 */
export interface PiSessionExtras {
  /** Notice line at the top of transcript (PiTranscript topLine). */
  topLine?: ReactNode
  /** Trailing slot in composer status row (PiComposerDock statusTrailing, desktop). */
  statusTrailing?: ReactNode
  /** Full-width copy field below composer status row (PiStatusRowData.copy, phone). */
  statusCopy?: string
}

/**
 * Cross-lane overlay IDs (PiUi menu / sheet / dialog). Lane-private IDs live in that lane's own file with a lane prefix.
 * Dialog convention: desktop act.openDialog, phone act.openSheet (PiDialog renders as a full-height sheet at 390 inside PiPhonePage's sheet slot);
 * use openPiDialog / piDialogOf / closePiDialog below without branching. `arg` holds the target (session id, etc.).
 */
export const PI_UI_IDS = {
  /** Rename / delete confirmation (a: SessionMenuContainer); also opened by c's command palette. */
  rename: "a:rename",
  delete: "a:delete",
  /** Scheduled messages list modal (a: SessionMenuContainer, design D §3.7 room management). Opened from session menu "Scheduled messages (N)". */
  schedules: "a:schedules",
  /** Devices & pairing (a: PairingContainer). Opened by settings / device menu "Pair new device...". */
  pairing: "a:pairing",
  /** Tasks panel (b: TaskPanelContainer). Opened from tray "Tasks n/m": desktop act.openMenu (dock panel slot), phone act.openSheet. */
  tasks: "b:tasks",
  /** Display options (c: DisplayOptionsContainer). Desktop uses PiSidebar optionsMenu (anchored, no id); phone footer sliders open this sheet. */
  displayOptions: "c:display-options",
  /** Dialog family (c: DialogsContainer, plan 5.5, design §2 H). Opened by session menu, slash commands, or command palette. */
  usage: "c:usage",
  regenerate: "c:regenerate",
  compact: "c:compact",
  fork: "c:fork",
  clone: "c:clone",
  tree: "c:tree",
  export: "c:export",
  hostSettings: "c:host-settings",
  systemPrompt: "c:system-prompt",
  tools: "c:tools",
  sessionState: "c:session-state",
  inspect: "c:inspect",
  /** Host diagnostics (c: HostDiagContainer, design B07 "Settings > Devices > device > Diagnostics"): arg = device id. Opened from device row in settings. */
  hostDiag: "c:host-diag",
} as const

/** Widget viewport layout: PiVariant maps directly to PiLayout via shared/viewport.ts. */
export { piLayoutOf } from "@/components/pi/shared/viewport"

/** Open a dialog-class overlay: desktop dialog slot, phone sheet slot. */
const sessionDialogs = new Set<string>([PI_UI_IDS.rename, PI_UI_IDS.delete, PI_UI_IDS.fork, PI_UI_IDS.export, PI_UI_IDS.tree, PI_UI_IDS.clone])
export function openPiDialog(p: Pick<PiContainerProps, "act" | "variant"> & Partial<Pick<PiContainerProps, "relay">>, overlay: PiUiOverlay): void {
  if (!overlay.session && sessionDialogs.has(overlay.id)) {
    if (!p.relay) return
    const row = selectedRow(p.relay, overlay.arg ?? p.relay.roomId)
    if (!row) return
    overlay = { ...overlay, session: sessionIntent(p.relay, row) }
  }
  if (p.variant === "phone") p.act.openSheet(overlay)
  else p.act.openDialog(overlay)
}

/** Currently open dialog-class overlay (reads dialog on desktop, sheet on phone). */
export function piDialogOf(p: Pick<PiContainerProps, "ui" | "variant">): PiUiOverlay | null {
  return p.variant === "phone" ? p.ui.sheet : p.ui.dialog
}

export function closePiDialog(p: Pick<PiContainerProps, "act" | "variant">): void {
  if (p.variant === "phone") p.act.closeSheet()
  else p.act.closeDialog()
}
