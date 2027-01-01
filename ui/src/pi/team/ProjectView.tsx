import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent, type RefObject } from "react"
import { ChartColumn, Clock3, MessageSquare, Plus } from "lucide-react"
import { t } from "@/i18n/index"
import { FileTypeIcon } from "@/components/kit/diff/FileTypeIcon"
import { fileKindOf } from "@/components/kit/diff/shared"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "@/components/pi/conversation/actions"
import { parseFileTarget } from "@/shell/filePreview"
import { problemOf, rejectedWrite, type TeamProblem, has, type CurrentProject, type SessionRef, type Snapshot as FileItem, type TeamClient } from "./api"
import { Dialog, Problem } from "./controls"
import { sharedInput } from "./sharedInput"
import { Tasks } from "./Tasks"
import { Usage } from "./Usage"
import { Conversation } from "./Conversation"
import { DraftTag } from "./DraftStatus"
import { useListReturn, usePager } from "./Pager"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type FilePreview = { kind: "file"; file: FileItem; line?: number; endLine?: number }
type FilePlace = { id: string; top: number }
type FilePanel =
  | FilePreview
  | { kind: "ambiguous"; name: string; files: FileItem[]; line?: number; endLine?: number }
  | { kind: "missing"; name: string }
type SnapshotMatch =
  | { kind: "match"; file: FileItem }
  | { kind: "ambiguous"; files: FileItem[] }
  | { kind: "missing" }

function normalizeSnapshotPath(raw: string) {
  return raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").normalize("NFC")
}
function isSafeSnapshotPath(normalized: string): boolean {
  if (!normalized || normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || normalized.includes("\0")) return false
  const parts = normalized.split("/")
  return !parts.some(part => !part || part === "..") && parts.at(-1) !== "."
}
function snapshotBasename(raw: string): string | null {
  const normalized = normalizeSnapshotPath(raw)
  if (!isSafeSnapshotPath(normalized)) return null
  const base = normalized.split("/").at(-1)!
  return base.startsWith(".") ? null : base
}
function pushFile(map: Map<string, FileItem[]>, key: string, file: FileItem) {
  const list = map.get(key)
  if (list) list.push(file)
  else map.set(key, [file])
}

type Props = {
  client: TeamClient; project: CurrentProject; channel: Channel; phone: boolean; files?: FileItem[]; filesError?: string
  inbox: boolean; clearInbox: () => void
  thread?: SessionRef; select: (session?: SessionRef) => void
}

const noFiles: FileItem[] = []

