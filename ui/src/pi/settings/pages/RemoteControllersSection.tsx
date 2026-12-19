/**
 * Settings > Devices · Remote controller devices (Pi remotes: Web / mobile / tablet) and "Add controller" QR share panel.
 * Desktop and Mobile DevicesPage share the same data surface (relay.remoteControllers) and QR generation logic.
 * Strictly avoid hex / rgb color literals in the whole component; consume --st-* tokens and named colors only.
 */
import { useEffect, useMemo, useState } from "react"
import { Check, ChevronRight, Copy, Download, Globe, QrCode, RefreshCw, Smartphone, Tablet, X } from "lucide-react"
import { PiMiddleTruncate, PiSegmentedControl } from "@/components/pi/shared"
import { qrToSvgDataUrl, renderQrToPngBlob } from "@/lib/qrEncode"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import {
  buildControllerAccessOptions,
  buildControllerJoinPayload,
  buildLocalFallbackControllersState,
  isLoopbackOrigin,
  normalizeOriginUrl,
  type ControllerAccessOption,
  type ControllerQrMode,
  type RemoteController,
  type RemoteControllerAppKind,
  type RemoteControllerCategory,
} from "@/relay/controllers"
import { useNow } from "@/pi/hooks/useNow"
import { isAndroidNative, nativeCopyText, nativeSaveFile } from "@/platform/android"
import { useSettings } from "../SettingsContext"
import { SettingsGroup, SettingsStatusDot } from "../ui"
import { lastOnlineTextOf } from "./devicesLogic"
import { MobileActionRow, MobileCard, MobileGroup, MobileTag } from "../mobile/atoms"
import { t, tpl } from "../../../i18n/index.ts"

function ControllerGlyph({ category, size = 18 }: { category: RemoteControllerCategory; size?: number }) {
  const Icon = category === "phone" ? Smartphone : category === "tablet" ? Tablet : Globe
  return <Icon size={size} strokeWidth={1.7} aria-hidden="true" />
}

function appKindLabelOf(appKind: RemoteControllerAppKind): string {
  if (appKind === "android_app") return "Android App"
  if (appKind === "ios_app") return "iOS App"
  if (appKind === "pwa") return "PWA"
  return "Web"
}

function categoryLabelOf(category: RemoteControllerCategory): string {
  if (category === "phone") return t("Phone")
  if (category === "tablet") return t("Tablet")
  return "Web"
}

async function copyTextFallback(text: string): Promise<boolean> {
  const nativeCopied = await nativeCopyText(text)
  if (nativeCopied !== null) return nativeCopied
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    )
  }
  try {
    if (typeof document === "undefined") return false
    const ta = document.createElement("textarea")
    ta.value = text
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : ""
      const idx = result.indexOf(",")
      resolve(idx >= 0 ? result.slice(idx + 1) : result)
    }
    reader.onerror = () => reject(reader.error || new Error("read failed"))
    reader.readAsDataURL(blob)
  })
}

function useRemoteControllersData() {
  const { p } = useSettings()
  const { relay } = p
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    if (!relay.authed || !relay.online) return
    relay.refreshRemoteControllers?.()
  }, [relay.authed, relay.online])

  const state = useMemo(() => {
    const live = relay.remoteControllers
    if (live && live.loaded) return live
    return buildLocalFallbackControllersState()
  }, [relay.remoteControllers])

  const accessOptions = useMemo(
    () =>
      buildControllerAccessOptions(state.access, {
        relayUrl: relay.relayUrl,
      }),
    [state.access, relay.relayUrl],
  )

  const refresh = () => {
    if (refreshing) return
    const sent = relay.refreshRemoteControllers?.()
    if (!sent) return
    setRefreshing(true)
    window.setTimeout(() => setRefreshing(false), 600)
  }

  return {
    relay,
    state,
    accessOptions,
    refreshing,
    refresh,
    viewerToken: relay.token || "",
    serverName: state.access.serverName || relay.serverName || "",
  }
}

