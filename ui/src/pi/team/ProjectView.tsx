import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Check, Clock3, MessageSquare, Plus, X } from "lucide-react"
import { t } from "@/i18n/index"
import { FileTypeIcon } from "@/components/kit"
import { fileKindOf } from "@/components/kit/diff/shared"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "@/components/pi/conversation/actions"
import { parseFileTarget } from "@/shell/filePreview"
import { describe, has, type Granted, type Overview, type Pending, type TeamClient } from "./api"
import { Dialog } from "./controls"
import { taskNames } from "./labels"
import { Conversation } from "./Conversation"
import { useTeamData, type Channel } from "./useTeam"

type FilePreview = { file: string; line?: number; endLine?: number }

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
  const [panel, show] = useState<"create" | "work" | FilePreview>()
  const [title, setTitle] = useState("")
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const preview = useTeamData<{ name: string; content: string }>(client, typeof panel === "object" ? path + "/files/" + panel.file : "", channel.policy)
  // A model cannot supply a path to the host. Only a name from this
  // project's current snapshot list can resolve to a server-issued file ID.
  const actions = useMemo<PiTranscriptActions>(() => {
    const files = new Map(data?.files.map(file => [file.name, file.id]))
    const fileId = (path: string) => files.get(path.replace(/^\.[/\\]/, "").normalize("NFC"))
    return {
      canOpenFile: name => !!fileId(name),
      openFile: target => {
        const ref = parseFileTarget(target)
        const file = ref && fileId(ref.path)
        if (file && ref) show({ file, line: ref.line, endLine: ref.endLine })
      },
    }
  }, [data?.files])
  const selected = data?.threads.find(item => item.id === thread)
  const count = data?.pending.length || 0
  const close = () => { show(undefined); setTitle(""); setFailure("") }
  useEffect(() => {
    if (data && generation === channel.revision && thread && !selected) select("")
  }, [data, thread, selected, select, generation, channel.revision])
  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!title.trim() || busy) return
    setBusy(true)
    try {
      const item = await client.call<{ id: string }>(path + "/sessions", { title: title.trim() })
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
                  <button className="pt-nav" key={file.id} onClick={() => show({ file: file.id })}>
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
            <label className="pt-field">{t("Session title")}<input autoFocus value={title} maxLength={120} required onChange={e => setTitle(e.target.value)} /></label>
            <p>{t("Everyone with access to this project can read this conversation.")}</p>
            {failure && <p className="pt-error" role="alert">{failure}</p>}
            <button type="submit" className="pt-action primary" disabled={!title.trim() || busy}>{t("Create session")}</button>
          </form>
        </Dialog>
      )}
      {typeof panel === "object" && (
        <Dialog title={preview.data?.name || t("Shared files")} close={close}>
          {preview.error && <p role="alert">{preview.error}</p>}
          {preview.data && <Snapshot preview={panel} content={preview.data.content} />}
        </Dialog>
      )}
      {panel === "work" && (
        <Dialog title={t("Tasks")} close={close}>
          <div className="pt-stack">
            {!count && <p>{t("No pending tasks")}</p>}
            {data?.pending.map(item => <Task key={item.id} item={item} client={client} refresh={channel.refresh} />)}
          </div>
        </Dialog>
      )}
    </main>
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
  const pending = ["queued","approval","running"].includes(item.state)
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
