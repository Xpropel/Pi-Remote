import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { t } from "@/i18n"
import { normalizeHostDiag, type HostDiag } from "@/pi/model/hostDiag"
import { CLIENT_VERSION } from "@/relay/protocol"
import type { Relay } from "@/relay/useRelay"
import { buildDiagnosticsExport } from "./aboutData"
import { downloadTextFile } from "./dataTools"
import { resolveSettingsPiRestartDevice } from "./settingsPiRestart"

type Display = { target: string; piVersion: string }
type Notify = (message: string, tone?: "warn" | "bad") => void

/** Version display and on-demand user export share target selection. Only
 * the version is cached. A download always asks for a new, matching reply. */
export function useAboutDiagnostics(relay: Relay, relayVersion: string | null, notify: Notify) {
  const selected = resolveSettingsPiRestartDevice(relay)
  const deviceId = selected?.id ?? relay.selectedDeviceId ?? ""
  const ready = !!(deviceId && selected?.online && relay.authed && relay.browserOnline)
  const target = JSON.stringify([relay.relayUrl, deviceId])
  const [display, setDisplay] = useState<Display | null>(null)
  const [notice, setNotice] = useState<{ target: string; text: string } | null>(null)
  const [exporting, setExporting] = useState(false)
  const reading = useRef(false)
  const ticket = useRef(0)
  const current = useRef<{ target: string; relay: Relay; version: string | null; ready: boolean } | null>(null)
  useLayoutEffect(() => {
    current.current = { target, relay, version: relayVersion, ready }
    return () => { current.current = null }
  })

  const { runDeviceCommand, runCommand } = relay
  const roomReady = relay.online && !!relay.roomId && relay.lazySession?.id !== relay.roomId
  const read = useCallback(async (): Promise<HostDiag | null> => {
    if (!ready) return null
    try {
      const raw = runDeviceCommand
        ? await runDeviceCommand(deviceId, "get_host_diag")
        : roomReady ? await runCommand("get_host_diag") : null
      return normalizeHostDiag(raw)
    } catch { return null }
  }, [ready, deviceId, runDeviceCommand, roomReady, runCommand])

  useEffect(() => {
    const id = ++ticket.current
    void read().then(diag => {
      if (id === ticket.current && current.current?.target === target) {
        setDisplay({ target, piVersion: diag?.piVersion || "" })
      }
    })
    return () => { ticket.current++ }
  }, [read, target])

  const exportDiagnostics = async () => {
    if (reading.current) return
    reading.current = true
    setNotice(null)
    setExporting(true)
    const id = ++ticket.current
    try {
      const latest = await read()
      const active = current.current
      if (!active) return
      if (active.target !== target) {
        notify(t("The selected computer changed. Export again to include the new computer."), "warn")
        return
      }
      const hostDiag = active.ready && id === ticket.current ? latest : null
      if (id === ticket.current) setDisplay({ target, piVersion: hostDiag?.piVersion || "" })
      const live = active.relay
      const file = buildDiagnosticsExport({
        hostDiag,
        relay: {
          serverName: null, serverProto: live.serverProto, relayVersion: active.version, clientVersion: CLIENT_VERSION,
          browserOnline: live.browserOnline, authed: live.authed, deviceMode: live.deviceMode,
        },
        devices: live.devices,
        selectedDeviceId: deviceId,
        appVersion: CLIENT_VERSION,
      })
      if (!downloadTextFile(file.fileName, file.text, file.mime)) throw new Error()
      setNotice({ target, text: hostDiag
        ? t("Diagnostic summary downloaded. Names, IDs and logs were omitted.")
        : t("Summary downloaded without computer details. Reconnect and export again for a full check.") })
    } catch {
      if (current.current) notify(t("Could not download diagnostic file"), "bad")
    } finally {
      reading.current = false
      if (current.current) setExporting(false)
    }
  }
  return {
    exportNotice: notice?.target === target ? notice.text : "",
    clearExportNotice: () => setNotice(null),
    exporting, exportDiagnostics, diagDeviceId: ready ? deviceId : null,
    loading: ready && display?.target !== target,
    version: ready && display?.target === target ? display.piVersion : "",
  }
}
