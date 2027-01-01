import { useState } from "react"
import { ScheduleBody } from "@/components/pi/composer/ScheduleBody"
import { ScheduleCreateForm } from "@/components/pi/composer/PiQueuePanel"
import { AAnchored, PiSessionMenu, type PiSessionMenuAction, type PiSessionMenuSession } from "@/components/pi/shell"
import { PiButton, PiDialog, PiSheet, piBaseName, usePiStatic, type PiReturnFocus } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { mobileRouteUrl } from "@/mobile/model"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { sessionDeleteRouteOf, sessionMenuCrossDeviceOf, sessionMenuOf, sessionMenuSubtitleOf, type PiSessionDeleteRoute, type PiSessionMenuModel } from "@/pi/model/sessionMenu"
import { openSessionRow, type PiDeviceListedSession } from "@/pi/model/sidebarSource"
import { selectedRow, sessionIntent, type SessionIntent } from "../model/sessionActions.ts"
import { SessionActionDialog } from "./SessionActionDialog"
import type { Device } from "@/relay/devices"
import { scheduleCancelAction, scheduleStatusLine } from "@/relay/schedule"
import { closePiDialog, openPiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps } from "./types"
import { translate as __piT } from "../../i18n/index.ts"

/** Session menu sheet for phone long-press / chat top bar ... (ui.sheet), or desktop static context menu for #/live (ui.menu). arg = session id */
export const A_SESSION_MENU = "a:session-menu"

interface MenuTarget {
  row: PiDeviceListedSession
  intent: SessionIntent
  device: Device | undefined
  model: PiSessionMenuModel
  session: PiSessionMenuSession
  /** File deletion is bound to this computer and session generation. */
  deleteRoute: PiSessionDeleteRoute
  /** Cross-device context (row not on the selected device): sheet subtitle and delete copy keep the device name; single-device drops it */
  crossDevice: boolean
  /** Scheduled messages (D-§3.7): count of armed schedules for this room; undefined when relay lacks room.schedule (menu hides item) */
  scheduleCount?: number
}

/** Maps a target row to PiSessionMenu's session / state (rules live in model/sessionMenu.ts, mirroring chat/sessionMenu.tsx) */
function targetOf(p: PiContainerProps, rowId: string | undefined, syncDeleteSession: boolean, intent?: SessionIntent): MenuTarget | null {
  const { relay } = p
  const row = intent?.row ?? selectedRow(relay, rowId)
  if (!row) return null
  const device = relay.devices.find(d => d.id === row.deviceId)
  const deleteRoute = sessionDeleteRouteOf(row, relay.rooms, device)
  const isLazySelected = relay.lazySession?.id === row.id && relay.lazySession.deviceId === row.deviceId
  const effectiveRow = isLazySelected
    ? { ...row, openable: false, path: row.path || relay.lazySession?.path }
    : row
  const model = sessionMenuOf({
    row: { id: effectiveRow.id, openable: effectiveRow.openable, path: effectiveRow.path, cwd: effectiveRow.cwd },
    currentRoomId: relay.selectedDeviceId === row.deviceId ? relay.roomId : "",
    lazySessionId: isLazySelected ? row.id : null,
    authed: relay.authed,
    online: relay.online,
    busy: relay.busy,
    deviceMode: relay.deviceMode,
    deviceOnline: !!device?.online && !device.roomOnly,
    onSelectedDevice: row.deviceId === relay.selectedDeviceId,
    syncDeleteSession,
    deleteRoute,
  })
  // Scheduled message count (D-§3.7): schedules bucketed by room (relay.schedulesByRoom), armed only
  const scheduleCount = relay.serverCaps.includes("room.schedule") &&
    relay.rooms.some(room => room.id === row.id && room.deviceId === row.deviceId && !room.previewOnly)
    ? (relay.schedulesByRoom[effectiveRow.id] ?? []).filter((s) => s.state === "armed" || s.state === "held").length
    : undefined
  return {
    row: effectiveRow,
    intent: intent ?? sessionIntent(relay, row),
    device,
    model,
    deleteRoute,
    crossDevice: sessionMenuCrossDeviceOf(row.deviceId, relay.selectedDeviceId),
    scheduleCount,
    session: {
      title: effectiveRow.title,
      messageCount: effectiveRow.messageCount,
      // In relay, room id equals session id ("Copy session ID" copies this)
      sessionId: effectiveRow.id,
      openable: effectiveRow.openable,
      current: model.current,
      busy: model.active ? relay.busy : effectiveRow.busy,
    },
  }
}

