import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export interface DiffStatProps extends ComponentProps<"span"> {
  /** Added line count, rendered as green "+N"; omitted when unset */
  added?: number | string
  /** Deleted line count, rendered as red "-M"; omitted when unset ("+N only" state) */
  removed?: number | string
  /**
   * Minus glyph. Screenshots #3 #5 #7 show a hyphen (specs/ch1 uses "-", default);
   * specs #6 #21 write "−" (U+2212); pass "−" when needed.
   */
  minusSign?: "-" | "−"
}

/** "+N" green / "-M" red. Font size and weight inherit from the enclosing line. */
export function DiffStat({ added, removed, minusSign = "-", className, ...rest }: DiffStatProps) {
  return (
    <span
      data-slot="diff-stat"
      className={cn("inline-flex shrink-0 items-baseline gap-(--cw-space-1) whitespace-nowrap", className)}
      {...rest}
    >
      {added != null && <span className="text-(--cw-green)">+{added}</span>}
      {removed != null && (
        <span className="text-(--cw-red)">
          {minusSign}
          {removed}
        </span>
      )}
    </span>
  )
}
