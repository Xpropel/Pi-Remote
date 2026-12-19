/**
 * Pure logic for P3-4 @-mentions (path reference injection) + FileViewer view history.
 *
 * Finalized boundary (ROUND2-PLAN R2-3 / §4-D3 empirical result, 2026-10-22):
 *  - pi v1.3.0 does not expand `@path` inside message bodies -- expansion only runs on CLI positional
 *    args at startup (processFileArguments); text delivered via extension sendUserMessage treats `@path`
 *    as plain text. Verified: sending an inline @file with `pi -p` keeps the raw reference in the saved
 *    session file with zero file contents included.
 *  - So our format does not rely on expansion: on send, append standalone `@<path>` reference lines
 *    after the body (pi editor convention), and let the model read the path itself.
 *  - Display rule: chips and copy must only say "reference", never "attachment" -- file contents are
 *    not uploaded; implying otherwise misrepresents a plain path reference as a real attachment.
 *
 * Candidates come only from this session: file paths seen in transcript tool args + files successfully
 * read in FileViewer (recorded via noteViewedFile below). Never scan directories or fabricate
 * full-disk file lists (zero protocol in phase 1; list_files in phase 2 was dropped as planned).
 */
import type { Item } from "../../relay/transcript"

/** A pending reference chip: path is the raw text written into the reference line; label is the filename. */
export type MentionFile = { path: string; label: string }

/** Max pending references on the input bar (same order of magnitude as MAX_PENDING_IMAGES). */
export const MAX_PENDING_FILES = 10
/** Max candidates shown in the dropdown at once. */
export const MENTION_MENU_LIMIT = 8
/** Retention limit for FileViewer view history (most recent first). */
const VIEWED_FILES_MAX = 20

/** Filename segment of a path (handles Windows separators); falls back to raw string if unavailable. */
export function mentionLabel(path: string): string {
  const clean = path.trim()
  const parts = clean.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || clean
}

export type MentionTrigger = {
  /** Index of `@` in text; selecting a candidate deletes [start, cursor). */
  start: number
  /** Query between `@` and cursor (no `@`, no whitespace). */
  query: string
}

/**
 * Parse an unclosed `@token` before the cursor: search backwards for the nearest `@` with no
 * whitespace between it and the cursor (whitespace means the token is closed). The preceding char
 * decides whether to trigger: line start, whitespace, or non-ASCII (CJK prose often attaches @
 * directly after a character without spaces) all count as word boundaries; ASCII letters/digits
 * immediately before `@` are treated as email-like text and do not trigger.
 * Typing just `@` (empty query) is also a valid trigger (lists all candidates).
 */
export function parseMentionTrigger(text: string, cursor: number): MentionTrigger | null {
  const end = Math.max(0, Math.min(cursor, text.length))
  const upto = text.slice(0, end)
  const at = upto.lastIndexOf("@")
  if (at < 0) return null
  const query = upto.slice(at + 1)
  if (/\s/.test(query)) return null
  if (at > 0) {
    const prev = upto[at - 1]
    if (!/\s/.test(prev) && prev.charCodeAt(0) < 128) return null
  }
  return { start: at, query }
}

/**
 * Candidate filtering and ranking: filename prefix > filename contains > path contains;
 * preserve input order within the same tier (already sorted most-recent-first). Case-insensitive.
 */
export function filterMentionFiles(
  files: readonly MentionFile[],
  query: string,
  limit: number = MENTION_MENU_LIMIT,
): MentionFile[] {
  const q = query.trim().toLowerCase()
  if (!q) return files.slice(0, Math.max(0, limit))
  const scored: { file: MentionFile; rank: number; index: number }[] = []
  files.forEach((file, index) => {
    const label = file.label.toLowerCase()
    const path = file.path.toLowerCase()
    let rank = -1
    if (label.startsWith(q)) rank = 0
    else if (label.includes(q)) rank = 1
    else if (path.includes(q)) rank = 2
    if (rank >= 0) scored.push({ file, rank, index })
  })
  scored.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return scored.slice(0, Math.max(0, limit)).map((entry) => entry.file)
}

/** Aligned with toolDisplay path keys: tool arg keys that carry file paths. */
const PATH_KEYS = ["path", "file_path", "filePath", "file", "target"] as const

/**
 * Whether a string looks like a concrete file path: requires a path separator or extension; excludes URLs,
 * globs (* is not a concrete file), and strings with whitespace (command snippets/sentences are not paths).
 */
