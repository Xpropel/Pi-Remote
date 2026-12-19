import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export type KbdHintSize = "xs" | "sm" | "md"
export type KbdHintTone = "faint" | "muted"

export interface KbdHintProps extends ComponentProps<"span"> {
  /** Raw shortcut text without spaces between characters: '⌘N', '⌘D', '⇧⌘E', '⇧Tab'. Or pass children directly. */
  keys?: string
  /**
   * Font size: xs 11px (sidebar New Agent ⌘N, #1), sm 12px (menu row trailing ⌘D / ⇧⌘E, #5),
   * md 13px (suggestion pill ⇧Tab, #16 #17). Inherits the row font size when omitted.
   */
  size?: KbdHintSize
  /** faint = --cw-text-4 (sidebar, pill; default); muted = --cw-text-3 (menu row trailing shortcut) */
  tone?: KbdHintTone
}

const SIZE: Record<KbdHintSize, string> = {
  xs: "text-(length:--cw-text-xs)",
  sm: "text-(length:--cw-text-sm)",
  md: "text-(length:--cw-text-md)",
}

/** Muted shortcut text using SF Pro's built-in ⌘ ⇧ glyphs without keycaps (keycaps are KeycapGroup in ch1). */
export function KbdHint({ keys, size, tone = "faint", className, children, ...rest }: KbdHintProps) {
  return (
    <span
      data-slot="kbd-hint"
      className={cn(
        "inline-flex shrink-0 items-center font-normal whitespace-nowrap",
        tone === "faint" ? "text-(--cw-text-4)" : "text-(--cw-text-3)",
        size && SIZE[size],
        className,
      )}
      {...rest}
    >
      {children ?? keys}
    </span>
  )
}
