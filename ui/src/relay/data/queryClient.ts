import { matchingSchedules } from "./scheduleScope.ts"
import type { WithdrawHistory } from "./sessionAccess.ts"
import { t } from "../../i18n/index.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { USAGE_VIEWER_TIMEOUT_MS } from "../../pi/usage/types.ts"
import { payloadLimitMessage, type CommandChannel, type SocketLike } from "../commands.ts"
import { COPY, GET_SESSIONS_TIMEOUT_MS, RelayError } from "../devices.ts"
import { RequestReaders } from "../requestReaders.ts"
import { MutationClient, type AuthorizeOperation } from "./mutationClient.ts"
import { ControllerFeed } from "./controllerFeed.ts"
import { ComputerUsage } from "./computerUsage.ts"
import { PreviewStream, type WatchPreview } from "./previewStream.ts"
import { FILE_READ_MS, isQueryFrame, isResultFrame, type QueryMap, type QueryOp, type QueryFrame } from "./contract.generated.ts"

const READS = ["pairings.lookup", "viewers.list", "sessions.get", "sessions.export", "sessions.list", "sessions.search", "sessions.searchContent", "sessions.check", "usage.get", "roster.get", "profile.read",
  "mcp.servers", "models.providers", "models.list", "models.discover", "schedules.list", "schedules.text"] as const satisfies readonly QueryOp[]
export type ReadOp = typeof READS[number]
export type Params<O extends ReadOp> = QueryMap[O]["params"]
export type Data<O extends ReadOp> = QueryMap[O]["data"]
export type ReadOptions = { signal?: AbortSignal; background?: boolean }
export type Query = <O extends ReadOp>(op: O, params: Params<O>, options?: ReadOptions) => Promise<Data<O>>

type Connection = { authorize?: AuthorizeOperation; withdraw?: WithdrawHistory; socket: SocketLike; channel: Pick<CommandChannel, "acceptsFrame"> }
type Job = {
  key: string
  op: ReadOp
  params: Params<ReadOp>
  background: boolean
  attempts: number
  id?: string
  readers: RequestReaders<unknown>
  timer?: ReturnType<typeof setTimeout>
}

const MAX_ACTIVE = 4
const MAX_BACKGROUND = 2
const MAX_CONTENT = 2
const FILE_REPLY_MARGIN_MS = 2_000
const MODEL_TIMEOUT_MS = 12_000
const DISCOVERY_TIMEOUT_MS = 18_000
const MAX_JOBS = 128
const MAX_RETRIES = 2
const REFILL_MARGIN_MS = 25

function readTimeout({ op, params }: Job) {
  switch (op) {
    case "usage.get": return USAGE_VIEWER_TIMEOUT_MS
    case "sessions.searchContent": {
      const inspect = "query" in params && typeof params.query === "string"
      return FILE_READ_MS.search + FILE_REPLY_MARGIN_MS + (inspect ? FILE_READ_MS.inspection : 0)
    }
    case "sessions.export":
      return FILE_READ_MS.export + FILE_REPLY_MARGIN_MS + ("binding" in params ? 0 : FILE_READ_MS.inspection)
    case "models.discover": return DISCOVERY_TIMEOUT_MS
    case "models.list":
    case "models.providers":
    case "mcp.servers": return MODEL_TIMEOUT_MS
    default: return GET_SESSIONS_TIMEOUT_MS
  }
}

function offline() { return new RelayError("offline", t("Connection disconnected")) }
export function invalidData() { return new RelayError("invalid_response", t("Incomplete server response. Please try again.")) }

/** Serialize the scalar fields, ID arrays and sealed search values
 * before queueing so that an edit cannot change what a queued reader asks
 * for. Property order should not affect sharing. */
function requestKey(op: ReadOp, params: Params<ReadOp>) {
  const fields = Object.entries(params).filter(([field, value]) => op !== "usage.get" || field !== "force" || value !== false)
  return JSON.stringify([op, Object.fromEntries(fields.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))])
}

