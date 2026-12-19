import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react"
import type { PiLayout, PiTheme } from "@/components/pi/shared/viewport"
import { PiFrameContext, type PiDeviceFrame } from "./frame"
import { piRootGeometry, type PiRootGeometry } from "./geometry"
import { usePiPrivacy } from "./privacyContext"

/**
 * Headless root (P2.5): extracts **visually agnostic** product layout logic from PiRoot for reuse by the cursor UI (PiRoot):
 * - Product mode: fixed full-viewport root, 100dvh height (caller CSS provides 100vh fallback), shifts to visualViewport.offsetTop while keyboard is open;
 * - Stage mode (dev gallery): absolute inset-0 filling the stage;
 * - Measured top safe area: invisible probe with height = env(safe-area-inset-top) + ResizeObserver (remeasures on rotation);
 * - Geometry / keyboard math lives in ./geometry.ts (pure functions); mirrors `data-pi-theme` / `data-pi-layout` / `data-pi-mode` onto `<html>`;
 * - Exposes viewport frame (PiFrame) via PiFrameContext for pure behaviors (phone dock, sheet inset, stick-to-bottom).
 *
 * **Zero visual styling**: no className, no tokens, no CSS imports. Usage (caller provides its own root DOM classes / styles):
 *
 * ```tsx
 * import { PiHeadlessRoot } from "@/pi/headless"
 *
 * export function CursorShell({ relay, ui, act, layout, theme, device, keyboardOpen }: VariantAppProps) {
 *   return (
 *     <PiHeadlessRoot ui="cursor" viewport={layout} theme={theme} keyboard={keyboardOpen} device={device} className="cursor-root">
 *       ...custom DOM / CSS...
 *     </PiHeadlessRoot>
 *   )
 * }
 * ```
 *
 * Calls usePiRootGeometry internally (probe + geometry); cursor PiRoot already computes it once and may pass `geometry` / `probeRef` to reuse
 * without rendering a duplicate probe or remeasuring (internal hook ref stays detached, one no-op effect).
 */

export interface PiHeadlessRootOptions {
  viewport: PiLayout
  theme: PiTheme
  /** Keyboard flag for stage screens (phone layout only); product mode reads device.keyboard */
  keyboard?: boolean
  /** Viewport frame in product mode; omit for stage mode (dev gallery) */
  device?: PiDeviceFrame
}

/**
 * Measured top safe area + root geometry in product mode. Pure behavior hook: returns no JSX and touches no className/style.
 * Caller (PiHeadlessRoot or cursor PiRoot) renders the probe element; see `data-pi-safe-probe` in PiHeadlessRoot for ref and style.
 */
export function usePiRootGeometry(options: PiHeadlessRootOptions): { geometry: PiRootGeometry; probeRef: RefObject<HTMLDivElement | null> } {
  const { viewport, theme, keyboard = false, device } = options
  const product = device != null
  const probeRef = useRef<HTMLDivElement>(null)
  const [safeTop, setSafeTop] = useState(0)
  useLayoutEffect(() => {
    const el = probeRef.current
    if (!product || !el) return
    const read = () => setSafeTop(Math.round(el.getBoundingClientRect().height))
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [product, theme, viewport])
  const geometry = useMemo(() => piRootGeometry({ viewport, keyboard, device, safeTop }), [viewport, keyboard, device, safeTop])
  return { geometry, probeRef }
}

export interface PiHeadlessRootProps extends PiHeadlessRootOptions {
  /** Variant marker on root node (sets data-pi-ui; existing cursor UI = "cursor") */
  ui?: string
  /** Precomputed geometry (passed by cursor PiRoot to avoid double measurement); omit to compute internally */
  geometry?: PiRootGeometry
  /** Probe ref paired with geometry; omit to create internally */
  probeRef?: RefObject<HTMLDivElement | null>
  /** Visual class names (the shell's own CSS / Tailwind; headless itself emits no class names) */
  className?: string
  /** Extra inline styles (cursor uses it for --cw-pi-* vars; other variants rarely need it) */
  style?: CSSProperties
  children?: ReactNode
}

export function PiHeadlessRoot(props: PiHeadlessRootProps) {
  const { viewport, theme, ui = "cursor", keyboard = false, device, geometry: presetGeometry, probeRef: presetProbeRef, className, style, children } = props
  const internal = usePiRootGeometry({ viewport, theme, keyboard, device })
  const geometry = presetGeometry ?? internal.geometry
  const probeRef = presetProbeRef ?? internal.probeRef
  const product = geometry.product
  // Privacy mode (P13 host consumer): Settings writes only local pref, host root sets data-pi-privacy; redaction is CSS-only, data stays untouched.
  const privacy = usePiPrivacy()
  // Mirror data-pi-theme / data-pi-layout / data-pi-mode / data-pi-privacy onto <html> (so portals and sidebar hover cards follow);
  // cleanup clears only attributes set by this instance
  useLayoutEffect(() => {
    const el = document.documentElement
    el.setAttribute("data-pi-theme", theme)
    el.setAttribute("data-pi-layout", viewport)
    if (product) el.setAttribute("data-pi-mode", "product")
    if (privacy) el.setAttribute("data-pi-privacy", "on")
    else el.removeAttribute("data-pi-privacy")
    return () => {
      if (el.getAttribute("data-pi-theme") === theme) el.removeAttribute("data-pi-theme")
      if (el.getAttribute("data-pi-layout") === viewport) el.removeAttribute("data-pi-layout")
      if (product && el.getAttribute("data-pi-mode") === "product") el.removeAttribute("data-pi-mode")
      if (el.getAttribute("data-pi-privacy") === "on") el.removeAttribute("data-pi-privacy")
    }
  }, [theme, viewport, product, privacy])
  // Product mode: fixed full-viewport + 100dvh (caller CSS provides 100vh fallback); shifts to visualViewport top and anchors bottom to layout viewport bottom when keyboard is open.
  // Stage mode: absolute inset-0 filling stage (gallery stage is position: relative).
  const rootStyle: CSSProperties = {
    ...(product
      ? {
          position: "fixed",
          top: 0,
          left: 0,
          width: "100%",
          height: "100dvh",
          ...(geometry.keyboardOpen ? { top: geometry.vvOffsetTop, bottom: 0, height: "auto" } : null),
        }
      : { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }),
    colorScheme: theme,
    ...style,
  }
  return (
    <div
      data-pi-root=""
      data-pi-ui={ui}
      data-pi-mode={product ? "product" : undefined}
      data-pi-theme={theme}
      data-pi-layout={viewport}
      data-pi-privacy={privacy ? "on" : undefined}
      data-pi-keyboard={geometry.keyboardOpen ? "" : undefined}
      className={className}
      style={rootStyle}
    >
      {product ? (
        <div
          ref={probeRef}
          aria-hidden
          data-pi-safe-probe=""
          style={{ position: "absolute", left: 0, top: 0, width: 0, height: "env(safe-area-inset-top, 0px)", visibility: "hidden", pointerEvents: "none" }}
        />
      ) : null}
      <PiFrameContext.Provider value={geometry.frame}>{children}</PiFrameContext.Provider>
    </div>
  )
}
