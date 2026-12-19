/**
 * Geometry for mobile dock and sheets with inputs (design §4.2 rules 3-4, §4.3, §10; v1.2 D-05, v1.3 R2-M-07). Pure functions loaded directly by node --test.
 */

export type PiPhoneDockLayout = {
  /** Total dock max height (approval card + composer): 50% keyboard hidden, 60% keyboard open */
  dockMax: number
  /** Approval card max height: 40% keyboard open, same as dockMax when hidden */
  approvalMax: number
  /** Actual approval card height (clamped to approvalMax); 0 if no approval card */
  approvalHeight: number
}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n)
}

/** Returns null when vvHeight is unavailable (missing / <=0). Stage 844 hidden -> 422; 508 open -> dock 305, approval 203. */
export function phoneDockLayout(vvHeight: number, keyboardOpen: boolean, approvalHeight: number | null | undefined): PiPhoneDockLayout | null {
  if (!finite(vvHeight) || vvHeight <= 0) return null
  const dockMax = Math.round(vvHeight * (keyboardOpen ? 0.6 : 0.5))
  const approvalMax = keyboardOpen ? Math.round(vvHeight * 0.4) : dockMax
  const approval = finite(approvalHeight) && approvalHeight > 0 ? Math.min(approvalHeight, approvalMax) : 0
  return { dockMax, approvalMax, approvalHeight: approval }
}

export type PiSheetLayoutInput = {
  vvHeight: number
  vvOffsetTop: number
  /** Handle + title row */
  headerHeight: number
  /** Content area only */
  contentHeight: number
  footerHeight: number
  safeTop: number
  /** full = PiSheet(full) / mobile PiDialog: height fixed at cap */
  size?: "auto" | "half" | "full"
}
export type PiSheetLayout = { top: number; height: number; bodyHeight: number; compact: boolean }

/** Below this height drop the handle and title row (§4.3) */
export const PI_SHEET_COMPACT_BELOW = 160

/**
 * Sheet above keyboard (§4.3): height = min(header + content + footer, vvHeight - safeTop - 24); full fixes height at cap;
 * bottom edge hugs visual viewport bottom: top = vvOffsetTop + vvHeight - height; height < 160 enables compact (no handle or title, bodyHeight does not subtract header).
 * Returns null when vvHeight is unavailable.
 */
export function sheetLayout(input: PiSheetLayoutInput): PiSheetLayout | null {
  const { vvHeight, headerHeight, contentHeight, footerHeight } = input
  if (!finite(vvHeight) || vvHeight <= 0) return null
  const offsetTop = finite(input.vvOffsetTop) ? input.vvOffsetTop : 0
  const safeTop = finite(input.safeTop) ? input.safeTop : 0
  const max = Math.max(0, vvHeight - safeTop - 24)
  const natural = headerHeight + contentHeight + footerHeight
  const height = input.size === "full" ? max : Math.min(natural, max)
  const compact = height < PI_SHEET_COMPACT_BELOW
  const bodyHeight = Math.max(0, height - footerHeight - (compact ? 0 : headerHeight))
  return { top: offsetTop + vvHeight - height, height, bodyHeight, compact }
}
