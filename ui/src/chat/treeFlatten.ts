/** Session tree flattening (pure function, no React dependency, easy to unit test). */

import { t } from "../i18n/index.ts"
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export type FlatNode = {
  id: string
  label: string
  depth: number
  current: boolean
  /** entry.type, used only for filtering */
  entryType: string
  /** Role of the lightweight entry; full entries fall back to message.role */
  role: string
  /** Node has its own non-undefined label (bookmark). An empty string still counts as bookmarked */
  bookmarked: boolean
  /** Lowercased concatenation of bookmark, preview, type, role, and id */
  search: string
}

export type TreeFilterMode = "default" | "no-tools" | "user-only" | "labeled-only" | "all"

/** Navigation mode: mirrors pi terminal /tree "Summarize branch?". Defaults to direct jump (terminal first option is also No summary). */
export type TreeJumpMode = "direct" | "summarize"
export const DEFAULT_TREE_JUMP_MODE: TreeJumpMode = "direct"
export const TREE_JUMP_MODES: readonly { id: TreeJumpMode; label: string }[] = [
  { id: "direct", label: t("Jump directly") },
  { id: "summarize", label: t("Jump and summarize") },
]

/** navigate_tree args: only include summarize:true when explicitly choosing "jump and summarize"; never fabricate upstream fields. */
export function treeJumpArgs(mode: TreeJumpMode, targetId: string): { targetId: string; summarize?: true } {
  return mode === "summarize" ? { targetId, summarize: true } : { targetId }
}

/** Bookkeeping/config entries hidden in the default view. usage is additionally hidden across all five modes. */
const DEFAULT_HIDDEN = new Set(["label", "context_edit", "custom", "model_change", "thinking_level_change", "session_info"])

function entryRole(entry: Record<string, unknown>): string {
  if (typeof entry.role === "string") return entry.role
  const message = isRecord(entry.message) ? entry.message : null
  return message && typeof message.role === "string" ? message.role : ""
}

function passesMode(node: FlatNode, mode: TreeFilterMode): boolean {
  // Hide usage in all five modes; do not even restore it when it is the current leaf
  if (node.entryType === "usage") return false
  if (mode === "all") return true
  if (mode === "user-only") return node.entryType === "message" && node.role === "user"
  if (mode === "labeled-only") return node.bookmarked
  if (DEFAULT_HIDDEN.has(node.entryType)) return false
  // No tools = also omit toolResult from default. Assistant messages with only tool calls remain
  if (mode === "no-tools" && node.entryType === "message" && node.role === "toolResult") return false
  return true
}

/** Filter over an already flattened tree. Preserves id, title, indent, and current without re-fetching from the host. */
export function filterTree(nodes: FlatNode[], mode: TreeFilterMode, query: string): FlatNode[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return nodes.filter((node) => {
    if (!passesMode(node, mode)) return false
    return words.every((word) => node.search.includes(word))
  })
}

/** Iterative flatten (formerly recursive): pi stores linear chats as deeply nested trees, which can overflow the stack on long sessions. */
export function flattenTree(value: unknown, leafId: string): FlatNode[] {
  const out: FlatNode[] = []
  const stack: { node: unknown; depth: number }[] = [{ node: value, depth: 0 }]
  while (stack.length) {
    const { node, depth } = stack.pop() as { node: unknown; depth: number }
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) stack.push({ node: node[i], depth })
      continue
    }
    if (!isRecord(node)) continue
    const entry = isRecord(node.entry) ? node.entry : null
    const id = entry && typeof entry.id === "string" ? entry.id : ""
    const label = String(node.label || (entry && (entry.preview || entry.type || entry.role)) || t("Node")).replace(/\s+/g, " ").trim().slice(0, 80)
    if (id) {
      const entryType = entry && typeof entry.type === "string" ? entry.type : ""
      const role = entry ? entryRole(entry) : ""
      const bookmark = typeof node.label === "string" ? node.label : ""
      const preview = entry && typeof entry.preview === "string" ? entry.preview : ""
      out.push({
        id,
        label: label || t("Node"),
        depth,
        current: id === leafId,
        entryType,
        role,
        bookmarked: node.label !== undefined,
        search: [bookmark, preview, entryType, role, id].join(" ").toLowerCase(),
      })
    }
    if (Array.isArray(node.children)) {
      // Only increase indent at branch points: pi nests linear messages deeply, so indenting by raw depth creates runaway stairs
      const childDepth = node.children.length > 1 ? depth + 1 : depth
      for (let i = node.children.length - 1; i >= 0; i -= 1) stack.push({ node: node.children[i], depth: childDepth })
    }
  }
  return out
}
