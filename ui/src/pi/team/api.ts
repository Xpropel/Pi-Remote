import { messageBytes, validReply } from "./contract.ts"
import { TeamDrafts } from "./drafts.ts"
import { getLanguage, t } from "../../i18n/index.ts"
import {
  operations, routePath, type Body, type BodyRead, type MemberOperation, type Mutation, type Operation, type Params, type Query,
  type QueryValues, type ReadOperation, type Result,
} from "./generated/contract.ts"
import { failure, hasTeamCredential, id, limits, sharedTextFields, type Member, type MessageMatch, type Messages } from "./generated/models.ts"
import { viewerHello } from "./generated/events.ts"
import { discardTeamBody, readTeamJson } from "./generated/http.ts"

export { adjust, has, rights, type Right, type Member, type Entry, type Granted, type CurrentProject, type Device,
  type Ticket, type TaskItem as Pending, type TaskStatus, type TaskSummary, type Snapshot,
  type TaskSection, type Page, type Decision, type ProjectOwner,
} from "./generated/models.ts"

export type Self = Result<"me">
export type SessionRef = Pick<Result<"createThread">, "id" | "title">
export type History = {
  thread: Messages["thread"]; messages: Messages["items"]; more: boolean; running: string | null
  predecessor?: number
}
export type Resource<T> = { key: string; read: (signal: AbortSignal, previous?: T) => Promise<T> }
export type ViewerMutation = Exclude<Extract<Mutation, MemberOperation>, "logout">
type ViewerRead = Extract<ReadOperation, MemberOperation>

