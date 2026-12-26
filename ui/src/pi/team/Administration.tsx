import { memo, useCallback, useState, type FormEvent } from "react"
import { ChevronRight, Monitor, Plus, UserRound, UsersRound } from "lucide-react"
import { t, tpl } from "@/i18n/index"
import {
  adjust, describe, has, problemOf, rights, TeamError, type Device, type Entry, type Granted, type Right,
  type Self, type TeamClient, type TeamProblem, type Ticket,
} from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { permissionLabels, permissionList, roleLabel } from "./labels"
import { ProjectAccess } from "./ProjectAccess"
import { useTeamData, useViewAction, type Channel } from "./useTeam"
import { usePager } from "./Pager"
import { limits, permissionTemplates } from "./generated/models"
import type { Result } from "./generated/contract"

type Action = { type: "edit" | "reset"; member: Entry } | { type: "revoke" | "renew" | "replace"; project: Device } | { type: "invite" | "register" }
type Draft = { action: Action; version: number; administrators: number }

const templates = [
  [permissionTemplates.none, t("No access")],
  [permissionTemplates.reader, t("Read only")],
  [permissionTemplates.contributor, t("Contributor")],
  [permissionTemplates.reviewer, t("Reviewer")],
  [permissionTemplates.full, t("Full access")],
] as const
const titles = {
  edit: t("Edit member"), reset: t("Reset login key"), revoke: t("Revoke project"), renew: t("New enrollment code"),
  invite: t("Invite member"), register: t("Register project"), replace: t("Replace device"),
}
function status(m: Entry) {
  if (!m.active) return t("Disabled")
  if (!m.activated) return m.expires && m.expires > Date.now() ? t("Invited") : t("Invitation expired")
  return roleLabel(m.role)
}
function projectStatus(project: Device) {
  if (!project.enrolled) return project.expires && project.expires > Date.now() ? t("Awaiting enrollment") : t("Needs enrollment")
  return project.online ? t("Online") : t("Offline")
}

