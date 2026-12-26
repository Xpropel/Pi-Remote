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

export type Capabilities = {
  pagedProjects?: boolean; incrementalHistory?: boolean; decisionRequests?: boolean; projectRevision?: boolean
}

export type ReplyContext = {
  team?: string; account?: { id: string; role: string; revision: number }; capabilities?: Capabilities
}
type Row = Record<string, unknown>
const record = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v)
const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v)
const name = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const positive = (v: unknown): v is number => count(v) && v > 0
const optionalTime = (v: unknown) => v === null || positive(v)
const grant = (bits: unknown) => positive(bits) && bits <= 127 &&
  (Object.keys(rights) as Right[]).every(right => !(bits & rights[right]) || has(bits, right))
const member = (v: unknown): v is Row => record(v) && id(v.id) && name(v.name) &&
  (v.role === "member" || v.role === "admin") && positive(v.revision)
const project = (p: Row) => id(p.id) && name(p.name) && name(p.device) && positive(p.revision) &&
  typeof p.online === "boolean" && typeof p.approval === "boolean"
const active = new Set(["queued", "approval", "running"])
const history = new Set(["interrupted", "failed", "rejected", "missed"])
const knownStates = new Set([...active, ...history, "blocked", "done", "cancelled", "dismissed"])

function rows(value: unknown, check: (row: Row) => boolean, max = Infinity): value is Row[] {
  if (!Array.isArray(value) || value.length > max) return false
  const seen = new Set<string>()
  for (const row of value) {
    if (!record(row) || !id(row.id) || seen.has(row.id) || !check(row)) return false
    seen.add(row.id)
  }
  return true
}

// Sequence numbers belong to the database, so a valid page can have gaps.
// Reject duplicate, reversed and out-of-window rows before merging any of it.
function ordered(value: unknown, query: URLSearchParams, ascending: boolean, max: number): value is Row[] {
  const before = Number(query.get("before") ?? Number.MAX_SAFE_INTEGER)
  const after = Number(query.get("after") ?? 0)
  if (!Array.isArray(value) || value.length > max) return false
  let previous = ascending ? after : before
  for (const row of value) {
    if (!record(row) || !positive(row.seq) || row.seq <= after || row.seq >= before ||
      (ascending ? row.seq <= previous : row.seq >= previous)) return false
    previous = row.seq
  }
  return true
}

function validHistory(page: Row, session: string, query: URLSearchParams) {
  const { thread, messages, running, more } = page
  return record(thread) && thread.id === session && id(thread.project) && name(thread.title) &&
    (running === null || id(running)) && typeof more === "boolean" &&
    ordered(messages, query, true, 40) && (!more || !!messages.length) &&
    messages.every(m => (m.role === "user" || m.role === "assistant") && id(m.job) &&
      name(m.author) && positive(m.created) && typeof m.body === "string" &&
      (m.stopReason === undefined || (m.role === "assistant" && m.stopReason === "length")))
}

function validSessions(page: Row, query: URLSearchParams) {
  const { threads, files, previous, next } = page
  if (!rows(files, item => name(item.name), 16) || !rows(threads, item => name(item.title) && positive(item.updated), 40)) return false
  const cursor = (row: Row) => row.updated + "." + row.id
  // IDs have fixed width. Compare timestamp lengths before lexical order.
  const older = (a: string, b: string) => a.length === b.length ? a < b : a.length < b.length
  const before = query.get("before"), after = query.get("after")
  let upper = before
  for (const row of threads) {
    const current = cursor(row)
    if ((upper && !older(current, upper)) || (after && !older(after, current))) return false
    upper = current
  }
  return (previous === null || (threads.length > 0 && previous === cursor(threads[0]))) &&
    (next === null || (threads.length > 0 && next === cursor(threads[threads.length - 1])))
}

function validSummary(page: Row) {
  const { pending, pendingTotal, reviews, history } = page
  return rows(pending, row => id(row.thread) && typeof row.state === "string" && active.has(row.state), 100) &&
    count(pendingTotal) && record(reviews) && count(reviews.total) && record(history) && count(history.total) &&
    pendingTotal === pending.length + reviews.total + history.total
}

function task(row: Row) {
  return id(row.thread) && typeof row.state === "string" && (active.has(row.state) || history.has(row.state)) &&
    typeof row.own === "boolean" && name(row.author) && name(row.title) && typeof row.prompt === "string" && optionalTime(row.due)
}