// A team profile contains only an address. Never restore a credential on a
// shared phone or let a pasted link introduce a path, query or user info.
const savedKey = "pi_remote_team_servers_v1"
export function addressFromTeamPage(value: string) {
  const trimmed = value.trim()
  return /^https?:\/\/[^/?#]+\/?\?team=1$/i.test(trimmed) ? trimmed.replace(/\/?\?team=1$/i, "") : value
}
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"])
export function teamOrigin(value: string) {
  const raw = addressFromTeamPage(value).trim()
  if (!raw || /[\s\\@?#%]/.test(raw) || hasTeamCredential(raw)) return ""
  const explicit = /^https?:\/\//i.test(raw)
  if (!explicit && !/^(?:\[[0-9a-f:]+\]|[^/:[\]]+)(?::[0-9]{1,5})?\/?$/i.test(raw)) return ""
  let full = explicit ? raw : "https://" + raw
  if (!explicit) {
    try {
      if (loopbackHosts.has(new URL("http://" + raw).hostname)) full = "http://" + raw
    } catch { return "" }
  }
  if (!/^https?:\/\/(?:\[[0-9a-f:]+\]|[^/:[\]]+)(?::[0-9]{1,5})?\/?$/i.test(full)) return ""
  try {
    const url = new URL(full)
    if (!url.hostname || url.port === "0") return ""
    if (url.protocol === "http:" && !loopbackHosts.has(url.hostname)) return ""
    return url.origin
  } catch { return "" }
}
// Only an authenticated origin and opaque registration identifiers belong
// in a command. Never interpolate project names, credentials or local paths.
export function hostSetupCommand(origin: string, projectId: string, version: number) {
  if (!id.is(projectId) || !Number.isSafeInteger(version) || version < 1 || teamOrigin(origin) !== origin ||
    !/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/.test(origin)) return ""
  return 'npm run team -- enroll --server "' + origin + '" --host-dir "$HOME/.pi-remote-team-hosts/' + projectId + "-" + version + '"'
}
export function savedTeams(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(savedKey) || "[]")
    if (Array.isArray(raw)) return raw.filter(url => typeof url === "string" && url === teamOrigin(url)).slice(0, 8)
  } catch { /* storage is optional */ }
  return []
}
export function saveTeam(origin: string, remove = false) {
  const next = savedTeams().filter(url => url !== origin)
  if (!remove && origin && origin === teamOrigin(origin)) next.unshift(origin)
  try { localStorage.setItem(savedKey, JSON.stringify(next.slice(0, 8))) } catch { /* memory only */ }
  return next
}

export class TeamError extends Error {
  readonly status: number
  readonly retryable: boolean
  readonly retryAfterMs?: number
  readonly requestId?: string
  constructor(code: string, status = 0, retryable = false, retryAfterMs?: number, requestId?: string) {
    super(code)
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
    this.requestId = requestId
  }
}
export function describe(err: unknown): string {
  switch (err instanceof TeamError ? err.message : "") {
    case "invalid_origin": return t("Enter an IP address or domain with an optional port. Use HTTPS outside localhost.")
    case "wrong_team": return t("This key or code belongs to a different team. Check the server address.")
    case "wrong_service": return t("A team service was not found at this address.")
    case "invalid_response": return t("The team service returned invalid data. Try again.")
    case "bad_key": return t("Check your member key or ask an administrator to reset it.")
    case "bad_invite": return t("Check your name and invitation code. The code may have expired or already been used.")
    case "unauthorized": return t("Your sign-in is no longer valid. Sign in again to check your access.")
    case "verify_key": return t("Enter your own member key to confirm this change.")
    case "self_reset":
    case "self_grant":
    case "self_approval":
    case "forbidden": return t("You do not have permission for this action.")
    case "last_admin": return t("At least one active administrator must remain.")
    case "duplicate_member": return t("This member name is already in use.")
    case "duplicate_project": return t("This device already has a project with that name.")
    case "conflict": return t("The server changed. Review the latest details and try again.")
    case "missing": return t("This item is no longer available.")
    case "past_due": return t("Choose a time in the future.")
    case "review_required": return t("Read the full request before deciding.")
    case "invalid_owner": return t("Choose an active member with access to this project.")
    case "queue_full": return t("Cancel a pending message before adding another.")
    case "bad_message": return t("Enter a message of up to 32 KB.")
    case "slow_down": {
      if (!(err instanceof TeamError) || !err.retryAfterMs) return t("Too many attempts. Try again in a minute.")
      const next = new Date(Date.now() + err.retryAfterMs).toLocaleTimeString(getLanguage())
      return t("Too many requests") + " · " + t("Retry") + " " + next
    }
    case "private_content": return t("Remove team keys and codes before sharing this text.")
    case "prerequisite":
    case "invalid": return t("Check the fields and try again.")
    default: return t("Cannot reach the team service. Check the address, certificate and network.")
  }
}

export type TeamProblem = { message: string; requestId?: string; privateText?: true }
// Only a definitive rejection releases an operation ID for editing.
// Timeouts, rate limits and malformed receipts cannot rule out a commit.
export function rejectedWrite(err: unknown) {
  return err instanceof TeamError && ((err.status === 0 && err.message === "invalid") ||
    (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429 && !err.retryable))
}
export function problemOf(err: unknown): TeamProblem {
  return {
    message: describe(err),
    requestId: err instanceof TeamError && id.is(err.requestId) ? err.requestId : undefined,
  }
}

type Identity = { team?: string; account?: Member }
async function request<K extends Operation>(
  origin: string, operation: K, params: Params<K>, query: QueryValues, body: Body<K> | undefined,
  signal: AbortSignal, identity: Identity = {}, token?: string, keepalive = false,
): Promise<Result<K>> {
  const spec = operations[operation]
  const input = body as Record<string, unknown> | undefined
  if (input && sharedTextFields.some(field => {
    const text = input[field]
    return typeof text === "string" && hasTeamCredential(text)
  })) throw new TeamError("private_content", 400)
  if (!spec.body.is(body ?? null)) throw new TeamError("invalid")
  // A malformed local path or filter must never enter transport backoff.
  let path: string
  try { path = routePath(operation, params, query) }
  catch (error) {
    if (error instanceof TypeError) throw new TeamError("invalid", 400)
    throw error
  }
  const res = await fetch(origin + path, {
    method: spec.method, signal, keepalive, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (token && res.status === 401) {
    discardTeamBody(res)
    throw new TeamError("unauthorized", 401)
  }
  const invalid = token ? "invalid_response" : "wrong_service"
  let payload: unknown
  try { payload = await readTeamJson(res, operation) }
  catch {
    if (signal.aborted) throw signal.reason
    throw new TeamError(invalid)
  }
  const requestId = res.headers.get("X-Request-Id")
  if (!res.ok) {
    if (!failure.is(payload) || (requestId && requestId !== payload.requestId)) throw new TeamError(invalid)
    const { error } = payload
    throw new TeamError(error.code, res.status, error.retryable, error.retryAfterMs, payload.requestId)
  }
  if (!validReply(operation, payload, { ...identity, params, query, body }) ||
    (requestId && requestId !== payload.requestId)) throw new TeamError(invalid)
  return payload.data
}

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }, ms)
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  })
}

