import { t } from "../../i18n/index.ts"
import { errorCode, RelayError } from "../devices.ts"
import {
  isProfilePatch, isProjectPatch, isUpdateFrame, type MutationMap, type ProfileChanged, type ProfileData,
  type ProfilePatch, type ProfileUpdate, type QueryMap,
} from "./contract.generated.ts"
import { resultUnknown } from "./mutationClient.ts"
import { invalidData, type ReadOptions } from "./queryClient.ts"

type Read = (op: "profile.read", params: QueryMap["profile.read"]["params"], options: ReadOptions) => Promise<ProfileData>
type Write = (op: "profile.update", params: MutationMap["profile.update"]["params"]) => Promise<ProfileUpdate>
export type ProfileTarget = QueryMap["profile.read"]["params"] & { owner: string }
export type ProfileState = Readonly<{
  phase: "idle" | "loading" | "ready" | "error"
  data?: ProfileData
  failure?: unknown
  writing: boolean
}>
type Entry = {
  target: ProfileTarget
  state: ProfileState
  listeners: Set<() => void>
  read?: AbortController
  write?: { changed?: string | null }
  readAt: number
  lastGlobalChange?: string
  queued?: boolean
}

const IDLE: ProfileState = { phase: "idle", writing: false }
const LOADING: ProfileState = { phase: "loading", writing: false }
const CACHE_MAX = 12
const REFRESH_ON_REOPEN_MS = 30_000

export function profileOwner(relayId: string, accountId: string, loginId: string) {
  return JSON.stringify([relayId, accountId, loginId])
}
function key(target: ProfileTarget) {
  return JSON.stringify([target.owner, target.deviceId, target.workspace])
}
function matches(target: ProfileTarget, profile: ProfileData) {
  return profile.deviceId === target.deviceId && profile.workspace === (target.workspace ?? null)
}
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || !a || typeof b !== "object" || !b || Array.isArray(a) !== Array.isArray(b)) return false
  return Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && sameValue(v, Reflect.get(b, k)))
}

/** Success must cover the requested leaves and describe the resulting
 * document. A cleared optional leaf is absent from that document. */
function confirms(update: ProfileUpdate, patch: ProfilePatch) {
  const saved = update.projectOverride ?? update.settings
  const requested: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(patch)) {
    if (field === "compaction" || field === "images" || field === "piRemote") {
      if (!value || typeof value !== "object") return false
      for (const [child, leaf] of Object.entries(value)) requested[field + "." + child] = leaf
    } else requested[field] = value
  }
  return sameValue(update.applied, requested) && Object.entries(requested).every(([path, value]) => {
    const actual = path.split(".").reduce<unknown>((object, field) =>
      object && typeof object === "object" && Object.hasOwn(object, field) ? Reflect.get(object, field) : undefined, saved)
    return sameValue(actual, value === null ? undefined : value)
  })
}

/** A login owns a bounded collection of device and project documents.
 * Views observe one snapshot per scope. Only a fresh revision can be
 * edited. Reads can be cancelled, but a submitted write survives navigation. */
export class ComputerProfiles {
  private readonly query: Read
  private readonly mutate: Write
  private owner = ""
  private online = new Set<string>()
  private entries = new Map<string, Entry>()
  private observers = new Set<(deviceId: string) => void>()

  constructor(query: Read, mutate: Write) {
    this.query = query
    this.mutate = mutate
  }

  connect(owner: string) {
    if (this.owner !== owner) this.reset()
    else this.disconnect()
    this.owner = owner
  }

  roster(devices: readonly { id: string; online?: boolean; roomOnly?: boolean }[]) {
    const previous = this.online
    this.online = new Set(devices.filter(d => d.online && !d.roomOnly).map(d => d.id))
    for (const entry of this.entries.values()) {
      const id = entry.target.deviceId
      if (previous.has(id) === this.online.has(id)) continue
      if (this.online.has(id)) this.refresh(entry)
      else this.suspend(entry)
    }
  }

  disconnect() {
    this.online.clear()
    for (const entry of this.entries.values()) this.suspend(entry)
  }

  reset() {
    this.owner = ""
    this.disconnect()
    this.entries.clear()
  }

  snapshot(target: ProfileTarget): ProfileState {
    return this.entries.get(key(target))?.state ?? (this.available(target) ? LOADING : IDLE)
  }

  observeDefaults(listener: (deviceId: string) => void) {
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }

  current(deviceId: string) {
    const state = this.snapshot({ owner: this.owner, deviceId })
    return state.phase === "ready" ? state.data?.settings : undefined
  }

  subscribe(target: ProfileTarget, listener: () => void): () => void {
    if (target.owner !== this.owner) return () => {}
    const address = key(target)
    const entry: Entry = this.entries.get(address) ?? {
      target: { ...target }, state: IDLE, listeners: new Set(), readAt: 0,
    }
    this.entries.delete(address)
    this.entries.set(address, entry)
    entry.listeners.add(listener)
    // Strict Mode and switching adjacent pages can detach and remount the
    // same scope in one turn. Start or cancel the shared read after that.
    if (entry.listeners.size === 1 && !entry.read && !entry.write &&
        (entry.state.phase !== "ready" || Date.now() - entry.readAt >= REFRESH_ON_REOPEN_MS)) this.refresh(entry)
    return () => {
      entry.listeners.delete(listener)
      queueMicrotask(() => {
        if (entry.listeners.size) return
        if (entry.read) this.suspend(entry)
        this.prune()
      })
    }
  }

