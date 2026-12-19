/**
 * kit icon barrel (all families and chapters import icons from here).
 *
 * 1. Any lucide icon can be imported directly by its PascalCase name:
 *      import { Cloud, GitPullRequest } from "@/components/kit/icons"
 *    lucide lacks Cursor brand icons (Github/Slack/Figma etc. were removed in lucide v1); use neutral placeholders for brand slots.
 * 2. Default size and stroke width are defined in ICON: Cursor's line icons are thin, standardized at strokeWidth 1.5 (specs measured 1.25-1.5).
 *    16px = --cw-icon-size, 14px = --cw-icon-size-sm. lucide's size prop only accepts a number/length, not var(),
 *    so numeric constants are provided here; use className="size-(--cw-icon-size)" when following a token.
 * 3. Custom icons (no lucide equivalent) are created with createLucideIcon, matching the lucide icon API.
 */
import { createLucideIcon, type LucideIcon, type LucideProps } from "lucide-react"
import type { ComponentType, CSSProperties } from "react"
import { cn } from "@/lib/utils"

export * from "lucide-react"

export const ICON = {
  /** --cw-icon-size */
  size: 16,
  /** --cw-icon-size-sm */
  sizeSm: 14,
  /** Extra-small (end-of-row marker, picker chevron) */
  sizeXs: 12,
  /** Default stroke width */
  stroke: 1.5,
} as const

export type IconComponent = LucideIcon | ComponentType<LucideProps>

export interface KitIconProps extends LucideProps {
  icon: IconComponent
}

/** Wrapper with default size/strokeWidth: <KitIcon icon={Cloud} size={14} className="text-(--cw-icon-muted)" /> */
export function KitIcon({ icon: C, size = ICON.size, strokeWidth = ICON.stroke, className, ...rest }: KitIconProps) {
  return <C aria-hidden size={size} strokeWidth={strokeWidth} className={cn("shrink-0", className)} {...rest} />
}

/**
 * Leading icon for New Agent / New Chat and the dark "Set up Agent Demos" pill: flat-top paper plane triangle
 * (inverted triangle + stroke from top-left to center). Source: zoomed #1 #2 #16 (specs/ch4/i16-pillicon.png); no lucide match.
 */
export const AgentPlaneIcon = createLucideIcon("AgentPlane", [
  ["path", { d: "M3 5h18l-9 15.5V11.5z", key: "agent-plane" }],
])

/**
 * Neutral placeholder for the Cursor logo (brief forbids copying the Cursor logo). Rounded square + diagonal slash, colored by currentColor.
 */
export function LogoPlaceholder({
  size = 16,
  className,
  style,
  title = "logo placeholder",
}: {
  size?: number
  className?: string
  style?: CSSProperties
  title?: string
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      className={cn("shrink-0", className)}
      style={style}
      role="img"
      aria-label={title}
      data-cw-placeholder="logo"
    >
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M8 16 16 8" />
    </svg>
  )
}
