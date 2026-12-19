/** c/new-session-picker: directory picker for new session is open; only MacBook Pro projects are selectable; "Recent" is ordered by session updatedAt. */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "new-session-picker",
  now: MOCK_NOW,
  note: "Picker open state is UI state. \"Recent\" is sorted by the container from sessionsByDevice updatedAt, not a relay field.",
  relay: {
    ...BASE,
    roomId: "",
    online: false,
    transcript: { items: [], liveKey: null, seq: 0, bashKey: null, pendingTools: {} },
    usage: null,
  },
}
export default fixture
