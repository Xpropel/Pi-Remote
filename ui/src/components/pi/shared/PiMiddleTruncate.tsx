import { cn } from "@/lib/utils"
import { middleTruncateText, splitMiddleTruncate } from "./middleTruncate"

export { middleTruncateText, splitMiddleTruncate }

export interface PiMiddleTruncateProps {
  /** Full string (file path, model id, command, session id). */
  text: string
  /** Optional hard max character budget (uses `middleTruncateText` when supplied). */
  maxChars?: number
  /**
   * Number of trailing characters to keep pinned on the right so extensions,
   * filenames, or model version suffixes (e.g. `-4-6`, `.tsx`, `App.app`) never vanish.
   * When omitted, auto-picks the tail after the last `/` or `-` (clamped 6..18 chars).
   */
  tailChars?: number
  /** Minimum total length before splitting into head + tail. Defaults to 16. */
  minSplitLength?: number
  /** Render in monospace (`font-mono`) for origins, file paths, and IDs. */
  mono?: boolean
  className?: string
  title?: string
}

/**
 * Pure CSS flex-based Middle Truncation atom (`PiMiddleTruncate`).
 * Zero ResizeObserver overhead: the leading span truncates with native CSS ellipsis
 * while the trailing span stays shrink-0 so file extensions and model suffixes remain visible.
 */
export function PiMiddleTruncate({
  text,
  maxChars,
  tailChars,
  minSplitLength = 16,
  mono = false,
  className,
  title,
}: PiMiddleTruncateProps) {
  if (typeof maxChars === "number" && maxChars > 0) {
    return (
      <span
        data-pi-middle-truncate=""
        title={title ?? text}
        className={cn("inline-block min-w-0 truncate", mono && "font-mono", className)}
      >
        {middleTruncateText(text, maxChars, tailChars)}
      </span>
    )
  }
  const { head, tail } = splitMiddleTruncate(text, tailChars, minSplitLength)
  if (!tail) {
    return (
      <span
        data-pi-middle-truncate=""
        title={title ?? text}
        className={cn("inline-block min-w-0 truncate", mono && "font-mono", className)}
      >
        {text}
      </span>
    )
  }
  return (
    <span
      data-pi-middle-truncate=""
      title={title ?? text}
      className={cn("inline-flex min-w-0 max-w-full items-baseline", mono && "font-mono", className)}
    >
      <span className="min-w-0 truncate">{head}</span>
      <span className="shrink-0 whitespace-pre">{tail}</span>
    </span>
  )
}
