import { useState, type ComponentPropsWithoutRef, type ReactNode } from "react"
import { DiffStat } from "@/components/kit/controls/DiffStat"
import { ChevronDown } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { FileTypeIcon } from "./FileTypeIcon"
import { fileKindOf, subId } from "./shared"
import type { SyntaxLang } from "./syntax"
import type { DiffLine, FileKind, Forced } from "./types"
import { UnifiedDiff } from "./UnifiedDiff"

export interface InlineDiffCardProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** File name in card header, e.g. "package.json" */
  fileName: string
  /** Inferred from extension when omitted (json -> braces, html -> code-xml, tsx -> atom, ts -> "TS") */
  fileKind?: FileKind
  /** Custom card header icon (replaces FileTypeIcon) */
  fileIcon?: ReactNode
  /** Card header "+N" (green) */
  added?: number
  /** Card header "-M" (red); omitted for pure-addition cards (#11 "+10") */
  removed?: number
  /** Code lines in card body (no line numbers, no fold bars) */
  rows: readonly DiffLine[]
  lang?: SyntaxLang
  /** Controlled: expanded (removes height cap and fade-out) */
  open?: boolean
  /** Uncontrolled initial state, default false (collapsed, as in #10 #11) */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Visible lines when collapsed: 3 full lines + ~18px of line 4 (total card height 118, specs/ch3 §1.2) */
  collapsedRows?: number
  /** Generating (#11 card 2): semantic flag only (aria-busy), visually identical to collapsed; header usually has +N only */
  generating?: boolean
  /** "hover": statically show bottom chevron (#10 card 1). Real hover also reveals it (inferred: only hovered card 1 shows chevron in #10) */
  forced?: Forced
  /** Show line numbers in card body (default false = current behavior; passed through to UnifiedDiff, kit-requests pi b) */
  lineNumbers?: boolean
  /** Soft-wrap lines in card body (default false = current behavior; see UnifiedDiff.wrap) */
  wrap?: boolean
  /** Bottom ∨ visibility: hover = show on hover only (default, current); always = always visible (touch has no hover) */
  chevron?: "hover" | "always"
  /** Accessible name for the ∨ button; defaults to "Expand diff" / "Collapse diff" */
  labels?: Partial<Record<"expand" | "collapse", string>>
}

/**
 * Conversation stream diff card (specs/ch3 §1.2): header (file type icon + file name + DiffStat) + paired red/green lines + word-level highlights.
 * When collapsed, bottom fades out and hover reveals ∨; clicking toggles collapsed / expanded (expanded ∨ rotates 180°, inferred).
 * Spans full column width (stream family convention: InlineDiffCard shares full-width group with UserMessage).
 */
export function InlineDiffCard({
  fileName,
  fileKind,
  fileIcon,
  added,
  removed,
  rows,
  lang = "tsx",
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  collapsedRows = 3.9,
  generating,
  forced,
  lineNumbers = false,
  wrap = false,
  chevron = "hover",
  labels,
  className,
  ...rest
}: InlineDiffCardProps) {
  const [openState, setOpenState] = useState(defaultOpen)
  const open = openProp ?? openState
  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOpenState(next)
    onOpenChange?.(next)
  }
  // Nothing to expand when line count does not exceed visible full lines: no fade-out, no chevron
  const overflowing = rows.length > Math.floor(collapsedRows)
  const clipped = !open && overflowing

  return (
    <div
      data-slot="inline-diff-card"
      data-state={open ? "open" : "closed"}
      data-generating={generating ? "" : undefined}
      data-forced={forced}
      aria-busy={generating || undefined}
      className={cn(
        "group/card relative overflow-hidden rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-card)",
        className,
      )}
      {...rest}
    >
      <div
        data-slot="inline-diff-card-header"
        // Top border 1 + header 30 + bottom divider 1 = 32 (specs/ch3 §1.2); icon box left ~11, file name left 33.4
        className="flex h-[31px] items-center gap-2 border-b border-solid border-(--cw-divider) pr-3 pl-2.5 font-(family-name:--cw-font-sans) text-(length:--cw-text-base) leading-(--cw-leading-tight) whitespace-nowrap"
      >
        {fileIcon ?? <FileTypeIcon kind={fileKind ?? fileKindOf(fileName)} />}
        <span className="min-w-0 truncate text-(--cw-text)">{fileName}</span>
        {(added != null || removed != null) && <DiffStat added={added} removed={removed} />}
      </div>
      <div
        data-slot="inline-diff-card-body"
        className={cn("relative overflow-hidden pt-[3px]", open && overflowing && "pb-5")}
        style={
          clipped
            ? { maxHeight: `calc(3px + ${collapsedRows} * var(--cw-diff-row-h, var(--cw-leading-code)))` }
            : undefined
        }
      >
        <UnifiedDiff rows={rows} lang={lang} lineNumbers={lineNumbers} wrap={wrap} data-cw-id={subId(rest, "diff")} />
        {clipped && (
          <div
            aria-hidden
            data-slot="inline-diff-card-fade"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-linear-to-b from-transparent to-(--cw-surface)"
          />
        )}
      </div>
      {overflowing && (
        <button
          type="button"
          data-slot="inline-diff-card-toggle"
          data-cw-id={subId(rest, "toggle")}
          aria-expanded={open}
          aria-label={open ? (labels?.collapse ?? "Collapse diff") : (labels?.expand ?? "Expand diff")}
          onClick={() => setOpen(!open)}
          className={cn(
            // Chevron center 12.6 from card bottom (glyph 9.8x6.7, --cw-text-2), horizontally centered inside fade zone
            "absolute bottom-[3.5px] left-1/2 z-[3] inline-flex h-4 w-6 -translate-x-1/2 items-center justify-center text-(--cw-text-2) outline-none",
            "opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100",
            (forced === "hover" || chevron === "always") && "opacity-100",
          )}
        >
          <ChevronDown size={16} strokeWidth={1.5} aria-hidden className={cn(open && "rotate-180")} />
        </button>
      )}
    </div>
  )
}
