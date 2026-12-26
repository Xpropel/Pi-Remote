import { historyStates, type RetrySource, type TaskItem } from "./generated/models.ts"

// One instance per authenticated TeamClient. No browser storage, cross-tab
// replication or offline sender. A retry of the same input keeps its request ID.
export type TeamDraft = {
  message: string; due: string; scheduled: boolean; occurrence?: string; submittedDue?: number; operationId?: string; busy?: boolean
  retry?: RetrySource & { held: boolean; wasScheduled: boolean; mayHaveRun: boolean }
  review?: boolean
}
const empty: TeamDraft = { message: "", due: "", scheduled: false }
type Entry = { project: string; revision: number; draft: TeamDraft; held?: TeamDraft }

export class TeamDrafts {
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()

  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => this.listeners.delete(notify)
  }
  get(path: string) { return this.entries.get(path)?.draft || empty }
  private changed() { this.listeners.forEach(listener => listener()) }
  put(project: string, revision: number, path: string, draft: TeamDraft) {
    const prior = this.entries.get(path)
    const held = draft.retry && prior?.project === project && prior.revision === revision &&
      prior.draft.retry?.taskId === draft.retry.taskId ? prior.held : undefined
    if (draft.message || draft.scheduled || draft.retry) this.entries.set(path, { project, revision, draft, held })
    else this.entries.delete(path)
    this.changed()
  }
  // A revision never overwrites an ordinary draft or nests a second
  // recovery. The old request's schedule and operation ID stay behind.
  revise(project: string, revision: number, task: TaskItem, message: string) {
    const path = task.threadId
    const before = this.entries.get(path)
    if (!task.own || !historyStates.some(state => state === task.state) ||
        (before && (before.project !== project || before.revision !== revision))) return "stale"
    if (before?.draft.busy) return "busy"
    const current = before?.draft.retry
    if (current) return current.taskId === task.id && current.taskRevision === task.revision ? "ready" : "other"
    const retry = {
      taskId: task.id, taskRevision: task.revision, held: !!before, wasScheduled: task.due !== null,
      mayHaveRun: task.state === "interrupted" || task.state === "failed",
    }
    this.entries.set(path, { project, revision, draft: { ...empty, message, retry }, held: before?.draft })
    this.changed()
    return "ready"
  }
  private restore(path: string, { project, revision, held }: Entry, submitted = false) {
    // A second tap on Send can arrive after a fast local response. Never
    // let it submit an unrelated draft restored into the same editor.
    if (held) this.entries.set(path, { project, revision, draft: submitted ? { ...held, review: true } : held })
    else this.entries.delete(path)
    this.changed()
  }
  cancelRevision(path: string, taskId: string) {
    const item = this.entries.get(path)
    if (item && !item.draft.busy && item.draft.retry?.taskId === taskId) this.restore(path, item)
  }
  settle(path: string, operationId: string, accepted: boolean, definitive = false) {
    const item = this.entries.get(path)
    if (item?.draft.operationId !== operationId) return
    if (accepted) return this.restore(path, item, true)
    const clear = definitive ? { operationId: undefined, submittedDue: undefined } : {}
    this.entries.set(path, { ...item, draft: { ...item.draft, busy: false, ...clear } })
    this.changed()
  }
  prune(keep: (project: string, path: string, revision: number) => boolean) {
    const count = this.entries.size
    for (const [path, entry] of this.entries) {
      if (!keep(entry.project, path, entry.revision)) this.entries.delete(path)
    }
    if (count !== this.entries.size) this.changed()
  }
}
