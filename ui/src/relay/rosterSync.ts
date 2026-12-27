/** One roster per authenticated connection. Keep wire rows intact before
 * local hides, message decryption, attention tracking or optimistic edits. */
import { isRosterData, isUpdateFrame, type RosterData, type RosterUpdate, type ScheduleUpdate } from "./data/contract.generated.ts"
import { matchingSchedules } from "./data/scheduleScope.ts"
import type { Query } from "./data/queryClient.ts"
import type { WithdrawHistory } from "./data/sessionAccess.ts"

type Patch<T> = { upsert: T[]; removed: string[]; order?: string[] }

function patch<T>(rows: T[], changes: Patch<T> | undefined, key: (row: T) => string): T[] | null {
  if (!changes) return rows
  const { upsert, removed, order } = changes
  // A single room or device changes more often than the whole list.
  // Copy only its array, retaining all untouched rows and their order.
  if (!order && upsert.length + removed.length <= 1) {
    if (!upsert.length && !removed.length) return rows
    const id = removed.length ? removed[0] : key(upsert[0])
    const at = rows.findIndex(row => key(row) === id)
    if (removed.length && at === -1) return null
    const result = rows.slice()
    if (removed.length) result.splice(at, 1)
    else result[at === -1 ? rows.length : at] = upsert[0]
    return result
  }
  const next = new Map<string, T>()
  for (const row of rows) next.set(key(row), row)
  const touched = new Set<string>()
  for (const id of removed) {
    if (!next.delete(id)) return null
    touched.add(id)
  }
  for (const row of upsert) {
    const id = key(row)
    if (touched.has(id)) return null
    touched.add(id)
    next.set(id, row)
  }
  if (!order) return [...next.values()]
  if (order.length !== next.size) return null
  const ordered: T[] = []
  for (const id of order) {
    const row = next.get(id)
    if (row === undefined) return null
    ordered.push(row)
    next.delete(id)
  }
  return ordered
}

function scoped(rooms: RosterData["rooms"] | undefined, devices: RosterData["devices"] | undefined, accountId: string) {
  return (!rooms || rooms.every(row => row.accountId === accountId)) &&
    (!devices || devices.every(row => !("accountId" in row) || row.accountId === accountId))
}

function unique<T>(rows: readonly T[], key: (row: T) => string) {
  const ids = new Set<string>()
  for (const row of rows) ids.add(key(row))
  return ids.size === rows.length
}

function consistent({ rooms, devices, inbox }: RosterData, accountId: string) {
  return scoped(rooms, devices, accountId) && unique(rooms, row => row.id) &&
    unique(devices, row => row.id) && unique(inbox, row => row.key)
}

export function validRoster(data: unknown, accountId: string): data is RosterData {
  return isRosterData(data) && consistent(data, accountId)
}

/** Every collection refers to the same base. A bad order or unknown
 * removal rolls back the entire update. Unchanged arrays retain identity. */
export function applyRosterUpdate(base: RosterData, update: RosterUpdate): RosterData | null {
  if (update.kind === "snapshot") {
    const { kind: _kind, ...roster } = update
    return roster
  }
  if (base.transportLimited || update.baseRev !== base.rosterRev || update.rosterRev <= base.rosterRev) return null
  const rooms = patch(base.rooms, update.rooms, row => row.id)
  const devices = patch(base.devices, update.devices, row => row.id)
  const inbox = patch(base.inbox, update.inbox, row => row.key)
  if (!rooms || !devices || !inbox) return null
  return {
    rosterRev: update.rosterRev, rooms, devices, inbox,
    cleanupPending: update.cleanupPending ?? base.cleanupPending,
  }
}

/** Exactly one full read repairs a missing base. A missing reply also
 * has a deadline. Repeated failures retire this connection so that later
 * updates cannot be silently ignored forever. */
export class RosterSync {
  private readonly query: Query
  private readonly apply: (roster: RosterData) => void
  private readonly stalled: () => void
  private readonly onSchedules?: (data: ScheduleUpdate) => void
  private accountId = ""
  private base?: RosterData
  private request?: AbortController
  private retry?: { timer: ReturnType<typeof setTimeout> }
  private attempts = 0
  private latest = 0
  private readonly denied = new Map<string, string | undefined>()

  constructor(query: Query, apply: (roster: RosterData) => void, stalled: () => void, onSchedules?: (data: ScheduleUpdate) => void) {
    this.query = query
    this.apply = apply
    this.stalled = stalled
    this.onSchedules = onSchedules
  }

  seed(roster: RosterData, accountId: string) {
    this.dispose()
    if (!validRoster(roster, accountId)) return this.stalled()
    this.accountId = accountId
    this.base = roster
    this.latest = roster.rosterRev
  }

