import { useEffect, useMemo, useState, type CSSProperties } from "react"
import { cn } from "@/lib/utils"
import { Check, Copy, Download, Globe, QrCode, RefreshCw, Smartphone, Tablet, X } from "@/components/kit/icons"
import { PiActionButton, PiMiddleTruncate, PiNumberTicker, PiSegmentedControl, PiSplitButton } from "@/components/pi/shared"
import { qrToSvgDataUrl, renderQrToPngBlob } from "@/lib/qrEncode"
import { useNow } from "@/pi/hooks/useNow"
import { lastOnlineTextOf } from "@/pi/settings/pages/devicesLogic"
import { isAndroidNative, nativeCopyText, nativeSaveFile } from "@/platform/android"
import { hapticImpact, hapticSelection, hapticSuccess } from "@/platform/haptics"
import {
  buildControllerAccessOptions,
  buildControllerJoinPayload,
  buildLocalFallbackControllersState,
  isLoopbackOrigin,
  normalizeOriginUrl,
  type ControllerAccessOption,
  type ControllerQrMode,
  type RemoteControllerAppKind,
  type RemoteControllerCategory,
  type RemoteControllersState,
} from "@/relay/controllers"
import { t, tpl } from "../../../i18n/index.ts"

function ControllerIcon({ category, size = 18 }: { category: RemoteControllerCategory; size?: number }) {
  const Icon = category === "phone" ? Smartphone : category === "tablet" ? Tablet : Globe
  return <Icon size={size} strokeWidth={1.7} aria-hidden />
}

function categoryLabelOf(category: RemoteControllerCategory): string {
  if (category === "phone") return t("Phone")
  if (category === "tablet") return t("Tablet")
  return "Web"
}

function appKindLabelOf(appKind: RemoteControllerAppKind): string {
  if (appKind === "android_app") return "Android App"
  if (appKind === "ios_app") return "iOS App"
  if (appKind === "pwa") return "PWA"
  return "Web"
}

