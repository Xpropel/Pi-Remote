import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react"
import { Activity as Pulse, ArrowUpToLine, ChevronRight, Monitor, Plus, UserRound, UsersRound } from "lucide-react"
import { t, tpl } from "@/i18n/index"
import {
  adjust, describe, has, problemOf, rejectedWrite, rights, TeamError, type Device, type Entry, type Granted, type Right,
  type Self, type TeamClient, type Ticket,
} from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { sharedInput } from "./sharedInput"
import { memberStatus, permissionLabels, permissionList, roleLabel } from "./labels"
import { AdminProblem, AdminSubmit, ProjectAccess, type AdminFailure } from "./ProjectAccess"
import { Invitation } from "./Invitation"
import { timedStatus, useTicketExpiry } from "./ticketExpiry"
import { DeviceEnrollment } from "./DeviceEnrollment"
import { ServiceStatus } from "./ServiceStatus"
import { PermissionTemplate } from "./PermissionTemplate"
import { useTeamData, useViewAction, type Channel } from "./useTeam"
import { usePager } from "./Pager"
import { auditLabels, id, limits, searchKey, type Audit, type AuditLabel } from "./generated/models"
import type { Body, Result } from "./generated/contract"

type Action = { type: "edit" | "reset"; member: Entry } | { type: "revoke" | "renew" | "replace"; project: Device } | { type: "register" }
type Draft = { action: Action; version: number; administrators: number }
type GrantEdit = Granted & { before: number }
type DirectoryRead = { verified: boolean; pending: boolean; error?: string }

const titles = {
  edit: t("Edit member"), reset: t("Reset login key"), revoke: t("Revoke project"), renew: t("New enrollment code"),
  invite: t("Invite member"), register: t("Register project"), replace: t("Replace device"),
}
function projectStatus(project: Device) {
  if (!project.enrolled) return project.expires ? t("Awaiting enrollment") : t("Needs enrollment")
  return project.online ? t("Online") : t("Offline")
}

