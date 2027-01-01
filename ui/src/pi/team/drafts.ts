import type { Resource, TeamProblem } from "./api.ts"
import type { Result } from "./generated/contract.ts"
import { has, historyStates, limits, type RetrySource, type TaskItem } from "./generated/models.ts"

// One instance per authenticated TeamClient. No browser storage, cross-tab
// replication or offline sender. A retry of the same input keeps its request ID.
export type TeamDraft = {
  message: string; due: string; scheduled: boolean; occurrence?: string; submittedDue?: number; operationId?: string; busy?: boolean
  retry?: RetrySource & { held: boolean; wasScheduled: boolean; mayHaveRun: boolean; replacePending?: "queued" | "approval" }
  originalDue?: number
  review?: boolean; problem?: TeamProblem; rejectedEdit?: TeamProblem
}
const empty: TeamDraft = { message: "", due: "", scheduled: false }
type Position = { start: number; end: number; direction: "forward" | "backward" | "none"; top: number }
type Entry = {
  project: string; revision: number; draft: TeamDraft; held?: TeamDraft
  position?: Position; heldPosition?: Position
}
type Counts = { draft: number; unconfirmed: number; sending: number }
const noDrafts: Counts = { draft: 0, unconfirmed: 0, sending: 0 }
// Editing a temporarily oversized prompt is allowed. Bound retained text
// without encoding an entire multilingual draft on every keystroke.
export const draftLimits = { sessions: 256, messageUnits: 2 * limits.promptBytes, totalUnits: 4 * 1024 * 1024 }
function units(entry?: Entry) {
  return (entry?.draft.message.length ?? 0) + (entry?.held?.message.length ?? 0)
}
export type DraftPhase = "sending" | "unconfirmed" | "failed" | "draft"
function phase(draft?: TeamDraft): DraftPhase | undefined {
  if (!draft) return undefined
  if (draft.busy) return "sending"
  if (draft.operationId) return "unconfirmed"
  return draft.problem ? "failed" : "draft"
}
export type DraftCounts = Readonly<Counts>

