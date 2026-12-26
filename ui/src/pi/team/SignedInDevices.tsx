import { useState, type FormEvent } from "react"
import { Monitor, Smartphone } from "lucide-react"
import { t } from "@/i18n/index"
import { problemOf, type TeamProblem, type TeamClient } from "./api"
import type { Result } from "./generated/contract"
import { Dialog, KeyField, Problem } from "./controls"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Login = Result<"logins">["items"][number]
const names = { android: "Android", ios: "iOS", windows: "Windows", macos: "macOS", linux: "Linux", other: t("Web") }

function Device({ item }: { item: Login }) {
  const Icon = ["android", "ios"].includes(item.platform) ? Smartphone : Monitor
  return (
    <>
      <span className="pt-symbol"><Icon size={18} /></span>
      <span>
        <strong>{names[item.platform]} · {item.current ? t("This device") : item.online ? t("Online") : t("Offline")}</strong>
        <small>{new Date(item.created).toLocaleString()} · {item.id.slice(0, 6)}</small>
      </span>
    </>
  )
}

export function SignedInDevices({ client, channel, close }: {
  client: TeamClient; channel: Channel; close: () => void
}) {
  const [selected, select] = useState("")
  const [generation, refresh] = useState(0)
  const { data, error } = useTeamData(client, channel.devicesReady ? client.resource("logins", {}) : undefined,
    channel.logins + generation)
  const target = data?.items.find(item => item.id === selected && !item.current)
  if (target) {
    return <Confirmation key={target.id} client={client} item={target} back={() => {
      select("")
      refresh(value => value + 1)
    }} />
  }
  return (
    <Dialog title={t("Signed-in devices")} close={close}>
      <div className="pt-stack">
        <small><bdi>{client.origin}</bdi> · <bdi>{client.account.name}</bdi></small>
        <p>{t("Each sign-in is listed separately. If your key was exposed, ask an administrator to reset it.")}</p>
        {error && <p role="alert" className="pt-error">{error}</p>}
        {!error && !data && <small>{t("Loading…")}</small>}
        <div className="pt-card">
          {data?.items.map(item => (
            <div className="pt-item pt-login-item" key={item.id}>
              <Device item={item} />
              {!item.current && <button type="button" className="pt-link danger" onClick={() => select(item.id)}>
                {t("Sign out")}
              </button>}
            </div>
          ))}
        </div>
        <button className="pt-action" onClick={() => refresh(value => value + 1)}>{t("Refresh")}</button>
      </div>
    </Dialog>
  )
}

function Confirmation({ client, item, back }: { client: TeamClient; item: Login; back: () => void }) {
  const write = useViewAction(client)
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<TeamProblem>()
  const revoke = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !proof.trim()) return
    setBusy(true)
    try {
      await write("revokeLogin", { sessionId: item.id }, { proof: proof.trim() })
      back()
    } catch (err) {
      setProof("")
      setError(problemOf(err))
      setBusy(false)
    }
  }
  return (
    <Dialog title={t("Sign out device")} close={back} busy={busy}>
      <form className="pt-stack" onSubmit={event => void revoke(event)} autoComplete="off">
        <div className="pt-item pt-login-item"><Device item={item} /></div>
        <p>{t("This ends the selected sign-in and clears its drafts. Your member key stays valid.")}</p>
        <KeyField label={t("Your member key")} value={proof} onChange={setProof} />
        {error && <Problem problem={error} />}
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={back}>{t("Cancel")}</button>
          <button type="submit" className="pt-action destructive" disabled={busy || !proof.trim()}>{t("Sign out device")}</button>
        </div>
      </form>
    </Dialog>
  )
}
