import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react"
import { ArrowUp, Clock3, Trash2 } from "lucide-react"
import { PiUserTurn } from "@/components/pi/conversation/PiTurnParts"
import { t } from "@/i18n/index"
import { limits } from "./generated/models"
import { localScheduleTimes, utcOffset } from "@/relay/schedule"
import { problemOf, type TeamProblem, has, type CurrentProject, type History, type TaskStatus, type TeamClient } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { taskNames } from "./labels"
import { TeamReply } from "./TeamReply"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Props = {
  client: TeamClient; project: CurrentProject; channel: Channel; session: { id: string; title: string }
  tasks: TaskStatus[]; work: ReactNode; close: () => void
}
export function Conversation({ client, project, channel, session, tasks, work, close }: Props) {
  const path = session.id
  const submit = useViewAction(client)
  const deletion = useRef<string | undefined>(undefined)
  const { data, error } = useTeamData(client, channel.threadReady ? client.transcript(session.id, project.id) : undefined,
    channel.messages, {
      observe: channel.observeMessages,
      onMissing: () => {
        client.drafts.prune((_project, target) => target !== path)
        close()
      },
    })
  const [confirm, setConfirm] = useState(false)
  const [proof, setProof] = useState("")
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<TeamProblem>()
  const remove = async (event: FormEvent) => {
    event.preventDefault()
    if ((client.requireAdminProof && !proof.trim()) || busy) return
    setBusy(true)
    try {
      deletion.current ??= crypto.randomUUID()
      await submit("deleteThread", { threadId: session.id }, {
        projectRevision: project.revision, operationId: deletion.current,
        ...(client.requireAdminProof ? { proof: proof.trim() } : {}),
      })
      channel.changed(project.id, "removed", session.id)
      close()
    } catch (err) { setFailure(problemOf(err)); setProof(""); setBusy(false) }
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
      {data ? <Transcript client={client} path={path} data={data} channel={channel} readError={error} />
        : error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button> : <div />}
      {has(project.bits, "prompt") ? (
        <Composer client={client} project={project} path={path} tasks={tasks} refresh={() => channel.changed(project.id, "tasks")}
          cutoff={!data?.running && data?.messages.at(-1)?.stopReason === "length"} />
      ) : <div className="pt-readonly">{t("Read only. Ask an administrator for permission to send messages.")}</div>}
      {confirm && (
        <Dialog title={t("Delete session")} busy={busy} close={() => { setConfirm(false); setProof(""); setFailure(undefined) }}>
          <form className="pt-stack" onSubmit={e => void remove(e)}>
            <strong>{session.title}</strong>
            <p>{t("This removes the shared history and pending tasks for everyone in this project.")}</p>
            {client.requireAdminProof && <KeyField label={t("Your member key")} value={proof} onChange={setProof} />}
            {failure && <Problem problem={failure} />}
            <button className="pt-action destructive" type="submit" disabled={busy || (client.requireAdminProof && !proof.trim())}>{t("Delete session")}</button>
          </form>
        </Dialog>
      )}
    </section>
  )
}

