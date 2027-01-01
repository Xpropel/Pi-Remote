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
export * from "lucide-react"
export * from "./iconDefinitions"
export * from "./KitIcon"
