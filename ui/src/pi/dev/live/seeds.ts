import type { PiUiSeed } from "@/pi/hooks/usePiUiState"

/*
 * Initial UI state for #/live/<id> (plan P5.2; R2/p5-lanes.md §4). Fixtures (fixtures/live/<id>.ts) only hold raw relay fields;
 * UI states like open menus, active right pane view, or phone list page live here and feed usePiUiState's seed (persist: false).
 * This file holds shell-level seeds (p5-base); per-track seeds live in seeds-<track>.ts and override matching ids (shallow merge: ui -> desktop / phone).
 */

/** Seed for one screen: ui applies to both viewports, desktop / phone layer on top for their viewport only */
export interface PiLiveSeed {
  ui?: PiUiSeed
  desktop?: PiUiSeed
  phone?: PiUiSeed
}

export const LIVE_SEEDS: Record<string, PiLiveSeed> = {
  "session-list": { phone: { phonePage: "list" } },
  "new-session": { ui: { view: "new" } },
  "new-session-picker": { ui: { view: "new" } },
  settings: { ui: { view: "settings" } },
  "changes-pane": { ui: { pane: "changes" } },
  "terminal-pane": { ui: { pane: "terminal" } },
  "file-pane": { ui: { pane: "file" } },
}
