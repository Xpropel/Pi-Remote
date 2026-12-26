import { createElement, type ReactNode } from "react"
import type { Forced } from "../types"
import { AgentPlaneIcon } from "../iconDefinitions"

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
  { key: "agent-demos", label: "Set up Agent Demos", primary: true, icon: createElement(AgentPlaneIcon, { strokeWidth: 2 }) },
  { key: "plan", label: "Plan New Idea", kbd: "⇧Tab" },
]

/** #17 run-on-menu: Plan New Idea ⇧Tab + Multitask (two outlined pills, no black pill in this frame) */
export const RUN_ON_SUGGESTIONS: SuggestionPill[] = [
  { key: "plan", label: "Plan New Idea", kbd: "⇧Tab" },
  { key: "multitask", label: "Multitask" },
]
