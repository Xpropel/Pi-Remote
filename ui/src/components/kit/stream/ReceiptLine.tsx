import type { ComponentPropsWithoutRef } from "react"
import { cn } from "@/lib/utils"
import { STREAM_INSET, STREAM_LINE_GAP, STREAM_TEXT } from "./styles"

export interface ReceiptLineProps extends ComponentPropsWithoutRef<"div"> {
  /**
   * muted: --cw-text-3 (tokens.md notes "Worked for..." as tertiary gray; #7 #9 #23 #24);
   * strong: --cw-text-2 (specs/ch1 #1 "Worked for 39s" measured darker).
   */
  tone?: "muted" | "strong"
}

/** Gray receipt line: "Worked for 5m 38s", "Worked 20s", "Worked". Monochrome row, 14/21, no icon. */
export function ReceiptLine({ tone = "muted", className, ...rest }: ReceiptLineProps) {
  return (
    <div
      className={cn(
        STREAM_TEXT,
        STREAM_INSET,
        STREAM_LINE_GAP,
        tone === "muted" ? "text-(--cw-text-3)" : "text-(--cw-text-2)",
        className,
      )}
      {...rest}
    />
  )
}
