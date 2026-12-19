import type { ComponentProps, ReactNode } from "react"
import type { Forced } from "@/components/kit/types"
import { ChevronDown } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { focusRing } from "../controls/shared"

/** primary = --cw-text-2 (repo segment, model name in empty composer); secondary = --cw-text-3 (branch / env segment, model name in followup) */
export type TextSelectorTone = "primary" | "secondary"

/** sm = 12px (#22 High Fast); md = 13px (default, --cw-text-md); lg = 14px (#20 ~5x zoomed frame) */
export type TextSelectorSize = "sm" | "md" | "lg"

export interface TextSelectorProps extends ComponentProps<"button"> {
  /** Leading icon (☁ Cloud, This Mac laptop, Local): 14px, strokeWidth 1.5, inherits text color, gap 4 from text */
  icon?: ReactNode
  /** Primary label (can also be passed as children). Omitting both = icon-only selector (#19 env segment has only ☁ ∨) */
  label?: ReactNode
  /** Small icon after the primary label: lucide brain after model name (#1 #19 #21), 11px --cw-text-3 */
  badge?: ReactNode
  /** Second segment of two-tone label, one shade lighter (--cw-text-3): "1M Max" (#16), "Medium 1M" (#19), "Fast" (#1 #21) */
  detail?: ReactNode
  /** detail font size: md = same as primary label (#16, default); sm = --cw-text-xs 11px (#1 #19 #21) */
  detailSize?: "md" | "sm"
  tone?: TextSelectorTone
  size?: TextSelectorSize
  /**
   * Static open state (used when the menu is open in a frame but rendered separately by the screen).
   * As a Radix menu trigger, data-state=open applies automatically and this prop isn't needed.
   */
  open?: boolean
  /** Show ∨ (default true; turn off for display-only status text) */
  chevron?: boolean
  forced?: Forced
}

const SIZE: Record<TextSelectorSize, { text: string; icon: string; badge: string; chevron: string }> = {
  sm: {
    text: "text-(length:--cw-text-sm)",
    icon: "[&>svg]:size-[13px]",
    badge: "[&>svg]:size-[10px]",
    chevron: "size-3",
  },
  md: {
    text: "text-(length:--cw-text-md)",
    icon: "[&>svg]:size-(--cw-icon-size-sm)",
    badge: "[&>svg]:size-[11px]",
    // spec says 12px; #16 #17 #18 sharp frames measure 7.5-8.4 CSS px ink width, so 13px chevron-down (ink ~= 7.3) matches closer
    chevron: "size-[13px]",
  },
  lg: {
    text: "text-(length:--cw-text-base)",
    icon: "[&>svg]:size-[15px]",
    badge: "[&>svg]:size-3",
    chevron: "size-3.5",
  },
}

/**
 * Primary text color + one shade darker when "active" (hover / open / forced) (ch4 spec section 0.4: hover inferred as darker text with no bg;
 * #18 open repo segment near-black --cw-text, #17 open env segment #666668 ~= --cw-text-2).
 */
const TONE: Record<TextSelectorTone, string> = {
  primary:
    "text-(--cw-text-2) hover:text-(--cw-text) data-[state=open]:text-(--cw-text) data-[open]:text-(--cw-text) data-[forced=hover]:text-(--cw-text) data-[forced=pressed]:text-(--cw-text)",
  secondary:
    "text-(--cw-text-3) hover:text-(--cw-text-2) data-[state=open]:text-(--cw-text-2) data-[open]:text-(--cw-text-2) data-[forced=hover]:text-(--cw-text-2) data-[forced=pressed]:text-(--cw-text-2)",
}

/** ∨ turns --cw-text when active (#17 open env segment ∨ measured #0A0F0F) */
const CHEVRON_ACTIVE =
  "group-hover/text-selector:text-(--cw-text) group-data-[state=open]/text-selector:text-(--cw-text) group-data-[open]/text-selector:text-(--cw-text) group-data-[forced=hover]/text-selector:text-(--cw-text) group-data-[forced=pressed]/text-selector:text-(--cw-text)"

/**
 * Text + ∨ selector, never bordered (run-brief rule 8). Used for repo / branch / env segments above the composer
 * and model / effort selectors inside it. Root is <button>, usable directly as a Radix menu trigger (asChild).
 */
export function TextSelector({
  icon,
  label,
  badge,
  detail,
  detailSize = "md",
  tone = "primary",
  size = "md",
  open,
  chevron = true,
  forced,
  className,
  type = "button",
  children,
  ...rest
}: TextSelectorProps) {
  const s = SIZE[size]
  const text = label ?? children
  const iconOnly = text == null && badge == null && detail == null
  // ∨ color: use --cw-text-3 when there is a lighter detail segment or secondary tone (#16 model ∨ #7A7A7A); otherwise follow primary text (#16 repo ∨ #535152)
  const chevronTone = detail != null || tone === "secondary" ? "text-(--cw-text-3)" : undefined
  return (
    <button
      type={type}
      data-slot="text-selector"
      data-tone={tone}
      data-open={open ? "" : undefined}
      data-forced={forced}
      className={cn(
        "group/text-selector inline-flex max-w-full min-w-0 shrink-0 items-center gap-1 rounded-(--cw-radius-xs) border-0 bg-transparent p-0 [font-family:inherit] leading-(--cw-leading-tight) font-normal whitespace-nowrap select-none disabled:opacity-50",
        s.text,
        TONE[tone],
        focusRing,
        className,
      )}
      {...rest}
    >
      {icon != null && (
        <span data-slot="text-selector-icon" className={cn("inline-flex shrink-0 items-center [&>svg]:stroke-[1.5]", s.icon)}>
          {icon}
        </span>
      )}
      {text != null && (
        <span data-slot="text-selector-label" className="min-w-0 truncate">
          {text}
        </span>
      )}
      {badge != null && (
        <span
          data-slot="text-selector-badge"
          className={cn("inline-flex shrink-0 items-center text-(--cw-text-3) [&>svg]:stroke-[1.5]", s.badge)}
        >
          {badge}
        </span>
      )}
      {detail != null && (
        <span
          data-slot="text-selector-detail"
          className={cn("shrink-0 text-(--cw-text-3)", detailSize === "sm" && "text-(length:--cw-text-xs)")}
        >
          {detail}
        </span>
      )}
      {chevron && (
        <ChevronDown
          aria-hidden
          strokeWidth={1.5}
          // Ink gap from text to ∨ is ~= 5px (chevron box has ~= 3px left inset), so keep box gap at 2px; tighten another 2px for icon-only (#19 ☁∨ nearly touch)
          className={cn("shrink-0", iconOnly ? "-ml-1" : "-ml-0.5", s.chevron, chevronTone, CHEVRON_ACTIVE)}
        />
      )}
    </button>
  )
}
