/** One decoder per socket. The retained rows are the server's wire
 * projection, before local hides, drafts, decryption and React state. */
type Frame = Record<string, unknown>
type Rows = Map<string, Frame>
type Roster = { revision: number; rooms: Rows; devices: Rows; inbox?: Rows; cleanupPending?: boolean }

function record(value: unknown): value is Frame {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function indexRows(input: unknown, key: string): Rows | undefined {
  if (!Array.isArray(input)) return
  const result: Rows = new Map()
  for (const item of input) {
    if (!record(item)) return
    const id = item[key]
    if (typeof id !== "string" || !id || result.has(id)) return
    result.set(id, item)
  }
  return result
}

function patchRows(current: Rows | undefined, patch: unknown, key: string): Rows | undefined {
  if (patch === undefined) return current
  if (!current || !record(patch) || !Array.isArray(patch.removed)) return
  const upsert = indexRows(patch.upsert, key)
  if (!upsert) return
  const next = new Map(current)
  for (const id of patch.removed) {
    if (typeof id !== "string" || upsert.has(id) || !next.delete(id)) return
  }
  for (const [id, row] of upsert) next.set(id, row)
  if (patch.order === undefined) return next
  if (!Array.isArray(patch.order) || patch.order.length !== next.size) return
  const ordered: Rows = new Map()
  for (const id of patch.order) {
    if (typeof id !== "string" || ordered.has(id)) return
    const row = next.get(id)
    if (!row) return
    ordered.set(id, row)
  }
  return ordered
}

function decode(msg: Frame, prior?: Roster): Roster | undefined {
  if (!revision(msg.rosterRev)) return
  if (prior && (msg.baseRev !== prior.revision || msg.rosterRev <= prior.revision)) return
  const read = (name: "rooms" | "devices" | "inbox", key: string) =>
    prior ? patchRows(prior[name], msg[name], key) : indexRows(msg[name], key)
  const rooms = read("rooms", "id")
  const devices = read("devices", "id")
  const inbox = read("inbox", "key")
  if (!rooms || !devices || (!inbox && (prior?.inbox || msg.inbox !== undefined))) return
  const cleanupPending = msg.cleanupPending === undefined ? prior?.cleanupPending : msg.cleanupPending
  if (cleanupPending !== undefined && typeof cleanupPending !== "boolean") return
  return { revision: msg.rosterRev, rooms, devices, inbox, cleanupPending }
}

const SYNC_ID = "roster_sync"
export function createRosterSync(requestFull: (id: string) => void) {
  let base: Roster | undefined
  let waiting = false
  let retries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function reset() {
    clearTimeout(timer)
    timer = undefined
    waiting = false
    retries = 0
  }
  function resync() {
    base = undefined
    if (!waiting) {
      waiting = true
      requestFull(SYNC_ID)
    }
    return null
  }
  function receive(msg: Frame): Frame | null {
    if (msg.type === "error" && msg.id === SYNC_ID && waiting) {
      if (msg.code === "rate_limited" && typeof msg.retryAfterMs === "number" &&
          Number.isSafeInteger(msg.retryAfterMs) && msg.retryAfterMs > 0 && msg.retryAfterMs <= 2000 && retries < 2) {
        if (!timer) {
          retries++
          timer = setTimeout(() => {
            timer = undefined
            requestFull(SYNC_ID)
          }, msg.retryAfterMs + 10)
        }
        return null
      }
      reset()
      return msg
    }
    if (msg.type === "auth_result" || msg.type === "room_list") {
      // A legacy or transport-limited roster is independently usable,
      // but it cannot serve as the base for a versioned delta.
      base = msg.transportLimited === true ? undefined : decode(msg)
      if (!base && msg.rosterRev !== undefined && msg.type === "room_list" && msg.transportLimited !== true) return resync()
      reset()
      return msg
    }
    if (msg.type !== "room_delta") return msg
    if (!base || waiting) return resync()
    const next = decode(msg, base)
    if (!next) return resync()
    // Commit the entire frame or none of it. Reuse the existing full
    // roster handler, including subscription and notification recovery.
    base = next
    return {
      type: "room_list", rosterRev: next.revision,
      rooms: [...next.rooms.values()], devices: [...next.devices.values()],
      ...(next.inbox ? { inbox: [...next.inbox.values()] } : {}),
      ...(next.cleanupPending !== undefined ? { cleanupPending: next.cleanupPending } : {}),
    }
  }
  return Object.assign(receive, { dispose: reset })
}
