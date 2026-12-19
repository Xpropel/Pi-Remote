import type { Item } from "../../../relay/transcript.ts"

/** User message resent by regenerate: empty text means image-only (extension rejects it; images are never resent) */
export interface PiRegenerateTarget {
  text: string
  images: number
}

/** Matches extension cmdRegenerate: last user message already delivered to pi; failed, sending, or queued messages do not count */
export function regenerateTargetOf(items: readonly Item[]): PiRegenerateTarget | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item.kind !== "user" || item.failed || item.queued || item.status === "sending" || item.status === "awaiting") continue
    return { text: item.text.trim(), images: item.images.length }
  }
  return null
}
