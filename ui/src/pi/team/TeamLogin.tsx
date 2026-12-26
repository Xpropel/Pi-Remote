import { useEffect, useRef, useState, type FormEvent } from "react"
import { ArrowRight, Mail, Server, X } from "lucide-react"
import { PiMark } from "@/components/pi/shared/PiMark"
import { t } from "@/i18n/index"
import { LanguagePicker } from "../containers/LanguagePicker"
import { ModePicker } from "./ModeGate"
import { isTeamPage } from "./mode"
import { addressFromTeamPage, describe, enterTeam, savedTeams, saveTeam, TeamClient, TeamError, teamOrigin } from "./api"
import { KeyField } from "./controls"
import { sharedInput } from "./sharedInput"

export function TeamLogin({ initial, notice, onLogin }: {
  initial: string; notice: string; onLogin: (client: TeamClient) => void
}) {
  const [servers, setServers] = useState(savedTeams)
  const [address, setAddress] = useState(() => initial || (isTeamPage() ? teamOrigin(location.origin) : "") || servers[0] || "")
  const [join, setJoin] = useState(false)
  const [name, setName] = useState("")
  const [secret, setSecret] = useState("")
  const [issued, setIssued] = useState<{ key: string; name: string; expires: number } | null>(null)
  const [discard, confirmDiscard] = useState(false)
  const [error, setError] = useState(notice)
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  const origin = teamOrigin(address)
  useEffect(() => {
    const clear = () => {
      active.current?.abort()
      active.current = null
      setBusy(false)
      setSecret("")
      setName("")
      setIssued(null)
      setError("")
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
    setSecret("")
    setName("")
    setIssued(null)
    confirmDiscard(false)
    setError("")
  }
  const choose = (input: string) => {
    reset()
    const value = addressFromTeamPage(input)
    // Do not render pasted credentials in a plain-text address field.
    if (/pt[miehs]1\.|[#?@]/i.test(value) || (value.length - address.length > 1 && /^[A-Za-z0-9_+=-]{16,}$/.test(value.trim()))) {
      setAddress("")
      setError(t("Enter the server address here. Credentials go in the field below."))
    } else setAddress(value)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !origin || issued || !secret.trim() || (join && !name.trim())) return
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
        if (!join && name && err instanceof TeamError && err.message === "bad_key") {
          setSecret("")
          setError(t("This member key is no longer valid. Claim another key or ask an administrator for a new invitation."))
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
      <LanguagePicker />
      <form className="pt-login" autoComplete="off" data-pi-login-card="team" onSubmit={e => void submit(e)} aria-label={t("Connect to Pi-Remote")}>
        <div className="pt-title">
          <div className="pt-mark"><PiMark size={28} /></div>
          <div>
            <h1>{t("Connect to Pi-Remote")}</h1>
            <p>{issued ? issued.name : t("Use the address and key for your team.")}</p>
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
              <input type="text" id="pt-address" value={address} autoCapitalize="none" autoCorrect="off" autoComplete="off"
                required inputMode="url" spellCheck={false} placeholder="192.168.1.20:8443" onChange={e => choose(e.target.value)} />
              {origin ? <small className="pt-destination">{t("Connect to")} <bdi>{origin}</bdi></small>
                : <small>{t("Enter an IP address or domain with an optional port. Use HTTPS outside localhost.")}</small>}
            </div>
            {join && <label className="pt-field">{t("Invited name")}
              <input value={name} {...sharedInput(setName, issue => setError(issue?.message ?? ""))}
                autoComplete="off" maxLength={64} required />
            </label>}
            <KeyField key={(join ? "join" : "login") + origin} label={join ? t("Invitation code") : t("Member login key")}
              value={secret} onChange={value => { setSecret(value); setError(""); if (!join) setName("") }} />
            {error && <p className="pt-error" role="alert">{error}</p>}
            <button type="submit" className="pt-action primary"
              disabled={!origin || !secret.trim() || (join && !name.trim()) || busy}>
              {busy ? t("Connecting…") : join ? t("Claim my key") : t("Sign in to team")} <ArrowRight size={17} />
            </button>
            <button type="button" className="pt-link" onClick={() => {
              reset()
              if (!join) setName(name)
              setJoin(!join)
            }}>
              {!join && <Mail size={16} aria-hidden />}{join ? t("Back to sign in") : t("Claim a key with an invitation")}
            </button>
          </fieldset>
        )}
      </form>
    </div>
  )
}
