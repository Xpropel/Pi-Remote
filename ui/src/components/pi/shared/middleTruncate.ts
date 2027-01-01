/**
 * Pure middle-truncation helpers (`Middle Truncation`) for paths, URLs, model IDs, and fingerprints.
 * Kept in a `.ts` module with zero React/JSX dependency so Node tests can import it directly.
 */

/**
 * Pure string middle-truncation helper preserving prefix + critical suffix/extension.
 */
export function middleTruncateText(text: string, maxChars = 32, tailChars?: number): string {
  const limit = Math.floor(maxChars)
  if (!text || text.length <= limit) return text
  if (!(limit > 0)) return ""
  // Never expand a whole long path to read a short head and tail. Each
  // Unicode code point needs at most two UTF-16 code units.
  const prefix = Array.from(text.slice(0, 2 * limit))
  if (text.length <= 2 * limit && prefix.length <= limit) return text
  if (limit === 1) return "…"
  const budget = limit - 1
  const minSide = Math.min(2, Math.floor(budget / 2))
  const preferred = tailChars != null && Number.isFinite(tailChars)
    ? Math.floor(tailChars) : Math.max(4, Math.min(Math.floor(budget * 0.44), 14))
  const tailLen = Math.max(1, minSide, Math.min(preferred, budget - minSide))
  const head = prefix.slice(0, budget - tailLen)
  const tail = Array.from(text.slice(-2 * tailLen)).slice(-tailLen)
  return head.join("") + "…" + tail.join("")
}

/**
 * Compute head/tail split for CSS flex-based middle truncation.
 * Keeps the critical suffix (filename / extension / version suffix) intact when containers shrink.
 */
export function splitMiddleTruncate(text: string, tailChars?: number, minSplitLength = 16): { head: string; tail: string } {
  if (!text || text.length < minSplitLength) return { head: text, tail: "" }
  let tailLen = tailChars
  if (tailLen == null) {
    const slashIdx = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"))
    if (slashIdx > 0 && text.length - slashIdx <= 22) {
      tailLen = Math.max(6, text.length - slashIdx)
    } else {
      const dashIdx = text.lastIndexOf("-")
      if (dashIdx > 4 && text.length - dashIdx <= 14) {
        tailLen = Math.max(6, text.length - dashIdx)
      } else {
        tailLen = Math.min(12, Math.max(6, Math.floor(text.length * 0.34)))
      }
    }
  }
  const safeTail = Math.max(1, Math.min(Math.floor(tailLen), text.length - 4))
  let boundary = text.length - safeTail
  const first = text.charCodeAt(boundary)
  if (first >= 0xdc00 && first <= 0xdfff) boundary--
  return { head: text.slice(0, boundary), tail: text.slice(boundary) }
}
