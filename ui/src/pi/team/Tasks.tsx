import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { Check, X } from "lucide-react"
import { getLanguage, t } from "@/i18n/index"
import {
  describe, has, problemOf, rejectedWrite, TeamError, type Decision, type Granted, type Pending, type SessionRef, type TaskSection as Section,
  type TaskSummary, type TeamClient, type TeamProblem,
} from "./api"
import { Problem } from "./controls"
import { taskMatches } from "./contract"
import type { TeamDraft } from "./drafts"
import { sharedInput } from "./sharedInput"
import type { Body, Result } from "./generated/contract"
import { activeStates, hasTeamCredential, historyStates, limits, searchKey } from "./generated/models"
import { draftLimitMessage, taskIssues, taskNames } from "./labels"
import { useListReturn, usePager, type ListPlace } from "./Pager"
import { useTeamData, useViewAction, type Channel } from "./useTeam"
import { useDeviceTimeZone } from "./useDeviceTimeZone"

type TaskProps = {
  client: TeamClient; channel: Channel; project: Pick<Granted, "id" | "revision" | "bits">
  open: (session: SessionRef) => void
}
const active = (item: Pending) => activeStates.some(state => state === item.state)
const TaskDates = createContext<Intl.DateTimeFormat | null>(null)

export function Tasks({ summary, startReviews, ...props }: TaskProps & { summary: TaskSummary; startReviews: boolean }) {
  const [timeZone] = useDeviceTimeZone()
  const dates = useMemo(() => new Intl.DateTimeFormat(getLanguage(), { dateStyle: "medium", timeStyle: "long", timeZone }), [timeZone])
  const counts = { active: summary.pending.length, reviews: summary.reviews, history: summary.history }
  const sections = (["active", "reviews", "history"] as const).filter(name => counts[name] || (startReviews && name === "reviews"))
  const labels = { active: t("My tasks"), reviews: t("Reviews"), history: t("History") }
  const [selected, select] = useState<Section>(startReviews ? "reviews" : sections[0])
  const current = sections.includes(selected) ? selected : sections[0]
  if (current !== selected) select(current)
  return (
    <TaskDates.Provider value={dates}>
      {sections.length > 1 && (
        <nav className="pt-tabs pt-task-tabs" aria-label={t("Tasks")}>
          {sections.map(section => (
            <button key={section} type="button" aria-pressed={section === current} onClick={() => select(section)}>
              {labels[section]} <span className="pt-count">{counts[section]}</span>
            </button>
          ))}
        </nav>
      )}
      {sections.map(section => counts[section] ? (
        <TaskSection key={section} {...props} section={section} total={counts[section]} selected={section === current} />
      ) : null)}
      {!counts[current] && <p>{t("No reviews pending")}</p>}
    </TaskDates.Provider>
  )
}

type SectionProps = TaskProps & { section: Section; total: number }
type Status = Pending["state"] | ""

// Retain only navigation while switching tabs. Unmount the reader, its
// results, open prompt and decision form as soon as the tab is hidden.
function TaskSection({ selected, ...props }: SectionProps & { selected: boolean }) {
  const pager = usePager()
  const [status, filter] = useState<Status>("")
  const place = useRef<ListPlace>(null)
  return selected ? <TaskList {...props} pager={pager} status={status} filter={filter} place={place} /> : null
}

