import type { ComponentProps } from "react"
import { Switch as SwitchPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"
import { focusRing, type Forced } from "./shared"

export interface SwitchProps extends ComponentProps<typeof SwitchPrimitive.Root> {
  /** ON-state color: blue = neutral ink --cw-text (product ruling 2026-10-30: the accent never
   * fills a switch; this is the tone every shipped product surface uses, default);
   * green = --cw-green-solid (#19 MAX Mode semantic, kept for the kit gallery; unused by product surfaces) */
  tone?: "blue" | "green"
  /** sm: track 26x14.5 (#18, default); md: 28x17 (#19, est.); lg: 51x31, thumb 27 (iOS size, pi c mobile settings) */
  size?: "sm" | "md" | "lg"
  forced?: Forced
}

/**
 * Radix Switch. Off track uses --cw-border-strong (inferred: frames only show ON state).
 * Thumb color reads --cw-switch-thumb (tokens.local.css, default #FFFFFF; prevents thumb from turning black when dark theme inverts --cw-primary-fg, kit-requests pi a).
 * Thumb diameter = track height - 3px (-4 for lg), right-aligned when checked. checked / defaultChecked / onCheckedChange match Radix.
 */
export function Switch({ tone = "blue", size = "sm", forced, className, ...rest }: SwitchProps) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-tone={tone}
      data-forced={forced}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-(--cw-radius-pill) bg-(--cw-border-strong) p-0 disabled:opacity-50",
        tone === "blue" ? "data-[state=checked]:bg-(--cw-text)" : "data-[state=checked]:bg-(--cw-green-solid)",
        size === "sm" ? "h-[14.5px] w-[26px]" : size === "md" ? "h-[17px] w-[28px]" : "h-[31px] w-[51px]",
        focusRing,
        className,
      )}
      {...rest}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block translate-x-[1.5px] rounded-full bg-(--cw-switch-thumb) shadow-(--cw-shadow-float) transition-transform duration-150",
          size === "sm"
            ? "size-[11.5px] data-[state=checked]:translate-x-[13px]"
            : size === "md"
              ? "size-[14px] data-[state=checked]:translate-x-[12.5px]"
              : "size-[27px] translate-x-[2px] data-[state=checked]:translate-x-[22px]",
        )}
      />
    </SwitchPrimitive.Root>
  )
}
