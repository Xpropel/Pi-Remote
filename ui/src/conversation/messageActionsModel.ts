/**
 * Pure model for message action rows: copy payload and available actions.
 * Only exposes real capabilities (copy / retry failed / open images); actions with no protocol or command backing
 * (delete, quote, read aloud, etc.) never appear here.
 */

export type CopyKind = "markdown" | "plain"
export type MessageActionKind = "copy" | "copy-plain" | "retry" | "open-image"

export type MessageBlockLike = {
  kind: string
  text?: string
}

export type MessageActionInput = {
  kind: "user" | "assistant"
  live?: boolean
  failed?: boolean
  canRetry?: boolean
  hasImages?: boolean
  hasPlainDifference?: boolean
  /** Hide fake copy buttons when an empty or image-only message has no copyable text. */
  hasContent?: boolean
}

/** Assistant copy payload is raw Markdown: concatenate text blocks in order separated by blank lines. */
export function assistantMarkdown(blocks: readonly MessageBlockLike[]): string {
  return blocks
    .filter((block) => block.kind === "text" && typeof block.text === "string" && block.text.trim().length > 0)
    .map((block) => block.text as string)
    .join("\n\n")
    .trim()
}

/**
 * Roughly downgrade Markdown to plain text (for copy-as-plain-text). Strips syntax without rewording;
 * removes ``` fences while keeping code, preserves link text and URL.
 */
export function markdownToPlainText(markdown: string): string {
  let text = markdown.replace(/\r\n?/g, "\n")
  text = text.replace(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm, "$1")
  text = text.replace(/^~~~[^\n]*\n([\s\S]*?)^~~~\s*$/gm, "$1")
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "")
  text = text.replace(/^\s{0,3}>\s?/gm, "")
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "")
  text = text.replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, "")
  text = text.replace(/`([^`\n]+)`/g, "$1")
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1")
  text = text.replace(/__([^_\n]+)__/g, "$1")
  text = text.replace(/~~([^~\n]+)~~/g, "$1")
  text = text.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
  text = text.replace(/[ \t]+\n/g, "\n")
  text = text.replace(/\n{3,}/g, "\n\n")
  return text.trim()
}

/** Message copy payload: user = raw text; assistant = text block Markdown / plain-text downgrade. */
export function messageCopyValues(kind: "user" | "assistant", content: string | readonly MessageBlockLike[]): {
  markdown: string
  plain: string
} {
  if (kind === "user") {
    const text = typeof content === "string" ? content : ""
    return { markdown: text, plain: text }
  }
  const markdown = typeof content === "string" ? content : assistantMarkdown(content)
  return { markdown, plain: markdownToPlainText(markdown) }
}

/**
 * Allowlist of available actions. Hidden while streaming; actions without error / image / plain-text difference
 * are omitted instead of reserving space or showing disabled placeholders.
 */
export function messageActionKinds(input: MessageActionInput): MessageActionKind[] {
  if (input.live) return []
  const actions: MessageActionKind[] = []
  if (input.hasContent !== false) actions.push("copy")
  if (input.kind === "assistant" && input.hasPlainDifference) actions.push("copy-plain")
  if (input.failed && input.canRetry) actions.push("retry")
  if (input.hasImages) actions.push("open-image")
  return actions
}
