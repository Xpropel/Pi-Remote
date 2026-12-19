/**
 * Pure 6-tier form factor state machine and geometry helpers shared across
 * iPadOS, Android tablets, Surface Duo dual-screen, and foldable devices.
 *
 * Zero React / DOM import requirements so `node --test` can load this directly.
 * Contract locked in `tablet/SHARED-CONTRACT.md` §3.2–3.3.
 */
import type {
  FoldingFeatureInfo,
  WindowMetricsSnapshot,
  WindowMode,
  WindowPlatform,
} from "../../platform/windowMetrics.ts"

export type FormFactor =
  | "compact"
  | "tablet-compact"
  | "tablet-regular"
  | "tablet-workstation"
  | "dual-pane"
  | "tabletop"

export const TABLET_COMPACT_MIN_W = 700
export const TABLET_REGULAR_MIN_W = 1024
export const TABLET_WORKSTATION_MIN_W = 1180
export const FORM_FACTOR_HYSTERESIS_PX = 16

export const TABLET_RAIL_W = 64
export const TABLET_SIDEBAR_MIN_W = 220
export const TABLET_SIDEBAR_DEFAULT_W = 268
export const TABLET_SIDEBAR_MAX_W = 360
export const TABLET_PANE_MIN_W = 320
export const TABLET_PANE_DEFAULT_W = 420
export const TABLET_PANE_MAX_W = 640

export interface ResolveFormFactorInput {
  width: number
  foldingFeatures?: readonly FoldingFeatureInfo[] | null
  /** Previous width-based form factor, used to apply +/-16px hysteresis band. */
  prev?: FormFactor | null
  /** Override hysteresis half-band (CSS px); defaults to `FORM_FACTOR_HYSTERESIS_PX` (16). */
  hysteresisPx?: number
}

/** Return the first separating folding feature at index 0 per SHARED-CONTRACT §3.3. */
export function primarySeparatingFoldOf(
  foldingFeatures: readonly FoldingFeatureInfo[] | null | undefined,
): FoldingFeatureInfo | null {
  const first = foldingFeatures?.[0]
  return first && first.isSeparating === true ? first : null
}

function rawWidthFormFactor(width: number): Exclude<FormFactor, "dual-pane" | "tabletop"> {
  if (width < TABLET_COMPACT_MIN_W) return "compact"
  if (width < TABLET_REGULAR_MIN_W) return "tablet-compact"
  if (width < TABLET_WORKSTATION_MIN_W) return "tablet-regular"
  return "tablet-workstation"
}

/**
 * Resolve the active 6-tier form factor:
 *   1. Physical separating fold/hinge wins immediately (no hysteresis delay):
 *      - `horizontal` + `half-opened` -> `tabletop`
 *      - `vertical` -> `dual-pane`
 *   2. Otherwise logical width tiers with +/-16px hysteresis band around 700 / 1024 / 1180.
 */
export function resolveFormFactor(input: ResolveFormFactorInput): FormFactor {
  const fold = primarySeparatingFoldOf(input.foldingFeatures)
  if (fold) {
    if (fold.orientation === "horizontal" && fold.state === "half-opened") return "tabletop"
    if (fold.orientation === "vertical") return "dual-pane"
  }

  const width = Number.isFinite(input.width) && input.width >= 0 ? input.width : 0
  const h =
    typeof input.hysteresisPx === "number" && Number.isFinite(input.hysteresisPx) && input.hysteresisPx >= 0
      ? input.hysteresisPx
      : FORM_FACTOR_HYSTERESIS_PX

  const prev = input.prev
  if (h > 0 && prev && prev !== "dual-pane" && prev !== "tabletop") {
    if (prev === "compact" && width < TABLET_COMPACT_MIN_W + h) return "compact"
    if (prev === "tablet-compact" && width >= TABLET_COMPACT_MIN_W - h && width < TABLET_REGULAR_MIN_W + h) {
      return "tablet-compact"
    }
    if (prev === "tablet-regular" && width >= TABLET_REGULAR_MIN_W - h && width < TABLET_WORKSTATION_MIN_W + h) {
      return "tablet-regular"
    }
    if (prev === "tablet-workstation" && width >= TABLET_WORKSTATION_MIN_W - h) {
      return "tablet-workstation"
    }
  }

  return rawWidthFormFactor(width)
}

export function isFoldFormFactor(formFactor: FormFactor): boolean {
  return formFactor === "dual-pane" || formFactor === "tabletop"
}

export function isTabletOrFoldFormFactor(formFactor: FormFactor): boolean {
  return formFactor !== "compact"
}

export function clampTabletSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return TABLET_SIDEBAR_DEFAULT_W
  return Math.round(Math.min(TABLET_SIDEBAR_MAX_W, Math.max(TABLET_SIDEBAR_MIN_W, width)))
}

export function clampTabletPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return TABLET_PANE_DEFAULT_W
  return Math.round(Math.min(TABLET_PANE_MAX_W, Math.max(TABLET_PANE_MIN_W, width)))
}

/**
 * Default visible column count per frozen product decision:
 *   - `compact` / `tabletop`: 1 primary conversation flow
 *   - `dual-pane`: 2 physical segments across the vertical hinge
 *   - `tablet-workstation` (`>= 1180px`): default **2 columns** (sidebar + chat),
 *     expanding to **3 columns** only when `panePinned === true`
 *   - `tablet-regular` (`1024-1179px`): 2 columns when sidebar open (1 if collapsed),
 *     optional pinned 3rd panel
 *   - `tablet-compact` (`700-1023px`): 2 columns (64px rail + conversation; drawers overlay)
 */
