/** b/stream-errors: r-s6 (Mac Studio/billing-service): history backfill failed, terminal failed, denied / timed out, turn error overloaded_error, user card ack timeout. */
import { BASE, CONVO_ERRORS, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "stream-errors",
  now: MOCK_NOW,
  note: "Replica's \"Auto-retry 3/3 failed\" receipt has no corresponding kind in relay Item (gap G8); opening r-s6 automatically clears its error item via attentionItemsOf.",
  relay: {
    ...BASE,
    selectedDeviceId: "d-studio",
    roomId: "r-s6",
    transcript: transcriptOf(CONVO_ERRORS),
    history: { room: "r-s6", status: "error", error: "No response received", truncated: false, loads: 1, lastAdded: 0 },
    usage: null,
  },
}
export default fixture
