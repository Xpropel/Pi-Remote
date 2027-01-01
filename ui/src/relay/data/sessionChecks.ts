import { historyRevision, type HistoryDevice } from "./sessionAccess.ts"
import { DATA_LIMITS, type SessionCheck } from "./contract.generated.ts"
import { parseSessionUpdate } from "../sessionRemoved.ts"
import type { Params, Query } from "./queryClient.ts"

type Batch = Params<"sessions.check">
type Scope = { apply: (result: SessionCheck, pushed: boolean) => Promise<boolean> }

function validFor(batch: Batch, result: SessionCheck) {
  if (result.deviceId !== batch.deviceId || result.accessRevision !== batch.accessRevision) return false
  const requested = new Set(batch.ids)
  // No item may appear in two categories. Only a confirmed removal
  // of one of the requested IDs can authorize deletion of local work.
  return result.removed.every(id => requested.delete(id)) &&
    result.restored.every(([id]) => requested.delete(id)) &&
    result.pending.every(id => requested.delete(id))
}

/** Process only local bindings, in bounded batches. A busy computer
 * cannot make the viewer rescan every other device on each retry. */
export class SessionChecks {
  private readonly query: Query
  private scope?: Scope
  private revisions = new Map<string, string>()
  private seen = new Map<string, Set<string>>()
  private waiting = new Map<string, Set<string>>()
  private delayed = new Map<string, Set<string>>()
  private timer?: ReturnType<typeof setTimeout>
  private active?: { deviceId: string; ids: Set<string>; controller: AbortController }

  constructor(query: Query) { this.query = query }

  connect(apply: Scope["apply"]) {
    this.disconnect()
    this.scope = { apply }
  }

  disconnect() {
    this.scope = undefined
    this.active?.controller.abort()
    clearTimeout(this.timer)
    this.timer = undefined
    this.active = undefined
    this.revisions.clear()
    this.seen.clear()
    this.waiting.clear()
    this.delayed.clear()
  }

  roster(devices: readonly HistoryDevice[]) {
    const revisions = new Map<string, string>()
    for (const device of devices) {
      const revision = historyRevision(device)
      if (!revision) continue
      revisions.set(device.id, revision)
      if (revision === this.revisions.get(device.id)) continue
      const known = this.seen.get(device.id)
      if (known?.size) this.waiting.set(device.id, new Set(known))
    }
    for (const [id, prior] of this.revisions) {
      if (revisions.get(id) === prior) continue
      this.delayed.delete(id)
      if (!revisions.has(id)) this.waiting.delete(id)
      if (this.active?.deviceId === id) {
        this.active.ids.clear()
        this.active.controller.abort()
      }
    }
    this.revisions = revisions
    void this.next()
  }

  add(batches: Pick<Batch, "deviceId" | "ids">[]) {
    if (!this.scope) return
    for (const { deviceId, ids } of batches) {
      const seen = this.seen.get(deviceId) ?? new Set()
      const waiting = this.waiting.get(deviceId) ?? new Set()
      for (const id of ids) {
        if (!seen.has(id)) waiting.add(id)
        seen.add(id)
      }
      this.seen.set(deviceId, seen)
      if (waiting.size && this.revisions.has(deviceId)) this.waiting.set(deviceId, waiting)
    }
    void this.next()
  }

  /** A push carries its own generation. Exclude those IDs from an earlier
   * check, including backoff queues. Only failed local cleanup needs a
   * future read. Unregistered or foreign computers cannot purge a draft. */
  receive(frame: Record<string, unknown>, belongs: (deviceId: string) => boolean) {
    if (frame.type !== "update" || frame.op !== "sessions.check") return false
    const scope = this.scope
    const result = parseSessionUpdate(frame)
    if (!scope || !result || !belongs(result.deviceId) || this.revisions.get(result.deviceId) !== result.accessRevision) return true
    const { deviceId, removed, restored } = result
    const ids = [...removed, ...restored.map(([id]) => id)]
    for (const id of ids) {
      if (this.active?.deviceId === deviceId) this.active.ids.delete(id)
      this.delayed.get(deviceId)?.delete(id)
      this.waiting.get(deviceId)?.delete(id)
    }
    // A partial push still needs the remaining results. Once every
    // requested ID has a newer answer, give the next computer its turn.
    if (this.active?.deviceId === deviceId && !this.active.ids.size) this.active.controller.abort()
    const retry = () => { if (this.scope === scope && this.revisions.get(deviceId) === result.accessRevision) this.defer(deviceId, ids) }
    void scope.apply(result, true).then(ok => { if (!ok) retry() }, retry)
    return true
  }

  private defer(deviceId: string, ids: Iterable<string>) {
    const scheduled = this.delayed.get(deviceId) ?? new Set<string>()
    for (const id of ids) scheduled.add(id)
    if (!scheduled.size) return
    this.delayed.set(deviceId, scheduled)
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      for (const [device, delayed] of this.delayed) {
        const waiting = this.waiting.get(device) ?? new Set()
        for (const id of delayed) waiting.add(id)
        if (waiting.size) this.waiting.set(device, waiting)
      }
      this.delayed.clear()
      void this.next()
    }, 5000)
  }

  private async next() {
    const scope = this.scope
    if (!scope || this.active) return
    while (this.waiting.size && scope === this.scope) {
      const [deviceId, group] = this.waiting.entries().next().value!
      const ids: string[] = []
      for (const id of group) {
        group.delete(id)
        ids.push(id)
        if (ids.length === DATA_LIMITS.check) break
      }
      this.waiting.delete(deviceId)
      if (group.size) this.waiting.set(deviceId, group)
      const accessRevision = this.revisions.get(deviceId)
      if (!accessRevision || !ids.length) continue
      const active = { deviceId, ids: new Set(ids), controller: new AbortController() }
      this.active = active
      try {
        const batch = { deviceId, accessRevision, ids }
        const result = await this.query("sessions.check", batch, { signal: active.controller.signal, background: true })
        if (this.scope !== scope) return
        if (active.controller.signal.aborted || accessRevision !== this.revisions.get(deviceId)) continue
        if (!validFor(batch, result)) {
          this.defer(deviceId, active.ids)
          continue
        }
        const current = (id: string) => active.ids.has(id)
        const removed = result.removed.filter(current)
        const restored = result.restored.filter(([id]) => current(id))
        this.defer(deviceId, result.pending.filter(current))
        if (removed.length || restored.length) {
          const ok = await scope.apply({ deviceId, accessRevision, removed, restored, pending: [] }, false)
          if (!ok && this.scope === scope) this.defer(deviceId, active.ids)
        }
      } catch (error) {
        // A retired computer may still have old local drafts. An explicit
        // refusal cannot erase those drafts or trigger a retry loop.
        const retry = !(error && typeof error === "object" && "retryable" in error && error.retryable === false)
        if (retry && this.scope === scope && !active.controller.signal.aborted) this.defer(deviceId, active.ids)
      } finally {
        if (this.active === active) this.active = undefined
      }
    }
  }
}
