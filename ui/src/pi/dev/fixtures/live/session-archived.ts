/** b/session-archived: selected unloaded session s7 (Mac Studio/infra, openable:false); body is the local log pushed by the device. */
import { archiveView, type ArchiveSession } from "../../../../relay/sessionArchive.ts"
import { BASE, INFRA } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
/** s7 final turn start: one day ago (replica mockOther T7) */
const T7 = MOCK_NOW - 24 * 3600 * S - 4 * M - 12 * S

/** Local log pushed by attach reading the session file (ArchiveSession shape: user / assistant text only, see gap G9) */
export const ARCHIVE_S7: ArchiveSession = { id: "s7",
  cwd: INFRA,
  name: null,
  firstMessage: "Upgrade nginx config",
  messageCount: 64,
  truncated: true,
  omitted: 22,
  messages: [
    { id: "u-s7-2", role: "user", text: "Upgrade nginx to 1.27 and also check ssl_protocols in the config.", timestamp: T7 },
    { id: "a-s7-4", role: "assistant",
      text: "The config passes `nginx -t`, with three recommended updates:\n\n| Setting | Current | Recommended |\n|---|---|---|\n| `ssl_protocols` | TLSv1 TLSv1.1 TLSv1.2 | TLSv1.2 TLSv1.3 |\n| `gzip` | off | on (text/css, application/json) |\n| `client_max_body_size` | 1m | 20m |",
      timestamp: T7 + 38 * S,
    },
    { id: "a-s7-7", role: "assistant",
      text: "## Canary steps\n\n1. Drain `web-2` from the load balancer and wait until active connections hit 0;\n2. Install 1.27.2 on `web-2`, swap in the new server block, and run `nginx -t`;\n3. Send 5% of traffic back and monitor 5xx and TLS handshake failure rates for 10 minutes;\n4. If everything looks good, ramp to 100% and repeat for `web-1`.",
      timestamp: T7 + 3 * M + 10 * S,
    },
  ],
}

const fixture: PiLiveFixture = {
  id: "session-archived",
  now: MOCK_NOW,
  note: "Replica also shows a compaction summary, local !nginx -t, extension message, and oversized-image placeholder; ArchiveSession only carries user / assistant text so those items cannot appear (gap G9).",
  relay: {
    ...BASE,
    selectedDeviceId: "d-studio",
    roomId: "s7",
    online: false,
    lazySession: {
      id: "s7",
      title: "Upgrade nginx config",
      firstMessage: "Upgrade nginx config",
      path: "/Users/dev/.pi/agent/sessions/s7.jsonl",
      cwd: INFRA,
      online: false,
      busy: false,
      viewers: 0,
      messageCount: 64,
      updatedAt: MOCK_NOW - 24 * 3600 * S,
      openable: false,
      deviceId: "d-studio",
    },
    lazySend: null,
    sessionArchive: (sessionId: string) => (sessionId === "s7" ? archiveView(ARCHIVE_S7) : null),
    transcript: { items: [], liveKey: null, seq: 0, bashKey: null, pendingTools: {} },
    usage: null,
  },
}
export default fixture
