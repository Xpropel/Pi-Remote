/**
 * Single rule assembling ComposerFacts from relay state (P5 lane c, brief 16:45 "Not-loaded (lazy) sessions").
 * Shared by useRelay and dev gallery liveRelayOf fixture so both produce identical composer state. deriveComposer itself is unchanged.
 * Loaded directly by node --test: type-only imports (erased at runtime), relative paths with extensions.
 */
import type { ComposerFacts, ComposerFailureFacts } from "../chat/composerMachine.ts"
import type { SendMode } from "../chat/composerTools.ts"

export type ComposerFactsInput = {
  draft: string
  authed: boolean
  /** navigator.onLine: false when browser itself is offline */
  browserOnline: boolean
  /** Currently selected session id; "" = none */
  roomId: string
  /** Current room online (room_list / subscribed) */
  online: boolean
  deviceMode: boolean
  selectedDevice: { name?: string | null; online: boolean } | null
  /** Selected but not-yet-loaded session (useRelay lazySession) */
  lazySession: { id: string } | null
  busy: boolean
  sendMode: SendMode
  /** Frame sent and awaiting ack, or not-loaded session loading and sending (sendingSend || lazySend) */
  sending: boolean
  failurePulse: boolean
  lastFailure: ComposerFailureFacts | null
  pendingImages: number
  pendingFiles: number
}

/**
 * Not-loaded session (current roomId === lazySession): online is false because room is not subscribed, but first send goes via lazySend
 * without entering outbox. Treat as online (S1) when device is online (or not in device mode); offline device still yields S5 via deviceOnline.
 */
export function lazyCountsOnline(input: Pick<ComposerFactsInput, "roomId" | "lazySession" | "deviceMode" | "selectedDevice">): boolean {
  if (!input.lazySession || !input.roomId || input.lazySession.id !== input.roomId) return false
  return !input.deviceMode || !input.selectedDevice || input.selectedDevice.online
}

export function composerFactsOf(input: ComposerFactsInput): Omit<ComposerFacts, "mobile"> {
  const roomOnline = input.online || lazyCountsOnline(input)
  return {
    draft: input.draft,
    // Do not mark link offline when no session is selected: let "select a session first" show as send notice rather than offline placeholder.
    // Browser offline also maps to offline (S5): sends enter outbox with matching placeholder
    online: input.authed && input.browserOnline && (input.roomId ? roomOnline : true),
    deviceOnline: input.deviceMode && input.selectedDevice ? input.selectedDevice.online : undefined,
    generating: input.busy,
    sendMode: input.sendMode,
    sending: input.sending,
    failurePulse: input.failurePulse,
    lastFailure: input.lastFailure,
    pendingImages: input.pendingImages,
    pendingFiles: input.pendingFiles,
    attachments: input.pendingImages ? { count: input.pendingImages } : null,
    deviceName: input.selectedDevice?.name ?? null,
  }
}
