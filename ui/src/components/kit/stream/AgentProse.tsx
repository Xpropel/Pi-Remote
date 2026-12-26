import type { ComponentPropsWithoutRef } from "react"
import { cn } from "@/lib/utils"
import { STREAM_FG, STREAM_INSET, STREAM_TEXT } from "./styles"

/**
 * Prose typography rules, all wrapped in :where(root) for zero specificity so plain utility classes on children always win.
 * Values from specs/ch2 §0.4 (body 14/21, block gap 6, list indent 28, item gap 6, bullet center +17),
 * specs/ch1 #1 (h2 18/600, divider, ordered list markers right-aligned at text left edge -8), tokens.md (h3 15/600, Summary/Testing 14/600).
 * Heading rhythm: 16px above (new section), 4px below (stays bound to its own section rather than equidistant from the previous list).
 */
const PROSE = [
  // Nested blocks do not stack conversation column inset
  "[&>*]:[--stream-inset:0px]",
  // Inline: bold uses full-brightness --cw-text (body --cw-pi-stream-fg is dimmed a step in dark mode)
  "[:where(&)_:is(strong,b)]:font-(--cw-weight-semibold) [:where(&)_:is(strong,b)]:text-(--cw-text)",
  "[:where(&)_em]:italic",
  // Paragraphs and lists: block gap 6 (adjacent margins collapse)
  "[:where(&)_:is(p,ul,ol)]:my-(--cw-space-1-5)",
  // Headings
  "[:where(&)_:is(h2,h3,h4)]:font-(--cw-weight-semibold) [:where(&)_:is(h2,h3,h4)]:text-(--cw-text)",
  "[:where(&)_h2]:mt-(--cw-space-5) [:where(&)_h2]:mb-(--cw-space-1-5) [:where(&)_h2]:text-(length:--cw-text-xl) [:where(&)_h2]:leading-[1.5]",
  "[:where(&)_h3]:mt-(--cw-space-4) [:where(&)_h3]:mb-(--cw-space-1) [:where(&)_h3]:text-(length:--cw-text-lg)",
  "[:where(&)_h4]:mt-(--cw-space-4) [:where(&)_h4]:mb-(--cw-space-1) [:where(&)_h4]:text-(length:--cw-text-base)",
  // First block after a heading hugs the heading (specificity 0,0,2 overrides paragraph/list margin of 6 above)
  "[:where(&)_:is(h3,h4)+:is(p,ul,ol)]:mt-(--cw-space-1)",
  // Divider (#1: paragraph -> rule ~24, rule -> heading ~12)
  "[:where(&)_hr]:mt-(--cw-space-6) [:where(&)_hr]:mb-(--cw-space-3) [:where(&)_hr]:border-t [:where(&)_hr]:border-(--cw-divider)",
  // Lists
  "[:where(&)_:is(ul,ol)]:pl-[calc(var(--cw-space-6)_+_var(--cw-space-1))]",
  "[:where(&)_li]:relative [:where(&)_li+li]:mt-(--cw-space-1-5) [:where(&)_li_:is(ul,ol)]:mb-0",
  // Unordered: 4px solid dot centered at text left edge -11, aligned to first line
  "[:where(&)_ul>li]:before:absolute [:where(&)_ul>li]:before:left-[-13px] [:where(&)_ul>li]:before:top-[calc(var(--cw-leading-base)/2_-_1.5px)] [:where(&)_ul>li]:before:size-(--cw-space-1) [:where(&)_ul>li]:before:rounded-full [:where(&)_ul>li]:before:bg-current",
  // Ordered: marker right-aligned at text left edge -8 (gap reads --cw-prose-ol-gap, default --cw-space-2; #23 uses 4.8, kit-requests ch5 #14)
  // Counter(list-item) preserves Markdown start numbers. Reserve space in
  // digits and keep the period attached even inside overflow-wrap:anywhere.
  "[:where(&)_ol:has(>li:nth-child(10))]:pl-[calc(3ch_+_var(--cw-prose-ol-gap,var(--cw-space-2)))]",
  "[:where(&)_ol:is([start],:has(>li:nth-child(100)))]:pl-[calc(4ch_+_var(--cw-prose-ol-gap,var(--cw-space-2)))]",
  "[:where(&)_ol>li]:before:absolute [:where(&)_ol>li]:before:top-0 [:where(&)_ol>li]:before:whitespace-nowrap [:where(&)_ol>li]:before:right-[calc(100%_+_var(--cw-prose-ol-gap,var(--cw-space-2)))] [:where(&)_ol>li]:before:content-[counter(list-item)'.']",
  // Ordered list "heading items": <li data-marker="heading"> (bold, larger marker as in #12 "1. frontend/app/lib/...")
  "[:where(&)_ol>li[data-marker=heading]]:before:font-(--cw-weight-semibold) [:where(&)_ol>li[data-marker=heading]]:before:text-(length:--cw-text-lg)",
  // Chips inside headings scale with the heading (#1 "what `main` already follows")
  "[:where(&)_:is(h2,h3,h4)_[data-stream-chip]]:text-[0.9em]",
].join(" ")

export type AgentProseProps = ComponentPropsWithoutRef<"div">

/**
 * Agent reply prose: unboxed bare text using semantic tags:
 *   <AgentProse>
 *     <p>So the “platform move” did not die on <CodeChip>main</CodeChip>; it was <strong>rolled back once</strong>…</p>
 *     <hr />
 *     <h2>Why the first move “failed”</h2>
 *     <ol><li><strong>Risk / timing</strong> — …</li></ol>
 *     <h4>Testing</h4>
 *     <ul><li>✅ Pre-commit hook ran …</li></ul>
 *   </AgentProse>
 * Headings: h2 = 18/600 (#1), h3 = 15/600 ("Walkthrough"), h4 = 14/600 ("Summary"/"Testing").
 * Write ✅ / ⚠️ directly as system emoji (frames use Apple Color Emoji, not lucide).
 * The root is a plain block element so vertical margins of child blocks collapse with adjacent ReceiptLine, VideoCard, etc., matching frame rhythm.
 */
export function AgentProse({ className, ...rest }: AgentProseProps) {
  return <div className={cn(STREAM_TEXT, STREAM_INSET, STREAM_FG, "min-w-0", PROSE, className)} {...rest} />
}
