/**
 * Prompt history for the desktop composer. Derived solely from user messages in the transcript; never written to localStorage.
 *
 * Collect in order: plain object, kind === "user", string text. Drop strings that are empty after trim.
 * Drop if identical to the last kept entry; keep earlier duplicates. Preserve casing and internal whitespace.
 * When more than 100 entries remain, keep only the last 100 and reverse so index 0 is the newest.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function promptHistoryFromItems(items: unknown): string[] {
  if (!Array.isArray(items)) return []
  const kept: string[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!isPlainObject(item)) continue
    if (item.kind !== "user" || typeof item.text !== "string") continue
    const text = item.text.trim()
    if (!text) continue
    if (kept.length > 0 && kept[kept.length - 1] === text) continue
    kept.push(text)
  }
  const start = kept.length > 100 ? kept.length - 100 : 0
  const newestFirst: string[] = []
  for (let i = kept.length - 1; i >= start; i -= 1) newestFirst.push(kept[i])
  return newestFirst
}

export type RecallStep = { index: number; savedDraft: string | null; text: string }

/** `older` steps back (index + 1); `newer` steps forward (index - 1). -1 is the draft before entering history. */
export function recallPrompt(history: unknown, index: unknown, savedDraft: unknown, current: unknown, direction: unknown): RecallStep | null {
  const list = Array.isArray(history) ? history : []
  if (list.length === 0 || (direction !== "older" && direction !== "newer")) return null
  const at = typeof index === "number" && Number.isInteger(index) ? index : -1
  const next = direction === "older" ? at + 1 : at - 1
  if (next < -1 || next >= list.length) return null
  if (next === -1) {
    return { index: -1, savedDraft: null, text: typeof savedDraft === "string" ? savedDraft : "" }
  }
  const raw = list[next]
  const text = typeof raw === "string" ? raw : ""
  const draft = at === -1 ? (typeof current === "string" ? current : null) : (typeof savedDraft === "string" ? savedDraft : null)
  return { index: next, savedDraft: draft, text }
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isBrowsing(browsing: unknown): boolean {
  return browsing === true
}

export function shouldRecallOlder(browsing: unknown, value: unknown, selectionStart: unknown, selectionEnd: unknown): boolean {
  const text = asText(value)
  const single = !text.includes("\n")
  const looking = isBrowsing(browsing)
  if (!finiteNumber(selectionStart) || !finiteNumber(selectionEnd)) return looking && single
  if (looking && single) return true
  return selectionStart === 0 && selectionEnd === 0
}

export function shouldRecallNewer(browsing: unknown, value: unknown, selectionStart: unknown, selectionEnd: unknown): boolean {
  const text = asText(value)
  const single = !text.includes("\n")
  const looking = isBrowsing(browsing)
  if (!looking) return false
  if (!finiteNumber(selectionStart) || !finiteNumber(selectionEnd)) return single
  if (single) return true
  return selectionStart === text.length && selectionEnd === text.length
}
