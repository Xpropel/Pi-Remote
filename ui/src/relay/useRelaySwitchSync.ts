/**
 * Device-owned switch sync hook extracted from `useRelay.ts` (`model/switchSync`
 * discipline for dialogRemoteAnswer, approvalGate, and askUserEnabled).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react"
import { extStatusSwitchesOf } from "@/chat/composer/promptModel"
import { saveLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { legacyPrefsOf, LEGACY_STYLE_KEY } from "@/pi/model/legacyStyle"
import type { PiApprovalGateTier, PiLegacyStylePrefs } from "@/pi/model/settingsView"
import {
  SWITCH_SYNC_PENDING_VIEW,
  switchSyncEntryInit,
  switchSyncOnReport,
  switchSyncViewFromEntries,
  type AdoptedSwitchValues,
  type SwitchSyncEntry,
  type SwitchSyncView,
} from "@/pi/model/switchSync"

function readLegacyRaw(): string | null {
  try {
    return window.localStorage.getItem(LEGACY_STYLE_KEY)
  } catch {
    return null
  }
}

type SwitchReport = {
  room: string
  login: string
  signature: string
  view: SwitchSyncView
  adopted: AdoptedSwitchValues | null
}

export function useRelaySwitchSync(
  roomId: string, roomRef: MutableRefObject<string>, rooms: ReadonlyArray<{ id: string }>, login: string,
) {
  const dialogSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const gateSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const askSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const [report, setReport] = useState<SwitchReport | null>(null)
  // No device truth is available for a new selection until its own report.
  // Keep per-room push baselines separate from what the viewer can display.
  const active = report?.room === roomId && report.login === login ? report : null
  if (report && !active) setReport(null)

  useLayoutEffect(() => {
    const stores = [dialogSyncRef.current, gateSyncRef.current, askSyncRef.current]
    return () => { for (const store of stores) store.clear() }
  }, [login])

  useEffect(() => {
    const visible = new Set(rooms.map(room => room.id))
    if (roomId) visible.add(roomId)
    for (const ref of [dialogSyncRef, gateSyncRef, askSyncRef]) {
      for (const key of ref.current.keys()) if (!visible.has(key)) ref.current.delete(key)
    }
  }, [roomId, rooms])

  const retireSwitches = useCallback((expired: ReadonlySet<string>) => {
    if (!expired.size) return
    for (const room of expired) {
      dialogSyncRef.current.delete(room)
      gateSyncRef.current.delete(room)
      askSyncRef.current.delete(room)
    }
    setReport(previous => previous && expired.has(previous.room) ? null : previous)
  }, [])

  const noteSwitchReport = useCallback((room: string, event: unknown) => {
    if (!room || room !== roomRef.current) return
    const switches = extStatusSwitchesOf(event as { switches?: unknown })
    if (!switches) return
    const current = legacyPrefsOf(readLegacyRaw())
    const fold = (store: Map<string, SwitchSyncEntry>, value: string, local: string) => {
      const next = switchSyncOnReport(store.get(room) ?? switchSyncEntryInit(), value, local)
      store.set(room, next.entry)
      return next
    }
    const dialog = fold(dialogSyncRef.current, String(switches.dialogRemoteAnswer), String(current.dialogRemoteAnswer))
    const ask = fold(askSyncRef.current, String(switches.askUserEnabled), String(current.askUserEnabled))
    const { enabled, tier } = switches.approvalGate
    const gate = fold(gateSyncRef.current, `${enabled}|${tier}`, `${current.approvalGateEnabled}|${current.approvalGateTier}`)
    const adopted: PiLegacyStylePrefs = {}
    if (dialog.adopt !== null) adopted.dialogRemoteAnswer = switches.dialogRemoteAnswer
    if (ask.adopt !== null) adopted.askUserEnabled = switches.askUserEnabled
    if (gate.adopt !== null) {
      adopted.approvalGateEnabled = enabled
      adopted.approvalGateTier = tier as PiApprovalGateTier
    }
    // One coherent preference update. Never publish a partially applied report
    // or overwrite a local value whose change is still awaiting confirmation.
    const keys = Object.keys(adopted) as (keyof PiLegacyStylePrefs)[]
    if (keys.some(key => adopted[key] !== current[key])) saveLegacyStyle(adopted)
    const view = switchSyncViewFromEntries(dialog.entry, gate.entry, ask.entry)
    const signature = JSON.stringify([room, login, view, adopted])
    setReport(previous => previous?.signature === signature ? previous : {
      room, login, signature, view, adopted: keys.length ? adopted : null,
    })
  }, [login, roomRef])

  return {
    dialogSyncRef,
    gateSyncRef,
    askSyncRef,
    switchSyncView: active?.view ?? SWITCH_SYNC_PENDING_VIEW,
    adoptedSwitches: active?.adopted ?? null,
    noteSwitchReport,
    retireSwitches,
  }
}
