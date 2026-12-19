/**
 * Shared helpers and style snippets internal to the diff family (not components, excluded from catalog).
 *
 * Component-level vars (not yet in tokens.css; fallback via var(name, existingToken), promotable to tokens.local.css):
 * - --cw-diff-code-size     diff code and line-number font size. Measured 7.68 CSS px/char ~13px across five frames (specs/ch3 §0.2), fallback --cw-text-code-block
 * - --cw-diff-row-h         diff row height 21 (fallback --cw-leading-code)
 * - --cw-diff-gutter-w      gutter width 45 (includes 2px leading bar zone; specs/ch3 §1.3 columns 0-2 / 2-46)
 * - --cw-diff-lineno-pad    right edge of line number to right edge of gutter 10 (right-aligned at 35-36)
 * - --cw-diff-code-pad      code col 0 to right edge of gutter 13.5 (code starts at 59.5); 12 without gutter (inline card)
 * Screens may override these variables via an outer style prop, e.g. style={{ "--cw-diff-code-size": "12px" }}.
 */
import type { FileKind } from "./types"

/** Child data-cw-id: root data-cw-id + suffix (e.g. "idc-1" -> "idc-1-toggle") for targeting inner buttons in interaction steps */
export function subId(rootProps: object, suffix: string): string | undefined {
  const id = (rootProps as Record<string, unknown>)["data-cw-id"]
  return typeof id === "string" && id ? `${id}-${suffix}` : undefined
}

/** Code area: monospace, 13px, line-height 21 (see component-level vars in header) */
export const DIFF_CODE_TEXT =
  "font-(family-name:--cw-font-mono) text-[length:var(--cw-diff-code-size,var(--cw-text-code-block))] leading-[var(--cw-diff-row-h,var(--cw-leading-code))]"

/** Pane UI text: 13px / 400 SF Pro (specs/ch3 §0.2) */
export const PANE_TEXT =
  "font-(family-name:--cw-font-sans) text-(length:--cw-text-md) leading-(--cw-leading-tight) font-(--cw-weight-regular)"

/** Infer file type from extension (screens may override via fileKind) */
export function fileKindOf(path: string): FileKind {
  const name = path.toLowerCase()
  if (name.endsWith(".json")) return "json"
  if (name.endsWith(".html") || name.endsWith(".htm")) return "html"
  if (name.endsWith(".tsx") || name.endsWith(".jsx")) return "tsx"
  if (/\.(ts|mts|cts)$/.test(name)) return "ts"
  if (/\.(js|mjs|cjs)$/.test(name)) return "js"
  if (/\.(txt|md|log|csv)$/.test(name)) return "txt"
  return "file"
}