type Msg = History["messages"][number]
type Paging = { previous: Msg[]; bridged: Msg[]; gap: boolean; hasEarlier?: boolean }
const PROMPT_BYTES = limits.promptBytes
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
    // Keep passive live viewing bounded. Explicitly paged or scrolled-back
    // history stays in place, with any missing interval marked below.
    if (!state.previous.length && following) {
      return state.hasEarlier === undefined ? state : { ...state, hasEarlier: undefined }
    }
    if (newFirst <= priorLast) {
      const moved = prior.messages.filter(m => m.seq < newFirst)
      return moved.length ? { ...state, previous: mergeMessages(state.previous, moved) } : state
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

const UserMessage = memo(function UserMessage({ item }: { item: Msg }) {
  return (
    <article data-sender="user">
      <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
      <PiUserTurn item={{ kind: "user", key: String(item.seq), text: item.body, images: [] }} />
    </article>
  )
})

const empty = () => undefined

// Keep the same task's React subtree when a preview becomes a committed
// answer. Only the live article subscribes, and at most once per paint.
const Reply = memo(function Reply({ taskId, item, preview, disconnected, stick }: {
  taskId: string; item?: Msg; preview: Channel["preview"]; disconnected?: boolean; stick: () => void
}) {
  const subscribe = useCallback((notify: () => void) => {
    if (item) return empty
    let frame: number | undefined
    const unsubscribe = preview.subscribe(() => {
      if ((preview.get()?.text.length ?? 0) < 512) return notify()
      frame ??= requestAnimationFrame(() => { frame = undefined; notify() })
    })
    return () => {
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [item, preview])
  const stream = useSyncExternalStore(subscribe, item ? empty : preview.get)
  const text = item?.body ?? (stream?.id === taskId ? stream.text : "")
  useLayoutEffect(() => { if (!item) stick() }, [item, stick, text])
  return (
    <article data-sender="assistant" data-reconnecting={disconnected || undefined}>
      {item ? <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
        : <small>Pi · {disconnected ? t("Reconnecting…") : t("Running")}</small>}
      <TeamReply text={text} streaming={!item} />
      {item?.stopReason === "length" && <small role="status">{t("Length limit reached; reply was truncated")}</small>}
    </article>
  )
})

function Transcript({ client, path, data, channel, readError }: {
  client: TeamClient; path: string; data: History; channel: Channel; readError?: string
}) {
  const [paging, setPaging] = useState<Paging>({ previous: [], bridged: [], gap: false })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<TeamProblem>()
  const list = useRef<HTMLDivElement>(null)
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  const follow = useRef(true)
  const followedAt = useRef(0)
  const last = useRef(data)
  const top = useRef<number | null>(null)
  const { preview } = channel
  // Reconcile tail updates without silently dropping messages when >=40 arrive.
  useEffect(() => {
    const prior = last.current
    last.current = data
    if (prior === data) return
    if (prior.running && data.running !== prior.running && preview.get()?.id === prior.running) preview.clear()
    setPaging(old => reconcilePaging(old, prior, data, follow.current))
  }, [data, preview])
  const stick = useCallback(() => {
    const el = list.current
    if (!el) return
    if (top.current != null) {
      el.scrollTop = el.scrollHeight - top.current
      top.current = null
    } else if (follow.current) el.scrollTop = el.scrollHeight
    followedAt.current = el.scrollTop
  }, [])
  useLayoutEffect(stick, [paging, data, stick])
  useLayoutEffect(() => {
    const viewport = list.current
    const body = viewport?.firstElementChild
    if (!viewport || !body || typeof ResizeObserver === "undefined") return
    // A delayed block layout or the mobile keyboard can resize the content
    // after the original commit. Never pull a reader back from older text.
    const observer = new ResizeObserver(() => { if (follow.current) stick() })
    observer.observe(body)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [stick])
  const load = async (before: number, apply: (old: Paging, page: History) => Paging) => {
    if (request.current) return
    const controller = request.current = new AbortController()
    setLoading(true)
    try {
      const page = await client.earlier(path, before, controller.signal, data.thread.projectId)
      if (controller.signal.aborted) return
      const el = list.current
      if (el) top.current = el.scrollHeight - el.scrollTop
      setPaging(old => apply(old, page))
      setError(undefined)
    } catch (err) {
      if (!controller.signal.aborted) setError(problemOf(err))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  const earlier = async () => {
    const first = paging.previous[0] || data.messages[0]
    if (!first) return
    await load(first.seq, (old, page) => {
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
  }
  const loadGap = async () => {
    const before = (paging.bridged[0] ?? data.messages[0])?.seq
    if (before === undefined) return
    await load(before, (old, page) => {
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
  }
  const tailRows = paging.gap ? mergeMessages(paging.bridged, data.messages) : []
  const rows = paging.gap ? paging.previous : mergeMessages(paging.previous, data.messages)
  const renderRow = (item: Msg) => item.role === "user" ? <UserMessage key={item.seq} item={item} />
    : <Reply key={item.taskId} taskId={item.taskId} item={item} preview={preview} stick={stick} />
  const timeline = (paging.gap ? tailRows : rows).map(renderRow)
  if (data.running) timeline.push(
    <Reply key={data.running} taskId={data.running} preview={preview} disconnected={channel.disconnected} stick={stick} />,
  )
  return (
    <div ref={list} className="pt-scroll pt-transcript" onScroll={event => {
      const el = event.currentTarget
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 56) {
        follow.current = true
        followedAt.current = el.scrollTop
      } else if (el.scrollTop < followedAt.current - 2) follow.current = false
    }} onClickCapture={event => {
      if (event.target instanceof Element && event.target.closest('button[aria-expanded="false"]')) follow.current = false
    }}>
      <div className="pt-thread">
        {(paging.hasEarlier ?? data.more) && <button className="pt-link" onClick={() => void earlier()} disabled={loading}>{t("Earlier messages")}</button>}
        {error && <Problem problem={error} />}
        {!rows.length && !tailRows.length && <div className="pt-empty">{t("Everyone with access to this project can read this conversation.")}</div>}
        {paging.gap && rows.map(renderRow)}
        {paging.gap && (
          <div className="pt-gap" role="status">
            <small>{t("Earlier messages haven't loaded yet")}</small>
            <button type="button" className="pt-link" onClick={() => void loadGap()} disabled={loading}>
              {loading ? t("Loading earlier messages…") : t("Load")}
            </button>
          </div>
        )}
        {timeline}
        {readError && <button className="pt-link" onClick={channel.refresh}>{readError} · {t("Retry")}</button>}
      </div>
    </div>
  )
}

function scheduleError(times: number[], selected: number | undefined, now = Date.now()) {
  if (!times.length) return t("This time does not exist in your time zone. Choose another time.")
  if (selected === undefined) return t("This time occurs twice. Choose the UTC offset.")
  if (selected <= now) return t("Choose a time in the future.")
  return ""
}

function Composer({ client, path, project, tasks, refresh, cutoff }: {
  client: TeamClient; path: string; project: CurrentProject; tasks: TaskStatus[]; refresh: () => void; cutoff: boolean
}) {
  const { drafts } = client
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(path))
  const { message, scheduled, due, busy, occurrence = "" } = draft
  const times = scheduled && due ? localScheduleTimes(due) : []
  const instant = times.length === 1 ? times[0] : times.find(at => String(at) === occurrence)
  const [error, setError] = useState<TeamProblem>()
  const input = useRef<HTMLTextAreaElement>(null)
  const change = (patch: Partial<typeof draft>) => {
    setError(undefined)
    drafts.put(project.id, project.revision, path, { ...draft, ...patch, operationId: undefined, submittedDue: undefined })
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = message.trim()
    if (drafts.get(path).busy || !trimmed) return
    if (encoder.encode(trimmed).byteLength > PROMPT_BYTES) {
      setError({ message: t("Enter a message of up to 32 KB.") })
      return
    }
    // Never reinterpret an uncertain request if the device changed time zones.
    const date = scheduled ? draft.submittedDue ?? instant : undefined
    if (scheduled && !draft.operationId) {
      const problem = scheduleError(times, date)
      if (problem) { setError({ message: problem }); return }
    }
    const operationId = draft.operationId || crypto.randomUUID()
    drafts.put(project.id, project.revision, path, { ...draft, busy: true, operationId, submittedDue: date })
    setError(undefined)
    try {
      await client.write("submitTask", { threadId: path }, {
        projectRevision: project.revision, operationId, message: trimmed, due: date,
      })
      drafts.settle(path, operationId, true)
      refresh()
      if (input.current) input.current.style.height = ""
    } catch (err) {
      drafts.settle(path, operationId, false)
      setError(problemOf(err))
    }
  }
  return (
    <form className="pt-compose" onSubmit={e => void submit(e)}>
      <div className="pt-compose-hints">
        {cutoff && !message && !scheduled && !tasks.some(task => ["queued", "approval", "running"].includes(task.state)) && (
          <button type="button" className="pt-link" disabled={busy} onClick={() => {
            change({ message: t("Continue the previous answer from where it stopped.") })
            input.current?.focus()
          }}>{t("Continue")}</button>
        )}
        {!project.online && <small>{t("Device offline. Messages will wait in the queue.")}</small>}
        {project.approval && <small role="status">{project.reviewerAvailable === false
          ? t("No other member can approve your messages. Ask an administrator to assign another reviewer.")
          : t("Another member must approve each message.")}</small>}
        {tasks.length > 0 && <small role="status">{taskNames[tasks[0].state]} · {t("Tasks")} {tasks.length}</small>}
        {error && <Problem problem={error} />}
      </div>
      <div className="pt-compose-box">
        {scheduled && (
          <div className="pt-field">
            <label className="pt-field">{t("Send at local time")}
              <input type="datetime-local" required value={due} disabled={busy}
                onChange={e => change({ due: e.target.value, occurrence: "" })} />
            </label>
            <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}{times.length === 1 && ` · ${utcOffset(times[0])}`}</small>
            {times.length > 1 && (
              <select aria-label={t("UTC offset")} value={occurrence} disabled={busy}
                onChange={event => change({ occurrence: event.currentTarget.value })}>
                <option value="">{t("UTC offset")}</option>
                {times.map(at => <option key={at} value={at}>{utcOffset(at)}</option>)}
              </select>
            )}
          </div>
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
