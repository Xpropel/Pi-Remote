import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Check, Clock3, MessageSquare, Plus, X } from "lucide-react"
import { t } from "@/i18n/index"
import { newCid } from "@/relay/protocol"
import { FileTypeIcon } from "@/components/kit"
import { fileKindOf } from "@/components/kit/diff/shared"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "@/components/pi/conversation/actions"
import { parseFileTarget } from "@/shell/filePreview"
import { describe, has, type Granted, type Overview, type Pending, type SessionPage, type SessionRef, type TaskPage, type TaskSummary, type TeamClient } from "./api"
import { Dialog } from "./controls"
import { taskNames } from "./labels"
import { Conversation } from "./Conversation"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type FileItem = Overview["files"][number]
type FilePreview = { kind: "file"; file: string; line?: number; endLine?: number }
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
  client: TeamClient; project: Granted; channel: Channel; phone: boolean
  thread?: SessionRef; select: (session?: SessionRef) => void
}

// A keyset page can disappear when the last item is approved or removed.
// Keep its source page as a fallback. Legacy services only support "before".
function usePager(legacy = false) {
  const [pages, setPages] = useState<string[]>([])
  const query = pages.at(-1) ?? ""
  const visit = (next: string) => setPages(old => [...(legacy ? old : old.slice(-1)), next])
  const back = () => setPages(old => old.slice(0, -1))
  return {
    query, back, reset: () => setPages([]),
    controls: (page?: { next?: number | string | null; previous?: number | string | null }) => (
      <>
        {legacy && query && <button className="pt-link" onClick={back}>{t("Newer")}</button>}
        {!legacy && page?.previous && <button className="pt-link" onClick={() => visit("?after=" + page.previous)}>{t("Newer")}</button>}
        {page?.next && <button className="pt-link" onClick={() => visit("?before=" + page.next)}>{t("Older")}</button>}
      </>
    ),
  }
}

