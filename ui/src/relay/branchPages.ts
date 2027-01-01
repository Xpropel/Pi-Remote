import { RelayError } from "./devices.ts"
import { HISTORY_PAGE_MESSAGES, entryMessage, itemFingerprint, type Fingerprint } from "./history.ts"
import { emptyTranscript, historyDroppedOf, reduceTranscript, type AgentMessage, type Item } from "./transcript.ts"
import { t } from "../i18n/index.ts"

export const validBranchId = (value: unknown): value is string => typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(value)
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value)
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
export const branchChanged = () => new RelayError("stale_cursor", t("Earlier messages no longer match this session. Refresh the session to continue."))

/** A single visible item can account for many actual entries. Keep the
 * first edge and the end of its linked metadata and results. */
export type BranchAddress = { id: string; parentId: string | null; last: string }
export type BranchDirection = "history" | "newer"
export type HistoryRead = {
  view: BranchDirection
  items: readonly Item[]
  edge?: BranchAddress
  branchRevision?: string
}
export type HistoryPage = {
  view: BranchDirection
  branchRevision: string
  reached: boolean
  entries: BranchAddress[]
  messages: AgentMessage[]
  continuation: AgentMessage[]
  continuedThrough?: string
  boundary?: { id: string; parentId: string | null }
}
export type ReadHistory = (request: HistoryRead) => Promise<HistoryPage>

function unsettled(item: Item) {
  return (item.kind === "assistant" && item.live) || (item.kind === "user" &&
    (item.echo !== undefined || item.queued || item.failed || item.status === "sending" || item.status === "awaiting"))
}

/** Repeated prompts and replies can have identical text. Include the Pi
 * timestamp when available, but never invent one for an undated item. */
export function anchorHints(items: readonly Item[], tail = false) {
  const hints: Array<Fingerprint & { timestamp?: number }> = []
  for (let i = 0; i < items.length && hints.length < 10; i++) {
    const item = items[tail ? items.length - 1 - i : i]
    if (unsettled(item)) break
    if (item.kind === "assistant" && item.standaloneTool) continue
    const hint = itemFingerprint(item)
    const timestamp = item.timestamp
    hints.push(typeof timestamp === "number" && Number.isSafeInteger(timestamp) && timestamp > 0 ? { ...hint, timestamp } : hint)
  }
  if (!hints.length) throw branchChanged()
  return tail ? hints.reverse() : hints
}

/** Validate every link, including hidden metadata, before exposing even
 * one item. The anchor is exclusive in either direction. */
export function parseBranchPage(raw: unknown, sessionId: string, input: Pick<HistoryRead, "view" | "edge" | "branchRevision">): HistoryPage {
  const { view, edge, branchRevision } = input
  const forward = view === "newer"
  if (!record(raw) || raw.view !== view || raw.sessionId !== sessionId || !revision(raw.branchRevision) ||
      (branchRevision !== undefined && raw.branchRevision !== branchRevision) || (edge && !branchRevision) ||
      !Array.isArray(raw.entries) || raw.entries.length > 65535) throw branchChanged()
  const anchor = forward ? raw.afterEntryId : raw.beforeEntryId
  const far = forward ? raw.newestEntryId : raw.oldestEntryId
  const reached = forward ? raw.reachedLeaf : raw.reachedRoot
  if (!validBranchId(anchor) || typeof reached !== "boolean" || raw.limited !== !reached ||
      (edge && anchor !== (forward ? edge.last : edge.id))) throw branchChanged()
  if (forward) {
    if (!validBranchId(raw.leafId)) throw branchChanged()
  } else if ((raw.anchorParentId !== null && !validBranchId(raw.anchorParentId)) || raw.anchorParentId === anchor ||
      (edge && raw.anchorParentId !== edge.parentId)) throw branchChanged()
  const page: HistoryPage = {
    view, branchRevision: raw.branchRevision, reached, entries: [], messages: [], continuation: [],
  }
  if (!forward && !edge) {
    page.boundary = { id: anchor, parentId: raw.anchorParentId as string | null }
  }
  if (!raw.entries.length) {
    if (!reached || far !== null || (forward && anchor !== raw.leafId)) throw branchChanged()
    return page
  }
  const ids = new Set([anchor])
  let previous: string | null = forward ? anchor : null
  for (const entry of raw.entries) {
    if (!record(entry) || !validBranchId(entry.id) || ids.has(entry.id) ||
        (entry.parentId !== null && !validBranchId(entry.parentId))) throw branchChanged()
    if (previous ? entry.parentId !== previous : entry.id !== far) throw branchChanged()
    ids.add(entry.id)
    previous = entry.id
    const meta = entry.type === "meta"
    const message = meta ? null : entryMessage(entry)
    if (meta ? Object.keys(entry).some(field => !["type", "id", "parentId"].includes(field)) : !message) throw branchChanged()
    if (message && message.role !== "toolResult") {
      if (page.entries.length >= HISTORY_PAGE_MESSAGES) throw branchChanged()
      page.entries.push({ id: entry.id, parentId: entry.parentId, last: entry.id })
    }
    const owner = page.entries.at(-1)
    if (owner) {
      owner.last = entry.id
      if (message) page.messages.push(message)
    } else {
      // A tool may have completed since the last page was read.
      if (!forward || !edge) throw branchChanged()
      page.continuedThrough = entry.id
      if (message) page.continuation.push(message)
    }
  }
  if (forward) {
    if (previous !== far || reached !== (raw.leafId === far)) throw branchChanged()
  } else {
    const first = page.entries[0]
    if (!first || previous !== raw.anchorParentId ||
        (first.parentId ? ids.has(first.parentId) : !reached)) throw branchChanged()
  }
  return page
}

export async function readBranchPage(
  sessionId: string,
  input: HistoryRead,
  run: (command: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<HistoryPage> {
  const { view, items, edge, branchRevision } = input
  if (!validBranchId(sessionId) || (branchRevision !== undefined && !revision(branchRevision)) ||
      (edge && (!validBranchId(edge.id) || !validBranchId(edge.last) || !branchRevision))) throw branchChanged()
  const position = view === "history"
    ? edge ? { beforeEntryId: edge.id } : { head: anchorHints(items) }
    : edge ? { afterEntryId: edge.last } : { tail: anchorHints(items, true) }
  const raw = await run("get_entries", {
    view, sessionId, limit: HISTORY_PAGE_MESSAGES, ...position, ...(branchRevision && { branchRevision }),
  })
  return parseBranchPage(raw, sessionId, input)
}

/** Project one page without mutating the current streaming transcript.
 * Give it a distinct key space so previous and recent turns can overlap. */
export function branchItems(page: HistoryPage) {
  const projected = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: page.messages })
  if (historyDroppedOf(projected)) throw new RelayError("payload_too_large", t("This change is too large."))
  if (projected.liveKey || projected.items.length !== page.entries.length) throw branchChanged()
  return projected.items.map((item, index) => ({ ...item, key: "entry:" + page.entries[index].id }))
}