function copyText(p: PiContainerProps, text: string, done: string) {
  const fail = () => p.relay.pushNotice({ level: "error", title: __piT("Copy failed: Browser does not allow clipboard access") })
  if (!navigator.clipboard) {
    fail()
    return
  }
  navigator.clipboard.writeText(text).then(() => p.relay.pushNotice({ level: "success", title: done }), fail)
}

/** Return focus to the menu's row on dialog/sheet close (falls back to phone top bar ..., then PiOverlay's top bar title fallback) */
function returnTo(rowId: string): PiReturnFocus {
  return () => {
    const key = typeof CSS !== "undefined" ? CSS.escape(rowId) : rowId
    return (
      document.querySelector<HTMLElement>(`[data-pi-sidebar] [data-pi-row-key="${key}"]`) ??
      document.querySelector<HTMLElement>(`[data-pi-sidebar] [data-pi-row-key="attention:${key}"]`) ??
      document.querySelector<HTMLElement>(`[data-pi-row-key="${key}"]`) ??
      document.querySelector<HTMLElement>("[data-pi-session-more], .pm-device-strip")
    )
  }
}

const FAMILY: Partial<Record<PiSessionMenuAction, string>> = {
  fork: PI_UI_IDS.fork,
  clone: PI_UI_IDS.clone,
  export: PI_UI_IDS.export,
  tree: PI_UI_IDS.tree,
  compact: PI_UI_IDS.compact,
  rename: PI_UI_IDS.rename,
  delete: PI_UI_IDS.delete,
}

/**
 * Execute selected action. Rename / Delete open lane a dialogs; Fork / Clone / Export / Tree / Compact open lane c dialogs (arg = session id).
 * On phone, openPiDialog replaces the sheet slot, closing the session menu sheet automatically.
 */
function runAction(p: PiContainerProps, t: MenuTarget, action: PiSessionMenuAction) {
  const { relay, act } = p
  const { row } = t
  if (p.variant === "phone" && p.ui.sheet?.id === A_SESSION_MENU) act.closeSheet()
  const dialog = FAMILY[action]
  if (dialog) {
    openPiDialog(p, { id: dialog, arg: row.id, session: t.intent })
    return
  }
  switch (action) {
    case "open":
      if (row.openable) openSessionRow(relay, row, act.openSession)
      else {
        // "Enable session": matches legacy UI, starts pi on the host directly (harness_start); switch device first if cross-device
        if (row.deviceId !== relay.selectedDeviceId) relay.selectDevice(row.deviceId)
        void relay.enableSession(row.id)
        act.openSession()
      }
      return
    case "tab":
      // Deep link ?device=&session= (matches legacy mobile/model.ts); opening by deep link in new entry is handled in P6.2
      window.open(mobileRouteUrl(location.pathname, location.search, location.hash, { screen: "conversation", sessionId: row.id, deviceId: row.deviceId }), "_blank", "noopener")
      return
    case "schedule":
      // Scheduled messages (D-§3.7 room management): opens this room's schedule list dialog (same source as queue panel schedule section)
      openPiDialog(p, { id: PI_UI_IDS.schedules, arg: row.id, session: t.intent })
      return
    case "copy-id":
      copyText(p, row.id, __piT("Session ID copied"))
      return
    case "copy-cwd":
      if (row.cwd) copyText(p, row.cwd, __piT("Working directory copied"))
      return
  }
}

/**
 * Scheduled messages list dialog (design D §3.7 room management): all schedules for this room (same relay.schedulesByRoom source as queue panel
 * and room_list). The active session can create its first schedule even when the queue tray is empty.
 */
