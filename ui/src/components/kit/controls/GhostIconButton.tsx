import type { ComponentProps, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { focusRing, type Forced } from "./shared"

export interface GhostIconButtonProps extends ComponentProps<"button"> {
  /** Icon element, e.g. <Ellipsis />; size and stroke width come from size. May also be passed as children. */
  icon?: ReactNode
  /**
   * md: 24px box + 16px icon (title bar ..., split pane, sidebar toggle, search; default);
   * sm: 20px box + 14px icon (undo ↶, copy, external link ↗, ∧ / ∨).
   */
  size?: "sm" | "md"
  /** default = --cw-icon-fg; muted = --cw-text-4 (subtle gray icons like disabled ← →) */
  tone?: "default" | "muted"
  /** Accessible name written to aria-label */
  label?: string
  forced?: Forced
}

/**
 * Borderless small icon button. Shows a soft gray fill and darker icon on hover (hover tint uses 5% primary text,
 * which works on main #F7F7F7, sidebar #EEEEEE, and white cards).
 */
export function GhostIconButton({
  icon,
  size = "md",
  tone = "default",
  label,
  forced,
  className,
  children,
  type = "button",
  ...rest
}: GhostIconButtonProps) {
  return (
    <button
      data-slot="ghost-icon-button"
      data-forced={forced}
      type={type}
      aria-label={label ?? rest["aria-label"]}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-(--cw-radius-button) select-none [&>svg]:[stroke-width:var(--cw-ghost-icon-stroke,1.5)]",
        size === "md" ? "size-6 [&>svg]:size-(--cw-icon-size)" : "size-5 [&>svg]:size-(--cw-icon-size-sm)",
        tone === "muted" ? "text-(--cw-text-4)" : "text-(--cw-icon-fg)",
        "hover:bg-(--cw-text)/5 hover:text-(--cw-text-2) data-[forced=hover]:bg-(--cw-text)/5 data-[forced=hover]:text-(--cw-text-2)",
        "active:bg-(--cw-text)/10 data-[forced=pressed]:bg-(--cw-text)/10 data-[forced=pressed]:text-(--cw-text-2)",
        "disabled:pointer-events-none disabled:text-(--cw-text-4)",
        focusRing,
        className,
      )}
      {...rest}
    >
      {icon ?? children}
    </button>
  )
}