function TaskList({ client, channel, project, section, total, open, pager, status, filter, place }: SectionProps & {
  pager: ReturnType<typeof usePager>; status: Status; filter: (value: Status) => void; place: RefObject<ListPlace | null>
}) {
  const [focus, inspect] = useState<{ item: Pending; explain: boolean }>()
  const hide = useRef<HTMLButtonElement>(null)
  // A complete section can be filtered immediately. For paged sections
  // the service applies both filters before choosing the 40 visible rows.
  const paged = total > limits.page || !!pager.position
  const query = paged ? { ...pager.query, ...(status ? { state: status } : {}) } : {}
  const { data, error, generation } = useTeamData(client, focus ? undefined :
    client.resource(section, { projectId: project.id }, query), channel.tasks, { onData: pager.received, paused: !channel.connected })
  // A new task can shift every row while the reader has the complete
  // request open. Restore the invoking control on the refreshed page.
  const { frame: list, remember } = useListReturn(JSON.stringify([pager.query, status]), !focus && !!data, place)
  const lastPage = useRef({ position: pager.position, filter: pager.filter, status })
  useLayoutEffect(() => {
    list.current?.scrollTo(0, 0)
    const last = lastPage.current
    // A filter change also resets the cursor. Keep the input focused then.
    if (last.position !== pager.position && last.filter === pager.filter && last.status === status) {
      list.current?.focus({ preventScroll: true })
    }
    lastPage.current = { position: pager.position, filter: pager.filter, status }
    if (focus) hide.current?.focus({ preventScroll: true })
  }, [pager.position, pager.filter, focus, status, list])
  // A replacement can leave the review count unchanged. Hide the text
  // while disconnected or revalidating. Keep its height so unrelated
  // activity does not move a reader through a long request.
  useLayoutEffect(() => {
    if (section !== "reviews" || !list.current || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        if (target instanceof HTMLElement && !target.hasAttribute("data-checking")) {
          target.style.setProperty("--pt-review-height", contentRect.height + "px")
        }
      }
    })
    for (const body of list.current.querySelectorAll(".pt-task > p")) observer.observe(body)
    return () => observer.disconnect()
  }, [list, section, data, focus])
  const states = section === "active" ? activeStates : historyStates
  const items = data?.items ?? []
  const term = searchKey(pager.filter)
  const found = !paged && term ? items.filter(item => taskMatches(item, term, section === "reviews")) : items
  const visible = !paged && status ? found.filter(item => item.state === status) : found
  const filterable = section !== "reviews" && (status || paged || items.some(item => item.state !== items[0].state))
  const title = section === "active" ? t("My active tasks") : section === "reviews" ? t("Review requests") : t("Task history")
  // Workspace callbacks change as other resources arrive. Rows only need
  // the latest handlers on a click, not a new render of every task preview.
  const { id, revision, bits } = project
  const cardProject = useMemo(() => ({ id, revision, bits }), [id, revision, bits])
  const handlers = useRef({ open, changed: channel.changed, remember })
  useLayoutEffect(() => { handlers.current = { open, changed: channel.changed, remember } })
  const actions = useMemo(() => ({
    open: (session: SessionRef) => handlers.current.open(session),
    refresh: () => handlers.current.changed(id, "tasks"),
    show: (item: Pending, button: HTMLButtonElement, explain: boolean) => {
      handlers.current.remember(button, true)
      inspect({ item, explain })
    },
  }), [id])
  const close = () => {
    list.current?.focus({ preventScroll: true })
    inspect(undefined)
  }
  return (
    <section className="pt-stack pt-scroll pt-task-list" data-task-section={section} ref={list} aria-label={title}
      tabIndex={0} aria-busy={!focus && !error && generation !== channel.tasks}>
      <div className="pt-row pt-task-head">
        <h3>{title} · {total}</h3>
        {focus ? <button ref={hide} className="pt-link" type="button" onClick={close}>{t("Hide full request")}</button>
          : pager.controls(data?.page)}
      </div>
      {focus ? (
        <TaskDetail {...focus} client={client} channel={channel} project={project} open={open} close={close} />
      ) : (
        <>
          {error && <button className="pt-link" onClick={channel.refresh}>{error} · {t("Retry")}</button>}
          {!data && !error && <p role="status">{t("Loading…")}</p>}
          {(total > 1 || pager.filter) && pager.search(section === "reviews" ? t("Search by title or author") : t("Search session titles"))}
          {filterable && (
            <div className="pt-stack compact pt-task-filter">
              <label>
                <span>{t("Status")}</span>
                <select value={status} onChange={event => {
                  pager.first()
                  filter(event.currentTarget.value as Status)
                }}>
                  <option value="">{t("All")}{!paged && " · " + found.length}</option>
                  {states.map(state => (
                    <option key={state} value={state}>{taskNames[state]}{!paged && " · " + found.filter(item => item.state === state).length}</option>
                  ))}
                </select>
              </label>
            </div>
          )}
          {(status || pager.filter) && data && <small role="status">{!visible.length ? t("No matching results")
            : paged ? t("{0} results", [data.total]) : t("Showing {0} of {1} tasks", [visible.length, total])}</small>}
          {visible.map(item => (
            <TaskCard key={item.id + item.revision} item={item} client={client} project={cardProject}
              current={channel.connected && !error && generation === channel.tasks} {...actions} />
          ))}
        </>
      )}
    </section>
  )
}

