import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react"
import { ArrowUp, Clock3, Trash2 } from "lucide-react"
import { PiProse, PiUserTurn } from "@/components/pi/conversation"
import { t } from "@/i18n/index"
import { newCid } from "@/relay/protocol"
import { describe, has, type Granted, type History, type Pending, type TeamClient } from "./api"
import { Dialog, KeyField } from "./controls"
import { taskNames } from "./labels"
import { useTeamData, type Channel } from "./useTeam"

type Props = {
  client: TeamClient; project: Granted; channel: Channel; session: { id: string; title: string }
  tasks: Pending[]; work: ReactNode; close: () => void
}
export function Conversation({ client, project, channel, session, tasks, work, close }: Props) {
  const path = "sessions/" + session.id
  const { data, error } = useTeamData<History>(client, path, channel.revision)
  const [confirm, setConfirm] = useState(false)
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState("")
  const remove = async (event: FormEvent) => {
    event.preventDefault()
    if (!proof.trim() || busy) return
    setBusy(true)
    try {
      await client.call(path, { proof: proof.trim() }, "DELETE")
      channel.refresh()
      close()
    } catch (err) { setFailure(describe(err)); setProof(""); setBusy(false) }
  }
  return (
    <section className="pt-conversation">
      <div className="pt-row pt-chat-title">
        <div className="pt-identity">
          <strong>{session.title}</strong>
          <small>{project.device} · {project.name}</small>
        </div>
        {work}
        {has(project.bits, "delete") && (
          <button className="pt-icon" aria-label={t("Delete session")} onClick={() => setConfirm(true)}><Trash2 size={17} /></button>
        )}
      </div>
      {error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>
        : data ? <Transcript client={client} path={path} data={data} channel={channel} /> : <div />}
      {has(project.bits, "prompt") ? (
        <Composer client={client} project={project} path={path} tasks={tasks} refresh={channel.refresh} />
      ) : <div className="pt-readonly">{t("Read only. Ask an administrator for permission to send messages.")}</div>}
      {confirm && (
        <Dialog title={t("Delete session")} busy={busy} close={() => { setConfirm(false); setProof(""); setFailure("") }}>
          <form className="pt-stack" onSubmit={e => void remove(e)}>
            <strong>{session.title}</strong>
            <p>{t("This removes the shared history and pending tasks for everyone in this project.")}</p>
            <KeyField label={t("Your member key")} value={proof} onChange={setProof} />
            {failure && <p className="pt-error" role="alert">{failure}</p>}
            <button className="pt-action destructive" type="submit" disabled={busy || !proof.trim()}>{t("Delete session")}</button>
          </form>
        </Dialog>
      )}
    </section>
  )
}

function Transcript({ client, path, data, channel }: { client: TeamClient; path: string; data: History; channel: Channel }) {
  const [previous, setPrevious] = useState<History["messages"]>([])
  const [hasEarlier, setEarlier] = useState<boolean>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const list = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const last = useRef(data)
  const top = useRef<number | null>(null)
  const delta = data.running && channel.stream?.id === data.running ? channel.stream.text : ""
  // A live tail may advance while the user reads an earlier page.
  useEffect(() => {
    const prior = last.current
    last.current = data
    if (prior === data || !data.more) return
    const first = data.messages[0]?.seq
    const moved = prior.messages.filter(m => m.seq < first)
    if (moved.length) setPrevious(old => [...old, ...moved])
  }, [data])
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (top.current != null) {
      el.scrollTop = el.scrollHeight - top.current
      top.current = null
    } else if (follow.current) el.scrollTop = el.scrollHeight
  }, [previous, data, delta])
  const earlier = async () => {
    const first = previous[0] || data.messages[0]
    if (loading || !first) return
    setLoading(true)
    try {
      const page = await client.call<History>(path + "?before=" + first.seq)
      const el = list.current
      if (el) top.current = el.scrollHeight - el.scrollTop
      setPrevious(old => [...page.messages, ...old])
      setEarlier(page.more)
      setError("")
    } catch (err) { setError(describe(err)) }
    finally { setLoading(false) }
  }
  const rows = [...previous, ...data.messages]
  return (
    <div ref={list} className="pt-scroll pt-transcript" onScroll={event => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56
    }}>
      <div className="pt-thread">
        {(hasEarlier ?? data.more) && <button className="pt-link" onClick={() => void earlier()} disabled={loading}>{t("Earlier messages")}</button>}
        {error && <p className="pt-error" role="alert">{error}</p>}
        {!rows.length && <div className="pt-empty">{t("Everyone with access to this project can read this conversation.")}</div>}
        {rows.map(item => (
          <article key={item.seq} data-sender={item.role}>
            <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
            {item.role === "user" ? <PiUserTurn item={{ kind: "user", key: String(item.seq), text: item.body, images: [] }} />
              : <PiProse markdown={item.body} />}
          </article>
        ))}
        {data.running && <article data-sender="assistant"><small>Pi · {t("Running")}</small><PiProse markdown={delta} streaming /></article>}
      </div>
    </div>
  )
}

