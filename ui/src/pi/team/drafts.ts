// One instance per authenticated TeamClient. No browser storage, cross-tab
// replication or offline sender. A retry of the same input keeps its request ID.
export type TeamDraft = {
  message: string; due: string; scheduled: boolean; occurrence?: string; submittedDue?: number; operationId?: string; busy?: boolean
}
const empty: TeamDraft = { message: "", due: "", scheduled: false }

export class TeamDrafts {
  private entries = new Map<string, { project: string; revision: number; draft: TeamDraft }>()
  private listeners = new Set<() => void>()

  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => this.listeners.delete(notify)
  }
  get(path: string) { return this.entries.get(path)?.draft || empty }
  private changed() { this.listeners.forEach(listener => listener()) }
  put(project: string, revision: number, path: string, draft: TeamDraft) {
    if (draft.message || draft.scheduled) this.entries.set(path, { project, revision, draft })
    else this.entries.delete(path)
    this.changed()
  }
  settle(path: string, operationId: string, accepted: boolean) {
    const item = this.entries.get(path)
    if (item?.draft.operationId !== operationId) return
    if (accepted) this.entries.delete(path)
    else this.entries.set(path, { ...item, draft: { ...item.draft, busy: false } })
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
