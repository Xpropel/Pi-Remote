import type { PlayPreset } from "./state"

/**
 * Initial states for lane c (#/play/<id>, merged by PlayRoute; overrides shell on matching id, R2/p4-lanes.md §4). Owned by lane c.
 * Shell already provides session-list, conversation, conversation-streaming, new-session, changes-pane, settings (state.ts).
 * Lane-specific initial data is set up in play/c.tsx initialState by ui.screen (queue panel open, usage dialog open, folder menu open).
 * Ids match area-c design screens; phone sheet ids live in C_SHEET_* inside play/c.tsx.
 */
export const PLAY_PRESETS_C: Record<string, PlayPreset> = {
  /** Running, tray adds "Queued 2", queue panel open (desktop tray popover / phone half-height sheet) */
  "queue-panel": { running: true, sheet: "c:queue" },
  /** Command palette open (desktop PiOverlay / phone full-height sheet) */
  "command-palette": { paletteOpen: true },
  /** Usage & cost dialog open */
  "dialog-usage": {},
  /** New session with folder picker open (desktop anchored menu / phone sheet) */
  "new-session-picker": { view: "new", sheet: "c:new-folder" },
  /** Phone list page + display options sheet (desktop trigger is account-area sliders, wired by lane a) */
  "quick-settings": { phonePage: "list", sheet: "c:display-options" },
}
