/**
 * Device-owned switch sync hook extracted from `useRelay.ts` (`model/switchSync`
 * discipline for dialogRemoteAnswer, approvalGate, and askUserEnabled).
 */
import { useEffect, useRef, useState, type MutableRefObject } from "react"
import { extStatusSwitchesOf } from "@/chat/composer/promptModel"
import { saveLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { askGatePrefsOf, legacyStyleOf, LEGACY_STYLE_KEY } from "@/pi/model/legacyStyle"
import type { PiApprovalGateTier } from "@/pi/model/prefs"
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

export function useRelaySwitchSync(roomId: string, roomRef: MutableRefObject<string>, rooms: ReadonlyArray<{ id: string }>) {
  const dialogSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const gateSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const askSyncRef = useRef(new Map<string, SwitchSyncEntry>())
  const [switchSyncView, setSwitchSyncView] = useState<SwitchSyncView>(SWITCH_SYNC_PENDING_VIEW)
  const [adoptedSwitches, setAdoptedSwitches] = useState<AdoptedSwitchValues | null>(null)
  const adoptedSwitchesSigRef = useRef("")

  useEffect(() => {
    const visible = new Set(rooms.map(room => room.id))
    if (roomId) visible.add(roomId)
    for (const ref of [dialogSyncRef, gateSyncRef, askSyncRef]) {
      for (const key of ref.current.keys()) if (!visible.has(key)) ref.current.delete(key)
    }
    if (!visible.size) {
      adoptedSwitchesSigRef.current = ""
      setAdoptedSwitches(null)
    }
  }, [roomId, rooms])

  const refreshSwitchSyncView = (room: string | null) => {
    setSwitchSyncView(
      room
        ? switchSyncViewFromEntries(dialogSyncRef.current.get(room), gateSyncRef.current.get(room), askSyncRef.current.get(room))
        : SWITCH_SYNC_PENDING_VIEW,
    )
  }

  const noteSwitchReport = (room: string, event: unknown) => {
    if (!room) return
    const switches = extStatusSwitchesOf(event as { switches?: unknown })
    if (switches === null && event !== null && typeof event === "object" && "switches" in (event as Record<string, unknown>)) return
    const adopted: AdoptedSwitchValues = {}
    {
      const entry = dialogSyncRef.current.get(room) ?? switchSyncEntryInit()
      const next = switchSyncOnReport(
        entry,
        switches ? String(switches.dialogRemoteAnswer) : null,
        String(legacyStyleOf(readLegacyRaw()).dialogRemoteAnswer),
      )
      dialogSyncRef.current.set(room, next.entry)
      if (next.adopt !== null && switches) adopted.dialogRemoteAnswer = switches.dialogRemoteAnswer
      if (next.adopt !== null && switches && legacyStyleOf(readLegacyRaw()).dialogRemoteAnswer !== switches.dialogRemoteAnswer) {
        saveLegacyStyle({ dialogRemoteAnswer: switches.dialogRemoteAnswer })
      }
    }
    {
      const entry = gateSyncRef.current.get(room) ?? switchSyncEntryInit()
      const cur = askGatePrefsOf(readLegacyRaw())
      const next = switchSyncOnReport(
        entry,
        switches ? String(switches.approvalGate.enabled) + "|" + switches.approvalGate.tier : null,
        String(cur.approvalGateEnabled) + "|" + cur.approvalGateTier,
      )
      gateSyncRef.current.set(room, next.entry)
      if (next.adopt !== null && switches) {
        adopted.approvalGateEnabled = switches.approvalGate.enabled
        adopted.approvalGateTier = switches.approvalGate.tier
      }
      if (next.adopt !== null && switches) {
        if (cur.approvalGateEnabled !== switches.approvalGate.enabled || cur.approvalGateTier !== switches.approvalGate.tier) {
          saveLegacyStyle({ approvalGateEnabled: switches.approvalGate.enabled, approvalGateTier: switches.approvalGate.tier as PiApprovalGateTier })
        }
      }
    }
    {
      const entry = askSyncRef.current.get(room) ?? switchSyncEntryInit()
      const next = switchSyncOnReport(
        entry,
        switches ? String(switches.askUserEnabled) : null,
        String(askGatePrefsOf(readLegacyRaw()).askUserEnabled),
      )
      askSyncRef.current.set(room, next.entry)
      if (next.adopt !== null && switches) adopted.askUserEnabled = switches.askUserEnabled
      if (next.adopt !== null && switches && askGatePrefsOf(readLegacyRaw()).askUserEnabled !== switches.askUserEnabled) {
        saveLegacyStyle({ askUserEnabled: switches.askUserEnabled })
      }
    }
    if (switches && Object.keys(adopted).length) {
      const sig = JSON.stringify(adopted)
      if (sig !== adoptedSwitchesSigRef.current) {
        adoptedSwitchesSigRef.current = sig
        setAdoptedSwitches(adopted)
      }
    }
    if (room === roomRef.current) refreshSwitchSyncView(room)
  }

  useEffect(() => {
    refreshSwitchSyncView(roomId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId])

  return {
    dialogSyncRef,
    gateSyncRef,
    askSyncRef,
    switchSyncView,
    adoptedSwitches,
    noteSwitchReport,
  }
}
