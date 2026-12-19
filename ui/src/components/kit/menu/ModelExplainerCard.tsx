import type { ComponentProps } from "react"
import { menuShadowClass, menuSurfaceClass } from "@/components/kit"
import { cn } from "@/lib/utils"

/** Explainer card content. Each array is one paragraph with fixed line breaks; blank line between paragraphs (#19) */
export interface ModelExplainer {
  /** Bold model name */
  title: string
  /** Tagline (immediately follows title, no blank line) */
  tagline: string[]
  /** Context window line */
  context?: string
  /** Orange cost warning (the only orange in the frame, run-brief item 2) */
  cost?: string[]
  /** Italic version line */
  version?: string[]
}

export interface ModelExplainerCardProps extends Omit<ComponentProps<"div">, "children"> {
  /** Card content (P3: no longer defaults to GPT-5.4 copy; caller must supply it) */
  explainer: ModelExplainer
}

function Lines({ lines }: { lines: string[] }) {
  return (
    <>
      {lines.map((line, i) => (
        <span key={i} className="block">
          {line}
        </span>
      ))}
    </>
  )
}

/**
 * Explainer card floating to the right of ModelMenu when hovering a model row (#19). Same white MenuSurface styling (radius, hairline border, soft shadow), all 13px left-aligned text:
 * bold name -> tagline -> (blank line) context window -> (blank line) orange cost warning -> (blank line) italic version line. Line height 17, one blank line between sections (measured).
 * Width is 248; text wraps normally so the
 * facts line stays fully visible (at most two lines) instead of being cut off.
 * Positioned by ModelMenu (5.3px right of menu, vertically centered on hovered row; flips to left when tight on space).
 */
export function ModelExplainerCard({ explainer, className, ...rest }: ModelExplainerCardProps) {
  const para = "mt-[17px]"
  return (
    <div
      role="tooltip"
      data-slot="model-explainer-card"
      className={cn(
        menuSurfaceClass,
        menuShadowClass("popover"),
        "w-[248px] px-[9.7px] pt-[8px] pb-[8px] text-(length:--cw-text-md) leading-[17px] whitespace-normal select-text",
        className,
      )}
      {...rest}
    >
      <span className="block font-(--cw-weight-semibold) text-(--cw-text)">{explainer.title}</span>
      <span className="block text-(--cw-text)">
        <Lines lines={explainer.tagline} />
      </span>
      {explainer.context && <span className={cn("block text-(--cw-text)", para)}>{explainer.context}</span>}
      {explainer.cost && (
        <span data-slot="model-explainer-cost" className={cn("block text-(--cw-orange)", para)}>
          <Lines lines={explainer.cost} />
        </span>
      )}
      {explainer.version && (
        <span className={cn("block text-(--cw-text) italic", para)}>
          <Lines lines={explainer.version} />
        </span>
      )}
    </div>
  )
}
