import { useMemo } from "react"
import type { PiDeviceFrame } from "@/components/pi/shared/frame"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { useMobileViewport } from "@/mobile/useMobileViewport"
import { useDesktop } from "@/shell/breakpoints"

export interface PiDevice {
  /** >= 768 uses desktop shell (shell/breakpoints.ts isDesktop); <= 767 uses phone shell (tablet form factors handled via useFormFactor). */
  desktop: boolean
  /** Component viewport (PiLayout: desktop / phone layout) */
  viewport: PiLayout
  /** Passed to PiRoot.device: keyboard state and visual viewport geometry */
  frame: PiDeviceFrame
}

/**
 * Product-mode viewport (P6.1, design sections 4.2 / 4.5): layout follows useDesktop() (768px breakpoint); keyboard and visual viewport follow useMobileViewport
 * (focusin + visualViewport resize/scroll; enters on shrink >= 120 or ratio <= 0.82, exits after delta <= 48 for 120ms or blur).
 * Called once each by PiApp and dev route device mode (#/live, #/play with vp=device). Keyboard is always closed on desktop.
 */
export function usePiDevice(): PiDevice {
  const desktop = useDesktop()
  const vp = useMobileViewport()
  const keyboard = !desktop && vp.keyboard
  const height = vp.height
  const offsetTop = keyboard ? vp.offsetTop : 0
  const layoutHeight = typeof window === "undefined" ? height : Math.round(window.innerHeight)
  // Stream and composer updates share this root. Keep the frame stable
  // unless the keyboard, breakpoint or actual viewport geometry changes.
  return useMemo<PiDevice>(() => ({
    desktop,
    viewport: desktop ? "desktop" : "phone",
    frame: { keyboard, height, offsetTop, layoutHeight },
  }), [desktop, keyboard, height, offsetTop, layoutHeight])
}
