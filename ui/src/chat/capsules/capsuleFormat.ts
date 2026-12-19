/** Shared formatting helpers for the capsule layer: pure functions with no React / DOM dependency, safe to import directly in Node tests. */

/** Row-level elapsed timer: matches PromptWaiting (m:ss; h:mm:ss when >= 1h). */
export function formatCapsuleElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (value: number) => String(value).padStart(2, "0")
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

/** Compact narrow-screen count: capped at 99+ when two capsules coexist below 380px; a single capsule always shows the full text. */
export function compactCapsuleCount(count: number): string {
  const safe = Math.max(0, Math.floor(count))
  return safe > 99 ? "99+" : String(safe)
}

/** English singular/plural: 1 terminal / 2 terminals. */
export function terminalWord(count: number): string {
  return count === 1 ? "terminal" : "terminals"
}

/**
 * Middle-ellipsis for the first line of a command: keeps head and tail to bound width; the full text remains in title / expanded view.
 * Only truncates when the first line exceeds max; otherwise returns as-is.
 */
export function middleEllipsis(value: string, max = 72): string {
  const text = value.replace(/\s+/g, " ").trim()
  if (text.length <= max) return text
  if (max <= 1) return "…"
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}

/** Extra line count for a command: number of lines after the first. */
export function extraCommandLines(command: string): number {
  if (!command) return 0
  const lines = command.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")
  return Math.max(0, lines.length - 1)
}
