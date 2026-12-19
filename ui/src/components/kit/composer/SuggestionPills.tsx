import type { ComponentProps, ReactNode } from "react"
import type { Forced } from "@/components/kit/types"
import { Pill } from "@/components/kit"
import { AgentPlaneIcon } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { subId } from "../stream/util"

/** One suggestion pill: primary = black bg with white text (the sole black primary suggestion in the frame, #16); otherwise transparent with a hairline outline */
export interface SuggestionPill {
  /** Also used as the suffix of child element data-cw-id: `<id>-<key>` */
  key: string
  label: ReactNode
  primary?: boolean
  /** Leading icon (paper plane on the black pill) */
  icon?: ReactNode
  /** Trailing raw shortcut label ('⇧Tab') */
  kbd?: string
  /** Static hover / pressed state (inferred: slightly lighter bg for black pill, --cw-row-hover for outlined pill) */
  forced?: Forced
}

/** #16 empty-state-composer: Set up Agent Demos (black) + Plan New Idea ⇧Tab (outline) */
export const EMPTY_STATE_SUGGESTIONS: SuggestionPill[] = [
  { key: "agent-demos", label: "Set up Agent Demos", primary: true, icon: <AgentPlaneIcon strokeWidth={2} /> },
  { key: "plan", label: "Plan New Idea", kbd: "⇧Tab" },
]

/** #17 run-on-menu: Plan New Idea ⇧Tab + Multitask (two outlined pills, no black pill in this frame) */
export const RUN_ON_SUGGESTIONS: SuggestionPill[] = [
  { key: "plan", label: "Plan New Idea", kbd: "⇧Tab" },
  { key: "multitask", label: "Multitask" },
]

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