/** A connection owns every outstanding read, its deadlines and the relay's
 * refill hints. Writes and live subscriptions never wait behind page reads.
 * A retry receives a fresh wire ID but keeps its original local readers. */
export class QueryClient {
  readonly usage: ComputerUsage = new ComputerUsage((params, options) => this.query("usage.get", params, options))
  private connection: Connection | null = null
  readonly controllers = new ControllerFeed()
  private readonly preview = new PreviewStream()
  private readonly writes = new MutationClient()
  readonly mutate = this.writes.mutate
  readonly registerViewer = this.writes.registerViewer
  private serial = 0
  private jobs = new Map<string, Job>()
  private waiting = new Set<Job>()
  private active = new Map<string, Job>()
  private refill?: ReturnType<typeof setTimeout>
  private resumeAt = 0
  private foregroundRuns = 0
  private pumping = false

  get size() { return this.jobs.size }

  connect(socket: SocketLike, channel: Connection["channel"], authorize?: AuthorizeOperation, withdraw?: WithdrawHistory, accountId?: string) {
    this.disconnect()
    this.connection = { socket, channel, withdraw, authorize }
    this.writes.connect({ socket, channel, authorize, withdraw })
    if (accountId) this.controllers.connect({ socket, channel, accountId })
  }

  disconnect() {
    this.usage.clear()
    this.connection = null
    this.preview.disconnect()
    this.controllers.disconnect()
    this.writes.disconnect()
    clearTimeout(this.refill)
    this.refill = undefined
    this.resumeAt = 0
    this.foregroundRuns = 0
    for (const job of this.jobs.values()) job.readers.reject(offline())
  }

  /** End every queued, signing or issued directory read when a viewer
   * changes authority. Ignore delayed replies from the previous grant. */
  retireViewerReads() {
    const pumping = this.pumping
    this.pumping = true
    try {
      for (const job of this.jobs.values()) {
        if (job.op === "viewers.list") job.readers.reject(new RelayError("closed", t("Connection closed")))
      }
    } finally {
      this.pumping = pumping
      if (!pumping && this.waiting.size) queueMicrotask(() => this.pump())
    }
  }

  retireHistory(deviceId: string) {
    this.retireHistories(new Set([deviceId]))
  }

  /** Do not pump a queued read between withdrawals in the same roster. */
  retireHistories(deviceIds: ReadonlySet<string>) {
    if (!deviceIds.size) return
    const pumping = this.pumping
    this.pumping = true
    try {
      for (const id of deviceIds) {
        this.usage.clear(id)
        this.preview.retire(id)
      }
      for (const job of this.jobs.values()) {
        if (!("accessRevision" in job.params) || !deviceIds.has(job.params.deviceId)) continue
        this.withdraw(job)
        job.readers.reject(new RelayError("access_changed", t("Session access changed. Review the list and try again.")))
      }
    } finally {
      this.pumping = pumping
      if (!pumping) queueMicrotask(() => this.pump())
    }
  }

  readonly watchPreview: WatchPreview = (target, next) => this.preview.watch(this.connection, target, next)

  readonly query: Query = <O extends ReadOp>(op: O, params: Params<O>, options: ReadOptions = {}) => {
    const { signal, background = false } = options
    if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
    if (this.connection?.socket.readyState !== 1) return Promise.reject(offline())
    if (!READS.includes(op)) return Promise.reject(new RelayError("bad_args", t("Request failed")))
    let key: string
    try { key = requestKey(op, params) }
    catch { return Promise.reject(new RelayError("bad_args", t("Request failed"))) }
    const existing = this.jobs.get(key)
    if (existing) {
      const result = existing.readers.join(signal)
      if (!background && existing.background) {
        existing.background = false
        this.pump()
      }
      return result as Promise<Data<O>>
    }
    if (this.jobs.size >= MAX_JOBS) return Promise.reject(new RelayError("rate_limited", t("Too many requests")))
    const job: Job = {
      key, op, params: JSON.parse(key)[1], background, attempts: 0,
      readers: new RequestReaders(abandoned => this.release(job, abandoned)),
    }
    this.jobs.set(key, job)
    this.waiting.add(job)
    // One deadline includes queueing and retries. A stream of refusals
    // cannot keep a spinner alive or a detached reader in the queue.
    job.timer = setTimeout(() => {
      this.withdraw(job)
      job.readers.reject(new RelayError("timeout", COPY.requestTimeout))
    }, readTimeout(job))
    const result = job.readers.join(signal)
    this.pump()
    return result as Promise<Data<O>>
  }

