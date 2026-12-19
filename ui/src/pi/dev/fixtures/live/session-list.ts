/** a/session-list: connected, 3 devices, 17 sessions, current r-s1 (MacBook Pro/pi-remote); other rooms r-s6 errored, r-s4 done unread. */
import { BASE, commandTable, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "session-list",
  now: MOCK_NOW,
  note:
    "Replica's Needs Attention group has 4 rows (includes r-s3 waiting for you): relay only emits dialog entries for the active room (gap G1); offline non-selected devices (ThinkPad) are filled in by the sidebar (G2, P5 lane a). " +
    "get_git_branch response matches extension cmdGetGitBranch (G11 verified).",
  relay: {
    ...BASE,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
