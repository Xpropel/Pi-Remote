/**
 * 设置 › 设备 · 远程控制设备区（Pi 远程方：Web / 手机 / 平板）与「添加控制设备」扫码分享面板。
 * Desktop 与 Mobile DevicesPage 共用同一数据面（relay.remoteControllers）与二维码生成逻辑。
 * 全组件严格不写十六进制 / rgb 字面色值，全部消费 --st-* 令牌与命名色。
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
  if (category === "phone") return "手机"
  if (category === "tablet") return "平板"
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
        onNotify(kind === "url" ? "已复制纯访问地址" : mode === "app" ? "已复制 App 直连链接" : "已复制一键加入链接")
        window.setTimeout(() => setCopiedKind((cur) => (cur === kind ? null : cur)), 1800)
      } else {
        onNotify("复制失败，请手动复制地址")
      }
    })
  }

  const downloadQrImage = () => {
    if (!qrPayload || savingPng) return
    setSavingPng(true)
    void renderQrToPngBlob(qrPayload, 640)
      .then(async (blob) => {
        if (!blob) {
          onNotify("生成二维码图片失败")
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
          if (res?.saved) onNotify("已保存二维码图片，可直接分享给手机扫码")
          else onNotify("生成二维码图片失败")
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
        onNotify("已保存二维码图片，可直接分享给手机扫码")
      })
      .finally(() => setSavingPng(false))
  }

  const clsPrefix = variant === "mobile" ? "sm-ctrl-qr" : "settings-ctrl-qr"

  return (
    <div className={`${clsPrefix} pi-anim-panel`} data-controller-qr-panel="">
      <div className={`${clsPrefix}-head`}>
        <div className={`${clsPrefix}-title-wrap`}>
          <span className={`${clsPrefix}-title`}>扫码添加控制设备</span>
          <span className={`${clsPrefix}-sub`}>
            用另一台手机、平板或浏览器的相机 / Pi-Remote App 扫码即可快速加入
          </span>
        </div>
        <button
          type="button"
          className={`${clsPrefix}-close`}
          aria-label="关闭二维码面板"
          onClick={() => {
            hapticSelection()
            onClose()
          }}
        >
          <X size={15} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      {/* 模式切换：共享滑块分段控件（一键扫码加入 / App 直连码 / 仅网址） */}
      <div className={`${clsPrefix}-modes`}>
        <PiSegmentedControl
          ariaLabel="二维码类型"
          value={mode}
          onChange={setMode}
          fullWidth={variant === "mobile"}
          options={
            hasToken
              ? [
                  { value: "join", label: "一键扫码加入" },
                  { value: "app", label: "App 直连码" },
                  { value: "url", label: "仅网址" },
                ]
              : [
                  { value: "app", label: "App 直连码" },
                  { value: "url", label: "仅网址" },
                ]
          }
        />
      </div>

      {/* 访问地址选择（由部署端下发公网/临时域名与局域网 IP） */}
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
            <span className={`${clsPrefix}-source-badge`}>自定义</span>
            <span className={`${clsPrefix}-source-url`}>填入临时穿透域名</span>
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
            placeholder="https://xxxx.trycloudflare.com 或 https://xxxx.cpolar.top"
            aria-label="自定义公网或临时随机域名"
            className={`${clsPrefix}-custom-input`}
          />
          {customInput.trim() && !customNormalized ? (
            <span className={`${clsPrefix}-warn`}>请输入以 http:// 或 https:// 开头的完整地址</span>
          ) : null}
        </div>
      ) : null}

      {onlyLoopback ? (
        <div className={`${clsPrefix}-warn`}>
          当前仅检测到本机回环地址，其他设备无法直接访问。请在部署端开启临时随机隧道（--tunnel）或使用局域网 IP，或在上方点击「自定义」填入穿透域名。
        </div>
      ) : null}

      {/* 二维码主体 */}
      <div className={`${clsPrefix}-body`}>
        <div className={`${clsPrefix}-card`}>
          {qrDataUrl ? (
            <img src={qrDataUrl} alt="添加控制设备二维码" className={`${clsPrefix}-img`} />
          ) : (
            <div className={`${clsPrefix}-empty`}>暂无可用访问地址</div>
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
                ? "已复制"
                : mode === "url"
                  ? "复制访问地址"
                  : mode === "app"
                    ? "复制 App 直连链接"
                    : "复制一键加入链接"}
            </span>
          </button>
          {mode !== "url" ? (
            <button type="button" className={`${clsPrefix}-btn`} disabled={!activeOrigin} onClick={() => copyPayload("url")}>
              {copiedKind === "url" ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : <Copy size={14} strokeWidth={1.8} aria-hidden="true" />}
              <span>{copiedKind === "url" ? "已复制" : "仅复制网址"}</span>
            </button>
          ) : null}
          <button type="button" className={`${clsPrefix}-btn`} disabled={!qrDataUrl || savingPng} onClick={downloadQrImage}>
            <Download size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>{savingPng ? "保存中…" : "保存二维码"}</span>
          </button>
        </div>
        <p className={`${clsPrefix}-note`}>
          {mode === "join"
            ? "一键加入码通过 #t= 片段传递查看端令牌（不经过代理日志），请仅分享给信任的本人设备。"
            : mode === "app"
              ? "原生 App 直连码（pi-remote://）可直接唤起已安装的 Android / iOS Pi-Remote App 并自动填入连接配置。"
              : "当前二维码仅包含访问地址（不含查看端令牌），扫码后需在新设备上手动输入查看端令牌。"}
        </p>
      </div>
    </div>
  )
}

