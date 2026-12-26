import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react"
import { ArrowDownToLine, ArrowUp, Clock3, Trash2 } from "lucide-react"
import { PiUserTurn } from "@/components/pi/conversation/PiTurnParts"
import { PiReply } from "@/components/pi/conversation/PiReply"
import { t } from "@/i18n/index"
import { hasTeamCredential, historyStates, prompt } from "./generated/models"
import { localScheduleTimes, utcOffset } from "@/relay/schedule"
import { problemOf, rejectedWrite, TeamError, type TeamProblem, has, type CurrentProject, type History, type TaskStatus, type TeamClient } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { sharedInput } from "./sharedInput"
import { taskNames } from "./labels"
import { addEarlierPage, fillInterval, holdPage, visibleRows, type ReadingWindow } from "./reading"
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
  const header = (jump?: ReactNode) => (
    <div className="pt-row pt-chat-title">
      <div className="pt-identity">
        <strong title={session.title}>{session.title}</strong>
        <small>{project.device} · {project.name}</small>
      </div>
      {jump}
      {work}
      {has(project.bits, "delete") && (
        <button className="pt-icon" aria-label={t("Delete session")} onClick={() => setConfirm(true)}><Trash2 size={17} /></button>
      )}
    </div>
  )
  return (
    <section className="pt-conversation">
      {data ? <Transcript client={client} path={path} data={data} channel={channel} readError={error} header={header} />
        : <>{header()}{error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button> : <div />}</>}
      {has(project.bits, "prompt") ? (
        <Composer client={client} channel={channel} project={project} path={path} tasks={tasks}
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
const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 56
const messageNode = (root: HTMLElement, seq: number) => root.querySelector<HTMLElement>('article[data-team-message="' + seq + '"]')

const UserMessage = memo(function UserMessage({ item }: { item: Msg }) {
  return (
    <article data-sender="user" data-team-message={item.seq}>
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
    <article data-sender="assistant" data-team-message={item?.seq} data-reconnecting={disconnected || undefined}>
      {item ? <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
        : <small>Pi · {disconnected ? t("Reconnecting…") : t("Running")}</small>}
      <PiReply text={text} streaming={!item} scrollRoot=".pt-transcript" />
      {item?.stopReason === "length" && <small role="status">{t("Length limit reached; reply was truncated")}</small>}
    </article>
  )
})

function Transcript({ client, path, data, channel, readError, header }: {
  client: TeamClient; path: string; data: History; channel: Channel; readError?: string
  header: (jump?: ReactNode) => ReactNode
}) {
  const [held, hold] = useState<ReadingWindow>()
  const gapLabel = useId()
  const [away, setAway] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<TeamProblem>()
  const list = useRef<HTMLDivElement>(null)
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  const follow = useRef(true)
  const followedAt = useRef(0)
  const last = useRef(data)
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null)
  const { preview } = channel
  const pause = useCallback(() => {
    if (!follow.current) return
    follow.current = false
    setAway(true)
    const current = last.current
    hold(previous => previous ?? holdPage(current))
  }, [])
  useLayoutEffect(() => {
    const saved = anchor.current
    const root = list.current
    if (!saved || !root) return
    anchor.current = null
    if (root.contains(saved.node)) {
      root.scrollTop += saved.node.getBoundingClientRect().top - saved.top
      followedAt.current = root.scrollTop
    }
  }, [held])
  const stick = useCallback(() => {
    const el = list.current
    if (!el) return
    if (follow.current) {
      // Find-in-page can move the viewport and expand a deferred block
      // before the scroll event reaches React. Respect the actual movement
      // even when a ResizeObserver or new token arrives in that same frame.
      if (el.scrollTop < followedAt.current - 2 && !nearEnd(el)) pause()
      else el.scrollTop = el.scrollHeight
    }
    followedAt.current = el.scrollTop
  }, [pause])
  useLayoutEffect(stick, [held, data, stick])
  useLayoutEffect(() => {
    const prior = last.current
    last.current = data
    if (prior === data) return
    if (prior.running && data.running !== prior.running && preview.get()?.id === prior.running) preview.clear()
  }, [data, preview])
  useLayoutEffect(() => {
    const viewport = list.current
    const body = viewport?.firstElementChild
    if (!viewport || !body || typeof ResizeObserver === "undefined") return
    // Find-in-page can select deferred text before neighboring sections
    // have their final height. Keep that one hit visible while they settle,
    // without forcing the browser to lay out every offscreen paragraph.
    let hit: Range | undefined
    let frame: number | undefined
    const release = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      hit = undefined
    }
    const reveal = () => {
      if (!hit || hit.collapsed || !hit.startContainer.isConnected || !document.getSelection()?.rangeCount) return
      const rect = hit.getBoundingClientRect()
      const area = viewport.getBoundingClientRect()
      const margin = Math.min(area.height * .26, 140)
      if (rect.height > area.height - 2 * margin) return
      if (rect.top < area.top + margin || rect.bottom > area.bottom - margin) {
        viewport.scrollTop += rect.top - area.top - area.height / 2
      }
    }
    const selected = () => {
      release()
      const selection = document.getSelection()
      if (!selection?.rangeCount || selection.isCollapsed || selection.anchorNode !== selection.focusNode ||
        !viewport.contains(selection.anchorNode) || !selection.anchorNode?.parentElement?.closest(".pi-reply-source")) return
      hit = selection.getRangeAt(0)
      pause()
      frame = requestAnimationFrame(reveal)
    }
    const observer = new ResizeObserver(() => {
      if (hit) reveal()
      else if (follow.current) stick()
    })
    observer.observe(body)
    observer.observe(viewport)
    document.addEventListener("selectionchange", selected)
    document.addEventListener("keydown", release)
    const gestures = ["wheel", "touchstart", "pointerdown"]
    for (const event of gestures) viewport.addEventListener(event, release, { passive: true })
    return () => {
      release()
      observer.disconnect()
      document.removeEventListener("selectionchange", selected)
      document.removeEventListener("keydown", release)
      for (const event of gestures) viewport.removeEventListener(event, release)
    }
  }, [pause, stick])

  const rows = visibleRows(held, data)
  const remember = (node: HTMLElement | null | undefined) => {
    if (node) anchor.current = { node, top: node.getBoundingClientRect().top }
  }
  const jumpToLatest = () => {
    const el = list.current
    if (!el) return
    const selection = document.getSelection()
    if (selection && el.contains(selection.anchorNode)) selection.removeAllRanges()
    request.current?.abort()
    request.current = null
    anchor.current = null
    setLoading(false)
    setError(undefined)
    follow.current = true
    setAway(false)
    hold(undefined)
    el.scrollTop = el.scrollHeight
    followedAt.current = el.scrollTop
  }
  const load = async (direction: "earlier" | "gap") => {
    const base = held ?? holdPage(data)
    if (!base || request.current) return
    const controller = request.current = new AbortController()
    pause()
    setLoading(true)
    try {
      const first = base.messages[0].seq
      let next: ReadingWindow
      if (direction === "earlier") {
        const page = await client.earlier(path, first, controller.signal, data.thread.projectId)
        if (controller.signal.aborted) return
        next = addEarlierPage(base, page)
        if (list.current) remember(messageNode(list.current, first))
      } else {
        const after = base.messages.at(-1)!.seq
        const page = await client.following(path, after, controller.signal, data.thread.projectId)
        if (controller.signal.aborted) return
        next = fillInterval(base, page, data.messages.at(-1)!.seq)
        if (next === base) throw new TeamError("invalid_response")
        const root = list.current
        const live = last.current.messages.find(row => row.seq > after)
        if (root && live) {
          const node = messageNode(root, live.seq)
          if (node && node.getBoundingClientRect().top < root.getBoundingClientRect().top) remember(node)
        }
      }
      hold(next)
      setError(undefined)
    } catch (err) {
      if (!controller.signal.aborted) setError(problemOf(err))
    } finally {
      if (request.current === controller) request.current = null
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  const renderRow = (item: Msg) => item.role === "user" ? <UserMessage key={item.seq} item={item} />
    : <Reply key={item.taskId} taskId={item.taskId} item={item} preview={preview} stick={stick} />
  // A single keyed list keeps mounted Markdown, code folding and native
  // selection intact when a gap opens or closes between the two regions.
  const timeline = rows.first.map(renderRow)
  if (rows.gap) timeline.push(
    <div key="gap" className="pt-gap" role="status">
      <small id={gapLabel}>{t("Earlier messages haven't loaded yet")}</small>
      <button type="button" className="pt-link" aria-describedby={gapLabel} onClick={() => void load("gap")} disabled={loading}>
        {loading ? t("Loading earlier messages…") : t("Load")}
      </button>
    </div>,
  )
  timeline.push(...rows.recent.map(renderRow))
  if (data.running) timeline.push(
    <Reply key={data.running} taskId={data.running} preview={preview} disconnected={channel.disconnected} stick={stick} />,
  )
  return (
    <>
      {header(away && (
        <button type="button" className="pt-link pt-latest" onClick={jumpToLatest}
          aria-label={t("Jump to latest")} title={t("Jump to latest")}>
          <ArrowDownToLine size={19} /><span>{t("Jump to latest")}</span>
        </button>
      ))}
      <div ref={list} className="pt-scroll pt-transcript" onScroll={event => {
        const el = event.currentTarget
        if (nearEnd(el)) {
          if (held && !request.current) hold(undefined)
          if (!follow.current) setAway(false)
          follow.current = true
          followedAt.current = el.scrollTop
        } else if (el.scrollTop < followedAt.current - 2) pause()
        if (!follow.current && held && rows.recent.length && !request.current) {
          // The reader has scrolled beyond the retained page. Keep the new
          // reading position instead, leaving older messages pageable.
          const next = messageNode(el, rows.recent[0].seq)
          if (next && next.getBoundingClientRect().top < el.getBoundingClientRect().top) {
            remember(next)
            hold(holdPage(data))
          }
        }
      }} onClickCapture={event => {
        if (event.target instanceof Element && event.target.closest('button[aria-expanded="false"]')) pause()
      }}>
        <div className="pt-thread">
          {rows.earlier && <button className="pt-link" onClick={() => void load("earlier")} disabled={loading}>{t("Earlier messages")}</button>}
          {error && <Problem problem={error} />}
          {!timeline.length && <div className="pt-empty">{t("Everyone with access to this project can read this conversation.")}</div>}
          {timeline}
          {readError && <button className="pt-link" onClick={channel.refresh}>{readError} · {t("Retry")}</button>}
        </div>
      </div>
    </>
  )
}

function scheduleError(times: number[], selected: number | undefined, now = Date.now()) {
  if (!times.length) return t("This time does not exist in your time zone. Choose another time.")
  if (selected === undefined) return t("This time occurs twice. Choose the UTC offset.")
  if (selected <= now) return t("Choose a time in the future.")
  return ""
}

function fitInput(el: HTMLTextAreaElement) {
  el.style.height = "auto"
  el.style.height = el.value ? el.scrollHeight + "px" : ""
}

function Unconfirmed({ discard }: { discard: () => void }) {
  const [confirm, setConfirm] = useState(false)
  return (
    <div className="pt-revision">
      <small role="status">{confirm ? t("Discard this local draft? A request that reached the server can still run.")
        : t("Retry will submit this request only if the server hasn’t already accepted it.")}</small>
      {confirm ? (
        <div className="pt-row">
          <button type="button" className="pt-link" onClick={() => setConfirm(false)}>{t("Cancel")}</button>
          <button type="button" className="pt-action destructive" onClick={discard}>{t("Discard")}</button>
        </div>
      ) : <button type="button" className="pt-link" onClick={() => setConfirm(true)}>{t("Discard")}</button>}
    </div>
  )
}

function Composer({ client, channel, path, project, tasks, cutoff }: {
  client: TeamClient; channel: Channel; path: string; project: CurrentProject; tasks: TaskStatus[]; cutoff: boolean
}) {
  const { drafts } = client
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(path))
  const { message, scheduled, due, busy, occurrence = "", retry, review } = draft
  const ready = channel.connected && channel.threadReady
  // A lost response can leave the source dismissed. In that case an
  // unchanged operation ID is the only way to recover its receipt safely.
  const uncertain = !!draft.operationId && !busy
  const status = useTeamData(client, retry && !draft.operationId && ready
    ? client.resource("task", { taskId: retry.taskId }) : undefined, channel.tasks)
  const row = status.data
  const matched = !!retry && row?.threadId === path && row.projectId === project.id &&
    row.revision === retry.taskRevision && historyStates.some(state => state === row.state)
  const authorized = !retry || (ready && (uncertain || (matched && !status.error && status.generation === channel.tasks)))
  const times = scheduled && due ? localScheduleTimes(due) : []
  const instant = times.length === 1 ? times[0] : times.find(at => String(at) === occurrence)
  const [issue, report] = useState<{ source?: string; problem: TeamProblem }>()
  const error = issue?.source === retry?.taskId ? issue?.problem : undefined
  const setError = (problem?: TeamProblem) => report(problem && { source: retry?.taskId, problem })
  const input = useRef<HTMLTextAreaElement>(null)
  const sensitive = !!retry && hasTeamCredential(message)
  const canSend = !busy && !review && !!message.trim() && authorized && !sensitive && !error?.privateText
  const info = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = info.current
    if (!el) return
    if (!scheduled && !error && !review && !uncertain) { el.scrollTop = 0; return }
    // Editing can shrink the visible viewport separately from the page.
    // Bring the active date or validation message back above the editor.
    const reveal = () => { el.scrollTop = el.scrollHeight }
    reveal()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    return () => observer.disconnect()
  }, [scheduled, error, retry?.taskId, review, uncertain])
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    fitInput(el)
    if (retry?.taskId) {
      el.setSelectionRange(0, 0)
      el.scrollTop = 0
    }
  }, [path, retry?.taskId])
  const change = (patch: Partial<typeof draft>) => {
    if (busy || uncertain || drafts.get(path) !== draft) return
    setError(undefined)
    drafts.put(project.id, project.revision, path, { ...draft, ...patch, review: undefined, operationId: undefined, submittedDue: undefined })
  }
  const messageInput = sharedInput(value => change({ message: value }), setError)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (drafts.get(path) !== draft || !canSend) return
    if (!prompt.is(message)) {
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
        projectRevision: project.revision, operationId, message, due: date,
        ...(retry ? { retryOf: { taskId: retry.taskId, taskRevision: retry.taskRevision } } : {}),
      })
      drafts.settle(path, operationId, true)
      channel.changed(project.id, "tasks")
      if (input.current && !drafts.get(path).message) input.current.style.height = ""
    } catch (err) {
      drafts.settle(path, operationId, false, rejectedWrite(err))
      setError(problemOf(err))
    }
  }
  return (
    <form className="pt-compose" onSubmit={e => void submit(e)}>
      <div ref={info} className="pt-compose-info">
        {retry && !uncertain && (
          <div className="pt-revision">
            <div className="pt-row">
              <strong>{t("Editing a previous request")}</strong>
              <button type="button" disabled={busy} className="pt-link" onClick={() => {
                setError(undefined)
                drafts.cancelRevision(path, retry.taskId)
              }}>{t("Cancel editing")}</button>
            </div>
            {status.error ? <button type="button" className="pt-link" onClick={channel.refresh}>{status.error} · {t("Retry")}</button>
              : row && !matched ? <small className="pt-error" role="alert">{t("This request changed. Open Tasks to check its current status.")}</small>
                : !busy && !authorized && <small>{t("Loading…")}</small>}
            {retry.mayHaveRun && <small>{t("The worker may already have received this message. Check the conversation before sending again.")}</small>}
            {retry.wasScheduled && !scheduled && <small>{t("The old schedule was cleared. Choose a new time or send now.")}</small>}
            {retry.held && <small>{t("Your earlier draft will return after you send or cancel.")}</small>}
          </div>
        )}
        <div className="pt-compose-hints">
          {cutoff && !retry && !message && !scheduled && !tasks.some(task => ["queued", "approval", "running"].includes(task.state)) && (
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
        </div>
        {scheduled && (
          <div className="pt-field">
            <label className="pt-field">{t("Send at local time")}
              <input type="datetime-local" required value={due} disabled={busy || uncertain}
                onChange={e => change({ due: e.target.value, occurrence: "" })} />
            </label>
            <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}{times.length === 1 && ` · ${utcOffset(times[0])}`}</small>
            {times.length > 1 && (
              <select aria-label={t("UTC offset")} value={occurrence} disabled={busy || uncertain}
                onChange={event => change({ occurrence: event.currentTarget.value })}>
                <option value="">{t("UTC offset")}</option>
                {times.map(at => <option key={at} value={at}>{utcOffset(at)}</option>)}
              </select>
            )}
          </div>
        )}
        {error && <Problem problem={error} />}
        {sensitive && !error?.privateText && (
          <small className="pt-error" role="alert">{t("Remove team keys and codes before sharing this text.")}</small>
        )}
        {error?.privateText && (
          <button type="button" className="pt-link" onClick={() => setError(undefined)}>{t("Dismiss")}</button>
        )}
        {review ? (
          <div className="pt-revision">
            <div className="pt-row">
              <strong role="status">{t("Previous draft restored")}</strong>
              <button type="button" className="pt-link" onClick={() => {
                if (drafts.get(path) !== draft) return
                drafts.put(project.id, project.revision, path, { ...draft, review: undefined })
                input.current?.focus()
              }}>{t("Resume draft")}</button>
            </div>
          </div>
        ) : uncertain && (
          <Unconfirmed key={draft.operationId} discard={() => {
            if (drafts.get(path) !== draft) return
            setError(undefined)
            if (retry) drafts.cancelRevision(path, retry.taskId)
            else {
              drafts.put(project.id, project.revision, path, { message: "", due: "", scheduled: false })
              if (input.current) input.current.style.height = ""
            }
          }} />
        )}
      </div>
      <div className="pt-compose-box">
        <div className="pt-compose-row">
          {has(project.bits, "schedule") && (
            <button type="button" className="pt-icon" aria-pressed={scheduled} aria-label={t("Schedule message")}
              onClick={() => change({ scheduled: !scheduled })} disabled={busy || uncertain}><Clock3 size={18} /></button>
          )}
          <textarea rows={1} ref={input} aria-label={t("Message")} placeholder={t("Message Pi")} readOnly={busy || uncertain} value={message}
            onPaste={messageInput.onPaste}
            onChange={event => {
              if (messageInput.onChange(event)) fitInput(event.currentTarget)
            }}
            onKeyDown={e => {
              if (!retry && !review && !uncertain && e.key === "Enter" && !e.shiftKey &&
                !e.nativeEvent.isComposing && window.matchMedia("(pointer:fine)").matches) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }} />
          <button className="pt-send" type="submit" aria-label={uncertain ? t("Retry") : scheduled ? t("Schedule") : retry ? t("Send again") : t("Send")}
            disabled={!canSend}>
            <ArrowUp size={19} strokeWidth={2.4} />
          </button>
        </div>
      </div>
    </form>
  )
}
