/**
 * fixture -> relay as seen by containers (plan P5.2). Fixtures only specify raw relay fields; fields derived inside useRelay's memo
 * are populated via real functions matching useRelay.ts (around lines 3440–3482), so fixtures don't duplicate computed values.
 * LiveRoute (P5) calls makeFakeRelay(liveRelayOf(fixture)). Loaded directly by node --test: relative imports carry .ts extensions.
 */
import { deriveComposer } from "../../../chat/composerMachine.ts"
import { composerFactsOf } from "../../../relay/composerFacts.ts"
import { mergeDeviceSessions } from "../../../relay/devices.ts"
import { lazyRoomFromRow, withLazyRoom } from "../../../relay/lazySession.ts"
import type { PiLiveFixture, Relay } from "./types.ts"

export type LiveRelayOptions = {
  /** Mobile: omit key names from deriveComposer placeholders (matches useComposerMobile output) */
  mobile?: boolean
}

/**
 * Derived fields populated: selectedDevice, listedSessions, pendingStart, rooms (merging the synthetic room for an unloaded session), composer, retryReady,
 * outbox (fixture.outbox -> OutboxEntry shape on relay.outbox).
 * Derived fields explicitly provided by the fixture are not overwritten (only screens that intentionally pin a value do this, documented in note).
 * useRelay's internal sendingSend / failurePulse / lastFailure aren't on Relay and can't be expressed by fixtures, so they default to false / null.
 */
export function liveRelayOf(fixture: PiLiveFixture, options: LiveRelayOptions = {}): Partial<Relay> {
  const raw = fixture.relay
  const devices = raw.devices ?? []
  const rooms = raw.rooms ?? []
  const selectedDeviceId = raw.selectedDeviceId ?? null
  const selectedDevice = devices.find((device) => device.id === selectedDeviceId) ?? null
  const listedSessions = selectedDevice ? mergeDeviceSessions(selectedDevice, rooms, raw.sessionsByDevice?.[selectedDevice.id] ?? []) : []
  const pendingStart = selectedDeviceId ? (raw.pendingStarts?.[selectedDeviceId] ?? null) : null
  const lazySession = raw.lazySession ?? null
  const shownRooms = withLazyRoom(rooms, lazySession ? lazyRoomFromRow(lazySession) : null)
  const authed = raw.authed ?? false
  const roomId = raw.roomId ?? ""
  const online = raw.online ?? false
  const deviceMode = raw.deviceMode ?? false
  const pendingImages = raw.pendingImages ?? []
  const pendingFiles = raw.pendingFiles ?? []
  // Same contract as useRelay (relay/composerFacts.ts, P5 lane c): sendingSend / failurePulse / lastFailure aren't on Relay, treated as false / null
  const composer = deriveComposer({
    ...composerFactsOf({
      draft: raw.draft ?? "",
      authed,
      browserOnline: raw.browserOnline ?? true,
      roomId,
      online,
      deviceMode,
      selectedDevice,
      lazySession,
      busy: raw.busy ?? false,
      sendMode: raw.sendMode ?? "auto",
      sending: !!raw.lazySend,
      failurePulse: false,
      lastFailure: null,
      pendingImages: pendingImages.length,
      pendingFiles: pendingFiles.length,
    }),
    mobile: options.mobile ?? false,
  })
  const retryReady = authed && online && !!roomId && !lazySession && !raw.lazySend && (!deviceMode || !!selectedDevice?.online)
  // After P5.6 merge, relay carries outbox directly (OutboxEntry list for the current session): map fixture.outbox to the same shape so containers only read relay.outbox (p5-base)
  const outbox = (fixture.outbox ?? []).map((item) => ({ ...item, dedupeKey: `fixture-${item.cid}`, roomId, at: fixture.now }))
  return {
    selectedDevice,
    listedSessions,
    pendingStart,
    composer,
    retryReady,
    outbox,
    ...raw,
    rooms: shownRooms,
  }
}