export function tabletLayoutColumnsOf(
  formFactor: FormFactor,
  options: { panePinned?: boolean; sidebarCollapsed?: boolean } = {},
): 1 | 2 | 3 {
  const panePinned = options.panePinned === true
  const sidebarCollapsed = options.sidebarCollapsed === true
  switch (formFactor) {
    case "compact":
    case "tabletop":
      return 1
    case "dual-pane":
      return 2
    case "tablet-compact":
      return 2
    case "tablet-regular":
    case "tablet-workstation":
      return (sidebarCollapsed ? 1 : 2) + (panePinned ? 1 : 0) as 1 | 2 | 3
  }
}

export interface DualPaneSegments {
  leftWidth: number
  hingeWidth: number
  rightWidth: number
}

/** Compute exact pixel spans for vertical `dual-pane` (e.g. Surface Duo 1/2 hinge gap). */
export function dualPaneSegmentsOf(snapshot: Pick<WindowMetricsSnapshot, "width" | "foldingFeatures">): DualPaneSegments | null {
  const fold = primarySeparatingFoldOf(snapshot.foldingFeatures)
  if (!fold || fold.orientation !== "vertical") return null
  const leftWidth = Math.max(0, Math.round(fold.bounds.x))
  const hingeWidth = Math.max(0, Math.round(fold.bounds.width))
  const rightWidth = Math.max(0, Math.round(snapshot.width - leftWidth - hingeWidth))
  return { leftWidth, hingeWidth, rightWidth }
}

export interface TabletopSegments {
  topHeight: number
  hingeHeight: number
  bottomHeight: number
}

/** Compute exact pixel spans for horizontal `half-opened` `tabletop` posture. */
export function tabletopSegmentsOf(snapshot: Pick<WindowMetricsSnapshot, "height" | "foldingFeatures">): TabletopSegments | null {
  const fold = primarySeparatingFoldOf(snapshot.foldingFeatures)
  if (!fold || fold.orientation !== "horizontal" || fold.state !== "half-opened") return null
  const topHeight = Math.max(0, Math.round(fold.bounds.y))
  const hingeHeight = Math.max(0, Math.round(fold.bounds.height))
  const bottomHeight = Math.max(0, Math.round(snapshot.height - topHeight - hingeHeight))
  return { topHeight, hingeHeight, bottomHeight }
}

export interface FoldCssVars {
  "--pi-fold-x": string
  "--pi-fold-y": string
  "--pi-fold-w": string
  "--pi-fold-h": string
  "--pi-kb-inset": string
}

/** Exact `:root` CSS custom properties required by `tablet/SHARED-CONTRACT.md` §3.2. */
export function foldCssVarsOf(snapshot: Pick<WindowMetricsSnapshot, "foldingFeatures" | "keyboardInsetBottom">): FoldCssVars {
  const fold = primarySeparatingFoldOf(snapshot.foldingFeatures)
  const kb = Number.isFinite(snapshot.keyboardInsetBottom) && snapshot.keyboardInsetBottom > 0
    ? Math.round(snapshot.keyboardInsetBottom)
    : 0
  if (!fold) {
    return {
      "--pi-fold-x": "0px",
      "--pi-fold-y": "0px",
      "--pi-fold-w": "0px",
      "--pi-fold-h": "0px",
      "--pi-kb-inset": `${kb}px`,
    }
  }
  return {
    "--pi-fold-x": `${Math.max(0, Math.round(fold.bounds.x))}px`,
    "--pi-fold-y": `${Math.max(0, Math.round(fold.bounds.y))}px`,
    "--pi-fold-w": `${Math.max(0, Math.round(fold.bounds.width))}px`,
    "--pi-fold-h": `${Math.max(0, Math.round(fold.bounds.height))}px`,
    "--pi-kb-inset": `${kb}px`,
  }
}

export interface RootFormFactorDataset {
  "data-pi-platform": WindowPlatform
  "data-pi-form-factor": FormFactor
  "data-pi-window-mode": WindowMode
  "data-pi-hw-keyboard": "true" | "false"
}

/** Exact `<html>` dataset attributes required by `tablet/SHARED-CONTRACT.md` §3.2. */
export function rootDatasetAttrsOf(
  snapshot: Pick<WindowMetricsSnapshot, "platform" | "windowMode" | "hardwareKeyboardConnected">,
  formFactor: FormFactor,
): RootFormFactorDataset {
  return {
    "data-pi-platform": snapshot.platform,
    "data-pi-form-factor": formFactor,
    "data-pi-window-mode": snapshot.windowMode,
    "data-pi-hw-keyboard": snapshot.hardwareKeyboardConnected ? "true" : "false",
  }
}

interface RootElementLike {
  setAttribute(name: string, value: string): void
  style: {
    setProperty(name: string, value: string): void
  }
}

interface DocumentLike {
  documentElement?: RootElementLike | null
}

/** Apply all frozen attributes and `--pi-fold-*` / `--pi-kb-inset` vars onto `document.documentElement`. */
export function applyFormFactorToDocument(
  doc: DocumentLike | null | undefined,
  snapshot: WindowMetricsSnapshot,
  formFactor: FormFactor,
): void {
  const root = doc?.documentElement
  if (!root) return
  const attrs = rootDatasetAttrsOf(snapshot, formFactor)
  for (const [key, value] of Object.entries(attrs)) {
    root.setAttribute(key, value)
  }
  const vars = foldCssVarsOf(snapshot)
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value)
  }
}
