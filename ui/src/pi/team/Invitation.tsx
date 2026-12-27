import { memo, useCallback, useMemo, useRef, useState, type FormEvent } from "react"
import { t, tpl } from "@/i18n/index"
import { problemOf, rejectedWrite, TeamError, type Device, type TeamClient, type TeamProblem, type Ticket } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { sharedInput } from "./sharedInput"
import { limits } from "./generated/models"
import { permissionList } from "./labels"
import { usePager } from "./Pager"
import { PermissionTemplate } from "./PermissionTemplate"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Choice = { project: Device; bits: number }
type Change = (project: Device, bits: number) => void
type Selection = Record<string, Choice>
type Props = {
  client: TeamClient; channel: Channel; scope?: Device; opened: number; verified: boolean
  completed: (ticket: Ticket) => void; close: () => void
}

const ChoiceRow = memo(function ChoiceRow({ project, bits, disabled, change }: Choice & { disabled: boolean; change: Change }) {
  return (
    <fieldset className="pt-grants" disabled={disabled}>
      <legend><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></legend>
      {project.owner && <small>{t("Project owner")} · <bdi>{project.owner.name}</bdi></small>}
      <PermissionTemplate bits={bits} choose={value => change(project, value)} />
      {!!bits && <small>{permissionList(bits)}</small>}
    </fieldset>
  )
})

const Summary = memo(function Summary({ rows, invalid, change, locked }: {
  rows: Choice[]; invalid?: string[]; change: Change; locked: boolean
}) {
  const changed = new Set(invalid)
  const list = useRef<HTMLDivElement>(null)
  const ordered = changed.size ? [...rows].sort((a, b) =>
    Number(changed.has(b.project.id)) - Number(changed.has(a.project.id))) : rows
  return (
    <div className="pt-stack compact pt-grant-pages pt-invite-list" key={changed.values().next().value}
      role="region" ref={list} tabIndex={0} aria-label={t("Projects")}>
      {ordered.map(({ project, bits }) => (
        <div key={project.id} className="pt-invite-grant">
          <div className="pt-row">
            <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>
            <button type="button" className="pt-link" disabled={locked} onClick={() => {
              list.current?.focus({ preventScroll: true })
              change(project, 0)
            }}
              aria-label={t("Remove") + " " + project.device + " · " + project.name}>{t("Remove")}</button>
          </div>
          {changed.has(project.id) && <strong className="pt-error">{t("Remove this project or select it again.")}</strong>}
          {project.owner && <small>{t("Project owner")} · <bdi>{project.owner.name}</bdi></small>}
          <p>{permissionList(bits)}</p>
        </div>
      ))}
    </div>
  )
})