export function Administration({ client, self, channel, setup, openProject, verified }: {
  client: TeamClient; self: Self; channel: Channel; setup: boolean; verified: boolean; openProject: (project: Device) => void
}) {
  const [tab, setTab] = useState(setup ? 1 : 0)
  const [status, showStatus] = useState(false)
  const firstVisit = useRef(setup)
  const frame = useRef<HTMLElement>(null)
  const [draft, setDraft] = useState<Draft>()
  const [inviting, invite] = useState<{ opened: number; scope?: Device }>()
  const [ticket, setTicket] = useState<Ticket>()
  const enrollment = ticket && "device" in ticket ? ticket : undefined
  const [access, viewAccess] = useState<{ project: Device; version: number; memberId?: string }>()
  const people = usePager(), projects = usePager()
  const ready = verified && channel.projectReady
  if (status && (!ready || tab !== 2)) showStatus(false)
  const members = useTeamData(client, tab === 0 && ready && !ticket ?
    client.resource("members", {}, people.query) : undefined, channel.workload, { onData: people.received, paused: !!inviting })
  const devices = useTeamData(client, tab === 1 && ready && !ticket ?
    client.resource("devices", {}, projects.query) : undefined, channel.directory, {
      refresh: channel.workers, paused: !!inviting,
      onData: value => {
        projects.received(value)
        if (!firstVisit.current) return
        firstVisit.current = false
        if (!value.items.length && !projects.filter && !projects.position) {
          setDraft({ action: { type: "register" }, version: value.version, administrators: 0 })
        }
      },
    })
  const version = members.data?.version ?? devices.data?.version
  const error = members.error || devices.error
  const pending = tab === 0 ? members.generation !== channel.workload : devices.generation !== channel.directory
  const read = { verified: ready, pending, error }
  const checking = pending || !!error
  const open = (action: Action) => {
    if (!checking && version) setDraft({ action, version, administrators: members.data?.administrators ?? 0 })
  }
  const completed = (issued?: Ticket) => {
    setDraft(undefined)
    invite(undefined)
    if (issued) setTicket(issued)
    else channel.changed("", "directory")
    // On a committed write invalidate the old selection before making
    // the directory interactive again, even if its event is still queued.
    channel.flushChanges()
  }
  return (
    <main className="pt-scroll" ref={frame}>
      {!ready && (
        <div className="pt-empty" role="status">{ticket?.code
          ? t("Keep this page open. The code is hidden until your access and the code are verified.")
          : t("Refreshing…")}</div>
      )}
      {ready && <div className="pt-body pt-admin">
        <div className="pt-row pt-admin-heading">
          <h1>{t("Manage members")}</h1>
          {tab === 2 && (
            <button type="button" className="pt-action" aria-haspopup="dialog" onClick={() => showStatus(true)}>
              <Pulse size={16} />{t("Service status")}
            </button>
          )}
          {version && tab < 2 && (
            <button className="pt-action primary" disabled={checking} onClick={() => tab === 0 ? invite({ opened: channel.directory }) : open({ type: "register" })}>
              <Plus size={16} />{tab === 0 ? titles.invite : titles.register}
            </button>
          )}
        </div>
        <nav className="pt-tabs">
          {[t("Members"), t("Projects"), t("Activity")].map((label, i) =>
            <button key={label} aria-pressed={tab === i} onClick={() => { firstVisit.current = false; setTab(i) }}>{label}</button>)}
        </nav>
        {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
        {tab === 0 && (
          <>
            <p>{t("Each person signs in with a unique key. Administrators also need project access to read conversations.")}</p>
            {people.search(t("Search members"))}
            {people.controls(members.data?.page)}
            {members.data?.items.length === 0 && <p>{t("No matching results")}</p>}
            <div className="pt-card" {...people.results(t("Members"))}>
              {members.data?.items.map(m => (
                <div className="pt-admin-item" key={m.id}>
                  <button className="pt-item" disabled={checking} onClick={() => open({ type: "edit", member: m })}>
                    <span className="pt-symbol">{m.role === "admin" ? <UsersRound size={19} /> : <UserRound size={19} />}</span>
                    <span><strong><bdi>{m.name}</bdi>{self.member.id === m.id && <> · {t("You")}</>}</strong>
                      <small>{memberStatus(m)} · {tpl`Projects · ${m.grantCount}`}</small></span>
                    <ChevronRight size={16} />
                  </button>
                  {m.active && m.id !== self.member.id && (
                    <button className="pt-link" disabled={checking} onClick={() => open({ type: "reset", member: m })}>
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
            <div className="pt-card" {...projects.results(t("Projects"))}>
              {devices.data?.items.length === 0 && <p className="pt-empty">{projects.filter ? t("No matching results") : t("No registered projects")}</p>}
              {devices.data?.items.map(project => (
                <div className="pt-admin-item pt-project-entry" key={project.id}>
                  <button type="button" className="pt-item" disabled={checking || !project.enrolled}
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
                  {project.enrolled && <button className="pt-link" disabled={checking} onClick={() => open({ type: "replace", project })}>{titles.replace}</button>}
                  {!project.enrolled && <button className="pt-link" disabled={checking} onClick={() => open({ type: "renew", project })}>{titles.renew}</button>}
                  <button className="pt-link danger" disabled={checking} onClick={() => open({ type: "revoke", project })}>{t("Revoke")}</button>
                </div>
              ))}
            </div>
          </>
        )}
        {tab < 2 && !version && !error && <p>{t("Loading…")}</p>}
        {tab === 2 && <Activity client={client} channel={channel} frame={frame} covered={status} />}
        {status && <ServiceStatus client={client} close={() => showStatus(false)} />}
      </div>}
      {/* The directory stays subscribed while these dialogs are open.
          Cancel only flushes real changes. A second, delayed invalidation
          could otherwise disable a row between pointerdown and click. */}
      {draft && <Editor read={read} client={client} draft={draft} self={self} version={version} entries={members.data?.items}
        channel={channel} completed={completed} close={() => { setDraft(undefined); channel.flushChanges() }} />}
      {inviting && <Invitation client={client} channel={channel} verified={ready} {...inviting} completed={completed}
        close={() => { channel.flushChanges(); invite(undefined) }} />}
      {access && (access.memberId ? (
        <ProjectGrant verified={ready} client={client} self={self} channel={channel} memberId={access.memberId}
          project={access.project}
          completed={() => { viewAccess(undefined); completed() }}
          close={() => viewAccess({ ...access, memberId: undefined })} />
      ) : (
        <ProjectAccess client={client} channel={channel} verified={ready} checking={pending} directoryError={error}
          project={access.project} version={access.version}
          edit={memberId => viewAccess({ ...access, memberId })} latest={version}
          invite={() => { viewAccess(undefined); invite({ opened: devices.generation ?? -1, scope: access.project }) }}
          close={() => { viewAccess(undefined); channel.flushChanges() }} />
      ))}
      {ready && enrollment && (
        <DeviceEnrollment key={enrollment.version} client={client} channel={channel} ticket={enrollment}
          forget={() => setTicket(item => item === enrollment && item.code ? { ...item, code: "" } : item)}
          close={() => { channel.flushChanges(); setTicket(undefined) }} open={openProject} />
      )}
      {ticket && "grantCount" in ticket && (
        <MemberInvitation verified={ready} key={ticket.version} client={client} self={self} channel={channel} ticket={ticket} completed={completed}
          forget={() => setTicket(item => item === ticket && item.code ? { ...item, code: "" } : item)}
          close={() => { channel.flushChanges(); setTicket(undefined) }} />
      )}
    </main>
  )
}

function invitationStatus({ member, version }: Result<"member">, ticket: Result<"invite">) {
  if (!member.active || member.name !== ticket.name || version < ticket.version) return "changed"
  if (member.activated) return member.revision === ticket.memberRevision + 1 ? "accepted" : "changed"
  if (member.revision !== ticket.memberRevision || member.grantCount !== ticket.grantCount) return "changed"
  if (member.expires === null) return "expired"
  return ticket.code === null || member.expires === ticket.expires ? "pending" : "changed"
}

function MemberInvitation({ client, channel, self, ticket, close, completed, forget, verified }: {
  client: TeamClient; channel: Channel; self: Self; ticket: Result<"invite">; verified: boolean
  close: () => void; completed: (ticket?: Ticket) => void; forget: () => void
}) {
  const [renewal, renew] = useState<Draft>()
  const [ended, end] = useState(false)
  const { expired, check } = useTicketExpiry(forget)
  const status = useTeamData(client, verified && !ended ? timedStatus(client.resource("member", { memberId: ticket.id })) : undefined,
    channel.directory, {
      connection: channel.connection,
      onMissing: () => { forget(); end(true) },
      onData: value => {
        if (invitationStatus(value, ticket) !== "pending") forget()
        else check(value, value.member.expires)
      },
    })
  const current = verified && !status.error && status.generation === channel.directory ? status.data : undefined
  const state = current && invitationStatus(current, ticket)
  const error = status.error || (channel.disconnected && t("Connection lost. Reconnecting to your team…"))
  const replay = ticket.code === null
  if (renewal) return <Editor client={client} draft={renewal} self={self} version={current?.version}
    read={{ verified, pending: !current, error: status.error }}
    entries={current && [current.member]} channel={channel} completed={completed} close={() => renew(undefined)} />
  if (!verified) return null
  return (
    <Dialog title={t("Member invitation")} close={close}>
      <div className="pt-stack">
        <strong><bdi>{ticket.name}</bdi></strong>
        <small>{client.origin}</small>
        {replay && <p>{t("The member was created. The original invitation code is only shown once.")}</p>}
        {ended || state === "changed" ? (
          <p role="status">{t("This invitation changed. Review the member before issuing another one.")}</p>
        ) : error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className="pt-link" onClick={channel.retry}>{t("Retry")}</button>
          </>
        ) : !current ? <small role="status">{t("Loading…")}</small>
          : state === "accepted" ? <strong role="status">{t("First sign-in complete")}</strong>
            : (
              <>
                <small>{tpl`Projects · ${ticket.grantCount}`}</small>
                {expired || state === "expired" ? <p role="status">{t("Invitation expired")}</p>
                  : ticket.code && (
                    <>
                      <p>{t("Privately send the address, name and code to this member. They can claim a key from the Team sign-in screen.")}</p>
                      <KeyField label={t("Invitation code")} value={ticket.code} readOnly />
                      <small>{t("Single use")} · {t("Expires")} {new Date(ticket.expires).toLocaleString()}</small>
                    </>
                  )}
                {(replay || expired || state === "expired") && (
                  <button className="pt-action" onClick={() => renew({
                    action: { type: "reset", member: current.member }, version: current.version, administrators: 0,
                  })}>{t("New invitation")}</button>
                )}
              </>
            )}
        <button className="pt-action primary" onClick={close}>{t("Done")}</button>
      </div>
    </Dialog>
  )
}

// A project-centric edit starts with the same member and impact snapshot
// as a directory edit. Keep this snapshot when another administrator writes.
function ProjectGrant({ client, self, channel, project, memberId, completed, close, verified }: {
  client: TeamClient; self: Self; channel: Channel; project: Device; memberId: string; verified: boolean
  completed: () => void; close: () => void
}) {
  const [first, capture] = useState<Result<"grant">>()
  const { data, error, generation } = useTeamData(client, verified ? client.resource("grant", { memberId, projectId: project.id }) : undefined,
    channel.workload, { onData: value => capture(old => old ?? value) })
  const stale = first && (first.project.revision !== project.revision || first.project.owner?.id !== project.owner?.id ||
    !first.member.active || first.member.id === self.member.id)
  if (!first || stale) {
    if (!verified) return null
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
  const fresh = data && !error && data.project.revision === first.project.revision &&
    data.project.owner?.id === first.project.owner?.id && data.project.bits === first.project.bits
  return (
    <Editor client={client} self={self} channel={channel} scope={first.project} completed={completed} close={close}
      read={{ verified, pending: generation !== channel.workload, error }}
      draft={{ action: { type: "edit", member: first.member }, version: first.version, administrators: 0 }}
      version={fresh ? data.version : undefined} entries={data ? [data.member] : undefined} />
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
      <PermissionTemplate bits={bits} choose={value => change(project, () => value)} />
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

// Keep the full proposal independent of the current search or page. A
// change to the administrator's key need not redraw every permission list.
const GrantReview = memo(function GrantReview({ rows, locked, outdated, undo }: {
  rows: GrantEdit[]; locked: boolean; outdated?: GrantEdit; undo: (project: GrantEdit) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const ordered = outdated ? [outdated, ...rows.filter(row => row !== outdated)] : rows
  return (
    <div key={outdated?.id} className="pt-stack compact pt-grant-pages" ref={list} role="region" aria-label={t("Proposed permissions")} tabIndex={0}>
      {ordered.map(p => (
        <div key={p.id} className="pt-invite-grant">
          <div className="pt-row">
            <strong><bdi>{p.device}</bdi> · <bdi>{p.name}</bdi></strong>
            <button type="button" className="pt-link" disabled={locked || (!!outdated && p !== outdated)}
              aria-label={t("Undo") + " " + p.device + " · " + p.name} onClick={() => {
                list.current?.focus({ preventScroll: true })
                undo(p)
              }}>{t("Undo")}</button>
          </div>
          {p === outdated ? <Problem problem={{ message: t("This project changed. Undo this edit to keep the others.") }} />
            : <p>{t("Current permissions")} · {permissionList(p.before)}</p>}
          <p className="pt-proposed">{t("Proposed permissions")} · {permissionList(p.bits)}</p>
        </div>
      ))}
    </div>
  )
})

function Editor({ client, draft, self, version, entries, channel, scope, close, completed, read }: {
  client: TeamClient; draft: Draft; self: Self; version?: number; entries?: Entry[]; channel: Channel; read: DirectoryRead
  scope?: Granted; close: () => void; completed: (ticket?: Ticket) => void
}) {
  const write = useViewAction(client)
  const { action } = draft
  const member = "member" in action ? action.member : undefined
  const project = "project" in action ? action.project : undefined
  const own = member?.id === self.member.id
  const [active, setActive] = useState(!!member?.active)
  const [role, setRole] = useState(member?.active ? member.role : "member")
  const [changes, setChanges] = useState<Record<string, GrantEdit>>({})
  const [recovery, setRecovery] = useState<"conflict" | number>()
  const [name, setName] = useState("")
  const [device, setDevice] = useState("")
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<AdminFailure>()
  const [stale, block] = useState(false)
  const [missingCode, noteMissing] = useState<"invitation" | "enrollment">()
  const [reviewed, setReviewed] = useState<Entry["impact"]>()
  const review = !!reviewed
  // Review replaces the editor in the same dialog. Start with the member
  // and proposed changes, even when Apply needs no additional proof.
  const recipient = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (review) recipient.current?.focus()
  }, [review])
  const edit = action.type === "edit"
  const resetting = action.type === "reset" && !!member?.grantCount
  const pager = usePager()
  const [assigned, onlyAssigned] = useState(false)
  const query = { ...pager.query, ...(assigned || resetting ? { access: "granted" as const } : {}) }
  const needsGrants = (edit || resetting) && member && !scope
  const grants = useTeamData(client, read.verified && needsGrants ?
    client.resource("grants", { memberId: member.id }, query) : undefined, channel.workload, { onData: pager.received })
  const current = member && entries?.find(item => item.id === member.id)
  // Permission-only writes use the member and selected projects, not the
  // version of unrelated invitations or registrations. The server checks
  // every edited project, including those no longer on the visible page.
  const accountChange = !!member && (member.active !== active || member.role !== role)
  const directoryChanged = draft.version !== version || (!!grants.data && draft.version !== grants.data.version)
  const observations = [current, grants.data?.member]
  const memberChanged = !!member && ((!current && !grants.data) || observations.some(row =>
    row && member.revision !== row.revision))
  // Work can start between opening a directory and reading one member.
  // Freeze the highest observed workload only when it is shown for review.
  // A later work revision invalidates that exact confirmation.
  let latestImpact = member?.impact
  for (const row of observations) {
    if (row && latestImpact && latestImpact.revision < row.impact.revision) latestImpact = row.impact
  }
  const impact = edit ? reviewed : member?.impact
  const workChanged = !!impact && impact.revision !== latestImpact?.revision
  const changed = useMemo(() => Object.values(changes), [changes])
  const visible = grants.data?.items.filter(p => changes[p.id]) ?? []
  const outdated = visible.filter(p => {
    const original = changes[p.id]
    return original.revision !== p.revision || original.owner?.id !== p.owner?.id || original.before !== p.bits
  })
  // After a detected conflict, a new directory version must account for
  // every remaining proposal. A missing or filtered row is not evidence
  // that its original grant or worker is still current.
  const covered = grants.data?.version === version && visible.length === changed.length
  if (outdated.length && recovery !== "conflict") setRecovery("conflict")
  if (!changed.length && recovery !== undefined) setRecovery(undefined)
  const unknown = recovery !== undefined && !covered && (recovery !== version || recovery !== grants.data?.version)
  const accountConflict = stale || !version || memberChanged || ((!edit || accountChange) && directoryChanged)
  const projectChanged = !!outdated.length || unknown
  const accessChanged = accountConflict || projectChanged
  const conflict = accessChanged || workChanged
  const lastAdmin = member?.role === "admin" && member.activated && member.active && draft.administrators === 1
  const unavailable = !read.verified || read.pending || !!read.error ||
    (needsGrants && (grants.generation !== channel.workload || !!grants.error))
  const recoverable = edit && active && !accountConflict && !workChanged && !accountChange && !error && !unavailable &&
    covered && outdated.length === 1 && changed.length > 1 ? changes[outdated[0].id] : undefined
  const edited = accountChange || !!changed.length
  const registration = action.type === "register"
  const proofRequired = client.requireAdminProof || action.type === "replace"
  const title = scope ? t("Edit access") : action.type === "reset" && !member?.activated ? t("New invitation") : titles[action.type]
  const change = useCallback((item: Granted, update: (bits: number) => number) => {
    setChanges(old => {
      const original = old[item.id] ?? { ...item, before: item.bits }
      const bits = update(original.bits)
      const next = { ...old }
      if (bits === original.before) delete next[item.id]
      else next[item.id] = { ...original, bits }
      return next
    })
  }, [])
  const undo = useCallback((item: GrantEdit) => {
    if (recoverable) {
      if (item !== recoverable) return
      setRecovery(version)
      setReviewed(undefined)
    }
    change(item, () => item.before)
    setProof("")
    setError(undefined)
    if (changed.length === 1 && !accountChange) setReviewed(undefined)
  }, [accountChange, change, changed.length, recoverable, version])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || conflict || unavailable || error?.privateText || (edit && !edited)) return
    if (edit && !review) { setReviewed(latestImpact); return }
    if (proofRequired && !proof.trim()) return
    setBusy(true)
    setError(undefined)
    const verification = proofRequired ? { proof: proof.trim() } : {}
    const guard = { ...verification, version: draft.version }
    try {
      switch (action.type) {
        case "edit": {
          const target = { ...verification, memberRevision: action.member.revision, impact: reviewed! }
          const grants = Object.fromEntries(changed.map(p => [p.id, {
            projectRevision: p.revision, ownerId: p.owner?.id ?? null, before: p.before, bits: p.bits,
          }]))
          const account = { version: draft.version, role }
          const body: Body<"editMember"> = !active ? { ...target, account: { ...account, active: false } }
            : accountChange ? { ...target, account: { ...account, active: true }, ...(changed.length ? { grants } : {}) }
              : { ...target, grants }
          const result = await write("editMember", { memberId: action.member.id }, body)
          completed(result.invitation ?? undefined)
          break
        }
        case "reset":
          completed(await write("resetMember", { memberId: action.member.id }, { ...guard, impact: action.member.impact }))
          break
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
    } catch (err) {
      // Resets and registrations have no replayable receipt. A lost reply
      // can mean that a key was already revoked or a device replaced.
      const invite = action.type === "reset" || (edit && active && !member?.active)
      const enroll = registration || action.type === "renew" || action.type === "replace"
      const unconfirmed = !rejectedWrite(err)
      if ((invite || enroll) && unconfirmed) {
        noteMissing(invite ? "invitation" : "enrollment")
        block(true)
        channel.refresh()
      } else {
        const staleMember = edit && err instanceof TeamError && (err.message === "conflict" || err.message === "missing")
        if (staleMember) block(true)
        if (staleMember || unconfirmed) {
          channel.changed("", "directory")
          channel.flushChanges()
        }
      }
      setError({ ...problemOf(err), unconfirmed }); setProof(""); setBusy(false)
    }
  }
  // Keep edits and any in-flight receipt in this component. An old proof
  // or confirmation cannot authorize work after a lost connection.
  if (proof && (!read.verified || conflict || read.error || grants.error)) setProof("")
  if (!read.verified) {
    if (reviewed) setReviewed(undefined)
    return null
  }
  const refreshError = read.error || (review ? grants.error : undefined)
  const missingMessage = missingCode === "invitation"
    ? t("No invitation code was received. Check the member. If an invitation is pending, choose New invitation to replace it.")
    : missingCode === "enrollment"
      ? t("No enrollment code was received. Check Projects. If enrollment is pending, choose New enrollment code to replace it.")
      : undefined
  if (!version && (read.pending || read.error)) {
    return (
      <Dialog title={title} close={close} busy={busy}>
        <div className="pt-stack">
          {read.error ? <button type="button" className="pt-link" onClick={channel.refresh}>{read.error} · {t("Retry")}</button>
            : <small role="status">{t("Refreshing…")}</small>}
          <button type="button" className="pt-action" disabled={busy} onClick={close}>{t("Cancel")}</button>
        </div>
      </Dialog>
    )
  }
  const proposal = <GrantReview rows={changed} outdated={recoverable}
    locked={!!(busy || (conflict && !recoverable) || unavailable)} undo={undo} />
  return (
    <Dialog title={review ? t("Review changes") : title} close={close} busy={busy}
      className={edit ? "pt-choice-dialog" : undefined}>
      <form className="pt-stack" onSubmit={e => void submit(e)} autoComplete="off">
        {member && <div ref={recipient} tabIndex={review ? -1 : undefined} className="pt-row pt-invite-count">
          <strong><bdi>{member.name}</bdi> · {memberStatus(member)}</strong>
          {active && !scope && !!changed.length && <small role="status">{tpl`Project changes · ${changed.length}`}</small>}
        </div>}
        {project && <strong><bdi>{project.device}</bdi> · <bdi>{project.name}</bdi></strong>}
        {project && <small className="pt-request-id">{t("Project ID")} <code>{project.id}</code></small>}
        {registration && <label className="pt-field">{t("Device name")}
          <input value={device} disabled={!!missingCode} {...sharedInput(setDevice, setError)} maxLength={64} required />
        </label>}
        {registration && (
          <label className="pt-field">{t("Project name")}
            <input value={name} disabled={!!missingCode} {...sharedInput(setName, setError)} maxLength={64} required />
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
            {recoverable ? proposal : <div className="pt-stack pt-grant-pages" key={JSON.stringify(query)}>
              {grants.data?.items.map(p => (
                <Grant key={p.id} project={p} bits={changes[p.id]?.bits ?? p.bits} change={change}
                  disabled={own || !active || stale || memberChanged || projectChanged || (!changes[p.id] && changed.length >= limits.grantChanges)} />
              ))}
            </div>}
          </>
        )}
        {review && (
          <>
            {accountChange && <p>{active ? roleLabel(role) : t("Disabled")}</p>}
            {!active && <small>{t("Disabling clears the member’s administrator role and project permissions.")}</small>}
            {active && !!changed.length && proposal}
            {active && <small>{t("Other projects keep their current permissions.")}</small>}
            {(!active || changed.some(p => !p.bits && p.owner?.id === member?.id)) &&
              <small>{t("The member stops being the owner of any project they can no longer access.")}</small>}
            <small>{t("All project readers can see shared conversations. Changes sign this member out and stop pending work.")}</small>
            {active && !member?.active && <p>{t("This member will need a new invitation.")}</p>}
            {active && member?.active && !member.activated && (
              <small>{t("A member who has already claimed a key will need to claim it again.")}</small>
            )}
          </>
        )}
        {action.type === "reset" && member && (
          <>
            <p>{t("The old key, open sessions and previous invitation will stop working. The member must claim a new key.")}</p>
            <div className="pt-stack compact">
              <strong>{roleLabel(member.role)} · {tpl`Projects · ${member.grantCount}`}</strong>
              <small>{t("This member keeps their role and project permissions. Review access before issuing a new invitation.")}</small>
              {pager.controls(grants.data?.page, false)}
              {grants.error && <button type="button" className="pt-link" onClick={channel.refresh}>{grants.error} · {t("Retry")}</button>}
              {resetting && !grants.data && !grants.error && <p>{t("Loading…")}</p>}
              {grants.data && (
                <div className="pt-stack compact pt-retained" key={JSON.stringify(pager.query)}>
                  {grants.data.items.map(p => (
                    <div key={p.id}>
                      <strong><bdi>{p.device}</bdi> · <bdi>{p.name}</bdi></strong>
                      <p>{permissionList(p.bits)}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
        {action.type === "replace" && <p>{t("Keep the conversations and issue a new enrollment code. This disconnects the old device, stops pending work and removes shared files and project access. Grant access again after enrollment.")}</p>}
        {action.type === "revoke" && <p>{t("This disconnects the device and removes all project access. Running work may already have reached Pi.")}</p>}
        {impact && <div>
          <p>{tpl`Running ${impact.running} · Pending ${impact.queued}`}</p>
          <small>{t("This includes work the member approved for others. A stop request cannot undo work already performed.")}</small>
        </div>}
        {refreshError && <button type="button" className="pt-link" onClick={channel.refresh}>{refreshError} · {t("Retry")}</button>}
        {proofRequired && !conflict && !refreshError && !grants.error && (!edit || review) && <KeyField key={changed.length} label={t("Your member key")} value={proof} onChange={setProof} />}
        {missingMessage ? <Problem problem={{ message: missingMessage, requestId: error?.requestId }} />
          : !recoverable && <AdminProblem stale={conflict} failure={error} />}
        {review && workChanged && !accessChanged && (
          <button type="button" className="pt-link" disabled={busy || unavailable} onClick={() => {
            setProof(""); setError(undefined); setReviewed(latestImpact)
          }}>{t("Review changes")}</button>
        )}
        {/* Review can turn into Apply under the same pointer. Back can
            likewise turn into Cancel while the Enter key is still down. */}
        <div className="pt-row" onClickCapture={event => {
          if (edit && event.detail > 1) {
            event.preventDefault()
            event.stopPropagation()
          }
        }} onKeyDown={event => {
          if (edit && event.repeat && event.key === "Enter") event.preventDefault()
        }}>
          <button type="button" className="pt-action" disabled={busy} onClick={() => {
            if (review && !conflict) { setReviewed(undefined); setProof(""); setError(undefined) } else close()
          }}>{review && !conflict ? t("Back") : t("Cancel")}</button>
          <AdminSubmit label={busy ? t("Saving…") : edit ? review ? t("Apply changes") : t("Review changes") : title}
            refreshing={!!unavailable && !busy && !refreshError && !grants.error && !conflict}
            disabled={busy || conflict || unavailable || error?.privateText || (edit && !edited) ||
              (proofRequired && (!edit || review) && !proof.trim())} />
        </div>
      </form>
    </Dialog>
  )
}

const activityText: Record<AuditLabel, string> = {
  denied: t("Access denied"), system: t("System"),
  prepare_join: t("Member key prepared"), revoke_login: t("Device signed out"),
  initialize: t("Team created"), login: t("Signed in"), logout: t("Signed out"), join: t("Key claimed"),
  invite_grant: t("Project access included in invitation"),
  resubmit: t("Request resubmitted"),
  private_content: t("Request blocked because it contained a team key or code."),
  publish_files: t("Shared files updated"),
  clear_private_tasks: t("Inaccessible task copies cleared"),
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

// All fields are scalar. Reuse the same entry and its native selection
// when new activity shifts the page or a search returns unchanged rows.
const ActivityItem = memo(function ActivityItem(row: Audit) {
  return (
    <div className="pt-item">
      <span>
        <strong><bdi>{row.actor || activityText.system}</bdi> · {row.action.startsWith("deny_") ? activityText.denied
          : Object.hasOwn(activityText, row.action) ? activityText[row.action as AuditLabel] : row.action}</strong>
        {row.action.startsWith("deny_") && <small className="pt-denial">{describe(new TeamError(row.action.slice(5)))}</small>}
        <small>{new Date(row.created).toLocaleString()} · v{row.version}
          {row.target && <> · <bdi>{row.targetName || row.target.slice(0, 10)}</bdi></>}
          {row.relatedMember && <> · <bdi>{row.relatedMember}</bdi></>}</small>
        {row.requestId && <small className="pt-request-id">{t("Request ID")} · <code>{row.requestId}</code></small>}
      </span>
    </div>
  )
})

// An audit event can accompany every task transition. Bound repeated reads
// during a burst independently of interactive search and navigation.
function useActivityRevision(revision: number, reading: boolean, key: string | undefined, refresh: number) {
  const [current, setCurrent] = useState({ key, refresh, revision })
  // A navigation or deliberate refresh sees the latest revision immediately,
  // even while notifications for the previous page are being coalesced.
  const changed = current.key !== key || current.refresh !== refresh
  if (changed) setCurrent({ key, refresh, revision })
  const next = useRef(0)
  useEffect(() => {
    if (reading || revision === current.revision) return
    const timer = window.setTimeout(() => {
      next.current = performance.now() + 400
      setCurrent({ key, refresh, revision })
    }, Math.max(0, next.current - performance.now()))
    return () => window.clearTimeout(timer)
  }, [revision, current, reading, key, refresh])
  return changed ? revision : current.revision
}

type ActivityPage = Result<"audit"> & { revision: number; refresh: number }

function Activity({ client, channel, frame, covered }: {
  client: TeamClient; channel: Channel; frame: RefObject<HTMLElement | null>; covered: boolean
}) {
  const pager = usePager()
  const needle = searchKey(pager.filter)
  // A display label may also be someone's actual name. Preserve the text
  // query and ask for their union in one consistently paged request.
  const labels = needle && !id.is(needle)
    ? auditLabels.filter(key => searchKey(activityText[key]).includes(needle)) : []
  const resource = channel.projectReady
    ? client.resource("audit", {}, labels.length ? { ...pager.query, labels } : pager.query) : undefined
  const key = resource?.key
  const [editing, edit] = useState<string>()
  if (editing !== undefined && editing !== pager.filter) edit(undefined)
  const [held, hold] = useState<string>()
  const [refresh, reload] = useState(0)
  const paused = !!key && held === key
  if (held && held !== key) hold(undefined)
  // Audit sequence numbers are append-only. A cursor page stays in place
  // until the reader chooses to move, even at the top of that page.
  const reading = paused || !!pager.position
  const restart = paused ? -1 : refresh
  const revision = useActivityRevision(channel.audit, covered || reading || editing === pager.filter, key, restart)
  const source = resource && {
    key: resource.key,
    read: async (signal: AbortSignal, previous?: ActivityPage) => {
      // Pausing cancels late responses. On resume, the existing snapshot for
      // this query is sufficient unless activity changed or Refresh was pressed.
      if (previous?.revision === revision && previous.refresh === refresh) return previous
      return { ...await resource.read(signal), revision, refresh }
    },
  }
  const { data, error } = useTeamData(client, source, revision, { onData: pager.received, paused, restart })
  const ready = !!data
  const newer = reading && data && data.revision !== channel.audit
  const toolbar = useRef<HTMLDivElement>(null)
  const lastPage = useRef({ filter: pager.filter, position: pager.position })
  useLayoutEffect(() => {
    const last = lastPage.current
    lastPage.current = { filter: pager.filter, position: pager.position }
    if (last.position === pager.position || last.filter !== pager.filter) return
    frame.current?.scrollTo({ top: 0 })
    toolbar.current?.focus({ preventScroll: true })
  }, [frame, pager.filter, pager.position])
  useLayoutEffect(() => {
    const root = frame.current
    if (!root || !key || !ready) return
    const scroll = () => {
      if (root.scrollTop > 12) hold(key)
      else if (root.scrollTop <= 0) hold(undefined)
    }
    root.addEventListener("scroll", scroll, { passive: true })
    return () => root.removeEventListener("scroll", scroll)
  }, [frame, key, ready])
  const update = () => {
    if (newer) {
      pager.first()
      frame.current?.scrollTo({ top: 0 })
    }
    hold(undefined)
    reload(value => value + 1)
  }
  return (
    <>
      {/* Let SearchField commit the final query before refreshing a filter
          that is being replaced, including while the IME is composing. */}
      <div onInput={event => {
        if (event.target instanceof HTMLInputElement) {
          edit(event.target.value.trim() === pager.filter ? undefined : pager.filter)
        }
      }} onBlur={() => edit(undefined)}>
        {pager.search(t("Search activity"))}
      </div>
      <div className="pt-row pt-activity-head" ref={toolbar} tabIndex={-1} role="group" aria-label={t("Activity")}>
        {newer ? (
          <button type="button" className="pt-link pt-latest" onClick={update} aria-label={t("Jump to latest")} title={t("Jump to latest")}>
            <ArrowUpToLine size={19} /><span>{t("Jump to latest")}</span>
          </button>
        ) : <button type="button" className="pt-link" onClick={update}>{t("Refresh")}</button>}
        {pager.controls(data?.page)}
      </div>
      {error && <p className="pt-error" role="alert">{error}</p>}
      {data && !data.items.length && <p>{t("No matching results")}</p>}
      <div className="pt-card pt-activity" onPointerDown={event => {
        if (event.target instanceof Element && event.target.closest("code")) hold(key)
      }}>
        {data?.items.map(row => <ActivityItem key={row.seq} {...row} />)}
      </div>
    </>
  )
}
