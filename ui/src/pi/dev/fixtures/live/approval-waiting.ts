/** b/approval-waiting: r-s3 turn is running; an extension select confirmation dialog blocks bash (timeout 120s, opened 38s ago, 1:22 remaining), answerable from web. */
import { APPROVAL_DIALOG, BASE, CONVO_APPROVAL, roomsWith, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "approval-waiting",
  now: MOCK_NOW,
  note: "The blocked bash call stays in input-available in the current protocol (shown as running); replica's waiting_approval label has no data source (gap G6).",
  relay: {
    ...BASE,
    roomId: "r-s3",
    busy: true,
    rooms: roomsWith({ "r-s3": { busy: true, lastActivity: MOCK_NOW - 38_000 } }),
    dialogs: [APPROVAL_DIALOG],
    transcript: transcriptOf(CONVO_APPROVAL, "a-r3-9"),
    usage: null,
  },
}
export default fixture
