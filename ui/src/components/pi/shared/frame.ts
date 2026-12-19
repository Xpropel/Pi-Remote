import { createContext, useContext } from "react"
import type { PiPhoneDockLayout } from "@/pi/model/phoneDock"

/*
 * Viewport frame (P6, p6-base): PiRoot product-mode input (PiDeviceFrame), frame passed to components (usePiFrame),
 * and dock height caps passed by PiPhonePage to dock components (usePiDockLayout).
 *
 * P2.5 headless: PiDeviceFrame / PiFrame / PiFrameContext / usePiFrame moved to `@/pi/headless` (visual-free infra reusable by variant v2);
 * this file keeps re-exports (all historical imports unchanged) + cursor phone dock PiDockLayoutContext (cursor-only, not for variants).
 */

export { PiFrameContext, usePiFrame } from "@/pi/headless/frame"
export type { PiDeviceFrame, PiFrame } from "@/pi/headless/frame"

export const PiDockLayoutContext = createContext<PiPhoneDockLayout | null>(null)

/**
 * Dock height caps (P6.3, design §4.2 rules 3-4): PiPhonePage computes phoneDockLayout(vvHeight, keyboardOpen, null) from the viewport frame;
 * dock components only read the result (dockMax = 50% keyboard closed / 60% open, approvalMax = 40% open). null outside phone dock.
 * The same numbers are written to [data-pi-dock] as --cw-pi-dock-max / --cw-pi-approval-max (for CSS).
 */
export function usePiDockLayout(): PiPhoneDockLayout | null {
  return useContext(PiDockLayoutContext)
}
