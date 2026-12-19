/** c/attach-menu: r-s1 idle, tap + to open the attachment menu; no pending images or mentions yet. */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "attach-menu",
  now: MOCK_NOW,
  note: "Menu open state is UI state (live/seeds-c.ts). 'Commands...' is disabled in unloaded sessions (non-null lazySession); here r-s1 is loaded. Branch `main` comes from get_git_branch (added in P5 lane c).",
  relay: { ...BASE, runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }) },
}
export default fixture