type Prompt = Result<"taskPrompt">
type Detail = { prompt?: Prompt; explain: boolean; error?: string; retry: () => void }

// A long request can move off its original page while someone reads it.
// Fetch its body once. Recheck this task's small status document on each
// change that can affect an existing task. New submissions only move the list.
function TaskDetail({ item, client, channel, project, open, close, explain }: TaskProps & {
  item: Pending; explain: boolean; close: () => void
}) {
  const [attempt, retry] = useState(0)
  const task = { taskId: item.id }
  const status = useTeamData(client, client.resource("task", task), channel.taskStatus + attempt, {
    paused: !channel.connected,
    onData: current => { if (current.state !== item.state || current.revision !== item.revision) close() },
    onMissing: close,
  })
  const long = item.promptBytes > limits.taskPreviewBytes
  const full = useTeamData(client, long ? client.resource("taskPrompt", task, { revision: String(item.revision) }) : undefined,
    attempt, { onMissing: close, paused: !channel.connected })
  const row = status.data
  // Even a tiny payload can occupy hundreds of lines. Its authenticated
  // preview is already complete, so only the status needs to be rechecked.
  const payload = useMemo<Prompt | undefined>(() => long ? full.data : {
    taskId: item.id, threadId: item.threadId, projectId: project.id,
    revision: item.revision, prompt: item.preview, reviewId: null, rejectionReason: item.rejectionReason,
  }, [full.data, item, long, project.id])
  const matches = useMemo(() => payload && payload.threadId === item.threadId && payload.projectId === project.id &&
    payload.rejectionReason === item.rejectionReason &&
    payload.prompt.startsWith(item.preview) && new TextEncoder().encode(payload.prompt).byteLength === item.promptBytes &&
    (item.own || !long ? payload.reviewId === null : !!payload.reviewId), [payload, item, project.id, long])
  const invalid = (payload && !matches) || (row && (row.threadId !== item.threadId || row.projectId !== project.id))
  const error = status.error || full.error || (invalid ? describe(new TeamError("invalid_response")) : undefined)
  const current = !error && !!row && row.revision === item.revision && row.state === item.state && !!matches
  return (
    <TaskCard client={client} project={project} open={open} item={item}
      current={channel.connected && current && status.generation === channel.taskStatus + attempt}
      detail={{ prompt: current ? payload : undefined, explain, error, retry: () => retry(n => n + 1) }}
      refresh={() => channel.changed(project.id, "tasks")} completed={close} />
  )
}

const TaskStamp = memo(function TaskStamp({ state, time }: { state: Pending["state"]; time: number }) {
  const taskDate = useContext(TaskDates)!
  return <small>{taskNames[state]} · <time dateTime={new Date(time).toISOString()}>{taskDate.format(time)}</time></small>
})

// Only an open confirmation needs to follow a local edit. A send may be
// settling while Tasks is open. Never show the private draft in the list.
function DismissChoice({ client, item, locked, disabled, cancel, dismiss }: {
  client: TeamClient; item: Pending; locked: boolean; disabled: boolean
  cancel: () => void; dismiss: (edit?: TeamDraft) => void
}) {
  const draft = useSyncExternalStore(client.drafts.subscribe, () => client.drafts.get(item.threadId))
  const edit = draft.retry?.taskId === item.id && !draft.retry.replacePending ? draft : undefined
  return (
    <>
      {edit && <small role="status">{edit.busy ? t("Request in progress") : edit.operationId
        ? t("This will also discard your unconfirmed edit. A request received by the server can still run.")
        : t("This will also discard your unsent edits to this request.")}</small>}
      <button className="pt-link" disabled={locked} onClick={cancel}>{t("Cancel")}</button>
      <button className="pt-action destructive" disabled={disabled || edit?.busy} onClick={() => dismiss(edit)}>
        {edit ? t("Discard edits and dismiss") : t("Dismiss")}
      </button>
    </>
  )
}

