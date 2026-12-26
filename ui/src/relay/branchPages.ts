import { RelayError } from "./devices.ts"
import { HISTORY_PAGE_MESSAGES, entryMessage, itemFingerprint, type Fingerprint } from "./history.ts"
import type { AgentMessage, Item } from "./transcript.ts"
import { t } from "../i18n/index.ts"

const validId = (value: unknown): value is string => typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(value)
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
const invalid = () => new RelayError("stale_cursor", t("Earlier messages no longer match this session. Refresh the session to continue."))

export type HistoryCursor = { entryId: string; parentId: string | null }

/** Repeated prompts and replies can have identical text. Include the Pi
 * timestamp when available, but never invent one for an undated item. */
export function anchorHints(items: readonly Item[]) {
  const head: Array<Fingerprint & { timestamp?: number }> = []
  for (const item of items) {
    if (head.length >= 10 || (item.kind === "assistant" && item.live) || (item.kind === "user" && item.echo !== undefined)) break
    if (item.kind === "assistant" && item.standaloneTool) continue
    const hint = itemFingerprint(item)
    const timestamp = item.timestamp
    head.push(typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp > 0 ? { ...hint, timestamp } : hint)
  }
  if (!head.length) throw invalid()
  return head
}

/** Verify the exclusive anchor and the whole parent chain before exposing
 * even one message. Hidden metadata participates only in the continuity
 * check and never enters the transcript or a client cache. */
export function parseBranchPage(raw: unknown, sessionId: string, cursor: HistoryCursor | null) {
  if (!record(raw) || raw.view !== "history" || raw.sessionId !== sessionId ||
      !validId(raw.beforeEntryId) || !Array.isArray(raw.entries) || raw.entries.length > 65535 ||
      typeof raw.reachedRoot !== "boolean" ||
      raw.limited !== !raw.reachedRoot || raw.anchorParentId === raw.beforeEntryId ||
      (raw.anchorParentId !== null && !validId(raw.anchorParentId))) throw invalid()
  if (cursor && (raw.beforeEntryId !== cursor.entryId || raw.anchorParentId !== cursor.parentId)) throw invalid()
  const messages: AgentMessage[] = []
  if (!raw.entries.length) {
    if (!raw.reachedRoot || raw.oldestEntryId !== null) throw invalid()
    return { messages, cursor: null }
  }
  const ids = new Set([raw.beforeEntryId])
  let previous: string | null = null
  let before: HistoryCursor | null = null
  let visible = 0
  for (const entry of raw.entries) {
    if (!record(entry) || !validId(entry.id) || ids.has(entry.id) || (entry.parentId !== null && !validId(entry.parentId))) throw invalid()
    if (previous ? entry.parentId !== previous : entry.id !== raw.oldestEntryId) throw invalid()
    if (!before) before = { entryId: entry.id, parentId: entry.parentId }
    ids.add(entry.id)
    previous = entry.id
    if (entry.type === "meta") {
      if (!visible || Object.keys(entry).some(field => !["type", "id", "parentId"].includes(field))) throw invalid()
      continue
    }
    const item = entryMessage(entry)
    if (!item) throw invalid()
    if (item.role !== "toolResult") visible++
    if (!visible || visible > HISTORY_PAGE_MESSAGES) throw invalid()
    messages.push(item)
  }
  if (!before || previous !== raw.anchorParentId || (before.parentId ? ids.has(before.parentId) : !raw.reachedRoot)) throw invalid()
  return { messages, cursor: raw.reachedRoot ? null : before }
}

export async function readBranchPage(
  sessionId: string,
  items: readonly Item[],
  cursor: HistoryCursor | null,
  run: (command: string, args: Record<string, unknown>) => Promise<unknown>,
) {
  if (!validId(sessionId) || (cursor && !validId(cursor.entryId))) throw invalid()
  const params = cursor ? { beforeEntryId: cursor.entryId } : { head: anchorHints(items) }
  const raw = await run("get_entries", { view: "history", sessionId, limit: HISTORY_PAGE_MESSAGES, ...params })
  return parseBranchPage(raw, sessionId, cursor)
}
