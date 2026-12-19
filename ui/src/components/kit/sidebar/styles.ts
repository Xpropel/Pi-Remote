/**
 * Shared class names internal to the sidebar family (not a component, excluded from catalog).
 *
 * Row geometry (#1 poster, s = 1.02, CSS px, relative to row box left edge): row width 253, fill height 30, row pitch --cw-row-h (31, 30.8 in frame;
 * screens may override --cw-row-h on Sidebar to eliminate cumulative drift); 16px icon column centered at 13, text starts at 31; trailing 14px marker centered 16 from right edge.
 * Text width check (Chrome SF Pro 13px/400): max title width with trailing marker ~194-197, without ~206-206.8, matching the padding below.
 */

/** Row box: fill = pitch - 1px, with 1px bottom margin restoring the pitch */
export const ROW_BOX =
  "relative flex h-[calc(var(--cw-row-h)_-_1px)] mb-px w-full min-w-0 shrink-0 items-center rounded-(--cw-radius-row) pl-[5px] text-left text-(length:--cw-text-md) leading-(--cw-leading-tight) font-normal outline-none select-none"

/** Leading 16px icon / marker column */
export const ROW_LEAD = "flex size-4 shrink-0 items-center justify-center"

/** Title (starts 10px after icon column), single line */
export const ROW_TEXT = "ml-2.5 min-w-0 flex-1 overflow-hidden whitespace-nowrap"

/** Selected: --cw-row-selected subtle gray fill + --cw-text (weight unchanged: #1 ink width 141.2 matches 400's 142.1; 500 would be 145.9) */
export const ROW_SELECTED = "data-[selected]:bg-(--cw-row-selected) data-[selected]:text-(--cw-text)"

/** Hover (triggered by data-hover / :hover; forced="hover" for static frames): unselected row swaps to --cw-sidebar-row-hover with darker text */
export const ROW_HOVER =
  "data-[hover]:text-(--cw-text) data-[hover]:not-data-[selected]:bg-(--cw-sidebar-row-hover) focus-visible:not-data-[selected]:bg-(--cw-sidebar-row-hover)"
