import { Component, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react"
import { ArrowDownToLine, ArrowUp, Clock3, List, Maximize2, Minimize2, Search, Trash2 } from "lucide-react"
import { PiUserTurn } from "@/components/pi/conversation/PiTurnParts"
import { PiReply } from "@/components/pi/conversation/PiReply"
import { FileRefOriginContext } from "@/components/pi/conversation/actions"
import { LiveReplyBody } from "@/components/pi/conversation/LiveReplyBody"
import { t } from "@/i18n/index"
import { hasTeamCredential, historyStates, prompt, type MessageMatch } from "./generated/models"
import { deviceTimeZone, inDeviceZone, scheduleTime, toLocalInputValue } from "@/relay/schedule"
import { useDeviceTimeZone } from "./useDeviceTimeZone"
import { problemOf, rejectedWrite, TeamError, type TeamProblem, has, type CurrentProject, type History, type TaskStatus, type TeamClient } from "./api"
import { Dialog, KeyField, Problem } from "./controls"
import { DraftTag } from "./DraftStatus"
import { isImeKey, sharedInput } from "./sharedInput"
import { draftLimitMessage, taskNames } from "./labels"
import { MessageSearchDialog } from "./MessageSearchDialog"
import { sourceWindow } from "./messageSearch"
import { canDeferReply } from "./replyDisplay"
import { HistoryReply } from "./HistoryReply"
import { addEarlierPage, fillInterval, holdPage, visibleRows, type ReadingWindow } from "./reading"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type Props = {
  client: TeamClient; project: CurrentProject; channel: Channel; session: { id: string; title: string }
  tasks: TaskStatus[]; work: ReactNode; close: () => void
}
export function Conversation({ client, project, channel, session, tasks, work, close }: Props) {
  const path = session.id
  const identityId = useId()
  const submit = useViewAction(client)
  const deletion = useRef<string | undefined>(undefined)
  const { data, error } = useTeamData(client, channel.threadReady ? client.transcript(session.id, project.id) : undefined,
    channel.messages, {
      paused: !channel.connected, observe: channel.observeMessages,
      onMissing: () => {
        client.drafts.prune((_project, target) => target !== path)
        close()
      },
    })
  const ready = channel.connected && channel.threadReady
  const [review, setReview] = useState<{ connection: number; proof: string; failure?: TeamProblem }>()
  const [busy, setBusy] = useState(false)
  // Confirmation and its key belong to this verified subscription. Keep
  // the operation ID if an earlier deletion lost its receipt.
  const current = ready && review?.connection === channel.connection ? review : undefined
  if (review && !current) setReview(undefined)
  // A send can finish or lose its reply while the confirmation is open.
  // Read only this session's status, including a held, unconfirmed request.
  const local = () => client.drafts.status(project.id, project.revision, path)
  const draft = useSyncExternalStore(client.drafts.subscribeStatus, () => current ? local() : undefined)
  const remove = async (event: FormEvent) => {
    event.preventDefault()
    if (!current || (client.requireAdminProof && !current.proof.trim()) || busy || draft !== local()) return
    setBusy(true)
    try {
      deletion.current ??= crypto.randomUUID()
      await submit("deleteThread", { threadId: session.id }, {
        projectRevision: project.revision, operationId: deletion.current,
        ...(client.requireAdminProof ? { proof: current.proof.trim() } : {}),
      })
      channel.changed(project.id, "removed", session.id)
      close()
    } catch (err) {
      setReview(value => value && { ...value, failure: problemOf(err), proof: "" })
      setBusy(false)
    }
  }
  const identity = (
    <span id={identityId} className="pt-identity">
      <strong title={session.title}>{session.title}</strong>
      <small>{project.device} · {project.name}</small>
    </span>
  )
  const header = (jump?: ReactNode, find?: () => void) => (
    <div className="pt-row pt-chat-title">
      {find ? (
        <button type="button" className="pt-title-search" onClick={find} aria-label={t("Search messages")}
          aria-haspopup="dialog" aria-describedby={identityId} title={t("Search messages")}>
          {identity}<Search size={17} aria-hidden />
        </button>
      ) : identity}
      {jump}
      {work}
      {has(project.bits, "delete") && (
        <button className="pt-icon" aria-label={t("Delete session")} disabled={!ready || busy}
          onClick={() => setReview({ connection: channel.connection, proof: "" })}><Trash2 size={17} /></button>
      )}
    </div>
  )
  return (
    <section className="pt-conversation">
      {data ? <Transcript key={project.revision} client={client} path={path} projectRevision={project.revision}
        data={data} channel={channel} readError={error} header={header} />
        : <>{header()}{error ? <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button> : <div />}</>}
      {has(project.bits, "prompt") ? (
        <Composer client={client} channel={channel} project={project} path={path} tasks={tasks}
          cutoff={!data?.running && data?.messages.at(-1)?.stopReason === "length"} />
      ) : <div className="pt-readonly">{t("Read only. Ask an administrator for permission to send messages.")}</div>}
      {current && (
        <Dialog title={t("Delete session")} busy={busy} close={() => setReview(undefined)} className="pt-exit pt-choice-dialog">
          <form className="pt-stack" onSubmit={e => void remove(e)}>
            <strong>{session.title}</strong>
            <p>{t("This removes the shared history and pending tasks for everyone in this project.")}</p>
            {draft && (
              <div className="pt-stack compact" role="status">
                <span><DraftTag phase={draft} /></span>
                <strong>{t("This also discards your local drafts and retry details for this session.")}</strong>
              </div>
            )}
            {client.requireAdminProof && <KeyField label={t("Your member key")} value={current.proof}
              onChange={proof => setReview({ ...current, proof })} />}
            {current.failure && <Problem problem={current.failure} />}
            <div className="pt-row">
              <button className="pt-action" type="button" disabled={busy} onClick={() => setReview(undefined)}>{t("Cancel")}</button>
              <button className="pt-action destructive" type="submit" disabled={busy || (client.requireAdminProof && !current.proof.trim())}>
                {draft ? t("Delete and discard drafts") : t("Delete session")}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  )
}

type Msg = History["messages"][number]
const nearEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 56
const messageNode = (root: HTMLElement, seq: number) => root.querySelector<HTMLElement>('article[data-team-message="' + seq + '"]')

function visibleMatch(root: HTMLElement, literal: string) {
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (nodes.nextNode()) {
    const node = nodes.currentNode as Text
    const offset = node.data.indexOf(literal)
    if (offset < 0 || node.parentElement?.closest("small,button")) continue
    const range = document.createRange()
    range.setStart(node, offset)
    range.setEnd(node, offset + literal.length)
    return range
  }
}

const UserMessage = memo(function UserMessage({ item }: { item: Msg }) {
  return (
    <article data-sender="user" data-team-message={item.seq}>
      <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
      <PiUserTurn item={{ kind: "user", key: String(item.seq), text: item.body, images: [] }} />
    </article>
  )
})

const empty = () => undefined

// Each team task has one answer. Keep the same origin while a live code
// fence becomes Markdown so its disclosure and horizontal position survive.
const PreviewBody = memo(function PreviewBody({ taskId, text, live }: {
  taskId: string; text: string; live: boolean
}) {
  const [origin] = useState(() => ({ itemKey: taskId, blockIndex: 0 }))
  return (
    <FileRefOriginContext.Provider value={origin}>
      {/* PiReply stays mounted. Transcript handles each selection, including
          one made after jumping back to the latest message. */}
      <LiveReplyBody scope={taskId}
        item={{ kind: "assistant", key: taskId, live, blocks: [{ kind: "text", text }] }}>
        <PiReply text={text} streaming={live} scrollRoot=".pt-transcript" />
      </LiveReplyBody>
    </FileRefOriginContext.Provider>
  )
})

// Keep the same task's React subtree when a preview becomes a committed
// answer. Only the live article subscribes, and at most once per paint.
const Reply = memo(function Reply({ taskId, item, preview, disconnected, stick, earlier, beforeAppend }: {
  taskId: string; item?: Msg; preview: Channel["preview"]; disconnected?: boolean; stick: () => void
  earlier?: boolean; beforeAppend?: () => void
}) {
  // Decide only on mount. A visible preview must not turn back into
  // unformatted source as it commits or moves up the conversation.
  const [mode] = useState(() => !item ? "preview" : earlier && canDeferReply(item.body) ? "defer" : "ready")
  const subscribe = useCallback((notify: () => void) => {
    if (item) return empty
    let frame: number | undefined
    const unsubscribe = preview.subscribe(() => {
      if ((preview.get()?.text.length ?? 0) < 512) return notify()
      frame ??= requestAnimationFrame(() => {
        frame = undefined
        beforeAppend?.()
        notify()
      })
    })
    return () => {
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [item, preview, beforeAppend])
  const stream = useSyncExternalStore(subscribe, item ? empty : preview.get)
  const text = item?.body ?? (stream?.id === taskId ? stream.text : "")
  useLayoutEffect(() => { if (!item) stick() }, [item, stick, text])
  return (
    <article data-sender="assistant" data-team-message={item?.seq} data-reconnecting={disconnected || undefined}>
      {item ? <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}</small>
        : <small>Pi · {disconnected ? t("Reconnecting…") : t("Running")}</small>}
      {mode === "preview" ? <PreviewBody taskId={taskId} text={text} live={!item} />
        : mode === "defer" ? <HistoryReply text={text} />
          : <PiReply text={text} streaming={false} scrollRoot=".pt-transcript" />}
      {item?.stopReason === "length" && <small role="status">{t("Length limit reached; reply was truncated")}</small>}
    </article>
  )
})

type ThreadProps = { history: History; beforeAppend: () => void; stick: () => void; children: ReactNode }

// A deferred paragraph can shrink the list and clamp its scroll position
// just before the next history page replaces older rows. Measure while the
// old bottom still exists, before React mutates this subtree. The scroll
// and resize events for that layout may arrive after the new page.
class Thread extends Component<ThreadProps> {
  getSnapshotBeforeUpdate(previous: ThreadProps) {
    if (previous.history === this.props.history) return false
    this.props.beforeAppend()
    return true
  }

  componentDidUpdate(_previous: ThreadProps, _state: unknown, changed?: boolean) {
    if (changed) this.props.stick()
  }

  render() { return <div className="pt-thread">{this.props.children}</div> }
}

function Transcript({ client, path, data: tail, channel, readError, header, projectRevision }: {
  client: TeamClient; path: string; data: History; channel: Channel; readError?: string; projectRevision: number
  header: (jump?: ReactNode, find?: () => void) => ReactNode
}) {
  // A verified search result may arrive before an in-flight tail read.
  // Keep the newer page even if the reader jumps back before that read
  // completes. Never show both the answer and its old running preview.
  const [ahead, promote] = useState<History>()
  const data = ahead && (ahead.messages.at(-1)?.seq ?? 0) > (tail.messages.at(-1)?.seq ?? 0) ? ahead : tail
  if (ahead && data === tail) promote(undefined)
  const [held, hold] = useState<ReadingWindow>()
  const gapLabel = useId()
  const [searchView, search] = useState<"dialog" | "source">()
  const results = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const matchId = useId()
  const [focus, highlight] = useState<{ seq: number; start: number; end: number; expanded?: boolean }>()
  const mark = useRef<HTMLElement>(null)
  const [formattedSeq, showFormatted] = useState<number>()
  const formatted = useRef<{ seq: number; literal: string }>(null)
  const [away, setAway] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<TeamProblem>()
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // Capture the focused trigger before the dialog takes focus.
    if (searchView === "dialog" && document.activeElement instanceof HTMLButtonElement) opener.current = document.activeElement
  }, [searchView])
  useEffect(() => {
    // The dialog is unmounted on selection. On explicit dismissal its
    // opener may also have gone away along with the previous results.
    if (searchView === "dialog") return
    const button = searchView === "source" ? results.current : opener.current
    opener.current = null
    if (!button) return
    const target = button.isConnected ? button : list.current
    target?.focus({ preventScroll: true })
  }, [searchView])
  const request = useRef<AbortController>(null)
  useEffect(() => () => request.current?.abort(), [])
  const follow = useRef(true)
  const followedAt = useRef(0)
  const last = useRef(data)
  const anchor = useRef<{
    node: HTMLElement; edge: "top" | "bottom"; offset: number | "match"; scroll?: number; literal?: string
    placed?: { height: number; top: number }
  } | null>(null)
  const { preview } = channel
  const pause = useCallback(() => {
    if (!follow.current) return
    follow.current = false
    setAway(true)
    const current = last.current
    hold(previous => previous ?? holdPage(current))
  }, [])
  // A page can change height again after the first layout when deferred
  // Markdown becomes visible. Keep the boundary still until the reader moves.
  const align = useCallback(() => {
    const saved = anchor.current
    const root = list.current
    if (!saved || !root) return
    if (!root.contains(saved.node)) {
      anchor.current = null
      return
    }
    const target = saved.literal ? visibleMatch(saved.node, saved.literal) ?? saved.node : saved.node
    // A phone can rotate or regain the space occupied by the keyboard.
    // Keep a hit relative to the reading area, and page boundaries in pixels.
    const height = root.clientHeight
    let offset = saved.offset
    if (offset === "match") offset = saved.placed?.height === height ? saved.placed.top : height * .42
    const top = target.getBoundingClientRect()[saved.edge] - root.getBoundingClientRect().top
    const shift = top - offset
    // A lazy reply above the boundary may already have compensated part
    // of a layout change. Only release for a scroll with no such change.
    const before = root.scrollTop
    const movement = before - (saved.scroll ?? before)
    if (Math.abs(movement) > 2 && Math.abs(movement + shift) <= 2) {
      anchor.current = null
      return
    }
    if (Math.abs(shift) > 1) root.scrollTop = before + shift
    saved.scroll = followedAt.current = root.scrollTop
    // A hit near the end cannot always be centered. Pin its actual position
    // so later text below it doesn't pull it up into the available space.
    if (saved.offset === "match" && saved.placed?.height !== height) {
      saved.placed = { height, top: top - (saved.scroll - before) }
    }
  }, [])
  useLayoutEffect(align, [held, align])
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
  // Formatting an earlier section can shorten the transcript and clamp
  // scrollTop before the next scroll event. Record that new bottom before
  // appending text, while a deliberate move away is still distinguishable.
  const beforeAppend = useCallback(() => {
    const el = list.current
    if (follow.current && el && el.scrollTop < followedAt.current - 2 && nearEnd(el)) followedAt.current = el.scrollTop
  }, [])
  useLayoutEffect(stick, [held, stick])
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
    const interact = () => { anchor.current = null; release() }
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
      if (!selection?.rangeCount || selection.isCollapsed || !viewport.contains(selection.anchorNode)) return
      const node = selection.anchorNode
      const element = node instanceof Element ? node : node?.parentElement
      if (follow.current) {
        const live = element?.closest('article[data-sender="assistant"]:not([data-team-message])')
        if (live?.contains(selection.focusNode)) pause()
      }
      if (node !== selection.focusNode || !element?.closest(".pi-reply-source")) return
      hit = selection.getRangeAt(0)
      anchor.current = null
      pause()
      frame = requestAnimationFrame(reveal)
    }
    const observer = new ResizeObserver(() => {
      if (hit) reveal()
      else if (follow.current) stick()
      else align()
    })
    observer.observe(body)
    observer.observe(viewport)
    document.addEventListener("selectionchange", selected)
    document.addEventListener("keydown", interact)
    const gestures = ["wheel", "touchstart", "pointerdown"]
    for (const event of gestures) viewport.addEventListener(event, interact, { passive: true })
    return () => {
      release()
      observer.disconnect()
      document.removeEventListener("selectionchange", selected)
      document.removeEventListener("keydown", interact)
      for (const event of gestures) viewport.removeEventListener(event, interact)
    }
  }, [align, pause, stick])

  const rows = visibleRows(held, data)
  if (focus && !rows.first.some(row => row.seq === focus.seq) && !rows.recent.some(row => row.seq === focus.seq)) {
    highlight(undefined)
  }
  useLayoutEffect(() => {
    const root = list.current
    if (!root) return
    const restore = formatted.current
    const node = focus ? mark.current : restore ? messageNode(root, restore.seq) : null
    formatted.current = null
    if (!node) return
    // Switch back to the same paragraph if its literal text survives
    // formatting. A Markdown-only token can instead return to the message.
    const range = restore && visibleMatch(node, restore.literal)
    const section = range?.startContainer.parentElement?.closest<HTMLElement>(".pi-reply-section")
    anchor.current = {
      node: section ?? node, edge: "top", offset: focus || range ? "match" : 24,
      literal: range ? restore.literal : undefined,
    }
    align()
  }, [focus, align])
  const remember = (node: HTMLElement | null, edge: "top" | "bottom" = "top") => {
    const root = list.current
    if (node && root) anchor.current = { node, edge, offset: node.getBoundingClientRect()[edge] - root.getBoundingClientRect().top }
  }
  const leavePage = (el: HTMLElement) => {
    const selection = document.getSelection()
    if (selection && el.contains(selection.anchorNode)) selection.removeAllRanges()
    request.current?.abort()
    request.current = null
    anchor.current = null
    setLoading(false)
    setError(undefined)
  }
  const jumpToLatest = () => {
    const el = list.current
    if (!el) return
    leavePage(el)
    highlight(undefined)
    follow.current = true
    setAway(false)
    hold(undefined)
    el.scrollTop = el.scrollHeight
    followedAt.current = el.scrollTop
    el.focus({ preventScroll: true })
  }
  const openMatch = (hit: MessageMatch, page: History) => {
    const el = list.current
    if (!el) return
    leavePage(el)
    follow.current = false
    setAway(true)
    if (hit.seq > (last.current.messages.at(-1)?.seq ?? 0)) {
      // A backward page ends at the hit. Its running ID can refer to an
      // even newer question outside this page. Wait for that question.
      const running = hit.role === "user" && hit.taskId === page.running ? page.running : null
      promote({ ...page, running })
    }
    hold({
      messages: page.messages, more: page.more,
      boundary: hit.newer ? { older: hit.seq, newer: hit.newer } : undefined,
    })
    // Keep only the location. Render the match from the verified history
    // page so Markdown punctuation and link targets remain discoverable.
    highlight({ seq: hit.seq, start: hit.offset, end: hit.offset + hit.match.length })
    search("source")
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
        next = addEarlierPage(base, page, last.current.messages[0]?.seq)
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
          else remember(messageNode(root, after), "bottom")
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
  // Always render the newest turns and an explicitly requested result.
  const eagerFrom = rows.first.length + rows.recent.length >= 8
    ? data.messages.at(-3)?.seq ?? data.messages[0]?.seq ?? 0 : 0
  const renderRow = (item: Msg) => {
    if (item.seq === focus?.seq) {
      const { left, right, expandable } = sourceWindow(item.body, focus.start, focus.end, focus.expanded)
      const label = focus.expanded ? t("Collapse") : t("Expand")
      const literal = item.body.slice(focus.start, focus.end)
      return (
        <article key={item.seq} className="pt-found" data-sender={item.role} data-team-message={item.seq}>
          <small><bdi>{item.author}</bdi> · {new Date(item.created).toLocaleString()}
            {expandable && !focus.expanded && <> · {t("Preview")}</>}</small>
          <div className="pt-row pt-found-actions">
            {searchView && (
              <button ref={results} type="button" className="pt-link pt-return-results" aria-haspopup="dialog"
                aria-label={t("Search results")} aria-describedby={matchId} title={t("Search results")} onClick={() => search("dialog")}>
                <List size={18} aria-hidden /><span>{t("Search results")}</span>
              </button>
            )}
            <button type="button" className="pt-link" onClick={() => {
              formatted.current = { seq: item.seq, literal }
              showFormatted(item.seq)
              list.current?.focus({ preventScroll: true })
              highlight(undefined)
            }}>{t("Show formatted message")}</button>
            {expandable && (
              <button type="button" className="pt-icon" aria-label={label} title={label} aria-expanded={!!focus.expanded}
                onClick={() => highlight({ ...focus, expanded: !focus.expanded })}>
                {focus.expanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
              </button>
            )}
          </div>
          <pre dir="auto" data-earlier={left > 0 || undefined} data-later={right < item.body.length || undefined}>
            {item.body.slice(left, focus.start)}<mark id={matchId} ref={mark}>{literal}</mark>{item.body.slice(focus.end, right)}
          </pre>
        </article>
      )
    }
    return item.role === "user" ? <UserMessage key={item.seq} item={item} />
      : <Reply key={item.taskId} taskId={item.taskId} item={item} preview={preview} stick={stick}
          earlier={item.seq !== formattedSeq && item.seq < eagerFrom} />
  }
  // A single keyed list keeps mounted Markdown, code folding and native
  // selection intact when a gap opens or closes between the two regions.
  const timeline = rows.first.map(renderRow)
  if (rows.gap) timeline.push(
    <div key="gap" className="pt-gap" role="status">
      <small id={gapLabel}>{t("More messages in between")}</small>
      <button type="button" className="pt-link" aria-describedby={gapLabel} onClick={() => void load("gap")} disabled={loading}>
        {loading ? t("Loading…") : t("Load")}
      </button>
    </div>,
  )
  timeline.push(...rows.recent.map(renderRow))
  if (data.running) timeline.push(
    <Reply key={data.running} taskId={data.running} preview={preview} disconnected={channel.disconnected} beforeAppend={beforeAppend} stick={stick} />,
  )
  return (
    <>
      {header(away && (
        <button type="button" className="pt-link pt-latest" onClick={jumpToLatest}
          aria-label={t("Jump to latest")} title={t("Jump to latest")}>
          <ArrowDownToLine size={19} /><span>{t("Jump to latest")}</span>
        </button>
      ), () => search("dialog"))}
      <div ref={list} className="pt-scroll pt-transcript" data-pi-scroller="" role="region" aria-label={t("Conversation")} tabIndex={0} onScroll={event => {
        const el = event.currentTarget
        const pin = anchor.current
        if (pin?.scroll !== undefined && Math.abs(el.scrollTop - pin.scroll) > 2) align()
        if (nearEnd(el)) {
          // Positioning a hit near the last reply can itself scroll to the
          // bottom. A reader gesture or Jump to latest releases this anchor.
          if (focus && anchor.current?.offset === "match") return
          anchor.current = null
          if (request.current) {
            request.current.abort()
            request.current = null
            setLoading(false)
          }
          if (held) hold(undefined)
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
        <Thread history={data} beforeAppend={beforeAppend} stick={stick}>
          {rows.earlier && <button className="pt-link" onClick={() => void load("earlier")} disabled={loading}>{t("Earlier messages")}</button>}
          {error && <Problem problem={error} />}
          {!timeline.length && <div className="pt-empty">{t("Everyone with access to this project can read this conversation.")}</div>}
          {timeline}
          {readError && <button className="pt-link" onClick={channel.refresh}>{readError} · {t("Retry")}</button>}
        </Thread>
      </div>
      {/* Keep the bounded result pages only while reading a highlighted
          source. Formatting, leaving the hit or closing search drops them. */}
      {(searchView === "dialog" || (searchView === "source" && focus)) && (
        <MessageSearchDialog visible={searchView === "dialog"} client={client} projectId={data.thread.projectId} threadId={path}
          projectRevision={projectRevision} select={openMatch} close={() => search(undefined)} refresh={channel.refresh} />
      )}
    </>
  )
}

function scheduleError(time: ReturnType<typeof scheduleTime>, selected: number | undefined, now = Date.now()) {
  if (!time.times.length) return t("This time does not exist in your time zone. Choose another time.")
  if (selected === undefined) return t("This time occurs twice. Choose the UTC offset.")
  if (selected <= now) return t("Choose a time in the future.")
  return ""
}

const autoSize = typeof CSS !== "undefined" && CSS.supports("field-sizing", "content")

function fitInput(el: HTMLTextAreaElement) {
  const scroll = el.scrollTop
  el.style.height = ""
  if (el.value) el.style.height = el.scrollHeight + "px"
  if (scroll) el.scrollTop = scroll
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
  const { message, scheduled, busy, retry, review } = draft
  const [zone, setZone] = useDeviceTimeZone(scheduled)
  // A new local minute follows the device. Existing tasks and lost receipts
  // retain their exact instant, including any sub-minute part of the due time.
  const fixedDue = draft.submittedDue ?? draft.originalDue
  const time = useMemo(() => {
    if (fixedDue !== undefined) return scheduleTime(toLocalInputValue(fixedDue), zone, fixedDue - fixedDue % 60_000, true)
    return scheduleTime(draft.due, zone, Number(draft.occurrence))
  }, [draft.due, draft.occurrence, fixedDue, zone])
  const { when: due, times } = time
  const ready = channel.connected && channel.threadReady
  // A lost response can leave the source cancelled or dismissed. In that case an
  // unchanged operation ID is the only way to recover its receipt safely.
  const uncertain = !!draft.operationId && !busy
  const status = useTeamData(client, retry && !draft.operationId && ready
    ? client.resource("task", { taskId: retry.taskId }) : undefined, channel.taskStatus)
  const row = status.data
  const matched = !!retry && row?.threadId === path && row.projectId === project.id &&
    row.revision === retry.taskRevision && (retry.replacePending
      ? row.state === retry.replacePending && row.dispatched === null
      : historyStates.some(state => state === row.state))
  const authorized = !retry || (ready && (uncertain || (matched && !status.error && status.generation === channel.taskStatus)))
  const [issue, report] = useState<{ source?: string; problem: TeamProblem; rejected?: boolean }>()
  const local = issue?.source === retry?.taskId ? issue : undefined
  const error = local?.problem ?? draft.rejectedEdit ?? draft.problem
  const setError = (problem?: TeamProblem) => report(problem && { source: retry?.taskId, problem })
  const rejectEdit = (problem: TeamProblem) => {
    if (drafts.get(path) !== draft) return
    // The editor still contains the previous text. Keep it blocked across
    // session changes until a successful edit or an explicit dismissal.
    if (message && !busy && !uncertain) {
      if (draft.rejectedEdit?.message !== problem.message) {
        drafts.put(project.id, project.revision, path, { ...draft, rejectedEdit: problem })
      }
      setError(undefined)
    } else report({ source: retry?.taskId, problem, rejected: true })
  }
  const limit = () => rejectEdit({ message: draftLimitMessage() })
  const input = useRef<HTMLTextAreaElement>(null)
  const sensitive = !!retry && hasTeamCredential(message)
  const blocked = local?.rejected || !!draft.rejectedEdit || error?.privateText
  // Keep editing available when the team service disconnects. A computer
  // may be offline independently and can still receive server-queued work.
  const canSend = ready && !busy && !review && !!message.trim() && authorized && !sensitive && !blocked
  const info = useRef<HTMLDivElement>(null)
  const previousEdit = useRef<string | undefined>(undefined)
  const pendingEdit = retry?.replacePending ? retry.taskId : undefined
  const changed = !!pendingEdit && (!!status.error || (!!row && !matched))
  useLayoutEffect(() => {
    const el = info.current
    if (!el) return
    // An inherited schedule is not a request to edit the date. Start at
    // the warning and cancellation control, including after a conflict.
    const opening = !!pendingEdit && pendingEdit !== previousEdit.current
    previousEdit.current = pendingEdit
    if (changed || ((!scheduled || opening) && !error && !review && !uncertain)) {
      el.scrollTop = 0
      return
    }
    // Editing can shrink the visible viewport separately from the page.
    // Bring the active date or validation message back above the editor.
    const reveal = () => { el.scrollTop = el.scrollHeight }
    reveal()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    return () => observer.disconnect()
  }, [scheduled, error, retry?.taskId, review, uncertain, pendingEdit, changed])
  // Older WebViews need a new measurement when text wraps differently,
  // including after rotation without a keystroke. Ignore our own height changes.
  useLayoutEffect(() => {
    const el = input.current
    if (el && !autoSize) fitInput(el)
  }, [message, path])
  useLayoutEffect(() => {
    const el = input.current
    if (!el || autoSize || typeof ResizeObserver === "undefined") return
    let width: number | undefined
    let frame: number | undefined
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === width) return
      width = entry.contentRect.width
      if (frame === undefined && el.value) frame = requestAnimationFrame(() => {
        frame = undefined
        fitInput(el)
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [path])
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    const position = drafts.position(path)
    if (position) {
      el.setSelectionRange(position.start, position.end, position.direction)
      el.scrollTop = position.top
    } else if (retry?.taskId) {
      el.setSelectionRange(0, 0)
      el.scrollTop = 0
    }
  }, [drafts, path, retry?.taskId])
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    // A task editor can temporarily replace this draft without leaving
    // the session. Back navigation can also unmount a still-focused field.
    const remember = () => {
      const current = drafts.get(path)
      if (!current.message || current.message !== el.value) return
      drafts.remember(path, current, {
        start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, top: el.scrollTop,
      })
    }
    el.addEventListener("blur", remember)
    return () => {
      el.removeEventListener("blur", remember)
      remember()
    }
  }, [drafts, path])
  const change = (patch: Partial<typeof draft>) => {
    if (busy || uncertain || drafts.get(path) !== draft) return
    if (!drafts.put(project.id, project.revision, path, {
      ...draft, ...patch, problem: undefined, review: undefined, operationId: undefined, submittedDue: undefined,
      rejectedEdit: patch.message === undefined ? draft.rejectedEdit : undefined,
    })) return limit()
    setError(undefined)
  }
  const messageInput = sharedInput(value => change({ message: value }), problem => {
    if (problem) rejectEdit(problem)
    else setError(undefined)
  })
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (drafts.get(path) !== draft || !canSend) return
    if (!prompt.is(message)) {
      setError({ message: t("Enter a message of up to 32 KB.") })
      return
    }
    const date = scheduled ? fixedDue ?? time.instant : undefined
    if (scheduled && !draft.operationId) {
      const current = inDeviceZone(time)
      if (current !== time) setZone(current.zone)
      const instant = fixedDue ?? current.instant
      const problem = scheduleError(current, instant)
      if (problem) { setError({ message: problem }); return }
      if (instant !== date) {
        setError({ message: t("Your time zone changed. Review the scheduled time and try again.") })
        return
      }
    }
    const operationId = draft.operationId || crypto.randomUUID()
    if (!drafts.put(project.id, project.revision, path, {
      ...draft, problem: undefined, busy: true, operationId, submittedDue: date,
    })) return limit()
    setError(undefined)
    try {
      const source = retry && { taskId: retry.taskId, taskRevision: retry.taskRevision }
      await client.write("submitTask", { threadId: path }, {
        projectRevision: project.revision, operationId, message, due: date,
        ...(source && retry?.replacePending ? { replacePending: source } : source ? { retryOf: source } : {}),
      })
      drafts.settle(path, operationId, true)
      channel.changed(project.id, "tasks")
    } catch (err) {
      // The member may already be typing in another session. Keep this
      // outcome attached to its original request, including after returning.
      drafts.settle(path, operationId, false, rejectedWrite(err), problemOf(err))
    }
  }
  return (
    <form className="pt-compose" onSubmit={e => void submit(e)}>
      <div ref={info} className="pt-compose-info">
        {retry && !uncertain && (
          <div className="pt-revision">
            <div className="pt-row">
              <strong>{retry.replacePending ? t("Editing a pending request") : t("Editing a previous request")}</strong>
              <button type="button" disabled={busy} className="pt-link" onClick={() => {
                setError(undefined)
                drafts.cancelRevision(path, retry.taskId)
              }}>{t("Cancel editing")}</button>
            </div>
            {status.error ? <button type="button" className="pt-link" onClick={channel.refresh}>{status.error} · {t("Retry")}</button>
              : row && !matched ? <>
                <small className="pt-error" role="alert">{t("This request changed. Open Tasks to check its current status.")}</small>
                {retry.replacePending && <button type="button" className="pt-link" onClick={() => {
                  input.current?.focus()
                  input.current?.select()
                }}>{t("Select edited text")}</button>}
              </> : !busy && !authorized && <small>{t("Loading…")}</small>}
            {retry.replacePending && matched && <small>{t("The original can still run while you edit it.")}</small>}
            {retry.mayHaveRun && <small>{t("The worker may already have received this message. Check the conversation before sending again.")}</small>}
            {retry.wasScheduled && !scheduled && <small>{retry.replacePending
              ? t("The replacement will have no scheduled time.")
              : t("The old schedule was cleared. Choose a new time or send now.")}</small>}
            {retry.held && <small>{drafts.heldReceipt(path)
              ? t("Your earlier request is still unconfirmed. You can review it after sending or cancelling these edits.")
              : t("Your earlier draft will return after you send or cancel.")}</small>}
          </div>
        )}
        <div className="pt-compose-hints">
          {cutoff && !retry && !message && !scheduled && !tasks.some(task => ["queued", "approval", "running"].includes(task.state)) && (
            <button type="button" className="pt-link" disabled={busy} onClick={() => {
              change({ message: t("Continue the previous answer from where it stopped.") })
              input.current?.focus()
            }}>{t("Continue")}</button>
          )}
          {channel.connected && !project.online && <small>{t("Device offline. Messages will wait in the queue.")}</small>}
          {project.approval && <small role="status">{project.reviewerAvailable === false
            ? t("No other member can approve your messages. Ask an administrator to assign another reviewer.")
            : retry?.replacePending ? t("The replacement requires new approval.") : t("Another member must approve each message.")}</small>}
          {tasks.length > 0 && <small role="status">{taskNames[tasks[0].state]} · {t("Tasks")} {tasks.length}</small>}
        </div>
        {scheduled && (
          <div className="pt-field">
            <label className="pt-field">{t("Send at local time")}
              <input type="datetime-local" required value={due} disabled={busy || uncertain}
                onChange={e => {
                  setZone(deviceTimeZone())
                  change({ due: e.target.value, occurrence: "", originalDue: undefined })
                }} />
            </label>
            <small>{zone}{times.length === 1 && ` · ${times[0].offset}`}</small>
            {times.length > 1 && (
              <select aria-label={t("UTC offset")} value={time.instant ?? ""} disabled={busy || uncertain}
                onChange={event => change({ due, occurrence: event.currentTarget.value, originalDue: undefined })}>
                <option value="">{t("UTC offset")}</option>
                {times.map(({ at, offset }) => <option key={at} value={at}>{offset}</option>)}
              </select>
            )}
          </div>
        )}
        {error && <Problem problem={error} />}
        {sensitive && !error?.privateText && (
          <small className="pt-error" role="alert">{t("Remove team keys and codes before sharing this text.")}</small>
        )}
        {blocked && (
          <button type="button" className="pt-link" onClick={() => {
            if (drafts.get(path) !== draft) return
            setError(undefined)
            if (draft.rejectedEdit || draft.problem?.privateText) drafts.put(project.id, project.revision, path, {
              ...draft, rejectedEdit: undefined, problem: draft.problem?.privateText ? undefined : draft.problem,
            })
          }}>{t("Dismiss")}</button>
        )}
        {review ? (
          <div className="pt-revision">
            <div className="pt-row">
              <strong role="status">{uncertain ? t("Unconfirmed") : t("Previous draft restored")}</strong>
              <button type="button" className="pt-link" onClick={() => {
                if (drafts.get(path) !== draft) return
                drafts.put(project.id, project.revision, path, { ...draft, review: undefined })
                input.current?.focus()
              }}>{uncertain ? t("Review unconfirmed request") : t("Resume draft")}</button>
            </div>
          </div>
        ) : uncertain && (
          <Unconfirmed key={draft.operationId} discard={() => {
            if (drafts.get(path) !== draft) return
            setError(undefined)
            if (retry) drafts.cancelRevision(path, retry.taskId)
            else {
              drafts.put(project.id, project.revision, path, { message: "", due: "", scheduled: false })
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
          <textarea rows={1} ref={input} data-auto-size={autoSize || undefined} aria-label={t("Message")} placeholder={t("Message Pi")} readOnly={busy || uncertain} value={message}
            onPaste={event => {
              messageInput.onPaste(event)
              const el = event.currentTarget
              if (event.defaultPrevented || el.readOnly) return
              const length = message.length - (el.selectionEnd - el.selectionStart) + event.clipboardData.getData("text/plain").length
              if (!drafts.fits(path, length)) {
                event.preventDefault()
                limit()
              }
            }}
            onChange={event => {
              if (!drafts.fits(path, event.currentTarget.value.length)) return limit()
              messageInput.onChange(event)
            }}
            onKeyDown={e => {
              if (!retry && !review && !uncertain && e.key === "Enter" && !e.shiftKey &&
                !isImeKey(e.nativeEvent) && window.matchMedia("(pointer:fine)").matches) {
                e.preventDefault()
                // A held IME confirmation may repeat after compositionend.
                if (!e.repeat) e.currentTarget.form?.requestSubmit()
              }
            }} />
          {retry?.replacePending && !uncertain
            ? <button className="pt-action primary pt-replace" type="submit" disabled={!canSend}>{t("Replace request")}</button>
            : <button className="pt-send" type="submit" aria-label={uncertain ? t("Retry") : scheduled ? t("Schedule") : retry ? t("Send again") : t("Send")}
                disabled={!canSend}>
              <ArrowUp size={19} strokeWidth={2.4} />
            </button>}
        </div>
      </div>
    </form>
  )
}
