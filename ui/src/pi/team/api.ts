import { validReply, type ReplyContext, type Capabilities } from "./contract.ts"
import { TeamDrafts } from "./drafts.ts"
import { getLanguage, t } from "../../i18n/index.ts"
import { hasTeamCredential } from "../../relay/relayEndpoint.ts"

export { adjust, has, rights, type Right } from "./contract.ts"

export type Member = { id: string; name: string; role: "admin" | "member"; revision: number }
export type Project = { id: string; revision: number; device: string; name: string; online: boolean; approval: boolean }
export type Granted = Project & { bits: number }
export type Self = { team: { id: string; name: string }; member: Member; projects: Granted[] }
export type Entry = Member & {
  active: boolean; activated: boolean; expires: number | null; grants: Record<string, number>; queued: number; running: number
}
export type Roster = {
  version: number; members: Entry[]; projects: (Project & { enrolled: boolean; expires: number | null })[]
}
export type Ticket = { name: string; code: string; expires: number; id?: string; device?: string }
export type Audit = { seq: number; created: number; actor: string | null; action: string; target: string | null; version: number }
export type Pending = {
  id: string; author: string; own: boolean; thread: string; title: string; prompt: string; due: number | null
  state: "approval" | "queued" | "running" | "interrupted" | "failed" | "missed" | "rejected"
}
export type TaskStatus = Pick<Pending, "id" | "state" | "thread">
export type TaskSummary = {
  pending: TaskStatus[]; pendingTotal: number; reviews: { total: number }; history: { total: number }
}
export type TaskPageInfo = { total: number; next: number | null; previous?: number | null }
export type TaskPage = TaskPageInfo & { items: Pending[] }
export type SessionRef = { id: string; title: string }
export type SessionPage = {
  threads: (SessionRef & { updated: number })[]
  files: { id: string; name: string }[]
  previous?: string | null; next?: string | null
}
export type Overview = SessionPage & {
  pending: Pending[]; pendingTotal?: number; reviews?: TaskPageInfo; history?: TaskPageInfo
}
export type History = {
  thread: { id: string; title: string; project: string }
  messages: { seq: number; role: "user" | "assistant"; author: string; body: string; created: number; job: string; stopReason?: "length" }[]
  more: boolean; running: string | null
}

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
  constructor(code: string, status = 0, retryable = false, retryAfterMs?: number) {
    super(code)
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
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
    case "forbidden": return t("You do not have permission for this action.")
    case "last_admin": return t("At least one active administrator must remain.")
    case "duplicate_member": return t("This member name is already in use.")
    case "duplicate_project": return t("This device already has a project with that name.")
    case "conflict": return t("The server changed. Review the latest details and try again.")
    case "missing": return t("This item is no longer available.")
    case "past_due": return t("Choose a time in the future.")
    case "queue_full": return t("Cancel a pending message before adding another.")
    case "bad_message": return t("Enter a message of up to 32 KB.")
    case "slow_down": {
      if (!(err instanceof TeamError) || !err.retryAfterMs) return t("Too many attempts. Try again in a minute.")
      const next = new Date(Date.now() + err.retryAfterMs).toLocaleTimeString(getLanguage())
      return t("Too many requests") + " · " + t("Retry") + " " + next
    }
    case "invalid": return t("Check the fields and try again.")
    default: return t("Cannot reach the team service. Check the address, certificate and network.")
  }
}

