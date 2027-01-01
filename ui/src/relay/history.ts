import type { AgentMessage, Item } from "./transcript.ts"

/** The host counts visible messages, leaving hidden parent links and a
 * tool's result in the same page as its assistant call. */
export const HISTORY_PAGE_MESSAGES = 60

export function entryMessage(entry: unknown): AgentMessage | null {
  if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message" || !("message" in entry)) return null
  const message = entry.message
  if (!message || typeof message !== "object" || !("role" in message) || typeof message.role !== "string" ||
      !message.role || message.role === "system" ||
      (message.role === "custom" && "display" in message && message.display === false)) return null
  return message as AgentMessage
}

/** The host already projects summaries, custom entries and attachment
 * addresses into the same message format as a live snapshot. */
export function entriesToMessages(entries: readonly unknown[]): AgentMessage[] {
  const messages: AgentMessage[] = []
  for (const row of entries) {
    const message = entryMessage(row)
    if (message) messages.push(message)
  }
  return messages
}

export type Fingerprint = { kind: Item["kind"]; text: string }

/** Match the normalized prefix used by the Pi branch reader. Stop at 80
 * UTF-16 units instead of materializing every paragraph of a long reply. */
function prefix(parts: readonly string[]) {
  let value = ""
  for (const part of parts) {
    const words = /\S+/g
    let match: RegExpExecArray | null
    while ((match = words.exec(part))) {
      if (value) value += " "
      value += match[0].slice(0, 80 - value.length)
      if (value.length === 80) return value
    }
  }
  return value
}

export function itemFingerprint(item: Item): Fingerprint {
  if (item.kind === "assistant") {
    const texts: string[] = []
    const tools: string[] = []
    for (const block of item.blocks) {
      if (block.kind === "text") texts.push(block.text)
      else if (block.kind === "tool") tools.push(block.name)
    }
    // The separator belongs immediately after the last prose character,
    // including any whitespace at the end of a text block.
    const last = texts.pop() ?? ""
    texts.push(last + "\u0001" + tools.join(","))
    return { kind: item.kind, text: prefix(texts) }
  }
  return { kind: item.kind, text: prefix([item.kind === "bash" ? item.command : item.text]) }
}
