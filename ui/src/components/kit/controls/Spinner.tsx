import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export interface SpinnerProps extends ComponentProps<"span"> {
  /** Diameter (CSS px), default 12 */
  size?: number
  /** default = --cw-text (near-black one in status row below box, #22); muted = --cw-status-spinner (running indicator in sidebar row, #9 #28) */
  tone?: "default" | "muted"
  /** Stroke width (CSS px), default 1.5 */
  strokeWidth?: number
  /** Arc fraction of full circle, default 0.75 (gap at top-left, #22); pass 0.5 for semicircle */
  arc?: number
  /** Accessible name */
  label?: string
}

/**
 * Arc loading indicator, 0.8s per turn. When screenshots freeze animations, it stops at the start angle: arc from 12 to 9 o'clock clockwise, gap at top-left.
 */
export function Spinner({
  size = 12,
  tone = "default",
  strokeWidth = 1.5,
  arc = 0.75,
  label = "Loading",
  className,
  style,
  ...rest
}: SpinnerProps) {
  // viewBox is fixed at 24; convert CSS stroke width to viewBox units
  const sw = (strokeWidth * 24) / size
  const r = 12 - sw / 2
  const dash = Math.max(0, Math.min(1, arc)) * 100
  return (
    <span
      role="status"
      aria-label={label}
      data-slot="spinner"
      className={cn(
        "inline-block shrink-0 animate-spin",
        tone === "muted" ? "text-(--cw-status-spinner)" : "text-(--cw-text)",
        className,
      )}
      style={{ width: size, height: size, animationDuration: "0.8s", ...style }}
      {...rest}
    >
      <svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" aria-hidden className="block">
        <circle
          cx="12"
          cy="12"
          r={r}
          stroke="currentColor"
          strokeWidth={sw}
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray={`${dash} 100`}
          transform="rotate(-90 12 12)"
        />
      </svg>
    </span>
  )
}
