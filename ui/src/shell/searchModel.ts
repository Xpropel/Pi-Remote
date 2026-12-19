/**
 * Pure logic for SidebarSearch (no React / DOM dependency).
 *
 * Local match fields (R4-2 finalized): title / cwd / first user message preview (firstMessage).
 * All three exist in the protocol (firstMessage forwarded by extension list frames, see devices.ts);
 * no "last message preview" field exists in the protocol, so it is neither matched nor displayed.
 * Session bodies are not matched locally -- they live only in host session files and are searched
 * on the host via search_session_bodies (see bodySearchPageOf helpers).
 */
import { t, tpl } from "../i18n/index.ts"
export const SEARCH_DEBOUNCE_MS = 120

export type SearchRowLike = {
  title: string
  cwd: string
  firstMessage?: string
}

function needleOf(query: string): string {
  return query.trim().toLowerCase()
}

/** Case-insensitive substring match (literal for CJK). Empty query returns all rows. */
export function searchSessions<T extends SearchRowLike>(rows: readonly T[], query: string): T[] {
  const needle = needleOf(query)
  if (!needle) return [...rows]
  return rows.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) ||
      row.cwd.toLowerCase().includes(needle) ||
      (typeof row.firstMessage === "string" && row.firstMessage.toLowerCase().includes(needle)),
  )
}

/* ---------------- Body search (search_session_bodies normalization and honest states) ---------------- */

/** Query length bounds matching protocol/v4.json limits bodySearchQueryMin/Max (protocol is source of truth; mirrored here). */
export const BODY_SEARCH_QUERY_MIN = 2
export const BODY_SEARCH_QUERY_MAX = 100

export type BodySearchSnippet = {
  text: string
  entryId?: string
}

export type BodySearchHit = {
  /** Session file path (host-side, forward slashes) -- used by UI to match local list rows when opening */
  session: string
  id: string
  title: string
  cwd: string
  mtime: number
  /** Matched entry count (capped per protocol limit on extension side) */
  matchCount: number
  snippets: BodySearchSnippet[]
}

/** Targets that returned no result during concurrent per-room search (project cwd + error code, recorded by relay/bodySearch.ts) */
export type BodySearchUnanswered = {
  cwd: string
  code: string
}

export type BodySearchPage = {
  query: string
  results: BodySearchHit[]
  /** Scan stopped early (file count / bytes / deadline / result cap): results may be incomplete and must say so */
  truncated: boolean
  scannedFiles: number
  totalFiles: number
  /** Partial results: some target timed out or failed in concurrent search (merged pages only; absent on single-extension replies) */
  unanswered?: BodySearchUnanswered[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

/** Extension reply -> typed result. Drops malformed entries rather than guessing: better one fewer row than fake data. */
export function bodySearchPageOf(data: unknown): BodySearchPage | null {
  if (!isRecord(data) || typeof data.query !== "string" || !Array.isArray(data.results)) return null
  const results: BodySearchHit[] = []
  for (const raw of data.results) {
    if (!isRecord(raw) || typeof raw.session !== "string" || !raw.session) continue
    const snippets: BodySearchSnippet[] = []
    if (Array.isArray(raw.snippets)) {
      for (const s of raw.snippets) {
        if (!isRecord(s) || typeof s.text !== "string" || !s.text) continue
        snippets.push(typeof s.entryId === "string" && s.entryId ? { text: s.text, entryId: s.entryId } : { text: s.text })
      }
    }
    results.push({
      session: raw.session,
      id: typeof raw.id === "string" && raw.id ? raw.id : raw.session,
      title: typeof raw.title === "string" && raw.title ? raw.title : raw.session,
      cwd: typeof raw.cwd === "string" ? raw.cwd : "",
      mtime: typeof raw.mtime === "number" && Number.isFinite(raw.mtime) ? raw.mtime : 0,
      matchCount: typeof raw.matchCount === "number" && raw.matchCount > 0 ? Math.floor(raw.matchCount) : snippets.length,
      snippets,
    })
  }
  const page: BodySearchPage = {
    query: data.query,
    results,
    truncated: data.truncated === true,
    scannedFiles: typeof data.scannedFiles === "number" ? data.scannedFiles : 0,
    totalFiles: typeof data.totalFiles === "number" ? data.totalFiles : 0,
  }
  const unanswered: BodySearchUnanswered[] = []
  if (Array.isArray(data.unanswered)) {
    for (const raw of data.unanswered) {
      if (isRecord(raw)) unanswered.push({ cwd: typeof raw.cwd === "string" ? raw.cwd : "", code: typeof raw.code === "string" ? raw.code : "" })
    }
  }
  if (unanswered.length) page.unanswered = unanswered
  return page
}

/** Honest failure copy for body search: distinguishes offline / no active session / timeout instead of a generic error. */
export function bodySearchErrorText(code: string, message: string): string {
  if (code === "device_offline" || code === "offline" || code === "no_device") return t("Device is not connected; cannot search session content right now")
  if (code === "device_no_active_session") return t("No session is running on this device; cannot search session content right now")
  if (code === "timeout" || code === "result_unknown") return t("Search timed out. The host did not respond in time. Please try again.")
  // The room is end-to-end encrypted: the relay path holds only
  // ciphertext, so there is nothing to search -- say that, not "old ext".
  if (code === "encrypted") return t("This room is encrypted; it can't be searched from the relay")
  if (code === "unsupported" || code === "unknown_command" || code === "unknown_type") return t("This device's extension version does not support content search")
  return message || t("Content search failed. Please try again.")
}

/** Honest truncation copy: includes exact scanned counts rather than vague "may be incomplete". */
export function bodySearchTruncatedText(page: BodySearchPage): string {
  return tpl`Scanned ${page.scannedFiles}/${page.totalFiles} session files; results may be incomplete`
}

/** Honest partial-results copy: lists which projects missed results and why (timeout / unsupported / other); null when complete. */
export function bodySearchPartialText(page: BodySearchPage): string | null {
  const missing = page.unanswered ?? []
  if (!missing.length) return null
  const groups = new Map<string, string[]>()
  for (const item of missing) {
    const reason =
      item.code === "timeout" || item.code === "result_unknown"
        ? t("No response in time")
        : item.code === "encrypted"
          ? t("Encrypted; cannot search on the relay side")
          : item.code === "unsupported" || item.code === "unknown_command" || item.code === "unknown_type"
            ? t("does not support content search")
            : t("Search failed")
    const name = item.cwd.split(/[/\\]/).filter(Boolean).pop() || t("One project")
    groups.set(reason, [...(groups.get(reason) ?? []), name])
  }
  return tpl`Partial results: ${[...groups].map(([reason, names]) => tpl`${names.join(t(","))} ${reason}`).join(t("; "))}`
}

export type HighlightPart = {
  text: string
  hit: boolean
}

/**
 * Split matched segments for UI <mark> wrapping without altering text color or weight.
 * Uses indexOf instead of RegExp so regex metacharacters in user input / paths are safe.
 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const needle = needleOf(query)
  if (!text) return []
  if (!needle) return [{ text, hit: false }]
  const haystack = text.toLowerCase()
  const parts: HighlightPart[] = []
  let from = 0
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false })
    parts.push({ text: text.slice(at, at + needle.length), hit: true })
    from = at + needle.length
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false })
  return parts
}

export function searchCountLabel(count: number): string {
  return tpl`Found ${count} sessions`
}
