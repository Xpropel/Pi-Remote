import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Check, Clock3, MessageSquare, Plus, X } from "lucide-react"
import { t } from "@/i18n/index"
import { newCid } from "@/relay/protocol"
import { FileTypeIcon } from "@/components/kit"
import { fileKindOf } from "@/components/kit/diff/shared"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "@/components/pi/conversation/actions"
import { parseFileTarget } from "@/shell/filePreview"
import { describe, has, type Granted, type Overview, type Pending, type TaskPage, type TeamClient } from "./api"
import { Dialog } from "./controls"
import { taskNames } from "./labels"
import { Conversation } from "./Conversation"
import { useTeamData, type Channel } from "./useTeam"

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
  thread: string; select: (id: string) => void
}
export function ProjectView({ client, project, channel, phone, thread, select }: Props) {
  const path = "projects/" + project.id
  const { data, error, generation } = useTeamData<Overview>(client, path, channel.revision, snapshot => {
    const visible = new Set(snapshot.threads.map(item => "sessions/" + item.id))
    client.drafts.prune((id, target) => id !== project.id || visible.has(target))
  })
  const [panel, show] = useState<"create" | "work" | FilePanel>()
  const [title, setTitle] = useState("")
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const preview = useTeamData<{ name: string; content: string }>(
    client,
    typeof panel === "object" && panel.kind === "file" ? path + "/files/" + panel.file : "",
    channel.policy,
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
  const selected = data?.threads.find(item => item.id === thread)
  const count = data?.pendingTotal ?? data?.pending.length ?? 0
  // An uncertain response leaves the request attached to this dialog.
  // Submitting an unchanged title retries the original creation.
  const creation = useRef<{ path: string; title: string; request: string } | null>(null)
  const close = () => { creation.current = null; show(undefined); setTitle(""); setFailure("") }
  useEffect(() => {
    if (data && generation === channel.revision && thread && !selected) select("")
  }, [data, thread, selected, select, generation, channel.revision])
  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() || busy) return
    setBusy(true)
    try {
      const name = title.trim()
      if (creation.current?.path !== path || creation.current.title !== name) {
        creation.current = { path, title: name, request: newCid() }
      }
      const item = await client.call<{ id: string }>(path + "/sessions", { title: name, request: creation.current.request })
      close()
      channel.refresh()
      select(item.id)
    } catch (err) { setFailure(describe(err)) }
    finally { setBusy(false) }
  }
  const work = (
    <button type="button" className="pt-link" onClick={() => show("work")}>
      <Clock3 size={16} />{t("Tasks")} <span className="pt-count">{count}</span>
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
            <div className="pt-stack compact">
              <h3>{t("Sessions")}</h3>
              {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
              {!data?.threads.length && <p>{t("No sessions yet")}</p>}
              {data?.threads.map(item => (
                <button className="pt-nav" key={item.id} aria-current={item.id === thread} onClick={() => select(item.id)}>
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
      {selected ? (
        <PiTranscriptActionsContext.Provider value={actions}>
          <Conversation key={selected.id} client={client} project={project} channel={channel} session={selected}
            tasks={data?.pending.filter(item => item.own && item.thread === selected.id) || []}
            work={phone ? work : null} close={() => select("")} />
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
            {error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>
              : !data ? <p>{t("Loading…")}</p>
              : !count ? <p>{t("No pending tasks")}</p>
              : <Tasks client={client} channel={channel} path={path} data={data} />}
          </div>
        </Dialog>
      )}
    </main>
  )
}

type TaskProps = { client: TeamClient; channel: Channel; path: string; data: Overview }
const active = (item: Pending) => ["queued", "approval", "running"].includes(item.state)

function Tasks(props: TaskProps) {
  const { data, client, channel } = props
  const mine = data.pending.filter(item => item.own && active(item))
  return (
    <>
      {mine.length > 0 && <>
        <h3>{t("My active tasks")} · {mine.length}</h3>
        {mine.map(item => <Task key={item.id} item={item} client={client} refresh={channel.refresh} />)}
      </>}
      <TaskSection {...props} section="reviews" />
      <TaskSection {...props} section="history" />
    </>
  )
}

function TaskSection({ client, channel, path, data, section }: TaskProps & { section: "reviews" | "history" }) {
  const [cursors, setCursors] = useState<number[]>([])
  const heading = useRef<HTMLDivElement>(null)
  const before = cursors.at(-1)
  const page = useTeamData<TaskPage>(client, before ? `${path}/${section}?before=${before}` : "", channel.revision)
  const first = data.pending.filter(item => section === "reviews" ? !item.own : item.own && !active(item))
  const total = data[section]?.total ?? first.length
  const rows = before ? page.data?.items : first
  const next = before ? page.data?.next : data[section]?.next
  const lastBefore = useRef(before)
  useLayoutEffect(() => {
    if (before !== lastBefore.current) heading.current?.scrollIntoView({ block: "start" })
    lastBefore.current = before
  }, [before])
  useEffect(() => {
    if (before && (total === 0 || (page.data && !page.data.items.length))) {
      setCursors(prev => total ? prev.slice(0, -1) : [])
    }
  }, [before, page.data, total])
  if (!total) return null
  return (
    <section className="pt-stack" data-task-section={section}>
      <div ref={heading} className="pt-row pt-task-head">
        <h3>{section === "reviews" ? t("Review requests") : t("Task history")} · {total}</h3>
        {before && <button className="pt-link" onClick={() => setCursors(prev => prev.slice(0, -1))}>{t("Newer")}</button>}
        {next && <button className="pt-link" onClick={() => setCursors(prev => [...prev, next])}>{t("Older")}</button>}
      </div>
      {page.error && <button className="pt-link" onClick={channel.refresh}>{page.error} · {t("Retry")}</button>}
      {!rows && !page.error && <p>{t("Loading…")}</p>}
      {rows?.map(item => <Task key={item.id} item={item} client={client} refresh={channel.refresh} />)}
    </section>
  )
}

function Task({ item, client, refresh }: { item: Pending; client: TeamClient; refresh: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const decide = async (action: string) => {
    if (busy) return
    setBusy(true)
    try {
      await client.call("jobs/" + item.id, { action })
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
