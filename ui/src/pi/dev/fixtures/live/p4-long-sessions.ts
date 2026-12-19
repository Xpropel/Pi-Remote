/** P4 gallery fixture: long session list (60 entries for Round 4 list/scroll/performance checks; Pi semantics = device + folder + session). */
import type { SessionEntry } from "../../../../relay/devices.ts"
import { BASE, DEVICES, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const M = 60_000
const TITLES = [
  "Fix composer jump when mobile keyboard closes",
  "Show unknown result after relay restart",
  "Add tests for history-backfill",
  "Clean up pairing steps in README",
  "Legacy visual tweaks",
  "Archived sessions missing from search",
  "Device token rotation copy",
  "Queue panel conflict hint",
  "Add session search to command palette",
  "Soft-wrap terminal output",
  "Diff card reads details.patch",
  "Pairing code countdown",
  "Upgrade to vite 8",
  "Context ring cache hit rate",
  "Approval card countdown announcement",
  "Empty state with no devices",
  "Scroll position on long transcripts",
  "Multi-tab session switching",
  "Drag-and-drop attachment upload",
  "Image lightbox zoom",
]

/** 60 deterministic sessions (fixed id/time/message count; updatedAt descending, 10 minutes apart) */
const LONG_SESSIONS: SessionEntry[] = Array.from({ length: 60 }, (_, index) => ({
  id: `long-${String(index + 1).padStart(3, "0")}`,
  name: "",
  firstMessage: `${TITLES[index % TITLES.length]} · ${index + 1}`,
  path: `/Users/dev/.pi/agent/sessions/long-${String(index + 1).padStart(3, "0")}.jsonl`,
  cwd: PI_REMOTE,
  messageCount: 4 + ((index * 7) % 60),
  sizeBytes: 2048 + index * 512,
  updatedAt: MOCK_NOW - 10 * M - index * 10 * M,
  active: index < 3,
  online: index < 3,
  parentSession: null,
}))

const fixture: PiLiveFixture = {
  id: "p4-long-sessions",
  now: MOCK_NOW,
  note: "Round 4 long list: 60 sessions on MacBook Pro (3 online), other devices reuse shared fixtures; demonstrates Pi data semantics only, not live relay switching.",
  relay: {
    ...BASE,
    devices: DEVICES,
    sessionsByDevice: { ...BASE.sessionsByDevice, "d-mbp": LONG_SESSIONS },
    selectedDeviceId: "d-mbp",
    sessionsLoading: false,
    sessionsTruncated: false,
    roomId: "long-001",
    online: true,
    rooms: BASE.rooms,
  } as PiLiveFixture["relay"],
}

export default fixture