  receive(socket: SocketLike, frame: Record<string, unknown>): boolean {
    if (this.controllers.receive(socket, frame) || this.preview.receive(socket, frame) || this.writes.receive(socket, frame)) return true
    if (frame.type !== "result") return false
    if (this.connection?.socket !== socket || typeof frame.id !== "string") return true
    const job = this.active.get(frame.id)
    if (!job) return true // canceled, timed out or superseded by another attempt
    if (frame.op !== job.op || !isResultFrame(frame)) {
      job.readers.reject(invalidData())
      return true
    }
    if (!frame.ok) {
      const { code, message, retryable, retryAfterMs } = frame.error
      const error = new RelayError(code, localizeServerMessage(message), retryAfterMs)
      if (code === "access_changed" && "accessRevision" in job.params) {
        // This request already received its final result. Withdrawing
        // sibling reads must not spend another frame canceling this one.
        this.active.delete(frame.id)
        job.id = undefined
        this.connection.withdraw?.(job.params.deviceId, job.params.accessRevision ?? undefined)
        if (this.jobs.get(job.key) === job) job.readers.reject(Object.assign(error, { retryable: false }))
        return true
      }
      if (job.op !== "models.discover" && job.op !== "pairings.lookup" && retryable && error.retryAfterMs && error.retryAfterMs <= 2000 && job.attempts <= MAX_RETRIES) {
        this.active.delete(frame.id)
        job.id = undefined
        this.waiting.add(job)
        this.pause(error.retryAfterMs + REFILL_MARGIN_MS)
      } else job.readers.reject(Object.assign(error, { retryable }))
      return true
    }
    const data = frame.data
    if (frame.op === "pairings.lookup") {
      const input = job.params as Params<"pairings.lookup">
      const review = frame.data
      if (review.accountId !== input.ifAccountId || review.boot !== input.ifBoot || review.expiresAt <= review.serverTime) {
        job.readers.reject(invalidData())
        return true
      }
    }
    if (frame.op === "viewers.list") {
      const input = job.params as Params<"viewers.list">
      const page = frame.data
      const position = input.cursor?.split(".")
      const end = page.offset + page.viewers.length
      if (page.accountId !== input.ifAccountId || page.boot !== input.ifBoot ||
          (position && page.revision !== position[0]) || page.offset !== Number(position?.[1] ?? 0) ||
          new Set(page.viewers.map(row => row.viewerId)).size !== page.viewers.length ||
          page.viewers.length > (input.limit ?? 40) || end > page.total || (!page.viewers.length && page.total > 0) ||
          page.nextCursor !== (end < page.total ? page.revision + "." + end : null)) {
        job.readers.reject(invalidData())
        return true
      }
    }
    if (("deviceId" in job.params && (!("deviceId" in data) || job.params.deviceId !== data.deviceId)) ||
        (frame.op === "schedules.list" && (!("roomId" in job.params) || !("ifAccountId" in job.params) || !matchingSchedules(job.params, frame.data))) ||
        (frame.op === "schedules.text" && (!("scheduleId" in job.params) || frame.data.id !== job.params.scheduleId ||
          frame.data.roomId !== job.params.roomId)) ||
        ("snapshot" in data && data.snapshot.deviceId !== data.deviceId) ||
        ("unchanged" in data && (!("ifSnapshotId" in job.params) || job.params.force ||
          data.snapshotId !== job.params.ifSnapshotId))) {
      job.readers.reject(invalidData())
      return true
    }
    const hint = "nextReadAfterMs" in data ? data.nextReadAfterMs : undefined
    if (typeof hint === "number" && hint > 0 && hint <= 1000) this.pause(hint + 2)
    job.readers.resolve(data)
    return true
  }

