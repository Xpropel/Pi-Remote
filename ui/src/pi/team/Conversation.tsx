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

type Msg = History["messages"][number]
type Paging = { previous: Msg[]; bridged: Msg[]; gap: boolean; hasEarlier?: boolean }
const PROMPT_BYTES = 32 * 1024
const encoder = new TextEncoder()

function mergeMessages(a: Msg[], b: Msg[]): Msg[] {
  if (!a.length) return b
  if (!b.length) return a
  const map = new Map<number, Msg>()
  for (const m of a) map.set(m.seq, m)
  for (const m of b) map.set(m.seq, m)
  return [...map.values()].sort((x, y) => x.seq - y.seq)
}

function reconcilePaging(state: Paging, prior: History, data: History, following: boolean): Paging {
  if (prior === data) return state
  if (!data.more) return state.previous.length || state.bridged.length || state.gap || state.hasEarlier !== false
    ? { previous: [], bridged: [], gap: false, hasEarlier: false } : state
  const newFirst = data.messages[0]?.seq
  if (newFirst === undefined) return state
  if (!state.gap) {
    const priorLast = prior.messages.at(-1)?.seq
    if (priorLast === undefined) return state
    if (newFirst <= priorLast) {
      const moved = prior.messages.filter(m => m.seq < newFirst)
      return moved.length ? { ...state, previous: mergeMessages(state.previous, moved) } : state
    }
    if (!state.previous.length && following) {
      return { previous: [], bridged: [], gap: false, hasEarlier: undefined }
    }
    return {
      previous: mergeMessages(state.previous, prior.messages),
      bridged: [],
      gap: true,
      hasEarlier: state.hasEarlier ?? prior.more,
    }
  }
  const prevLast = state.previous.at(-1)?.seq
  if (prevLast === undefined) return { ...state, bridged: [], gap: false }
  if (newFirst <= prevLast) return { ...state, bridged: [], gap: false }
  const tail = mergeMessages(state.bridged, prior.messages)
  const tailLast = tail.at(-1)?.seq
  if (tailLast !== undefined && newFirst <= tailLast) {
    return { ...state, bridged: tail.filter(m => m.seq < newFirst) }
  }
  return state.bridged.length ? { ...state, bridged: [] } : state
}

function Transcript({ client, path, data, channel }: { client: TeamClient; path: string; data: History; channel: Channel }) {
  const [paging, setPaging] = useState<Paging>({ previous: [], bridged: [], gap: false })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const list = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const last = useRef(data)
  const top = useRef<number | null>(null)
  const stream = data.running && channel.stream?.id === data.running ? channel.stream : undefined
  const delta = stream?.text ?? ""
  const interrupted = Boolean(stream?.interrupted)
  // Reconcile tail updates without silently dropping messages when >=40 arrive.
  useEffect(() => {
    const prior = last.current
    last.current = data
    if (prior === data) return
    setPaging(old => reconcilePaging(old, prior, data, follow.current))
  }, [data])
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (top.current != null) {
      el.scrollTop = el.scrollHeight - top.current
      top.current = null
    } else if (follow.current) el.scrollTop = el.scrollHeight
  }, [paging, data, delta])
  const earlier = async () => {
    const first = paging.previous[0] || data.messages[0]
    if (loading || !first) return
    setLoading(true)
    try {
      const page = await client.call<History>(path + "?before=" + first.seq)
      const el = list.current
      if (el) top.current = el.scrollHeight - el.scrollTop
      setPaging(old => {
        const latest = last.current
        const latestFirst = latest.messages[0]?.seq
        const gapOpened = !old.previous.length && latest.more && latestFirst !== undefined && first.seq < latestFirst
        return {
          ...old,
          previous: mergeMessages(page.messages, old.previous),
          gap: old.gap || gapOpened,
          hasEarlier: page.more,
        }
      })
      setError("")
    } catch (err) { setError(describe(err)) }
    finally { setLoading(false) }
  }
  const loadGap = async () => {
    const before = (paging.bridged[0] ?? data.messages[0])?.seq
    if (loading || before === undefined) return
    setLoading(true)
    try {
      const page = await client.call<History>(path + "?before=" + before)
      const el = list.current
      if (el) top.current = el.scrollHeight - el.scrollTop
      setPaging(old => {
        if (!old.gap) return old
        const prevLast = old.previous.at(-1)?.seq
        const currentGapBefore = (old.bridged[0] ?? last.current.messages[0])?.seq
        if (prevLast === undefined || currentGapBefore === undefined) return { ...old, bridged: [], gap: false }
        const nextFirst = page.messages[0]?.seq
        const reached = !page.more || nextFirst === undefined || nextFirst <= prevLast
        if (before !== currentGapBefore) {
          if (before < currentGapBefore && reached && page.messages.length) {
            return { ...old, previous: mergeMessages(old.previous, page.messages) }
          }
          return old
        }
        if (reached) {
          return {
            previous: mergeMessages(mergeMessages(old.previous, page.messages), old.bridged),
            bridged: [],
            gap: false,
            hasEarlier: old.hasEarlier,
          }
        }
        return { ...old, bridged: mergeMessages(page.messages, old.bridged) }
      })
      setError("")
    } catch (err) { setError(describe(err)) }
    finally { setLoading(false) }
  }
  const tailRows = paging.gap ? mergeMessages(paging.bridged, data.messages) : []
  const rows = paging.gap ? paging.previous : mergeMessages(paging.previous, data.messages)
  const renderRow = (item: Msg) => (
    <article key={item.seq} data-sender={item.role}>
      <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
      {item.role === "user" ? <PiUserTurn item={{ kind: "user", key: String(item.seq), text: item.body, images: [] }} />
        : <PiProse markdown={item.body} />}
    </article>
  )
  return (
    <div ref={list} className="pt-scroll pt-transcript" onScroll={event => {
      const el = event.currentTarget
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56
    }}>
      <div className="pt-thread">
        {(paging.hasEarlier ?? data.more) && <button className="pt-link" onClick={() => void earlier()} disabled={loading}>{t("Earlier messages")}</button>}
        {error && <p className="pt-error" role="alert">{error}</p>}
        {!rows.length && !tailRows.length && <div className="pt-empty">{t("Everyone with access to this project can read this conversation.")}</div>}
        {rows.map(renderRow)}
        {paging.gap && (
          <div className="pt-gap" role="status">
            <small>{t("Earlier messages haven't loaded yet")}</small>
            <button type="button" className="pt-link" onClick={() => void loadGap()} disabled={loading}>
              {loading ? t("Loading earlier messages…") : t("Load")}
            </button>
          </div>
        )}
        {tailRows.map(renderRow)}
        {data.running && (
          <article data-sender="assistant" data-reconnecting={channel.disconnected || undefined} data-interrupted={interrupted || undefined}>
            <small>Pi · {channel.disconnected ? t("Reconnecting…") : interrupted ? t("Running") + " · …" : t("Running")}</small>
            <PiProse markdown={delta} streaming />
          </article>
        )}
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
    const trimmed = message.trim()
    if (drafts.get(path).busy || !trimmed) return
    if (encoder.encode(trimmed).byteLength > PROMPT_BYTES) {
      setError(t("Enter a message of up to 32 KB."))
      return
    }
    const date = scheduled ? new Date(due).getTime() : undefined
    if (scheduled && (!date || (date <= Date.now() && !draft.request))) { setError(t("Choose a time in the future.")); return }
    const request = draft.request || newCid()
    drafts.put(project.id, path, { ...draft, busy: true, request })
    setError("")
    try {
      await client.call(path + "/messages", { message: trimmed, due: date, request })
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
