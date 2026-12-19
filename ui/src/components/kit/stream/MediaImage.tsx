import type { ComponentPropsWithoutRef } from "react"
import { cn } from "@/lib/utils"
import { STREAM_CARD_GAP, STREAM_INSET } from "./styles"

export interface MediaImageProps extends ComponentPropsWithoutRef<"div"> {
  /**
   * Placeholder content. screenshot = light web UI + dark bottom dock (#14 #25 #26 #27 demo screenshots, specs/ch5 §3.3 C);
   * plain = flat light gray block. Omitted when children are passed.
   */
  placeholder?: "screenshot" | "plain"
}

/**
 * Inline screenshot inside a reply: rounded corners + 1px dark border. Default aspect ratio 16:10; override with className (aspect-auto + height) or style.
 * Always uses neutral placeholders (plan decision 9), never bitmaps.
 */
export function MediaImage({ placeholder = "screenshot", className, children, ...rest }: MediaImageProps) {
  return (
    <div
      className={cn(
        STREAM_INSET,
        STREAM_CARD_GAP,
        "relative aspect-[16/10] overflow-hidden rounded-(--cw-radius-card) border border-(--cw-text-2) bg-(--cw-bg)",
        className,
      )}
      {...rest}
    >
      {children ?? (placeholder === "screenshot" ? <ScreenshotPlaceholder /> : <div data-cw-placeholder="media" className="absolute inset-0 bg-(--cw-sidebar-bg)" />)}
    </div>
  )
}

function ScreenshotPlaceholder() {
  return (
    <div data-cw-placeholder="media" className="absolute inset-0 flex flex-col">
      {/* Light web page: light gray side nav + white cards in center */}
      <div className="flex min-h-0 flex-1">
        <div className="w-[18%] space-y-[5%] border-r border-(--cw-divider) bg-(--cw-sidebar-bg) p-[2.5%]">
          <div className="h-[3%] min-h-1 w-4/5 rounded-full bg-(--cw-border)" />
          <div className="h-[3%] min-h-1 w-3/5 rounded-full bg-(--cw-border)" />
          <div className="h-[3%] min-h-1 w-2/3 rounded-full bg-(--cw-border)" />
          <div className="h-[3%] min-h-1 w-1/2 rounded-full bg-(--cw-border)" />
        </div>
        <div className="flex flex-1 flex-col gap-[4%] p-[4%]">
          <div className="h-[6%] min-h-1 w-2/5 rounded-full bg-(--cw-divider)" />
          <div className="flex-1 rounded-(--cw-radius-xs) border border-(--cw-divider) bg-(--cw-surface)" />
          <div className="flex-1 rounded-(--cw-radius-xs) border border-(--cw-divider) bg-(--cw-surface)" />
          <div className="flex-[0.6] rounded-(--cw-radius-xs) border border-(--cw-divider) bg-(--cw-surface)" />
        </div>
      </div>
      {/* Dark bottom desktop bar + 3 centered dock squares */}
      <div className="flex h-[7%] min-h-2 items-center justify-center gap-[0.8%] bg-linear-to-r from-(--cw-primary) to-(--cw-text-2)">
        <span className="aspect-square h-[55%] rounded-[2px] bg-(--cw-text-3)" />
        <span className="aspect-square h-[55%] rounded-[2px] bg-(--cw-text-4)" />
        <span className="aspect-square h-[55%] rounded-[2px] bg-(--cw-text-3)" />
      </div>
    </div>
  )
}
