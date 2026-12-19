import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from "react"
import { STREAM_INSET, STREAM_LINE_GAP, STREAM_TEXT } from "@/components/kit/stream/styles"
import { cn } from "@/lib/utils"

/** Two observed roles (#6 hunt-og-render): Explorer light periwinkle, Designer light lilac */
export type SubagentTone = "explorer" | "designer"

export interface SubagentRowProps extends Omit<ComponentPropsWithoutRef<"div">, "role" | "color"> {
  /** Raw role name: "Explorer", "Designer" */
  role: ReactNode
  /** Raw task description (muted text), e.g. "Map turn event types and rendering order" */
  description: ReactNode
  /** Role color: explorer = --cw-role-explorer, designer = --cw-role-designer (estimated tokens) */
  tone?: SubagentTone
  /** Custom role color (any CSS color / var()); overrides tone */
  color?: string
}

const TONE: Record<SubagentTone, string> = {
  explorer: "var(--cw-role-explorer)",
  designer: "var(--cw-role-designer)",
}

/**
 * In-stream subagent attribution row (specs/ch2 §1.3 #7 #8, §5.1): colored role name + space + muted task description.
 * No icon, no border, single-line truncation; matches body font/line-height (14/21), shares the "light" tier with ToolLine, and follows column inset.
 * Static row: reference frames show no expand/click behavior (non-interactive per specs/ch2 §1.4).
 */
export function SubagentRow({ role, description, tone = "explorer", color, className, style, ...rest }: SubagentRowProps) {
  const roleColor = color ?? TONE[tone]
  return (
    <div
      data-slot="subagent-row"
      data-tone={color ? "custom" : tone}
      className={cn(STREAM_TEXT, STREAM_INSET, STREAM_LINE_GAP, "truncate", className)}
      style={{ "--subagent-role": roleColor, ...style } as CSSProperties}
      {...rest}
    >
      <span data-slot="subagent-role" className="text-(--subagent-role)">
        {role}
      </span>{" "}
      <span data-slot="subagent-description" className="text-(--cw-text-3)">
        {description}
      </span>
    </div>
  )
}
