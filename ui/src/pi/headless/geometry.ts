/**
 * Unstyled root viewport geometry calculation (P2.5 headless, extracted from PiRoot).
 *
 * Matches P6.1 `PiRoot` exactly (stage safe area / product env() probe / keyboard frame), without React, CSS, or className:
 * - cursor's PiRoot reuses this via `usePiRootGeometry` (./usePiRootGeometry.ts);
 * - variant v2 uses `PiHeadlessRoot` + `usePiRootGeometry` with its own root DOM / classes / tokens.
 *
 * Pure functions + constants: directly loadable by node --test (test/pi-ui-independence.test.mjs).
 */
import type { PiLayout } from "@/components/pi/shared/viewport"
import type { PiDeviceFrame, PiFrame } from "./frame"

/** Safe area matching gallery stage (inferred/estimated, not measured on device; pi/shell-changes.md section 3) */
export const PI_SAFE_AREA: Record<PiLayout, { top: number; bottom: number }> = {
  phone: { top: 47, bottom: 34 },
  desktop: { top: 0, bottom: 0 },
}

/** Placeholder keyboard height on stage screens (matches gallery PI_KEYBOARD_H) */
export const PI_KEYBOARD_HEIGHT = 336

/** Stage heights (matches gallery PI_STAGE) */
export const PI_STAGE_HEIGHT: Record<PiLayout, number> = { phone: 844, desktop: 900 }

export interface PiRootGeometryInput {
  viewport: PiLayout
  /** Stage screen keyboard flag (phone layout only); product mode reads device.keyboard instead */
  keyboard?: boolean
  /** Product mode viewport frame; omitted = stage mode (gallery) */
  device?: PiDeviceFrame
  /** Measured top safe area in product mode (from ResizeObserver + env(safe-area-inset-top) probe; default 0) */
  safeTop?: number
}

/** Geometry output for the root node (visually agnostic, shared by cursor and variant v2) */
export interface PiRootGeometry {
  mode: "stage" | "product"
  product: boolean
  phone: boolean
  keyboardOpen: boolean
  /** Height of root bottom covered by keyboard (product: layout bottom - visual bottom; stage: PI_KEYBOARD_HEIGHT or 0) */
  keyboardH: number
  /** Visual viewport height */
  vvHeight: number
  /** Top offset of visual viewport within layout viewport (amount root translates when product keyboard is open) */
  vvOffsetTop: number
  /** Top safe area: measured probe in product mode, PI_SAFE_AREA on stage */
  safeTop: number
  /** Frame passed to PiFrameContext (preserves historical field semantics) */
  frame: PiFrame
}

/** Pure calculation: viewport / keyboard / product frame / measured safe area -> root geometry + viewport frame. */
export function piRootGeometry(input: PiRootGeometryInput): PiRootGeometry {
  const { viewport, keyboard = false, device, safeTop: probeTop = 0 } = input
  const product = device != null
  const phone = viewport === "phone"
  const keyboardOpen = product ? phone && device.keyboard : keyboard && phone
  const keyboardH = !keyboardOpen
    ? 0
    : product
      ? Math.max(0, Math.round(device.layoutHeight - device.offsetTop - device.height))
      : PI_KEYBOARD_HEIGHT
  const vvHeight = product ? device.height : PI_STAGE_HEIGHT[viewport] - keyboardH
  const vvOffsetTop = product && keyboardOpen ? device.offsetTop : 0
  const safeTop = product ? probeTop : PI_SAFE_AREA[viewport].top
  const mode = product ? ("product" as const) : ("stage" as const)
  return {
    mode,
    product,
    phone,
    keyboardOpen,
    keyboardH,
    vvHeight,
    vvOffsetTop,
    safeTop,
    frame: { mode, keyboardOpen, vvHeight, vvOffsetTop, safeTop, keyboardH },
  }
}
