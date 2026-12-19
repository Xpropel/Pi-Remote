/** c/new-session: create a new session on MacBook Pro: no room open yet, picker preselects pi-remote, composer empty (muted round button). */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "new-session",
  now: MOCK_NOW,
  note: "Selected folder (pi-remote) is local state inside NewSessionContainer; harness_start runs only on send (decision 12).",
  relay: {
    ...BASE,
    roomId: "",
    online: false,
    transcript: { items: [], liveKey: null, seq: 0, bashKey: null, pendingTools: {} },
    pendingStarts: {},
    usage: null,
  },
}
export default fixture
