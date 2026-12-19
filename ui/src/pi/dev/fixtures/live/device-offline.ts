/** a/device-offline: opens r-s8 on offline device ThinkPad; last snapshot is readable while server stays connected. */
import { BASE, CONVO_OFFLINE, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "device-offline",
  now: MOCK_NOW,
  note: "r-s8 has no online room (absent from room_list); the body is the last snapshot retained by relay.",
  relay: {
    ...BASE,
    selectedDeviceId: "d-win",
    roomId: "r-s8",
    online: false,
    roomDown: true,
    transcript: transcriptOf(CONVO_OFFLINE),
    usage: null,
  },
}
export default fixture
