import { redactDiagnosticText } from "../relay/diagnosticText.ts"

/** Copy text extractor for session tree entries. Does not mutate input; excludes previews, bookmarks, and tool arguments. */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Keep strings intact; for arrays, concatenate text blocks in order. Thinking blocks and tool calls lack type=text and are skipped naturally. */
function extractText(content: unknown): string | null | undefined {
  if (typeof content === "string") return content
  if (content === null || content === undefined) return content
  if (!Array.isArray(content)) return ""
  let result = ""
  for (const block of content) {
    if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") continue
    result += block.text
  }
  return result
}

function kept(text: unknown): string | null {
  if (typeof text !== "string") return null
  return text.trim() ? text : null
}

/**
 * Extract only when the object has its own content key. If the result is "", null, or undefined, role is assistant, and errorMessage is a string, fall back to errorMessage.
 * Do not use errorMessage when the content key is absent.
 */
function contentCopy(host: Record<string, unknown>): string | null {
  if (!Object.hasOwn(host, "content")) return null
  let text: unknown = extractText(host.content)
  if ((text === "" || text === null || text === undefined) && host.role === "assistant" && typeof host.errorMessage === "string") {
    text = redactDiagnosticText(host.errorMessage)
  }
  return kept(text)
}

export function entryCopyText(entry: unknown): string | null {
  if (!isPlainObject(entry)) return null
  if (entry.type === "message") {
    const message = entry.message
    if (!isPlainObject(message)) return null
    if (message.role === "bashExecution") {
      return typeof message.command === "string" ? kept(message.command) : null
    }
    return contentCopy(message)
  }
  if (entry.type === "custom_message") return contentCopy(entry)
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return typeof entry.summary === "string" ? kept(entry.summary) : null
  }
  return null
}
