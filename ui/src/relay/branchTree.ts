import type { TreeFilterMode } from "../chat/treeFlatten.ts"
import { t } from "../i18n/index.ts"
import { anchorHints, validBranchId } from "./branchPages.ts"
import { errorCode, RelayError } from "./devices.ts"
import type { Item } from "./transcript.ts"

export const TREE_PAGE_ROWS = 60
export const TREE_QUERY_MAX = 240

type Run = (command: string, params: Record<string, unknown>) => Promise<unknown>
type PagePosition = { offset: number; ifRevision: string }
export type TreeRead = {
  sessionId: string
  query: string
  mode: TreeFilterMode
  activeOnly?: boolean
  position?: PagePosition
  summary?: boolean
}
export type TreeRow = {
  id: string
  parentId: string | null
  entryType: string
  role?: string
  preview?: string
  label?: string
  depth: number
  onPath: boolean
}
export type TreePage = {
  sessionId: string
  revision: string
  leafId: string | null
  treeSize: number
  offset: number
  total: number
  rows: TreeRow[]
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const revision = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v)
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const text = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max
const invalid = () => new RelayError("invalid_response", t("Incomplete server response. Please try again."))
const changed = () => new RelayError("stale_cursor", t("The session changed. Review the latest version before continuing."))

export function treeError(error: unknown) {
  switch (errorCode(error)) {
    case "revision_conflict": case "stale_cursor": case "not_found": case "session_switched": return changed().message
    case "busy": return t("Wait for the current response to finish before branching")
    case "payload_too_large": return t("This message is too large to fork remotely. Open the session in Pi.")
    default: return null
  }
}

function rowOf(v: unknown): v is TreeRow {
  return record(v) && validBranchId(v.id) && (v.parentId === null || validBranchId(v.parentId)) && v.parentId !== v.id &&
    text(v.entryType, 64) && v.entryType !== "usage" && count(v.depth) && typeof v.onPath === "boolean" &&
    (v.role === undefined || text(v.role, 64)) && (v.preview === undefined || text(v.preview, 120)) &&
    (v.label === undefined || text(v.label, 256, 0))
}

/** Only one flat, immutable revision may be shown and acted on. The host
 * owns filtering and branch order, so a deep linear chat never becomes a
 * deeply nested browser object. */
export async function readTreePage(run: Run, input: TreeRead): Promise<TreePage> {
  const { sessionId, mode, position, activeOnly, summary, query } = input
  const limit = summary ? 1 : TREE_PAGE_ROWS
  if (!validBranchId(sessionId) || !text(query, TREE_QUERY_MAX, 0) || (activeOnly && mode !== "user-only") ||
      (position && (!count(position.offset) || !revision(position.ifRevision)))) throw changed()
  const raw = await run("get_tree", {
    view: "page", sessionId, mode, query, limit, ...(activeOnly && { activeOnly: true }), ...position,
  })
  if (!record(raw) || raw.view !== "page" || raw.sessionId !== sessionId || !revision(raw.revision) ||
      !(raw.leafId === null || validBranchId(raw.leafId)) || !count(raw.total) || !count(raw.offset) ||
      !count(raw.treeSize) || raw.total > raw.treeSize || raw.offset > raw.total ||
      !Array.isArray(raw.rows) || raw.rows.length !== Math.min(limit, raw.total - raw.offset)) throw invalid()
  if (position && (position.offset !== raw.offset || position.ifRevision !== raw.revision)) throw changed()
  const rows: TreeRow[] = []
  const ids = new Set<string>()
  for (const row of raw.rows) {
    if (!rowOf(row) || ids.has(row.id) ||
        (row.id === raw.leafId && !row.onPath) ||
        (mode === "user-only" && (row.entryType !== "message" || row.role !== "user")) ||
        (mode === "labeled-only" && row.label === undefined) || (activeOnly && !row.onPath)) throw invalid()
    rows.push(row)
    ids.add(row.id)
  }
  return { sessionId, revision: raw.revision, leafId: raw.leafId, treeSize: raw.treeSize, offset: raw.offset, total: raw.total, rows }
}

/** Resolve the reply itself rather than a user-text prefix or an index
 * counted from a moving tail. The second request is conditional on both
 * the captured editor selection and the exact branch revision. */
export async function forkAtReply(
  run: Run, sessionId: string, items: readonly Item[], key: string, active: () => boolean,
) {
  if (!active() || !validBranchId(sessionId)) throw changed()
  const index = items.findIndex(item => item.key === key)
  const reply = items[index]
  if (!reply || reply.kind !== "assistant" || reply.standaloneTool || reply.live || reply.truncated) throw changed()
  const head = anchorHints(items.slice(index, index + 10))
  const raw = await run("get_tree", { view: "turn", sessionId, head })
  if (!active()) return false
  if (!record(raw) || raw.view !== "turn" || raw.sessionId !== sessionId || !validBranchId(raw.entryId) ||
      !revision(raw.revision) || typeof raw.isLatest !== "boolean") throw invalid()
  const target = { sessionId, ifRevision: raw.revision }
  const result = raw.isLatest
    ? await run("clone", target)
    : await run("fork", { ...target, entryId: raw.entryId, position: "at" })
  if (record(result) && (result.selectionChanged === true || result.cancelled === true)) return false
  if (!record(result) || !validBranchId(result.sessionId) || result.sessionId === sessionId) {
    throw new RelayError("result_unknown", t("Check the session list before trying again. The computer may have already applied this change."))
  }
  return true
}
