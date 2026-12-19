/** c/slash-menu: typing "/" opens empty-query browse groups: Frequent -> Built-in -> Local resources (1 prompt template + 1 skill from get_commands). */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

/** get_commands response (source for replica c/mock.ts SLASH_RESOURCES) */
export const GET_COMMANDS = {
  commands: [
    { name: "review-pr", description: "Review changes against the team checklist", source: "prompt", kind: "prompt" },
    { name: "release-notes", description: "Draft release notes from commit history", source: "skill", kind: "skill" },
  ],
}

const fixture: PiLiveFixture = {
  id: "slash-menu",
  now: MOCK_NOW,
  note: "Frequent group is ordered by slashUsage counts (localStorage key pi_remote_slash_usage_v1), not a relay field; built-ins live in COMMANDS inside chat/slash.tsx (.tsx cannot be loaded directly by node tests).",
  relay: {
    ...BASE,
    draft: "/",
    // get_git_branch (extension response { branch, repoRoot, detached }) supplies branch in the status row: added in P5 lane c
    runCommand: commandTable({ get_commands: GET_COMMANDS, get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }),
  },
}
export default fixture