// Check the team's identity before sending a credential to the selected origin.
export async function enterTeam(origin: string, secret: string, name: string | null, signal: AbortSignal) {
  if (!origin || origin !== teamOrigin(origin)) throw new TeamError("invalid_origin")
  const parts = /^(ptm1|pti1)\.([0-9a-f]{32})\.[a-zA-Z0-9_-]{43}$/.exec(secret)
  if (!parts || parts[1] !== (name === null ? "ptm1" : "pti1")) throw new TeamError(name === null ? "bad_key" : "bad_invite")
  const { team } = await request(origin, "service", {}, {}, undefined, signal)
  if (team.id !== parts[2]) throw new TeamError("wrong_team")
  if (name !== null) return request(origin, "join", {}, {}, { name, code: secret }, signal, { team: team.id })
  const result = await request(origin, "login", {}, {}, { key: secret }, signal, { team: team.id })
  return new TeamClient(origin, team.id, result.session, result.member, result.policy.requireAdminProof)
}

export class TeamClient {
  readonly drafts = new TeamDrafts()
  readonly origin: string
  readonly team: string
  readonly account: Member
  readonly requireAdminProof: boolean
  private token: string
  private readonly controller = new AbortController()
  onExpired?: () => void

  constructor(origin: string, team: string, token: string, account: Member, requireAdminProof: boolean) {
    this.origin = origin
    this.team = team
    this.account = account
    this.requireAdminProof = requireAdminProof
    this.token = token
  }
  get active() { return !this.controller.signal.aborted }
  resource<K extends ViewerRead>(operation: K, params: Params<K>, query?: Query<K>): Resource<Result<K>> {
    return {
      key: routePath(operation, params, query ?? {}),
      read: signal => this.read(operation, params, query, signal),
    }
  }
  read<K extends ViewerRead>(operation: K, params: Params<K>, query?: Query<K>, signal?: AbortSignal) {
    return this.exchange(operation, params, query ?? {}, undefined, signal)
  }
  write<K extends ViewerMutation>(operation: K, params: Params<K>, body: Body<K>, signal?: AbortSignal) {
    return this.exchange(operation, params, {}, body, signal)
  }
  private async exchange<K extends ViewerRead | ViewerMutation | BodyRead>(
    operation: K, params: Params<K>, query: QueryValues, body: Body<K> | undefined, signal?: AbortSignal,
  ): Promise<Result<K>> {
    const timer = new AbortController()
    const cancel = () => timer.abort()
    if (!this.active) throw new TeamError("unauthorized")
    if (signal?.aborted) throw signal.reason
    if (body && "proof" in body && body.proof !== undefined &&
      (typeof body.proof !== "string" || !body.proof.startsWith("ptm1." + this.team + "."))) {
      throw new TeamError("verify_key", 403)
    }
    this.controller.signal.addEventListener("abort", cancel, { once: true })
    signal?.addEventListener("abort", cancel, { once: true })
    const transportMs = 20000
    const timeout = setTimeout(cancel, transportMs)
    try {
      const send = () => request(this.origin, operation, params, query, body, timer.signal, this, this.token)
      const value = await send().catch(async err => {
        // Reads retry once. A mutation keeps its operation ID for deliberate
        // recovery after an uncertain response.
        if (operations[operation].method !== "GET" || timer.signal.aborted ||
          !(err instanceof TypeError || (err instanceof TeamError && err.status === 503 && err.retryable))) throw err
        const wait = err instanceof TeamError ? err.retryAfterMs ?? 250 : 250
        if (wait >= transportMs) throw err
        await waitForRetry(wait, timer.signal)
        return send()
      })
      if (!this.active) throw new TeamError("unauthorized")
      if (timer.signal.aborted) throw timer.signal.reason
      return value
    } catch (err) {
      if (this.active && err instanceof TeamError && err.message === "unauthorized") this.onExpired?.()
      throw err
    } finally {
      clearTimeout(timeout)
      this.controller.signal.removeEventListener("abort", cancel)
      signal?.removeEventListener("abort", cancel)
    }
  }

