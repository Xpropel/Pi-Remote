import type { ComponentPropsWithoutRef, MouseEvent } from "react"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"
import { CHIP_BASE, CHIP_HEADING } from "./styles"

export interface FileChipProps extends ComponentPropsWithoutRef<"a"> {
  /**
   * blue: light blue bg (--cw-link-chip-bg, 2x / crisp frames in #10 #12 #15);
   * gray: gray bg (--cw-code-chip-bg, measured as gray bg with blue text in #3 #7 #9 video frames, specs/ch2 §0.6).
   */
  tone?: "blue" | "gray"
  /** Bold (package.json / index.html in #10 list, heading item in #12 list) */
  bold?: boolean
  /** "heading": 0.9em inheriting parent size (large filename in #12 list heading); defaults to 12px */
  size?: "code" | "heading"
  /** Multi-line break: clone = padding & radius on every fragment (default); slice = flush edges at break (#12 #25 #27) */
  decoration?: "clone" | "slice"
  /** Static hover state (underline, inferred) */
  forced?: Forced
}

/**
 * File link chip: blue monospace text on subtle fill, wraps mid-token (#7 "/opt/cursor/artifacts/slash_menu_a / ctions_...").
 * Non-navigating click in replica.
 */
export function FileChip({ tone = "blue", bold, size = "code", decoration = "clone", forced, href = "#", onClick, className, ...rest }: FileChipProps) {
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    onClick?.(e)
  }
  return (
    <a
      href={href}
      onClick={handleClick}
      data-stream-chip=""
      data-forced={forced}
      className={cn(
        CHIP_BASE,
        "cursor-pointer text-(--cw-link) no-underline underline-offset-2 hover:underline data-[forced=hover]:underline",
        tone === "blue" ? "bg-(--cw-link-chip-bg)" : "bg-(--cw-code-chip-bg)",
        bold && "font-(--cw-weight-semibold)",
        size === "heading" && CHIP_HEADING,
        decoration === "slice" && "box-decoration-slice",
        className,
      )}
      {...rest}
    />
  )
}
