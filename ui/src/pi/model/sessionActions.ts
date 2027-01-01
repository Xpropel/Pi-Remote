import { historyRevision } from "../../relay/data/sessionAccess.ts"
import { fileReference, type ForkPoint, type SessionReference } from "../../relay/data/sessionFiles.ts"
import { buildListedSession } from "../../relay/relayHelpers.ts"
import type { SessionEntry } from "../../relay/devices.ts"
import type { Relay } from "../../relay/useRelay.ts"
import type { PiDeviceListedSession } from "./sidebarSource.ts"

type Selection = Pick<Relay, "sidebarOwner" | "settingsSession" | "selectedDeviceId" | "roomId" | "lazySession" | "devices" | "listedSessions">

/** The intent belongs to one temporary overlay. It must never be persisted
 * or reconstructed from a bare session ID when the action is submitted. */
export type SessionIntent = Readonly<{
  row: PiDeviceListedSession
  ref: SessionReference
  origin: string
  live: boolean
  trash: boolean
  point?: ForkPoint
}>

export function selectedRow(relay: Selection, id?: string): PiDeviceListedSession | undefined {
  const deviceId = relay.selectedDeviceId
  if (!deviceId || !id) return
  if (relay.lazySession?.deviceId === deviceId && relay.lazySession.id === id) return relay.lazySession
  const row = relay.listedSessions.find(item => item.id === id)
  if (row) return { ...row, deviceId }
}

export function sessionIntent(relay: Selection, source: PiDeviceListedSession, point?: ForkPoint): SessionIntent {
  const row = Object.freeze({ ...source })
  const device = relay.devices.find(d => d.id === row.deviceId)
  const ref = fileReference({
    relayId: relay.sidebarOwner?.relayId ?? "", accountId: relay.sidebarOwner?.accountId ?? "",
    loginId: relay.settingsSession.id, accessRevision: row.accessRevision,
  }, row)
  return Object.freeze({
    row, ref, origin: relay.roomId,
    live: row.deviceId === relay.selectedDeviceId && row.id === relay.roomId && !relay.lazySession,
    trash: !!device?.trash,
    ...(point && { point: Object.freeze({ ...point }) }),
  })
}

export function currentSessionIntent(relay: Selection, intent: SessionIntent): boolean {
  const { ref, origin, live } = intent
  return ref.loginId === relay.settingsSession.id && relay.settingsSession.current() &&
    ref.relayId === (relay.sidebarOwner?.relayId ?? "") && ref.accountId === (relay.sidebarOwner?.accountId ?? "") &&
    ref.accessRevision === historyRevision(relay.devices.find(d => d.id === ref.deviceId)) &&
    ref.deviceId === relay.selectedDeviceId && origin === relay.roomId &&
    live === (ref.sessionId === relay.roomId && !relay.lazySession)
}

/** Only an explicit review can replace the captured revision. Changing
 * the deletion generation, owner or encryption policy is never implicit. */
export function reviewedIntent(intent: SessionIntent, row: SessionEntry): SessionIntent | null {
  const { ref } = intent
  if (row.id !== ref.sessionId || !row.fileRevision || (row.clearedAt ?? 0) !== ref.clearedAt) return null
  const sealed = ref.sealed || !!row.firstMessageEnc
  return Object.freeze({
    ...intent,
    ref: Object.freeze({ ...ref, fileRevision: row.fileRevision, sealed }),
    row: Object.freeze({ ...buildListedSession(row, row), deviceId: ref.deviceId, accessRevision: ref.accessRevision, enc: sealed }),
  })
}
