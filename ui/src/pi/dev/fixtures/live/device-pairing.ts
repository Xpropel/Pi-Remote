/** a/device-pairing: admin token saved, pairings.create returned an 8-char code (9:12 remaining), waiting for a new device; 3 devices already registered. */
import { BASE, commandTable, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

/** pairings.create response (replica a/mock.ts A_PAIR) */
export const PAIR = { code: "K7Q4MX2P", expiresAt: MOCK_NOW + 9 * 60_000 + 12_000 }

const fixture: PiLiveFixture = {
  id: "device-pairing",
  now: MOCK_NOW,
  note: "The pairing code is fetched by clicking \"Generate pairing code\" inside PairingContainer (static state = already generated once); modal open state comes from UI state (seeds-a.ts).",
  relay: {
    ...BASE,
    adminToken: "fixture-admin-token",
    createPairCode: async () => ({ ...PAIR, pairRef: "demo" }),
    revokeDevice: async () => {},
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
