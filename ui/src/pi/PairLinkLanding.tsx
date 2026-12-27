import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { Check, KeyRound } from "@/components/kit/icons"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { ASectionLabel, ATextButton, ATokenInput } from "@/components/pi/shell/parts"
import { useNow } from "@/pi/hooks/useNow"
import { ADMIN_TOKEN_COPY, adminTokenReady, pairRemainText, platformLabel } from "@/relay/devices"
import {
  normalizePairCodeInput,
  pairLinkError,
  pairLinkExpired,
  type PairLookupInfo,
} from "@/relay/pairLink"
import type { Relay } from "@/relay/useRelay"
import { t, tpl } from "../i18n/index.ts"

type Phase = "entry" | "lookup" | "confirm" | "success" | "expired" | "invalid"

/** The short code is used only for lookup. Confirmation and retries
 * always use the same reviewed request from the current relay boot. */
export function PairLinkLanding({
  relay,
  initialCode,
  onExit,
  onShowDevices,
}: {
  relay: Relay
  /** Normalized code from QR scan; null = entered via landing without a usable code, prompt manual input */
  initialCode: string | null
  /** Leave landing page and return to main UI */
  onExit: () => void
  /** Open device list on success: return to main UI and open "Devices & Pairing" */
  onShowDevices: () => void
}) {
  const now = useNow(1000)
  const [code, setCode] = useState<string | null>(initialCode)
  const [step, setPhase] = useState<Phase>(initialCode ? "lookup" : "entry")
  const [info, setInfo] = useState<PairLookupInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const phase = step === "confirm" && !approving && !uncertain && info && pairLinkExpired(info.expiresAt, now) ? "expired" : step
  const [lookupNonce, setLookupNonce] = useState(0)
  const [codeDraft, setCodeDraft] = useState("")
  const [codeError, setCodeError] = useState<string | null>(null)
  // Admin token: in memory for this tab only
  const [adminDraft, setAdminDraft] = useState("")
  const [adminEditing, setAdminEditing] = useState(false)
  const { authed, lookupPairLink } = relay
  const signed = relay.viewerGrant.mode === "signature"
  const adminSaved = relay.viewerGrant.mode === "token"
  const adminReady = signed || (adminSaved && !adminEditing)
  // Reset to true on mount (matches PairingContainer StrictMode handling)
  const alive = useRef(true)
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // Parent layout effects first commit the authenticated viewer grant. A
  // lookup dispatched from the child's layout phase would still see the
  // previous grant on the first render after signing in.
  useEffect(() => {
    if (!authed || !code || phase !== "lookup") return
    const controller = new AbortController()
    const { signal } = controller
    void lookupPairLink(code, signal).then(
      next => {
        if (!alive.current || signal.aborted) return
        setInfo(next)
        setError(null)
        setPhase(pairLinkExpired(next.expiresAt, Date.now()) ? "expired" : "confirm")
      },
      cause => {
        if (!alive.current || signal.aborted) return
        const mapped = pairLinkError(cause)
        if (mapped.kind === "invalid") setPhase("invalid")
        else if (mapped.kind === "expired") setPhase("expired")
        else setError(mapped.text)
      },
    )
    return () => controller.abort()
  }, [authed, lookupPairLink, code, phase, lookupNonce])

  const submitCode = () => {
    const next = normalizePairCodeInput(codeDraft)
    if (!next) {
      setCodeError(t("The pairing code is 8 letters and digits. Check that it matches what's shown on your computer"))
      return
    }
    setCodeError(null)
    setUncertain(false)
    setError(null)
    setInfo(null)
    setCode(next)
    setCodeDraft("")
    setLookupNonce((n) => n + 1)
    setPhase("lookup")
  }

  const approve = async () => {
    if (!info || approving || !adminReady || phase !== "confirm") return
    setApproving(true)
    setError(null)
    try {
      await relay.approvePairLink(info)
      if (alive.current) setPhase("success")
    } catch (e) {
      if (!alive.current) return
      const mapped = pairLinkError(e)
      if (mapped.kind === "expired") setPhase("expired")
      else if (mapped.kind === "invalid") setPhase("invalid")
      else {
        setError(mapped.text)
        // Saved admin token was rejected by relay: expand input so user can re-enter and save before confirming again
        if (mapped.kind === "unknown-result") setUncertain(true)
        if (mapped.kind === "admin" && !signed) {
          setAdminDraft("")
          setAdminEditing(true)
        }
      }
    } finally {
      if (alive.current) setApproving(false)
    }
  }

  const deviceName = info?.name || t("Unnamed device")

  return (
    <main className="flex min-h-dvh items-center justify-center bg-(--cw-bg) px-4 py-10">
      <div className="flex w-full max-w-[420px] flex-col rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-surface) p-5 sm:p-6">
        <p className="m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">Pi-Remote</p>
        <h1 className="mt-1 mb-0 text-(length:--cw-text-xl) leading-(--cw-leading-tight) font-semibold text-(--cw-text)">{t("Link a new device")}</h1>

        {relay.relayDisplayHost && (
          <p className="mt-2 mb-0 break-all text-(length:--cw-text-sm) text-(--cw-text-2)">
            {t("Relay server")} <bdi dir="ltr">{relay.relayDisplayHost}</bdi>
          </p>
        )}
        {!authed ? (
          <LoginSection relay={relay} onExit={onExit} />
        ) : phase === "lookup" ? (
          <section className="mt-4 flex flex-col gap-3">
            {error ? (
              <>
                <p role="alert" className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-pi-error)">
                  {error}
                </p>
                <PrimaryButton
                  onClick={() => {
                    setError(null)
                    setLookupNonce((n) => n + 1)
                  }}
                >{t("Retry")}</PrimaryButton>
                <div className="flex items-center justify-between">
                  <ATextButton tone="link" onClick={() => setPhase("entry")}>{t("Enter pairing code manually")}</ATextButton>
                  <ATextButton onClick={onExit}>{t("Back")}</ATextButton>
                </div>
              </>
            ) : (
              <div className="flex items-center gap-2 text-(length:--cw-text-md) text-(--cw-pi-text-secondary)">
                <PiSpinner size={14} tone="muted" label={t("Confirming this device")} />{t("Confirming this device…")}</div>
            )}
          </section>
        ) : phase === "confirm" && info ? (
          <section className="mt-4 flex flex-col">
            <ASectionLabel className="mb-2">{t("A device is waiting for your confirmation")}</ASectionLabel>
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-(length:--cw-text-lg) leading-(--cw-leading-tight) font-medium text-(--cw-text)">{deviceName}</span>
              <span className="mt-0.5 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">
                {platformLabel(info.platform) || t("Unknown platform")} · {uncertain ? t("Check previous request") : tpl`Expires in ${pairRemainText(info.expiresAt - now)}`}</span>
            </div>

            <div className="mt-4 flex flex-col items-center gap-1 rounded-(--cw-radius-card) bg-(--cw-code-bg) px-4 py-3">
              <span className="text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{t("Verification digits")}</span>
              <span className="font-mono text-[36px] leading-[42px] font-semibold text-(--cw-text)">{info.checkDigits.split("").join(" ")}</span>
              <span className="text-center text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{t("Confirm only if these two digits match the ones on your computer.")}</span>
            </div>

            <p className="mt-4 mb-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("This computer will join your personal account. You can revoke its access in Settings under Device.")}</p>
            <p className="mt-2 mb-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{t("Only link the device that you're currently showing the QR code on.")}</p>

            <div aria-hidden className="my-4 h-px bg-(--cw-divider-soft)" />
            {signed ? (
              <p className="m-0 text-(length:--cw-text-md) text-(--cw-text-2)">{t("Using this viewer’s administrator access.")}</p>
            ) : (
              <>
                <ASectionLabel className="mb-2">{t("Admin token")}</ASectionLabel>
                {adminEditing || !adminSaved ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <ATokenInput
                        label={t("Admin token")}
                        placeholder={t("Enter admin token")}
                        value={adminDraft}
                        onValueChange={setAdminDraft}
                        revealLabel={t("Show token")}
                        hideLabel={t("Hide token")}
                        autoComplete="off"
                        className="min-w-0 flex-1"
                      />
                      <ATextButton
                        tone="link"
                        disabled={!adminTokenReady(adminDraft)}
                        onClick={() => {
                          relay.setAdminToken(adminDraft.trim())
                          setAdminDraft("")
                          setAdminEditing(false)
                        }}
                      >{t("Use in this tab")}</ATextButton>
                      {adminSaved ? (
                        <ATextButton
                          onClick={() => {
                            setAdminDraft("")
                            setAdminEditing(false)
                          }}
                        >{t("Cancel")}</ATextButton>
                      ) : null}
                    </div>
                    <p className="m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">
                      {ADMIN_TOKEN_COPY.hint}
                      {adminSaved ? "" : tpl` ${ADMIN_TOKEN_COPY.required}.`}
                    </p>
                  </div>
                ) : (
                  <div className="flex min-w-0 items-center gap-2 text-(length:--cw-text-md) text-(--cw-text-2)">
                    <KeyRound aria-hidden size={14} strokeWidth={1.5} className="shrink-0 text-(--cw-text-3)" />
                    <span className="min-w-0 truncate">{t("Available in this tab")}</span>
                    <span aria-hidden className="text-(--cw-text-4)">·</span>
                    <ATextButton
                      tone="link"
                      className="-ml-1"
                      onClick={() => {
                        setAdminDraft("")
                        setAdminEditing(true)
                      }}
                    >{t("Change")}</ATextButton>
                  </div>
                )}
              </>
            )}

            {error ? (
              <p role="alert" className="mt-3 mb-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
                {error}
              </p>
            ) : null}

            <PrimaryButton disabled={!adminReady || approving} onClick={() => void approve()} className="mt-4">
              {approving ? t("Linking…") : uncertain ? t("Check previous request") : t("Confirm link")}
            </PrimaryButton>
            {!approving && <div className="mt-2 flex items-center justify-between">
              <ATextButton onClick={onExit}>{t("Not this device")}</ATextButton>
              <ATextButton
                tone="link"
                onClick={() => {
                  setInfo(null)
                  setUncertain(false)
                  setAdminDraft("")
                  setError(null)
                  setPhase("entry")
                }}
              >{t("Enter pairing code manually")}</ATextButton>
            </div>}
          </section>
        ) : phase === "success" ? (
          <section className="mt-4 flex flex-col gap-2">
            <div role="status" className="flex items-center gap-1.5 text-(length:--cw-text-lg) font-medium text-(--cw-text)">
              <Check aria-hidden size={18} strokeWidth={2} className="text-(--cw-green)" />{t("Linked")}</div>
            <p className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("“")}{deviceName}{t("” was added. Check the confirmation on that computer, then restart Pi to load the new credentials.")}</p>
            <PrimaryButton onClick={onShowDevices} className="mt-2">{t("View device list")}</PrimaryButton>
            <ATextButton onClick={onExit} className="self-center">{t("Done")}</ATextButton>
          </section>
        ) : phase === "expired" ? (
          <section className="mt-4 flex flex-col">
            <h2 className="m-0 text-(length:--cw-text-lg) font-medium text-(--cw-text)">{t("This link has expired")}</h2>
            <p className="mt-2 mb-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("Run attach --link again on your computer. Scan the new QR code or enter the new pairing code below.")}</p>
            <CodeEntry draft={codeDraft} error={codeError} onChange={setCodeDraft} onSubmit={submitCode} />
            <ATextButton onClick={onExit} className="mt-2 self-start">{t("Back")}</ATextButton>
          </section>
        ) : phase === "invalid" ? (
          <section className="mt-4 flex flex-col">
            <h2 className="m-0 text-(length:--cw-text-lg) font-medium text-(--cw-text)">{t("This link is invalid")}</h2>
            <p className="mt-2 mb-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("It may have already been used, or the computer may have closed the display window. Display it again on your computer, then scan it or enter the code below.")}</p>
            <CodeEntry draft={codeDraft} error={codeError} onChange={setCodeDraft} onSubmit={submitCode} />
            <ATextButton onClick={onExit} className="mt-2 self-start">{t("Back")}</ATextButton>
          </section>
        ) : (
          <section className="mt-4 flex flex-col">
            <p className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("Run attach --link on your computer. Scan its QR code or enter the eight letters and digits below.")}</p>
            <CodeEntry draft={codeDraft} error={codeError} onChange={setCodeDraft} onSubmit={submitCode} />
            <ATextButton onClick={onExit} className="mt-2 self-start">{t("Back")}</ATextButton>
          </section>
        )}
      </div>
    </main>
  )
}

