/** a/login: empty form with "Connect" disabled (token blank after trimming). No token, never connected, empty device/room lists. */
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "login",
  now: MOCK_NOW,
  note: "'Invalid token' state = non-empty authError (4003 clears token after auth_result.ok=false); this fixture shows the empty form.",
  relay: {
    token: "",
    authed: false,
    status: "Not connected",
    everConnected: false,
    retryAt: null,
    retryCount: 0,
    trying: false,
    authError: "",
    devices: [],
    rooms: [],
    sessionsByDevice: {},
    selectedDeviceId: null,
    roomId: "",
    online: false,
  },
}
export default fixture