export function Administration({ client, self, channel }: { client: TeamClient; self: Self; channel: Channel }) {
  const [tab, setTab] = useState(0)
  const [draft, setDraft] = useState<Draft>()
  const [ticket, setTicket] = useState<Ticket>()
  const [access, viewAccess] = useState<{ project: Device; version: number; memberId?: string }>()
  const people = usePager(), projects = usePager()
  const members = useTeamData(client, tab === 0 && channel.projectReady ?
    client.resource("members", {}, people.query) : undefined, channel.directory, { onData: people.received })
  const devices = useTeamData(client, tab === 1 && channel.projectReady ?
    client.resource("devices", {}, projects.query) : undefined, channel.directory, { onData: projects.received })
  const version = members.data?.version ?? devices.data?.version
  const error = members.error || devices.error
  const open = (action: Action) => {
    if (version) setDraft({ action, version, administrators: members.data?.administrators ?? 0 })
  }
  const device = ticket && "device" in ticket ? ticket.device : undefined
  const completed = (issued?: Ticket) => {
    setDraft(undefined)
    if (issued?.code) setTicket(issued)
    channel.changed("", "directory")
  }
  return (
    <main className="pt-scroll">
      <div className="pt-body pt-admin">
        <div className="pt-row">
          <h1>{t("Manage members")}</h1>
          {version && tab < 2 && (
            <button className="pt-action primary" onClick={() => open({ type: tab === 0 ? "invite" : "register" })}>
              <Plus size={16} />{tab === 0 ? titles.invite : titles.register}
            </button>
          )}
        </div>
        <nav className="pt-tabs">
          {[t("Members"), t("Projects"), t("Activity")].map((label, i) =>
            <button key={label} aria-pressed={tab === i} onClick={() => setTab(i)}>{label}</button>)}
        </nav>
        {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
        {tab === 0 && (
          <>
            <p>{t("Each person signs in with a unique key. Administrators also need project access to read conversations.")}</p>
            {people.search(t("Search members"))}
            {people.controls(members.data?.page)}
            {members.data?.items.length === 0 && <p>{t("No matching results")}</p>}
            <div className="pt-card">
              {members.data?.items.map(m => (
                <div className="pt-admin-item" key={m.id}>
                  <button className="pt-item" onClick={() => open({ type: "edit", member: m })}>
                    <span className="pt-symbol">{m.role === "admin" ? <UsersRound size={19} /> : <UserRound size={19} />}</span>
                    <span><strong><bdi>{m.name}</bdi>{self.member.id === m.id && <> · {t("You")}</>}</strong>
                      <small>{status(m)} · {tpl`Projects · ${m.grantCount}`}</small></span>
                    <ChevronRight size={16} />
                  </button>
                  {m.active && m.id !== self.member.id && (
                    <button className="pt-link" onClick={() => open({ type: "reset", member: m })}>
                      {m.activated ? titles.reset : t("New invitation")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
        {tab === 1 && (
          <>
            <p>{t("Register one project per device workspace. The owner must confirm enrollment on that device.")}</p>
            {projects.search(t("Search projects"))}
            {projects.controls(devices.data?.page, false)}
            <div className="pt-card">
              {devices.data?.items.length === 0 && <p className="pt-empty">{projects.filter ? t("No matching results") : t("No registered projects")}</p>}
              {devices.data?.items.map(project => (
                <div className="pt-admin-item pt-project-entry" key={project.id}>
                  <button type="button" className="pt-item" disabled={!project.enrolled}
                    aria-label={t("Project access") + " · " + project.device + " · " + project.name}
                    onClick={() => viewAccess({ project, version: devices.data!.version })}>
                    <span className="pt-symbol"><Monitor size={19} /></span>
                    <span>
                      <strong><bdi>{project.name}</bdi></strong>
                      <small><bdi>{project.device}</bdi> · {projectStatus(project)}</small>
                      {project.enrolled && <small>{t("Project owner")} · <bdi>{project.owner?.name ?? t("No owner assigned")}</bdi></small>}
                      {project.reviewers !== null && <small>{t("Active reviewers")} · {project.reviewers}</small>}
                    </span>
                    {project.enrolled && <ChevronRight size={17} />}
                  </button>
                  {project.enrolled && <button className="pt-link" onClick={() => open({ type: "replace", project })}>{titles.replace}</button>}
                  {!project.enrolled && <button className="pt-link" onClick={() => open({ type: "renew", project })}>{titles.renew}</button>}
                  <button className="pt-link danger" onClick={() => open({ type: "revoke", project })}>{t("Revoke")}</button>
                </div>
              ))}
            </div>
          </>
        )}
        {tab < 2 && !version && !error && <p>{t("Loading…")}</p>}
        {tab === 2 && <Activity client={client} channel={channel} />}
      </div>
      {draft && <Editor client={client} draft={draft} self={self} version={version} entries={members.data?.items}
        channel={channel} completed={completed} close={() => { setDraft(undefined); channel.changed("", "directory") }} />}
      {access && (access.memberId ? (
        <ProjectGrant client={client} self={self} channel={channel} memberId={access.memberId}
          project={access.project} version={access.version} latest={version}
          completed={() => { viewAccess(undefined); completed() }}
          close={() => viewAccess({ ...access, memberId: undefined })} />
      ) : (
        <ProjectAccess client={client} channel={channel} project={access.project} version={access.version}
          edit={memberId => viewAccess({ ...access, memberId })} latest={version}
          close={() => { viewAccess(undefined); channel.changed("", "directory") }} />
      ))}
      {ticket && (
        <Dialog title={device ? t("Device enrollment") : t("Member invitation")} close={() => setTicket(undefined)}>
          <div className="pt-stack">
            <strong><bdi>{[device, ticket.name].filter(Boolean).join(" · ")}</bdi></strong>
            <small>{client.origin}</small>
            {device ? (
              <>
                <p>{t("Give this code to the device owner. Save it in a private file and run the team enrollment command on that device.")}</p>
                <small>{t("Project ID")} <code>{ticket.id}</code></small>
              </>
            ) : <p>{t("Privately send the address, name and code to this member. They can claim a key from the Team sign-in screen.")}</p>}
            <KeyField label={device ? t("Enrollment code") : t("Invitation code")} value={ticket.code} readOnly />
            <small>{t("Single use")} · {t("Expires")} {new Date(ticket.expires).toLocaleString()}</small>
            <button className="pt-action primary" onClick={() => setTicket(undefined)}>{t("Done")}</button>
          </div>
        </Dialog>
      )}
    </main>
  )
}

// A project-centric edit starts with the same member and impact snapshot
// as a directory edit. Keep this snapshot when another administrator writes.
function ProjectGrant({ client, self, channel, project, memberId, version, latest, completed, close }: {
  client: TeamClient; self: Self; channel: Channel; project: Device; memberId: string
  version: number; latest?: number; completed: () => void; close: () => void
}) {
  const [first, capture] = useState<Result<"grant">>()
  const { data, error } = useTeamData(client, client.resource("grant", { memberId, projectId: project.id }),
    channel.directory, { onData: value => capture(old => old ?? value) })
  const stale = first && (first.version !== version || first.project.revision !== project.revision ||
    !first.member.active || first.member.id === self.member.id)
  if (!first || stale) {
    return (
      <Dialog title={t("Edit access")} close={close}>
        <div className="pt-stack">
          {stale ? <Problem problem={{ message: t("The server changed. Review the latest details and try again.") }} />
            : error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>
              : <small>{t("Loading…")}</small>}
          <button type="button" className="pt-action" onClick={close}>{t("Back")}</button>
        </div>
      </Dialog>
    )
  }
  return (
    <Editor client={client} self={self} channel={channel} scope={first.project} completed={completed} close={close}
      draft={{ action: { type: "edit", member: first.member }, version, administrators: 0 }}
      version={error || latest !== version ? undefined : data?.version} entries={data ? [data.member] : undefined} />
  )
}

// Each row contains seven controls and a template. Keep the other rows
// mounted while an administrator edits a single project's grant.
const Grant = memo(function Grant({ project, bits, disabled, change }: {
  project: Granted; bits: number; disabled: boolean; change: (item: Granted, update: (mask: number) => number) => void
}) {
  return (
    <fieldset className="pt-grants" disabled={disabled}>
      <legend><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></legend>
      <label className="pt-field pt-template">
        {t("Permission template")}
        <select value={templates.find(([mask]) => mask === bits)?.[0] ?? "custom"}
          onChange={event => {
            const value = Number(event.target.value)
            if (templates.some(([mask]) => mask === value)) change(project, () => value)
          }}>
          <option value="custom" disabled>{t("Custom")}</option>
          {templates.map(([mask, label]) => <option key={mask} value={mask}>{label}</option>)}
        </select>
      </label>
      <div className="pt-checks">
        {(Object.keys(rights) as Right[]).map(key => (
          <label key={key}><input type="checkbox" checked={has(bits, key)}
            onChange={event => {
              const on = event.target.checked
              change(project, mask => adjust(mask, key, on))
            }} />{permissionLabels[key]}</label>
        ))}
      </div>
    </fieldset>
  )
})

function Editor({ client, draft, self, version, entries, channel, scope, close, completed }: {
  client: TeamClient; draft: Draft; self: Self; version?: number; entries?: Entry[]; channel: Channel
  scope?: Granted; close: () => void; completed: (ticket?: Ticket) => void
}) {
  const write = useViewAction(client)
  const { action } = draft
  const member = "member" in action ? action.member : undefined
  const project = "project" in action ? action.project : undefined
  const own = member?.id === self.member.id
  const [active, setActive] = useState(!!member?.active)
  const [role, setRole] = useState(member?.active ? member.role : "member")
  const [changes, setChanges] = useState<Record<string, Granted>>({})
  const [name, setName] = useState("")
  const [device, setDevice] = useState("")
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<TeamProblem>()
  const [review, setReview] = useState(false)
  const edit = action.type === "edit"
  const pager = usePager()
  const [assigned, onlyAssigned] = useState(false)
  const query = { ...pager.query, ...(assigned ? { access: "granted" as const } : {}) }
  const grants = useTeamData(client, edit && member && !scope ?
    client.resource("grants", { memberId: member.id }, query) : undefined, channel.directory, { onData: pager.received })
  const current = member && entries?.find(item => item.id === member.id)
  const conflict = draft.version !== version || (!!member && member.impact.revision !== current?.impact.revision) ||
    (!!grants.data && (draft.version !== grants.data.version || member?.impact.revision !== grants.data.member.impact.revision))
  const lastAdmin = member?.role === "admin" && member.activated && member.active && draft.administrators === 1
  const changed = Object.values(changes)
  const edited = member && (member.active !== active || member.role !== role || !!changed.length)
  const registration = action.type === "register"
  const proofRequired = client.requireAdminProof || action.type === "replace"
  const title = scope ? t("Edit access") : action.type === "reset" && !member?.activated ? t("New invitation") : titles[action.type]
  const change = useCallback((item: Granted, update: (bits: number) => number) => {
    setChanges(old => {
      const bits = update(old[item.id]?.bits ?? item.bits)
      const next = { ...old }
      if (bits === item.bits) delete next[item.id]
      else next[item.id] = { ...item, bits }
      return next
    })
  }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || conflict || (edit && !edited)) return
    if (edit && !review) { setReview(true); return }
    if (proofRequired && !proof.trim()) return
    setBusy(true)
    setError(undefined)
    const guard = { ...(proofRequired ? { proof: proof.trim() } : {}), version: draft.version }
    try {
      switch (action.type) {
        case "edit": {
          const grantChanges = own || !active ? undefined : Object.fromEntries(changed.map(p => [p.id, p.bits]))
          const result = await write("editMember", { memberId: action.member.id }, {
            ...guard, impact: action.member.impact, role, active, grantChanges,
          })
          completed(result.invitation ?? undefined)
          break
        }
        case "reset":
          completed(await write("resetMember", { memberId: action.member.id }, { ...guard, impact: action.member.impact }))
          break
        case "invite": completed(await write("invite", {}, { ...guard, name })); break
        case "register": completed(await write("registerProject", {}, { ...guard, name, device })); break
        case "revoke":
          await write("removeProject", { projectId: action.project.id }, { ...guard, projectRevision: action.project.revision })
          completed()
          break
        case "replace":
          completed(await write("replaceHost", { projectId: action.project.id }, {
            ...guard, proof: proof.trim(), projectRevision: action.project.revision,
          }))
          break
        case "renew":
          completed(await write("renewProject", { projectId: action.project.id }, { ...guard, projectRevision: action.project.revision }))
          break
      }
    } catch (err) { setError(problemOf(err)); setProof(""); setBusy(false) }
  }
  return (
    <Dialog title={review ? t("Review changes") : title} close={close} busy={busy}
      className={edit && !review ? "pt-choice-dialog" : undefined}>
      <form className="pt-stack" onSubmit={e => void submit(e)} autoComplete="off">
        {member && <strong><bdi>{member.name}</bdi> · {status(member)}</strong>}
        {project && <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>}
        {project && <small className="pt-request-id">{t("Project ID")} <code>{project.id}</code></small>}
        {registration && <label className="pt-field">{t("Device name")}
          <input value={device} onChange={e => setDevice(e.target.value)} maxLength={64} required />
        </label>}
        {(registration || action.type === "invite") && (
          <label className="pt-field">{registration ? t("Project name") : t("Invited name")}
            <input value={name} onChange={e => setName(e.target.value)} maxLength={64} required />
          </label>
        )}
        {scope && !review && (
          <>
            <small>{t("You’re editing permissions for this project.")}</small>
            <div className="pt-stack pt-grant-pages">
              <Grant project={scope} bits={changes[scope.id]?.bits ?? scope.bits} change={change} disabled={!!conflict} />
            </div>
          </>
        )}
        {edit && member && !review && !scope && (
          <>
            <div className="pt-checks">
              <label><input type="checkbox" checked={active} disabled={lastAdmin} onChange={e => setActive(e.target.checked)} />{t("Account enabled")}</label>
              <label><input type="checkbox" checked={role === "admin"} disabled={lastAdmin || !active}
                onChange={e => setRole(e.target.checked ? "admin" : "member")} />{t("Administrator")}</label>
            </div>
            {lastAdmin && <small>{t("At least one active administrator must remain.")}</small>}
            {own && <small>{t("Only another administrator or the device owner can grant you access.")}</small>}
            {pager.search(t("Search projects"))}
            {(member.grantCount > 0 || grants.data?.page.next || grants.data?.page.previous) && (
              <div className="pt-row pt-grant-tools">
                {member.grantCount > 0 && (
                  <label>
                    <input type="checkbox" checked={assigned} onChange={event => {
                      pager.first()
                      onlyAssigned(event.target.checked)
                    }} />
                    {t("Granted projects only")} <span className="pt-count">{member.grantCount}</span>
                  </label>
                )}
                {pager.controls(grants.data?.page, false)}
              </div>
            )}
            {grants.error && <button type="button" className="pt-link" onClick={channel.refresh}>{grants.error} · {t("Retry")}</button>}
            {!grants.data && !grants.error && <p>{t("Loading…")}</p>}
            {grants.data?.items.length === 0 && <p>{pager.filter || assigned ? t("No matching results") : t("Enroll a project before granting access.")}</p>}
            {changed.length >= limits.grantChanges && <p>{t("Save these changes before editing more projects.")}</p>}
            <div className="pt-stack pt-grant-pages" key={JSON.stringify(query)}>
              {grants.data?.items.map(p => (
                <Grant key={p.id} project={p} bits={changes[p.id]?.bits ?? p.bits} change={change}
                  disabled={own || !active || (!changes[p.id] && changed.length >= limits.grantChanges)} />
              ))}
            </div>
          </>
        )}
        {review && (
          <>
            <p>{active ? roleLabel(role) : t("Disabled")}</p>
            {!active && <small>{t("Disabling clears the member’s administrator role and project permissions.")}</small>}
            {active && changed.map(p => (
              <div key={p.id}>
                <strong><bdi>{p.device}</bdi> · <bdi>{p.name}</bdi></strong>
                <p>{permissionList(p.bits)}</p>
              </div>
            ))}
            {active && <small>{t("Other projects keep their current permissions.")}</small>}
            {(!active || changed.some(p => !p.bits && p.owner?.id === member?.id)) &&
              <small>{t("The member stops being the owner of any project they can no longer access.")}</small>}
            <small>{t("All project readers can see shared conversations. Changes sign this member out and stop pending work.")}</small>
            {active && !member?.active && <p>{t("This member will need a new invitation.")}</p>}
          </>
        )}
        {action.type === "reset" && <p>{t("The old key, open sessions and previous invitation will stop working. The member must claim a new key.")}</p>}
        {action.type === "replace" && <p>{t("Keep the conversations and issue a new enrollment code. This disconnects the old device, stops pending work and removes shared files and project access. Grant access again after enrollment.")}</p>}
        {action.type === "revoke" && <p>{t("This disconnects the device and removes all project access. Running work may already have reached Pi.")}</p>}
        {member && (review || !edit) && <div>
          <p>{tpl`Running ${member.impact.running} · Pending ${member.impact.queued}`}</p>
          <small>{t("This includes work the member approved for others. A stop request cannot undo work already performed.")}</small>
        </div>}
        {proofRequired && (!edit || review) && <KeyField label={t("Your member key")} value={proof} onChange={setProof} />}
        {conflict ? <Problem problem={{ message: t("The server changed. Review the latest details and try again.") }} />
          : error && <Problem problem={error} />}
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={() => {
            if (review && !conflict) { setReview(false); setProof(""); setError(undefined) } else close()
          }}>{review && !conflict ? t("Back") : t("Cancel")}</button>
          <button type="submit" className="pt-action primary" disabled={busy || conflict || (edit && !edited) || (proofRequired && (!edit || review) && !proof.trim())}>
            {busy ? t("Saving…") : edit ? review ? t("Apply changes") : t("Review changes") : title}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const auditLabels: Record<string, string> = {
  prepare_join: t("Member key prepared"), revoke_login: t("Device signed out"),
  initialize: t("Team created"), login: t("Signed in"), logout: t("Signed out"), join: t("Key claimed"),
  invite: t("Member invited"), permissions: t("Permissions changed"), disable: t("Member disabled"),
  assign_owner: t("Project owner assigned"), clear_owner: t("Project owner cleared"),
  reset_key: t("Login key reset"), recovery: t("Administrator recovered"), restore: t("Backup restored"),
  register_project: t("Project registered"), enroll: t("Device enrolled"), revoke_project: t("Project revoked"),
  reset_host: t("Device replaced"), renew_registration: titles.renew, missed: t("Missed"), host_grant: t("Access granted by device owner"),
  create_session: t("Session created"), delete_session: t("Session deleted"), schedule: t("Scheduled"),
  queue: t("Queued"), dispatch: t("Sent to Pi"), failed: t("Failed"), interrupted: t("Interrupted"),
  blocked: t("Permissions changed"),
  done: t("Completed"), approve: t("Approved"), reject: t("Rejected"), dismiss: t("Dismissed"), cancel: t("Canceled"),
}

function Activity({ client, channel }: { client: TeamClient; channel: Channel }) {
  const pager = usePager()
  const { data, error } = useTeamData(client, channel.projectReady ?
    client.resource("audit", {}, pager.query) : undefined, channel.audit, { onData: pager.received })
  return (
    <>
      {pager.search(t("Search activity"))}
      <div className="pt-row">
        <button className="pt-link" onClick={channel.refresh}>{t("Refresh")}</button>
        {pager.controls(data?.page)}
      </div>
      {error && <p className="pt-error" role="alert">{error}</p>}
      {data && !data.items.length && <p>{t("No matching results")}</p>}
      <div className="pt-card">
        {data?.items.map(row => (
          <div className="pt-item" key={row.seq}>
            <span>
              <strong>{row.actor || t("System")} · {row.action.startsWith("deny_") ? t("Access denied")
                : Object.hasOwn(auditLabels, row.action) ? auditLabels[row.action] : row.action}</strong>
              {row.action.startsWith("deny_") && <small className="pt-denial">{describe(new TeamError(row.action.slice(5)))}</small>}
              <small>{new Date(row.created).toLocaleString()} · v{row.version}
                {row.target && <> · <bdi>{row.targetName || row.target.slice(0, 10)}</bdi></>}
                {row.relatedMember && <> · <bdi>{row.relatedMember}</bdi></>}</small>
              {row.requestId && <small className="pt-request-id">{t("Request ID")} · <code>{row.requestId}</code></small>}
            </span>
          </div>
        ))}
      </div>
    </>
  )
}
