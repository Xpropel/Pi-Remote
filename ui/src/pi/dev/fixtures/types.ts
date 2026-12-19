/**
 * Live fixture types (plan P5.2): each screen defines a "raw state" containing only raw relay fields; UI state is derived by real functions.
 * test/*.test.mjs loads .ts sources directly in node, so relative imports require file extensions; imports here are type-only (erased at runtime).
 */
import type { useRelay } from "../../../relay/useRelay.ts"
import type { PiOutboxItemView } from "../../model/tray.ts"

export type Relay = ReturnType<typeof useRelay>

/**
 * Shared `now` for all fixtures: 2026-10-24 10:42 (+08:00).
 * Source: copied verbatim from MOCK_NOW in R/replica/src/components/pi/shared/mock.ts. As of P3.3 gallery mocks (gallery/shared.ts) also import this single definition.
 */
export const MOCK_NOW = 1792809720000

export type PiLiveFixture = {
  /** Screen id (= piScreen.id in R/replica/src/screens/pi/{a,b,c}/<id>.tsx) */
  id: string
  /**
   * Raw relay fields. Fields derived inside useRelay (selectedDevice, listedSessions, pendingStart, composer, retryReady) are omitted
   * and populated via liveRelayOf in derive.ts using real functions.
   */
  relay: Partial<Relay>
  /** Page outbox (P5.6): liveRelayOf maps this onto relay.outbox (OutboxEntry read by containers); tests pass it directly to trayItemsOf / queueSectionsOf */
  outbox?: PiOutboxItemView[]
  now: number
  note?: string
}
