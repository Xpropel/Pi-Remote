import { TeamDrafts } from "./drafts.ts"
import { t } from "../../i18n/index.ts"
import { hasTeamCredential } from "../../relay/relayEndpoint.ts"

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
export type TaskPageInfo = { total: number; next: number | null }
export type TaskPage = TaskPageInfo & { items: Pending[] }
export type Overview = {
  threads: { id: string; title: string; updated: number }[]
  files: { id: string; name: string }[]
  pending: Pending[]; pendingTotal?: number; reviews?: TaskPageInfo; history?: TaskPageInfo
}
export type History = {
  thread: { id: string; title: string; project: string }
  messages: { seq: number; role: "user" | "assistant"; author: string; body: string; created: number; job: string; stopReason?: "length" }[]
  more: boolean; running: string | null
}

export const rights = { view: 1, prompt: 2, launch: 4, files: 8, schedule: 16, approve: 32, delete: 64 }
export type Right = keyof typeof rights
const prerequisites = { view: 1, prompt: 3, launch: 7, files: 9, schedule: 19, approve: 35, delete: 65 }
export function has(bits: number, right: Right) {
  return (bits & prerequisites[right]) === prerequisites[right]
}
export function adjust(bits: number, right: Right, on: boolean) {
  if (on) return bits | prerequisites[right]
  for (const key of Object.keys(rights) as Right[]) {
    if (prerequisites[key] & rights[right]) bits &= ~rights[key]
  }
  return bits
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

export class TeamError extends Error {}
export function describe(err: unknown): string {
  switch (err instanceof TeamError ? err.message : "") {
    case "invalid_origin": return t("Enter an IP address or domain with an optional port. Use HTTPS outside localhost.")
    case "wrong_team": return t("This key or code belongs to a different team. Check the server address.")
    case "wrong_service": return t("A team service was not found at this address.")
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
    case "slow_down": return t("Too many attempts. Try again in a minute.")
    case "invalid": return t("Check the fields and try again.")
    default: return t("Cannot reach the team service. Check the address, certificate and network.")
  }
}

async function request<T>(base: string, path: string, signal: AbortSignal, data?: object, token?: string, method?: string): Promise<T> {
  const res = await fetch(base + "/team/v1/" + path, {
    method: method || (data ? "POST" : "GET"),
    signal, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  })
  if (!res.headers.get("content-type")?.includes("application/json")) throw new TeamError("wrong_service")
  const payload = await res.json()
  if (!res.ok) throw new TeamError(res.status === 401 && token ? "unauthorized" : payload.error || "unavailable")
  return payload
}

// No fallback to a personal connection. Compare the team incarnation in the
// code with the one advertised by the chosen TLS origin before sending it.
export async function enterTeam(origin: string, secret: string, name: string | null, signal: AbortSignal) {
  if (!origin || origin !== teamOrigin(origin)) throw new TeamError("invalid_origin")
  const parts = /^(ptm1|pti1)\.([0-9a-f]{32})\.[a-zA-Z0-9_-]{43}$/.exec(secret)
  if (!parts || parts[1] !== (name === null ? "ptm1" : "pti1")) throw new TeamError(name === null ? "bad_key" : "bad_invite")
  const info = await request<{ mode: string; version: number; id: string }>(origin, "info", signal)
  if (info.mode !== "team" || info.version !== 1) throw new TeamError("wrong_service")
  if (info.id !== parts[2]) throw new TeamError("wrong_team")
  if (name !== null) {
    const result = await request<{ key: string; name: string }>(origin, "join", signal, { name, code: secret })
    if (!result.key?.startsWith("ptm1." + info.id + ".")) throw new TeamError("wrong_service")
    return result
  }
  const { session } = await request<{ session: string }>(origin, "login", signal, { key: secret })
  if (!session?.startsWith("pts1." + info.id + ".")) throw new TeamError("wrong_service")
  return new TeamClient(origin, info.id, session)
}

export class TeamClient {
  readonly drafts = new TeamDrafts()
  readonly origin: string
  readonly team: string
  private token: string
  private readonly controller = new AbortController()
  onExpired?: () => void

  constructor(origin: string, team: string, token: string) {
    this.origin = origin
    this.team = team
    this.token = token
  }
  get active() { return !this.controller.signal.aborted }
  async call<T>(path: string, data?: object, method?: string): Promise<T> {
    const timer = new AbortController()
    const cancel = () => timer.abort()
    if (!this.active) throw new TeamError("unauthorized")
    if (data && "proof" in data && (typeof data.proof !== "string" || !data.proof.startsWith("ptm1." + this.team + "."))) {
      throw new TeamError("verify_key")
    }
    this.controller.signal.addEventListener("abort", cancel, { once: true })
    const timeout = setTimeout(cancel, 20000)
    try {
      const value = await request<T>(this.origin, path, timer.signal, data, this.token, method)
      if (!this.active) throw new TeamError("unauthorized")
      return value
    } catch (err) {
      if (this.active && err instanceof TeamError && err.message === "unauthorized") this.onExpired?.()
      throw err
    } finally {
      clearTimeout(timeout)
      this.controller.signal.removeEventListener("abort", cancel)
    }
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
