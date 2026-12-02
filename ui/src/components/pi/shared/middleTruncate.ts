/**
 * Pure middle-truncation helpers (`Middle Truncation`) for paths, URLs, model IDs, and fingerprints.
 * Kept in a `.ts` module with zero React/JSX dependency so Node tests can import it directly.
 */

/**
 * Pure string middle-truncation helper preserving prefix + critical suffix/extension.
 */
export function middleTruncateText(text: string, maxChars = 32, tailChars?: number): string {
  if (!text) return ""
  const chars = [...text]
  if (chars.length <= maxChars || maxChars < 5) return text
  const budget = maxChars - 1
  const tailLen =
    tailChars != null
      ? Math.max(2, Math.min(tailChars, budget - 2))
      : Math.max(4, Math.min(Math.floor(budget * 0.44), 14))
  const headLen = Math.max(2, budget - tailLen)
  return `${chars.slice(0, headLen).join("")}…${chars.slice(chars.length - tailLen).join("")}`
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
  const safeTail = Math.max(1, Math.min(tailLen, text.length - 4))
  return {
    head: text.slice(0, text.length - safeTail),
    tail: text.slice(text.length - safeTail),
  }
}
