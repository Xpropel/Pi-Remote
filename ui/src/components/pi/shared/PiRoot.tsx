import type { CSSProperties, ReactNode } from "react"
import type { PiTheme, PiLayout } from "@/components/pi/shared/viewport"
import type { PiUiVariant } from "@/pi/variants/types"
import { PiHeadlessRoot, usePiRootGeometry } from "@/pi/headless"
import { PI_SAFE_AREA } from "@/pi/headless/geometry"
import { cn } from "@/lib/utils"
import type { PiDeviceFrame } from "@/pi/headless/frame"
import "./pi-theme.css"

/*
 * P2.5 headless: root layout logic (<html> data attributes, product-mode fixed / 100dvh geometry, safe-area / keyboard frame,
 * PiFrameContext) moved to `@/pi/headless` (shared semantics). Only cursor **visual** concerns remain here:
 * - Class names (overflow-hidden / --cw-* tokens / antialiased) and pi-theme.css stay unchanged;
 * - Stage --cw-pi-safe-* / --cw-pi-keyboard-h and product --cw-pi-keyboard-h rules in pi-theme.css still apply;
 * - Zero changes to DOM structure, data-pi-* attributes, or classes (extra inline position geometry matches previous pi-theme.css computed values).
 */

export { PI_KEYBOARD_HEIGHT, PI_SAFE_AREA, PI_STAGE_HEIGHT } from "@/pi/headless/geometry"

export interface PiRootProps {
  viewport: PiLayout
  theme: PiTheme
  /**
   * Shell marker (P1 architecture line, brief §architecture contract 6): written to the root
   * node's data-pi-ui, default "cursor" — the only shell left (see PiUiVariant).
   */
  ui?: PiUiVariant
  /** Stage: screen piScreen.keyboard; applies only at 390x844 (--cw-pi-keyboard-h = 336px). Ignored in product mode (reads device.keyboard). */
  keyboard?: boolean
  /**
   * P6.1 product mode: passing this marks product (PiApp, dev route device mode); omitting = stage (gallery, L1 unchanged).
   * Product: root is fixed filling the window at 100dvh (100vh fallback in pi-theme.css); --cw-pi-safe-* reads env(safe-area-inset-*);
   * on phone layout with keyboard open, root translates to visualViewport.offsetTop anchored to layout viewport bottom, --cw-pi-keyboard-h = layout bottom - visual bottom
   * (iOS = keyboard height; Android resizes-content already shrinks layout viewport, so 0).
   */
  device?: PiDeviceFrame
  className?: string
  children?: ReactNode
}

/**
 * Root of every Pi screen (design §6.3, §7): sets data-pi-theme / data-pi-layout (used by pi-theme.css for dark mode and phone sizing),
 * mirrors both onto <html> so portaled menus and hover cards follow, and clears only its own values on unmount (stage too).
 * Stage fills its frame (absolute) with fixed safe-area / keyboard values; see device for product mode. Both expose viewport frame via usePiFrame.
 * P2.5: layout / viewport frame delegated to `@/pi/headless` (PiHeadlessRoot + usePiRootGeometry); this file supplies only cursor visual classes and --cw-* vars.
 */
export function PiRoot({ viewport, theme, ui = "cursor", keyboard = false, device, className, children }: PiRootProps) {
  const { geometry, probeRef } = usePiRootGeometry({ viewport, theme, keyboard, device })
  // Classes match original verbatim: product mode = base; stage mode = "absolute inset-0" + base.
  // Product positioning / 100dvh / keyboard offset come inline from headless; --cw-pi-* vars feed pi-theme.css and cursor components.
  const base = "overflow-hidden bg-(--cw-bg) text-(length:--cw-text-base) leading-(--cw-leading-base) text-(--cw-text) antialiased"
  const style = geometry.product
    ? ({
        "--cw-pi-keyboard-h": `${geometry.keyboardH}px`,
        colorScheme: theme,
      } as CSSProperties)
    : ({
        "--cw-pi-safe-top": `${PI_SAFE_AREA[viewport].top}px`,
        "--cw-pi-safe-bottom": `${PI_SAFE_AREA[viewport].bottom}px`,
        "--cw-pi-keyboard-h": `${geometry.keyboardH}px`,
        colorScheme: theme,
      } as CSSProperties)
  return (
    <PiHeadlessRoot
      viewport={viewport}
      theme={theme}
      ui={ui}
      keyboard={keyboard}
      device={device}
      geometry={geometry}
      probeRef={probeRef}
      className={geometry.product ? cn(base, className) : cn("absolute inset-0", base, className)}
      style={style}
    >
      {children}
    </PiHeadlessRoot>
  )
}
