import { useState, type FormEvent } from "react"
import { ChevronRight, LoaderCircle, PencilLine, UserPlus } from "lucide-react"
import { t } from "@/i18n/index"
import { problemOf, rejectedWrite, type TeamProblem, type Device, type ProjectOwner, type TeamClient } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { memberStatus, permissionList, roleLabel } from "./labels"
import { usePager } from "./Pager"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Props = {
  client: TeamClient; channel: Channel; project: Device; version: number; latest?: number; close: () => void
  verified: boolean; checking: boolean; directoryError?: string
  edit: (memberId: string) => void; invite: () => void
}

export type AdminFailure = TeamProblem & { unconfirmed?: boolean }

// A directory update after a lost reply could be our own write or someone
// else's. Never report it as a rejected edit or as proof of a successful save.
export function AdminProblem({ failure, stale }: { failure?: AdminFailure; stale?: boolean }) {
  if (failure?.unconfirmed) {
    const warning = t("This change may already be saved. Check the latest settings before making another change.")
    return <Problem problem={{ ...failure, message: stale ? warning : failure.message + " " + warning }} />
  }
  if (stale) return <Problem problem={{ message: t("The server changed. Review the latest details and try again."), requestId: failure?.requestId }} />
  return failure ? <Problem problem={failure} /> : null
}

// A directory refresh may be shorter than a tap. Keep the action in its
// original place while checking that the confirmation is still current.
export function AdminSubmit({ label, disabled, refreshing }: {
  label: string; disabled?: boolean; refreshing: boolean
}) {
  return (
    <button type="submit" className="pt-action primary relative" disabled={disabled || refreshing}
      aria-label={refreshing ? label : undefined} aria-busy={refreshing || undefined}
      title={refreshing ? t("Refreshing…") : undefined}>
      {refreshing ? <>
        <span className="invisible">{label}</span>
        <LoaderCircle className="absolute motion-safe:animate-spin" size={17} aria-hidden />
      </> : label}
    </button>
  )
}