async function copyText(text: string): Promise<boolean> {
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

export interface PiDeviceHubRemoteProps {
  variant: "desktop" | "phone"
  remoteControllers?: RemoteControllersState
  relayUrl?: string
  viewerToken?: string
  serverName?: string
  onRefresh?: () => boolean | void
  onNotify?: (message: string) => void
}

/**
 * Device hub lower section (Pi Remote side):
 * - Displays online remote control devices (Web / Phone / Tablet / Native App) and category counts in real time;
 * - Provides an "Add controller" button that expands a QR panel supporting public / temporary tunnel / LAN / custom URL scanning and sharing.
 * Strictly avoids literal hex / rgb colors; uses --cw-* tokens and named colors throughout.
 */
export function PiDeviceHubRemote({
  variant,
  remoteControllers,
  relayUrl,
  viewerToken = "",
  serverName = "",
  onRefresh,
  onNotify,
}: PiDeviceHubRemoteProps) {
  const phone = variant === "phone"
  const now = useNow(60_000)
  const [qrOpen, setQrOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const state = useMemo(() => {
    if (remoteControllers && remoteControllers.loaded) return remoteControllers
    return buildLocalFallbackControllersState()
  }, [remoteControllers])

  const accessOptions = useMemo<ControllerAccessOption[]>(
    () => buildControllerAccessOptions(state.access, { relayUrl }),
    [state.access, relayUrl],
  )

  const [selectedUrl, setSelectedUrl] = useState<string>(() => accessOptions[0]?.url ?? "")
  const [customMode, setCustomMode] = useState(false)
  const [customInput, setCustomInput] = useState("")
  const [mode, setMode] = useState<ControllerQrMode>(() => (viewerToken ? "join" : "url"))
  const [copiedKey, setCopiedKey] = useState<"main" | "url" | null>(null)
  const [savingPng, setSavingPng] = useState(false)

  useEffect(() => {
    if (customMode) return
    if (!selectedUrl || !accessOptions.some((o) => o.url === selectedUrl)) {
      setSelectedUrl(accessOptions[0]?.url ?? "")
    }
  }, [accessOptions, selectedUrl, customMode])

  useEffect(() => {
    if (!viewerToken && mode !== "url") setMode("url")
  }, [viewerToken, mode])

  const activeOrigin = useMemo(() => {
    if (customMode) return normalizeOriginUrl(customInput)
    return normalizeOriginUrl(selectedUrl) || accessOptions[0]?.url || ""
  }, [customMode, customInput, selectedUrl, accessOptions])

  const effectiveServerName = state.access.serverName || serverName
  const qrPayload = useMemo(
    () => buildControllerJoinPayload(activeOrigin, { mode, viewerToken, serverName: effectiveServerName }),
    [activeOrigin, mode, viewerToken, effectiveServerName],
  )
  const qrDataUrl = useMemo(() => (qrPayload ? qrToSvgDataUrl(qrPayload) : ""), [qrPayload])
  const loopbackOnly = Boolean(activeOrigin) && isLoopbackOrigin(activeOrigin)

  const handleRefresh = () => {
    if (refreshing) return
    const sent = onRefresh?.()
    if (sent === false) return
    setRefreshing(true)
    window.setTimeout(() => setRefreshing(false), 600)
  }

  const handleCopy = async (kind: "main" | "url") => {
    const text = kind === "url" ? activeOrigin : qrPayload
    if (!text) return
    const ok = await copyText(text)
    if (ok) {
      setCopiedKey(kind)
      window.setTimeout(() => setCopiedKey((cur) => (cur === kind ? null : cur)), 1800)
      onNotify?.(
        kind === "url"
          ? t("Copied plain URL")
          : mode === "app"
            ? t("Copied App deep link")
            : mode === "url"
              ? t("Copied plain URL")
              : t("Copied one-tap join link"),
      )
    } else {
      onNotify?.(t("Copy failed, please copy the URL manually"))
    }
  }

  const handleSavePng = async () => {
    if (!qrPayload || savingPng) return
    setSavingPng(true)
    try {
      const blob = await renderQrToPngBlob(qrPayload, 720)
      if (!blob) {
        onNotify?.(t("Failed to generate QR code image"))
        return
      }
      if (isAndroidNative()) {
        const base64 = await blobToBase64(blob)
        const res = await nativeSaveFile({
          name: `pi-remote-join-${mode}.png`,
          mimeType: "image/png",
          encoding: "base64",
          data: base64,
        })
        if (res?.saved) onNotify?.(t("Saved QR code image — ready to share and scan on mobile"))
        else onNotify?.(t("Failed to generate QR code image"))
        return
      }
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `pi-remote-join-${mode}.png`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.setTimeout(() => URL.revokeObjectURL(url), 4000)
      onNotify?.(t("Saved QR code image — ready to share and scan on mobile"))
    } finally {
      setSavingPng(false)
    }
  }

  return (
    <section
      data-pi-hub-remote=""
      aria-label={t("Remote control devices")}
      className={cn("border-t border-(--cw-divider-soft)", phone ? "mt-7 pt-6" : "mt-9 pt-8")}
    >
      {/* Section header + live category counts + Add controller button */}
      <div className={cn("flex justify-between gap-3", phone ? "flex-col" : "flex-wrap items-end")}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="pi-tracking-display m-0 text-[20px] leading-[28px] font-semibold text-(--cw-text) md:text-[22px] md:leading-[30px]">{t("Remote control devices")}</h2>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--pi-tint-green-border) bg-(--pi-tint-green) px-2.5 py-0.5 text-(length:--cw-text-xs) font-medium text-(--cw-green)">
              <span aria-hidden className="size-1.5 rounded-full bg-(--cw-green-solid)" />
              <PiNumberTicker value={tpl`${state.counts.total} online`} />
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Globe size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={tpl`${state.counts.web} Web`} />
            </span>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Smartphone size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={tpl`${state.counts.phone} Phone`} />
            </span>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Tablet size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={tpl`${state.counts.tablet} Tablet`} />
            </span>
          </div>
        </div>

        <div className={cn("flex shrink-0 items-center gap-2", phone && "w-full")}>
          {onRefresh && (
            <button
              type="button"
              data-pi-hub-action="refresh-controllers"
              data-pi-press="sm"
              aria-label={t("Refresh")}
              title={t("Refresh currently online remote controllers and deployment access URLs")}
              disabled={refreshing}
              onClick={() => {
                hapticSelection()
                handleRefresh()
              }}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 rounded-full border border-(--cw-border) bg-(--cw-surface) text-(length:--cw-text-md) font-medium text-(--cw-text-2) shadow-(--cw-shadow-card) transition hover:border-(--cw-border-strong) hover:bg-(--cw-row-hover) hover:text-(--cw-text) disabled:opacity-60",
                phone ? "size-10 shrink-0" : "h-9 px-3.5",
              )}
            >
              <RefreshCw size={14} strokeWidth={1.8} aria-hidden className={refreshing ? "animate-spin" : undefined} />
              {!phone && <span>{refreshing ? t("Refreshing…") : t("Refresh")}</span>}
            </button>
          )}
          <button
            type="button"
            data-pi-hub-action="add-controller"
            data-pi-press="md"
            aria-expanded={qrOpen}
            onClick={() => {
              hapticImpact("light")
              setQrOpen((prev) => !prev)
            }}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-full px-4 text-(length:--cw-text-md) font-medium transition",
              qrOpen
                ? "border border-(--cw-border-strong) bg-(--cw-surface) text-(--cw-text) shadow-(--cw-shadow-card) hover:bg-(--cw-row-hover)"
                : "bg-(--cw-primary) text-(--cw-primary-fg) hover:opacity-90",
              phone ? "h-10 flex-1" : "h-9",
            )}
          >
            <QrCode size={14} strokeWidth={1.9} aria-hidden />
            <span>{t("Add controller device")}</span>
          </button>
        </div>
      </div>

      {/* Expandable QR panel for adding a controller */}
      {qrOpen && (
        <div
          data-pi-hub-qr-panel=""
          className="pi-anim-panel pi-elev-2 mt-4 rounded-[24px] border border-(--cw-border) bg-(--cw-surface) p-5"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-(length:--cw-text-base) font-semibold text-(--cw-text)">
                <QrCode size={16} strokeWidth={1.8} aria-hidden />
                <span>{t("Scan QR to add controller device")}</span>
              </div>
              <p className="pi-balance mt-1 mb-0 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">{t("Scan with another phone, tablet, or browser camera / Pi-Remote App to join quickly")}</p>
            </div>
            <button
              type="button"
              data-pi-press="sm"
              aria-label={t("Close QR panel")}
              onClick={() => {
                hapticSelection()
                setQrOpen(false)
              }}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-(--pi-nested-bg) text-(--cw-pi-text-secondary) transition hover:bg-(--pi-nested-hover-bg) hover:text-(--cw-text)"
            >
              <X size={15} strokeWidth={1.8} aria-hidden />
            </button>
          </div>

          <div className={cn("mt-4 grid gap-5", phone ? "grid-cols-1" : "md:grid-cols-[204px_minmax(0,1fr)] md:items-start")}>
            {/* Left high-contrast white QR frame (concentric inner radius + named colors, scannable in light and dark themes) */}
            <div className="flex flex-col items-center">
              <div
                className="flex items-center justify-center rounded-[16px] border border-(--cw-divider-soft) p-3 shadow-(--cw-shadow-card)"
                style={{ background: "white" }}
              >
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={t("Add controller device QR code")}
                    width={176}
                    height={176}
                    className="block size-[176px]"
                    style={{ imageRendering: "pixelated" }}
                  />
                ) : (
                  <div className="flex size-[176px] items-center justify-center text-center text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">{t("No reachable URL available")}</div>
                )}
              </div>
              {activeOrigin && (
                <div className="mt-2.5 max-w-full rounded-full bg-(--pi-nested-bg) px-3 py-1 text-[11px] text-(--cw-text-2)">
                  <PiMiddleTruncate text={activeOrigin} maxChars={30} mono />
                </div>
              )}
            </div>

            {/* Right configuration and share actions */}
            <div className="min-w-0 space-y-3.5">
              {/* Shared sliding segmented control for QR type */}
              <PiSegmentedControl
                ariaLabel={t("QR code type")}
                value={mode}
                onChange={setMode}
                fullWidth={phone}
                options={
                  viewerToken
                    ? [
                        { value: "join", label: t("One-scan join") },
                        { value: "app", label: t("App deep link") },
                        { value: "url", label: t("URL only") },
                      ]
                    : [{ value: "url", label: t("URL only") }]
                }
              />

              {/* Access URL selector */}
              <div className="flex flex-wrap gap-1.5">
                {accessOptions.map((opt) => {
                  const active = !customMode && activeOrigin === opt.url
                  return (
                    <button
                      key={opt.url}
                      type="button"
                      data-pi-press="sm"
                      title={opt.url}
                      onClick={() => {
                        hapticSelection()
                        setCustomMode(false)
                        setSelectedUrl(opt.url)
                      }}
                      className={cn(
                        "inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1 text-(length:--cw-text-xs) transition",
                        active
                          ? "border-(--pi-tint-blue-border) bg-(--pi-tint-blue) font-medium text-(--cw-text)"
                          : "border-transparent bg-(--pi-nested-bg) text-(--cw-text-2) hover:bg-(--pi-nested-hover-bg) hover:text-(--cw-text)",
                      )}
                    >
                      <span className="shrink-0 font-medium text-(--cw-pi-text-secondary)">{opt.badge}</span>
                      <PiMiddleTruncate text={opt.url.replace(/^https?:\/\//, "").replace(/\/$/, "")} maxChars={26} mono />
                    </button>
                  )
                })}
                <button
                  type="button"
                  data-pi-press="sm"
                  onClick={() => {
                    hapticSelection()
                    setCustomMode(true)
                  }}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-3 py-1 text-(length:--cw-text-xs) transition",
                    customMode
                      ? "border-(--pi-tint-blue-border) bg-(--pi-tint-blue) font-medium text-(--cw-text)"
                      : "border-transparent bg-(--pi-nested-bg) text-(--cw-text-2) hover:bg-(--pi-nested-hover-bg) hover:text-(--cw-text)",
                  )}
                >
                  <span>{t("Custom")}</span>
                </button>
              </div>

              {customMode && (
                <div>
                  <input
                    type="url"
                    inputMode="url"
                    value={customInput}
                    onChange={(e) => setCustomInput(e.target.value)}
                    placeholder={t("https://xxxx.trycloudflare.com or https://xxxx.cpolar.top")}
                    aria-label={t("Custom public or temporary tunnel URL")}
                    className="h-9 w-full rounded-(--cw-radius-input) border border-(--cw-border) bg-(--cw-bg) px-3 font-(family-name:--cw-font-mono) text-(length:--cw-text-xs) text-(--cw-text) focus:border-(--cw-blue) focus:outline-none"
                  />
                  {customInput.trim() && !activeOrigin && (
                    <p className="mt-1 mb-0 text-(length:--cw-text-xs) text-(--cw-pi-warning)">{t("Enter a full URL starting with http:// or https://")}</p>
                  )}
                </div>
              )}

              {loopbackOnly && (
                <p className="m-0 rounded-[12px] border border-(--pi-tint-amber-border) bg-(--pi-tint-amber) px-3 py-2 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-warning)">{t("Only a local loopback address was detected, which other devices cannot reach. Enable a temporary tunnel (--tunnel) on the host, use a LAN IP, or click Custom above to enter your tunnel URL.")}</p>
              )}

              <p className="m-0 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">
                {mode === "join"
                  ? t("The one-scan join QR passes the viewer token via the #t= fragment (never sent to proxy logs). Share only with your own trusted devices.")
                  : mode === "app"
                    ? t("The native App QR (pi-remote://) opens the installed Android / iOS Pi-Remote App directly and fills the connection settings.")
                    : t("This QR contains only the server URL (no viewer token). Enter the viewer token manually on the new device after scanning.")}
              </p>

              {/* Share action buttons (SplitButton combining copy actions + width-locked LoadingButton) */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {mode !== "url" ? (
                  <PiSplitButton
                    size="md"
                    disabled={!qrPayload}
                    icon={copiedKey === "main" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                    label={mode === "app" ? t("Copy App link") : t("Copy join link")}
                    onPrimaryClick={() => {
                      hapticSuccess()
                      void handleCopy("main")
                    }}
                    items={[
                      {
                        id: "copy-url-only",
                        label: t("Copy URL only"),
                        icon: copiedKey === "url" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />,
                        disabled: !activeOrigin,
                        onSelect: () => {
                          hapticSuccess()
                          void handleCopy("url")
                        },
                      },
                    ]}
                  />
                ) : (
                  <PiActionButton
                    tier="primary"
                    size="md"
                    disabled={!qrPayload}
                    icon={copiedKey === "main" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                    onClick={() => {
                      hapticSuccess()
                      void handleCopy("main")
                    }}
                  >{t("Copy URL")}</PiActionButton>
                )}
                <PiActionButton
                  tier="secondary"
                  size="md"
                  disabled={!qrPayload}
                  loading={savingPng}
                  icon={<Download size={13} aria-hidden />}
                  onClick={() => void handleSavePng()}
                >{t("Save QR")}</PiActionButton>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Legacy relay compatibility notice */}
      {!state.supported && (
        <p className="mt-3 mb-0 rounded-[14px] border border-(--cw-divider-soft) bg-(--pi-nested-bg) px-3.5 py-2.5 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">{t("This relay server has not been upgraded to v2.2.2 yet, so only this device is shown. Upgrade the deployed relay to see all online Web, phone, and tablet controllers in real time.")}</p>
      )}

      {/* Online remote controller card grid */}
      <div className="mt-4">
        {state.controllers.length === 0 ? (
          <div className="rounded-[20px] border border-(--cw-border) bg-(--cw-surface) px-5 py-6 text-center text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">{t("No online remote control devices")}</div>
        ) : (
          <div className={cn("grid grid-cols-1 gap-3", !phone && "sm:grid-cols-2")}>
            {state.controllers.map((ctrl, idx) => {
              const since = ctrl.connectedAt > 0 ? lastOnlineTextOf(ctrl.connectedAt, now) : ""
              const appTag = appKindLabelOf(ctrl.appKind)
              const catTag = categoryLabelOf(ctrl.category)
              return (
                <div
                  key={ctrl.id}
                  data-pi-controller-card={ctrl.id}
                  data-self={ctrl.self ? "" : undefined}
                  style={{ ["--pi-stagger-i" as string]: idx } as CSSProperties}
                  className={cn(
                    "pi-anim-stagger pi-elev-1 pi-hairline flex items-start justify-between gap-3 rounded-[20px] border bg-(--cw-surface) px-4 py-3.5",
                    ctrl.self ? "border-(--pi-tint-blue-border)" : "border-(--cw-border)",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-[12px] border border-(--cw-border)/70 bg-(--cw-pi-hub-icon-bg) text-(--cw-text)">
                      <ControllerIcon category={ctrl.category} size={18} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                        <span
                          title={ctrl.label}
                          className="max-w-full truncate text-(length:--cw-text-md) font-semibold text-(--cw-text)"
                        >
                          {ctrl.label}
                        </span>
                        {ctrl.self && (
                          <span className="shrink-0 rounded-full bg-(--pi-tint-blue) px-2 py-0.5 text-[11px] font-medium text-(--cw-blue)">{t("This device")}</span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">
                        <span>{catTag}</span>
                        {appTag !== catTag && (
                          <>
                            <span aria-hidden>·</span>
                            <span>{appTag}</span>
                          </>
                        )}
                        {since && (
                          <>
                            <span aria-hidden>·</span>
                            <span className="pi-tabular">{tpl`Connected ${since}`}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-(--pi-tint-green-border) bg-(--pi-tint-green) px-2 py-0.5 text-[11px] font-medium text-(--cw-green)">
                    <span aria-hidden className="size-1.5 rounded-full bg-(--cw-green-solid)" />
                    <span>{t("Online")}</span>
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
