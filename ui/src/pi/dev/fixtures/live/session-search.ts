/** a/session-search: query "keyboard"; title matches filter locally, body matches come from sessions.searchContent on MacBook Pro (13 files scanned). */
import { BASE, commandTable, NOTES, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const H = 3600 * S

/** sessions.searchContent response (BodySearchPage shape; replica a/mock.ts A_BODY_SEARCH) */
export const BODY_SEARCH_PAGE = {
  deviceId: "d-mbp", revision: "1".repeat(16), nextCursor: null, partialFiles: 0, skippedFiles: 0,
  results: [
    {
      session: "/Users/dev/.pi/agent/sessions/--Users-dev-code-pi-remote--/2026-10-24T02-21-07_a83d0c52.jsonl", id: "r-s2",
      title: "Show unknown result after relay restart",
      cwd: PI_REMOTE,
      clearedAt: 0, fileRevision: "preview-1",
      mtime: MOCK_NOW - 20 * S,
      matchCount: 1,
      snippets: [{ text: "…reconnect banner after keyboard closes…", entryId: "e-41" }],
    },
    {
      session: "/Users/dev/.pi/agent/sessions/--Users-dev-code-notes-app--/2026-10-24T05-03-44_6a1f8c3d.jsonl", id: "r-s5",
      title: "Add offline cache to journal page",
      cwd: NOTES,
      clearedAt: 0, fileRevision: "preview-1",
      mtime: MOCK_NOW - 5 * H,
      matchCount: 2,
      snippets: [
        { text: "…toolbar when iOS keyboard opens…", entryId: "e-12" },
        { text: "…keyboard covered the Save button…", entryId: "e-19" },
      ],
    },
  ],
  truncated: false, filtered: false,
  scannedFiles: 13,
  totalFiles: 13,
}

const fixture: PiLiveFixture = {
  id: "session-search",
  now: MOCK_NOW,
  note: "Query 'keyboard' is local search input state, not in relay (#/live seeds-a.ts populates ui.search); the container calls searchSessions and searchSessionBodies with it.",
  relay: {
    ...BASE,
    searchSessionBodies: async () => BODY_SEARCH_PAGE,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
