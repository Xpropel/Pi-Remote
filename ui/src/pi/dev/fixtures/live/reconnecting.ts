/** a/reconnecting: disconnected from server, waiting for retry #3 (in 4s); one message sent offline is in the local outbox. List and stream preserve last state. */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "reconnecting",
  now: MOCK_NOW,
  note: "Replica's dock is labeled S5 even though the input is empty; the real state machine requires content for S5, so an empty disconnected box is S0 (placeholder and reason still come from composerReasonOf).",
  outbox: [{ cid: "w1k2c9f0", text: "Also check if it jumps in landscape mode", status: "queued" }],
  relay: {
    ...BASE,
    authed: false,
    status: "Disconnected",
    everConnected: true,
    retryAt: MOCK_NOW + 4000,
    retryCount: 3,
    trying: false,
    online: false,
  },
}
export default fixture
