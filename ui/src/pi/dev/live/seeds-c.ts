import { C_IDS } from "@/pi/containers/cShared"
import { PI_UI_IDS } from "@/pi/containers/types"
import type { PiLiveSeed } from "./seeds"

/*
 * Initial UI states for track c's 12 screens (#/live, R2/p5-lanes.md §4): new-session, new-session-picker, composer-keyboard, slash-menu, mention-menu,
 * attach-menu, model-menu, queue-panel, command-palette, dialog-usage, settings, quick-settings.
 * UI state only (which menu / sheet / dialog is open, which model row is hovered); raw relay fields like draft, mentions, and pending images live in fixtures/live/<id>.ts.
 * Omitted screens: composer-keyboard / slash-menu / mention-menu open menus from draft text; new-session / settings views live in shell-level seeds.ts.
 */
export const LIVE_SEEDS_C: Record<string, PiLiveSeed> = {
  "new-session-picker": { desktop: { menu: { id: C_IDS.newFolder } }, phone: { sheet: { id: C_IDS.newFolder } } },
  "attach-menu": { desktop: { menu: { id: C_IDS.plus } }, phone: { sheet: { id: C_IDS.plus } } },
  // Hover Gemini 2.5 Pro on desktop (shows pricing card, matching gallery screen c/model-menu hoverKey)
  "model-menu": { desktop: { menu: { id: C_IDS.model, arg: "google/gemini-2.5-pro" } }, phone: { sheet: { id: C_IDS.model } } },
  "queue-panel": { desktop: { menu: { id: C_IDS.queue } }, phone: { sheet: { id: C_IDS.queue } } },
  "command-palette": { ui: { paletteOpen: true } },
  "dialog-usage": { desktop: { dialog: { id: PI_UI_IDS.usage, arg: "r-s1" } }, phone: { sheet: { id: PI_UI_IDS.usage, arg: "r-s1" } } },
  // Desktop: display-options menu open from footer sliders; phone: list page + display-options sheet
  "quick-settings": { desktop: { menu: { id: PI_UI_IDS.displayOptions } }, phone: { phonePage: "list", sheet: { id: PI_UI_IDS.displayOptions } } },
}