function looksLikeFilePath(value: string): boolean {
  if (!value || value.length > 300 || /\s/.test(value)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false
  if (value.includes("*")) return false
  return value.includes("/") || value.includes("\\") || /\.[A-Za-z0-9]{1,12}$/.test(value)
}

/**
 * Collect file paths seen in this session transcript (most recent first, deduplicated).
 * Only inspect path keys in tool block args -- never parse bash command text, tool output, or user prose;
 * better to omit than to fabricate.
 */
export function collectTranscriptFiles(items: readonly Item[]): MentionFile[] {
  const seen = new Set<string>()
  const out: MentionFile[] = []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) {
      if (block.kind !== "tool" || !block.input) continue
      for (const key of PATH_KEYS) {
        const raw = block.input[key]
        if (typeof raw !== "string") continue
        const path = raw.trim()
        if (!looksLikeFilePath(path) || seen.has(path)) continue
        seen.add(path)
        out.push({ path, label: mentionLabel(path) })
      }
    }
  }
  return out
}

/* ------------------------------------------------------------------ */
/* FileViewer view history: only record files that were truly read successfully (see FileViewer). */
/* Bucketed by session (roomId) (round 2 review B-4): a relative path viewed in session A could resolve */
/* to a different file under session B cwd, so never suggest across rooms. Recording uses the ambient  */
/* room slot (synced by ComposerCard to current roomId); reads pass the room explicitly.                */
/* ------------------------------------------------------------------ */

/** Max room slots kept in view history (evict least-recently-used to prevent unbounded growth). */
const VIEWED_ROOMS_MAX = 8

const viewedByRoom = new Map<string, string[]>()
/** Ambient room slot: noteViewedFile omits roomId, landing in this room (synced by ComposerCard). */
let viewedRoomKey = ""

/** Sync the ambient room slot (call when entering/switching sessions); subsequent untagged noteViewedFile calls belong to it. */
export function setViewedRoomKey(roomKey: string): void {
  viewedRoomKey = roomKey || ""
}

function viewedSlot(roomKey: string | undefined): string[] {
  const key = roomKey === undefined ? viewedRoomKey : roomKey || ""
  let slot = viewedByRoom.get(key)
  if (!slot) {
    slot = []
    viewedByRoom.set(key, slot)
    if (viewedByRoom.size > VIEWED_ROOMS_MAX) {
      // Map preserves insertion order: delete the oldest room slot (current room was just accessed and will not be evicted)
      for (const oldest of viewedByRoom.keys()) {
        if (oldest !== key) {
          viewedByRoom.delete(oldest)
          break
        }
      }
    }
  }
  return slot
}

/** Record a file successfully read in FileViewer (re-recording only refreshes order).
 * Uses the ambient room slot when roomKey is omitted (see setViewedRoomKey). */
export function noteViewedFile(path: string, roomKey?: string): void {
  const clean = path.trim()
  if (!clean) return
  const slot = viewedSlot(roomKey)
  const at = slot.indexOf(clean)
  if (at >= 0) slot.splice(at, 1)
  slot.unshift(clean)
  if (slot.length > VIEWED_FILES_MAX) slot.length = VIEWED_FILES_MAX
}

/** Viewed files for a room (most recent first). Reads the ambient room slot when roomKey is omitted. */
export function viewedMentionFiles(roomKey?: string): MentionFile[] {
  const key = roomKey === undefined ? viewedRoomKey : roomKey || ""
  return (viewedByRoom.get(key) ?? []).map((path) => ({ path, label: mentionLabel(path) }))
}

/** Global candidate pool cap (round 2 review B-5): truncate after merging rather than relying on each source alone. */
export const MENTION_CANDIDATE_MAX = 20

/** Merge multiple candidate sources: first-seen wins, deduplicated by path (earlier source takes priority), then truncated to cap. */
export function mergeMentionCandidates(...lists: readonly (readonly MentionFile[])[]): MentionFile[] {
  const seen = new Set<string>()
  const out: MentionFile[] = []
  for (const list of lists) {
    for (const file of list) {
      if (!file.path || seen.has(file.path)) continue
      seen.add(file.path)
      out.push(file)
      if (out.length >= MENTION_CANDIDATE_MAX) return out
    }
  }
  return out
}

/**
 * Finalized expansion format: blank line after body, then one `@<path>` reference line per entry;
 * when body is empty, emit only reference lines (no leading blank line). Return body unchanged if no references.
 */
export function expandMentionText(body: string, files: readonly MentionFile[]): string {
  if (!files.length) return body
  const lines = files.map((file) => `@${file.path}`)
  return body ? `${body}\n\n${lines.join("\n")}` : lines.join("\n")
}
