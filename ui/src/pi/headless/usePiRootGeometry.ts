import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import type { PiLayout, PiTheme } from "@/components/pi/shared/viewport"
import type { PiDeviceFrame } from "./frame"
import { piRootGeometry, type PiRootGeometry } from "./geometry"

export interface PiHeadlessRootOptions {
  viewport: PiLayout
  theme: PiTheme
  /** Keyboard flag for stage screens (phone layout only); product mode reads device.keyboard */
  keyboard?: boolean
  /** Viewport frame in product mode; omit for stage mode (dev gallery) */
  device?: PiDeviceFrame
  /** Precomputed geometry (passed by cursor PiRoot to avoid double measurement); omit to compute internally */
  geometry?: PiRootGeometry
  /** Probe ref paired with geometry; omit to create internally */
  probeRef?: RefObject<HTMLDivElement | null>
}

/**
 * Measured top safe area + root geometry in product mode. Pure behavior hook: returns no JSX and touches no className/style.
 * Caller (PiHeadlessRoot or cursor PiRoot) renders the probe element; see `data-pi-safe-probe` in PiHeadlessRoot for ref and style.
 */
export function usePiRootGeometry(options: PiHeadlessRootOptions): { geometry: PiRootGeometry; probeRef: RefObject<HTMLDivElement | null> } {
  const { viewport, keyboard = false, device, geometry: preset } = options
  const measure = device != null && preset == null
  const localRef = useRef<HTMLDivElement>(null)
  const probeRef = options.probeRef ?? localRef
  const [safeTop, setSafeTop] = useState(0)
  useLayoutEffect(() => {
    const el = probeRef.current
    if (!measure || !el) return
    const read = () => setSafeTop(Math.round(el.getBoundingClientRect().height))
    read()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read)
      return () => window.removeEventListener("resize", read)
    }
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure, probeRef])
  const geometry = useMemo(
    () => preset ?? piRootGeometry({ viewport, keyboard, device, safeTop }),
    [preset, viewport, keyboard, device, safeTop],
  )
  return { geometry, probeRef }
}
