/**
 * Pure logic for tab title / favicon badges (P9 fix line W, review-1 P2-2).
 *
 * Extracted from chat/composer/faviconBadge.ts (which imports React and cannot be loaded directly by node --test;
 * this module has zero dependencies so tests load the .ts file directly). Three badge kinds:
 *  - done    : completed, blue dot (--cw-blue light value #047ABD)
 *  - error   : turn failed, red circle + white "!" (--cw-pi-error light value #9C4558)
 *  - waiting : any pending "waiting for your response", blue circle + white "?", **highest priority** (overrides done/error);
 *              the title prefix "? " is written by usePageTitle, and badgeTitle also recognizes it so switching never produces "? ?".
 *
 * Favicons do not follow the theme; colors use light-mode token values (matching P7 B2g done/error badges).
 */

/** Three badge kinds (waiting added in P9 fix line W; shared by title prefix / favicon). */
export type CompletionBadgeKind = "done" | "error" | "waiting"

/** Favicon badge colors: blue for done and waiting (--cw-blue #047ABD), red for error (--cw-pi-error #9C4558). */
export const BADGE_COLOR: Readonly<Record<CompletionBadgeKind, string>> = { done: "#047ABD", error: "#9C4558", waiting: "#047ABD" }

/** Leading status marker in the tab title (busy ● / background done ✓ / completion ! / waiting ?). Stripped once at the start without touching the session name. */
export const TITLE_MARK = /^(?:●|✓|!|\?)\s+/

/** Badge title prefix. */
export const BADGE_MARK: Readonly<Record<CompletionBadgeKind, string>> = { done: "● ", error: "! ", waiting: "? " }

/** Strip any existing status prefix; fall back to "pi" when empty to avoid a badge-only tab. */
export function stripTitleMark(value: string): string {
  return value.replace(TITLE_MARK, "").trim()
}

/** Clear any old prefix before applying the badge so repeated calls never stack (including "? " -> "● " overwrites). */
export function badgeTitle(base: string, kind: CompletionBadgeKind): string {
  const clean = stripTitleMark(base) || "pi"
  return `${BADGE_MARK[kind]}${clean}`
}

/**
 * Priority (review-1 P2-2): any waiting item forces "waiting", overriding done / error;
 * without waiting, preserve the original done / error completion badge behavior (return completion as-is).
 */
export function badgeKindOf(input: { waiting?: number; completion: CompletionBadgeKind | null }): CompletionBadgeKind | null {
  return (input.waiting ?? 0) > 0 ? "waiting" : input.completion
}

/**
 * Draw a badge at the bottom-right of the original favicon SVG; only appends nodes without mutating the source art.
 * The source uses a 560x560 viewBox (ui/public/favicon.svg); coordinates match that canvas.
 *  - done    : blue dot with white stroke;
 *  - error   : red circle + white "!";
 *  - waiting : blue circle + white "?" (question mark = upper arc + short stem + dot below, round caps).
 * Omitting color defaults to BADGE_COLOR[kind]. Returns the source unchanged if it is not a valid closing SVG tag.
 */
export function completionBadgeSvg(source: string, kind: CompletionBadgeKind, color: string = BADGE_COLOR[kind]): string {
  if (!source || !/<\/svg>\s*$/i.test(source)) return source
  const ring = `<circle cx="438" cy="438" r="116" fill="${color}" stroke="#ffffff" stroke-width="34"/>`
  const mark =
    kind === "error"
      ? `${ring}<path d="M438 366v104" stroke="#ffffff" stroke-width="36" stroke-linecap="round"/><circle cx="438" cy="508" r="19" fill="#ffffff"/>`
      : kind === "waiting"
        ? `${ring}<path d="M404 400a34 34 0 1 1 34 34v20" fill="none" stroke="#ffffff" stroke-width="30" stroke-linecap="round" stroke-linejoin="round"/><circle cx="438" cy="508" r="18" fill="#ffffff"/>`
        : ring
  return source.replace(/<\/svg>\s*$/i, `${mark}</svg>`)
}

/** SVG -> data URI (for favicon). */
export function svgDataUri(source: string): string {
  return `data:image/svg+xml,${encodeURIComponent(source)}`
}
