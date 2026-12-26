import { plainTableRows, replySections, REPLY_SECTION_THRESHOLD } from "@/components/pi/conversation/replySections"

// Long replies already defer individual Markdown sections. Keep short text,
// code controls, file citations and links immediately available to the keyboard.
export function canDeferReply(text: string) {
  return text.length >= 512 && text.length <= REPLY_SECTION_THRESHOLD && text.includes("\n") &&
    !/[\x60<@/\\]|\[|\.[a-z]|^ {0,3}~{3,}|^(?: {4}|\t)/im.test(text)
}

// A network fragment can stop in any cell. Keep the existing native table
// mounted by filling only its missing empty cells for display. The stored
// stream and committed answer always keep the exact original Markdown.
export function liveTableText(text: string) {
  const start = text.lastIndexOf("\n") + 1
  if (!start || text[start] !== "|") return text
  const tail = replySections(text).at(-1)!
  if (tail[0] !== "|") return text
  const prefix = tail.slice(0, tail.lastIndexOf("\n") + 1)
  const rows = plainTableRows(prefix)
  if (!rows) return text
  const pipes = rows[0].split("|").length - 1
  const line = text.slice(start)
  const missing = pipes - (line.split("|", pipes + 2).length - 1)
  if (missing <= 0) return text
  if (/^[| \t]+$/.test(line)) return text.slice(0, start)
  const end = "|".repeat(missing)
  // Escapes, inline markup and other non-plain cells need the full parser.
  return plainTableRows(tail + end) ? text + end : text
}
