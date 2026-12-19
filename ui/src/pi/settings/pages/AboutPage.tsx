/**
 * Settings > About (design doc §13 / source settings-set-about.html).
 *
 * ○ Identity card / app version / relay server / local cache clear / OSS licenses: rendered locally in browser.
 * ◐ Relay version: protocol version from handshake shown read-only + "Bridge required"; never fabricates relay package version.
 * ● pi version: reads get_host_diag.piVersion on online device (device-level command); shows "—" when offline/unsupported.
 * ● Export diagnostics: downloads JSON (host diag + relay / device / version) with allowlisted fields, no tokens or chat bodies.
 * ● Check for updates: fetches GitHub Releases list and compares versions; returns 200 + [] when no releases (no fake 404),
 *   surfacing explicit network / CSP / 404 states instead of assuming up-to-date. Retries on error instead of marking "Reserved".
 */
import { useEffect, useState } from "react"
import { PiMark } from "@/components/pi/shared"
import { useNow } from "@/pi/hooks/useNow"
import { normalizeHostDiag, type HostDiag } from "@/pi/model/hostDiag"
import { serverDisplayName } from "@/pi/model/serverName"
import { readActiveRelayUrl, relayDisplayHostFromUrl, relayHttpBaseFromUrl } from "@/relay/relayEndpoint"
import { CLIENT_VERSION } from "@/relay/protocol"
import { useSettings } from "../SettingsContext"
import { SettingsHoverTitle, SettingsPageTitle, SettingsStatusBadge } from "../ui"
import {
  OPEN_SOURCE_LICENSES,
  buildDiagnosticsExport,
  checkLatestRelease,
  fetchRelayHealthVersion,
  formatRelayVersionText,
} from "./aboutData"
import { resolveSettingsPiRestartDevice, settingsPiRestartBannerOf } from "./settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "./settingsPiUpdate.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "./useSettingsPiRestart.tsx"
import { SettingsPiUpdateDialog, useSettingsPiUpdate } from "./useSettingsPiUpdate.tsx"
import {
  clearBrowserCaches,
  clearCacheStorage,
  downloadTextFile,
  formatCacheSize,
  measureBrowserCacheBytes,
  measureCacheBytes,
} from "./dataTools"
import "./about.css"
import { t } from "../../../i18n/index.ts"

function hostname(): string {
  try {
    const custom = readActiveRelayUrl()
    if (custom) return relayDisplayHostFromUrl(custom)
    return typeof window === "undefined" ? "" : window.location.hostname
  } catch {
    return ""
  }
}

function AboutValueRow({
  label,
  value,
  status,
}: {
  label: string
  value: string
  status?: "bridge" | "reserved"
}) {
  const inert = status === "bridge" || status === "reserved"
  return (
    <div className="settings-about-row" data-settings-status={status} data-settings-inert={inert ? "true" : undefined}>
      <span className="settings-about-key">{label}</span>
      <span className="settings-about-value">
        {status ? <SettingsStatusBadge status={status} /> : null}
        {value}
      </span>
    </div>
  )
}

