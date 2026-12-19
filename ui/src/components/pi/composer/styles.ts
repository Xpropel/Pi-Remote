/**
 * Shared class snippets and dimensions for lane c. Pi variables (--cw-pi-*) are defined in lane a's shared/pi-theme.css; kit token fallbacks are included here
 * so UI remains readable if theme CSS is absent.
 */
import type { PiLayout } from "@/components/pi/shared/viewport"

export type CVariant = "desktop" | "phone"

export function variantOf(viewport: PiLayout): CVariant {
  return viewport === "phone" ? "phone" : "desktop"
}

/** Readable gray text (design §4.6: one step darker than --cw-text-3, inferred). */
export const C_SECONDARY = "text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]"

/** Error red text (= --cw-red, §1.4). */
export const C_ERROR = "text-[color:var(--cw-pi-error,var(--cw-red))]"

/** Phone minimum hit target: small visual, >= 44px clickable area (§4.4) via invisible expanded ::after. */
export const TOUCH_44 =
  "relative after:absolute after:top-1/2 after:left-1/2 after:h-11 after:min-w-11 after:w-[calc(100%+16px)] after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"

/*
 * P6.3 (R2/device-checklist E10 / E12, design §4.4 "adjacent targets separated by >= 8px"): narrow hit areas on tight composer buttons to prevent overlap.
 * Adjusts only invisible ::after pseudo-elements; visuals remain unchanged (L1/L2 pixels identical).
 */
/** Exact 44x44 centered (composer "+" 32, bare stop 32: expand 6px left/right without overlapping neighbors spaced 10/12px away). */
export const TOUCH_44_BOX =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
/** Model picker inside composer: 44px tall centered, +6px left (12px gap to "+"), +4px right (10px gap to send/stop), extended right if narrower than 44px. */
export const TOUCH_44_SELECTOR =
  "relative after:absolute after:top-1/2 after:-right-1 after:-left-1.5 after:h-11 after:min-w-11 after:-translate-y-1/2 after:content-['']"
/**
 * Buttons in the status row under the composer (delivery picker, design §4.4 M-11): 44px hit target expands downward only (top flush with button, >= 8px clear of composer pill),
 * +8px left/right; extends into bottom safe area (status row collapses while keyboard is open).
 */
export const TOUCH_44_DOWN =
  "relative after:absolute after:top-0 after:left-1/2 after:h-11 after:min-w-11 after:w-[calc(100%+16px)] after:-translate-x-1/2 after:content-['']"

/** Disabled gray send button with empty draft: no hover/active fill change or pointer cursor. */
export const SEND_MUTED_STILL = "cursor-default hover:bg-(--cw-plus-btn-bg) active:bg-(--cw-plus-btn-bg)"

/**
 * Keyboard focus for dialog / sheet list rows: global focus ring (pi-theme.css, outset 2) clips inside scroll areas and overlaps adjacent rows;
 * pull it inside with the same background tint as hover. ROW_FOCUS_WITHIN highlights the row when focus is on an inner control (checkbox).
 */
export const ROW_FOCUS =
  "focus-visible:outline-offset-[-2px]! focus-visible:bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))]"
export const ROW_FOCUS_WITHIN = "has-[:focus-visible]:bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))]"

/** Phone composer fixed at 16px (prevents iOS focus zoom, §4.2 rule 8); desktop 14px. */
export function inputText(variant: CVariant): string {
  return variant === "phone" ? "text-[16px] leading-[22px]" : "text-(length:--cw-text-base) leading-(--cw-leading-base)"
}

/** Menu / sheet row height (§3.5: desktop slash/@ menu row 32; phone 48). */
export function menuRowH(variant: CVariant): string {
  return variant === "phone" ? "min-h-12" : "min-h-8"
}

/** Phone row font sizes: primary 15, secondary 13 (§4.6 phone tokens: md 15 / sm 13). */
export function rowText(variant: CVariant): { main: string; sub: string } {
  return variant === "phone"
    ? { main: "text-[15px] leading-[20px]", sub: "text-[13px] leading-[18px]" }
    : { main: "text-(length:--cw-text-md) leading-(--cw-leading-tight)", sub: "text-(length:--cw-text-sm) leading-(--cw-leading-sm)" }
}

/** Segmented control (thinking level, theme, tool display): light gray track + white active pill (inferred; absent from Cursor frames). */
export const SEGMENT_TRACK = "flex min-w-0 items-stretch rounded-[8px] bg-(--cw-chip-bg) p-[2px]"
export const SEGMENT_ITEM =
  "flex min-w-0 flex-1 items-center justify-center rounded-[6px] px-2 text-(--cw-text-2) select-none whitespace-nowrap"
export const SEGMENT_ON = "bg-(--cw-surface) text-(--cw-text) font-(--cw-weight-medium) shadow-(--cw-shadow-float)"
/** Segmented track height: desktop 28; phone 44 (§4.4 controls in sheet/menu >= 44). */
export function segmentTrackH(variant: CVariant): string {
  return variant === "phone" ? "h-11" : "h-7"
}
/** Phone segment item: visual 40 (2px track padding), hit target extends 2px vertically to fill 44px track. */
export const SEGMENT_ITEM_PHONE = "relative text-[14px] after:absolute after:inset-x-0 after:-inset-y-[2px] after:content-['']"
/** Cost warning text (only orange in the product): Pi --cw-pi-warning (lane a), fallback #8A6516 (5.31:1 on white, same hue as --cw-orange; v1.2 D-03). */
export const C_WARNING = "text-[color:var(--cw-pi-warning,#8A6516)]"
/** Cost row inside ModelExplainerCard (ch4) uses Pi warning orange: override --cw-orange locally (--cw-orange is only 3.1:1 on white, C5). */
export const C_EXPLAINER_ORANGE = "[--cw-orange:var(--cw-pi-warning,#8A6516)]"
