import type { PlayPreset } from "./state"

/**
 * Initial states for lane b (#/play/<id>, merged by PlayRoute; overrides shell on matching id, R2/p4-lanes.md §4). Owned by lane b.
 * Shell already provides session-list, conversation, conversation-streaming, new-session, changes-pane, settings (state.ts).
 * Lane-specific initial data is set up in play/b.tsx by ui.screen.
 */

/** Area-b sheet / dialog ids (act.openSheet / openDialog; prefixed with lane name) */
export const B_SHEET_TASKS = "b:tasks"
export const B_LIGHTBOX = "b:lightbox"

export const PLAY_PRESETS_B: Record<string, PlayPreset> = {
  /** Right pane open on File view (tabs switch to Changes / Terminal) */
  "file-pane": { pane: "file" },
  /** Right pane open on Terminal view, turn running */
  "terminal-pane": { pane: "terminal", running: true },
  /** Waiting for your reply: turn running (no running row at end of stream); approval card sits in dock via lane c PlayDock rendering PlayApproval from play/b.tsx */
  "approval-waiting": { running: true },
  /** Task panel: opens straight into half-height sheet on phone (desktop tray popover owned by lane c) */
  "task-panel": { running: true, sheet: B_SHEET_TASKS },
  /** Three images in user card; clicking any opens it in lightbox */
  lightbox: {},
  /** Growing stream: turn running, appends one item every 0.6s (up to 40) to test stick-to-bottom, pull-up release, and new-message badge */
  "stream-grow": { running: true },
  /** 10k-item long transcript: 300-item render window + "Show 300 earlier messages" */
  "long-transcript": {},
}
