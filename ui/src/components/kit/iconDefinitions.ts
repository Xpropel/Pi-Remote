import { createLucideIcon, type LucideIcon, type LucideProps } from "lucide-react"
import type { ComponentType } from "react"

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

/**
 * Leading icon for New Agent / New Chat and the dark "Set up Agent Demos" pill: flat-top paper plane triangle
 * (inverted triangle + stroke from top-left to center). Source: zoomed #1 #2 #16 (specs/ch4/i16-pillicon.png); no lucide match.
 */
export const AgentPlaneIcon = createLucideIcon("AgentPlane", [
  ["path", { d: "M3 5h18l-9 15.5V11.5z", key: "agent-plane" }],
])
