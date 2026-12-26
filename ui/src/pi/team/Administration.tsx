import { useState, type FormEvent } from "react"
import { ChevronRight, Monitor, Plus, UserRound, UsersRound } from "lucide-react"
import { t, tpl } from "@/i18n/index"
import { adjust, describe, has, rights, type Audit, type Entry, type Right, type Roster, type Self, type TeamClient, type Ticket } from "./api"
import { Dialog, KeyField } from "./controls"
import { roleLabel } from "./labels"
import { useTeamData, type Channel } from "./useTeam"

type Device = Roster["projects"][number]
type Action = { type: "edit" | "reset"; member: Entry } | { type: "revoke" | "renew" | "replace"; project: Device } | { type: "invite" | "register" }
type Draft = { action: Action; snapshot: Roster }

const labels: Record<Right, string> = {
  view: t("View conversations"), prompt: t("Send messages"), launch: t("Start sessions"),
  files: t("Open shared files"), schedule: t("Schedule messages"), approve: t("Approve requests"), delete: t("Delete sessions"),
}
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
  const { data, error } = useTeamData<Roster>(client, "members", channel.policy + channel.revision)
  const open = (action: Action) => { if (data) setDraft({ action, snapshot: data }) }
  const completed = (issued?: Ticket) => {
    setDraft(undefined)
    if (issued?.code) setTicket(issued)
    channel.refresh()
  }
  return (
    <main className="pt-scroll">
      <div className="pt-body pt-admin">
        <div className="pt-row">
          <h1>{t("Manage members")}</h1>
          {data && tab < 2 && (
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
        {data && tab === 0 && (
          <>
            <p>{t("Each person signs in with a unique key. Administrators also need project access to read conversations.")}</p>
            <div className="pt-card">
              {data.members.map(m => (
                <div className="pt-admin-item" key={m.id}>
                  <button className="pt-item" onClick={() => open({ type: "edit", member: m })}>
                    <span className="pt-symbol">{m.role === "admin" ? <UsersRound size={19} /> : <UserRound size={19} />}</span>
                    <span><strong><bdi>{m.name}</bdi>{self.member.id === m.id && <> · {t("You")}</>}</strong>
                      <small>{status(m)} · {tpl`Projects · ${Object.keys(m.grants).length}`}</small></span>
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
        {data && tab === 1 && (
          <>
            <p>{t("Register one project per device workspace. The owner must confirm enrollment on that device.")}</p>
            <div className="pt-card">
              {!data.projects.length && <p className="pt-empty">{t("No registered projects")}</p>}
              {data.projects.map(project => (
                <div className="pt-admin-item" key={project.id}>
                  <div className="pt-item">
                    <span className="pt-symbol"><Monitor size={19} /></span>
                    <span><strong><bdi>{project.name}</bdi></strong><small><bdi>{project.device}</bdi> · {projectStatus(project)}</small></span>
                  </div>
                  {project.enrolled && <button className="pt-link" onClick={() => open({ type: "replace", project })}>{titles.replace}</button>}
                  {!project.enrolled && <button className="pt-link" onClick={() => open({ type: "renew", project })}>{titles.renew}</button>}
                  <button className="pt-link danger" onClick={() => open({ type: "revoke", project })}>{t("Revoke")}</button>
                </div>
              ))}
            </div>
          </>
        )}
        {data && tab === 2 && <Activity client={client} roster={data} channel={channel} />}
      </div>
      {draft && <Editor client={client} draft={draft} self={self} latest={data} completed={completed} close={() => { setDraft(undefined); channel.refresh() }} />}
      {ticket && (
        <Dialog title={ticket.device ? t("Device enrollment") : t("Member invitation")} close={() => setTicket(undefined)}>
          <div className="pt-stack">
            <strong><bdi>{[ticket.device, ticket.name].filter(Boolean).join(" · ")}</bdi></strong>
            <small>{client.origin}</small>
            {ticket.device ? (
              <>
                <p>{t("Give this code to the device owner. Save it in a private file and run the team enrollment command on that device.")}</p>
                <small>{t("Project ID")} <code>{ticket.id}</code></small>
              </>
            ) : <p>{t("Privately send the address, name and code to this member. They can claim a key from the Team sign-in screen.")}</p>}
            <KeyField label={ticket.device ? t("Enrollment code") : t("Invitation code")} value={ticket.code} readOnly />
            <small>{t("Single use")} · {t("Expires")} {new Date(ticket.expires).toLocaleString()}</small>
            <button className="pt-action primary" onClick={() => setTicket(undefined)}>{t("Done")}</button>
          </div>
        </Dialog>
      )}
    </main>
  )
}

function Editor({ client, draft, self, latest, close, completed }: {
  client: TeamClient; draft: Draft; self: Self; latest?: Roster; close: () => void; completed: (ticket?: Ticket) => void
}) {
  const { action, snapshot } = draft
  const member = "member" in action ? action.member : undefined
  const project = "project" in action ? action.project : undefined
  const own = member?.id === self.member.id
  const [active, setActive] = useState(!!member?.active)
  const [role, setRole] = useState(member?.role ?? "member")
  const [grants, setGrants] = useState({ ...member?.grants })
  const [name, setName] = useState("")
  const [device, setDevice] = useState("")
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [review, setReview] = useState(false)
  const relevant = snapshot.projects.filter(p => p.enrolled)
  const current = member && latest?.members.find(item => item.id === member.id)
  const conflict = snapshot.version !== latest?.version || (!!member && (member.queued !== current?.queued || member.running !== current?.running))
  const lastAdmin = member?.role === "admin" && member.activated && member.active &&
    snapshot.members.filter(m => m.active && m.activated && m.role === "admin").length === 1
  const edited = member && (member.active !== active || member.role !== role ||
    relevant.some(p => (member.grants[p.id] || 0) !== (grants[p.id] || 0)))
  const edit = action.type === "edit"
  const registration = action.type === "register"
  const title = action.type === "reset" && !member?.activated ? t("New invitation") : titles[action.type]
  const change = (id: string, right: Right, on: boolean) => {
    setGrants(old => ({ ...old, [id]: adjust(old[id] || 0, right, on) }))
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || conflict) return
    if (edit && !review) { setReview(true); return }
    if (!proof.trim()) return
    setBusy(true)
    setError("")
    const guard = {
      proof: proof.trim(), version: snapshot.version,
      impact: member ? { queued: member.queued, running: member.running } : undefined,
    }
    try {
      switch (action.type) {
        case "edit":
          completed(await client.call("members/" + action.member.id, { ...guard, role, active, grants: own ? undefined : grants }, "PATCH"))
          break
        case "reset": completed(await client.call("members/" + action.member.id + "/reset", guard)); break
        case "invite": completed(await client.call("invites", { ...guard, name })); break
        case "register": completed(await client.call("projects", { ...guard, name, device })); break
        case "revoke": completed(await client.call("projects/" + action.project.id, guard, "DELETE")); break
        case "replace": completed(await client.call("projects/" + action.project.id + "/reset-host", {
          ...guard, revision: action.project.revision,
        })); break
        case "renew": completed(await client.call("projects/" + action.project.id + "/renew", guard)); break
      }
    } catch (err) { setError(describe(err)); setProof(""); setBusy(false) }
  }
  return (
    <Dialog title={review ? t("Review changes") : title} close={close} busy={busy}>
      <form className="pt-stack" onSubmit={e => void submit(e)} autoComplete="off">
        {member && <strong><bdi>{member.name}</bdi> · {status(member)}</strong>}
        {project && <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>}
        {registration && <label className="pt-field">{t("Device name")}
          <input value={device} onChange={e => setDevice(e.target.value)} maxLength={64} required />
        </label>}
        {(registration || action.type === "invite") && (
          <label className="pt-field">{registration ? t("Project name") : t("Invited name")}
            <input value={name} onChange={e => setName(e.target.value)} maxLength={64} required />
          </label>
        )}
        {edit && member && !review && (
          <>
            <div className="pt-checks">
              <label><input type="checkbox" checked={active} disabled={lastAdmin} onChange={e => setActive(e.target.checked)} />{t("Account enabled")}</label>
              <label><input type="checkbox" checked={role === "admin"} disabled={lastAdmin || !active}
                onChange={e => setRole(e.target.checked ? "admin" : "member")} />{t("Administrator")}</label>
            </div>
            {lastAdmin && <small>{t("At least one active administrator must remain.")}</small>}
            {own && <small>{t("Only another administrator or the device owner can grant you access.")}</small>}
            {!relevant.length && <small>{t("Enroll a project before granting access.")}</small>}
            {relevant.map(p => (
              <fieldset key={p.id} className="pt-grants" disabled={own || !active}>
                <legend><bdi>{p.device}</bdi> · <bdi>{p.name}</bdi></legend>
                <div className="pt-checks">
                  {(Object.keys(rights) as Right[]).map(key => (
                    <label key={key}><input type="checkbox" checked={has(grants[p.id] || 0, key)}
                      onChange={e => change(p.id, key, e.target.checked)} />{labels[key]}</label>
                  ))}
                </div>
              </fieldset>
            ))}
          </>
        )}
        {review && (
          <>
            <p>{active ? roleLabel(role) : t("Disabled")}</p>
            {active && relevant.map(p => (
              <div key={p.id}>
                <strong><bdi>{p.device}</bdi> · <bdi>{p.name}</bdi></strong>
                <p>{(Object.keys(rights) as Right[]).filter(key => has(grants[p.id] || 0, key)).map(key => labels[key]).join(" · ") || t("No access")}</p>
              </div>
            ))}
            <small>{t("All project readers can see shared conversations. Changes sign this member out and stop pending work.")}</small>
            {active && !member?.active && <p>{t("This member will need a new invitation.")}</p>}
          </>
        )}
        {action.type === "reset" && <p>{t("The old key, open sessions and previous invitation will stop working. The member must claim a new key.")}</p>}
        {action.type === "replace" && <p>{t("Keep the conversations and issue a new enrollment code. This disconnects the old device, stops pending work and removes shared files and project access. Grant access again after enrollment.")}</p>}
        {action.type === "revoke" && <p>{t("This disconnects the device and removes all project access. Running work may already have reached Pi.")}</p>}
        {member && (review || !edit) && <div>
          <p>{tpl`Running ${member.running} · Pending ${member.queued}`}</p>
          <small>{t("This includes work the member approved for others. A stop request cannot undo work already performed.")}</small>
        </div>}
        {(!edit || review) && <KeyField label={t("Your member key")} value={proof} onChange={setProof} />}
        {(conflict || error) && <p className="pt-error" role="alert">{conflict ? t("The server changed. Review the latest details and try again.") : error}</p>}
        <div className="pt-row">
          <button type="button" className="pt-action" disabled={busy} onClick={() => {
            if (review && !conflict) { setReview(false); setProof(""); setError("") } else close()
          }}>{review && !conflict ? t("Back") : t("Cancel")}</button>
          <button type="submit" className="pt-action primary" disabled={busy || conflict || (edit && !edited) || ((!edit || review) && !proof.trim())}>
            {busy ? t("Saving…") : edit ? review ? t("Apply changes") : t("Review changes") : title}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

const auditLabels: Record<string, string> = {
  initialize: t("Team created"), login: t("Signed in"), logout: t("Signed out"), join: t("Key claimed"),
  invite: t("Member invited"), permissions: t("Permissions changed"), disable: t("Member disabled"),
  reset_key: t("Login key reset"), recovery: t("Administrator recovered"), restore: t("Backup restored"),
  register_project: t("Project registered"), enroll: t("Device enrolled"), revoke_project: t("Project revoked"),
  reset_host: t("Device replaced"), renew_registration: titles.renew, host_grant: t("Access granted by device owner"),
  create_session: t("Session created"), delete_session: t("Session deleted"), schedule: t("Scheduled"),
  queue: t("Queued"), dispatch: t("Sent to Pi"), failed: t("Failed"), interrupted: t("Interrupted"),
  done: t("Completed"), approve: t("Approved"), reject: t("Rejected"), dismiss: t("Dismissed"), cancel: t("Canceled"),
}

function Activity({ client, roster, channel }: { client: TeamClient; roster: Roster; channel: Channel }) {
  const [cursors, setCursors] = useState<number[]>([])
  const before = cursors.at(-1)
  const { data, error } = useTeamData<{ entries: Audit[] }>(client, "audit" + (before ? "?before=" + before : ""), channel.revision + channel.policy)
  const names = new Map([...roster.members, ...roster.projects].map(item => [item.id, item.name]))
  return (
    <>
      <div className="pt-row">
        <button className="pt-link" onClick={channel.refresh}>{t("Refresh")}</button>
        {before && <button className="pt-link" onClick={() => setCursors(cursors.slice(0, -1))}>{t("Newer")}</button>}
        {data?.entries.length === 50 && <button className="pt-link" onClick={() => setCursors([...cursors, data.entries[49].seq])}>{t("Older")}</button>}
      </div>
      {error && <p className="pt-error" role="alert">{error}</p>}
      <div className="pt-card">
        {data?.entries.map(row => (
          <div className="pt-item" key={row.seq}>
            <span>
              <strong>{row.actor || t("System")} · {auditLabels[row.action] || t("Access denied")}</strong>
              <small>{new Date(row.created).toLocaleString()} · v{row.version}
                {row.target && <> · <bdi>{names.get(row.target) || row.target.slice(0, 10)}</bdi></>}</small>
            </span>
          </div>
        ))}
      </div>
    </>
  )
}
