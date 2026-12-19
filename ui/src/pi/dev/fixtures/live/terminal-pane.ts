/** b/terminal-pane: r-s1 running, 3 commands in this session: git diff --stat succeeded, npm run lint failed, landscape tests running; the two finished ones are still within retention. */
import { STREAMING } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "terminal-pane",
  now: MOCK_NOW,
  relay: { ...STREAMING },
}
export default fixture
