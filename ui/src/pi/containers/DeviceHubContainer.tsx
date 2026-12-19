import { useEffect, useMemo } from "react"
import { PiPhonePage } from "@/components/pi/shared"
import { PiDeviceHub } from "@/components/pi/shell"
import type { PiTheme } from "@/components/pi/shared/viewport"
import { bootInputOf, bootViewOf, relayHostOf } from "@/pi/model/boot"
import { deviceHubCardsOf, writeDeviceHubPicked } from "@/pi/model/deviceHub"
import { sidebarSessionsOf } from "@/pi/model/sidebarSource"
import { sidebarIdentityNameOf } from "@/pi/sidebar"
import { NoticeContainer } from "./NoticeContainer"
import { presetNewSession } from "./NewSessionContainer"
import { PairingContainer } from "./PairingContainer"
import { preloadSettingsPage } from "./SettingsRoute"
import { openPiDialog, PI_UI_IDS, type PiAppProps, type PiContainerProps, type PiVariant } from "./types"
import { t } from "../../i18n/index.ts"

/**
 * Post-login device hub container:
 * - Displays relay online status and status cards for every registered device;
 * - Selecting a device records tab selection (sessionStorage); jumps straight into chat if it has an active room,
 *   otherwise opens new-session view on desktop (keeping history in sidebar) or session list page on mobile;
 * - Mounts PairingContainer and NoticeContainer so users can pair new devices, open settings, or sign out before picking a device.
 */
export function DeviceHubContainer(props: PiAppProps & { variant: PiVariant; theme?: PiTheme }) {
  const { variant, ...app } = props
  const { relay, act } = app
  const p: PiContainerProps = { ...app, variant }
  const host = relayHostOf(relay.relayUrl || import.meta.env.VITE_RELAY_URL, location)
  const serverName = sidebarIdentityNameOf(relay.serverName, relay.relayDisplayHost || (typeof location === "undefined" ? "" : location.hostname))

  const allSessions = useMemo(
    () => sidebarSessionsOf(relay.devices, relay.rooms, relay.sessionsByDevice),
    [relay.devices, relay.rooms, relay.sessionsByDevice],
  )
  const boot = bootViewOf(bootInputOf(relay, allSessions.length))

  useEffect(() => {
    if (!relay.authed || !relay.online) return
    relay.refreshRemoteControllers?.()
    preloadSettingsPage(variant)
  }, [relay.authed, relay.online, variant])

  const cards = useMemo(
    () =>
      deviceHubCardsOf({
        devices: relay.devices,
        rooms: relay.rooms,
        sessionsByDevice: relay.sessionsByDevice,
        selectedDeviceId: relay.selectedDeviceId ?? null,
      }),
    [relay.devices, relay.rooms, relay.sessionsByDevice, relay.selectedDeviceId],
  )

  const markPicked = () => writeDeviceHubPicked(true, typeof sessionStorage === "undefined" ? null : sessionStorage)

  const selectDevice = (deviceId: string) => {
    markPicked()
    relay.selectDevice(deviceId)
    if (variant === "phone") {
      const currentOnDevice = Boolean(relay.roomId) && relay.rooms.some((r) => r.id === relay.roomId && r.deviceId === deviceId)
      if (currentOnDevice) {
        act.openSession()
      } else {
        act.setView("session")
        act.setPhonePage("list")
        act.closeDeviceHub()
      }
      return
    }
    const currentOnDevice = Boolean(relay.roomId) && relay.rooms.some((r) => r.id === relay.roomId && r.deviceId === deviceId)
    if (currentOnDevice) {
      act.openSession()
      return
    }
    const liveRoom = relay.rooms.find((r) => r.deviceId === deviceId && r.online && r.id !== relay.lazySession?.id)
    if (liveRoom) {
      relay.selectRoom(liveRoom.id)
      act.openSession()
      return
    }
    const dev = relay.devices.find((d) => d.id === deviceId)
    const devSessions = allSessions.filter((s) => s.deviceId === deviceId)
    if (dev?.online) {
      const folder = dev.projects[0] ?? devSessions[0]?.cwd ?? dev.browseRoots[0] ?? ""
      if (folder) presetNewSession(deviceId, folder)
      act.newSession()
      return
    }
    if (devSessions.length > 0) {
      relay.selectListedSession(devSessions[0])
      act.openSession()
      return
    }
    act.openSession()
  }

  const enterWorkspace = () => {
    markPicked()
    if (variant === "phone") {
      act.setView("session")
      act.setPhonePage(relay.roomId ? "chat" : "list")
      act.closeDeviceHub()
      return
    }
    if (relay.roomId) {
      act.openSession()
      return
    }
    const targetId = relay.selectedDeviceId ?? cards[0]?.id
    if (targetId) {
      selectDevice(targetId)
      return
    }
    act.openSession()
  }

  const hubNode = (
    <PiDeviceHub
      variant={variant}
      relayHost={host}
      serverName={serverName}
      relayOnline={relay.status === t("Connected")}
      bootKind={boot.kind}
      pairingSupported={relay.canManageDevices}
      cards={cards}
      remoteControllers={relay.remoteControllers}
      relayUrl={relay.relayUrl}
      viewerToken={relay.token || ""}
      onRefreshControllers={() => relay.refreshRemoteControllers?.()}
      onNotify={(title) => relay.pushNotice({ level: "info", title })}
      onSelectDevice={selectDevice}
      onPairDevice={() => openPiDialog(p, { id: PI_UI_IDS.pairing })}
      onOpenSettings={() => {
        act.openSettings()
      }}
      onEnterWorkspace={cards.length > 0 ? enterWorkspace : undefined}
      onLogout={() => {
        writeDeviceHubPicked(false, typeof sessionStorage === "undefined" ? null : sessionStorage)
        act.closeDeviceHub()
        relay.logout()
      }}
    />
  )

  if (variant === "phone") {
    return (
      <PiPhonePage
        className="pi-hub-surface"
        contentClassName="px-4 pt-5 pb-10"
        footer={
          relay.notices.length > 0 ? (
            <div data-pi-notice-slot="" data-pi-notice-placement="inline-dock" className="px-4 pt-2 pb-3">
              <NoticeContainer {...p} />
            </div>
          ) : undefined
        }
        sheet={<PairingContainer {...p} />}
      >
        {hubNode}
      </PiPhonePage>
    )
  }

  return (
    <div className="pi-hub-surface absolute inset-0 overflow-y-auto overscroll-contain">
      {relay.notices.length > 0 && (
        <div
          data-pi-notice-slot=""
          className="pointer-events-none fixed inset-x-0 top-3 z-(--cw-pi-z-raised) flex justify-center px-6"
        >
          <div className="pointer-events-auto max-w-full">
            <NoticeContainer {...p} />
          </div>
        </div>
      )}
      <div className="flex min-h-full items-center justify-center">{hubNode}</div>
      <PairingContainer {...p} />
    </div>
  )
}