  private pause(ms: number) {
    const resume = performance.now() + ms
    if (this.resumeAt >= resume) return
    this.resumeAt = resume
    clearTimeout(this.refill)
    this.refill = setTimeout(() => {
      this.refill = undefined
      this.resumeAt = 0
      this.pump()
    }, ms)
  }

  private withdraw(job: Job) {
    const link = this.connection
    if (!job.id || link?.socket.readyState !== 1) return
    // Only these lookups always finish synchronously on the relay. Even
    // a single session or timer read can wait behind a catalog commit.
    if (job.op === "roster.get" || job.op === "pairings.lookup" || job.op === "viewers.list") return
    const cancel = JSON.stringify({ type: "cancel", id: job.id, op: job.op })
    try { if (link.channel.acceptsFrame(cancel)) link.socket.send(cancel) }
    catch { /* Socket teardown also withdraws device work. */ }
  }

  private release(job: Job, abandoned: boolean) {
    clearTimeout(job.timer)
    this.jobs.delete(job.key)
    this.waiting.delete(job)
    if (job.id) this.active.delete(job.id)
    if (abandoned) {
      this.withdraw(job)
      // One signal can own several readers. Let them all leave before
      // scheduling work, or a second cancelled job can briefly be sent.
      queueMicrotask(() => this.pump())
    } else this.pump()
  }

  private next() {
    const busy = [...this.active.values()]
    const allowBackground = busy.filter(job => job.background).length < MAX_BACKGROUND
    const allowContent = busy.filter(job => job.op === "sessions.searchContent").length < MAX_CONTENT
    let foreground: Job | undefined, background: Job | undefined
    for (const job of this.waiting) {
      if (job.op === "sessions.searchContent" && !allowContent) continue
      if (!job.background) foreground ??= job
      else if (allowBackground) background ??= job
      if (foreground && (background || !allowBackground)) break
    }
    if (background && (!foreground || this.foregroundRuns >= MAX_ACTIVE)) {
      this.foregroundRuns = 0
      return background
    }
    if (foreground && background) this.foregroundRuns++
    return foreground
  }

  private async sendDirectory(link: Connection, request: QueryFrame<"viewers.list">, job: Job) {
    if (!link.authorize) throw new RelayError("admin_required", t("Admin token required"))
    const frame = await link.authorize(request)
    if (this.connection !== link || this.active.get(request.id) !== job) return
    if (frame.id !== request.id || frame.op !== request.op || !isQueryFrame(frame)) throw invalidData()
    if (link.socket.readyState !== 1) throw offline()
    const wire = JSON.stringify(frame)
    if (!link.channel.acceptsFrame(wire)) throw new RelayError("payload_too_large", payloadLimitMessage())
    link.socket.send(wire)
  }

  private pump() {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.connection && !this.refill && this.active.size < MAX_ACTIVE && this.waiting.size) {
        const job = this.next()
        if (!job) break
        this.waiting.delete(job)
        const { socket, channel } = this.connection
        if (socket.readyState !== 1) { job.readers.reject(offline()); continue }
        const id = "read-" + ++this.serial
        const request = { type: "query", id, op: job.op, params: job.params }
        if (!isQueryFrame(request)) { job.readers.reject(new RelayError("bad_args", t("Request failed"))); continue }
        if (request.op === "viewers.list") {
          this.active.set(id, job)
          job.id = id
          job.attempts++
          void this.sendDirectory(this.connection, request, job).catch(error => {
            if (this.active.get(id) === job) job.readers.reject(error)
          })
          continue
        }
        const wire = JSON.stringify(request)
        if (!channel.acceptsFrame(wire)) {
          job.readers.reject(new RelayError("payload_too_large", payloadLimitMessage()))
          continue
        }
        this.active.set(id, job)
        job.id = id
        job.attempts++
        try { socket.send(wire) }
        catch { job.readers.reject(offline()) }
      }
    } finally {
      this.pumping = false
    }
  }
}