function initialCacheBytes(): number | null {
  try {
    if (typeof window === "undefined") return null
    return measureCacheBytes(window.localStorage, window.sessionStorage)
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
  // Measure synchronous localStorage cache first; effect fills in CacheStorage so first paint avoids "Loading...".
  const [cacheBytes, setCacheBytes] = useState<number | null>(initialCacheBytes)
  const [clearing, setClearing] = useState(false)
  const [licensesOpen, setLicensesOpen] = useState(false)
  const [diag, setDiag] = useState<{ deviceId: string; value: HostDiag | null } | null>(null)
  const [diagPhase, setDiagPhase] = useState<"idle" | "loading" | "ready" | "error">("idle")
  const [exporting, setExporting] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateText, setUpdateText] = useState("")
  const [relayHealthVersion, setRelayHealthVersion] = useState<string | null>(null)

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

  const refreshCache = async () => {
    let local = 0
    try {
      local = measureCacheBytes(window.localStorage, window.sessionStorage)
    } catch {
      local = 0
    }
    const extra = await measureBrowserCacheBytes()
    return local + extra
  }

  useEffect(() => {
    let alive = true
    void refreshCache().then((bytes) => {
      if (alive) setCacheBytes(bytes)
    })
    return () => {
      alive = false
    }
    // Measure once on mount; clear action refreshes it directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // pi version comes solely from get_host_diag; anchor to online device using the same target resolution when none is explicitly selected.
  const resolvedTarget = resolveSettingsPiRestartDevice(relay)
  const selectedDevice = resolvedTarget ? (relay.devices.find((device) => device.id === resolvedTarget.id) ?? null) : null
  const diagDeviceId = selectedDevice?.online ? selectedDevice.id : null
  const sessionReady =
    relay.authed &&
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

  const clearCache = async () => {
    if (clearing) return
    setClearing(true)
    try {
      clearCacheStorage(window.localStorage, window.sessionStorage)
    } catch {
      // Privacy mode / disabled storage: still clear CacheStorage even if localStorage clearing throws.
    }
    await clearBrowserCaches()
    setCacheBytes(await refreshCache())
    setClearing(false)
    act.notify(t("Local cache cleared. Session records on the device are unaffected."))
  }

  const effectiveDiag = diag && diag.deviceId === diagDeviceId ? diag.value : null

  const exportDiagnostics = async () => {
    if (exporting) return
    setExporting(true)
    // Include fresh host diag in export; if initial read hasn't returned yet, fetch once before exporting.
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
    act.notify(
      ok ? t("Diagnostic info exported (excluding tokens and session contents)") : t("Could not download diagnostic file"),
      ok ? undefined : "warn",
    )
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

  const relayVersion = formatRelayVersionText(relayHealthVersion, relay.serverProto)
  const server = serverDisplayName(relay.serverName, hostname())
  const piVersion = effectiveDiag?.piVersion || piUpdate.update?.currentVersion || "—"
  const piVersionText = !diagDeviceId ? "—" : diagPhase === "loading" && !piUpdate.update?.currentVersion ? t("Loading…") : piVersion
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
    <div className="settings-page settings-about" data-settings-page="about">
      <SettingsPageTitle title={t("About")} />

      <div className="settings-about-ident">
        <span className="settings-about-tile" aria-hidden="true">
          <PiMark size={52} />
        </span>
        <span>
          <span className="settings-about-appname">Pi-Remote</span>
        </span>
      </div>

      <div className="settings-about-panel settings-about-panel--info" aria-label={t("App information")}>
        <AboutValueRow label={t("App version")} value={CLIENT_VERSION} />
        <AboutValueRow label={t("Relay server")} value={server} />
        <AboutValueRow label={t("Relay version")} value={relayVersion} />
        <AboutValueRow label={t("Pi version")} value={piVersionText} />
      </div>

      <h2 className="settings-group-label">{t("Device operation and updates")}</h2>
      <div className="settings-about-panel" aria-label={t("Device operation and updates")}>
        <div className="settings-about-row settings-about-row--desc settings-about-row--bar">
          <span className="settings-about-text">
            <span className="settings-about-rd">{restart.pendingRestart ? restartDescription : updateRow.description}</span>
          </span>
          <span className="settings-about-actions">
            <button
              type="button"
              className={updateRow.canUpdate ? "settings-about-button is-primary" : "settings-about-button"}
              title={t("Update Pi")}
              disabled={updateRow.disabled}
              onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
            >
              {updateRow.canUpdate ? updateRow.actionLabel : piUpdate.checking ? t("Checking…") : piUpdate.running ? t("Updating…") : t("Check for updates")}
            </button>
            <button
              type="button"
              className={restart.pendingRestart ? "settings-about-button is-primary" : "settings-about-button"}
              title={t("Restart Pi")}
              disabled={restartBanner.buttonDisabled || piUpdate.running}
              onClick={restart.requestRestart}
            >
              {restart.running ? t("Restarting…") : restartBanner.buttonLabel}
            </button>
            <button
              type="button"
              className="settings-about-button"
              title={t("Device updates and system operations")}
              onClick={() => setPage("devices")}
            >{t("System operations")}</button>
          </span>
        </div>
      </div>
      <SettingsPiUpdateDialog viewport="desktop" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="desktop" restart={restart} />

      <h2 className="settings-group-label">{t("Data")}</h2>
      <div className="settings-about-panel" aria-label={t("Data")}>
        <div className="settings-about-row settings-about-row--desc">
          <span className="settings-about-text">
            <span className="settings-about-kd">
              <SettingsHoverTitle tooltip={t("Clearing only removes this browser’s local cache and does not affect session records on the device")}>{t("Local cache")}</SettingsHoverTitle>
            </span>
          </span>
          <span className="settings-about-row-end">
            <span className="settings-about-value">{cacheBytes == null ? t("Loading…") : formatCacheSize(cacheBytes)}</span>
            <button
              type="button"
              className="settings-about-button"
              disabled={clearing}
              onClick={() => {
                void clearCache()
              }}
            >
              {clearing ? t("Clearing…") : t("Clear cache")}
            </button>
          </span>
        </div>
      </div>

      <h2 className="settings-group-label">
        <SettingsHoverTitle tooltip={t("Export a redacted diagnostic JSON (excluding tokens and session content), check GitHub for new versions, or view open-source licenses")}>{t("Support")}</SettingsHoverTitle>
      </h2>
      <div className="settings-about-panel" aria-label={t("Support")}>
        <div className="settings-about-row settings-about-row--desc settings-about-row--bar">
          <span className="settings-about-text">
            {updateText ? <span className="settings-about-rd">{updateText}</span> : null}
          </span>
          <span className="settings-about-actions">
            <button
              type="button"
              className="settings-about-button"
              disabled={exporting}
              title={t("Download JSON: host diagnostics + relay / device / versions; excludes tokens and session content")}
              onClick={() => {
                void exportDiagnostics()
              }}
            >
              {exporting ? t("Exporting…") : t("Export diagnostics")}
            </button>
            <button
              type="button"
              className="settings-about-button"
              disabled={checkingUpdate}
              title={t("Fetch the latest version from GitHub Releases and compare it with the current version")}
              onClick={() => {
                void checkUpdate()
              }}
            >
              {checkingUpdate ? t("Checking…") : t("Check for updates")}
            </button>
            <button
              type="button"
              className="settings-about-button"
              aria-expanded={licensesOpen}
              onClick={() => setLicensesOpen((open) => !open)}
            >
              {licensesOpen ? t("Collapse licenses") : t("Open-source licenses")}
            </button>
          </span>
        </div>
      </div>

      {licensesOpen ? (
        <section className="settings-about-licenses" aria-label={t("Open-source licenses")}>
          <h3 className="settings-about-licenses-title">{t("Open-source licenses")}</h3>
          <ul className="settings-about-licenses-list">
            {OPEN_SOURCE_LICENSES.map((item) => (
              <li key={item.name}>
                <span>{item.name}</span>
                <span>{item.license}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
