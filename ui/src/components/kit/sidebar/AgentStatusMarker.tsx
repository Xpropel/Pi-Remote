import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"
import { Cloud, GitMerge, GitPullRequest, GitPullRequestDraft, KitIcon, Pin } from "@/components/kit/icons"
import { Spinner } from "@/components/kit/controls/Spinner"

/**
 * Leading / trailing status markers (plan §5.1 + specs/ch1 §1.8):
 * - fork-cyan: git-pull-request cyan = local / worktree
 * - fork-gray: git-pull-request-draft light gray (added in ch1; "light gray fork" in #1 #3 #5 #28 #29)
 * - fork-purple: git-merge purple = subagent
 * - spinner: light gray ring + darker arc = running
 * - hollow-circle: hollow circle = pending (#28 #29)
 * - dot-gray: 6px gray dot = pending; dot-blue: 7px blue dot = unread
 * - pin: pushpin on hover (rotated 45 deg)
 * - cloud: pale gray cloud at row end = cloud
 * - time: relative time text at row end ("10h", "5h", "1d")
 */
export const AGENT_STATUS_MARKERS = [
  "fork-cyan",
  "fork-gray",
  "fork-purple",
  "spinner",
  "hollow-circle",
  "dot-gray",
  "dot-blue",
  "pin",
  "cloud",
  "time",
] as const

export type AgentStatusMarkerVariant = (typeof AGENT_STATUS_MARKERS)[number]

export interface AgentStatusMarkerProps extends ComponentProps<"span"> {
  variant: AgentStatusMarkerVariant
  /** Text for the `time` variant; ignored by other variants. */
  time?: string
  /** Use tabular figures for `time` (default true); false = proportional figures (#6, kit-requests ch2 #12). */
  tabularTime?: boolean
}

/** Graphic markers are centered in a 14px box (16px leading column, aligned with row icons). */
export function AgentStatusMarker({ variant, time, tabularTime = true, className, ...rest }: AgentStatusMarkerProps) {
  if (variant === "time") {
    return (
      <span
        data-slot="agent-status-marker"
        data-marker="time"
        className={cn(
          "shrink-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) whitespace-nowrap text-(--cw-text-4)",
          tabularTime && "tabular-nums",
          className,
        )}
        {...rest}
      >
        {time}
      </span>
    )
  }
  return (
    <span
      data-slot="agent-status-marker"
      data-marker={variant}
      aria-hidden
      className={cn("relative inline-flex size-3.5 shrink-0 items-center justify-center", className)}
      {...rest}
    >
      <Glyph variant={variant} />
    </span>
  )
}

function Glyph({ variant }: { variant: Exclude<AgentStatusMarkerVariant, "time"> }) {
  switch (variant) {
    case "fork-cyan":
      return <KitIcon icon={GitPullRequest} size={14} className="text-(--cw-status-local)" />
    case "fork-gray":
      return <KitIcon icon={GitPullRequestDraft} size={14} className="text-(--cw-status-pending)" />
    case "fork-purple":
      return <KitIcon icon={GitMerge} size={14} className="text-(--cw-status-subagent)" />
    case "spinner":
      // Light gray track ring + kit Spinner short arc; rotate 180 deg so frozen animation parks arc bottom-left (#1 #21 zoom).
      return (
        <>
          <span className="absolute size-[13px] rounded-full border-[1.5px] border-(--cw-icon-muted)" />
          <Spinner size={13} tone="muted" arc={0.3} label="Running" className="relative" style={{ rotate: "180deg" }} />
        </>
      )
    case "hollow-circle":
      return <span className="size-3 rounded-full border-[1.5px] border-(--cw-status-idle-ring)" />
    case "dot-gray":
      return <span className="size-1.5 rounded-full bg-(--cw-status-pending)" />
    case "dot-blue":
      return <span className="size-[7px] rounded-full bg-(--cw-status-unread)" />
    case "pin":
      return <KitIcon icon={Pin} size={14} className="rotate-45 text-(--cw-icon-fg)" />
    case "cloud":
      return <KitIcon icon={Cloud} size={14} strokeWidth={1.25} className="text-(--cw-icon-muted)" />
  }
}
