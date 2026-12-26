/**
 * Section A gallery mock (moved from components/pi/shell/mock.ts in P3.3; reuses ids and MOCK_NOW from ./shared).
 * Shapes match real types in ui/src:
 * - Body search: BodySearchPage / BodySearchHit from shell/searchModel.ts
 * - Pairing: pairings.create response (display helpers formatPairCode / pairCommands / attachCommand live in components/pi/shell/pairing.ts)
 * - Notice: chat/noticeCore (level / title / body / actions)
 */
import { MOCK_NOW, MOCK_SESSIONS, type PiMockSession } from "./shared"

const s = 1000
const m = 60 * s

/* ---------------- Search (session-search) ---------------- */

export const A_SEARCH_QUERY = "keyboard"

/** Title matches: local filter (title / first message contains query), same order as the list */
export function aTitleMatches(query: string = A_SEARCH_QUERY): PiMockSession[] {
  return MOCK_SESSIONS.filter((x) => x.title.toLowerCase().includes(query.toLowerCase()) || (x.firstMessage ?? "").toLowerCase().includes(query.toLowerCase())).sort(
    (a, b) => Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt,
  )
}

/** search_session_bodies response (BodySearchPage). Searched on MacBook Pro across 13 session files */
export interface ABodySearchHit {
  session: string
  id: string
  title: string
  cwd: string
  mtime: number
  matchCount: number
  snippets: { text: string; entryId?: string }[]
}
export interface ABodySearchPage {
  query: string
  results: ABodySearchHit[]
  truncated: boolean
  scannedFiles: number
  totalFiles: number
}

export const A_BODY_SEARCH: ABodySearchPage = {
  query: A_SEARCH_QUERY,
  results: [
    {
      session: "/Users/dev/.pi/agent/sessions/--Users-dev-code-pi-remote--/2026-10-24T02-21-07_a83d0c52.jsonl",
      id: "r-s2",
      title: "Show unknown-result notice after relay restart",
      cwd: "/Users/dev/code/pi-remote",
      mtime: MOCK_NOW - 20 * s,
      matchCount: 1,
      snippets: [{ text: "…reconnect banner after keyboard dismisses…", entryId: "e-41" }],
    },
    {
      session: "/Users/dev/.pi/agent/sessions/--Users-dev-code-notes-app--/2026-10-24T05-03-44_6a1f8c3d.jsonl",
      id: "r-s5",
      title: "Add offline cache to journal page",
      cwd: "/Users/dev/code/notes-app",
      mtime: MOCK_NOW - 5 * 60 * m,
      matchCount: 2,
      snippets: [{ text: "…toolbar when iOS keyboard opens…", entryId: "e-12" }, { text: "…keyboard covers the save button…", entryId: "e-19" }],
    },
  ],
  truncated: false,
  scannedFiles: 13,
  totalFiles: 13,
}

/* ---------------- Pairing (device-pairing) ---------------- */

/** pairings.create response: 8-char code (formatPairCode displays XXXX-XXXX), valid 10 minutes, 9:12 remaining */
export const A_PAIR = { code: "K7Q4MX2P", expiresAt: MOCK_NOW + 9 * m + 12 * s }

/* ---------------- Disconnect & outbox (reconnecting) ---------------- */

/** Outbox for this page (section 1.12, awaiting user confirmation 5): one message sent offline, stored per session in localStorage with cid */
export const A_OUTBOX = [{ cid: "w1k2c9f0", roomId: "r-s1", text: "Also check if it jumps in landscape mode", at: MOCK_NOW - 20 * s }]

/* ---------------- Notice (background-alerts) ---------------- */

/** Returned from background: relay restarted (boot changed), a command with side effects has an unknown result; 2 more queued behind it */
export const A_NOTICE = {
  level: "warning" as const,
  title: "Previous action outcome unknown",
  body: "The server restarted, so \"Compact context\" may not have run. Check the session before acting again.",
  actions: [{ label: "View session", primary: true }, { label: "Got it" }],
  count: 2,
}
