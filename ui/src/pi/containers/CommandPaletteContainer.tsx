import { useEffect, useMemo, useState } from "react"
import { PiCommandPalette, type PiPaletteBodySection, type PiPaletteRun } from "@/components/pi/composer"
import { PALETTE_RECENT, PI_PALETTE_COMMANDS, paletteOfflineReasonOf, paletteSessionsOf } from "@/pi/model/palette"
import { bodyResults, openBodySearchHit, useBodySearch } from "@/pi/hooks/useBodySearch"
import { useOlderSessionSearch } from "@/pi/hooks/useOlderSessionSearch"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { useNow } from "@/pi/hooks/useNow"
import { filterSessionsByRetention } from "@/pi/model/settingsHost"
import { useSearchWindow } from "@/pi/sidebar/components/useSearchWindow"
import { SearchTools } from "@/pi/sidebar/components/OlderSessions"
import { attentionItemsOf } from "@/relay/attention"
import { runRegenerateNow, sessionLoaded } from "./cShared"
import { openPiDialog, PI_UI_IDS, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/** The palette filters before limiting visible rows. Message search and
 * older-title pages use the same consent and scope as the sidebar. */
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
  const older = useOlderSessionSearch(relay, open ? paletteQuery : null)
  const now = useNow(30_000)
  const { retention } = usePiSettingsPrefs()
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
    const matches = paletteSessionsOf({
      devices: relay.devices, rooms: relay.rooms, sessionsByDevice: older.sessionsByDevice, attention,
      currentRoomId: relay.roomId, query: paletteQuery, limit: Infinity,
    })
    return filterSessionsByRetention(matches.map(item => ({ ...item, online: item.row.online, busy: item.row.busy })),
      retention, now, relay.roomId)
  }, [open, relay.roomId, relay.rooms, relay.dialogs, relay.uiPrompt, relay.turnEnd, relay.roomTurnEnds, relay.inbox, relay.selectedDevice, relay.devices, older.sessionsByDevice, paletteQuery, retention, now])
  const windowed = useSearchWindow(sessions, paletteQuery, relay.selectedDeviceId)
  const { hits, body: section } = useMemo(() => {
    const listed = sessions.map(row => ({ id: row.id, path: row.row.path, deviceId: row.deviceId }))
    const retained = new Set(filterSessionsByRetention(
      bodySearch.state.page?.results.map(hit => ({ id: hit.id, updatedAt: hit.mtime })) ?? [],
      retention, now, relay.roomId,
    ).map(hit => hit.id))
    return bodyResults(bodySearch, listed, hit => retained.has(hit.id))
  }, [sessions, bodySearch, retention, now, relay.roomId])
  const body: PiPaletteBodySection | undefined = section && (section.note || hits.length)
    ? { label: tpl`Body matches ${section.deviceName ? ` · ${section.deviceName}` : ""}`, hits, note: section.note }
    : undefined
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
      const hit = hits.find((h) => h.id === row.id)
      if (hit) openBodySearchHit(relay, hit, () => act.openSession())
      return
    }
    if (row.kind === "session") {
      const hit = sessions.find((s) => s.id === row.id)
      if (!hit) return
      if (hit.row.openable) relay.selectRoom(hit.id, { ...hit.row, deviceId: hit.deviceId })
      else {
        // Unloaded / other-device session: switch to its device first, then open as listed row (loads on first send)
        if (relay.selectedDeviceId !== hit.deviceId) relay.selectDevice(hit.deviceId)
        relay.selectListedSession({ ...hit.row, deviceId: hit.deviceId })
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
      sessions={windowed.rows}
      filtered
      searchTools={older.phase || section?.action ? (
        <SearchTools older={older.phase} body={section} onOlder={older.run} onContent={bodySearch.run} />
      ) : null}
      moreSessions={paletteQuery.trim() && windowed.more ? (
        <button type="button" className="pi-search-action m-2" onClick={windowed.reveal}>{t("Show more matches")}</button>
      ) : null}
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