function PrimaryButton({
  children,
  disabled,
  onClick,
  className,
}: {
  children: ReactNode
  disabled?: boolean
  onClick: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-11 w-full items-center justify-center rounded-(--cw-radius-button) bg-(--cw-primary) px-4 text-(length:--cw-text-md) font-medium text-(--cw-primary-fg) hover:bg-(--cw-primary)/85 disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  )
}

/** Manual pairing code entry (fallback, §6): enter 8-char code when scanning fails, sharing the same lookup / approve path. */
function CodeEntry({
  draft,
  error,
  onChange,
  onSubmit,
}: {
  draft: string
  error: string | null
  onChange: (value: string) => void
  onSubmit: () => void
}) {
  return (
    <form
      className="mt-4 flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
    >
      <ASectionLabel>{t("Pairing code")}</ASectionLabel>
      <div className="flex min-w-0 items-center gap-2">
        <input
          type="text"
          aria-label={t("Pairing code")}
          placeholder="XXXX-XXXX"
          value={draft}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value.toUpperCase())}
          className="h-11 min-w-0 flex-1 rounded-(--cw-radius-button) border border-solid border-(--cw-border) bg-(--cw-surface) px-3 font-mono text-[17px] tracking-[0.08em] text-(--cw-text) outline-none placeholder:text-(--cw-text-4) focus:border-(--cw-pi-field-focus-border)"
        />
        <ATextButton tone="link" type="submit" disabled={!draft.trim()}>{t("Continue")}</ATextButton>
      </div>
      {error ? (
        <p role="alert" className="m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-error)">
          {error}
        </p>
      ) : null}
    </form>
  )
}

