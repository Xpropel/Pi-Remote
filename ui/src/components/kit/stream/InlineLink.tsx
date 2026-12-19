import type { ComponentPropsWithoutRef, MouseEvent } from "react"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"

export interface InlineLinkProps extends ComponentPropsWithoutRef<"a"> {
  /** Monospace blue link (#12 "/atlas/feedback/natural-language", #21 Files section paths) */
  mono?: boolean
  /** Statically reproduce hover state (underline, inferred) */
  forced?: Forced
}

/**
 * Blue inline text link in prose, no background (#7 "#89577", #9 Draft PR URL).
 * Clicks do not navigate in replica (specs/ch2 §4.4); href preserves semantics only.
 */
export function InlineLink({ mono, forced, href = "#", onClick, className, ...rest }: InlineLinkProps) {
  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    onClick?.(e)
  }
  return (
    <a
      href={href}
      onClick={handleClick}
      data-forced={forced}
      className={cn(
        "cursor-pointer text-(--cw-link) no-underline underline-offset-2 [overflow-wrap:anywhere] hover:underline data-[forced=hover]:underline",
        mono && "font-(family-name:--cw-font-mono) text-(length:--cw-text-code)",
        className,
      )}
      {...rest}
    />
  )
}
