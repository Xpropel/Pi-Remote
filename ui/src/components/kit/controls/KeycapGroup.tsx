import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

export interface KeycapGroupProps extends ComponentProps<"span"> {
  /** One character per keycap in visual order: "⇧ ⌘ N" -> ["⇧", "⌘", "N"] (#4 source image shows three caps; follow the image over body text ⌘N) */
  keys: string[]
}

/**
 * Square keycap group (ch1-specific; #4 docsA-agentswindow-1 Actions panel row end).
 * Geometry (specs/ch1 §1.11, s 1.15): 17x17 each, radius 4, fill --cw-kbd-bg, 11px centered text, 3px gap.
 * Display only, binds no shortcuts; single-key muted shortcut text uses kit KbdHint without keycaps.
 */
export function KeycapGroup({ keys, className, ...rest }: KeycapGroupProps) {
  return (
    <span
      data-slot="keycap-group"
      aria-label={keys.join(" ")}
      className={cn("inline-flex shrink-0 items-center gap-[3px]", className)}
      {...rest}
    >
      {keys.map((key, i) => (
        <kbd
          key={`${key}-${i}`}
          aria-hidden
          className="inline-flex size-[17px] items-center justify-center rounded-[4px] bg-(--cw-kbd-bg) font-(family-name:--cw-font-sans) text-[11px] leading-none font-normal text-(--cw-text-2)"
        >
          {key}
        </kbd>
      ))}
    </span>
  )
}
