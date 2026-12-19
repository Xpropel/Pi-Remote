import { useEffect, useMemo, useState } from "react"
import { PiCommandPalette, type PiPaletteBodySection, type PiPaletteRun } from "@/components/pi/composer"
import { paletteBodyHitsOf, PALETTE_RECENT, PI_PALETTE_COMMANDS, paletteOfflineReasonOf, paletteSessionsOf } from "@/pi/model/palette"
import { paletteMatches } from "@/pi/model/composerInput"
import { bodySearchNoteOf, openBodySearchHit, useBodySearch } from "@/pi/hooks/useBodySearch"
import { attentionItemsOf } from "@/relay/attention"
import { runRegenerateNow, sessionLoaded } from "./cShared"
import { openPiDialog, PI_UI_IDS, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Command palette (plan §7.3 command-palette, line c): sessions across all devices (per-device mergeDeviceSessions, up to 50 total, 4 most recent when query empty), runCommand, online.
 * Controlled by ui.paletteOpen (⌘K in shell usePiShellShortcuts opens only this, D-01; slash /commands and /resume open it too);
 * commands are disabled with reason when offline (settings, sidebar toggle, right pane toggle stay enabled); ↑↓ uses aria-activedescendant inside component.
 * Desktop renders in shell overlay slot (PiOverlay), mobile in sheet slot (full-height PiSheet); renders nothing when closed.
 * Body matches (A-3): query mirrors via onQueryChange to this container; useBodySearch searches bodies on the selected device
 * (debounced, invalidated per (query, device)), excluding sessions already listed by title into "Body matches · <device>";
 * encrypted rooms are blocked by relay at command exit and surfaced as partial/error notes; the palette never searches ciphertext.
 */

/** Command -> dialog family */
const COMMAND_DIALOG: Record<string, string> = {
  compact: PI_UI_IDS.compact,
  tree: PI_UI_IDS.tree,
  usage: PI_UI_IDS.usage,
  inspect: PI_UI_IDS.inspect,
}

export function CommandPaletteContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const open = ui.paletteOpen
  const [paletteQuery, setPaletteQuery] = useState("")
  useEffect(() => {
    if (!open) setPaletteQuery("")
  }, [open ])
  const bodySearch = useBodySearch(relay, paletteQuery, open)
  const sessions = useMemo(() => {
    if (!open) return []
    const attention = attentionItemsOf({
      currentRoomId: relay.roomId,
      rooms: relay.rooms,
      dialogs: relay.dialogs,
      uiPrompt: relay.uiPrompt,
      turnEnd: relay.turnEnd,
      roomTurnEnds: relay.roomTurnEnds,
      inbox: relay.inbox,
      selectedDevice: relay.selectedDevice,
    })
    return paletteSessionsOf({ devices: relay.devices, rooms: relay.rooms, sessionsByDevice: relay.sessionsByDevice, attention, currentRoomId: relay.roomId })
  }, [open, relay.roomId, relay.rooms, relay.dialogs, relay.uiPrompt, relay.turnEnd, relay.roomTurnEnds, relay.inbox, relay.selectedDevice, relay.devices, relay.sessionsByDevice])
  const bodyFullHits = useMemo(() => {
    const { state, deviceId, deviceName } = bodySearch
    if (!open || state.phase !== "done" || deviceId == null) return []
    const titleMatched = sessions.filter((s) => paletteMatches(paletteQuery, s.title, s.group))
    return paletteBodyHitsOf(state.page, { id: deviceId, name: deviceName }, titleMatched.map((s) => ({ id: s.id, path: s.row.path })))
  }, [open, bodySearch, sessions, paletteQuery])
  const body: PiPaletteBodySection | undefined = useMemo(() => {
    const { state, deviceId, deviceName } = bodySearch
    if (!open || state.phase === "idle" || deviceId == null) return undefined
    const label = tpl`Body matches ${deviceName ? ` · ${deviceName}` : ""}`
    if (state.phase === "searching") return { label, hits: [], note: deviceName ? tpl`Searching the body on ${deviceName}…` : t("Searching the body…") }
    if (state.phase === "error") return { label, hits: [], note: state.text }
    return { label, hits: bodyFullHits, note: bodySearchNoteOf(state, bodyFullHits.length) ?? undefined }
  }, [open, bodySearch, bodyFullHits])
  if (!open) return null
  const reason = paletteOfflineReasonOf({
    authed: relay.authed,
    browserOnline: relay.browserOnline,
    roomId: relay.roomId,
    online: relay.online,
    loaded: sessionLoaded(relay),
    deviceName: relay.selectedDevice?.name,
  })
  const close = () => act.setPaletteOpen(false)
  const run = (row: PiPaletteRun) => {
    close()
    if (row.kind === "bodyHit") {
      const hit = bodyFullHits.find((h) => h.id === row.id)
      if (hit) openBodySearchHit(relay, hit, () => act.openSession())
      return
    }
    if (row.kind === "session") {
      const hit = sessions.find((s) => s.id === row.id)
      if (!hit) return
      if (hit.row.openable) relay.selectRoom(hit.id)
      else {
        // Unloaded / other-device session: switch to its device first, then open as listed row (loads on first send)
        if (relay.selectedDeviceId !== hit.deviceId) relay.selectDevice(hit.deviceId)
        relay.selectListedSession(hit.row)
      }
      act.openSession()
      return
    }
    if (row.key === "regenerate") {
      void runRegenerateNow(relay)
      return
    }
    const dialog = COMMAND_DIALOG[row.key]
    if (dialog) openPiDialog(props, { id: dialog, arg: relay.roomId })
    else if (row.key === "new") act.newSession()
    else if (row.key === "sidebar") act.toggleSidebar()
    else if (row.key === "pane") act.togglePane()
    else if (row.key === "settings") act.openSettings()
  }
  return (
    <PiCommandPalette
      variant={variant}
      commands={[...PI_PALETTE_COMMANDS]}
      sessions={sessions}
      recentLimit={PALETTE_RECENT}
      offline={reason != null}
      offlineReason={reason ?? undefined}
      body={body}
      onQueryChange={setPaletteQuery}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      onRun={run}
    />
  )
}
