import { memo, useCallback, useState, type FormEvent } from "react"
import { t, tpl } from "@/i18n/index"
import { hasTeamCredential } from "@/relay/credentials"
import { problemOf, type Device, type TeamClient, type TeamProblem, type Ticket } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { limits } from "./generated/models"
import { permissionList } from "./labels"
import { usePager } from "./Pager"
import { PermissionTemplate } from "./PermissionTemplate"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Choice = { project: Device; bits: number }
type Change = (project: Device, bits: number) => void
type Selection = Record<string, Choice>
type Props = {
  client: TeamClient; channel: Channel; scope?: Device; version: number; latest?: number
  completed: (ticket: Ticket) => void; close: () => void
}

const ChoiceRow = memo(function ChoiceRow({ project, bits, disabled, change }: Choice & { disabled: boolean; change: Change }) {
  return (
    <fieldset className="pt-grants" disabled={disabled}>
      <legend><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></legend>
      <PermissionTemplate bits={bits} choose={value => change(project, value)} />
      {!!bits && <small>{permissionList(bits)}</small>}
    </fieldset>
  )
})

// Keep the selected project revisions alongside their names and masks,
// independent of the currently visible page. Nothing is written until the
// grant summary and the recipient have been confirmed in the same form.
export function Invitation({ client, channel, scope, version, latest, completed, close }: Props) {
  const write = useViewAction(client)
  const [name, setName] = useState("")
  const [proof, setProof] = useState("")
  const [selection, select] = useState<Selection>({})
  const [picking, pick] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<TeamProblem>()
  const stale = version !== latest
  const rows = Object.values(selection)
  const valid = !!name.trim() && (!scope || !!rows.length) && (!client.requireAdminProof || !!proof.trim())
  const change = useCallback<Change>((project, bits) => {
    setProof("")
    select(current => {
      const next = { ...current }
      if (!bits) delete next[project.id]
      else next[project.id] = { project, bits }
      return next
    })
  }, [])
  const invite = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || stale || !valid) return
    setBusy(true)
    setProblem(undefined)
    try {
      const initialGrants = Object.fromEntries(rows.map(({ project, bits }) =>
        [project.id, { projectRevision: project.revision, bits }]))
      const ticket = await write("invite", {}, {
        name, version, ...(rows.length ? { initialGrants } : {}),
        ...(client.requireAdminProof ? { proof: proof.trim() } : {}),
      })
      completed(ticket)
    } catch (err) {
      setProof("")
      setProblem(problemOf(err))
      setBusy(false)
    }
  }
  if (picking) return <ProjectPicker client={client} channel={channel} version={version} latest={latest}
    selection={selection} change={change} done={() => pick(false)} />
  return (
    <Dialog title={t("Invite member")} busy={busy} close={close}>
      <form className="pt-stack" onSubmit={event => void invite(event)} autoComplete="off">
        <label className="pt-field">{t("Invited name")}
          <input value={name} maxLength={64} required disabled={busy}
            onChange={event => setName(hasTeamCredential(event.target.value) ? "" : event.target.value)} />
        </label>
        {scope ? (
          <ChoiceRow project={scope} bits={selection[scope.id]?.bits ?? 0} change={change} disabled={busy || stale} />
        ) : (
          <div className="pt-stack compact">
            <div className="pt-row pt-invite-count">
              <strong>{tpl`Projects · ${rows.length}`}</strong>
              <button type="button" className="pt-link" disabled={busy || stale}
                onClick={() => { setProof(""); pick(true) }}>{t("Choose projects")}</button>
            </div>
            {rows.map(({ project, bits }) => (
              <div key={project.id} className="pt-invite-grant">
                <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>
                <p>{permissionList(bits)}</p>
              </div>
            ))}
          </div>
        )}
        <small>{rows.length ? t("These permissions take effect when the member first signs in.")
          : scope ? t("Choose a permission template for this project.")
            : t("No project access selected. You can grant access later.")}</small>
        {client.requireAdminProof && <KeyField label={t("Your member key")} value={proof} onChange={setProof} />}
        {stale ? <Problem problem={{ message: t("The server changed. Review the latest details and try again.") }} />
          : problem && <Problem problem={problem} />}
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="pt-action primary" disabled={busy || stale || !valid}>
            {busy ? t("Saving…") : t("Invite member")}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

function ProjectPicker({ client, channel, version, latest, selection, change, done }: Pick<Props, "client" | "channel" | "version" | "latest"> & {
  selection: Selection; change: Change; done: () => void
}) {
  const pager = usePager()
  const { data, error } = useTeamData(client, client.resource("devices", {}, { ...pager.query, enrolled: "true" }),
    channel.directory, { onData: pager.received })
  const stale = version !== latest || (!!data && version !== data.version)
  const count = Object.keys(selection).length
  return (
    <Dialog title={t("Choose projects")} close={done} className="pt-choice-dialog">
      <div className="pt-stack pt-picker">
        {pager.search(t("Search projects"))}
        {pager.controls(data?.page, false)}
        {error && <button type="button" className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
        {stale && <Problem problem={{ message: t("The server changed. Review the latest details and try again.") }} />}
        {!data && !error && <p>{t("Loading…")}</p>}
        {data && !data.items.length && <p>{pager.filter ? t("No matching results") : t("Enroll a project before granting access.")}</p>}
        {count >= limits.grantChanges && <p>{t("Save these changes before editing more projects.")}</p>}
        {data && !!data.items.length && (
          <div className="pt-stack pt-grant-pages" key={JSON.stringify(pager.query)}>
            {data.items.map(project => (
              <ChoiceRow key={project.id} project={project} bits={selection[project.id]?.bits ?? 0} change={change}
                disabled={stale || !!error || (count >= limits.grantChanges && !selection[project.id])} />
            ))}
          </div>
        )}
        <div className="pt-row">
          <strong>{tpl`Projects · ${count}`}</strong>
          <button className="pt-action primary" type="button" onClick={done}>{t("Done")}</button>
        </div>
      </div>
    </Dialog>
  )
}
