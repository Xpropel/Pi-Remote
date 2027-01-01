/**
 * Session title rules, single source across UI: fallback chain defined by sessionTitleOf (session name → first message → workspace name);
 * sidebar, pending inbox, top bar, command palette, tab title all derive from it (useRelay.roomTitle / attentionRoomTitle /
 * devices ListedSession.title simply delegate). Rules for the "first message" segment (design D §2.1):
 *  1. Source: first user message containing text (pure image/attachment messages are skipped) --
 *     extraction happens at source (extension list/scan, relay index); this module processes the received text;
 *  2. Sanitize: collapse multiline into one line (newlines and consecutive whitespace → single space); strip control chars
 *     (\u0000-\u001F except whitespace; also \u007F); trim ends.
 *     Slash-command text stays intact (`/review xxx` expresses intent and should not be stripped);
 *  3. Truncate: data-layer limit 80 chars, counted by Unicode code points so surrogate pairs are never split;
 *     visual ellipsis is handled by sidebar CSS without double-truncating.
 *
 * Privacy rule (§2.1-5): first message may contain sensitive pasted text -- titles appear only inside the authenticated viewer
 * channel; never include in off-page notification payloads (design D §1.6); user rename completely
 * overrides it (priority yields display, persisted firstMessage stays intact and restores if rename is undone).
 */
import { t } from "../i18n/index.ts"
import { stripNonLayoutControls } from "../lib/plainText.ts"

/** Title data-layer limit (matching relay/sessionArchive.js): 80 chars counted by code point. */
export const SESSION_TITLE_MAX = 80

/** Truncate by Unicode code points: iterator walks code points so surrogate pairs are never cut in half. */
export function truncateCodePoints(text: string, max: number): string {
  if (max <= 0) return ""
  if (text.length <= max) {
    // Fast path: when UTF-16 length <= max, code point count is necessarily <= max
    return text
  }
  // Read at most two UTF-16 units per code point even for very long prompts.
  return Array.from(text.slice(0, 2 * max)).slice(0, max).join("")
}

/**
 * First message → title text: sanitize + collapse + 80 code-point cap. Returns "" on empty / whitespace-only / control-only input,
 * letting callers fall through to the next tier (workspace name) instead of using an empty title.
 */
export function cleanSessionTitleText(raw: string | null | undefined): string {
  if (!raw) return ""
  const folded = stripNonLayoutControls(raw)
    // Collapse multiline and consecutive whitespace to a single space
    .replace(/\s+/g, " ")
    .trim()
  if (!folded) return ""
  return truncateCodePoints(folded, SESSION_TITLE_MAX)
}

/** Title sources: session name, first message, workspace directory. Room label and session id are not sources. */
export type SessionTitleSource = {
  name?: string | null
  firstMessage?: string | null
  cwd?: string | null
}

/** Placeholder when all three tiers are missing: raw session id never enters the title slot. */
export const UNTITLED_SESSION_TITLE = t("Untitled session")

/**
 * Session title: session name (/name or web rename) → first message (sanitized) → workspace name → placeholder.
 * Accepts multiple sources (room, list entry) and picks the first non-empty value per tier: session name always beats first message regardless of source order.
 * Room label is excluded: legacy extensions wrote device label (PI_REMOTE_LABEL, e.g. "My PC")
 * into label when unnamed, indistinguishable from session name; relay sends session name separately via room.name.
 */
export function sessionTitleOf(...sources: readonly (SessionTitleSource | null | undefined)[]): string {
  for (const source of sources) {
    const name = typeof source?.name === "string" ? source.name.trim() : ""
    if (name) return name
  }
  for (const source of sources) {
    const first = cleanSessionTitleText(source?.firstMessage)
    if (first) return first
  }
  for (const source of sources) {
    const folder = workspaceNameOf(source?.cwd)
    if (folder) return folder
  }
  return UNTITLED_SESSION_TITLE
}

/** Last cwd segment (same rule as devices.ts baseName; this file stays import-free). */
function workspaceNameOf(cwd: string | null | undefined): string {
  if (typeof cwd !== "string" || !cwd) return ""
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cwd
}

/** Page titles can also render while the transport is still loading. */
export function roomTitle(room: SessionTitleSource | null) {
  return room ? sessionTitleOf(room) : t("Select a session")
}
