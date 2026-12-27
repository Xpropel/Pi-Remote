import { memo, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { Check, X } from "lucide-react"
import { getLanguage, t } from "@/i18n/index"
import {
  describe, has, problemOf, TeamError, type Decision, type Granted, type Pending, type SessionRef, type TaskSection as Section,
  type TaskSummary, type TeamClient, type TeamProblem,
} from "./api"
import { Problem } from "./controls"
import { taskMatches } from "./contract"
import { sharedInput } from "./sharedInput"
import type { Result } from "./generated/contract"
import { activeStates, hasTeamCredential, historyStates, limits, searchKey } from "./generated/models"
import { draftLimitMessage, taskIssues, taskNames } from "./labels"
import { useListReturn, usePager, type ListPlace } from "./Pager"
import { useTeamData, useViewAction, type Channel } from "./useTeam"

type TaskProps = {
  client: TeamClient; channel: Channel; project: Pick<Granted, "id" | "revision" | "bits">
  open: (session: SessionRef) => void
}
const active = (item: Pending) => activeStates.some(state => state === item.state)

export function Tasks({ summary, startReviews, ...props }: TaskProps & { summary: TaskSummary; startReviews: boolean }) {
  const counts = { active: summary.pending.length, reviews: summary.reviews, history: summary.history }
  const sections = (["active", "reviews", "history"] as const).filter(name => counts[name] || (startReviews && name === "reviews"))
  const labels = { active: t("My tasks"), reviews: t("Reviews"), history: t("History") }
  const [selected, select] = useState<Section>(startReviews ? "reviews" : sections[0])
  const current = sections.includes(selected) ? selected : sections[0]
  if (current !== selected) select(current)
  return (
    <>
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
    </>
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
    client.resource(section, { projectId: project.id }, query), channel.tasks, { onData: pager.received })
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
// invalidation. Neither pagination nor other submissions can replace it.
function TaskDetail({ item, client, channel, project, open, close, explain }: TaskProps & {
  item: Pending; explain: boolean; close: () => void
}) {
  const [attempt, retry] = useState(0)
  const task = { taskId: item.id }
  const status = useTeamData(client, client.resource("task", task), channel.tasks + attempt, {
    onData: current => { if (current.state !== item.state || current.revision !== item.revision) close() },
    onMissing: close,
  })
  const long = item.promptBytes > limits.taskPreviewBytes
  const full = useTeamData(client, long ? client.resource("taskPrompt", task, { revision: String(item.revision) }) : undefined,
    attempt, { onMissing: close })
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
      current={channel.connected && current && status.generation === channel.tasks + attempt}
      detail={{ prompt: current ? payload : undefined, explain, error, retry: () => retry(n => n + 1) }}
      refresh={() => channel.changed(project.id, "tasks")} completed={close} />
  )
}

const taskDate = new Intl.DateTimeFormat(getLanguage(), { dateStyle: "medium", timeStyle: "long" })
const TaskStamp = memo(function TaskStamp({ state, time }: { state: Pending["state"]; time: number }) {
  return <small>{taskNames[state]} · <time dateTime={new Date(time).toISOString()}>{taskDate.format(time)}</time></small>
})

const TaskCard = memo(function TaskCard({ item, client, project, current, refresh, open, detail, show, completed }: Omit<TaskProps, "channel"> & {
  item: Pending; current: boolean; refresh: () => void; detail?: Detail; completed?: () => void
  show?: (item: Pending, button: HTMLButtonElement, explain: boolean) => void
}) {
  const [busy, setBusy] = useState(false)
  const [reason, explain] = useState<string | null>(detail?.explain ? "" : null)
  const [confirming, confirmDismissal] = useState(false)
  const [problem, setProblem] = useState<TeamProblem>()
  const write = useViewAction(client)
  const long = item.promptBytes > limits.taskPreviewBytes
  const separate = long || item.preview.split(/\r\n|[\r\n\u2028\u2029]/, 9).length > 8
  const complete = detail?.prompt
  const waiting = (separate || !!detail) && !complete
  const sensitive = hasTeamCredential(complete?.prompt ?? item.preview)
  const needsPrompt = waiting && !item.own
  const decide = async (action: Decision) => {
    if (busy || needsPrompt || !current || problem?.privateText || (sensitive && action === "approve")) return
    if (reason !== null && (action !== "reject" || !reason.trim())) return
    setBusy(true)
    setProblem(undefined)
    try {
      // A retry of a lost response reuses the same decision and snapshot.
      // A newer state requires a fresh decision on the updated row.
      await write("decideTask", { taskId: item.id }, {
        action, operationId: item.id + "_" + item.revision + "_" + action,
        taskRevision: item.revision, projectRevision: project.revision,
        ...(complete?.reviewId ? { reviewId: complete.reviewId } : {}),
        ...(reason ? { rejectionReason: reason.trim() } : {}),
      })
      if (action === "dismiss" && !client.drafts.get(item.threadId).retry?.replacePending) {
        client.drafts.cancelRevision(item.threadId, item.id)
      }
      refresh()
      completed?.()
    } catch (err) {
      if (err instanceof TeamError && [403, 404, 409].includes(err.status)) refresh()
      setProblem(problemOf(err))
    } finally { setBusy(false) }
  }
  const pending = active(item)
  const checking = !item.own && !current
  const time = pending && item.due ? item.due : item.updated ?? item.created
  const showThread = () => open({ id: item.threadId, title: item.title })
  const editable = item.own && !waiting && item.state !== "running" && has(project.bits, "prompt") &&
    (!pending || item.due === null || has(project.bits, "schedule"))
  const edit = () => {
    if (busy || !current || !editable) return
    const status = client.drafts.revise(project.id, project.revision, item, complete?.prompt ?? item.preview)
    if (status === "ready") showThread()
    else setProblem({ message: status === "limit" ? draftLimitMessage() : status === "busy" ? t("Request in progress") : status === "other"
      ? t("Finish editing the other request in this session first.")
      : t("This request changed. Open Tasks to check its current status.") })
  }
  const editAction = editable && (
    <button type="button" className="pt-action" disabled={busy || !current} onClick={edit}>{t("Edit request")}</button>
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
            <input type="text" value={reason} autoComplete="off" disabled={busy} maxLength={limits.rejectionUnits}
              {...sharedInput(explain, setProblem)} />
          </label>
          <small>{t("The requester will see this reason until they dismiss the task.")}</small>
          <button className="pt-link pt-note-toggle" disabled={busy} onClick={() => {
            explain(null)
            setProblem(undefined)
          }}>{t("Discard reason")}</button>
        </div>
      ) : !needsPrompt && (
        <button className="pt-link pt-note-toggle" disabled={busy || !current}
          data-list-row={item.id} onClick={event => detail ? explain("") : show?.(item, event.currentTarget, true)}>{t("Add a reason")}</button>
      ))}
      {problem && <Problem problem={problem} />}
      {confirming && <small>{t("Remove this task, its saved request and any rejection reason from your history?")}</small>}
      <div className="pt-row pt-task-actions">
        {item.own ? pending ? (
          <>
            <button className="pt-link" disabled={busy || !current} onClick={() => void decide("cancel")}>{t("Cancel")}</button>
            {editAction}
          </>
        ) : confirming ? (
          <>
            <button className="pt-link" disabled={busy} onClick={() => confirmDismissal(false)}>{t("Cancel")}</button>
            <button className="pt-action destructive" disabled={busy || !current} onClick={() => void decide("dismiss")}>{t("Dismiss")}</button>
          </>
        ) : (
          <>
            <button className="pt-link" disabled={busy || !current} onClick={() => confirmDismissal(true)}>{t("Dismiss")}</button>
            {editAction}
          </>
        ) : (
          <>
            <button className="pt-action" disabled={busy || !current || needsPrompt || problem?.privateText || (reason !== null && !reason.trim())}
              onClick={() => void decide("reject")}><X size={16} />{t("Reject")}</button>
            <button className="pt-action primary" disabled={busy || !current || needsPrompt || sensitive || reason !== null}
              onClick={() => void decide("approve")}><Check size={16} />{t("Approve")}</button>
          </>
        )}
      </div>
    </div>
  )
})
