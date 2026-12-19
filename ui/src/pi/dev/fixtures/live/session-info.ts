/** a/session-info: title hover card for r-s1: device, branch (get_git_branch), cwd, model · thinking level, context 30.9%, $3.84, cache hit 87%. */
import { BASE, commandTable, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "session-info",
  now: MOCK_NOW,
  note: "get_git_branch response matches extension cmdGetGitBranch's real shape { branch, repoRoot, detached } (verified in G11, updated from { branch } during P5 integration).",
  relay: {
    ...BASE,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