function controllerStatusLine(ctrl: RemoteController, now: number): string {
  const parts = ["在线", categoryLabelOf(ctrl.category)]
  const connected = lastOnlineTextOf(ctrl.connectedAt, now)
  if (connected) parts.push(`接入于 ${connected}`)
  return parts.join(" · ")
}

export function DesktopRemoteControllersSection() {
  const { act } = useSettings()
  const now = useNow(60_000)
  const { state, accessOptions, refreshing, refresh, viewerToken, serverName } = useRemoteControllersData()
  const [qrOpen, setQrOpen] = useState(false)

  return (
    <SettingsGroup
      label="远程控制设备"
      tooltip="展示当前连接到中转服务器的远程控制端（Web 浏览器、手机、平板与原生 App）；点击「添加控制设备」可生成二维码扫码或分享加入。"
    >
      <div className="settings-ctrl-summary" data-remote-controllers-summary="">
        <div className="settings-ctrl-pills">
          <span className="settings-ctrl-pill">
            <Globe size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{`${state.counts.web} 个 Web`}</span>
          </span>
          <span className="settings-ctrl-pill">
            <Smartphone size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{`${state.counts.phone} 台手机`}</span>
          </span>
          <span className="settings-ctrl-pill">
            <Tablet size={13} strokeWidth={1.8} aria-hidden="true" />
            <span>{`${state.counts.tablet} 台平板`}</span>
          </span>
        </div>
        <button
          type="button"
          className="settings-device-action"
          disabled={refreshing}
          onClick={refresh}
          title="重新同步当前在线的远程控制端与部署访问地址"
        >
          <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
          <span className="settings-ctrl-refresh-text">{refreshing ? "刷新中…" : "刷新"}</span>
        </button>
      </div>

      {!state.supported ? (
        <div className="settings-ctrl-legacy-hint">
          当前中转服务器暂未升级到 v2.2.2，仅展示本机信息；升级部署端 relay 后可实时查看所有在线 Web / 手机 / 平板设备。
        </div>
      ) : null}

      {state.controllers.length === 0 ? (
        <div className="settings-row">
          <span className="settings-device-empty">暂无在线远程控制设备</span>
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
                {ctrl.self ? <span className="settings-device-default">当前本机</span> : null}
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
          <span className="settings-device-name">添加控制设备</span>
          <span className="settings-device-add-desc">生成二维码供手机、平板或网页扫码 / 分享加入</span>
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
      label="远程控制设备"
      tooltip="展示当前连接到中转服务器的远程控制端（Web、手机、平板与原生 App）；点击「添加控制设备」可生成二维码扫码或分享加入。"
      stacked
    >
      <MobileCard>
        <div className="sm-ctrl-summary" data-remote-controllers-summary="">
          <div className="sm-ctrl-pills">
            <span className="sm-ctrl-pill">{`${state.counts.web} 个 Web`}</span>
            <span className="sm-ctrl-pill">{`${state.counts.phone} 台手机`}</span>
            <span className="sm-ctrl-pill">{`${state.counts.tablet} 台平板`}</span>
          </div>
          <button type="button" className="sm-device-action" disabled={refreshing} onClick={refresh}>
            {refreshing ? "刷新中…" : "刷新"}
          </button>
        </div>

        {!state.supported ? (
          <div className="sm-ctrl-legacy-hint">
            当前中转服务器暂未升级到 v2.2.2，仅展示本机信息；升级部署端 relay 后可实时查看所有在线控制端。
          </div>
        ) : null}

        {state.controllers.map((ctrl) => (
          <div key={ctrl.id} className="sm-device" data-remote-controller={ctrl.id}>
            <div className="sm-device-head">
              <SettingsStatusDot tone="online" />
              <span className="sm-device-name">{ctrl.label}</span>
              {ctrl.self ? <MobileTag>当前本机</MobileTag> : null}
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
          title="添加控制设备"
          description="生成二维码供手机、平板或网页扫码加入"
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