function ScheduleListDialog(props: PiContainerProps & { t: MenuTarget; onClose: () => void }) {
  const { relay, variant } = props
  const t = props.t
  const list = t.scheduleCount !== undefined ? relay.schedulesByRoom[t.row.id] ?? [] : []
  const [creating, setCreating] = useState(false)
  const active = relay.roomId === t.row.id && relay.selectedDeviceId === t.row.deviceId && !relay.lazySession
  const available = active && relay.authed && !relay.roomCryptoStatus && t.scheduleCount !== undefined
  const now = useNow(30_000)
  const phone = variant === "phone"
  return (
    <PiDialog
      title={__piT("Scheduled messages")}
      viewport={piLayoutOf(variant)}
      width={480}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      returnFocus={returnTo(t.row.id)}
      footer={!creating && (
        <PiButton kind="outline" variant={phone ? "phone" : "desktop"} className={phone ? "flex-1" : undefined} onClick={props.onClose}>{__piT("Close")}</PiButton>
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <span className="truncate text-(length:--cw-text-md) text-(--cw-pi-text-secondary)">{t.session.title}</span>
        {available && !creating && (
          <PiButton variant={phone ? "phone" : "desktop"} className="shrink-0" onClick={() => setCreating(true)}>
            {__piT("New schedule")}
          </PiButton>
        )}
      </div>
      {!active && <p className="mb-0 text-(--cw-pi-text-secondary)">{__piT("Open this session first")}</p>}
      {active && relay.roomCryptoStatus && (
        <p className="mb-0 text-(--cw-pi-text-secondary)">{__piT("Plaintext scheduled messages are not supported in encrypted sessions")}</p>
      )}
      {creating && active && !relay.roomCryptoStatus && (
        <ScheduleCreateForm
          variant={phone ? "phone" : "desktop"}
          segment={relay.sendMode === "follow_up" ? "follow_up" : "steer"}
          onCreate={(input) => relay.createSchedule(input, t.row.id)}
          onClose={() => setCreating(false)}
        />
      )}
      {list.length > 0 && (
        <div className="flex flex-col divide-y divide-(--cw-divider-soft)">
          {list.map((s) => {
            const cancel = scheduleCancelAction(s)
            return (
              <div key={s.id} className="flex min-w-0 flex-col gap-1 py-2">
                <ScheduleBody entry={s} phone={phone} fetchText={relay.fetchScheduleText} className="text-(length:--cw-text-md)"
                  review={available && s.state === "held" ? (text, close) =>
                    <ScheduleCreateForm variant={phone ? "phone" : "desktop"} segment={s.segment} review={{ id: s.id, text }}
                      onCreate={input => relay.createSchedule(input, t.row.id)} onClose={close} /> : undefined}>
                  {(s.state === "armed" || s.state === "held") && !(s.kind === "once" && s.dispatching) && (
                    <button
                      type="button"
                      className={cn("shrink-0 rounded-md px-2 text-(length:--cw-text-sm) text-(--cw-text-2) hover:underline", phone ? "min-h-11 min-w-11" : "min-h-8")}
                      aria-label={cancel.label}
                      onClick={() => {
                        void relay.cancelSchedule(s.id).catch((error: unknown) => relay.pushNotice({
                          level: "error",
                          title: error instanceof Error && error.message ? error.message : __piT("Failed to cancel scheduled message. Please try again"),
                        }))
                      }}
                    >{cancel.text}</button>
                  )}
                </ScheduleBody>
                <span className={cn("text-(length:--cw-text-sm) [overflow-wrap:anywhere]", s.state === "failed" || s.pendingAction ? "text-(--cw-pi-error)" : "text-(--cw-pi-text-secondary)")}>{scheduleStatusLine(s, now)}</span>
              </div>
            )
          })}
        </div>
      )}
    </PiDialog>
  )
}

/** Desktop: session menu content for a row (PiSidebar rowMenu: right-click context, trailing ... dropdown); also used for top bar ... (copyCwd) */
export function SessionRowMenu(props: PiContainerProps & { rowId: string; row?: PiDeviceListedSession; copyCwd?: boolean }) {
  const { rowId, row, copyCwd, ...p } = props
  const piSettings = usePiSettingsPrefs()
  const [intent] = useState(() => {
    const source = row ?? selectedRow(p.relay, rowId)
    return source && sessionIntent(p.relay, source)
  })
  const t = intent && targetOf(p, rowId, piSettings.syncDeleteSession, intent)
  if (!t) return null
  return <PiSessionMenu variant="desktop" session={t.session} state={t.model.items} copyCwd={copyCwd} scheduleCount={t.scheduleCount} onSelect={(action) => runAction(p, t, action)} />
}

/**
 * Session menu (plan §7.1 session-menu, lane a): row trailing "..." / right-click / phone long-press, desktop top bar "..." (B04, with Copy working directory; see SessionInfoContainer).
 * Menu items and disable rules live in model/sessionMenu.ts (mirroring chat/sessionMenu.tsx): active session cannot be deleted; busy states disable with reason (aria-describedby).
 * Rename / Delete use lane a's PiRenameDialog / PiDeleteDialog (PI_UI_IDS.rename / delete); Fork / Clone / Export / Tree / Compact open lane c's dialog family.
 * Mounted in desktop overlay slot and phone sheet slot; renders nothing when no menu/dialog/sheet is open.
 * Live desktop row menus use Radix inside PiSidebar (SessionRowMenu); static mode (#/live comparison) positions the menu next to the target row here.
 */
export function SessionMenuContainer(props: PiContainerProps) {
  const { ui, act, variant } = props
  const phone = variant === "phone"
  const isStatic = usePiStatic()
  const piSettings = usePiSettingsPrefs()
  const syncDeleteSession = piSettings.syncDeleteSession
  const dialog = piDialogOf(props)
  const close = () => closePiDialog(props)

  if (dialog?.id === PI_UI_IDS.schedules) {
    const t = targetOf(props, dialog.arg, syncDeleteSession, dialog.session)
    if (!t) return null
    return <ScheduleListDialog key={t.row.id} {...props} t={t} onClose={close} />
  }
  if (dialog && (dialog.id === PI_UI_IDS.rename || dialog.id === PI_UI_IDS.delete ||
      (!dialog.session?.live && dialog.session && (dialog.id === PI_UI_IDS.fork || dialog.id === PI_UI_IDS.export)))) {
    const t = targetOf(props, dialog.arg, syncDeleteSession, dialog.session)
    if (!t) return null
    const disabled = t.model.items.delete
    return (
      <SessionActionDialog {...props}
        key={JSON.stringify([dialog.id, t.intent.ref])}
        id={dialog.id}
        intent={t.intent}
        syncDeleteSession={syncDeleteSession}
        deleteReason={disabled.disabled ? disabled.reason || __piT("This session cannot be deleted right now") : undefined}
        scheduleCount={t.scheduleCount}
        returnFocus={returnTo(t.row.id)}
      />
    )
  }

  if (phone && ui.sheet?.id === A_SESSION_MENU) {
    const t = targetOf(props, ui.sheet.arg, syncDeleteSession, ui.sheet.session)
    if (!t) return null
    const subtitle = sessionMenuSubtitleOf({
      deviceName: t.device?.name,
      directoryName: t.row.cwd ? piBaseName(t.row.cwd) : null,
      messageCount: t.row.messageCount,
      crossDevice: t.crossDevice,
    })
    return (
      <PiSheet
        title={t.session.title}
        subtitle={subtitle ?? undefined}
        returnFocus={returnTo(t.row.id)}
        onOpenChange={(open) => {
          if (!open) act.closeSheet()
        }}
      >
        <PiSessionMenu variant="phone" session={t.session} state={t.model.items} scheduleCount={t.scheduleCount} onSelect={(action) => runAction(props, t, action)} />
      </PiSheet>
    )
  }

  // Desktop static mode: per gallery screen a/session-menu, place the menu next to the target row (which keeps selected fill)
  if (!phone && isStatic && ui.menu?.id === A_SESSION_MENU) {
    const t = targetOf(props, ui.menu.arg, syncDeleteSession, ui.menu.session)
    if (!t) return null
    return (
      <AAnchored selector={`[data-pi-row="${t.row.id}"][data-context-target]`} place={(r) => ({ left: r.left + 128, top: r.top + 17 })}>
        <PiSessionMenu static variant="desktop" session={t.session} state={t.model.items} scheduleCount={t.scheduleCount} />
      </AAnchored>
    )
  }
  return null
}
