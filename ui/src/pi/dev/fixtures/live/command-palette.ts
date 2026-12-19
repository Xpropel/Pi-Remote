/** c/command-palette: opened with Cmd+K, command group + 4 recent sessions (r-s1..r-s4); online, commands enabled. */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "command-palette",
  now: MOCK_NOW,
  note: "In replica, r-s3 shows 'Waiting for you', but relay lacks dialogs from other rooms (gap G1), so the real helper computes idle. Branch `main` comes from get_git_branch (added in P5 lane c).",
  relay: { ...BASE, runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }) },
}
export default fixture
