import type { ComponentProps, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { DiffStat } from "./DiffStat"
import { KbdHint } from "./KbdHint"
import { focusRing, type Forced } from "./shared"

/**
 * outline     white / transparent bg + 1px hairline border pill (Review, Move to Local, Commit & Push, Plan New Idea, Multitask)
 * solid-black black bg, white text pill (Set up Agent Demos, #16)
 * soft-gray   light gray fill, borderless pill (video card Play, #7)
 * badge       small light gray rounded badge, non-interactive (Local, Draft, Anysphere)
 */
export type PillVariant = "outline" | "solid-black" | "soft-gray" | "badge"

export interface PillProps extends ComponentProps<"button"> {
  variant?: PillVariant
  /**
   * outline background: surface = white (cloud action pills, #3 #7 #21, default);
   * transparent = transparent (empty-state suggestion pills, #16 #17: matches page background).
   */
  fill?: "surface" | "transparent"
  /** Leading icon (lucide element, normalized to 14px) */
  icon?: ReactNode
  /** Trailing shortcut hint, e.g. '⇧Tab' */
  kbd?: string
  /** DiffStat after label: +N */
  added?: number | string
  /** DiffStat after label: -M */
  removed?: number | string
  minusSign?: "-" | "−"
  /** Single-line ellipsis truncation (when width/max-width is constrained). For middle truncation like #4, pass the pre-truncated string. */
  truncate?: boolean
  /** Action pill floating over body content: adds --cw-shadow-float */
  elevated?: boolean
  /** Forced hover / active / focus state for static frames */
  forced?: Forced
}

const BASE =
  "relative inline-flex items-center gap-1.5 whitespace-nowrap select-none text-(length:--cw-text-md) leading-(--cw-leading-tight)"

const VARIANT: Record<PillVariant, string> = {
  outline:
    "h-(--cw-pill-h) rounded-(--cw-radius-pill) border border-solid border-(--cw-border) px-3 font-normal text-(--cw-text-2) hover:bg-(--cw-row-hover) data-[forced=hover]:bg-(--cw-row-hover) active:bg-(--cw-row-selected) data-[forced=pressed]:bg-(--cw-row-selected)",
  "solid-black":
    "h-(--cw-pill-h) rounded-(--cw-radius-pill) bg-(--cw-primary) px-3 font-medium text-(--cw-text-on-primary) hover:bg-(--cw-primary)/90 data-[forced=hover]:bg-(--cw-primary)/90 active:bg-(--cw-primary)/80 data-[forced=pressed]:bg-(--cw-primary)/80",
  "soft-gray":
    "h-(--cw-pill-h) rounded-(--cw-radius-pill) bg-(--cw-chip-bg) px-3 font-semibold text-(--cw-text) hover:bg-(--cw-row-selected) data-[forced=hover]:bg-(--cw-row-selected) active:bg-(--cw-border) data-[forced=pressed]:bg-(--cw-border)",
  // Anysphere pill: radius 6, ~6px horizontal padding, weight 500 (#29); Local: radius 6 (#5 #12 #13)
  badge:
    "rounded-[6px] bg-(--cw-chip-bg) px-1.5 py-px text-(length:--cw-text-sm) leading-(--cw-leading-sm) font-medium text-(--cw-text-2)",
}

export function Pill({
  variant = "outline",
  fill = "surface",
  icon,
  kbd,
  added,
  removed,
  minusSign,
  truncate,
  elevated,
  forced,
  className,
  children,
  type = "button",
  ...rest
}: PillProps) {
  const cls = cn(
    BASE,
    VARIANT[variant],
    variant === "outline" && (fill === "surface" ? "bg-(--cw-surface)" : "bg-transparent"),
    variant !== "badge" && focusRing,
    // Narrow left padding when a leading icon is present: icon ink sits ~10px from left edge on #16 black pill
    icon != null && variant !== "badge" && "pl-2",
    icon != null && variant === "badge" && "pl-1",
    elevated && "shadow-(--cw-shadow-float)",
    truncate ? "min-w-0 max-w-full shrink" : "shrink-0",
    className,
  )
  const content = (
    <>
      {icon != null && (
        <span data-slot="pill-icon" className="inline-flex shrink-0 items-center [&>svg]:size-(--cw-icon-size-sm)">
          {icon}
        </span>
      )}
      {children != null && <span className={cn(truncate && "min-w-0 truncate")}>{children}</span>}
      {(added != null || removed != null) && <DiffStat added={added} removed={removed} minusSign={minusSign} />}
      {kbd && <KbdHint keys={kbd} className="ml-0.5" />}
    </>
  )

  if (variant === "badge") {
    // Badge is non-interactive: render as span (still forwards data-cw-id etc.)
    return (
      <span data-slot="pill" data-variant={variant} className={cls} {...(rest as ComponentProps<"span">)}>
        {content}
      </span>
    )
  }

  return (
    <button data-slot="pill" data-variant={variant} data-forced={forced} type={type} className={cls} {...rest}>
      {content}
    </button>
  )
}
