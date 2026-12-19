import { A_SESSION_INFO } from "@/pi/containers/SessionInfoContainer"
import { A_SESSION_MENU } from "@/pi/containers/SessionMenuContainer"
import { PI_UI_IDS } from "@/pi/containers/types"
import type { PiLiveSeed } from "./seeds"

/*
 * Initial UI state for the 11 lane-a screens (#/live, R2/p5-lanes.md §4): login, boot-loading, session-list, session-search, session-menu,
 * session-info, no-devices, reconnecting, device-offline, device-pairing, background-alerts.
 * UI state only; raw relay fields live in fixtures/live/<id>.ts (changing them affects L2 — record in lane-a log).
 * Omitted screens need no seed: login (no token), boot-loading (initial connect, phone defaults to list), no-devices (no sessions, phone defaults to list),
 * reconnecting / device-offline / background-alerts (chat page of active session); session-list phone list page is in shell-level seeds.ts.
 */
export const LIVE_SEEDS_A: Record<string, PiLiveSeed> = {
  // Query "keyboard" (static SearchContainer also fires a body search = gallery screen's "already clicked Search in message bodies")
  "session-search": { ui: { search: "keyboard" } },
  // Open session menu for r-s4: desktop context menu (static SessionMenuContainer places it beside the row like the gallery screen), phone long-press sheet on list page
  "session-menu": {
    desktop: { menu: { id: A_SESSION_MENU, arg: "r-s4" } },
    phone: { phonePage: "list", sheet: { id: A_SESSION_MENU, arg: "r-s4" } },
  },
  // Session info for r-s1: desktop pinned title hover card, phone title-tap sheet
  "session-info": {
    desktop: { menu: { id: A_SESSION_INFO } },
    phone: { sheet: { id: A_SESSION_INFO } },
  },
  // Devices & pairing: desktop dialog over chat, phone full-height sheet over list page (opened from settings, gear pressed)
  "device-pairing": {
    desktop: { dialog: { id: PI_UI_IDS.pairing } },
    phone: { phonePage: "list", sheet: { id: PI_UI_IDS.pairing } },
  },
}
