import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react"
import { ArrowRight, ArrowUp, Mail, Server, X } from "lucide-react"
import { usePiFrame } from "@/components/pi/shared/frame"
import { PiMark } from "@/components/pi/shared/PiMark"
import { t } from "@/i18n/index"
import { LanguagePicker } from "../containers/LanguagePicker"
import { ModePicker } from "./ModeGate"
import { isTeamPage } from "./mode"
import { addressFromTeamPage, describe, enterTeam, savedTeams, saveTeam, TeamClient, TeamError, teamOrigin } from "./api"
import { Dialog, KeyField } from "./controls"
import { credentialKinds, hasTeamCredential } from "./generated/models"
import { isImeKey, sharedInput } from "./sharedInput"

function revealField(field: Element | null, height: number) {
  if (!(field instanceof HTMLInputElement)) return
  const group = field.closest<HTMLElement>(".pt-login .pt-field")
  if (!group) return
  const target = group.offsetHeight <= height ? group : field
  target.scrollIntoView({ block: "nearest" })
}

export function TeamLogin({ initial, notice, onLogin }: {
  initial: string; notice: string; onLogin: (client: TeamClient) => void
}) {
  const [servers, setServers] = useState(savedTeams)
  const [address, setAddress] = useState(() => initial || (isTeamPage() ? teamOrigin(location.origin) : "") || servers[0] || "")
  const [addressIssue, setAddressIssue] = useState<"check" | "paste">()
  const [join, setJoin] = useState(false)
  const [name, setName] = useState("")
  const [secret, setSecret] = useState("")
  const [issued, setIssued] = useState<{ key: string; name: string; expires: number } | null>(null)
  const [discard, confirmDiscard] = useState(false)
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)
  const [help, showHelp] = useState(false)
  const active = useRef<AbortController | null>(null)
  const focusNext = useRef<"switch" | "help" | HTMLInputElement | null>(null)
  const helpButton = useRef<HTMLButtonElement>(null)
  const server = useRef<HTMLInputElement>(null)
  const invited = useRef<HTMLInputElement>(null)
  const signIn = useRef<HTMLButtonElement>(null)
  const origin = teamOrigin(address)
  const needsAddress = !origin && !!(secret.trim() || name.trim())
  const invalidAddress = !origin && (!!addressIssue || needsAddress)
  const { keyboardOpen, vvHeight } = usePiFrame()
  // This is only a local hint. enterTeam still checks the complete format
  // and the destination team before any credential can leave this form.
  const kind = hasTeamCredential(secret) ? secret.trim().split(".", 1)[0] : ""
  const misplaced = kind === (join ? credentialKinds.member : credentialKinds.invite)
  const unsupported = kind === credentialKinds.host || kind === credentialKinds.enrollment
    ? t("This is for a work device. Use a member key or invitation code here.")
    : kind === credentialKinds.session ? t("To sign in on another device, use your member key instead of a session token.") : ""

  useEffect(() => {
    const next = focusNext.current
    focusNext.current = null
    if (next === "help") helpButton.current?.focus({ preventScroll: true })
    else if (next === "switch") (join ? invited : signIn).current?.focus()
    else if (next && !document.hidden && document.activeElement === document.body) next.focus()
  }, [join, help, busy, error])
  // The visual viewport can shrink after the browser has already scrolled
  // the input into view. Keep its label and address guidance visible too.
  useLayoutEffect(() => {
    if (keyboardOpen) revealField(document.activeElement, vvHeight)
  }, [keyboardOpen, vvHeight, addressIssue, needsAddress])
  useEffect(() => {
    const clear = () => {
      active.current?.abort()
      active.current = null
      focusNext.current = null
      setBusy(false)
      showHelp(false)
      setSecret("")
      setName("")
      setIssued(null)
      setError("")
      setAddressIssue(undefined)
      confirmDiscard(false)
    }
    window.addEventListener("pagehide", clear)
    return () => {
      window.removeEventListener("pagehide", clear)
      active.current?.abort()
      active.current = null
    }
  }, [])

  const reset = () => {
    setAddressIssue(undefined)
    setSecret("")
    setName("")
    setIssued(null)
    confirmDiscard(false)
    setError("")
  }
  const switchForm = () => {
    reset()
    if (!join) setName(name)
    // A deliberate move within this address carries just the misplaced
    // value. Every other switch starts with an empty, masked field.
    if (misplaced) {
      setSecret(secret.trim())
      focusNext.current = "switch"
    }
    setJoin(!join)
  }
  const choose = (input: string, pasted = false) => {
    reset()
    const value = addressFromTeamPage(input)
    // Do not render pasted credentials in a plain-text address field.
    if (/pt[miehs]1\.|[#?@]/i.test(value) || (value.length - address.length > 1 && /^[A-Za-z0-9_+=-]{16,}$/.test(value.trim()))) {
      setAddress("")
      setAddressIssue("paste")
    } else {
      setAddress(value)
      if (pasted) setAddressIssue("check")
    }
  }
  const checkAddress = () => {
    setAddressIssue(current => current ?? "check")
    server.current?.focus()
  }
  const advance = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Enter" || isImeKey(event.nativeEvent) || !(event.target instanceof HTMLInputElement) || issued || busy) return
    if (!origin) {
      event.preventDefault()
      checkAddress()
    } else if (event.target === server.current || event.target === invited.current) {
      const empty = Array.from(event.currentTarget.querySelectorAll<HTMLInputElement>("input:required")).find(field => !field.value.trim())
      if (!empty) return
      event.preventDefault()
      empty.focus()
    }
  }
  const closeHelp = () => {
    focusNext.current = "help"
    showHelp(false)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !origin || issued || misplaced || unsupported || !secret.trim() || (join && !name.trim())) return
    const source = document.activeElement
    const controller = active.current = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20000)
    setBusy(true)
    setError("")
    try {
      const result = await enterTeam(origin, secret.trim(), join ? name.trim() : null, controller.signal)
      if (controller.signal.aborted) {
        if (result instanceof TeamClient) result.close()
        return
      }
      setSecret("")
      setServers(saveTeam(origin))
      if (result instanceof TeamClient) onLogin(result)
      else setIssued(result)
    } catch (err) {
      if (active.current === controller) {
        // A disabled fieldset drops focus. Resume an Enter submission at
        // its field without opening the keyboard after a button tap.
        if (source instanceof HTMLInputElement && source !== server.current &&
            err instanceof TeamError && (err.message === "bad_key" || err.message === "bad_invite")) {
          focusNext.current = source
        }
        if (!join && name && err instanceof TeamError && err.message === "bad_key") {
          setSecret("")
          setError(t("This member key is no longer valid. Claim another key or ask an administrator for a new invitation."))
        } else if (name && (err instanceof TypeError || controller.signal.aborted)) {
          const hint = join ? t("If no key appeared, try claiming again with the same invitation.")
            : t("Sign-in was interrupted. Try your saved member key again before claiming another.")
          setError(describe(err) + " " + hint)
        } else setError(describe(err))
      }
    } finally {
      clearTimeout(timer)
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }
  return (
    <div className="pi-hub-surface pt-login-page">
      {/* Language changes reload the page and would discard a key shown only once. */}
      <fieldset className="contents" disabled={busy || !!issued}>
        <LanguagePicker />
      </fieldset>
      <form className="pt-login" autoComplete="off" data-pi-login-card="team" onKeyDown={advance}
        onFocus={e => { if (keyboardOpen) revealField(e.target, vvHeight) }}
        onSubmit={e => void submit(e)} aria-label={t("Connect to Pi-Remote")}>
        <div className="pt-title">
          <div className="pt-mark"><PiMark size={28} /></div>
          <div>
            <h1>{t("Connect to Pi-Remote")}</h1>
            {issued || join ? <p>{issued?.name ?? t("Use the address and key for your team.")}</p>
              : <button ref={helpButton} type="button" className="pt-link text-left" style={{ marginTop: 0 }} disabled={busy}
                  onClick={() => showHelp(true)}>{t("New device or lost key?")}</button>}
          </div>
        </div>
        <ModePicker disabled={busy || !!issued} />
        {issued && discard ? (
          <div className="pt-stack">
            <p>{t("Discard this key from this screen? It stays valid until it expires or you claim another key.")}</p>
            <button type="button" className="pt-action" onClick={() => confirmDiscard(false)}>{t("Back")}</button>
            <button type="button" className="pt-link" onClick={() => {
              setIssued(null); setName(issued.name); confirmDiscard(false)
            }}>{t("Discard")}</button>
          </div>
        ) : issued ? (
          <div className="pt-stack">
            <p>{t("Save your personal member key now. It is shown only once.")}</p>
            <small>{t("Sign in to activate this key. Requesting another key replaces it.")}</small>
            <small>{t("Expires")} · {new Date(issued.expires).toLocaleString()}</small>
            <small>{origin}</small>
            <KeyField label={t("Member login key")} value={issued.key} readOnly />
            <button type="button" className="pt-action primary" onClick={() => {
              setSecret(issued.key); setJoin(false); setIssued(null); setName(issued.name)
            }}>{t("I saved my key")}</button>
            <button type="button" className="pt-link" onClick={() => confirmDiscard(true)}>{t("Cancel")}</button>
          </div>
        ) : (
          <fieldset className="pt-stack" disabled={busy}>
            <div className="pt-field">
              <label htmlFor="pt-address">{t("Team server address")}</label>
              {!!servers.length && (
                <div className="pt-addresses">
                  {servers.map(url => (
                    <div key={url} data-active={url === origin}>
                      <button type="button" title={url} onClick={() => choose(url)}>
                        <Server size={13} aria-hidden /> <span>{new URL(url).host}</span>
                      </button>
                      <button type="button" aria-label={t("Remove saved server")} onClick={() => {
                        setServers(saveTeam(url, true)); if (url === origin) choose("")
                      }}><X size={14} /></button>
                    </div>
                  ))}
                </div>
              )}
              <input ref={server} type="text" id="pt-address" value={address} autoCapitalize="none" autoCorrect="off" autoComplete="off"
                required inputMode="url" spellCheck={false} placeholder="192.168.1.20:8443"
                aria-invalid={invalidAddress || undefined} aria-describedby="pt-address-hint"
                onBlur={() => { if (!origin && !addressIssue) setAddressIssue("check") }}
                onChange={e => choose(e.target.value, (e.nativeEvent as InputEvent).inputType === "insertFromPaste")} />
              <small id="pt-address-hint" role={invalidAddress ? "alert" : undefined}
                className={origin ? "pt-destination" : invalidAddress ? "pt-error" : undefined}>
                {origin ? <>{t("Connect to")} <bdi>{origin}</bdi></> : addressIssue === "paste"
                  ? t("Enter the server address here. Credentials go in the field below.")
                  : t("Enter an IP address or domain with an optional port. Use HTTPS outside localhost.")}
              </small>
            </div>
            {join && <label className="pt-field">{t("Invited name")}
              <input ref={invited} value={name} {...sharedInput(setName, issue => setError(issue?.message ?? ""))}
                autoComplete="off" maxLength={64} required />
            </label>}
            <KeyField key={(join ? "join" : "login") + origin} label={join ? t("Invitation code") : t("Member login key")}
              value={secret} onChange={value => { setSecret(value); setError(""); if (!join) setName("") }} />
            {(unsupported || error) && <p className="pt-error" role="alert">{unsupported || error}</p>}
            {needsAddress && (
              <button type="button" className="pt-action" aria-describedby="pt-address-hint" onClick={checkAddress}>
                <ArrowUp size={16} aria-hidden />{t("Team server address")}
              </button>
            )}
            {misplaced ? (
              !needsAddress && <button type="button" className="pt-action primary" onClick={switchForm}>
                {join ? t("Move this member key to sign-in") : t("Move this code to the invitation form")} <ArrowRight size={17} />
              </button>
            ) : (
              <>
                <button type="submit" className="pt-action primary" ref={signIn}
                  disabled={!origin || !!unsupported || !secret.trim() || (join && !name.trim()) || busy}>
                  {busy ? t("Connecting…") : join ? t("Claim my key") : t("Sign in to team")} <ArrowRight size={17} />
                </button>
                <button type="button" className="pt-link" onClick={switchForm}>
                  {!join && <Mail size={16} aria-hidden />}{join ? t("Back to sign in") : t("Claim a key with an invitation")}
                </button>
              </>
            )}
          </fieldset>
        )}
      </form>
      {help && (
        <Dialog title={t("New device or lost key?")} close={closeHelp}>
          <div className="pt-stack">
            <p>{t("There is no default team password. On a new device, use your saved member key.")}</p>
            <p>{t("After signing in, open Signed-in devices to sign out an old device.")}</p>
            <p>{t("If you lost your key, ask an administrator to reset it and send a new invitation. This signs you out on every device.")}</p>
            <p>{t("If no administrator can sign in, use administrator recovery on the team server.")}</p>
            <button type="button" className="pt-action primary" onClick={closeHelp}>{t("Done")}</button>
          </div>
        </Dialog>
      )}
    </div>
  )
}