  reload(target: ProfileTarget) {
    const entry = this.entries.get(key(target))
    if (entry) this.refresh(entry)
  }

  receive(frame: Record<string, unknown>) {
    if (frame.type !== "update" || frame.op !== "profile") return false
    if (isUpdateFrame(frame) && frame.op === "profile") this.changed(frame.data)
    return true
  }

  private changed(change: ProfileChanged) {
    for (const entry of this.entries.values()) {
      const { deviceId, workspace } = entry.target
      if (deviceId !== change.deviceId || (change.workspace !== null && workspace !== change.workspace)) continue
      if (change.workspace === null && workspace !== undefined) {
        // A change can arrive both as a push and a write receipt.
        if (entry.lastGlobalChange === change.revision) continue
        entry.lastGlobalChange = change.revision
      }
      if (entry.write) entry.write.changed = change.revision
      else if (entry.state.data?.revision !== change.revision) this.refresh(entry)
    }
  }

  async update(target: ProfileTarget, ifRevision: string, patch: unknown): Promise<ProfileUpdate> {
    const entry = this.entries.get(key(target))
    if (!entry || !this.available(target)) throw new RelayError("device_offline", t("Device must be online"))
    if (entry.write) throw new RelayError("busy", t("Request failed"))
    if (entry.state.phase !== "ready" || entry.state.data?.revision !== ifRevision) {
      throw new RelayError("revision_conflict", t("Settings changed. Review the latest values before saving again."))
    }
    if (!isProfilePatch(patch) || (target.workspace !== undefined && !isProjectPatch(patch))) {
      throw new RelayError("bad_args", t("Invalid setting value. Not written"))
    }
    const changes = structuredClone(patch)
    const write: NonNullable<Entry["write"]> = {}
    entry.write = write
    this.publish(entry, { ...entry.state, writing: true })
    try {
      const { deviceId, workspace } = entry.target
      const edit = { deviceId, ifRevision, patch: changes, ...(workspace !== undefined && { workspace }) }
      const update = await this.mutate("profile.update", edit)
      if (entry.write !== write || !matches(entry.target, update) || !confirms(update, changes)) throw resultUnknown()
      entry.write = undefined
      entry.readAt = Date.now()
      this.publish(entry, { phase: "ready", writing: false, data: update })
      // Global settings participate in each project's revision.
      if (workspace === undefined && write.changed == null) this.changed(update)
      if (write.changed !== undefined && write.changed !== update.revision) this.refresh(entry)
      return update
    } catch (error) {
      if (entry.write === write) {
        entry.write = undefined
        const code = errorCode(error)
        if (write.changed !== undefined || code === "revision_conflict" || code === "result_unknown" || code === "already_applied") this.refresh(entry)
        else this.publish(entry, { ...entry.state, writing: false })
      }
      throw error
    } finally {
      this.prune()
    }
  }

  private available(target: ProfileTarget) {
    return this.owner === target.owner && this.online.has(target.deviceId)
  }

  private publish(entry: Entry, next: ProfileState) {
    const previous = entry.state
    entry.state = next
    if (entry.target.workspace === undefined && next.phase === "ready" && next.data !== previous.data) {
      for (const observe of this.observers) observe(entry.target.deviceId)
    }
    for (const listener of entry.listeners) listener()
  }

  private suspend(entry: Entry) {
    entry.read?.abort()
    entry.read = entry.write = undefined
    entry.readAt = 0
    this.publish(entry, IDLE)
  }

  private refresh(entry: Entry) {
    if (entry.write) { entry.write.changed = null; return }
    if (entry.queued || !this.available(entry.target)) return
    entry.read?.abort()
    entry.read = undefined
    if (!entry.listeners.size) { this.suspend(entry); return }
    entry.queued = true
    this.publish(entry, { ...LOADING, data: entry.state.data })
    queueMicrotask(() => {
      entry.queued = false
      if (this.entries.get(key(entry.target)) !== entry || !this.available(entry.target)) return
      if (!entry.listeners.size) { this.suspend(entry); return }
      const { deviceId, workspace } = entry.target
      const read = entry.read = new AbortController()
      const params = { deviceId, ...(workspace !== undefined && { workspace }) }
      void this.query("profile.read", params, { signal: read.signal }).then(data => {
        if (entry.read !== read) return
        if (!matches(entry.target, data)) throw invalidData()
        entry.read = undefined
        entry.readAt = Date.now()
        this.publish(entry, { phase: "ready", writing: false, data })
      }).catch(failure => {
        if (entry.read !== read) return
        entry.read = undefined
        this.publish(entry, { phase: "error", writing: false, failure, data: entry.state.data })
      })
    })
  }

  private prune() {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= CACHE_MAX) return
      if (!entry.listeners.size && !entry.write && !entry.read) this.entries.delete(key)
    }
  }
}
