import { useId, useState, type ReactNode } from "react"
import { Camera, ClipboardPaste, Server, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { PiMark } from "@/components/pi/shared/PiMark"
import { usePiStatic } from "@/components/pi/shared/layers"
import { hapticImpact, hapticSelection } from "@/platform/haptics"
import { parseRelayInput, type RelayServerProfile } from "@/relay/relayEndpoint"
import { APrimaryButton, ATokenInput } from "./parts"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiLoginCardProps {
  modePicker?: ReactNode
  variant: "desktop" | "phone"
  /** Relay URL (footnote) */
  relayHost: string
  /**
   * empty = blank form ("Connect" disabled, design §9.2); typing = text entered ("Connect" enabled);
   * error = bad token (red text under input, local token cleared); connecting = Spinner in button
   */
  state?: "empty" | "typing" | "error" | "connecting"
  /** P5 (interactive): controlled token input value. Omitting onValueChange = static (gallery screenshot, value derived from state) */
  value?: string
  onValueChange?: (value: string) => void
  /** P5: click "Connect" / press Enter (called only when trimmed token is non-empty) */
  onSubmit?: () => void
  onConnectIntent?: () => void
  /** P5: red text under input (humanized relay.authError); defaults to generic copy in error state */
  errorText?: string
  /** Multi-relay server input (expanded by default in Android App; toggleable from footnote on Web) */
  serverEditable?: boolean
  serverValue?: string
  onServerChange?: (value: string) => void
  serverError?: string
  onCancelPair?: () => void
  savedServers?: readonly RelayServerProfile[]
  onPickServer?: (profile: RelayServerProfile) => void
  onDeleteServer?: (id: string) => void
  onPasteLink?: () => void
  onScanQr?: () => void
  /** Decoding QR code from album image */
  scanningQr?: boolean
  onToggleServerEdit?: () => void
  /** P4 contract: static mode (gallery screenshot). Defaults to PiStaticContext */
  static?: boolean
  className?: string
}

const DEFAULT_ERROR = t("Incorrect token. The token saved in this browser has been cleared.")

/**
 * Login card (design A01; composed from kit: Button(solid-black), GhostIconButton; inferred: no login page in Cursor frames).
 * White bordered card: PiMark 40 -> "Connect to Pi-Remote" -> description -> [optional multi-server picker & URL] -> password input -> black full-width "Connect" -> footnote relay URL.
 * Desktop card 400 wide, input / button 40 tall; mobile card full width, 48 tall, input font size 16.
 * Interactive (P5 LoginContainer): controlled value, "Connect" enabled only when trimmed token is non-empty (design §9.2), Enter = "Connect"; token never logged.
 */
export function PiLoginCard({
  variant,
  modePicker,
  relayHost,
  state = "empty",
  value = "",
  onValueChange,
  onSubmit,
  onConnectIntent,
  errorText,
  serverEditable = false,
  serverValue = "",
  onServerChange,
  serverError,
  onCancelPair,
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
  const [addressChecked, setAddressChecked] = useState(false)
  const parsed = serverEditable ? parseRelayInput(serverValue) : undefined
  const endpoint = parsed && !("error" in parsed) ? parsed.wsUrl : ""
  const addressError = serverError || (addressChecked && parsed && "error" in parsed ? parsed.error : undefined)
  const serverReady = !serverEditable || !!endpoint
  const ready = value.trim().length > 0 && serverReady
  const connecting = state === "connecting"
  const error = state === "error" ? (errorText ?? DEFAULT_ERROR) : null
  const disabled = live ? !ready || connecting : state === "empty" || state === "error"
  const hasSaved = !!savedServers && savedServers.length > 0

  return (
    <form
      data-pi-login-card={state}
      aria-label={t("Connect to Pi-Remote")}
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
          <h1 className="m-0 text-(length:--cw-text-2xl) leading-[26px] font-semibold tracking-[-0.02em] text-(--cw-text)">{t("Connect to Pi-Remote")}</h1>
          <p className="pi-balance mt-0.5 mb-0 text-(length:--cw-text-sm) leading-[18px] text-(--cw-pi-text-secondary)">
            {serverEditable ? (
              t("Enter relay address & token, or scan QR / paste a link")
            ) : phone ? (
              t("Enter your viewer token (stored locally on this device).")
            ) : (
              t("Enter the viewer token. The token is stored only in this browser.")
            )}
          </p>
        </div>
      </div>

      {live && modePicker}

      {live && serverEditable && (
        <div className="mt-6 flex flex-col gap-2.5" data-cw-id="pi-login-server-section">
          <div className="flex items-center justify-between">
            <label htmlFor={serverInputId} className="text-(length:--cw-text-xs) font-medium text-(--cw-pi-text-secondary)">{t("Relay server")}</label>
          </div>
          {hasSaved && (
            <div className="pi-edge-fade-x flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-cw-id="pi-login-saved-servers">
              {savedServers.map((srv) => {
                const active = srv.url === endpoint
                const label = srv.name || srv.host
                return (
                  <div
                    key={srv.id}
                    className={cn(
                      "inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border border-solid pr-1 text-(length:--cw-text-sm) transition-colors",
                      phone ? "h-12" : "h-8",
                      active
                        ? "border-(--pi-tint-blue-border) bg-(--pi-tint-blue) font-medium text-(--cw-text) shadow-(--cw-shadow-card)"
                        : "border-(--cw-border) bg-(--pi-nested-bg) text-(--cw-pi-text-secondary)",
                    )}
                  >
                    <button
                      type="button"
                      data-pi-press="sm"
                      aria-pressed={active}
                      onClick={() => {
                        hapticSelection()
                        onPickServer?.(srv)
                      }}
                      className="inline-flex min-w-0 items-center gap-1.5 self-stretch bg-transparent py-0 pr-0 pl-2.5 text-inherit"
                      title={srv.host}
                    >
                      <Server size={12} strokeWidth={1.8} className="shrink-0" aria-hidden />
                      <span className="max-w-[170px] truncate">{label}</span>
                    </button>
                    {onDeleteServer && (
                      <button
                        type="button"
                        aria-label={t("Remove saved server") + " · " + label}
                        onClick={() => onDeleteServer(srv.id)}
                        className={cn(
                          "inline-flex shrink-0 items-center justify-center rounded-full bg-transparent text-(--cw-text-3) hover:text-(--cw-text)",
                          phone ? "size-11" : "size-7",
                        )}
                      >
                        <X size={14} strokeWidth={2} aria-hidden />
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
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-label={t("Relay server address")}
                aria-invalid={addressError ? true : undefined}
                aria-describedby={addressError ? serverErrorId : undefined}
                placeholder={t("192.168.1.10:7002 or https://...")}
                value={serverValue}
                onChange={(e) => {
                  setAddressChecked(false)
                  onServerChange?.(e.target.value)
                }}
                onBlur={event => {
                  // Inserting a warning between pointerdown and click can
                  // move Paste or Scan out from under the user's finger.
                  if (!(event.relatedTarget instanceof HTMLButtonElement)) setAddressChecked(true)
                }}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === "Enter" || event.key === "Tab") setAddressChecked(true)
                }}
                className={cn(
                  "w-full rounded-(--cw-pi-r-composer-inner) border border-solid bg-(--cw-bg) pl-3.5 text-(--cw-text) placeholder:text-(--cw-text-3) transition-colors focus:border-(--cw-pi-field-focus-border) focus:outline-none",
                  serverValue.trim() ? "pr-16" : "pr-3.5",
                  phone ? "h-12 text-[15px]" : "h-10 text-(length:--cw-text-base)",
                  addressError ? "border-(--cw-pi-error)" : "border-(--cw-border)",
                )}
              />
              {(() => {
                if (!endpoint) return null
                const proto = endpoint.startsWith("wss:") ? "TLS" : "WS"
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
            {addressError && (
              <p id={serverErrorId} role="alert" className="m-0 text-(length:--cw-text-sm) text-(--cw-pi-error)">
                {addressError}
              </p>
            )}
            {onCancelPair && (
              <div className="flex items-center gap-2 rounded-(--cw-radius-button) bg-(--cw-bg) ps-3 pe-1 text-(length:--cw-text-sm)">
                <p role="status" className="my-2 min-w-0 flex-1 text-(--cw-text-2)">
                  {t("Sign in to review this computer before granting access.")}
                </p>
                <button type="button" onClick={onCancelPair} className="min-h-10 shrink-0 px-2 font-medium text-(--cw-text)">
                  {t("Cancel")}
                </button>
              </div>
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
                    <span>{t("Paste link")}</span>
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
                        <PiSpinner size={13} label={t("Scanning…")} />
                        <span>{t("Scanning…")}</span>
                      </>
                    ) : (
                      <>
                        <Camera size={14} strokeWidth={1.8} aria-hidden />
                        <span>{t("Scan QR")}</span>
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
        <div className="mt-4 mb-1.5 text-(length:--cw-text-xs) font-medium text-(--cw-pi-text-secondary)">{t("Access token")}</div>
      )}

      <ATokenInput
        label={t("Viewer token")}
        placeholder={t("Viewer token")}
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
        onFocus={disabled ? undefined : onConnectIntent}
        onPointerEnter={disabled ? undefined : onConnectIntent}
        scale={scale}
        disabled={disabled}
        className={cn(
          "relative mt-4 w-full transition-all duration-150 active:scale-[0.985]",
          !disabled && "!bg-(--cw-pi-accent) !text-(--cw-pi-accent-fg) hover:!bg-(--cw-pi-accent-hover)",
          disabled && "!bg-(--cw-pi-disabled-bg) !text-(--cw-pi-disabled-fg) !opacity-100",
        )}
      >
        <span className={cn("inline-flex items-center gap-1.5", connecting && "opacity-0")}>{t("Connect")}</span>
        {connecting && (
          <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center gap-1.5">
            <PiSpinner size={14} label={t("Connecting")} className="text-current" />
            <span>{t("Connecting…")}</span>
          </span>
        )}
      </APrimaryButton>
      <div className="mt-4 flex items-center justify-between gap-2 text-(length:--cw-text-xs) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">
        <p className="m-0 min-w-0 truncate">
          {relayHost ? tpl`Connect to ${relayHost}` : t("No relay server configured yet")}
        </p>
        {live && onToggleServerEdit && (
          <button
            type="button"
            data-cw-id="pi-login-toggle-server"
            onClick={onToggleServerEdit}
            className="shrink-0 bg-transparent p-0 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary) underline underline-offset-2 hover:text-(--cw-text)"
          >
            {serverEditable ? t("Hide server") : t("Switch server")}
          </button>
        )}
      </div>
    </form>
  )
}