const TaskCard = memo(function TaskCard({ item, client, project, current, refresh, open, detail, show, completed }: Omit<TaskProps, "channel"> & {
  item: Pending; current: boolean; refresh: () => void; detail?: Detail; completed?: () => void
  show?: (item: Pending, button: HTMLButtonElement, explain: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const [reason, explain] = useState<string | null>(detail?.explain ? "" : null)
  const [confirming, confirmDismissal] = useState(false)
  const [problem, setProblem] = useState<TeamProblem>()
  const [unconfirmed, setUnconfirmed] = useState<Body<"decideTask">>()
  const locked = busy || !!unconfirmed
  const notice = useRef<HTMLDivElement>(null)
  const buttons = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // Keep the actions in reach when the notice appears above them. A late
    // response must not pull a reviewer back from a different card.
    const y = notice.current?.getBoundingClientRect().top
    const view = notice.current?.closest(".pt-task-list")?.getBoundingClientRect()
    if (view && y !== undefined && y >= view.top && y < view.bottom) buttons.current?.scrollIntoView({ block: "nearest" })
  }, [problem])
  const write = useViewAction(client)
  const long = item.promptBytes > limits.taskPreviewBytes
  const separate = long || item.preview.split(/\r\n|[\r\n\u2028\u2029]/, 9).length > 8
  const complete = detail?.prompt
  const waiting = (separate || !!detail) && !complete
  const sensitive = hasTeamCredential(complete?.prompt ?? item.preview)
  const needsPrompt = waiting && !item.own
  const blocked = (action: Decision) => busy || needsPrompt || !current || problem?.privateText ||
    (!!unconfirmed && action !== unconfirmed.action) || (sensitive && action === "approve") ||
    (reason !== null && (action !== "reject" || !reason.trim()))
  const decide = async (action: Decision, discard?: TeamDraft) => {
    if (blocked(action) || (discard && (discard.busy || client.drafts.get(item.threadId) !== discard))) return
    // The receipt binds the reviewer, task revision and private reason.
    // Preserve the exact decision until its outcome is known or this row
    // is replaced by a fresh review.
    const body = unconfirmed ?? {
      action, operationId: item.id + "_" + item.revision + "_" + action,
      taskRevision: item.revision, projectRevision: project.revision,
      ...(complete?.reviewId ? { reviewId: complete.reviewId } : {}),
      ...(reason ? { rejectionReason: reason.trim() } : {}),
    }
    setBusy(true)
    setProblem(undefined)
    try {
      await write("decideTask", { taskId: item.id }, body)
      setUnconfirmed(undefined)
      // A late receipt cannot authorize discarding a different local edit.
      if (action === "dismiss" && discard && client.drafts.get(item.threadId) === discard) {
        client.drafts.cancelRevision(item.threadId, item.id)
      }
      refresh()
      completed?.()
    } catch (err) {
      if (err instanceof TeamError && [403, 404, 409].includes(err.status)) refresh()
      const uncertain = !rejectedWrite(err)
      setUnconfirmed(uncertain ? body : undefined)
      const issue = problemOf(err)
      if (uncertain) {
        const message = t("No confirmation received. Retry the same request to check its status.")
        issue.message = err instanceof TeamError ? issue.message + " " + message : message
      }
      setProblem(issue)
    } finally { setBusy(false) }
  }
  const pending = active(item)
  const checking = !item.own && !current
  const time = pending && item.due ? item.due : item.updated ?? item.created
  const showThread = () => open({ id: item.threadId, title: item.title })
  const editable = item.own && !waiting && item.state !== "running" && has(project.bits, "prompt") &&
    (!pending || item.due === null || has(project.bits, "schedule"))
  const edit = () => {
    if (locked || !current || !editable) return
    const status = client.drafts.revise(project.id, project.revision, item, complete?.prompt ?? item.preview)
    if (status === "ready") showThread()
    else setProblem({ message: status === "limit" ? draftLimitMessage() : status === "busy" ? t("Request in progress") : status === "other"
      ? t("Finish editing the other request in this session first.")
      : t("This request changed. Open Tasks to check its current status.") })
  }
  const editAction = editable && (
    <button type="button" className="pt-action" disabled={locked || !current} onClick={edit}>{t("Edit request")}</button>
  )
  return (
    <div className="pt-task pt-stack compact">
      <div className="pt-row">
        <strong><bdi>{item.title}</bdi> · <bdi>{item.author}</bdi></strong>
        <button type="button" className="pt-link pt-open-thread" disabled={busy} onClick={showThread}>{t("Open session")}</button>
      </div>
      <TaskStamp state={item.state} time={time} />
      {item.issue && <small>{taskIssues[item.issue]}</small>}
      {!checking && sensitive && <small className="pt-error">{t("Remove team keys and codes before sharing this text.")}</small>}
      <p data-preview={!checking && separate && !complete || undefined} data-full={!checking && !!complete || undefined}
        data-checking={checking || undefined}>
        {checking ? <span>{t("Refreshing…")}</span> : complete?.prompt ?? item.preview + (long ? "…" : "")}
      </p>
      {waiting && (
        <div className="pt-stack compact">
          {needsPrompt && separate && <small>{t("Read the full request before deciding.")}</small>}
          {detail?.error ? (
            <button type="button" className="pt-link" onClick={detail.retry}>{detail.error} · {t("Retry")}</button>
          ) : detail ? <small>{t("Loading…")}</small>
            : <button type="button" className="pt-link" disabled={busy || checking} data-list-row={item.id}
                onClick={event => show?.(item, event.currentTarget, false)}>{t("View full request")}</button>}
        </div>
      )}
      {item.rejectionReason && (
        <div className="pt-note">
          <small>{t("Rejection reason")}</small>
          <p><bdi>{item.rejectionReason}</bdi></p>
        </div>
      )}
      {!item.own && (reason !== null ? (
        <div className="pt-stack compact">
          <label className="pt-field">
            {t("Rejection reason")}
            <input type="text" value={reason} autoComplete="off" disabled={busy} readOnly={!!unconfirmed} maxLength={limits.rejectionUnits}
              {...sharedInput(explain, setProblem)} />
          </label>
          <small>{t("The requester will see this reason until they dismiss the task.")}</small>
          <button className="pt-link pt-note-toggle" disabled={locked} onClick={() => {
            explain(null)
            setProblem(undefined)
          }}>{t("Discard reason")}</button>
        </div>
      ) : !needsPrompt && (
        <button className="pt-link pt-note-toggle" disabled={locked || !current}
          data-list-row={item.id} onClick={event => detail ? explain("") : show?.(item, event.currentTarget, true)}>{t("Add a reason")}</button>
      ))}
      {problem && (unconfirmed ? (
        <div ref={notice} className="pt-row pt-decision-check">
          <Problem problem={problem} />
          <button className="pt-link" disabled={busy || !current} onClick={refresh}>{t("Refresh")}</button>
        </div>
      ) : <Problem problem={problem} />)}
      {confirming && <small>{t("Remove this task, its saved request and any rejection reason from your history?")}</small>}
      {/* A completed task can disappear between taps, leaving a different
          decision under the same finger. Keep distinct taps and keyboard
          activation available without a timeout on the whole queue. */}
      <div className="pt-row pt-task-actions" ref={buttons} onClickCapture={event => {
        if (event.detail > 1) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}>
        {item.own ? pending ? (
          <>
            <button className="pt-link" disabled={blocked("cancel")} onClick={() => void decide("cancel")}>{t("Cancel")}</button>
            {editAction}
          </>
        ) : confirming ? (
          <DismissChoice client={client} item={item} locked={locked} disabled={blocked("dismiss")}
            cancel={() => confirmDismissal(false)} dismiss={edit => void decide("dismiss", edit)} />
        ) : (
          <>
            <button className="pt-link" disabled={busy || !current} onClick={() => confirmDismissal(true)}>{t("Dismiss")}</button>
            {editAction}
          </>
        ) : (
          <>
            <button className="pt-action" disabled={blocked("reject")}
              onClick={() => void decide("reject")}><X size={16} />{t("Reject")}</button>
            <button className="pt-action primary" disabled={blocked("approve")}
              onClick={() => void decide("approve")}><Check size={16} />{t("Approve")}</button>
          </>
        )}
      </div>
    </div>
  )
})