/**
 * Landing page when signed out: sign in with viewer token first (same token and localStorage key as normal Pi-Remote),
 * then resume lookup automatically without losing the code (kept in memory after clearing the hash).
 */
function LoginSection({ relay, onExit }: { relay: Relay; onExit: () => void }) {
  const [draft, setDraft] = useState("")
  const showForm = !relay.token || !!relay.authError
  return (
    <section className="mt-4 flex flex-col gap-3">
      {showForm ? (
        <>
          <p className="m-0 text-(length:--cw-text-md) leading-[20px] text-(--cw-text-2)">{t("Before opening the QR code link, sign in to this relay using the viewer token (the same one used to open Pi-Remote).")}</p>
          <div className="flex min-w-0 items-center gap-2">
            <ATokenInput
              label={t("Viewer token")}
              placeholder={t("Enter viewer token")}
              value={draft}
              onValueChange={setDraft}
              revealLabel={t("Show token")}
              hideLabel={t("Hide token")}
              autoComplete="off"
              className="min-w-0 flex-1"
            />
            <ATextButton tone="link" disabled={!draft.trim()} onClick={() => relay.login(draft)}>{t("Sign in")}</ATextButton>
          </div>
          {relay.authError ? (
            <p role="alert" className="m-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
              {relay.authError}
            </p>
          ) : null}
        </>
      ) : (
        <div className="flex items-center gap-2 text-(length:--cw-text-md) text-(--cw-pi-text-secondary)">
          <PiSpinner size={14} tone="muted" label={t("Connecting")} />{t("Connecting…")}{relay.status && relay.status !== t("Not connected") ? tpl` (${relay.status})` : ""}
        </div>
      )}
      <ATextButton onClick={onExit} className="self-start">{t("Back")}</ATextButton>
    </section>
  )
}
