/**
 * Shared style snippets for the stream family (class strings only, no components).
 *
 * Conversation column blocks fall into two groups (measured in specs/ch2 §2.2, ch1 §2.3):
 * - Full column width: UserMessage, TerminalCard, InlineDiffCard, ActionPillRow, Composer
 * - Inset one step (~8 CSS px): AgentProse, ReceiptLine, ToolLine, ThinkingBlock, VideoCard, MediaImage, TurnSummary
 * Inset size is set by ChatColumn in CSS var --stream-inset; outside ChatColumn the var is absent and margin falls back to 0.
 *
 * Block spacing uses each block's own margin-block plus normal block margin collapse:
 *   prose 6 (--cw-space-1-5), cards 10 (--cw-space-2-5), user messages 16 (--cw-space-4).
 */

/** Body text: 14/21 SF Pro (tokens --cw-text-base / --cw-leading-base) */
export const STREAM_TEXT =
  "font-(family-name:--cw-font-sans) text-(length:--cw-text-base) leading-(--cw-leading-base) font-(--cw-weight-regular)"

/**
 * Body text color: reads --cw-pi-stream-fg (pi-theme.css: light = --cw-text, dark dimmed slightly since bright text on dark looks bolder than in light mode);
 * falls back to --cw-text without a Pi theme. Headings and bold still use --cw-text.
 */
export const STREAM_FG = "text-[color:var(--cw-pi-stream-fg,var(--cw-text))]"

/** Horizontal margin for the inset group */
export const STREAM_INSET = "mx-(--stream-inset)"

/** Block spacing between single-line blocks (receipt / tool / thinking heading) */
export const STREAM_LINE_GAP = "my-(--cw-space-1-5)"

/** Vertical spacing for card-like blocks (video card, embedded screenshot) */
export const STREAM_CARD_GAP = "my-(--cw-space-2-5)"

/**
 * Shared inline chip styles: monospace --cw-text-code, 4px radius, wraps mid-character with rounded background on each fragment (#1 #9 #14 show CodeChip/FileChip wrapping mid-word).
 * leading-none: monospace ascenders/descenders differ from SF Pro, so inheriting 21px line height stretches lines with chips by 2-3px (base diff #1:
 * 23-24 with chips vs 21 in source); line-height 1 keeps the chip inline box inside line height while painting background from glyph box + padding.
 * Font size reads --cw-chip-code-size (tokens.local.css, default = --cw-text-code; kit-requests ch5 #3).
 * box-decoration-break defaults to clone; decoration="slice" drops padding at break edges (#12 #25 #27, kit-requests ch3 #6, ch5 #3).
 * data-stream-chip lets AgentProse headings enlarge chips to 0.9em (`main` inside #1 h2).
 */
export const CHIP_BASE =
  "rounded-(--cw-radius-xs) px-[0.25em] py-[0.1em] font-(family-name:--cw-font-mono) text-[length:var(--cw-chip-code-size,var(--cw-text-code))] leading-none box-decoration-clone break-all"

/** Chip font size when used inside headings (#1: monospace in 18px heading is ~16.3px) */
export const CHIP_HEADING = "text-[0.9em]"
