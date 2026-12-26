import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ChevronRight, Folder, LockKeyhole, LogOut, UsersRound } from "lucide-react"
import { PiLayerProvider, PiMark, PiRoot } from "@/components/pi/shared"
import { t } from "@/i18n/index"
import { attachAndroidAppListeners } from "@/platform/android"
import { useReducedMotion } from "../hooks/useReducedMotion"
import { usePiDevice } from "../hooks/usePiDevice"
import { usePiTheme } from "../hooks/usePiTheme"
import { LEGACY_THEME_KEY, PI_PREFS_KEY, piThemePrefOf } from "../model/prefs"
import { describe, has, type Self, type SessionRef, TeamClient, TeamError } from "./api"
import { roleLabel } from "./labels"
import { TeamLogin } from "./TeamLogin"
import { Administration } from "./Administration"
import { ProjectView } from "./ProjectView"
import { useTeamChannel, useTeamData } from "./useTeam"
import "./team.css"

function themePreference() {
  try { return piThemePrefOf(localStorage.getItem(PI_PREFS_KEY), localStorage.getItem(LEGACY_THEME_KEY)) }
  catch { return "system" as const }
}

export default function TeamApp() {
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
  const [projectId, setProject] = useState("")
  const [thread, setThread] = useState<SessionRef>()
  const [admin, manage] = useState(false)
  const [lastSelf, setLastSelf] = useState<Self>()
  const channel = useTeamChannel(client, projectId, thread?.id ?? "", admin, revoked => {
    // Immediately hide only the withdrawn projects. Keep unrelated work
    // and the administrator's one-time replacement ticket mounted.
    setLastSelf(old => old && { ...old, projects: old.projects.filter(p => !revoked.includes(p.id)) })
    if (revoked.includes(projectId)) {
      setProject("")
      setThread(undefined)
    }
  })
  const selfState = useTeamData<Self>(client, channel.connected ? "self" : "", channel.policy, self => {
    const previous = new Map(lastSelf?.projects.map(p => [p.id, p.revision]))
    const current = self.projects.filter(p => !previous.has(p.id) || previous.get(p.id) === p.revision)
    setLastSelf(self)
    const writable = new Set(current.filter(p => has(p.bits, "prompt")).map(p => p.id))
    client.drafts.prune(id => writable.has(id))
    if (projectId && !current.some(p => p.id === projectId)) {
      setProject("")
      setThread(undefined)
    }
  }, channel.connection + channel.access)
  // Keep the active workspace and partial stream mounted during transient disconnects.
  // Auth failures (4001 / unauthorized) unmount Workspace via sign-out.
  const data = selfState.data ?? lastSelf
  const error = selfState.error
  const project = data?.projects.find(p => p.id === projectId)
  const managing = data?.member.role === "admin" && admin
  const backRef = useRef<() => boolean>(() => false)
  const back = () => {
    if (phone && thread) setThread(undefined)
    else { manage(false); setProject(""); setThread(undefined) }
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
        {project || managing ? <button className="pt-icon" aria-label={t("Back")} onClick={back}><ArrowLeft size={20} /></button> : <PiMark size={28} />}
        <div className="pt-identity">
          <strong><span className="pt-badge">{t("Team")}</span>{data && <><bdi>{data.team.name}</bdi> · <bdi>{data.member.name}</bdi></>}</strong>
          <small>{data && <>{roleLabel(data.member.role)} · </>}{new URL(client.origin).host}</small>
        </div>
        <button className="pt-link" onClick={signOut}><LogOut size={16} />{t("Sign out")}</button>
      </header>
      {data && (channel.disconnected || error) && (
        <div className="pt-banner" role="alert">
          <span>{error || t("Connection lost. Reconnecting to your team…")}</span>
          <button type="button" className="pt-link" onClick={channel.retry}>{t("Retry")}</button>
        </div>
      )}
      {!data ? (
        <div className="pt-empty">
          {error || channel.disconnected ? (
            <>
              <p role="alert">{error || t("Connection lost. Reconnecting to your team…")}</p>
              <button className="pt-action" onClick={channel.retry}>{t("Retry")}</button>
            </>
          ) : t("Connecting…")}
        </div>
      ) : managing ? <Administration client={client} self={data} channel={channel} />
        : project ? <ProjectView key={project.id} client={client} project={project} channel={channel} thread={thread} select={setThread} phone={phone} />
          : (
            <main className="pt-scroll">
              <div className="pt-body pt-home">
                <div className="pt-row">
                  <h1>{t("Shared projects")}</h1>
                  <span className="pt-count">{data.projects.length}</span>
                </div>
                {data.projects.length ? (
                  <div className="pt-card">
                    {data.projects.map(p => (
                      <button key={p.id} className="pt-item" onClick={() => setProject(p.id)}>
                        <span className="pt-symbol"><Folder size={20} /></span>
                        <span><strong><bdi>{p.name}</bdi></strong><small><bdi>{p.device}</bdi> · {p.online ? t("Online") : t("Offline")}</small></span>
                        <small>{has(p.bits, "prompt") ? t("Can send") : t("Read only")}</small>
                        <ChevronRight size={16} aria-hidden />
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="pt-card pt-empty">
                    <span className="pt-symbol"><LockKeyhole size={20} /></span>
                    <strong>{t("No shared projects yet")}</strong>
                    <p>{t("An administrator can grant project access. A device owner can grant initial access during enrollment.")}</p>
                  </div>
                )}
                {data.member.role === "admin" && (
                  <div className="pt-card">
                    <button className="pt-item" onClick={() => manage(true)}>
                      <span className="pt-symbol"><UsersRound size={20} /></span>
                      <span><strong>{t("Manage members")}</strong><small>{t("Invitations, permissions, devices and activity")}</small></span>
                      <ChevronRight size={17} />
                    </button>
                  </div>
                )}
              </div>
            </main>
          )}
    </section>
  )
}