  receive(frame: Record<string, unknown>) {
    if (!this.base) return false
    if (frame.type === "pong") {
      if (typeof frame.rosterRev === "number" && Number.isSafeInteger(frame.rosterRev) &&
          frame.rosterRev > this.base.rosterRev) {
        // A repair already in flight can be older than this heartbeat.
        // Keep the highest advertised revision, even across delayed pongs.
        this.latest = Math.max(this.latest, frame.rosterRev)
        this.refresh()
      }
      return false
    }
    if (frame.type !== "update") return false
    if (frame.op === "schedules") {
      if (isUpdateFrame(frame) && frame.op === "schedules") this.patchSchedules(frame.data)
      return true
    }
    if (frame.op !== "roster") return false
    if (!isUpdateFrame(frame) || frame.op !== "roster") {
      this.refresh()
      return true
    }
    const update = frame.data
    if (update.rosterRev <= this.base.rosterRev) return true
    this.latest = Math.max(this.latest, update.rosterRev)
    // isUpdateFrame checked every incoming row. Our verified base owns
    // the others. patch rejects repeated keys, invalid removes and orders.
    // A full snapshot still needs all three uniqueness checks.
    const belongs = update.kind === "snapshot"
      ? consistent(update, this.accountId)
      : scoped(update.rooms?.upsert, update.devices?.upsert, this.accountId)
    const next = belongs && applyRosterUpdate(this.base, update)
    if (!next || !this.commit(next)) this.refresh()
    return true
  }

  /** Keep the room projection used for local withdrawals and future
   * deltas in step with the dedicated update. A schedule change does
   * not advance the roster revision or refresh unrelated room state. */
  private patchSchedules(data: ScheduleUpdate) {
    const base = this.base
    if (!base || this.denied.has(data.deviceId)) return
    const index = base.rooms.findIndex(room => room.id === data.roomId)
    if (index < 0) return
    const row = base.rooms[index]
    const accessRevision = base.devices.find(device => device.id === row.deviceId)?.accessRevision ?? null
    const clearedAt = "clearedAt" in row ? row.clearedAt : 0
    if (typeof clearedAt !== "number" || !matchingSchedules({
      ifAccountId: this.accountId, roomId: row.id, deviceId: row.deviceId, accessRevision, clearedAt,
    }, data)) return
    const rooms = base.rooms.slice()
    const updated = { ...row, schedules: data.schedules }
    rooms[index] = updated
    this.base = { ...base, rooms }
    this.onSchedules?.(data)
  }

  /**
   * A denied in-flight request can be the first evidence of a policy
   * change. Hide the affected data immediately, even if the subsequent
   * roster push is delayed or lost. Keep the exact base for delta repair.
   */
  readonly withdraw: WithdrawHistory = (deviceId, revision) => {
    const base = this.base
    if (!base || this.denied.has(deviceId)) return
    const device = base.devices.find(device => device.id === deviceId)
    if (device?.accessRevision !== revision || (!device && !base.rooms.some(r => r.deviceId === deviceId))) return
    this.denied.set(deviceId, revision)
    this.apply(this.visible(base))
    this.refresh()
  }

  private visible(value: RosterData) {
    if (!this.denied.size) return value
    const blocked = this.denied
    const hiddenRooms = new Set(value.rooms.filter(room => blocked.has(room.deviceId)).map(room => room.id))
    return {
      ...value,
      // Preserve the selected computer without exposing the old project
      // list, history revision or a stale active-room shortcut.
      devices: value.devices.map(device => blocked.has(device.id)
        ? { id: device.id, name: device.name, online: false } : device),
      rooms: value.rooms.filter(room => !blocked.has(room.deviceId)),
      inbox: value.inbox.filter(entry =>
        !("deviceId" in entry && typeof entry.deviceId === "string" && blocked.has(entry.deviceId)) &&
        !("roomId" in entry && typeof entry.roomId === "string" && hiddenRooms.has(entry.roomId))),
    }
  }

  private commit(next: RosterData) {
    if (!this.base || next.rosterRev < this.latest) return false
    this.cancel()
    this.latest = next.rosterRev
    this.base = next
    for (const [deviceId, revision] of this.denied) {
      const device = next.devices.find(row => row.id === deviceId)
      if (device?.accessRevision && device.accessRevision !== revision) this.denied.delete(deviceId)
      else if (!device && !next.rooms.some(room => room.deviceId === deviceId) && !next.transportLimited) this.denied.delete(deviceId)
    }
    this.apply(this.visible(next))
    return true
  }

  readonly refresh = () => {
    if (!this.base || this.request || this.retry !== undefined) return
    const request = new AbortController()
    this.request = request
    const failed = () => {
      if (this.request !== request) return
      this.request = undefined
      if (++this.attempts >= 3) {
        this.dispose()
        this.stalled()
        return
      }
      const retry = { timer: setTimeout(() => {
        if (this.retry !== retry) return
        this.retry = undefined
        this.refresh()
      }, this.attempts === 1 ? 300 : 1200) }
      this.retry = retry
    }
    void this.query("roster.get", {}, { signal: request.signal }).then(roster => {
      if (this.request === request && (!validRoster(roster, this.accountId) || !this.commit(roster))) failed()
    }, failed)
  }

  private cancel() {
    if (this.retry) clearTimeout(this.retry.timer)
    this.retry = undefined
    this.request?.abort()
    this.request = undefined
    this.attempts = 0
  }

  readonly dispose = () => {
    this.cancel()
    this.base = undefined
    this.accountId = ""
    this.latest = 0
    this.denied.clear()
  }
}