export function ProjectView({ client, project, channel, phone, thread, select }: Props) {
  const path = "projects/" + project.id
  const submit = useViewAction(client)
  const compact = client.capabilities.pagedProjects
  const pager = usePager()
  const legacy = useTeamData<Overview>(client, compact ? "" : path, channel.sessions + channel.tasks, snapshot => {
    const visible = new Set(snapshot.threads.map(item => "sessions/" + item.id))
    client.drafts.prune((id, target) => id !== project.id || visible.has(target))
  })
  const page = useTeamData<SessionPage>(client, compact ? path + "/sessions" + pager.query : "", channel.sessions, snapshot => {
    if (pager.query && !snapshot.threads.length) pager.back()
  })
  const summary = useTeamData<TaskSummary>(client, compact ? path + "/tasks" : "", channel.tasks)
  const { data, error } = compact ? page : legacy
  const taskError = compact ? summary.error : legacy.error
  const [panel, show] = useState<"create" | "work" | FilePanel>()
  const [title, setTitle] = useState("")
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const preview = useTeamData<{ name: string; content: string }>(
    client,
    typeof panel === "object" && panel.kind === "file" ? path + "/files/" + panel.file : "",
    channel.connection,
  )
  // A model cannot supply a path to the host. Only a name or relative path whose
  // basename uniquely matches this project's current snapshot list resolves to a
  // server-issued file ID; traversal and absolute paths are always rejected.
  const actions = useMemo<PiTranscriptActions>(() => {
    const byExact = new Map<string, FileItem[]>()
    const byBase = new Map<string, FileItem[]>()
    const byBaseLower = new Map<string, FileItem[]>()
    for (const file of data?.files ?? []) {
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
        if (match.kind === "match") show({ kind: "file", file: match.file.id, line: ref.line, endLine: ref.endLine })
        else if (match.kind === "ambiguous") show({ kind: "ambiguous", name: ref.path, files: match.files, line: ref.line, endLine: ref.endLine })
        else show({ kind: "missing", name: ref.path })
      },
    }
  }, [data?.files])
  const mine = summary.data?.pending ?? legacy.data?.pending.filter(item => item.own) ?? []
  const count = summary.data?.pendingTotal ?? legacy.data?.pendingTotal ?? legacy.data?.pending.length
  // An uncertain response leaves the request attached to this dialog.
  // Submitting an unchanged title retries the original creation.
  const creation = useRef<{ path: string; title: string; request: string } | null>(null)
  const close = () => { creation.current = null; show(undefined); setTitle(""); setFailure("") }
  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() || busy) return
    setBusy(true)
    try {
      const name = title.trim()
      if (creation.current?.path !== path || creation.current.title !== name) {
        creation.current = { path, title: name, request: newCid() }
      }
      const body = client.forProject(project, { title: name, request: creation.current.request })
      const item = await submit<SessionRef>(path + "/sessions", body)
      close()
      pager.reset()
      channel.changed(project.id, "sessions")
      select(item)
    } catch (err) { setFailure(describe(err)) }
    finally { setBusy(false) }
  }
  const work = (
    <button type="button" className="pt-link" onClick={() => show("work")}>
      <Clock3 size={16} />{t("Tasks")} <span className="pt-count">{count ?? "…"}</span>
    </button>
  )
  return (
    <main className="pt-project">
      {(!phone || !thread) && (
        <aside className="pt-scroll pt-side">
          <div className="pt-stack">
            <div className="pt-row">
              <div className="pt-identity"><strong>{project.name}</strong><small>{project.device} · {project.online ? t("Online") : t("Offline")}</small></div>
              {work}
            </div>
            {has(project.bits, "launch") && (
              <button className="pt-action primary" onClick={() => show("create")}><Plus size={17} />{t("New session")}</button>
            )}
            <div className="pt-stack compact" data-session-page>
              <div className="pt-row">
                <h3>{t("Sessions")}</h3>
                {pager.controls(data)}
              </div>
              {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
              {!data && !error && <p>{t("Loading…")}</p>}
              {data && !data.threads.length && !pager.query && <p>{t("No sessions yet")}</p>}
              {data?.threads.map(item => (
                <button className="pt-nav" key={item.id} aria-current={item.id === thread?.id} onClick={() => select(item)}>
                  <MessageSquare size={15} /><span>{item.title}</span>
                </button>
              ))}
            </div>
            {!!data?.files.length && (
              <div className="pt-stack compact">
                <h3>{t("Shared files")}</h3>
                {data.files.map(file => (
                  <button className="pt-nav" key={file.id} onClick={() => show({ kind: "file", file: file.id })}>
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
            tasks={mine.filter(item => item.thread === thread.id)}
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
            <label className="pt-field">{t("Session title")}<input autoFocus value={title} disabled={busy} maxLength={120} required onChange={e => setTitle(e.target.value)} /></label>
            <p>{t("Everyone with access to this project can read this conversation.")}</p>
            {failure && <p className="pt-error" role="alert">{failure}</p>}
            <button type="submit" className="pt-action primary" disabled={!title.trim() || busy}>{t("Create session")}</button>
          </form>
        </Dialog>
      )}
      {typeof panel === "object" && panel.kind === "file" && (
        <Dialog title={preview.data?.name || t("Shared files")} close={close}>
          {preview.error && <p role="alert">{preview.error}</p>}
          {preview.data && <Snapshot preview={panel} content={preview.data.content} />}
        </Dialog>
      )}
      {typeof panel === "object" && panel.kind === "ambiguous" && (() => {
        const current = panel.files.filter(item => data?.files.some(file => file.id === item.id))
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
                        onClick={() => show({ kind: "file", file: file.id, line: panel.line, endLine: panel.endLine })}>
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
      {panel === "work" && (
        <Dialog title={t("Tasks")} close={close}>
          <div className="pt-stack">
            {taskError && <button className="pt-link" onClick={channel.refresh}>{taskError} · {t("Retry")}</button>}
            {count === undefined ? !taskError && <p>{t("Loading…")}</p>
              : !count ? <p>{t("No pending tasks")}</p>
              : <Tasks client={client} channel={channel} project={project.id} legacy={legacy.data} summary={summary.data} />}
          </div>
        </Dialog>
      )}
    </main>
  )
}

type TaskProps = { client: TeamClient; channel: Channel; project: string }
type Section = "active" | "reviews" | "history"
const active = (item: Pending) => ["queued", "approval", "running"].includes(item.state)

function Tasks({ legacy, summary, ...props }: TaskProps & { legacy?: Overview; summary?: TaskSummary }) {
  const section = (name: Section) => {
    const items = legacy?.pending.filter(item => {
      if (name === "reviews") return !item.own
      return item.own && active(item) === (name === "active")
    })
    const page = name === "active" ? undefined : legacy?.[name]
    const total = (name === "active" ? summary?.pending.length : summary?.[name].total) ?? page?.total ?? items?.length
    const first = items && total ? { items, total, next: page?.next ?? null } : undefined
    return total ? <TaskSection {...props} section={name} first={first} total={total} /> : null
  }
  return <>{section("active")}{section("reviews")}{section("history")}</>
}

function TaskSection({ client, channel, project, section, first, total }: TaskProps & {
  section: Section; first?: TaskPage; total: number
}) {
  const pager = usePager(!!first)
  const heading = useRef<HTMLDivElement>(null)
  const page = useTeamData<TaskPage>(
    client, first && !pager.query ? "" : "projects/" + project + "/" + section + pager.query, channel.tasks,
    result => { if (pager.query && !result.items.length) pager.back() },
  )
  const data = pager.query || !first ? page.data : first
  const lastQuery = useRef(pager.query)
  useLayoutEffect(() => {
    if (pager.query !== lastQuery.current) heading.current?.scrollIntoView({ block: "start" })
    lastQuery.current = pager.query
  }, [pager.query])
  const title = section === "active" ? t("My active tasks") : section === "reviews" ? t("Review requests") : t("Task history")
  return (
    <section className="pt-stack" data-task-section={section}>
      <div ref={heading} className="pt-row pt-task-head">
        <h3>{title} · {total}</h3>
        {pager.controls(data)}
      </div>
      {page.error && <button className="pt-link" onClick={channel.refresh}>{page.error} · {t("Retry")}</button>}
      {!data && !page.error && <p>{t("Loading…")}</p>}
      {data?.items.map(item => (
        <Task key={item.id} item={item} client={client} refresh={() => channel.changed(project, "tasks")} />
      ))}
    </section>
  )
}

function Task({ item, client, refresh }: { item: Pending; client: TeamClient; refresh: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const decide = async (action: string) => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      // A job can undergo each decision only once. Its random ID and the
      // action remain stable even after changing pages or reopening Tasks.
      const request = client.capabilities.decisionRequests ? item.id + "_" + action : undefined
      await client.call("jobs/" + item.id, { action, request })
      refresh()
    } catch (err) { setError(describe(err)) }
    finally { setBusy(false) }
  }
  const pending = active(item)
  return (
    <div className="pt-task pt-stack compact">
      <strong><bdi>{item.title}</bdi> · <bdi>{item.author}</bdi></strong>
      <small>{taskNames[item.state]} {item.due && <>· {new Date(item.due).toLocaleString()}</>}</small>
      <p>{item.prompt}</p>
      {error && <p className="pt-error" role="alert">{error}</p>}
      <div className="pt-row">
        {item.own ? (
          <button className="pt-link" disabled={busy} onClick={() => void decide(pending ? "cancel" : "dismiss")}>{pending ? t("Cancel") : t("Dismiss")}</button>
        ) : (
          <>
            <button className="pt-action" disabled={busy} onClick={() => void decide("reject")}><X size={16} />{t("Reject")}</button>
            <button className="pt-action primary" disabled={busy} onClick={() => void decide("approve")}><Check size={16} />{t("Approve")}</button>
          </>
        )}
      </div>
    </div>
  )
}


function Snapshot({ preview, content }: { preview: FilePreview; content: string }) {
  const mark = useRef<HTMLElement>(null)
  const { line, endLine } = preview
  useEffect(() => { mark.current?.scrollIntoView({ block: "center" }) }, [line, content])
  const rows = line ? content.split("\n") : []
  if (!line || line > rows.length) return <pre className="pt-file">{content}</pre>
  const end = Math.min(rows.length, endLine || line)
  return (
    <pre className="pt-file">
      {line > 1 && rows.slice(0, line - 1).join("\n") + "\n"}
      <mark ref={mark} data-pi-line={line}>{rows.slice(line - 1, end).join("\n")}</mark>
      {end < rows.length && "\n" + rows.slice(end).join("\n")}
    </pre>
  )
}
