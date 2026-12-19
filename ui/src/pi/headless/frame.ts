/**
 * Viewport frame (P2.5 headless, extracted from `components/pi/shared/frame.ts`, which re-exports for legacy imports).
 *
 * **Non-visual** headless infrastructure: types + React Context only, no className / JSX / CSS / tokens.
 * Variant v2 may import `@/pi/headless` (reusable allowlist §3); cursor PiRoot routes through here too.
 */
import { createContext, useContext } from "react"

/**
 * Product-mode (P6.1) viewport supplied by pi/hooks/usePiDevice (useMobileViewport + window.innerHeight).
 * Passed to PiHeadlessRoot.device by PiApp and dev device-mode routes (#/live, #/play with vp=device).
 */
export interface PiDeviceFrame {
  /** Keyboard is open (useMobileViewport.keyboard); active only in mobile layout */
  keyboard: boolean
  /** Visual viewport height: visualViewport.height when keyboard is open, else window.innerHeight (matches useMobileViewport) */
  height: number
  /** visualViewport.offsetTop (when keyboard is open; otherwise 0) */
  offsetTop: number
  /** Layout viewport height (window.innerHeight) */
  layoutHeight: number
}

/**
 * Viewport frame provided by root to components (PiFrameContext): consumed by mobile dock height, sheet clearance, stick-to-bottom scroll, etc.
 * Stage: visual height = stage height (keyboard screen 844 - 336 = 508), offset 0, safe area 47 / 0; product: measured from device and env(safe-area-inset-top).
 */
export interface PiFrame {
  mode: "stage" | "product"
  /** Keyboard is open in mobile layout */
  keyboardOpen: boolean
  /** Visual viewport height (CSS px) */
  vvHeight: number
  /** Top edge of visual viewport within layout viewport (product root translates here while keyboard is open) */
  vvOffsetTop: number
  /** Top safe-area inset (measured env(safe-area-inset-top) / fixed stage value) */
  safeTop: number
  /** Height at bottom of root obscured by keyboard */
  keyboardH: number
}

/** Fallback viewport frame outside any root: stage frame with keyboard closed (matches components/pi/shared/frame.ts) */
export const DEFAULT_PI_FRAME: PiFrame = { mode: "stage", keyboardOpen: false, vvHeight: 844, vvOffsetTop: 0, safeTop: 0, keyboardH: 0 }

export const PiFrameContext = createContext<PiFrame>(DEFAULT_PI_FRAME)

/** Current root viewport frame (DEFAULT_PI_FRAME outside a root) */
export function usePiFrame(): PiFrame {
  return useContext(PiFrameContext)
}