function SessionRow({ client, project, item, current, open }: {
  client: TeamClient; project: CurrentProject; item: SessionRef; current: boolean
  open: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const phase = useSyncExternalStore(client.drafts.subscribeStatus, () =>
    has(project.bits, "prompt") ? client.drafts.status(project.id, project.revision, item.id) : undefined)
  const hint = phase ? "pt-draft-" + item.id : undefined
  return (
    <button type="button" className="pt-nav" data-list-row={item.id} aria-current={current}
      aria-label={item.title} aria-describedby={hint} onClick={open}>
      <MessageSquare size={15} /><span>{item.title}</span>
      {phase && <DraftTag id={hint} phase={phase} />}
    </button>
  )
}

export function ProjectView({ client, project, channel, phone, thread, select, files: manifest, filesError, inbox, clearInbox }: Props) {
  const projectId = project.id
  const submit = useViewAction(client)
  const pager = usePager()
  const showSidebar = !phone || !thread
  const sessions = client.drafts.directory(client.resource("threads", { projectId }, pager.query), !pager.position && !pager.filter)
  const { data, error } = useTeamData(client, sessions,
    channel.threads, { onData: page => {
      beforeRefresh(page.items[0]?.id)
      pager.received(page)
    }, paused: !channel.connected || !showSidebar || (phone && inbox) })
  const { frame: sidebarRef, remember: rememberSession, beforeRefresh } = useListReturn(JSON.stringify(pager.query), showSidebar && data)
  const summary = useTeamData(client, client.resource("summary", { projectId }), channel.tasks, { paused: !channel.connected })
  const taskError = summary.error
  const [panel, show] = useState<"create" | "work" | "usage" | FilePanel | undefined>(inbox ? "work" : undefined)
  const canReadUsage = has(project.bits, "prompt") || client.account.role === "admin"
  const [title, setTitle] = useState("")
  const [failure, setFailure] = useState<TeamProblem>()
  const [busy, setBusy] = useState(false)
  const files = manifest ?? noFiles
  // A model cannot supply a path to the host. Only a name or relative path whose
  // basename uniquely matches this project's current snapshot list resolves to a
  // server-issued file ID; traversal and absolute paths are always rejected.
  const actions = useMemo<PiTranscriptActions>(() => {
    const byExact = new Map<string, FileItem[]>()
    const byBase = new Map<string, FileItem[]>()
    const byBaseLower = new Map<string, FileItem[]>()
    for (const file of files) {
      pushFile(byExact, normalizeSnapshotPath(file.name), file)
      const base = snapshotBasename(file.name)
      if (base) {
        pushFile(byBase, base, file)
        pushFile(byBaseLower, base.toLowerCase(), file)
      }
    }
    const resolve = (raw: string): SnapshotMatch => {
      const exactKey = normalizeSnapshotPath(raw)
      if (!isSafeSnapshotPath(exactKey)) return { kind: "missing" }
      const exact = byExact.get(exactKey)
      if (exact?.length === 1) return { kind: "match", file: exact[0] }
      if (exact && exact.length > 1) return { kind: "ambiguous", files: exact }
      const base = snapshotBasename(exactKey)
      if (!base) return { kind: "missing" }
      const sameCase = byBase.get(base)
      if (sameCase?.length === 1) return { kind: "match", file: sameCase[0] }
      if (sameCase && sameCase.length > 1) return { kind: "ambiguous", files: sameCase }
      const anyCase = byBaseLower.get(base.toLowerCase())
      if (anyCase?.length === 1) return { kind: "match", file: anyCase[0] }
      if (anyCase && anyCase.length > 1) return { kind: "ambiguous", files: anyCase }
      return { kind: "missing" }
    }
    return {
      canOpenFile: name => resolve(name).kind !== "missing",
      openFile: target => {
        const ref = parseFileTarget(target)
        if (!ref) { show({ kind: "missing", name: target }); return }
        const match = resolve(ref.path)
        if (match.kind === "match") show({ kind: "file", file: match.file, line: ref.line, endLine: ref.endLine })
        else if (match.kind === "ambiguous") show({ kind: "ambiguous", name: ref.path, files: match.files, line: ref.line, endLine: ref.endLine })
        else show({ kind: "missing", name: ref.path })
      },
    }
  }, [files])
  const mine = summary.data?.pending ?? []
  const count = summary.data?.total
  // An uncertain response leaves the request attached to this dialog.
  // Submitting an unchanged title retries the original creation.
  const creation = useRef<{ title: string; operationId: string } | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const close = () => {
    if (inbox) clearInbox()
    creation.current = null; setUncertain(false); show(undefined); setTitle(""); setFailure(undefined)
  }
  const canCreate = channel.connected && channel.projectReady && !!title.trim() && !busy && !failure?.privateText
  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!canCreate) return
    setBusy(true)
    try {
      creation.current ??= { title: title.trim().normalize("NFC"), operationId: crypto.randomUUID() }
      const item = await submit("createThread", { projectId }, { ...creation.current, projectRevision: project.revision })
      close()
      pager.reset()
      channel.changed(project.id, "threads")
      select(item)
    } catch (err) {
      if (rejectedWrite(err)) creation.current = null
      setUncertain(!!creation.current)
      setFailure(problemOf(err))
    }
    finally { setBusy(false) }
  }
  const work = (
    <button type="button" className="pt-link pt-work" onClick={() => show("work")}>
      <Clock3 size={16} />{t("Tasks")} <span className="pt-count">{count ?? "…"}</span>
    </button>
  )
  return (
    <main className="pt-project">
      {showSidebar && (
        <aside className="pt-scroll pt-side" ref={sidebarRef}>
          <div className="pt-stack">
            <div className="pt-row">
              <div className="pt-identity"><strong>{project.name}</strong><small>{project.device} · {project.online ? t("Online") : t("Offline")}</small></div>
              {work}
            </div>
            {(project.owner || canReadUsage) && (
              <div className="pt-row pt-resources">
                {project.owner && <small>{t("Project owner")} · <bdi>{project.owner.name}</bdi></small>}
                {canReadUsage && <button type="button" className="pt-link" onClick={() => show("usage")}>
                  <ChartColumn size={16} />{t("Usage")}
                </button>}
              </div>
            )}
            {has(project.bits, "launch") && (
              <button className="pt-action primary" onClick={() => show("create")}><Plus size={17} />{t("New session")}</button>
            )}
            <div className="pt-stack compact" data-session-page>
              <div className="pt-row">
                <h3>{t("Sessions")}</h3>
                {pager.controls(data?.page)}
              </div>
              {pager.search(t("Search sessions"))}
              {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
              {!data && !error && <p>{t("Loading…")}</p>}
              {data && !data.items.length && !pager.position && <p>{pager.filter ? t("No matching results") : t("No sessions yet")}</p>}
              {!!data?.items.length && (
                <div className="pt-stack compact" {...pager.results(t("Sessions"))}>
                  {data.items.map(item => (
                    <SessionRow key={item.id} client={client} project={project} item={item} current={item.id === thread?.id}
                      open={event => {
                        if (phone) rememberSession(event.currentTarget, event.detail === 0)
                        select(item)
                      }} />
                  ))}
                </div>
              )}
            </div>
            {!!files.length && (
              <div className="pt-stack compact">
                <h3>{t("Shared files")}</h3>
                {files.map(file => (
                  <button className="pt-nav" key={file.id} onClick={() => show({ kind: "file", file })}>
                    <FileTypeIcon kind={fileKindOf(file.name)} /><span>{file.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>
      )}
      {thread ? (
        <PiTranscriptActionsContext.Provider value={actions}>
          <Conversation key={thread.id} client={client} project={project} channel={channel} session={thread}
            tasks={mine.filter(item => item.threadId === thread.id)}
            work={phone ? work : null} close={() => select()} />
        </PiTranscriptActionsContext.Provider>
      ) : !phone && (
        <div className="pt-empty">
          <span className="pt-symbol"><MessageSquare size={20} /></span>
          <strong>{t("Shared conversations")}</strong>
          <p>{t("Choose a session to read its messages.")}</p>
        </div>
      )}
      {panel === "create" && (
        <Dialog title={t("New session")} close={close} busy={busy}>
          <form className="pt-stack" onSubmit={e => void create(e)}>
            <label className="pt-field">{t("Session title")}<input autoFocus value={title} disabled={busy} readOnly={uncertain}
              maxLength={120} required {...sharedInput(setTitle, setFailure)} /></label>
            <p>{t("Everyone with access to this project can read this conversation.")}</p>
            {failure && <Problem problem={failure} />}
            {uncertain && <p>{t("Retry will submit this request only if the server hasn’t already accepted it.")}</p>}
            {channel.disconnected && <small role="status">{t("Connection lost. Reconnecting to your team…")}</small>}
            <button type="submit" className="pt-action primary" disabled={!canCreate}>
              {uncertain ? t("Retry") : t("Create session")}
            </button>
          </form>
        </Dialog>
      )}
      {typeof panel === "object" && panel.kind === "file" && (
        <SnapshotDialog client={client} projectId={projectId} channel={channel} selected={panel}
          files={manifest} error={filesError} open={file => show({ kind: "file", file })} close={close} />
      )}
      {typeof panel === "object" && panel.kind === "ambiguous" && (() => {
        const current = panel.files.filter(item => files.some(file => file.id === item.id))
        return (
          <Dialog title={t("Shared files")} close={close}>
            <div className="pt-stack">
              {current.length > 0 ? (
                <>
                  {current.length > 1 && <p role="alert">{t("Multiple shared files match this name. Choose one below.")}</p>}
                  <small><bdi>{panel.name}</bdi></small>
                  <div className="pt-stack compact">
                    {current.map(file => (
                      <button key={file.id} type="button" className="pt-nav"
                        onClick={() => show({ kind: "file", file, line: panel.line, endLine: panel.endLine })}>
                        <FileTypeIcon kind={fileKindOf(file.name)} /><span>{file.name}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <p role="alert">{t("No matching files")}</p>
                  <small><bdi>{panel.name}</bdi></small>
                </>
              )}
            </div>
          </Dialog>
        )
      })()}
      {typeof panel === "object" && panel.kind === "missing" && (
        <Dialog title={t("Shared files")} close={close}>
          <div className="pt-stack">
            <p role="alert">{t("No matching files")}</p>
            <small><bdi>{panel.name}</bdi></small>
          </div>
        </Dialog>
      )}
      {panel === "usage" && canReadUsage && <Usage client={client} project={project} channel={channel} close={close} />}
      {panel === "work" && (
        <Dialog close={close} className="pt-tasks-dialog" title={<>
          {t("Tasks")}
          <small><bdi>{project.name}</bdi> · <bdi>{project.device}</bdi></small>
        </>}>
          <div className="pt-stack pt-task-panel">
            {taskError && <button className="pt-link" onClick={channel.refresh}>{taskError} · {t("Retry")}</button>}
            {count === undefined ? !taskError && <p>{t("Loading…")}</p>
              : !count ? <p>{inbox ? t("No reviews pending") : t("No pending tasks")}</p>
              : <Tasks client={client} channel={channel} project={project} summary={summary.data!}
                  startReviews={inbox}
                  open={session => { close(); select(session) }} />}
          </div>
        </Dialog>
      )}
    </main>
  )
}

// A file ID identifies immutable bytes. Hide the old body on invalidation,
// abort its read and require a new click before showing a same-name update.
function SnapshotDialog({ client, projectId, channel, selected, files, error, open, close }: {
  client: TeamClient; projectId: string; channel: Channel; selected: FilePreview
  files?: FileItem[]; error?: string; open: (file: FileItem) => void; close: () => void
}) {
  const place = useRef<FilePlace | null>(null)
  const current = files?.find(file => file.id === selected.file.id && file.name === selected.file.name)
  const preview = useTeamData(client, current ? client.resource("file", { projectId, fileId: current.id }) : undefined,
    channel.connection, { connection: channel.files })
  const content = () => {
    const issue = error || preview.error || (channel.disconnected && t("Connection lost. Reconnecting to your team…"))
    if (issue) return (
      <div className="pt-stack">
        <p role="alert">{issue}</p>
        <button type="button" className="pt-action" onClick={channel.retry}>{t("Retry")}</button>
      </div>
    )
    if (files && !current) {
      const updated = files.find(file => file.name === selected.file.name)
      if (!updated) return <p role="status">{t("This file is no longer shared.")}</p>
      return (
        <div className="pt-stack">
          <div className="pt-stack compact">
            <strong><bdi>{updated.name}</bdi></strong>
            <p role="status">{t("This file has changed since you opened it.")}</p>
          </div>
          <button type="button" className="pt-action primary" onClick={() => open(updated)}>
            {t("Open updated file")}
          </button>
        </div>
      )
    }
    if (!current || !preview.data) return <p role="status">{t("Loading…")}</p>
    if (preview.data.name !== current.name) return <p role="alert">{t("The team service returned invalid data. Try again.")}</p>
    return <Snapshot preview={selected} content={preview.data.content} place={place} />
  }
  return <Dialog title={current?.name ?? t("Shared files")} close={close}>{content()}</Dialog>
}

function Snapshot({ preview, content, place }: {
  preview: FilePreview; content: string; place: RefObject<FilePlace | null>
}) {
  const body = useRef<HTMLPreElement>(null)
  const mark = useRef<HTMLElement>(null)
  const { line, endLine, file: { id } } = preview
  useLayoutEffect(() => {
    const node = body.current
    if (!node) return
    // Rechecking a grant removes the old body. Retain just the position
    // within this dialog and restore it only for the same immutable file.
    if (place.current?.id === id) node.scrollTop = place.current.top
    else mark.current?.scrollIntoView({ block: "center" })
    return () => { place.current = { id, top: node.scrollTop } }
  }, [id, line, place])
  const rows = line ? content.split("\n") : []
  if (!line || line > rows.length) return <pre ref={body} className="pt-file">{content}</pre>
  const end = Math.min(rows.length, endLine || line)
  return (
    <pre ref={body} className="pt-file">
      {line > 1 && rows.slice(0, line - 1).join("\n") + "\n"}
      <mark ref={mark} data-pi-line={line}>{rows.slice(line - 1, end).join("\n")}</mark>
      {end < rows.length && "\n" + rows.slice(end).join("\n")}
    </pre>
  )
}