  transcript(threadId: string, projectId: string): Resource<History> {
    return {
      key: routePath("messages", { threadId }),
      read: (signal, previous) => this.history(threadId, previous, signal, projectId),
    }
  }
  async searchMessages(threadId: string, projectId: string, body: Body<"searchMessages">, signal: AbortSignal) {
    const result = await this.exchange("searchMessages", { threadId }, {}, body, signal)
    if (result.projectId !== projectId) throw new TeamError("invalid_response")
    return result
  }
  checkInvitation(body: Body<"checkInvitation">, signal: AbortSignal) {
    return this.exchange("checkInvitation", {}, {}, body, signal)
  }
  async matchedPage(threadId: string, projectId: string, hit: MessageMatch, signal: AbortSignal) {
    const page = await this.earlier(threadId, hit.seq + 1, signal, projectId)
    const target = page.messages.at(-1)
    if (!target || target.seq !== hit.seq || target.taskId !== hit.taskId || target.role !== hit.role ||
      target.author !== hit.author || target.created !== hit.created || target.body.length !== hit.units ||
      target.body.slice(hit.offset - hit.prefix.length, hit.offset + hit.match.length + hit.suffix.length) !==
        hit.prefix + hit.match + hit.suffix) throw new TeamError("invalid_response")
    return page
  }
  async history(threadId: string, previous: History | undefined, signal: AbortSignal, projectId: string): Promise<History> {
    const since = previous?.messages.at(-1)?.seq ?? 0
    const data = await this.read("messages", { threadId }, { since: String(since) }, signal)
    if (data.thread.projectId !== projectId) throw new TeamError("invalid_response")
    const page = { thread: data.thread, messages: data.items, running: data.running, more: !!data.page.next }
    if (!previous || !since || page.more) return page
    if (!page.messages.length && previous.running === page.running) return previous
    const joined = [...previous.messages, ...page.messages]
    // Match the server's byte and row budgets during passive viewing, plus
    // one overlap row to bridge an exact page. Older rows remain pageable.
    let start = joined.length, bytes = 0
    while (start > 0 && joined.length - start < limits.page) {
      bytes += messageBytes(joined[start - 1])
      if (bytes > limits.historyBytes) break
      start--
    }
    if (start > 0) start--
    // Sequence numbers are shared by all sessions. Carry only the last
    // dropped sequence so a sparse but contiguous pair of pages can join.
    const predecessor = start ? joined[start - 1].seq : previous.predecessor
    return { ...page, more: previous.more || start > 0, messages: start ? joined.slice(start) : joined, predecessor }
  }
  async earlier(threadId: string, before: number, signal: AbortSignal, projectId: string): Promise<History> {
    const page = await this.read("messages", { threadId }, { before: String(before) }, signal)
    if (page.thread.projectId !== projectId) throw new TeamError("invalid_response")
    return { thread: page.thread, messages: page.items, running: page.running, more: !!page.page.next }
  }
  async following(threadId: string, after: number, signal: AbortSignal, projectId: string): Promise<History["messages"]> {
    const page = await this.read("messages", { threadId }, { after: String(after) }, signal)
    if (page.thread.projectId !== projectId) throw new TeamError("invalid_response")
    return page.items
  }
  authorize(ws: WebSocket, hello: unknown) {
    if (!this.active || !viewerHello.is(hello) || hello.teamId !== this.team) return ws.close(4001)
    ws.send(JSON.stringify({ type: "authenticate", token: this.token }))
  }
  close(logout = true) {
    if (!this.active) return
    this.controller.abort()
    this.drafts.prune(() => false)
    if (logout) {
      void request(this.origin, "logout", {}, {}, {}, AbortSignal.timeout(5000), this, this.token, true).catch(() => {})
    }
    this.token = ""
  }
}
