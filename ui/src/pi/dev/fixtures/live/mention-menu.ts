/** c/mention-menu: input is "Check @mob" with shell.css already picked; candidate pool = paths seen in tool args in this session. */
import { BASE, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "mention-menu",
  now: MOCK_NOW,
  note: "Replica's candidate pool also includes files read in the file view (viewedMentionFiles in mention.ts, stored locally), not a relay field; here only transcript paths are included. Branch main comes from get_git_branch (added in P5 track c).",
  relay: {
    ...BASE,
    draft: "Check @mob",
    pendingFiles: [{ path: "ui/src/shell/shell.css", label: "shell.css" }],
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }),
  },
}
export default fixture
