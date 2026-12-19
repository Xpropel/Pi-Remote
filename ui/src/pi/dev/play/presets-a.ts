import { A_PAIRING, A_SESSION_MENU, A_SHEET_SESSION_INFO } from "./a"
import type { PlayPreset } from "./state"

/**
 * Track a presets (#/play/<id>, merged by PlayRoute; overrides shell on id clash, R2/p4-lanes.md §4). Owned by track a.
 * Shell already provides session-list, conversation, conversation-streaming, new-session, changes-pane, and settings (state.ts).
 * Track-specific initial data is set in play/a.tsx per ui.screen (initialA: session-search starts with query "keyboard", session-menu targets r-s4).
 * Phone sheet and desktop dialog share one preset: sheet renders only on phone, dialog only on desktop.
 */
export const PLAY_PRESETS_A: Record<string, PlayPreset> = {
  /** Title search open (desktop sidebar search box / phone top bar search box), query "keyboard" */
  "session-search": { phonePage: "list" },
  /** Phone: session menu sheet after long-pressing r-s4; desktop context menu cannot be pre-opened so it shows the session list */
  "session-menu": { phonePage: "list", sheet: A_SESSION_MENU },
  /** Phone: session info sheet after tapping the title; desktop: title hover card open */
  "session-info": { sheet: A_SHEET_SESSION_INFO },
  /** Devices & pairing dialog (desktop 560 / phone full-height sheet), opened from the list page */
  "device-pairing": { phonePage: "list", dialog: A_PAIRING, sheet: A_PAIRING },
}
