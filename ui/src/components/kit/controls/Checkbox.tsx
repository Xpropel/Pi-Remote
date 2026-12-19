import type { ComponentProps } from "react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"
import { Check, Minus } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { focusRing, type Forced } from "./shared"

export interface CheckboxProps extends ComponentProps<typeof CheckboxPrimitive.Root> {
  /**
   * diff: 14x14, radius 4, light gray rounded square (diffs view summary / file rows, #5 #12 #13, default);
   * menu: 12.5x12.5, radius 3, white background (RepoPicker L2 multi-select rows, #18).
   * Checked state is the same for both: --cw-blue fill + white check. checked="indeterminate": unchecked background + gray dash (inferred).
   */
  variant?: "diff" | "menu"
  forced?: Forced
}

/** Radix Checkbox. checked / defaultChecked / onCheckedChange match Radix. */
export function Checkbox({ variant = "diff", forced, className, ...rest }: CheckboxProps) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      data-variant={variant}
      data-forced={forced}
      className={cn(
        "inline-grid shrink-0 place-items-center border border-solid border-(--cw-border-strong) p-0 text-(--cw-primary-fg) disabled:opacity-50",
        "data-[state=checked]:border-(--cw-blue) data-[state=checked]:bg-(--cw-blue)",
        variant === "diff"
          ? "size-3.5 rounded-(--cw-radius-xs) bg-(--cw-chip-bg)"
          : "size-[12.5px] rounded-[3px] bg-(--cw-surface)",
        focusRing,
        className,
      )}
      {...rest}
    >
      <CheckboxPrimitive.Indicator data-slot="checkbox-indicator" className="grid place-items-center">
        {/* indeterminate (inferred, absent in reference frames; kit-requests ch3 #12): keep unchecked gray fill with a centered --cw-text-2 dash */}
        <Check
          aria-hidden
          strokeWidth={3}
          className={cn(variant === "diff" ? "size-2.5" : "size-[9px]", "in-data-[state=indeterminate]:hidden")}
        />
        <Minus
          aria-hidden
          strokeWidth={2.5}
          className={cn(
            variant === "diff" ? "size-2.5" : "size-[9px]",
            "hidden text-(--cw-text-2) in-data-[state=indeterminate]:block",
          )}
        />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}
