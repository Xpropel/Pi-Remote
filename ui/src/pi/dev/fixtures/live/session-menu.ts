/** a/session-menu: opens the session menu for r-s4 "Clean up pairing steps in README" (inactive, idle, loaded); r-s1 remains current. */
import { BASE, commandTable, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "session-menu",
  now: MOCK_NOW,
  note: "Menu target r-s4 is UI state (right-click / long-press row, #/live seeds-a.ts), not in relay.",
  relay: {
    ...BASE,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
