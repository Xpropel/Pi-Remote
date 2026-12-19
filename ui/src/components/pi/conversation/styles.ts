/**
 * Shared class fragments for zone b. Pi variables (--cw-pi-*) are defined in zone a shared/pi-theme.css; kit token fallbacks
 * keep things readable even if the theme CSS is not loaded.
 */

/**
 * Hover / keyboard focus background for clickable rows inside cards (terminal header, footer strip, approval options): reads --cw-pi-menu-hl (translucent overlay).
 * Matches --cw-row-hover (#EEEEEE) in light mode; in dark mode on #222224 card surface, --cw-row-hover is only 4 levels off and barely visible, while overlay lands near #313133.
 */
export const ROW_HL_HOVER = "hover:bg-[color:var(--cw-pi-menu-hl,var(--cw-row-hover))]"
export const ROW_HL_FOCUS = "focus-visible:bg-[color:var(--cw-pi-menu-hl,var(--cw-row-hover))]"

/** Readable gray text (receipt lines, trailing status, notes; design §4.6: one step darker than --cw-text-3, inferred) */
export const T_SECONDARY = "text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]"

/** Error red text (= --cw-red, §1.4) */
export const T_ERROR = "text-[color:var(--cw-pi-error,var(--cw-red))]"

/** Waiting for approval / answer (= --cw-blue, §1.4) */
export const T_ATTENTION = "text-[color:var(--cw-pi-attention,var(--cw-blue))]"

/** Phone minimum hit area: visually small, tap target >= 44px (§4.4). Adds an invisible expansion ring around position:relative buttons */
export const TOUCH_44 =
  "relative after:absolute after:top-1/2 after:left-1/2 after:size-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
/**
 * Inline text buttons / text-row toggles ("Retry", "Load original", "Thought for 6s ›"): tap target at least 44x44 (46 to prevent half-pixel rounding to 43), wider if element is wider.
 * Visually unchanged (invisible ::after expansion, §4.4); also works for inline elements.
 */
export const TOUCH_44_TEXT =
  "relative after:absolute after:top-1/2 after:left-1/2 after:h-[46px] after:w-[max(100%,46px)] after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
/** Nested kit icon buttons (DiffFileRow Open file, ChangesSummaryRow Toggle changes): same 44x44 expansion */
export const TOUCH_44_CHILD_BUTTON =
  "[&>button]:relative [&>button]:after:absolute [&>button]:after:top-1/2 [&>button]:after:left-1/2 [&>button]:after:size-11 [&>button]:after:-translate-x-1/2 [&>button]:after:-translate-y-1/2 [&>button]:after:content-['']"

/** Terminal output area: monospace 12, --cw-code-chip-bg background */
export const TERM_OUTPUT =
  "font-(family-name:--cw-font-mono) text-(length:--cw-text-code) leading-[18px] bg-(--cw-code-chip-bg) text-(--cw-text-2)"
