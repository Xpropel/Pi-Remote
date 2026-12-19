/**
 * Inline @ mentions in the prompt text (desk-18: picking a candidate no longer strips the token into a chip above the box).
 * Sends the draft text as written, leaving "@path" where the user placed it; paths containing whitespace are ambiguous inline, so they stay chips and expand line-by-line on send (expandMentionText).
 */
import { underRoots } from "../../../relay/devices.ts"

/**
 * Converts absolute paths in the candidate pool that fall inside the session cwd to relative forward-slash paths: "D:\proj\src\a.ts" -> "src/a.ts" (pi resolves relative to cwd, and inline text stays shorter).
 * Containment matches relay rules (underRoots: case-insensitive on Windows/macOS, backslashes treated as separators on Windows);
 * paths outside cwd or already relative stay untouched; duplicates keep only the first occurrence.
 */
export function mentionPathsIn(paths: readonly string[], cwd: string | null | undefined, platform?: string | null): string[] {
  const base = (cwd ?? "").replace(/[\\/]+$/, "")
  if (!base) return [...paths]
  const windowsStyle = /^[A-Za-z]:|\\/.test(base)
  const out: string[] = []
  for (const path of paths) {
    const inside = path.length > base.length + 1 && underRoots([base], path, platform)
    const rel = inside ? path.slice(base.length + 1) : path
    const shown = inside && windowsStyle ? rel.replace(/\\/g, "/") : rel
    if (!out.includes(shown)) out.push(shown)
  }
  return out
}

/** Paths allowed inline: no whitespace */
export function mentionFitsInline(path: string): boolean {
  return path.length > 0 && !/\s/.test(path)
}

/**
 * Selecting an @ candidate replaces "@query" with "@path", leaving the rest of the sentence unchanged.
 * If the caret is mid-word ("@fo|rmat.js"), trailing path chars (ASCII alphanumeric . _ - / \) are replaced as part of the same token; CJK text, whitespace, and other punctuation stay intact.
 * Appends a single trailing space and places the caret after it (or skips an existing space/tab) so the caret leaves the @ query and the menu closes naturally.
 */
export function insertMentionAt(draft: string, start: number, caret: number, path: string): { draft: string; caret: number } {
  const s = Math.max(0, Math.min(start, draft.length))
  const e = Math.max(s, Math.min(caret, draft.length))
  const tail = /^[\w.\-/\\]*/.exec(draft.slice(e))?.[0].length ?? 0
  const token = `@${path}`
  const after = draft.slice(e + tail)
  const gap = /^[ \t]/.test(after) ? "" : " "
  return { draft: draft.slice(0, s) + token + gap + after, caret: s + token.length + 1 }
}

/** Before "@": start of line, whitespace, or non-ASCII (same trigger rule as @ menu); after path: end, whitespace, non-ASCII, or punctuation that won't continue a path */
const BEFORE_OK = (ch: string | undefined) => ch === undefined || /\s/.test(ch) || ch.charCodeAt(0) >= 128
const AFTER_OK = (ch: string | undefined) => ch === undefined || /\s/.test(ch) || ch.charCodeAt(0) >= 128 || /[,;:!?)\]}"'`]/.test(ch)

/** Finds ranges of inline mentions ("@" + candidate pool path) in the draft for the pill highlight layer under the input; prefers the longest match at each position */
export function inlineMentionRanges(draft: string, pool: readonly string[]): Array<{ start: number; end: number }> {
  const paths = pool.filter(mentionFitsInline)
  if (!paths.length || !draft.includes("@")) return []
  const out: Array<{ start: number; end: number }> = []
  for (let at = draft.indexOf("@"); at >= 0; at = draft.indexOf("@", at + 1)) {
    if (!BEFORE_OK(draft[at - 1])) continue
    let best = 0
    for (const p of paths) {
      if (p.length > best && draft.startsWith(p, at + 1) && AFTER_OK(draft[at + 1 + p.length])) best = p.length
    }
    if (!best) continue
    out.push({ start: at, end: at + 1 + best })
    at += best
  }
  return out
}
