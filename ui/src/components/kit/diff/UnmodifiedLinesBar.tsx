import type { ComponentPropsWithoutRef, ReactNode } from "react"
import { ChevronDown, ChevronsDownUp, ChevronUp } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import type { Forced, UnmodifiedLinesBarVariant, UnmodifiedLinesHandle } from "./types"

export interface UnmodifiedLinesBarProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** Number of collapsed lines */
  count: number
  /** Defaults to "N unmodified lines" */
  label?: ReactNode
  /** handles = #14 (default); plain = #15 */
  variant?: UnmodifiedLinesBarVariant
  /** Icon inside the handles variant grip area: down-up (#14, default), up / fold (#5) */
  handle?: UnmodifiedLinesHandle
  /** Static hover state (one shade darker, estimated) */
  forced?: Forced
}

const HOVER =
  "hover:bg-[color:var(--cw-diff-unmodified-hover-bg,var(--cw-chip-bg))] data-[forced=hover]:bg-[color:var(--cw-diff-unmodified-hover-bg,var(--cw-chip-bg))]"

/**
 * Collapsed unmodified-lines bar inside a diff (specs/ch3 §1.4).
 * - handles: 10px left / 9px right inset, height 36, radius 6, bg --cw-diff-unmodified-bg; 31px left light grip (v top, ^ bottom, 14px, --cw-text-4);
 *   13px --cw-text-3 label at 43px from left edge; ~8px gap above/below code lines.
 * - plain: ~2px horizontal inset, height 26, no grip; 12px label at 17px from left edge; ~5-6px gap above/below code lines.
 * Per plan, supports hover only without expanding hidden lines (no expanded reference frame).
 */
export function UnmodifiedLinesBar({
  count,
  label,
  variant = "handles",
  handle = "down-up",
  forced,
  className,
  ...rest
}: UnmodifiedLinesBarProps) {
  const text = label ?? `${count} unmodified lines`
  if (variant === "plain") {
    return (
      <div
        data-slot="unmodified-lines-bar"
        data-variant="plain"
        data-forced={forced}
        className={cn(
          "mx-[2px] my-[5px] flex h-[26px] items-center rounded-(--cw-radius-xs) bg-(--cw-diff-unmodified-bg) pl-[17px] whitespace-nowrap select-none",
          "font-(family-name:--cw-font-sans) text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-text-3)",
          HOVER,
          className,
        )}
        {...rest}
      >
        {text}
      </div>
    )
  }
  return (
    <div
      data-slot="unmodified-lines-bar"
      data-variant="handles"
      data-forced={forced}
      className={cn(
        "my-2 mr-[9px] ml-[10px] flex h-9 items-stretch overflow-hidden rounded-(--cw-radius-button) bg-(--cw-diff-unmodified-bg) whitespace-nowrap select-none",
        "font-(family-name:--cw-font-sans) text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text-3)",
        HOVER,
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden
        data-slot="unmodified-lines-handle"
        className="flex w-[31px] shrink-0 flex-col items-center justify-center gap-1 bg-[color:var(--cw-diff-unmodified-handle-bg,var(--cw-row-hover))] text-(--cw-text-4)"
      >
        <HandleIcon handle={handle} />
      </span>
      <span className="ml-3 self-center">{text}</span>
    </div>
  )
}

function HandleIcon({ handle }: { handle: UnmodifiedLinesHandle }) {
  const props = { size: 14, strokeWidth: 1.5, "aria-hidden": true } as const
  switch (handle) {
    case "down-up":
      return (
        <>
          <ChevronDown {...props} />
          <ChevronUp {...props} />
        </>
      )
    case "up":
      return <ChevronUp {...props} />
    case "down":
      return <ChevronDown {...props} />
    case "fold":
      return <ChevronsDownUp {...props} />
  }
}
