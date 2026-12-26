import { PiStatusLine } from "@/components/pi/shared"
import { useNow } from "@/pi/hooks/useNow"
import { pageLinkView } from "@/relay/presence"
import { useLinkState } from "@/shell/useLinkState"
import type { PiContainerProps } from "./types"

/**
 * Connection status line (plan section 7.1 reconnecting, lane a): status / retryAt / retryCount / everConnected / reconnectNow;
 * pageLinkView (presence.ts; countdown from useNow; browser offline counts as reconnecting) + useLinkState (shell/useLinkState.ts: degrades to "Disconnected" after 30s, "Reconnected" on recovery).
 * - Renders nothing when healthy; shows "Reconnected" briefly on recovery and fades out (leaving).
 * - Hidden on initial connect (never connected yet and not awaiting retry): BootContainer spinner covers main area. First-connect failure shows "Unable to connect to server; retrying in N seconds".
 * - PiStatusLine is role="status" and does not announce countdown ticks (updates only on state transitions); single source of status (U-19).
 * Composer placeholders and reasons live in ComposerContainer via composerReasonOf (D14).
 */
export function LinkStatusContainer(props: PiContainerProps) {
  const { relay } = props
  const now = useNow(relay.authed && relay.browserOnline ? 0 : 1000)
  const info = useLinkState(relay, now)
  // Same rule as account area and composer: if the browser reports offline, treat as reconnecting (L16)
  const link = pageLinkView(relay, now)
  const attempt = relay.retryCount > 0 ? relay.retryCount : undefined
  if (link.kind === "ok") {
    return info.banner === "recovered" ? <PiStatusLine state="restored" leaving={info.closing} /> : null
  }
  if (link.kind === "first") return null
  // Previously connected and down for >= 30s: degrade to "Disconnected" (useLinkState offline also covers never-connected, which stays on countdown)
  if (relay.everConnected && info.state === "offline") {
    return <PiStatusLine state="offline" attempt={attempt} onReconnect={relay.reconnectNow} />
  }
  if (link.kind === "waiting") {
    return <PiStatusLine state="waiting" seconds={link.seconds} first={link.first} attempt={attempt} onReconnect={relay.reconnectNow} />
  }
  return <PiStatusLine state="reconnecting" attempt={attempt} />
}
