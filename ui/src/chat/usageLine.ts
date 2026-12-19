import type { Block } from "@/relay/transcript"

/** Minimal shape needed for the check; both React components and unit tests can pass Item directly. */
type UsageItem = { blocks: readonly (Block | null | undefined)[]; live?: boolean }

/**
 * Show the token usage line only when the last effective content block of an assistant reply is text.
 *
 * pi emits a separate assistant message after each tool step, and those intermediate messages also carry usage;
 * rendering every one would show usage after tool cards and again after the final answer.
 * Walk backwards skipping empty thinking / empty text to find the first effective block:
 *   - text     -> final answer, show;
 *   - tool     -> tool-call segment (may follow text), hide;
 *   - thinking (non-empty) -> no final text to display, hide.
 * Streaming live messages never show it; evaluate the same rule once finalized.
 */
export function shouldShowUsage(item: UsageItem): boolean {
  if (item.live) return false
  for (let i = item.blocks.length - 1; i >= 0; i -= 1) {
    const block = item.blocks[i]
    if (!block) continue
    if (block.kind === "text") return block.text.trim().length > 0
    if (block.kind === "thinking") {
      if (block.text.trim()) return false
      continue
    }
    return false
  }
  return false
}