function Composer({ client, path, project, tasks, refresh }: {
  client: TeamClient; path: string; project: Granted; tasks: Pending[]; refresh: () => void
}) {
  const { drafts } = client
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(path))
  const { message, scheduled, due, busy } = draft
  const [error, setError] = useState("")
  const input = useRef<HTMLTextAreaElement>(null)
  const change = (patch: Partial<typeof draft>) => {
    setError("")
    drafts.put(project.id, path, { ...draft, ...patch, request: undefined })
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (drafts.get(path).busy || !message.trim()) return
    const date = scheduled ? new Date(due).getTime() : undefined
    if (scheduled && (!date || (date <= Date.now() && !draft.request))) { setError(t("Choose a time in the future.")); return }
    const request = draft.request || newCid()
    drafts.put(project.id, path, { ...draft, busy: true, request })
    setError("")
    try {
      await client.call(path + "/messages", { message, due: date, request })
      drafts.settle(path, request, true)
      refresh()
      if (input.current) input.current.style.height = ""
    } catch (err) {
      drafts.settle(path, request, false)
      setError(describe(err))
    }
  }
  return (
    <form className="pt-compose" onSubmit={e => void submit(e)}>
      <div className="pt-compose-hints">
        {!project.online && <small>{t("Device offline. Messages will wait in the queue.")}</small>}
        {project.approval && <small>{t("Another member must approve each message.")}</small>}
        {tasks.length > 0 && <small role="status">{taskNames[tasks[0].state]} · {t("Tasks")} {tasks.length}</small>}
        {error && <p className="pt-error" role="alert">{error}</p>}
      </div>
      <div className="pt-compose-box">
        {scheduled && (
          <label className="pt-field">{t("Send at local time")}
            <input type="datetime-local" required value={due} disabled={busy} onChange={e => change({ due: e.target.value })} />
          </label>
        )}
        <div className="pt-compose-row">
          {has(project.bits, "schedule") && (
            <button type="button" className="pt-icon" aria-pressed={scheduled} aria-label={t("Schedule message")}
              onClick={() => change({ scheduled: !scheduled })} disabled={busy}><Clock3 size={18} /></button>
          )}
          <textarea rows={1} ref={input} aria-label={t("Message")} placeholder={t("Message Pi")} readOnly={busy} value={message}
            onChange={e => {
              change({ message: e.target.value })
              e.target.style.height = "auto"
              e.target.style.height = e.target.scrollHeight + "px"
            }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(pointer:fine)").matches) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }} />
          <button className="pt-send" type="submit" aria-label={scheduled ? t("Schedule") : t("Send")} disabled={busy || !message.trim()}>
            <ArrowUp size={19} strokeWidth={2.4} />
          </button>
        </div>
      </div>
    </form>
  )
}
