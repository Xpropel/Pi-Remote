import type { ComponentPropsWithoutRef, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { STREAM_INSET, STREAM_LINE_GAP, STREAM_TEXT } from "./styles"

export interface ToolLineProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** Verb: "Read", "Explored", "Grep", "Processed", or in-progress "Exploring" */
  verb: ReactNode
  /** Object: "app.js L1-92", "1 file, 1 search", "screen recording" */
  detail?: ReactNode
  /**
   * default: darker verb (--cw-text-2) + lighter object (--cw-text-3) (#8 #10 #28);
   * reverse: lighter verb + darker object (only #6 mockup "Grep streaming + tool-call interleave").
   */
  tone?: "default" | "reverse"
  /** In-progress (#28 "Exploring"). No motion evidence in frames; sets data-state/aria-busy only, no animation. */
  running?: boolean
}

/** Lightweight tool line: one line in two shades of gray, no icon or border (run-brief #6: light = one gray line). */
export function ToolLine({ verb, detail, tone = "default", running, className, ...rest }: ToolLineProps) {
  const strong = "text-(--cw-text-2)"
  const muted = "text-(--cw-text-3)"
  return (
    <div
      data-state={running ? "running" : "done"}
      aria-busy={running || undefined}
      className={cn(STREAM_TEXT, STREAM_INSET, STREAM_LINE_GAP, "truncate", className)}
      {...rest}
    >
      <span className={tone === "default" ? strong : muted}>{verb}</span>
      {detail != null && (
        <>
          {" "}
          <span className={tone === "default" ? muted : strong}>{detail}</span>
        </>
      )}
    </div>
  )
}