async function request<T>(
  base: string, path: string, signal: AbortSignal, data?: object, token?: string,
  method = data ? "POST" : "GET", context: ReplyContext = {},
): Promise<T> {
  const res = await fetch(base + "/team/v1/" + path, {
    method,
    signal, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  })
  if (token && res.status === 401) throw new TeamError("unauthorized", 401)
  const invalid = token ? "invalid_response" : "wrong_service"
  if (!/^application\/json(?:\s*;|$)/i.test(res.headers.get("content-type") || "")) throw new TeamError(invalid)
  let payload
  try { payload = await res.json() }
  catch {
    if (signal.aborted) throw signal.reason
    throw new TeamError(invalid)
  }
  if (!res.ok || (payload && Object.hasOwn(payload, "error"))) {
    const code = typeof payload?.error === "string" ? payload.error : "unavailable"
    const delay = payload?.retryAfterMs
    const header = res.headers.get("Retry-After")
    const seconds = header && /^\d+$/.test(header) ? Number(header) : NaN
    const retryAfter = Number.isSafeInteger(delay) && delay >= 0 ? delay :
      Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined
    throw new TeamError(code, res.status, payload?.retryable === true, retryAfter)
  }
  if (!validReply(path, method, payload, context)) throw new TeamError(invalid)
  return payload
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

// No fallback to a personal connection. Compare the team incarnation in the
// code with the one advertised by the chosen TLS origin before sending it.
export async function enterTeam(origin: string, secret: string, name: string | null, signal: AbortSignal) {
  if (!origin || origin !== teamOrigin(origin)) throw new TeamError("invalid_origin")
  const parts = /^(ptm1|pti1)\.([0-9a-f]{32})\.[a-zA-Z0-9_-]{43}$/.exec(secret)
  if (!parts || parts[1] !== (name === null ? "ptm1" : "pti1")) throw new TeamError(name === null ? "bad_key" : "bad_invite")
  const info = await request<{ mode: string; version: number; id: string; capabilities?: Capabilities }>(origin, "info", signal)
  if (info.id !== parts[2]) throw new TeamError("wrong_team")
  if (name !== null) {
    return request<{ key: string; name: string }>(origin, "join", signal, { name, code: secret }, undefined, "POST", { team: info.id })
  }
  const result = await request<{ session: string; member: Member }>(
    origin, "login", signal, { key: secret }, undefined, "POST", { team: info.id })
  return new TeamClient(origin, info.id, result.session, info.capabilities, result.member)
}

export class TeamClient {
  readonly drafts = new TeamDrafts()
  readonly origin: string
  readonly team: string
  readonly account?: Member
  readonly capabilities: Capabilities
  private token: string
  private readonly controller = new AbortController()
  onExpired?: () => void

  constructor(origin: string, team: string, token: string, capabilities: Capabilities = {}, account?: Member) {
    this.origin = origin
    this.team = team
    this.account = account
    this.token = token
    this.capabilities = capabilities
  }
  get active() { return !this.controller.signal.aborted }
  // A replaced host can receive the same project ID and grants. Bind a
  // delayed write to the revision where the user composed or confirmed it.
  forProject(project: Project, data: object) {
    return this.capabilities.projectRevision ? { ...data, projectRevision: project.revision } : data
  }
  async call<T>(path: string, data?: object, method?: string, signal?: AbortSignal): Promise<T> {
    const timer = new AbortController()
    const cancel = () => timer.abort()
    if (!this.active) throw new TeamError("unauthorized")
    if (signal?.aborted) throw signal.reason
    if (data && "proof" in data && (typeof data.proof !== "string" || !data.proof.startsWith("ptm1." + this.team + "."))) {
      throw new TeamError("verify_key")
    }
    this.controller.signal.addEventListener("abort", cancel, { once: true })
    signal?.addEventListener("abort", cancel, { once: true })
    const transportMs = 20000
    const timeout = setTimeout(cancel, transportMs)
    try {
      const send = () => request<T>(this.origin, path, timer.signal, data, this.token, method, this)
      const value = await send().catch(async err => {
        // Only reads have a transparent retry. A mutation needs the caller's
        // retained request ID and a deliberate retry of the same operation.
        if (data || (method && method !== "GET") || timer.signal.aborted ||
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
  async history(path: string, previous: History | undefined, signal: AbortSignal, project = previous?.thread?.project) {
    const after = previous?.messages.at(-1)?.seq ?? 0
    const tail = this.capabilities.incrementalHistory
    const page = await this.call<History>(tail ? path + "?after=" + after : path, undefined, "GET", signal)
    if (project && page.thread.project !== project) throw new TeamError("invalid_response")
    if (!tail || !previous || !after || page.more) return page
    if (!page.messages.length && previous.running === page.running) return previous
    const joined = [...previous.messages, ...page.messages]
    // Retain one overlapping row, even if exactly 40 messages arrived. The
    // transcript uses this anchor to distinguish a continuous tail from a gap.
    return { ...page, more: previous.more || joined.length > 41, messages: joined.slice(-41) }
  }
  async earlier(path: string, before: number, signal: AbortSignal, project?: string) {
    const query = "?before=" + before + (this.capabilities.incrementalHistory ? "&compact=1" : "")
    const page = await this.call<History>(path + query, undefined, "GET", signal)
    if (project && page.thread.project !== project) throw new TeamError("invalid_response")
    return page
  }
  authorize(ws: WebSocket, hello: { mode?: string; id?: string }) {
    if (!this.active || hello.mode !== "team" || hello.id !== this.team) return ws.close(4001)
    ws.send(JSON.stringify({ type: "auth", token: this.token }))
  }
  close(logout = true) {
    if (!this.active) return
    this.controller.abort()
    this.drafts.prune(() => false)
    if (logout) {
      void fetch(this.origin + "/team/v1/logout", {
        method: "POST", body: "{}", redirect: "error", keepalive: true, credentials: "omit", referrerPolicy: "no-referrer",
        headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json" },
      }).catch(() => {})
    }
    this.token = ""
  }
}
