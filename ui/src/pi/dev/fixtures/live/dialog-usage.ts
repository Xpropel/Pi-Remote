/** c/dialog-usage: usage & cost dialog: get_session_stats (48 messages = you 8 + pi 20 + tool results 20) + r-s1 usage_state. */
import { BASE, USAGE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

/** get_session_stats response (field names per data-interface §4.11.2, replica c/mock.ts C_STATS) */
export const SESSION_STATS = {
  sessionFile: "/Users/dev/.pi/agent/sessions/r-s1.jsonl",
  sessionId: "r-s1",
  userMessages: 8,
  assistantMessages: 20,
  toolCalls: 20,
  toolResults: 20,
  totalMessages: 48,
  tokens: USAGE.tokens,
  cost: USAGE.cost,
  costByModel: USAGE.costByModel,
  contextUsage: USAGE.contextUsage,
}

const fixture: PiLiveFixture = {
  id: "dialog-usage",
  now: MOCK_NOW,
  note: "Whether totalMessages includes toolResult is unverified (notes-c); included here to match session list messageCount 48.",
  relay: {
    ...BASE,
    // get_git_branch (extension response { branch, repoRoot, detached }) supplies branch in the status row: added in P5 lane c
    runCommand: commandTable({ get_session_stats: SESSION_STATS, get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }),
  },
}
export default fixture
