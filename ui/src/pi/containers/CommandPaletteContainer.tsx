import { useMemo, useState } from "react"
import { PiCommandPalette, type PiPaletteBodySection, type PiPaletteRun } from "@/components/pi/composer"
import { PALETTE_RECENT, PI_PALETTE_COMMANDS, paletteOfflineReasonOf, paletteSessionsOf } from "@/pi/model/palette"
import { openSessionRow } from "@/pi/model/sidebarSource"
import { sidebarSessionKeyOf } from "@/pi/sidebar/model"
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
  if (!props.ui.paletteOpen) return null
  return <OpenCommandPalette key={props.relay.settingsSession?.id} {...props} />
}

function OpenCommandPalette(props: PiContainerProps) {
  const { relay, act, variant } = props
  const [paletteQuery, setPaletteQuery] = useState("")
  const bodySearch = useBodySearch(relay, paletteQuery, true)
  const older = useOlderSessionSearch(relay, paletteQuery)
  const now = useNow(30_000)
  const { retention } = usePiSettingsPrefs()
  const sessions = useMemo(() => {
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
      currentRoomId: relay.roomId, currentDeviceId: relay.selectedDeviceId, query: paletteQuery, limit: Infinity,
    })
    return filterSessionsByRetention(matches.map(item => ({ ...item, online: item.row.online, busy: item.row.busy })),
      retention, now, relay.roomId)
  }, [relay.roomId, relay.selectedDeviceId, relay.rooms, relay.dialogs, relay.uiPrompt, relay.turnEnd, relay.roomTurnEnds, relay.inbox, relay.selectedDevice, relay.devices, older.sessionsByDevice, paletteQuery, retention, now])
  const windowed = useSearchWindow(sessions, paletteQuery, relay.selectedDeviceId)
  const choices = useMemo(() => windowed.rows.map(item => ({
    ...item, id: sidebarSessionKeyOf(item.deviceId, item.id),
  })), [windowed.rows])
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
      const hit = choices.find(item => item.id === row.id)
      if (hit) openSessionRow(relay, { ...hit.row, deviceId: hit.deviceId }, act.openSession)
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
      sessions={choices}
      filtered
      searchDeviceId={relay.selectedDeviceId}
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
