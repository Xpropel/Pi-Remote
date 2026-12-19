import type { ComponentPropsWithoutRef } from "react"
import type { Forced } from "@/components/kit/types"
import { ICON, Undo2 } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { STREAM_FG, STREAM_TEXT } from "./styles"
import { subId } from "./util"

export interface UserMessageProps extends ComponentPropsWithoutRef<"div"> {
  /**
   * card: white card + 1px border + faint shadow (#3 #6 #7 #9 #14 #15 #21 #25 #27 #28);
   * bubble: borderless, floating on a soft shadow (#1 sticky bubble and "Can we fix it?"; called gray-bubble in the plan).
   */
  variant?: "card" | "bubble"
  /** stretch: fill column width (agent chat); right: shrink to content and align right (ch5 Projects #23 #24) */
  align?: "stretch" | "right"
  /** Undo icon (undo-2) at the right end of the last line (#1 #4 #5 #28) */
  undo?: boolean
  onUndo?: () => void
  /** Compact single line: truncate overflow (#7 "Record a demo", #9 single-line message) */
  compact?: boolean
  /** Fade-out truncation over bottom ~24px (#4). Card height comes from screen (style.height / className) */
  fade?: boolean
  /** Sticky top (#1 #5 #28 first message): true = top 0, number = top offset (CSS px) */
  sticky?: boolean | number
  /** Statically reproduce hover/pressed state on the undo icon */
  forced?: Forced
  /** Adds an extra 1px --cw-divider-soft ring around bubble (Projects #23 #24, kit-requests ch5 #12); card already has a border so unaffected */
  outline?: boolean
}

/**
 * User message. children hold message content (ch5 may place ImageAttachment / QuoteChip inside).
 * Undo button data-cw-id = root data-cw-id + "-undo".
 */
export function UserMessage({
  variant = "card",
  align = "stretch",
  undo,
  onUndo,
  compact,
  fade,
  sticky,
  forced,
  outline,
  className,
  style,
  children,
  ...rest
}: UserMessageProps) {
  const stickyTop = sticky === true ? 0 : typeof sticky === "number" ? sticky : undefined
  return (
    <div
      data-variant={variant}
      className={cn(
        STREAM_TEXT,
        STREAM_FG,
        // Min height 38 + vertical center (base compare #1: single-line "Can we fix it?" is 38 tall with 8.5 top padding; two-line sticky bubble is 54 = 42 + 6*2)
        "relative my-(--cw-space-4) flex min-h-[38px] flex-col justify-center rounded-(--cw-radius-bubble) bg-(--cw-user-bubble)",
        variant === "card"
          ? "border border-(--cw-border) shadow-(--cw-shadow-composer)"
          : "shadow-(--cw-shadow-float)",
        variant === "bubble" && outline && "border border-(--cw-divider-soft)",
        align === "right" ? "ml-auto w-fit max-w-full" : "w-full",
        stickyTop !== undefined && "sticky z-10",
        fade && "flex flex-col overflow-hidden",
        className,
      )}
      style={stickyTop !== undefined ? { top: stickyTop, ...style } : style}
      {...rest}
    >
      <div
        className={cn(
          "flex items-end gap-(--cw-space-2) px-[calc(var(--cw-space-3)_+_var(--cw-space-0-5))]",
          variant === "card" ? "py-(--cw-space-2)" : "py-(--cw-space-1-5)",
          fade && "min-h-0 flex-1 items-stretch",
        )}
      >
        <div
          className={cn(
            "min-w-0 flex-1 [overflow-wrap:anywhere]",
            compact && "truncate",
            fade &&
              "overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%_-_var(--cw-space-6)),transparent)]",
          )}
        >
          {children}
        </div>
        {undo && (
          <button
            type="button"
            aria-label="Undo"
            data-cw-id={subId(rest, "undo")}
            data-forced={forced}
            onClick={onUndo}
            className={cn(
              "grid size-(--cw-leading-base) shrink-0 cursor-pointer place-items-center rounded-(--cw-radius-xs) text-(--cw-text-4)",
              "hover:bg-(--cw-row-hover) data-[forced=hover]:bg-(--cw-row-hover) data-[forced=pressed]:bg-(--cw-row-selected)",
              "outline-none focus-visible:ring-1 focus-visible:ring-(--cw-border-strong) data-[forced=focus]:ring-1 data-[forced=focus]:ring-(--cw-border-strong)",
              fade && "self-end",
            )}
          >
            <Undo2 aria-hidden size={ICON.sizeSm} strokeWidth={ICON.stroke} />
          </button>
        )}
      </div>
    </div>
  )
}
