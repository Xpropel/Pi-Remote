import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ChevronRight, ClipboardCheck, Folder, LockKeyhole, LogOut, MonitorSmartphone, UsersRound } from "lucide-react"
import { PiLayerProvider } from "@/components/pi/shared/layers"
import { PiMark } from "@/components/pi/shared/PiMark"
import { PiRoot } from "@/components/pi/shared/PiRoot"
import { t } from "@/i18n/index"
import { attachAndroidAppListeners } from "@/platform/android"
import { useReducedMotion } from "../hooks/useReducedMotion"
import { usePiDevice } from "../hooks/usePiDevice"
import { useFormFactor } from "../tablet/useFormFactor"
import { usePiTheme } from "../hooks/usePiTheme"
import { LEGACY_THEME_KEY, PI_PREFS_KEY, piThemePrefOf } from "../model/prefs"
import { describe, has, type Self, type SessionRef, TeamClient, TeamError } from "./api"
import { LoadFailure } from "./ModeGate"
import { preloadAllowed } from "./mode"
import { roleLabel } from "./labels"
import { useListReturn, usePager } from "./Pager"
import { SignedInDevices } from "./SignedInDevices"
import { TeamLogin } from "./TeamLogin"
import { useTeamChannel, useTeamData } from "./useTeam"
import { Administration } from "./Administration"
import { ProjectDrafts, SignOutWarning } from "./DraftStatus"
import "./team.css"

function themePreference() {
  try { return piThemePrefOf(localStorage.getItem(PI_PREFS_KEY), localStorage.getItem(LEGACY_THEME_KEY)) }
  catch { return "system" as const }
}

export default function TeamApp() {
  useFormFactor()
  const device = usePiDevice()
  const reduced = useReducedMotion()
  const theme = usePiTheme(themePreference())
  const [client, setClient] = useState<TeamClient | null>(null)
  const [notice, setNotice] = useState("")
  const [address, setAddress] = useState("")
  function leave(session: TeamClient, expired = false) {
    if (!session.active) return
    session.close(!expired)
    setClient(null)
    setNotice(expired ? describe(new TeamError("unauthorized")) : "")
  }
  function open(session: TeamClient) {
    session.onExpired = () => leave(session, true)
    setAddress(session.origin)
    setClient(session)
    setNotice("")
  }
  useEffect(() => {
    if (!client) return
    const exit = () => leave(client)
    window.addEventListener("pagehide", exit)
    return () => window.removeEventListener("pagehide", exit)
  }, [client])

  return (
    <PiRoot ui="cursor" viewport={device.viewport} theme={theme} keyboard={device.frame.keyboard} device={device.frame}>
      <PiLayerProvider>
        <div className="pt-app" data-reduced-motion={reduced}>
          {client ? <Workspace client={client} signOut={() => leave(client)} phone={!device.desktop} />
            : <TeamLogin initial={address} notice={notice} onLogin={open} />}
        </div>
      </PiLayerProvider>
    </PiRoot>
  )
}

