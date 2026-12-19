/** c/quick-settings: display options opened from the account-area sliders: grouping -> theme -> tool display. */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "quick-settings",
  now: MOCK_NOW,
  note: "Grouping writes to prefs (grouping), not relay. Branch `main` comes from get_git_branch (added in P5 lane c for desktop dock status row).",
  relay: { ...BASE, runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }) },
}
export default fixture
