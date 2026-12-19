import { PI_UI_IDS } from "@/pi/containers/types"
import { VIEWPORT_PATH } from "../fixtures/shared"
import type { PiLiveSeed } from "./seeds"

/*
 * Initial UI states for track b's 9 screens (#/live, R2/p5-lanes.md §4): conversation, conversation-streaming, approval-waiting, stream-errors,
 * session-archived, changes-pane, terminal-pane, file-pane, task-panel.
 * UI state only; edit fixtures/live/<id>.ts for raw relay fields (updates L2; log in track b notes).
 * - file-pane: right pane opens in file view (shell seeds.ts sets pane: "file"), showing useMobileViewport.ts clicked from the stream.
 * - task-panel: tray "Tasks 2/4" selected, panel open — popover above tray on desktop (ui.menu), half-height sheet on phone (ui.sheet).
 */
export const LIVE_SEEDS_B: Record<string, PiLiveSeed> = {
  "file-pane": { ui: { file: VIEWPORT_PATH } },
  "task-panel": { desktop: { menu: { id: PI_UI_IDS.tasks } }, phone: { sheet: { id: PI_UI_IDS.tasks } } },
  // S3: terminal view empty state / retained after window elapsed
  "s3-terminal-ended": { ui: { pane: "terminal" } },
  "s3-terminal-held": { ui: { pane: "terminal" } },
}
