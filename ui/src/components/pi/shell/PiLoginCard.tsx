import { useId } from "react"
import { Camera, ClipboardPaste, Server, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { PiMark, usePiStatic } from "@/components/pi/shared"
import { hapticImpact, hapticSelection } from "@/platform/haptics"
import type { RelayServerProfile } from "@/relay/relayEndpoint"
import { APrimaryButton, ATokenInput } from "./parts"

export interface PiLoginCardProps {
  variant: "desktop" | "phone"
  /** relay 地址（脚注） */
  relayHost: string
  /**
   * empty = 空表单（"连接"禁用，design §9.2）；typing = 已输入（"连接"可点）；
   * error = token 错（输入框下红字，已清掉本地 token）；connecting = 按钮内 Spinner
   */
  state?: "empty" | "typing" | "error" | "connecting"
  /** P5（可交互）：输入框里的 token，受控。不传 onValueChange = 静态（画廊截图，值按 state 画） */
  value?: string
  onValueChange?: (value: string) => void
  /** P5：点"连接" / 回车（只在 token 去空白后非空时调用） */
  onSubmit?: () => void
  /** P5：输入框下的红字（relay.authError 的人话）；不传时 error 态用默认文案 */
  errorText?: string
  /** 多中转服务器输入（安卓 App 默认展开；Web 端可点脚注切换） */
  serverEditable?: boolean
  serverValue?: string
  onServerChange?: (value: string) => void
  serverError?: string
  savedServers?: readonly RelayServerProfile[]
  onPickServer?: (profile: RelayServerProfile) => void
  onDeleteServer?: (id: string) => void
  onPasteLink?: () => void
  onScanQr?: () => void
  /** 正在从相册图片中解码二维码 */
  scanningQr?: boolean
  onToggleServerEdit?: () => void
  /** P4 契约：静态态（画廊截图）。不传时取 PiStaticContext */
  static?: boolean
  className?: string
}

const DEFAULT_ERROR = "token 不正确，已清除这个浏览器里保存的 token"

/**
 * 登录卡（design A01；compose from kit: Button(solid-black), GhostIconButton；推断：Cursor 帧里没有登录页）。
 * 白卡细描边：PiMark 40 → "连接 Pi-Remote" → 说明 → [可选多服务器选择与地址栏] → 密码框 → 黑色"连接"（整宽）→ 脚注 relay 地址。
 * 桌面卡宽 400、输入框 / 按钮高 40；手机卡整宽、高 48，输入框字号 16。
 * 可交互（P5 LoginContainer）：value 受控，"连接"只在 token 去空白后非空时可点（design §9.2），回车同"连接"；token 不进日志。
 */
export function PiLoginCard({
  variant,
  relayHost,
  state = "empty",
  value = "",
  onValueChange,
  onSubmit,
  errorText,
  serverEditable = false,
  serverValue = "",
  onServerChange,
  serverError,
  savedServers,
  onPickServer,
  onDeleteServer,
  onPasteLink,
  onScanQr,
  scanningQr = false,
  onToggleServerEdit,
  static: staticProp,
  className,
}: PiLoginCardProps) {
  const isStatic = usePiStatic(staticProp)
  const live = !isStatic && onValueChange != null
  const errorId = useId()
  const serverInputId = useId()
  const serverErrorId = useId()
  const phone = variant === "phone"
  const scale = phone ? "lg" : "field"
  const serverReady = !serverEditable || serverValue.trim().length > 0
  const ready = value.trim().length > 0 && serverReady
  const connecting = state === "connecting"
  const error = state === "error" ? (errorText ?? DEFAULT_ERROR) : null
  const disabled = live ? !ready || connecting : state === "empty" || state === "error"
  const hasSaved = !!savedServers && savedServers.length > 0

  return (
    <form
      data-pi-login-card={state}
      aria-label="连接 Pi-Remote"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (live && ready && !connecting) {
          hapticImpact("light")
          onSubmit?.()
        }
      }}
      className={cn(
        "flex flex-col rounded-(--cw-pi-r-composer) border border-solid border-(--cw-pi-hairline-strong) bg-(--cw-surface) shadow-(--cw-pi-shadow-dock)",
        phone ? "w-full px-6 pt-7 pb-6" : "w-[416px] px-8 pt-8 pb-7",
        className,
      )}
    >
      <div className="flex items-center gap-3.5">
        <div className="flex size-12 shrink-0 items-center justify-center rounded-[14px] border border-(--cw-pi-hairline) bg-(--cw-bg) shadow-(--cw-shadow-card)">
          <PiMark size={28} />
        </div>
        <div className="min-w-0">
          <h1 className="m-0 text-(length:--cw-text-2xl) leading-[26px] font-semibold tracking-[-0.02em] text-(--cw-text)">连接 Pi-Remote</h1>
          <p className="pi-balance mt-0.5 mb-0 text-(length:--cw-text-sm) leading-[18px] text-(--cw-pi-text-secondary)">
            {serverEditable ? (
              "填写中转地址与令牌，或扫码 / 粘贴链接"
            ) : phone ? (
              "输入查看端 token，仅保存在本机。"
            ) : (
              "输入查看端 token。token 只存在这个浏览器里。"
            )}
          </p>
        </div>
      </div>

      {live && serverEditable && (
        <div className="mt-6 flex flex-col gap-2.5" data-cw-id="pi-login-server-section">
          <div className="flex items-center justify-between">
            <label htmlFor={serverInputId} className="text-(length:--cw-text-xs) font-medium text-(--cw-pi-text-secondary)">
              中转服务器
            </label>
          </div>
          {hasSaved && (
            <div className="pi-edge-fade-x flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-cw-id="pi-login-saved-servers">
              {savedServers.map((srv) => {
                const active = srv.host === relayHost || srv.url === serverValue.trim()
                return (
                  <div
                    key={srv.id}
                    className={cn(
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-solid pl-2.5 pr-1 text-(length:--cw-text-sm) transition-colors",
                      active
                        ? "border-(--pi-tint-blue-border) bg-(--pi-tint-blue) font-medium text-(--cw-text) shadow-(--cw-shadow-card)"
                        : "border-(--cw-border) bg-(--pi-nested-bg) text-(--cw-pi-text-secondary)",
                    )}
                  >
                    <button
                      type="button"
                      data-pi-press="sm"
                      onClick={() => {
                        hapticSelection()
                        onPickServer?.(srv)
                      }}
                      className="inline-flex min-w-0 items-center gap-1.5 bg-transparent p-0 text-inherit"
                      title={srv.host}
                    >
                      <Server size={12} strokeWidth={1.8} className="shrink-0" aria-hidden />
                      <span className="max-w-[170px] truncate">{srv.name || srv.host}</span>
                    </button>
                    {onDeleteServer && (
                      <button
                        type="button"
                        aria-label="删除已保存服务器"
                        onClick={() => onDeleteServer(srv.id)}
                        className="inline-flex size-5 items-center justify-center rounded-full bg-transparent text-(--cw-text-3) hover:text-(--cw-text)"
                      >
                        <X size={11} strokeWidth={2} aria-hidden />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="relative flex items-center">
              <input
                id={serverInputId}
                data-cw-id="pi-login-server-input"
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-label="中转服务器地址"
                aria-invalid={serverError ? true : undefined}
                aria-describedby={serverError ? serverErrorId : undefined}
                placeholder="192.168.1.10:7002 或 https://..."
                value={serverValue}
                onChange={(e) => onServerChange?.(e.target.value)}
                className={cn(
                  "w-full rounded-(--cw-pi-r-composer-inner) border border-solid bg-(--cw-bg) pl-3.5 text-(--cw-text) placeholder:text-(--cw-text-3) transition-colors focus:border-(--cw-pi-field-focus-border) focus:outline-none",
                  serverValue.trim() ? "pr-16" : "pr-3.5",
                  phone ? "h-12 text-[15px]" : "h-10 text-(length:--cw-text-base)",
                  serverError ? "border-(--cw-pi-error)" : "border-(--cw-border)",
                )}
              />
              {(() => {
                const v = serverValue.trim().toLowerCase()
                if (!v) return null
                const proto = v.startsWith("wss://") || v.startsWith("https://")
                  ? "TLS"
                  : v.startsWith("ws://") || v.startsWith("http://") || /^(?:\d{1,3}\.){3}\d{1,3}|localhost|\.local\b/.test(v)
                    ? "LAN"
                    : "TLS"
                return (
                  <span
                    aria-hidden
                    data-pi-input-affix=""
                    className={cn(
                      "pointer-events-none absolute right-2.5 inline-flex h-5 items-center rounded-[6px] px-1.5 font-mono text-[10.5px] font-semibold tracking-[0.04em]",
                      proto === "TLS"
                        ? "bg-(--cw-pi-ok-soft) text-(--cw-green)"
                        : "bg-(--cw-pi-accent-soft) text-(--cw-pi-accent-text)",
                    )}
                  >
                    {proto}
                  </span>
                )
              })()}
            </div>
            {serverError && (
              <p id={serverErrorId} role="alert" className="m-0 text-(length:--cw-text-sm) text-(--cw-pi-error)">
                {serverError}
              </p>
            )}
            {(onPasteLink || onScanQr) && (
              <div className="grid grid-cols-2 gap-2">
                {onPasteLink && (
                  <button
                    type="button"
                    data-cw-id="pi-login-paste-link"
                    onClick={onPasteLink}
                    className={cn(
                      "inline-flex items-center justify-center gap-1.5 rounded-(--cw-radius-button) border border-solid border-(--cw-border) bg-(--cw-bg) px-3 text-(length:--cw-text-sm) font-medium text-(--cw-text) transition active:scale-[0.98] active:bg-(--cw-row-hover)",
                      phone ? "h-10" : "h-9",
                    )}
                  >
                    <ClipboardPaste size={14} strokeWidth={1.8} aria-hidden />
                    <span>粘贴链接</span>
                  </button>
                )}
                {onScanQr && (
                  <button
                    type="button"
                    data-cw-id="pi-login-scan-qr"
                    disabled={scanningQr}
                    onClick={onScanQr}
                    className={cn(
                      "inline-flex items-center justify-center gap-1.5 rounded-(--cw-radius-button) border border-solid border-(--cw-border) bg-(--cw-bg) px-3 text-(length:--cw-text-sm) font-medium text-(--cw-text) transition active:scale-[0.98] active:bg-(--cw-row-hover) disabled:opacity-60",
                      phone ? "h-10" : "h-9",
                    )}
                  >
                    {scanningQr ? (
                      <>
                        <PiSpinner size={13} label="识别中…" />
                        <span>识别中…</span>
                      </>
                    ) : (
                      <>
                        <Camera size={14} strokeWidth={1.8} aria-hidden />
                        <span>扫码填入</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {live && serverEditable && (
        <div className="mt-4 mb-1.5 text-(length:--cw-text-xs) font-medium text-(--cw-pi-text-secondary)">
          访问令牌
        </div>
      )}

      <ATokenInput
        label="查看端 token"
        placeholder="查看端 token"
        value={live ? value : state === "empty" || state === "error" ? "" : "pi-viewer-token-example"}
        scale={scale}
        className={serverEditable ? "mt-0" : "mt-6"}
        invalid={!!error}
        {...(live ? { onValueChange, autoFocus: !serverEditable, describedBy: error ? errorId : undefined } : {})}
      />
      {error && (
        <p id={errorId} role="alert" className="mt-2 mb-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
          {error}
        </p>
      )}
      <APrimaryButton
        type="submit"
        scale={scale}
        disabled={disabled}
        className={cn(
          "relative mt-4 w-full transition-all duration-150 active:scale-[0.985]",
          !disabled && "!bg-(--cw-pi-accent) !text-(--cw-pi-accent-fg) hover:!bg-(--cw-pi-accent-hover)",
          disabled && "!bg-(--cw-pi-disabled-bg) !text-(--cw-pi-disabled-fg) !opacity-100",
        )}
      >
        <span className={cn("inline-flex items-center gap-1.5", connecting && "opacity-0")}>连接</span>
        {connecting && (
          <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center gap-1.5">
            <PiSpinner size={14} label="正在连接" className="text-current" />
            <span>正在连接…</span>
          </span>
        )}
      </APrimaryButton>
      <div className="mt-4 flex items-center justify-between gap-2 text-(length:--cw-text-xs) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">
        <p className="m-0 min-w-0 truncate">
          {relayHost ? `连接到 ${relayHost}` : "尚未配置中转服务器"}
        </p>
        {live && onToggleServerEdit && (
          <button
            type="button"
            data-cw-id="pi-login-toggle-server"
            onClick={onToggleServerEdit}
            className="shrink-0 bg-transparent p-0 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary) underline underline-offset-2 hover:text-(--cw-text)"
          >
            {serverEditable ? "收起服务器" : "切换服务器"}
          </button>
        )}
      </div>
    </form>
  )
}
