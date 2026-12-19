import type { ComponentPropsWithoutRef, ReactNode } from "react"
import { Collapsible } from "radix-ui"
import { ChevronDown, ICON } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { STREAM_INSET, STREAM_LINE_GAP, STREAM_TEXT } from "./styles"
import { subId } from "./util"

export interface ThinkingBlockProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /**
   * done: finished thinking, dark "Thought" heading + light duration (#8 "Thought for 1s", #28 "Thought briefly");
   * live: thinking in progress, light gray "Thinking" heading + ∨ (#28 expanded state).
   */
  status?: "done" | "live"
  /** Second half of heading: "for 1s", "briefly" when done; elapsed thinking time when live */
  duration?: ReactNode
  /** Override heading verb (default done = "Thought", live = "Thinking") */
  label?: ReactNode
  /** Phase subheading when expanded (600, --cw-thinking-phase): "Implementing timer effect" */
  phase?: ReactNode
  /** Reasoning body when expanded (lightest gray, --cw-thinking-body) */
  children?: ReactNode
  /** Controlled expanded state */
  open?: boolean
  /** Uncontrolled initial expanded state (used to statically reproduce #28 expanded in frame pages) */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Show › after heading when done, has body, and collapsed (expanded remains ∨); default false = no arrow when collapsed (current, #8 #28; kit-requests pi b) */
  collapsedChevron?: boolean
}

/**
 * Thinking block (Radix Collapsible).
 * - Without phase / children: renders a single receipt line (no arrow or expandable body evidence in #8, #28 collapsed states).
 * - With phase / children: heading row is a toggle. Live state always shows arrow (expanded ∨; collapsed rotates to ›, inferred);
 *   done state hides arrow when collapsed (matches frame) and shows ∨ when expanded (inferred).
 * Heading button data-cw-id automatically uses root data-cw-id + "-toggle" (e.g. "thinking-live" -> "thinking-live-toggle").
 */
export function ThinkingBlock({
  status = "done",
  duration,
  label,
  phase,
  children,
  open,
  defaultOpen,
  onOpenChange,
  collapsedChevron = false,
  className,
  ...rest
}: ThinkingBlockProps) {
  const live = status === "live"
  const header = live ? (
    <>
      <span className="text-(--cw-text-3)">{label ?? "Thinking"}</span>
      {/* Duration in live state = elapsed thinking time (Pi's "Thinking 3s") */}
      {duration != null && (
        <>
          {" "}
          <span className="text-(--cw-text-3)">{duration}</span>
        </>
      )}
    </>
  ) : (
    <>
      <span className="text-(--cw-text-2)">{label ?? "Thought"}</span>
      {duration != null && (
        <>
          {" "}
          <span className="text-(--cw-text-3)">{duration}</span>
        </>
      )}
    </>
  )
  const root = cn(STREAM_TEXT, STREAM_INSET, STREAM_LINE_GAP, className)
  const hasBody = phase != null || children != null

  if (!hasBody) {
    return (
      <div data-status={status} className={cn(root, "truncate")} {...rest}>
        {header}
      </div>
    )
  }

  return (
    <Collapsible.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      data-status={status}
      className={root}
      {...rest}
    >
      <Collapsible.Trigger
        data-cw-id={subId(rest, "toggle")}
        className="group inline-flex max-w-full cursor-pointer items-center gap-(--cw-space-1-5) text-left outline-none focus-visible:rounded-(--cw-radius-xs) focus-visible:ring-1 focus-visible:ring-(--cw-border-strong)"
      >
        <span className="truncate">{header}</span>
        <ChevronDown
          aria-hidden
          size={ICON.sizeSm}
          strokeWidth={ICON.stroke}
          className={cn(
            "shrink-0 text-(--cw-text-3) transition-transform group-hover:text-(--cw-text-2)",
            live || collapsedChevron ? "group-data-[state=closed]:-rotate-90" : "group-data-[state=closed]:hidden",
          )}
        />
      </Collapsible.Trigger>
      {/* Expanded body indented one level with a thin left vertical rule and smaller text (matches expanded Pi tool row details) */}
      <Collapsible.Content
        data-slot="thinking-body"
        className="mt-(--cw-space-1) ml-1 border-l border-(--cw-divider) pl-3 text-(length:--cw-text-md) leading-(--cw-leading-base)"
      >
        {phase != null && <div className="font-(--cw-weight-semibold) text-(--cw-thinking-phase)">{phase}</div>}
        {children != null && (
          <div className={cn("text-(--cw-thinking-body)", phase != null && "mt-(--cw-space-1)")}>{children}</div>
        )}
      </Collapsible.Content>
    </Collapsible.Root>
  )
}