function Workspace({ client, signOut, phone }: { client: TeamClient; signOut: () => void; phone: boolean }) {
  const [selected, setProject] = useState<{ id: string; revision: number; inbox: boolean }>()
  const [reviewsOnly, filterReviews] = useState(false)
  const [thread, setThread] = useState<SessionRef>()
  const [admin, manage] = useState<"members" | "projects">()
  const [devices, showDevices] = useState(false)
  const [confirmLeave, warn] = useState(false)
  const [lastSelf, setLastSelf] = useState<Self>()
  const pager = usePager()
  const projectId = selected?.id ?? ""
  const drop = (id: string) => {
    client.drafts.prune(project => project !== id)
    if (id === projectId) {
      setProject(undefined)
      setThread(undefined)
    }
  }
  const channel = useTeamChannel(client, projectId, thread?.id ?? "", !!admin, devices, drop, id => {
    if (thread?.id === id) setThread(undefined)
  })
  const [selfAttempt, retrySelf] = useState(0)
  const selfState = useTeamData(client, channel.connected ? client.resource("me", {}) : undefined,
    channel.connection, { onData: setLastSelf, connection: channel.connection, restart: selfAttempt })
  const retry = () => {
    if (selfState.error) retrySelf(n => n + 1)
    channel.retry()
  }
  // The previous identity can label a reconnecting workspace. Administrative
  // controls require the current connection's own account response.
  const verified = channel.connected && !selfState.error && selfState.data?.member.role === "admin"
  const data = selfState.data ?? lastSelf
  const managing = data?.member.role === "admin" && admin
  const projectQuery = { ...pager.query, ...(reviewsOnly ? { reviews: "pending" as const } : {}) }
  const home = useTeamData(client, channel.projectReady && !managing && !selected ?
    client.drafts.directory(client.resource("projects", {}, projectQuery), !pager.position && !pager.filter && !reviewsOnly)
    : undefined, channel.home, { onData: pager.received, paused: !channel.connected })
  const { frame: homeRef, remember: rememberProject } = useListReturn(JSON.stringify(projectQuery), !selected && !!home.data)
  const details = useTeamData(client, channel.projectReady && projectId ?
    client.resource("project", { projectId }) : undefined, channel.project, {
      restart: channel.files, paused: !channel.connected,
      onData: ({ project }) => {
        client.drafts.prune((id, _thread, revision) => id !== project.id ||
          (revision === project.revision && has(project.bits, "prompt")))
        if (selected?.revision !== project.revision) drop(project.id)
      },
      onMissing: () => drop(projectId),
    })
  // Prepare project and Markdown code only after an authenticated grant
  // is visible. Login and membership administration need neither.
  const [projectModule, setModule] = useState<typeof import("./ProjectView")>()
  const [failed, fail] = useState(false)
  const needProject = !!selected || ((home.data?.total ?? 0) > 0 && preloadAllowed())
  useEffect(() => {
    if (!needProject || projectModule) return
    let active = true
    void import("./ProjectView").then(module => { if (active) setModule(module) })
      .catch(() => { if (active) fail(true) })
    return () => { active = false }
  }, [needProject, projectModule])
  const ProjectView = projectModule?.ProjectView
  const project = details.data?.project
  const files = channel.connected && !details.error && (details.generation ?? -1) >= channel.files ? details.data?.files : undefined
  const error = selfState.error || details.error || home.error
  const backRef = useRef<() => boolean>(() => false)
  const selectThread = (item?: SessionRef) => {
    // A phone resumes its hidden list on Back. Apply notifications that
    // already arrived in the same render as navigation, not one timer later.
    if (!item) channel.flushChanges()
    setThread(item)
  }
  const back = () => {
    selectThread()
    if (!phone || !thread) { manage(undefined); setProject(undefined) }
  }
  // Only the explicit Sign out button prompts. Expiry, revocation and
  // page exit always clear the login immediately.
  const requestExit = () => {
    const { draft, sending, unconfirmed } = client.drafts.counts()
    if (draft || sending || unconfirmed) warn(true)
    else signOut()
  }
  useEffect(() => {
    backRef.current = () => {
      const dialog = document.querySelector<HTMLDialogElement>(".pt-modal[open]")
      if (dialog) {
        dialog.dispatchEvent(new Event("cancel", { cancelable: true }))
        return true
      }
      if (!admin && !projectId) return false
      back()
      return true
    }
  })
  useEffect(() => attachAndroidAppListeners({ onBack: () => backRef.current(), onResume: channel.refresh }), [channel.refresh])

  return (
    <section className="pt-shell">
      <header className="pt-header">
        {selected || managing ? <button className="pt-icon" aria-label={t("Back")} onClick={back}><ArrowLeft size={20} /></button> : <PiMark size={28} />}
        <div className="pt-identity">
          <strong><span className="pt-badge">{t("Team")}</span>{data && <><bdi>{data.team.name}</bdi> · <bdi>{data.member.name}</bdi></>}</strong>
          <small>{data && <>{roleLabel(data.member.role)} · </>}{new URL(client.origin).host}</small>
        </div>
        {data && <button type="button" className="pt-icon" aria-label={t("Signed-in devices")}
          title={t("Signed-in devices")} onClick={() => showDevices(true)}><MonitorSmartphone size={18} /></button>}
        <button className="pt-link" onClick={requestExit}><LogOut size={16} />{t("Sign out")}</button>
      </header>
      {confirmLeave && <SignOutWarning drafts={client.drafts} leave={signOut} close={() => warn(false)} />}
      {devices && <SignedInDevices client={client} channel={channel} close={() => showDevices(false)} />}
      {data && (channel.disconnected || error) && (
        <div className="pt-banner" role="alert">
          <span>{error || t("Connection lost. Reconnecting to your team…")}</span>
          <button type="button" className="pt-link" onClick={retry}>{t("Retry")}</button>
        </div>
      )}
      {!data ? (
        <div className="pt-empty">
          {error || channel.disconnected ? (
            <>
              <p role="alert">{error || t("Connection lost. Reconnecting to your team…")}</p>
              <button className="pt-action" onClick={retry}>{t("Retry")}</button>
            </>
          ) : t("Connecting…")}
        </div>
      ) : managing ? <Administration client={client} self={data} channel={channel} verified={verified} setup={admin === "projects"}
            openProject={({ id, revision }) => {
              manage(undefined)
              setProject({ id, revision, inbox: false })
            }} />
        : project && ProjectView ? <ProjectView key={project.id + project.revision} client={client} project={project} files={files} filesError={details.error}
            inbox={!!selected?.inbox} clearInbox={() => setProject(item => item && { ...item, inbox: false })}
            channel={channel} thread={thread} select={selectThread} phone={phone} />
          : selected ? <div className="pt-empty">{error ? null : failed ? <LoadFailure /> : t("Loading…")}</div> : (
            <main className="pt-scroll" ref={homeRef}>
              <div className="pt-body pt-home">
                <div className="pt-row pt-projects-head">
                  <h1>{t("Shared projects")} <span aria-hidden className="pt-count">{home.data?.total ?? "…"}</span></h1>
                  {verified && (
                    <button className="pt-link" title={t("Invitations, permissions, devices and activity")} onClick={() => manage("members")}>
                      <UsersRound size={17} />{t("Manage members")}
                    </button>
                  )}
                </div>
                {(reviewsOnly || !!home.data?.reviews) && (
                  <button className="pt-review-filter" type="button" aria-pressed={reviewsOnly} onClick={() => {
                    pager.reset()
                    filterReviews(!reviewsOnly)
                  }}>
                    <ClipboardCheck size={18} />{t("Reviews")}
                    <span className="pt-count">{home.data?.reviews ?? "…"}</span>
                  </button>
                )}
                {pager.search(t("Search projects"))}
                {pager.controls(home.data?.page, false)}
                {!home.data ? !home.error && <p>{t("Loading…")}</p> : home.data.items.length ? (
                  <div className="pt-card" {...pager.results(t("Shared projects"))}>
                    {home.data.items.map(p => (
                      <button key={p.id} className="pt-item" data-list-row={p.id} onClick={event => {
                        rememberProject(event.currentTarget, event.detail === 0)
                        setProject({ id: p.id, revision: p.revision, inbox: reviewsOnly })
                      }}>
                        <span className="pt-symbol"><Folder size={20} /></span>
                        <span><strong><bdi>{p.name}</bdi></strong><small><bdi>{p.device}</bdi> · {p.online ? t("Online") : t("Offline")}</small></span>
                        <span className="pt-project-status">
                          {p.reviews ? <small className="pt-awaiting">{t("Reviews")} · {p.reviews}</small>
                            : <small>{has(p.bits, "prompt") ? t("Can send") : t("Read only")}</small>}
                          {has(p.bits, "prompt") && <ProjectDrafts drafts={client.drafts} project={p.id} revision={p.revision} />}
                        </span>
                        <ChevronRight size={16} aria-hidden />
                      </button>
                    ))}
                  </div>
                ) : pager.filter ? <p>{t("No matching results")}</p>
                  : reviewsOnly ? <p>{t("No reviews pending")}</p> : (
                  <div className="pt-card pt-empty">
                    <span className="pt-symbol"><LockKeyhole size={20} /></span>
                    <strong>{t("No shared projects yet")}</strong>
                    <p>{t("An administrator can grant project access. A device owner can grant initial access during enrollment.")}</p>
                    {verified && (
                      <button type="button" className="pt-action primary pt-setup-projects" onClick={() => manage("projects")}>
                        {t("Set up projects")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </main>
          )}
    </section>
  )
}
