/**
 * Mobile Settings - About (compact mobile layout).
 *
 *   (o) Identity block / app version / local cache & clear / open-source licenses: local display and actions;
 *   (half) Relay version: read from handshake info (read-only);
 *   (*) pi version: reads get_host_diag.piVersion when device is online, "—" when offline/unsupported;
 *   (*) Export diagnostics: downloads JSON (host diag + relay / device / versions), allowlisted fields only;
 *   (*) Check for updates: queries GitHub Releases list and compares versions; handles 200 + [] when no release exists and explains CSP/network errors without faking up-to-date.
 *
 * Identity displays only the relay server name (serverDisplayName), never the user's real name.
 */
import { useEffect, useState } from "react"
import { PiMark } from "@/components/pi/shared"
import { useNow } from "@/pi/hooks/useNow"
import { normalizeHostDiag, type HostDiag } from "@/pi/model/hostDiag"
import { serverDisplayName } from "@/pi/model/serverName"
import { readActiveRelayUrl, relayDisplayHostFromUrl, relayHttpBaseFromUrl } from "@/relay/relayEndpoint"
import { CLIENT_VERSION } from "@/relay/protocol"
import { useSettings } from "../../SettingsContext.tsx"
import {
  OPEN_SOURCE_LICENSES,
  buildDiagnosticsExport,
  checkLatestRelease,
  fetchRelayHealthVersion,
  formatRelayVersionText,
} from "../../pages/aboutData.ts"
import { resolveSettingsPiRestartDevice, settingsPiRestartBannerOf } from "../../pages/settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "../../pages/settingsPiUpdate.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "../../pages/useSettingsPiRestart.tsx"
import { SettingsPiUpdateDialog, useSettingsPiUpdate } from "../../pages/useSettingsPiUpdate.tsx"
import {
  clearBrowserCaches,
  clearCacheStorage,
  downloadTextFile,
  formatCacheSize,
  measureBrowserCacheBytes,
  measureCacheBytes,
} from "../../pages/dataTools.ts"
import {
  MobileActionBar,
  MobileActionButton,
  MobileCard,
  MobileGroup,
  MobilePageBody,
  MobileReadOnlyRow,
  MobileRow,
} from "../atoms.tsx"
import { t } from "../../../../i18n/index.ts"

function hostname(): string {
  try {
    const custom = readActiveRelayUrl()
    if (custom) return relayDisplayHostFromUrl(custom)
    return typeof window === "undefined" ? "" : window.location.hostname
  } catch {
    return ""
  }
}

function localStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage
  } catch {
    return null
  }
}