export class TeamDrafts {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  private notices = new Set<() => void>()
  private total = noDrafts
  private projects = new Map<string, Counts>()
  private used = 0

  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => this.listeners.delete(notify)
  }
  subscribeStatus = (notify: () => void) => {
    this.notices.add(notify)
    return () => this.notices.delete(notify)
  }
  counts = (): DraftCounts => this.total
  project(project: string, revision: number): DraftCounts {
    return this.projects.get(project + "/" + revision) ?? noDrafts
  }
  status(project: string, revision: number, path: string) {
    const entry = this.entries.get(path)
    if (!entry || entry.project !== project || entry.revision !== revision) return undefined
    return entry.held?.operationId ? "unconfirmed" : phase(entry.draft)
  }
  heldReceipt(path: string) { return !!this.entries.get(path)?.held?.operationId }
  get(path: string) { return this.entries.get(path)?.draft || empty }
  // Remember only editor coordinates, with the same lifetime as the draft.
  // Leaving the editor does not change its contents or any directory badge.
  position(path: string) { return this.entries.get(path)?.position }
  remember(path: string, draft: TeamDraft, position: Position) {
    const entry = this.entries.get(path)
    if (entry?.draft === draft && draft.message) entry.position = position
  }
  // A deletion event can be missed while offline. Reconcile only with a
  // complete directory the user opens anyway. Do not send draft identifiers,
  // retain draft bodies in a request, or delete newer sessions on a late read.
  directory<T extends Result<"projects"> | Result<"threads">>(source: Resource<T>, unfiltered: boolean): Resource<T> {
    if (!unfiltered) return source
    return { key: source.key, read: async (signal, previous) => {
      if (!this.entries.size) return source.read(signal, previous)
      const known = new Map<string, number>()
      this.entries.forEach((entry, path) => known.set(path, entry.revision))
      const data = await source.read(signal, previous)
      if (signal.aborted || data.page.next || data.page.previous) return data
      if ("projectId" in data) {
        const current = new Set(data.items.map(item => item.id))
        this.prune((project, path, revision) =>
          known.get(path) !== revision || project !== data.projectId || current.has(path))
      } else {
        const current = new Map(data.items.map(item => [item.id, item]))
        this.prune((project, path, revision) => {
          const row = current.get(project)
          return known.get(path) !== revision || !!row && row.revision === revision && has(row.bits, "prompt")
        })
      }
      return data
    } }
  }
  fits(path: string, length: number) {
    const current = this.entries.get(path)
    return length <= draftLimits.messageUnits && this.used - (current?.draft.message.length ?? 0) + length <= draftLimits.totalUnits &&
      (!!current || !length || this.entries.size < draftLimits.sessions)
  }
  private changed(status: boolean) {
    // Refresh row badges only when a status changes. Ordinary typing only
    // notifies the visible editor, even in a directory of hundreds of drafts.
    if (status) {
      this.projects.clear()
      const total = { ...noDrafts }
      for (const entry of this.entries.values()) {
        const scope = entry.project + "/" + entry.revision
        const counts = this.projects.get(scope) ?? { ...noDrafts }
        for (const draft of [entry.draft, entry.held]) {
          if (!draft) continue
          const key = draft.busy ? "sending" : draft.operationId ? "unconfirmed" : "draft"
          counts[key]++
          total[key]++
        }
        this.projects.set(scope, counts)
      }
      this.total = total
      this.notices.forEach(listener => listener())
    }
    this.listeners.forEach(listener => listener())
  }
  private save(path: string, next?: Entry) {
    const prior = this.entries.get(path)
    if (!prior && !next) return true
    const used = this.used - units(prior) + units(next)
    if (next && (next.draft.message.length > draftLimits.messageUnits || used > draftLimits.totalUnits ||
      (!prior && this.entries.size >= draftLimits.sessions))) return false
    if (next) this.entries.set(path, next)
    else this.entries.delete(path)
    this.used = used
    this.changed(prior?.project !== next?.project || prior?.revision !== next?.revision ||
      phase(prior?.draft) !== phase(next?.draft) || phase(prior?.held) !== phase(next?.held))
    return true
  }
  put(project: string, revision: number, path: string, draft: TeamDraft) {
    const prior = this.entries.get(path)
    const same = prior?.project === project && prior.revision === revision &&
      prior.draft.retry?.taskId === draft.retry?.taskId ? prior : undefined
    return this.save(path, draft.message || draft.scheduled || draft.retry ? {
      project, revision, draft, held: same?.held, heldPosition: same?.heldPosition,
      position: same?.position && same.draft.message === draft.message ? same.position : undefined,
    } : undefined)
  }
  // A revision never overwrites an ordinary draft or nests a second
  // recovery. A pending edit keeps the original instant, including seconds
  // and the UTC offset at a repeated local hour. A history retry starts fresh.
  revise(project: string, revision: number, task: TaskItem, message: string) {
    const path = task.threadId
    const before = this.entries.get(path)
    const pending = task.state === "queued" || task.state === "approval" ? task.state : undefined
    if (!task.own || (!pending && !historyStates.some(state => state === task.state)) ||
        (before && (before.project !== project || before.revision !== revision))) return "stale"
    if (before?.draft.busy) return "busy"
    const current = before?.draft.retry
    if (current) return current.taskId === task.id && current.taskRevision === task.revision ? "ready" : "other"
    const retry = {
      taskId: task.id, taskRevision: task.revision, held: !!before, wasScheduled: task.due !== null,
      mayHaveRun: task.state === "interrupted" || task.state === "failed",
      ...(pending ? { replacePending: pending } : {}),
    }
    const schedule = pending && task.due !== null ? { scheduled: true, originalDue: task.due } : {}
    return this.save(path, {
      project, revision, draft: { ...empty, message, retry, ...schedule }, held: before?.draft, heldPosition: before?.position,
    }) ? "ready" : "limit"
  }
  private restore(path: string, { project, revision, held, heldPosition }: Entry, submitted = false) {
    // A second tap on Send can arrive after a fast local response. Never
    // let it submit an unrelated draft restored into the same editor.
    this.save(path, held ? { project, revision, draft: submitted ? { ...held, review: true } : held, position: heldPosition } : undefined)
  }
  cancelRevision(path: string, taskId: string) {
    const item = this.entries.get(path)
    if (item && !item.draft.busy && item.draft.retry?.taskId === taskId) this.restore(path, item)
  }
  settle(path: string, operationId: string, accepted: boolean, definitive = false, problem?: TeamProblem) {
    const item = this.entries.get(path)
    if (item?.draft.operationId !== operationId) return
    if (accepted) return this.restore(path, item, true)
    const clear = definitive ? { operationId: undefined, submittedDue: undefined } : {}
    const draft = { ...item.draft, busy: false, ...clear }
    // A rejected send can use a fresh operation ID. Keep its chosen
    // instant until the user edits the schedule, even after a zone change.
    if (definitive && item.draft.submittedDue !== undefined) draft.originalDue = item.draft.submittedDue
    if (problem) draft.problem = problem
    else delete draft.problem
    this.save(path, { ...item, draft })
  }
  prune(keep: (project: string, path: string, revision: number) => boolean) {
    const count = this.entries.size
    for (const [path, entry] of this.entries) {
      if (!keep(entry.project, path, entry.revision)) {
        this.entries.delete(path)
        this.used -= units(entry)
      }
    }
    if (count !== this.entries.size) this.changed(true)
  }
}