// A contact is selected from effective grants. No changes to permissions,
// credentials, host registration or active jobs are coupled to this choice.
export function ProjectAccess({
  client, channel, project, version, latest, close, edit, invite, verified, checking, directoryError,
}: Props) {
  const write = useViewAction(client)
  const pager = usePager()
  const [owner, choose] = useState<ProjectOwner>(project.owner)
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [picking, pick] = useState(false)
  const [failure, setFailure] = useState<AdminFailure>()
  const { data, error: readError, generation } = useTeamData(client,
    verified ? client.resource("projectMembers", { projectId: project.id }, pager.query) : undefined, channel.directory,
    { onData: pager.received, paused: picking })
  const error = directoryError || readError
  const stale = version !== latest || (data && (data.version !== version || data.projectRevision !== project.revision))
  const modified = owner?.id !== project.owner?.id
  const pending = !verified || checking || generation !== channel.directory || !!error
  const disabled = busy || stale || pending || !data || !modified || (client.requireAdminProof && !proof.trim())
  const locked = busy || stale || pending || modified || !!proof
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    try {
      await write("assignOwner", { projectId: project.id }, {
        version, projectRevision: project.revision, ownerId: owner?.id ?? null,
        ...(client.requireAdminProof ? { proof: proof.trim() } : {}),
      })
      close()
    } catch (err) {
      const unconfirmed = !rejectedWrite(err)
      if (unconfirmed) {
        channel.changed("", "directory")
        channel.flushChanges()
      }
      setFailure({ ...problemOf(err), unconfirmed })
      setProof("")
      setBusy(false)
    }
  }
  if (proof && (!verified || stale || error)) setProof("")
  if (!verified) return null
  if (picking) return <MemberPicker client={client} channel={channel} project={project} version={version}
    checking={checking} directoryError={directoryError} latest={latest} close={() => pick(false)} edit={edit} invite={invite} />
  return (
    <Dialog title={t("Project access")} busy={busy} close={close} className="pt-choice-dialog">
      <form className="pt-stack" onSubmit={event => void submit(event)} autoComplete="off">
        <div className="pt-row pt-access-title">
          <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>
          <button type="button" className="pt-link" disabled={locked} onClick={() => pick(true)}>
            <UserPlus size={16} />{t("Grant access")}
          </button>
        </div>
        <p>{t("The project owner is a contact. Changing the owner leaves permissions unchanged.")}</p>
        {project.reviewers !== null && <small>
          {t("Active reviewers")} · {project.reviewers}. {t("Reviewers cannot approve their own messages.")}
        </small>}
        <div className="pt-stack compact pt-owner-choices">
          {pager.search(t("Search members"))}
          {pager.controls(data?.page)}
          {error && <button type="button" className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
          {!data && !error && <small>{t("Loading…")}</small>}
          {data && !data.items.length && <p>{pager.filter ? t("No matching results") : t("No active members have access to this project.")}</p>}
          <div className="pt-owner-list" key={JSON.stringify(pager.query)}>
            <label>
              <input type="radio" name="owner" disabled={busy || stale || pending} checked={!owner} onChange={() => choose(null)} />
              <span>{t("No owner assigned")}</span>
            </label>
            {data?.items.map(person => (
              <div className="pt-owner-entry" key={person.id}>
                <label>
                  <input type="radio" name="owner" disabled={busy || stale || pending} checked={person.id === owner?.id}
                    onChange={() => choose({ id: person.id, name: person.name })} />
                  <span>
                    <strong><bdi>{person.name}</bdi> · {roleLabel(person.role)}</strong>
                    <small>{permissionList(person.bits)}</small>
                  </span>
                </label>
                {person.id !== client.account.id && (
                  <button type="button" className="pt-icon" aria-label={t("Edit access") + " · " + person.name}
                    title={t("Edit access")} disabled={locked} onClick={() => edit(person.id)}><PencilLine size={16} /></button>
                )}
              </div>
            ))}
          </div>
        </div>
        <p>{t("Project owner")} · <strong><bdi>{owner?.name ?? t("No owner assigned")}</bdi></strong></p>
        {client.requireAdminProof && !stale && !error && <KeyField label={t("Your member key")} value={proof} onChange={setProof} />}
        <AdminProblem stale={stale} failure={failure} />
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <AdminSubmit label={busy ? t("Saving…") : t("Save")} disabled={disabled}
            refreshing={pending && !busy && !error && !stale} />
        </div>
      </form>
    </Dialog>
  )
}

function MemberPicker({
  client, channel, project, version, latest, close, edit, invite, checking, directoryError,
}: Omit<Props, "verified">) {
  const pager = usePager()
  const { data, error: readError, generation } = useTeamData(client, client.resource("members", {}, pager.query),
    channel.directory, { onData: pager.received })
  const error = directoryError || readError
  const stale = latest !== version || (!!data && data.version !== version)
  const pending = checking || !!error || generation !== channel.directory
  return (
    <Dialog title={t("Choose a member")} close={close} className="pt-choice-dialog">
      <div className="pt-stack pt-picker">
        <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>
        {pager.search(t("Search members"))}
        {pager.controls(data?.page)}
        {error && <button type="button" className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
        {stale && <Problem problem={{ message: t("The server changed. Review the latest details and try again.") }} />}
        {!data && !error && <small>{t("Loading…")}</small>}
        {data && !data.items.length && <p>{t("No matching results")}</p>}
        {data && !!data.items.length && (
          <div className="pt-card pt-scroll" key={JSON.stringify(pager.query)}>
            {data.items.map(person => {
              const own = person.id === client.account.id
              return (
                <button type="button" className="pt-item" key={person.id} onClick={() => edit(person.id)}
                  disabled={own || !person.active || stale || pending}>
                  <span>
                    <strong><bdi>{person.name}</bdi>{own && <> · {t("You")}</>}</strong>
                    <small>{memberStatus(person)}</small>
                  </span>
                  {!own && person.active && <ChevronRight size={16} />}
                </button>
              )
            })}
          </div>
        )}
        <div className="pt-row">
          <button type="button" className="pt-action" onClick={close}>{t("Back")}</button>
          <button type="button" className="pt-action primary" disabled={stale || pending} onClick={invite}>{t("Invite member")}</button>
        </div>
      </div>
    </Dialog>
  )
}
