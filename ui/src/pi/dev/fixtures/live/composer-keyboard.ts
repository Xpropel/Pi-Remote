/** c/composer-keyboard: S1: two-line draft + 1 @ mention + 1 pending image (jpeg); phone keyboard open (visual viewport 508). */
import { BASE, VIEWPORT_PATH, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "composer-keyboard",
  now: MOCK_NOW,
  note: "Keyboard open and visual viewport 508 are browser state (useMobileViewport), not in relay; pending image has no pixels (empty data), so replica's '96 KB' (derived in production from base64 length) cannot be computed by the fixture. Branch `main` comes from get_git_branch (extension response { branch, repoRoot, detached }, added in P5 lane c).",
  relay: {
    ...BASE,
    draft: "Test landscape mode too — when the keyboard opens,\nthe composer should stay pinned above it",
    pendingImages: [{ data: "", mimeType: "image/jpeg" }],
    pendingFiles: [{ path: VIEWPORT_PATH, label: "useMobileViewport.ts" }],
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }),
  },
}
export default fixture
