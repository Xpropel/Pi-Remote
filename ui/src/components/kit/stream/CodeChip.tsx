import type { ComponentPropsWithoutRef } from "react"
import { cn } from "@/lib/utils"
import { CHIP_BASE, CHIP_HEADING } from "./styles"

export interface CodeChipProps extends ComponentPropsWithoutRef<"code"> {
  /** Bold variant (heavier chip seen in #5 "Code" list); inherits outer font-weight when unset (bold inside <strong>/headings). */
  bold?: boolean
  /** "heading": 0.9em scaling with parent (headings/list titles); defaults to 12px (--cw-text-code). */
  size?: "code" | "heading"
  /** Line-wrap break behavior: clone = padding & radius on each fragment (default); slice = flush edges at break (#12 #25 #27). */
  decoration?: "clone" | "slice"
}

/**
 * Inline code chip: light gray background, dark monospace text, 4px radius, wraps between characters (#1 "useGlassApplicati / onProperty",
 * #9 "## Cursor Cl / oud specific instructions").
 */
export function CodeChip({ bold, size = "code", decoration = "clone", className, ...rest }: CodeChipProps) {
  return (
    <code
      data-stream-chip=""
      className={cn(
        CHIP_BASE,
        "bg-(--cw-code-chip-bg) text-(--cw-code-chip-fg)",
        bold && "font-(--cw-weight-semibold)",
        size === "heading" && CHIP_HEADING,
        decoration === "slice" && "box-decoration-slice",
        className,
      )}
      {...rest}
    />
  )
}
