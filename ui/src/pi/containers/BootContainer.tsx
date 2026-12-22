import { useMemo } from "react"
import { PiNoDevices } from "@/components/pi/shell"
import { PiButton, PiCenteredState, PiMark } from "@/components/pi/shared"
import { bootInputOf, bootViewOf, connectingText, relayHostOf } from "@/pi/model/boot"
import { sidebarSessionsOf } from "@/pi/model/sidebarSource"
import { openPiDialog, PI_UI_IDS, type PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Initial loading and empty states (plan §7.1 boot-loading / no-devices, lane a): authed / everConnected / sessionsLoading / devices / rooms / roomId,
 * matching legacy shell/Shell.tsx `firstDataReady` (model/boot.ts): before first connection, show only Spinner "Connecting to <host>..."
 * without flashing an empty session card before snapshot arrives (fixes U-12). When roster is active with no devices, show no-devices ("Pair new device" opens pairing modal, or setup hint if relay lacks device.token);
 * when devices exist but all are offline and no session is open, show "N devices offline".
 * Desktop renders in shell body; phone renders in list body (during initial connect phone list shows skeleton rows so this returns null). Normal state returns null.
 * `host` matches useRelay wsUrl. Deep-link 5s rule (mobile/model.ts) belongs to P6.2.
 */
export function BootContainer(props: PiContainerProps) {
  const { relay, variant } = props
  const phone = variant === "phone"
  const sessionCount = useMemo(
    () => sidebarSessionsOf(relay.devices, relay.rooms, relay.sessionsByDevice).length,
    [relay.devices, relay.rooms, relay.sessionsByDevice],
  )
  const view = bootViewOf(bootInputOf(relay, sessionCount))
  const pair = () => openPiDialog(props, { id: PI_UI_IDS.pairing })
  switch (view.kind) {
    case "connecting":
      if (phone) return null
      return (
        <div data-pi-boot="connecting" className="flex h-full items-center justify-center pb-16">
          <PiCenteredState
            spinner
            actions={!relay.authed ? (
              <PiButton kind="outline" data-cw-id="pi-connecting-switch-server" onClick={relay.logout}>
                {t("Switch server")}
              </PiButton>
            ) : undefined}
            title={<span className="font-normal text-(--cw-pi-text-secondary)">{connectingText(relayHostOf(relay.relayUrl || import.meta.env.VITE_RELAY_URL, location))}</span>}
          />
        </div>
      )
    case "no-devices":
      return phone ? (
        <PiNoDevices variant="phone" pairingSupported={view.pairing} onPair={pair} onGuide={pair} className="w-full px-0" />
      ) : (
        <div data-pi-boot="no-devices" className="flex h-full items-center justify-center pb-16">
          <PiNoDevices variant="desktop" pairingSupported={view.pairing} onPair={pair} onGuide={pair} />
        </div>
      )
    case "all-offline":
      return (
        <div data-pi-boot="all-offline" className={phone ? "w-full" : "flex h-full items-center justify-center pb-16"}>
          <PiCenteredState
            icon={<PiMark size={32} />}
            title={tpl`${view.count} devices disconnected`}
            body={t("Run deploy/attach.sh on your computer (Windows: deploy\\attach.cmd) to open the connection window. The session will appear here.")}
          />
        </div>
      )
    case "ready":
      return null
  }
}
