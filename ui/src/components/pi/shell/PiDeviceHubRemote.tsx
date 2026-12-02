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

function ControllerIcon({ category, size = 18 }: { category: RemoteControllerCategory; size?: number }) {
  const Icon = category === "phone" ? Smartphone : category === "tablet" ? Tablet : Globe
  return <Icon size={size} strokeWidth={1.7} aria-hidden />
}

function categoryLabelOf(category: RemoteControllerCategory): string {
  if (category === "phone") return "手机"
  if (category === "tablet") return "平板"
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
 * 设备中心下方区域（Pi 远程方）：
 * - 实时展示在线的远程控制设备（Web / 手机 / 平板 / 原生 App）与分类统计；
 * - 提供「添加控制设备」按钮，点击原地展开二维码面板，支持公网 / 临时随机域名 / 局域网 / 自定义地址扫码与分享。
 * 全组件严格不写十六进制 / rgb 字面色值，全部走 --cw-* 令牌与命名色。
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
          ? "已复制纯访问地址"
          : mode === "app"
            ? "已复制 App 直连链接"
            : mode === "url"
              ? "已复制纯访问地址"
              : "已复制一键加入链接",
      )
    } else {
      onNotify?.("复制失败，请手动复制地址")
    }
  }

  const handleSavePng = async () => {
    if (!qrPayload || savingPng) return
    setSavingPng(true)
    try {
      const blob = await renderQrToPngBlob(qrPayload, 720)
      if (!blob) {
        onNotify?.("生成二维码图片失败")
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
        if (res?.saved) onNotify?.("已保存二维码图片，可直接分享给手机扫码")
        else onNotify?.("生成二维码图片失败")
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
      onNotify?.("已保存二维码图片，可直接分享给手机扫码")
    } finally {
      setSavingPng(false)
    }
  }

  return (
    <section
      data-pi-hub-remote=""
      aria-label="远程控制设备"
      className={cn("border-t border-(--cw-divider-soft)", phone ? "mt-7 pt-6" : "mt-9 pt-8")}
    >
      {/* 分区标题 + 实时分类计数 + 添加控制设备按钮 */}
      <div className={cn("flex justify-between gap-3", phone ? "flex-col" : "flex-wrap items-end")}>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="pi-tracking-display m-0 text-[20px] leading-[28px] font-semibold text-(--cw-text) md:text-[22px] md:leading-[30px]">
              远程控制设备
            </h2>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--pi-tint-green-border) bg-(--pi-tint-green) px-2.5 py-0.5 text-(length:--cw-text-xs) font-medium text-(--cw-green)">
              <span aria-hidden className="size-1.5 rounded-full bg-(--cw-green-solid)" />
              <PiNumberTicker value={`${state.counts.total} 台在线`} />
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Globe size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={`${state.counts.web} 个 Web`} />
            </span>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Smartphone size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={`${state.counts.phone} 台手机`} />
            </span>
            <span className="pi-tabular inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2.5 py-1 text-(length:--cw-text-xs) font-medium text-(--cw-text-2)">
              <Tablet size={12} strokeWidth={1.7} aria-hidden className="text-(--cw-pi-text-secondary)" />
              <PiNumberTicker value={`${state.counts.tablet} 台平板`} />
            </span>
          </div>
        </div>

        <div className={cn("flex shrink-0 items-center gap-2", phone && "w-full")}>
          {onRefresh && (
            <button
              type="button"
              data-pi-hub-action="refresh-controllers"
              data-pi-press="sm"
              aria-label="刷新"
              title="重新同步当前在线的远程控制端与部署访问地址"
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
              {!phone && <span>{refreshing ? "刷新中…" : "刷新"}</span>}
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
            <span>添加控制设备</span>
          </button>
        </div>
      </div>

      {/* 展开式扫码添加控制设备面板 */}
      {qrOpen && (
        <div
          data-pi-hub-qr-panel=""
          className="pi-anim-panel pi-elev-2 mt-4 rounded-[24px] border border-(--cw-border) bg-(--cw-surface) p-5"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-(length:--cw-text-base) font-semibold text-(--cw-text)">
                <QrCode size={16} strokeWidth={1.8} aria-hidden />
                <span>扫码添加控制设备</span>
              </div>
              <p className="pi-balance mt-1 mb-0 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">
                用另一台手机、平板或浏览器的相机 / Pi-Remote App 扫码即可快速加入
              </p>
            </div>
            <button
              type="button"
              data-pi-press="sm"
              aria-label="关闭二维码面板"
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
            {/* 左侧高对比白底二维码框（同心内圆角 + 纯命名色，深浅色主题均清晰可扫） */}
            <div className="flex flex-col items-center">
              <div
                className="flex items-center justify-center rounded-[16px] border border-(--cw-divider-soft) p-3 shadow-(--cw-shadow-card)"
                style={{ background: "white" }}
              >
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt="添加控制设备二维码"
                    width={176}
                    height={176}
                    className="block size-[176px]"
                    style={{ imageRendering: "pixelated" }}
                  />
                ) : (
                  <div className="flex size-[176px] items-center justify-center text-center text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">
                    暂无可用访问地址
                  </div>
                )}
              </div>
              {activeOrigin && (
                <div className="mt-2.5 max-w-full rounded-full bg-(--pi-nested-bg) px-3 py-1 text-[11px] text-(--cw-text-2)">
                  <PiMiddleTruncate text={activeOrigin} maxChars={30} mono />
                </div>
              )}
            </div>

            {/* 右侧配置与分享操作 */}
            <div className="min-w-0 space-y-3.5">
              {/* 共享滑块分段控件切换二维码类型 */}
              <PiSegmentedControl
                ariaLabel="二维码类型"
                value={mode}
                onChange={setMode}
                fullWidth={phone}
                options={
                  viewerToken
                    ? [
                        { value: "join", label: "一键扫码加入" },
                        { value: "app", label: "App 直连码" },
                        { value: "url", label: "仅网址" },
                      ]
                    : [{ value: "url", label: "仅网址" }]
                }
              />

              {/* 接入地址选择 */}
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
                  <span>自定义</span>
                </button>
              </div>

              {customMode && (
                <div>
                  <input
                    type="url"
                    inputMode="url"
                    value={customInput}
                    onChange={(e) => setCustomInput(e.target.value)}
                    placeholder="https://xxxx.trycloudflare.com 或 https://xxxx.cpolar.top"
                    aria-label="自定义公网或临时随机域名"
                    className="h-9 w-full rounded-(--cw-radius-input) border border-(--cw-border) bg-(--cw-bg) px-3 font-(family-name:--cw-font-mono) text-(length:--cw-text-xs) text-(--cw-text) focus:border-(--cw-blue) focus:outline-none"
                  />
                  {customInput.trim() && !activeOrigin && (
                    <p className="mt-1 mb-0 text-(length:--cw-text-xs) text-(--cw-pi-warning)">
                      请输入以 http:// 或 https:// 开头的完整地址
                    </p>
                  )}
                </div>
              )}

              {loopbackOnly && (
                <p className="m-0 rounded-[12px] border border-(--pi-tint-amber-border) bg-(--pi-tint-amber) px-3 py-2 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-warning)">
                  当前仅检测到本机回环地址，其他设备无法直接访问。请在部署端开启临时随机隧道（--tunnel）或使用局域网 IP，或在上方点击「自定义」填入穿透域名。
                </p>
              )}

              <p className="m-0 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">
                {mode === "join"
                  ? "一键加入码通过 #t= 片段传递查看端令牌（不经过代理日志），请仅分享给信任的本人设备。"
                  : mode === "app"
                    ? "原生 App 直连码（pi-remote://）可直接唤起已安装的 Android / iOS Pi-Remote App 并自动填入连接配置。"
                    : "当前二维码仅包含访问地址（不含查看端令牌），扫码后需在新设备上手动输入查看端令牌。"}
              </p>

              {/* 分享动作按钮（SplitButton 合并复制项 + LoadingButton 锁宽防抖） */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {mode !== "url" ? (
                  <PiSplitButton
                    size="md"
                    disabled={!qrPayload}
                    icon={copiedKey === "main" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                    label={mode === "app" ? "复制 App 直连链接" : "复制一键加入链接"}
                    onPrimaryClick={() => {
                      hapticSuccess()
                      void handleCopy("main")
                    }}
                    items={[
                      {
                        id: "copy-url-only",
                        label: "仅复制网址",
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
                  >
                    复制访问地址
                  </PiActionButton>
                )}
                <PiActionButton
                  tier="secondary"
                  size="md"
                  disabled={!qrPayload}
                  loading={savingPng}
                  icon={<Download size={13} aria-hidden />}
                  onClick={() => void handleSavePng()}
                >
                  保存二维码
                </PiActionButton>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 旧中转兼容提示 */}
      {!state.supported && (
        <p className="mt-3 mb-0 rounded-[14px] border border-(--cw-divider-soft) bg-(--pi-nested-bg) px-3.5 py-2.5 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">
          当前中转服务器暂未升级到 v2.2.2，仅展示本机信息；升级部署端 relay 后可实时查看所有在线 Web / 手机 / 平板设备。
        </p>
      )}

      {/* 在线远程控制设备卡片网格 */}
      <div className="mt-4">
        {state.controllers.length === 0 ? (
          <div className="rounded-[20px] border border-(--cw-border) bg-(--cw-surface) px-5 py-6 text-center text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">
            暂无在线远程控制设备
          </div>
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
                          <span className="shrink-0 rounded-full bg-(--pi-tint-blue) px-2 py-0.5 text-[11px] font-medium text-(--cw-blue)">
                            当前本机
                          </span>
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
                            <span className="pi-tabular">{`接入于 ${since}`}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full border border-(--pi-tint-green-border) bg-(--pi-tint-green) px-2 py-0.5 text-[11px] font-medium text-(--cw-green)">
                    <span aria-hidden className="size-1.5 rounded-full bg-(--cw-green-solid)" />
                    <span>在线</span>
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