interface ControllerQrPanelProps {
  variant: "desktop" | "mobile"
  options: readonly ControllerAccessOption[]
  viewerToken: string
  serverName: string
  onClose: () => void
  onNotify: (message: string) => void
}

function ControllerQrPanel({
  variant,
  options,
  viewerToken,
  serverName,
  onClose,
  onNotify,
}: ControllerQrPanelProps) {
  const hasToken = Boolean(viewerToken.trim())
  const [selectedUrl, setSelectedUrl] = useState(() => options[0]?.url ?? "")
  const [customOpen, setCustomOpen] = useState(false)
  const [customInput, setCustomInput] = useState("")
  const [mode, setMode] = useState<ControllerQrMode>(() => (hasToken ? "join" : "url"))
  const [copiedKind, setCopiedKind] = useState<"payload" | "url" | null>(null)
  const [savingPng, setSavingPng] = useState(false)

  useEffect(() => {
    if (!options.length) return
    if (!selectedUrl || !options.some((opt) => opt.url === selectedUrl)) {
      setSelectedUrl(options[0].url)
    }
  }, [options, selectedUrl])

  useEffect(() => {
    if (!hasToken && mode === "join") setMode("url")
  }, [hasToken, mode])

  const customNormalized = customOpen ? normalizeOriginUrl(customInput) : ""
  const activeOrigin = customNormalized || selectedUrl || options[0]?.url || ""
  const onlyLoopback = Boolean(activeOrigin && isLoopbackOrigin(activeOrigin))

  const qrPayload = useMemo(
    () => buildControllerJoinPayload(activeOrigin, { mode, viewerToken: hasToken ? viewerToken : "", serverName }),
    [activeOrigin, mode, hasToken, viewerToken, serverName],
  )

  const qrDataUrl = useMemo(() => (qrPayload ? qrToSvgDataUrl(qrPayload) : ""), [qrPayload])

  const copyPayload = (kind: "payload" | "url") => {
    const text = kind === "url" ? activeOrigin : qrPayload
    if (!text) return
    void copyTextFallback(text).then((ok) => {
      if (ok) {
        hapticSuccess()
        setCopiedKind(kind)
        onNotify(kind === "url" ? t("Copied plain URL") : mode === "app" ? t("Copied App deep link") : t("Copied one-tap join link"))
        window.setTimeout(() => setCopiedKind((cur) => (cur === kind ? null : cur)), 1800)
      } else {
        onNotify(t("Copy failed, please copy the URL manually"))
      }
    })
  }

  const downloadQrImage = () => {
    if (!qrPayload || savingPng) return
    setSavingPng(true)
    void renderQrToPngBlob(qrPayload, 640)
      .then(async (blob) => {
        if (!blob) {
          onNotify(t("Failed to generate QR code image"))
          return
        }
        if (isAndroidNative()) {
          const base64 = await blobToBase64(blob)
          const res = await nativeSaveFile({
            name: "pi-remote-controller-qr.png",
            mimeType: "image/png",
            encoding: "base64",
            data: base64,
          })
          if (res?.saved) onNotify(t("Saved QR code image — ready to share and scan on mobile"))
          else onNotify(t("Failed to generate QR code image"))
          return
        }
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = "pi-remote-controller-qr.png"
        document.body.appendChild(anchor)
        anchor.click()
        document.body.removeChild(anchor)
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        onNotify(t("Saved QR code image — ready to share and scan on mobile"))
      })
      .finally(() => setSavingPng(false))
  }

  const clsPrefix = variant === "mobile" ? "sm-ctrl-qr" : "settings-ctrl-qr"

  return (
    <div className={`${clsPrefix} pi-anim-panel`} data-controller-qr-panel="">
      <div className={`${clsPrefix}-head`}>
        <div className={`${clsPrefix}-title-wrap`}>
          <span className={`${clsPrefix}-title`}>{t("Scan QR to add controller device")}</span>
          <span className={`${clsPrefix}-sub`}>{t("Scan with another phone, tablet, or browser camera / Pi-Remote App to join quickly")}</span>
        </div>
        <button
          type="button"
          className={`${clsPrefix}-close`}
          aria-label={t("Close QR panel")}
          onClick={() => {
            hapticSelection()
            onClose()
          }}
        >
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {/* Mode toggle: shared sliding segmented control (One-tap QR join / App direct code / URL only) */}
      <div className={`${clsPrefix}-modes`}>
        <PiSegmentedControl
          ariaLabel={t("QR code type")}
          value={mode}
          onChange={setMode}
          fullWidth={variant === "mobile"}
          options={
            hasToken
              ? [
                  { value: "join", label: t("One-scan join") },
                  { value: "app", label: t("App deep link") },
                  { value: "url", label: t("URL only") },
                ]
              : [
                  { value: "app", label: t("App deep link") },
                  { value: "url", label: t("URL only") },
                ]
          }
        />
      </div>

      {/* Access URL selector (public/temporary domain and LAN IP delivered by deployment) */}
      {options.length > 0 ? (
        <div className={`${clsPrefix}-sources`}>
          {options.map((opt) => {
            const active = !customNormalized && activeOrigin === opt.url
            return (
              <button
                key={opt.url}
                type="button"
                className={`${clsPrefix}-source${active ? " is-active" : ""}`}
                onClick={() => {
                  hapticSelection()
                  setCustomOpen(false)
                  setSelectedUrl(opt.url)
                }}
              >
                <span className={`${clsPrefix}-source-badge`}>{opt.badge}</span>
                <span className={`${clsPrefix}-source-url`}>
                  <PiMiddleTruncate text={opt.url} maxChars={34} mono />
                </span>
              </button>
            )
          })}
          <button
            type="button"
            className={`${clsPrefix}-source${customOpen ? " is-active" : ""}`}
            onClick={() => {
              hapticSelection()
              setCustomOpen((prev) => !prev)
            }}
          >
            <span className={`${clsPrefix}-source-badge`}>{t("Custom")}</span>
            <span className={`${clsPrefix}-source-url`}>{t("Enter temporary tunnel URL")}</span>
          </button>
        </div>
      ) : null}

      {customOpen ? (
        <div className={`${clsPrefix}-custom`}>
          <input
            type="url"
            inputMode="url"
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
            placeholder={t("https://xxxx.trycloudflare.com or https://xxxx.cpolar.top")}
            aria-label={t("Custom public or temporary tunnel URL")}
            className={`${clsPrefix}-custom-input`}
          />
          {customInput.trim() && !customNormalized ? (
            <span className={`${clsPrefix}-warn`}>{t("Enter a full URL starting with http:// or https://")}</span>
          ) : null}
        </div>
      ) : null}

      {onlyLoopback ? (
        <div className={`${clsPrefix}-warn`}>{t("Only a local loopback address was detected, which other devices cannot reach. Enable a temporary tunnel (--tunnel) on the host, use a LAN IP, or click Custom above to enter your tunnel URL.")}</div>
      ) : null}

      {/* QR code body */}
      <div className={`${clsPrefix}-body`}>
        <div className={`${clsPrefix}-card`}>
          {qrDataUrl ? (
            <img src={qrDataUrl} alt={t("Add controller device QR code")} className={`${clsPrefix}-img`} />
          ) : (
            <div className={`${clsPrefix}-empty`}>{t("No reachable URL available")}</div>
          )}
        </div>
        {activeOrigin ? <div className={`${clsPrefix}-url`}>{activeOrigin}</div> : null}
        <div className={`${clsPrefix}-actions`}>
          <button
            type="button"
            className={`${clsPrefix}-btn is-primary`}
            disabled={!qrPayload}
            onClick={() => copyPayload("payload")}
          >
            {copiedKind === "payload" ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
            <span>
              {copiedKind === "payload"
                ? t("Copied")
                : mode === "url"
                  ? t("Copy URL")
                  : mode === "app"
                    ? t("Copy App link")
                    : t("Copy join link")}
            </span>
          </button>
          {mode !== "url" ? (
            <button type="button" className={`${clsPrefix}-btn`} disabled={!activeOrigin} onClick={() => copyPayload("url")}>
              {copiedKind === "url" ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
              <span>{copiedKind === "url" ? t("Copied") : t("Copy URL only")}</span>
            </button>
          ) : null}
          <button type="button" className={`${clsPrefix}-btn`} disabled={!qrDataUrl || savingPng} onClick={downloadQrImage}>
            <Download size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{savingPng ? t("Saving…") : t("Save QR")}</span>
          </button>
        </div>
        <p className={`${clsPrefix}-note`}>
          {mode === "join"
            ? t("The one-scan join QR passes the viewer token via the #t= fragment (never sent to proxy logs). Share only with your own trusted devices.")
            : mode === "app"
              ? t("The native App QR (pi-remote://) opens the installed Android / iOS Pi-Remote App directly and fills the connection settings.")
              : t("This QR contains only the server URL (no viewer token). Enter the viewer token manually on the new device after scanning.")}
        </p>
      </div>
    </div>
  )
}

function controllerStatusLine(ctrl: RemoteController, now: number): string {
  const parts = [t("Online"), categoryLabelOf(ctrl.category)]
  const connected = lastOnlineTextOf(ctrl.connectedAt, now)
  if (connected) parts.push(tpl`Connected ${connected}`)
  return parts.join(" · ")
}

export function DesktopRemoteControllersSection() {
  const { act } = useSettings()
  const now = useNow(60_000)
  const { state, accessOptions, refreshing, refresh, viewerToken, serverName } = useRemoteControllersData()
  const [qrOpen, setQrOpen] = useState(false)

  return (
    <SettingsGroup
      label={t("Remote control devices")}
      tooltip={t("Shows remote control clients currently connected to the relay (Web browsers, phones, tablets, and native apps). Click Add controller device to generate a QR code to scan or share.")}
    >
      <div className="settings-ctrl-summary" data-remote-controllers-summary="">
        <div className="settings-ctrl-pills">
          <span className="settings-ctrl-pill">
            <Globe size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{tpl`${state.counts.web} Web`}</span>
          </span>
          <span className="settings-ctrl-pill">
            <Smartphone size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{tpl`${state.counts.phone} Phone`}</span>
          </span>
          <span className="settings-ctrl-pill">
            <Tablet size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{tpl`${state.counts.tablet} Tablet`}</span>
          </span>
        </div>
        <button
          type="button"
          className="settings-device-action"
          disabled={refreshing}
          onClick={refresh}
          title={t("Refresh currently online remote controllers and deployment access URLs")}
        >
          <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
          <span className="settings-ctrl-refresh-text">{refreshing ? t("Refreshing…") : t("Refresh")}</span>
        </button>
      </div>

      {!state.supported ? (
        <div className="settings-ctrl-legacy-hint">{t("This relay server has not been upgraded to v2.2.2 yet, so only this device is shown. Upgrade the deployed relay to see all online Web, phone, and tablet controllers in real time.")}</div>
      ) : null}

      {state.controllers.length === 0 ? (
        <div className="settings-row">
          <span className="settings-device-empty">{t("No online remote control devices")}</span>
        </div>
      ) : (
        state.controllers.map((ctrl) => (
          <div className="settings-device-row" key={ctrl.id} data-remote-controller={ctrl.id}>
            <span className="settings-device-icon" aria-hidden="true">
              <ControllerGlyph category={ctrl.category} size={18} />
            </span>
            <span className="settings-device-meta">
              <span className="settings-device-name">
                <span>{ctrl.label}</span>
                {ctrl.self ? <span className="settings-device-default">{t("This device")}</span> : null}
                <span className="settings-ctrl-tag">{appKindLabelOf(ctrl.appKind)}</span>
              </span>
              <span className="settings-device-status">
                <SettingsStatusDot tone="online" />
                <span>{controllerStatusLine(ctrl, now)}</span>
              </span>
            </span>
          </div>
        ))
      )}

      <button
        type="button"
        className="settings-device-add settings-device-add--divided"
        data-add-controller-btn=""
        aria-expanded={qrOpen}
        onClick={() => setQrOpen((prev) => !prev)}
      >
        <span className="settings-device-icon" aria-hidden="true">
          <QrCode size={17} strokeWidth={1.8} />
        </span>
        <span className="settings-device-meta">
          <span className="settings-device-name">{t("Add controller device")}</span>
          <span className="settings-device-add-desc">{t("Generate a QR code for phones, tablets, or browsers to scan or share")}</span>
        </span>
        <ChevronRight
          size={15}
          strokeWidth={2}
          aria-hidden="true"
          className={`settings-device-chevron${qrOpen ? " is-open" : ""}`}
        />
      </button>

      {qrOpen ? (
        <ControllerQrPanel
          variant="desktop"
          options={accessOptions}
          viewerToken={viewerToken}
          serverName={serverName}
          onClose={() => setQrOpen(false)}
          onNotify={(msg) => act.notify(msg)}
        />
      ) : null}
    </SettingsGroup>
  )
}

export function MobileRemoteControllersSection() {
  const { act } = useSettings()
  const now = useNow(60_000)
  const { state, accessOptions, refreshing, refresh, viewerToken, serverName } = useRemoteControllersData()
  const [qrOpen, setQrOpen] = useState(false)

  return (
    <MobileGroup
      label={t("Remote control devices")}
      tooltip={t("Shows remote controllers currently connected to the relay (Web, phone, tablet, and native apps). Tap Add controller device to generate a QR code to scan or share.")}
      stacked
    >
      <MobileCard>
        <div className="sm-ctrl-summary" data-remote-controllers-summary="">
          <div className="sm-ctrl-pills">
            <span className="sm-ctrl-pill">{tpl`${state.counts.web} Web`}</span>
            <span className="sm-ctrl-pill">{tpl`${state.counts.phone} Phone`}</span>
            <span className="sm-ctrl-pill">{tpl`${state.counts.tablet} Tablet`}</span>
          </div>
          <button type="button" className="sm-device-action" disabled={refreshing} onClick={refresh}>
            {refreshing ? t("Refreshing…") : t("Refresh")}
          </button>
        </div>

        {!state.supported ? (
          <div className="sm-ctrl-legacy-hint">{t("This relay server has not been upgraded to v2.2.2 yet, so only this device is shown. Upgrade the deployed relay to see all online controllers in real time.")}</div>
        ) : null}

        {state.controllers.map((ctrl) => (
          <div key={ctrl.id} className="sm-device" data-remote-controller={ctrl.id}>
            <div className="sm-device-head">
              <SettingsStatusDot tone="online" />
              <span className="sm-device-name">{ctrl.label}</span>
              {ctrl.self ? <MobileTag>{t("This device")}</MobileTag> : null}
              <MobileTag>{appKindLabelOf(ctrl.appKind)}</MobileTag>
            </div>
            <div className="sm-device-meta">
              <span>{controllerStatusLine(ctrl, now)}</span>
            </div>
          </div>
        ))}
      </MobileCard>

      <MobileCard>
        <MobileActionRow
          title={t("Add controller device")}
          description={t("Generate a QR code for phones, tablets, or browsers to scan and join")}
          onClick={() => setQrOpen((prev) => !prev)}
        />
        {qrOpen ? (
          <ControllerQrPanel
            variant="mobile"
            options={accessOptions}
            viewerToken={viewerToken}
            serverName={serverName}
            onClose={() => setQrOpen(false)}
            onNotify={(msg) => act.notify(msg)}
          />
        ) : null}
      </MobileCard>
    </MobileGroup>
  )
}
