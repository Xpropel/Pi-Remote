/** a/boot-loading: initial connect (LinkView first); auth sent, no auth_result / room_list received yet; device roster and rooms are empty. */
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "boot-loading",
  now: MOCK_NOW,
  note: "The host in the main-area \"Connecting to relay.example.com…\" comes from page location, not a relay field.",
  relay: {
    token: "fixture-viewer-token",
    authed: false,
    status: "Connecting",
    everConnected: false,
    retryAt: null,
    retryCount: 0,
    trying: true,
    authError: "",
    deviceMode: false,
    devices: [],
    rooms: [],
    sessionsByDevice: {},
    sessionsLoading: false,
    selectedDeviceId: null,
    roomId: "",
    online: false,
    snapshotPending: false,
  },
}
export default fixture