function validTasks(page: Row, section: string, query: URLSearchParams, context: ReplyContext) {
  const { items, total, previous, next } = page
  if (!rows(items, task, 40) || !ordered(items, query, false, 40) || !count(total) || total < items.length) return false
  if (!query.size && (total > items.length) !== (next !== null)) return false
  if (next !== null && (!items.length || next !== items.at(-1)?.seq)) return false
  if ((context.capabilities?.pagedProjects || previous !== undefined) && previous !== null &&
    (!items.length || previous !== items[0].seq)) return false
  return items.every(row => {
    if (!id(row.member) || !positive(row.created)) return false
    if (context.account && row.own !== (row.member === context.account.id)) return false
    if (section === "reviews") return !row.own && row.state === "approval"
    return row.own && (section === "active" ? active : history).has(String(row.state))
  })
}

function legacyPage(info: unknown) {
  return info === undefined || (record(info) && count(info.total) && (info.next === null || positive(info.next)))
}

function credential(value: unknown, prefix: string, team?: string) {
  if (typeof value !== "string" || !team) return false
  const [kind, issuer, code, ...rest] = value.split(".")
  return !rest.length && kind === prefix && issuer === team && /^[a-zA-Z0-9_-]{43}$/.test(code)
}

export function validReply(path: string, method: string, body: unknown, context: ReplyContext): boolean {
  if (!record(body)) return false
  const [route, search] = path.split("?")
  const [resource, target, section, child] = route.split("/")
  const query = new URLSearchParams(search)
  const { team, account, capabilities } = context
  if (route === "info") {
    const flags = body.capabilities
    return body.mode === "team" && body.version === 1 && id(body.id) &&
      (flags === undefined || (record(flags) && ["pagedProjects","incrementalHistory","decisionRequests","projectRevision"]
        .every(key => flags[key] === undefined || typeof flags[key] === "boolean")))
  }
  if (route === "login") return credential(body.session, "pts1", team) && member(body.member)
  if (route === "join") return credential(body.key, "ptm1", team) && name(body.name)
  if (method === "GET") {
    if (route === "self") return record(body.team) && body.team.id === team && name(body.team.name) &&
      member(body.member) && (!account || (body.member.id === account.id && body.member.role === account.role &&
        body.member.revision === account.revision)) &&
      rows(body.projects, p => project(p) && grant(p.bits))
    if (route === "members") return positive(body.version) &&
      rows(body.members, m => member(m) && typeof m.active === "boolean" && typeof m.activated === "boolean" &&
        optionalTime(m.expires) && count(m.queued) && count(m.running) && record(m.grants) &&
        Object.entries(m.grants).every(([key, bits]) => id(key) && grant(bits))) &&
      rows(body.projects, p => project(p) && typeof p.enrolled === "boolean" && optionalTime(p.expires))
    if (route === "audit") return ordered(body.entries, query, false, 50) && body.entries.every(row =>
      name(row.action) && positive(row.created) && positive(row.version) && (row.actor === null || name(row.actor)) &&
      (row.target === null || name(row.target)))
    if (resource === "sessions") return validHistory(body, target, query)
    if (resource !== "projects") return false
    if ((body.project !== undefined || (section && capabilities?.pagedProjects)) && body.project !== target) return false
    switch (section) {
      case undefined:
        return rows(body.threads, item => name(item.title) && positive(item.updated)) &&
          rows(body.files, item => name(item.name), 16) && rows(body.pending, task) &&
          (body.pendingTotal === undefined || (count(body.pendingTotal) && body.pendingTotal >= body.pending.length)) &&
          legacyPage(body.reviews) && legacyPage(body.history)
      case "files":
        return (body.id === child || (!capabilities?.pagedProjects && body.id === undefined)) &&
          name(body.name) && typeof body.content === "string"
      case "sessions": return validSessions(body, query)
      case "tasks": return validSummary(body)
      case "active":
      case "reviews":
      case "history": return validTasks(body, section, query, context)
      default: return false
    }
  }

  // DELETE and an ordinary member update intentionally acknowledge with {}.
  if (method === "DELETE" || (method === "PATCH" && !Object.keys(body).length)) return true
  if (resource === "projects" && section === "sessions") {
    return id(body.id) && name(body.title) && (body.project === target || (!capabilities?.pagedProjects && body.project === undefined))
  }
  if (resource === "sessions" && section === "messages") return id(body.id) && typeof body.state === "string" && knownStates.has(body.state)
  if (resource === "jobs") return typeof body.state === "string" && ["queued","rejected","cancelled","interrupted","dismissed"].includes(body.state)
  const registration = resource === "projects"
  return credential(body.code, registration ? "pte1" : "pti1", team) && name(body.name) && positive(body.expires) &&
    (!registration || (id(body.id) && (!target || target === body.id) && name(body.device)))
}