// Keep the selected project revisions alongside their names and masks,
// independent of the currently visible page. Nothing is written until the
// grant summary and the recipient have been confirmed in the same form.
export function Invitation({ client, channel, scope, opened, completed, close, verified }: Props) {
  const write = useViewAction(client)
  const [name, setName] = useState("")
  const [proof, setProof] = useState("")
  const [selection, select] = useState<Selection>({})
  const [picking, pick] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<TeamProblem>()
  const [uncertain, retry] = useState<string>()
  const [attempt, recheck] = useState(0)
  const locked = busy || !!uncertain
  const rows = useMemo(() => Object.values(selection), [selection])
  const initialGrants = useMemo(() => Object.fromEntries(rows.map(({ project, bits }) =>
    [project.id, { projectRevision: project.revision, ownerId: project.owner?.id ?? null, bits }])), [rows])
  // A directory change may concern any number of unrelated accounts.
  // Verify only this selection, never the name or proof. A newer event
  // cannot release an older result while the follow-up read is in flight.
  const check = verified && !picking && !locked && !!rows.length && (opened !== channel.directory || attempt > 0)
  const resource = useMemo(() => check ? {
    key: "check/" + attempt + "/" + JSON.stringify(initialGrants),
    read: (signal: AbortSignal) => client.checkInvitation({ initialGrants }, signal),
  } : undefined, [attempt, check, client, initialGrants])
  const status = useTeamData(client, resource, channel.directory, { connection: channel.connection })
  const checked = status.generation === channel.directory && !status.error ? status.data : undefined
  const stale = !!checked?.invalid.length
  const valid = verified && !problem?.privateText && !!name.trim() && (!scope || !!rows.length) &&
    (!client.requireAdminProof || !!proof.trim()) && (!check || (!!checked && !stale))
  const change = useCallback<Change>((project, bits) => {
    setProof("")
    select(current => {
      if (bits && !current[project.id] && Object.keys(current).length >= limits.grantChanges) return current
      const next = { ...current }
      if (!bits) delete next[project.id]
      else next[project.id] = { project, bits }
      return next
    })
  }, [])
  const invite = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !valid) return
    const operationId = uncertain || crypto.randomUUID()
    setBusy(true)
    setProblem(undefined)
    try {
      const ticket = await write("invite", {}, {
        name, operationId, ...(rows.length ? { initialGrants } : {}),
        ...(client.requireAdminProof ? { proof: proof.trim() } : {}),
      })
      completed(ticket)
    } catch (err) {
      if (!rejectedWrite(err)) retry(operationId)
      else if (err instanceof TeamError && err.message !== "verify_key") {
        retry(undefined)
        if (err.message === "conflict" || err.message === "missing") recheck(n => n + 1)
      }
      setProof("")
      setProblem(problemOf(err))
      setBusy(false)
    }
  }
  // Keep the invitation draft and its operation ID across an interruption,
  // including a lost receipt. Never retain the administrator's typed key.
  if (!verified || stale) {
    if (proof) setProof("")
    if (!verified) return null
  }
  if (picking) return <ProjectPicker client={client} channel={channel}
    selection={selection} change={change} done={() => pick(false)} />
  return (
    <Dialog title={t("Invite member")} busy={busy} close={close} className={scope ? undefined : "pt-choice-dialog"}>
      <form className="pt-stack" onSubmit={event => void invite(event)} autoComplete="off">
        <label className="pt-field">{t("Invited name")}
          <input value={name} maxLength={64} required disabled={locked} {...sharedInput(setName, setProblem)} />
        </label>
        {scope ? (
          <ChoiceRow project={scope} bits={selection[scope.id]?.bits ?? 0} change={change} disabled={locked || stale} />
        ) : (
          <>
            <div className="pt-row pt-invite-count">
              <strong>{tpl`Projects · ${rows.length}`}</strong>
              <button type="button" className="pt-link" disabled={locked}
                onClick={() => { setProof(""); pick(true) }}>{t("Choose projects")}</button>
            </div>
            {!!rows.length && <Summary rows={rows} invalid={checked?.invalid} change={change} locked={locked} />}
          </>
        )}
        <small>{rows.length ? t("These permissions take effect when the member first signs in.")
          : scope ? t("Choose a permission template for this project.")
            : t("No project access selected. You can grant access later.")}</small>
        {client.requireAdminProof && !stale && <KeyField key={scope ? selection[scope.id]?.bits : rows.length}
          label={t("Your member key")} value={proof} onChange={setProof} />}
        {check && !checked && (status.error ?
          <button type="button" className="pt-link" onClick={() => recheck(n => n + 1)}>{status.error} · {t("Retry")}</button> :
          <small role="status">{t("Loading…")}</small>)}
        {uncertain && <p>{t("Retry will submit this request only if the server hasn’t already accepted it.")}</p>}
        {stale ? <Problem problem={{ message: t("The server changed. Review the latest details and try again."), requestId: problem?.requestId }} />
          : problem && <Problem problem={problem} />}
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="pt-action primary" disabled={busy || !valid}>
            {busy ? t("Saving…") : uncertain ? t("Retry") : t("Invite member")}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

function ProjectPicker({ client, channel, selection, change, done }: Pick<Props, "client" | "channel"> & {
  selection: Selection; change: Change; done: () => void
}) {
  const pager = usePager()
  const { data, error, generation } = useTeamData(client, client.resource("devices", {}, { ...pager.query, enrolled: "true" }),
    channel.directory, { onData: pager.received })
  const count = Object.keys(selection).length
  return (
    <Dialog title={t("Choose projects")} close={done} className="pt-choice-dialog">
      <div className="pt-stack pt-picker">
        {pager.search(t("Search projects"))}
        {pager.controls(data?.page, false)}
        {error && <button type="button" className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
        {!data && !error && <p>{t("Loading…")}</p>}
        {data && !data.items.length && <p>{pager.filter ? t("No matching results") : t("Enroll a project before granting access.")}</p>}
        {count >= limits.grantChanges && <p>{t("Save these changes before editing more projects.")}</p>}
        {data && !!data.items.length && (
          <div className="pt-stack pt-grant-pages" key={JSON.stringify(pager.query)}>
            {data.items.map(project => {
              const saved = selection[project.id]
              const current = saved && saved.project.revision === project.revision && saved.project.owner?.id === project.owner?.id
              return <ChoiceRow key={project.id} project={project} bits={current ? saved.bits : 0} change={change}
                disabled={!!error || generation !== channel.directory || (count >= limits.grantChanges && !saved)} />
            })}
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
