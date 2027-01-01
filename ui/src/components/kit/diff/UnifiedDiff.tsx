import { useMemo, type ComponentPropsWithoutRef } from "react"
import { Plus } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { DIFF_CODE_TEXT, subId } from "./shared"
import { tokenizeLines, type SyntaxLang, type SyntaxLine } from "./syntax"
import { SyntaxTokens } from "./SyntaxHighlight"
import type { DiffLine, DiffLineKind, DiffRow } from "./types"
import { DiffSections } from "./DiffSections"
import { UnmodifiedLinesBar } from "./UnmodifiedLinesBar"

export interface UnifiedDiffProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** Lines and fold bars, top to bottom */
  rows: readonly DiffRow[]
  lang?: SyntaxLang
  /** Line number gutter (diffs view / PR card); disabled in inline card InlineDiffCard */
  lineNumbers?: boolean
  /**
   * Shows a blue "+" on the right edge of the line-number gutter on real hover (#15, inferred for any hovered row).
   * Static frames pin a row via DiffLine.forced = "hover", independent of this switch.
   */
  hoverMarker?: boolean
  /** Soft wrap: wrap long lines within the code column with continuations aligned inside it (default false = nowrap, clip overflow; kit-requests pi b) */
  wrap?: boolean
}

/** Add/delete row background fills the entire row */
const ROW_BG: Record<DiffLineKind, string | undefined> = {
  context: undefined,
  add: "bg-(--cw-diff-add-bg)",
  del: "bg-(--cw-diff-del-bg)",
}
/** Leading 2px vertical bar */
const BAR_BG: Record<DiffLineKind, string | undefined> = {
  context: undefined,
  add: "bg-(--cw-diff-add-bar)",
  del: "bg-(--cw-diff-del-bar)",
}
/** Gutter: add rows are lighter than code; del rows use del background; context matches card background */
const GUTTER: Record<DiffLineKind, string> = {
  context: "text-(--cw-diff-lineno)",
  add: "bg-(--cw-diff-add-gutter-bg) text-[color:var(--cw-diff-lineno-add,var(--cw-green))]",
  del: "text-[color:var(--cw-diff-lineno-del,var(--cw-red))]",
}
const WORD_BG: Record<DiffLineKind, string | undefined> = {
  context: undefined,
  add: "bg-(--cw-diff-add-word)",
  del: "bg-(--cw-diff-del-word)",
}

/**
 * Single-column unified diff (specs/ch3 §1.3). Columns (from diff left edge): leading bar 0-2 (add/del only),
 * gutter 0-45 (line numbers right-aligned at 35), code column 0 at 58.5. Row height 21, monospace 13px, nowrap (clipped at right).
 * Single line-number column: context/add use new file number, del uses old file number.
 * No side-by-side split view or hunk-level accept/reject (unverified in run-brief ⑦).
 */
export function UnifiedDiff({
  rows,
  lang = "tsx",
  lineNumbers = true,
  hoverMarker = false,
  wrap = false,
  className,
  ...rest
}: UnifiedDiffProps) {
  const tokens = useMemo(() => tokenizeRows(rows, lang), [rows, lang])
  const render = (row: DiffRow, i: number) =>
    row.kind === "fold" ? (
      <UnmodifiedLinesBar
        key={i}
        count={row.count}
        label={row.label}
        variant={row.variant}
        handle={row.handle}
        forced={row.forced}
        className={row.className}
        data-cw-id={subId(rest, `fold-${i}`)}
      />
    ) : (
      <DiffLineRow
        key={i}
        line={row}
        tokens={tokens[i] ?? []}
        lineNumbers={lineNumbers}
        hoverMarker={hoverMarker}
        wrap={wrap}
        id={subId(rest, `line-${i}`)}
      />
    )
  return (
    <div
      data-slot="unified-diff"
      data-line-numbers={lineNumbers ? "" : undefined}
      data-wrap={wrap ? "" : undefined}
      className={cn(DIFF_CODE_TEXT, "text-[color:var(--cw-pi-stream-fg,var(--cw-text))]", className)}
      {...rest}
    >
      {rows.length > 512 && wrap && !hoverMarker && typeof IntersectionObserver !== "undefined"
        ? <DiffSections rows={rows} lineNumbers={lineNumbers} render={render} />
        : rows.map(render)}
    </div>
  )
}

/** Tokenize each segment (between two fold bars) independently: folded code is hidden so state does not cross segments */
function tokenizeRows(rows: readonly DiffRow[], lang: SyntaxLang): (SyntaxLine | undefined)[] {
  const out: (SyntaxLine | undefined)[] = new Array(rows.length)
  let start = 0
  const flush = (end: number) => {
    if (end <= start) return
    const lines = rows.slice(start, end).map((r) => (r.kind === "fold" ? "" : r.text))
    tokenizeLines(lines, lang).forEach((l, k) => {
      out[start + k] = l
    })
  }
  rows.forEach((r, i) => {
    if (r.kind === "fold") {
      flush(i)
      start = i + 1
    }
  })
  flush(rows.length)
  return out
}

interface DiffLineRowProps {
  line: DiffLine
  tokens: SyntaxLine
  lineNumbers: boolean
  hoverMarker: boolean
  wrap?: boolean
  id?: string
}

function DiffLineRow({ line, tokens, lineNumbers, hoverMarker, wrap, id }: DiffLineRowProps) {
  const forcedHover = line.forced === "hover"
  const showMarker = lineNumbers && (hoverMarker || forcedHover)
  return (
    <div
      data-slot="diff-line"
      data-kind={line.kind}
      data-forced={line.forced}
      data-cw-id={id}
      className={cn("group/line relative flex min-h-[1lh] whitespace-pre", ROW_BG[line.kind])}
    >
      {line.kind !== "context" && (
        <span aria-hidden className={cn("absolute inset-y-0 left-0 z-[1] w-(--cw-diff-bar-w)", BAR_BG[line.kind])} />
      )}
      {lineNumbers && (
        <span
          data-slot="diff-lineno"
          className={cn(
            "w-[var(--cw-diff-gutter-w,45px)] shrink-0 pr-[var(--cw-diff-lineno-pad,10px)] text-right select-none",
            GUTTER[line.kind],
          )}
        >
          {line.n}
        </span>
      )}
      <span
        data-slot="diff-code"
        className={cn(
          "min-w-0 flex-1 overflow-hidden",
          wrap && "whitespace-pre-wrap [overflow-wrap:anywhere]",
          lineNumbers ? "pl-[var(--cw-diff-code-pad,13.5px)]" : "pl-[var(--cw-diff-code-pad,12px)]",
        )}
      >
        <SyntaxTokens tokens={tokens} marks={line.marks} markClassName={WORD_BG[line.kind]} />
      </span>
      {showMarker && (
        <span
          aria-hidden
          data-slot="diff-hover-marker"
          className={cn(
            // Marker left edge = gutter right edge minus 2 (overlapping last digit), ~18x18, radius 3, white 12px plus (specs/ch3 §1.3)
            "pointer-events-none absolute top-1/2 left-[calc(var(--cw-diff-gutter-w,45px)_-_var(--cw-diff-lineno-pad,10px)_-_2px)] z-[2] size-[18px] -translate-y-1/2 place-items-center rounded-[3px]",
            "bg-[color:var(--cw-diff-hover-marker,var(--cw-blue))] text-(--cw-primary-fg)",
            forcedHover ? "grid" : "hidden group-hover/line:grid",
          )}
        >
          <Plus size={12} strokeWidth={2} aria-hidden />
        </span>
      )}
    </div>
  )
}
