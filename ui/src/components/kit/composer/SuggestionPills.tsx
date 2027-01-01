import type { ComponentProps } from "react"
import { Pill } from "../controls/Pill"
import { EMPTY_STATE_SUGGESTIONS, type SuggestionPill } from "./suggestions"
import { cn } from "@/lib/utils"
import { subId } from "../stream/util"

export type { SuggestionPill } from "./suggestions"

export interface SuggestionPillsProps extends Omit<ComponentProps<"div">, "children"> {
  /** Defaults to the two pills from #16 */
  items?: SuggestionPill[]
  /** Extra class for each pill (used to fine-tune height / padding per frame) */
  pillClassName?: string
}

/**
 * Empty-state suggestion pill row: pills aligned to the left edge below the composer box (one black + outlined).
 * Uses kit Pill: black = solid-black (13px/500 white text); outline = outline + fill="transparent" (measured same color as page, not white).
 * Click behavior isn't shown in the frame (inferred to fill the prompt into the input); only hover / pressed states are provided here.
 * Child element id = `<id>-<item.key>`.
 */
export function SuggestionPills({ items = EMPTY_STATE_SUGGESTIONS, pillClassName, className, ...rest }: SuggestionPillsProps) {
  return (
    <div data-slot="suggestion-pills" className={cn("flex min-w-0 items-center gap-2", className)} {...rest}>
      {items.map((item) => (
        <Pill
          key={item.key}
          data-cw-id={subId(rest, item.key)}
          variant={item.primary ? "solid-black" : "outline"}
          fill="transparent"
          icon={item.icon}
          kbd={item.kbd}
          forced={item.forced}
          className={pillClassName}
        >
          {item.label}
        </Pill>
      ))}
    </div>
  )
}