export function AboutPage() {
  const { p, act, setPage } = useSettings()
  const { relay } = p
  const restart = useSettingsPiRestart(relay, act.notify)
  const piUpdate = useSettingsPiUpdate(relay, act.notify)
  const now = useNow(piUpdate.running ? 1000 : 60_000)
  const [licensesOpen, setLicensesOpen] = useState(false)
  const [armedClear, setArmedClear] = useState(false)
  const [cacheBytes, setCacheBytes] = useState<number | null>(null)
  const [diag, setDiag] = useState<{ deviceId: string; value: HostDiag | null } | null>(null)
  const [diagPhase, setDiagPhase] = useState<"idle" | "loading" | "ready" | "error">("idle")
  const [exporting, setExporting] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateText, setUpdateText] = useState("")
  const [relayHealthVersion, setRelayHealthVersion] = useState<string | null>(null)
  const relayVersion = formatRelayVersionText(relayHealthVersion, relay.serverProto)

  useEffect(() => {
    let active = true
    const httpBase = relayHttpBaseFromUrl(relay.relayUrl || readActiveRelayUrl())
    void fetchRelayHealthVersion(undefined, httpBase || undefined).then((info) => {
      if (active && info?.version) setRelayHealthVersion(info.version)
    })
    return () => {
      active = false
    }
  }, [relay.serverProto, relay.authed, relay.relayUrl])
  const cacheLabel = formatCacheSize(cacheBytes)

  useEffect(() => {
    let alive = true
    const localBytes = measureCacheBytes(localStore(), sessionStore())
    measureBrowserCacheBytes().then((browserBytes) => {
      if (alive) setCacheBytes(localBytes + browserBytes)
    })
    return () => {
      alive = false
    }
  }, [])

  // pi version comes strictly from get_host_diag; resolve an online device with the same target rule when none is explicitly selected.
  const resolvedTarget = resolveSettingsPiRestartDevice(relay)
  const selectedDevice = resolvedTarget ? (relay.devices.find((device) => device.id === resolvedTarget.id) ?? null) : null
  const diagDeviceId = selectedDevice?.online ? selectedDevice.id : null
  const sessionReady =
    relay.authed &&
    relay.browserOnline &&
    relay.online &&
    !!relay.roomId &&
    !(relay.lazySession && relay.lazySession.id === relay.roomId)
  const runDeviceCommand = typeof relay.runDeviceCommand === "function" ? relay.runDeviceCommand : null
  const runRoomCommand = relay.runCommand
  useEffect(() => {
    if (!diagDeviceId) return
    let alive = true
    setDiagPhase("loading")
    const command = runDeviceCommand
      ? runDeviceCommand(diagDeviceId, "get_host_diag")
      : sessionReady
        ? runRoomCommand("get_host_diag")
        : null
    if (!command) {
      setDiagPhase("error")
      return
    }
    void command.then(
      (data: unknown) => {
        if (!alive) return
        setDiag({ deviceId: diagDeviceId, value: normalizeHostDiag(data) })
        setDiagPhase("ready")
      },
      () => {
        if (!alive) return
        setDiag({ deviceId: diagDeviceId, value: null })
        setDiagPhase("error")
      },
    )
    return () => {
      alive = false
    }
  }, [diagDeviceId, runDeviceCommand, sessionReady, runRoomCommand])

  const clearCache = () => {
    if (!armedClear) {
      setArmedClear(true)
      window.setTimeout(() => setArmedClear(false), 3000)
      return
    }
    setArmedClear(false)
    const cleared = clearCacheStorage(localStore(), sessionStore())
    void clearBrowserCaches().then(() => {
      setCacheBytes(measureCacheBytes(localStore(), sessionStore()))
      act.notify(cleared ? t("Local cache cleared") : t("Local cache is already empty"))
    })
  }

  const effectiveDiag = diag && diag.deviceId === diagDeviceId ? diag.value : null

  const exportDiagnostics = async () => {
    if (exporting) return
    setExporting(true)
    // Include freshly fetched host diag when possible; if initial load hasn't arrived yet, fetch it once before exporting.
    let hostDiag = effectiveDiag
    if (!hostDiag && diagDeviceId) {
      const command = runDeviceCommand
        ? runDeviceCommand(diagDeviceId, "get_host_diag")
        : sessionReady
          ? runRoomCommand("get_host_diag")
          : null
      if (command) {
        try {
          hostDiag = normalizeHostDiag(await command)
          setDiag({ deviceId: diagDeviceId, value: hostDiag })
          setDiagPhase("ready")
        } catch {
          hostDiag = null
        }
      }
    }
    const file = buildDiagnosticsExport({
      hostDiag,
      relay: {
        serverName: relay.serverName,
        serverProto: relay.serverProto,
        relayVersion: relayHealthVersion,
        clientVersion: CLIENT_VERSION,
        browserOnline: relay.browserOnline,
        authed: relay.authed,
        deviceMode: relay.deviceMode,
      },
      devices: relay.devices,
      selectedDeviceId: selectedDevice?.id ?? relay.selectedDeviceId,
      appVersion: CLIENT_VERSION,
    })
    const ok = downloadTextFile(file.fileName, file.text, file.mime)
    setExporting(false)
    act.notify(ok ? t("Diagnostic info exported (excluding tokens and session contents)") : t("Could not download diagnostic file"), ok ? undefined : "warn")
  }

  const checkUpdate = async () => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    setUpdateText(t("Checking GitHub Releases…"))
    const result = await checkLatestRelease(CLIENT_VERSION)
    setCheckingUpdate(false)
    setUpdateText(result.text)
    act.notify(result.text, result.status === "error" ? "warn" : undefined)
  }

  const piVersion = effectiveDiag?.piVersion || piUpdate.update?.currentVersion || "—"
  const updateRow = settingsPiUpdateRowOf({
    target: piUpdate.target,
    checking: piUpdate.checking,
    update: piUpdate.update,
    checkError: piUpdate.checkError,
    status: piUpdate.status,
    otherRunning: restart.running,
    now,
  })
  const restartBanner = settingsPiRestartBannerOf({
    pendingRestart: restart.pendingRestart,
    phase: restart.phase,
    error: restart.error,
    canRestart: restart.target.canRestart,
    unsupportedReason: restart.target.reason,
  })
  const restartDescription = piUpdate.running
    ? t("Updating Pi. It will restart automatically when the update is complete.")
    : restartBanner.title !== t("Restart Pi")
      ? `${restartBanner.title} · ${restartBanner.description}`
      : restartBanner.description

  return (
    <MobilePageBody page="about">
      <MobileCard className="sm-identity">
        <span className="sm-identity-logo" aria-hidden="true">
          <PiMark size={48} />
        </span>
        <span className="sm-identity-copy">
          <span className="sm-identity-name">Pi-Remote</span>
        </span>
      </MobileCard>

      <MobileGroup label={t("Info")}>
        <MobileRow title={t("App version")}>
          <span className="sm-value">{CLIENT_VERSION}</span>
        </MobileRow>
        <MobileRow title={t("Relay server")}>
          <span className="sm-value">{serverDisplayName(relay.serverName, hostname())}</span>
        </MobileRow>
        <MobileRow title={t("Relay version")}>
          <span className="sm-value">{relayVersion}</span>
        </MobileRow>
        <MobileRow title={t("Pi version")}>
          <span className="sm-value">{!diagDeviceId ? "—" : diagPhase === "loading" && !piUpdate.update?.currentVersion ? t("Loading…") : piVersion}</span>
        </MobileRow>
      </MobileGroup>

      <MobileGroup label={t("Device operation and updates")}>
        <MobileActionBar description={restartDescription}>
          <MobileActionButton
            title={t("Update Pi")}
            label={updateRow.actionLabel}
            hint={updateRow.description}
            disabled={updateRow.disabled}
            onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
          />
          <MobileActionButton
            title={t("Restart Pi")}
            label={restart.running ? t("Restarting…") : restartBanner.buttonLabel}
            hint={restartDescription}
            disabled={restartBanner.buttonDisabled || piUpdate.running}
            onClick={restart.requestRestart}
          />
          <MobileActionButton
            title={t("Device updates and system operations")}
            label={t("System operations")}
            hint={t("Go to “Devices” to view the full version matrix, restart the device, or update device components")}
            onClick={() => setPage("devices")}
          />
        </MobileActionBar>
      </MobileGroup>
      <SettingsPiUpdateDialog viewport="phone" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="phone" restart={restart} />

      <MobileGroup label={t("Data")}>
        <MobileRow title={t("Local cache")} tooltip={t("Clearing only removes this browser’s local cache and does not affect session records on the device")}>
          <span className="sm-value">{cacheLabel}</span>
          <button type="button" className="sm-clear-button" onClick={clearCache}>
            {armedClear ? t("Click clear again") : t("Clear")}
          </button>
        </MobileRow>
      </MobileGroup>

      <MobileGroup label={t("Support")} tooltip={t("Export a redacted diagnostic JSON (excluding tokens and session content), check GitHub for new versions, or view open-source licenses")}>
        <MobileActionBar description={updateText || undefined}>
          <MobileActionButton
            title={t("Export diagnostics")}
            label={exporting ? t("Exporting…") : t("Export diagnostics")}
            hint={t("Download JSON: host diagnostics + relay / device / versions; excludes tokens and session content")}
            disabled={exporting}
            onClick={() => {
              void exportDiagnostics()
            }}
          />
          <MobileActionButton
            title={t("Check for updates")}
            label={checkingUpdate ? t("Checking…") : t("Check for updates")}
            hint={t("Fetch the latest version from GitHub Releases and compare it with the current version")}
            disabled={checkingUpdate}
            onClick={() => {
              void checkUpdate()
            }}
          />
          <MobileActionButton
            title={t("Open-source licenses")}
            label={licensesOpen ? t("Collapse licenses") : t("Open-source licenses")}
            ariaExpanded={licensesOpen}
            onClick={() => setLicensesOpen((open) => !open)}
          />
        </MobileActionBar>
      </MobileGroup>

      {licensesOpen ? (
        <MobileGroup label={t("Open-source licenses")}>
          {OPEN_SOURCE_LICENSES.map((item) => (
            <MobileReadOnlyRow key={item.name} title={item.name} value={item.license} />
          ))}
        </MobileGroup>
      ) : null}
    </MobilePageBody>
  )
}
