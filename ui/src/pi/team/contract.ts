import { operations, type Operation, type QueryValues, type Result } from "./generated/contract.ts"
import {
  activeStates, credentialKinds, has, hasTeamCredential, historyStates, id, limits, messageLiteral, receipt, rights, searchKey,
  type Granted, type Member, type Page,
  type Right, type TaskItem,
} from "./generated/models.ts"
import { objectValue, utf8Length } from "./generated/schema.ts"

type Context = {
  team?: string
  account?: Member
  params: Record<string, string>
  query: QueryValues
  body?: Record<string, unknown> | null
}
type Validate<K extends Operation> = (data: Result<K>, context: Context) => boolean

function grant(project: Pick<Granted, "bits">, allowNone = false) {
  return (allowNone || project.bits > 0) &&
    (Object.keys(rights) as Right[]).every(right => !(project.bits & rights[right]) || has(project.bits, right))
}
function unique(rows: { id: string }[]) {
  return new Set(rows.map(row => row.id)).size === rows.length
}
function pageValid(data: { items: unknown[]; page: Page; total?: number }, { query }: Context) {
  const { previous, next } = data.page
  if (!data.items.length && (next || previous)) return false
  if ((query.before && query.before === next) || (query.after && query.after === previous)) return false
  if (data.total !== undefined) {
    if (data.total < data.items.length) return false
    if (!query.before && !query.after && (data.total > data.items.length) !== !!next) return false
  }
  return true
}
function descending(rows: { seq: number }[]) {
  return rows.every((item, i) => !i || item.seq < rows[i - 1].seq)
}
export function taskMatches(row: TaskItem, term: string, review: boolean) {
  return !term || searchKey(row.title).includes(term) || (review && searchKey(row.author).includes(term))
}
function tasks<K extends "active" | "reviews" | "history">(section: K): Validate<K> {
  return (data, c) => {
    if (data.projectId !== c.params.projectId || !pageValid(data, c) || !unique(data.items) || !descending(data.items)) return false
    const term = typeof c.query.q === "string" ? searchKey(c.query.q) : ""
    return data.items.every((row: TaskItem) => {
      if (row.own !== (row.memberId === c.account?.id)) return false
      if (c.query.state && row.state !== c.query.state) return false
      if (!taskMatches(row, term, section === "reviews")) return false
      if (row.rejectionReason && (section !== "history" || !row.own || row.state !== "rejected")) return false
      const size = utf8Length(row.preview)
      if (row.promptBytes <= limits.taskPreviewBytes ? size !== row.promptBytes : size < limits.taskPreviewBytes - 3) return false
      if (section === "reviews") return !row.own && row.state === "approval"
      return row.own && (section === "active" ? activeStates : historyStates).some(state => state === row.state)
    })
  }
}
function credential(value: string, prefix: string, team?: string) {
  const [kind, issuer, code, ...rest] = value.split(".")
  return !rest.length && kind === prefix && issuer === team && /^[a-zA-Z0-9_-]{43}$/.test(code)
}
function enrollment(data: Result<"registerProject">, context: Context, projectRevision: number) {
  return data.projectRevision === projectRevision && typeof context.body?.version === "number" &&
    data.version === context.body.version + 1 && credential(data.code, credentialKinds.enrollment, context.team)
}

// Committed rows are immutable. Reuse the exact byte count from wire
// validation when advancing the visible history without retaining old rows.
type Message = Result<"messages">["items"][number]
const sizes = new WeakMap<Message, { body: string; bytes: number }>()
export function messageBytes(row: Message) {
  const known = sizes.get(row)
  if (known?.body === row.body) return known.bytes
  const bytes = utf8Length(row.body)
  sizes.set(row, { body: row.body, bytes })
  return bytes
}

// The generated wire validators enforce shapes. These checks bind a valid
// object to its particular request, account and visible position.
function maintenanceValid(check: Result<"serviceStatus">["expiry"], uptimeMs: number) {
  if (check.state === "starting") return true
  if (check.lastSuccessAgoMs !== null && check.lastSuccessAgoMs > uptimeMs) return false
  if (check.state === "delayed") return check.delayMs <= (check.lastSuccessAgoMs ?? uptimeMs)
  return check.recoveredAgoMs === null ||
    (check.recoveredAgoMs <= uptimeMs && check.recoveredAgoMs >= check.lastSuccessAgoMs)
}

const checks: Partial<{ [K in Operation]: Validate<K> }> = {
  login: (data, c) => credential(data.session, credentialKinds.session, c.team),
  logins: data => unique(data.items) && data.items.filter(row => row.current).length === 1,
  revokeLogin: (data, c) => data.id === c.params.sessionId,
  join: (data, c) => credential(data.key, credentialKinds.member, c.team) &&
    typeof c.body?.name === "string" && data.name.normalize("NFKC").toLowerCase() === c.body.name.trim().normalize("NFKC").toLowerCase(),
  me: ({ team, member }, c) => team.id === c.team && member.id === c.account?.id &&
    member.revision === c.account.revision && member.role === c.account.role,
  projects: (data, c) => {
    if (!pageValid(data, c) || !unique(data.items)) return false
    const shown = data.items.reduce((n, row) => n + (row.reviews ?? 0), 0)
    if (data.reviews < shown || (c.query.reviews && data.total > data.reviews)) return false
    if (!c.query.q && !c.query.before && !c.query.after && !data.page.next && data.reviews !== shown) return false
    return data.items.every(row => grant(row) && (row.reviews ? row.approval && has(row.bits, "approve") : !c.query.reviews))
  },
  project: ({ project, files }, c) => project.id === c.params.projectId && grant(project) && unique(files) &&
    (project.reviewerAvailable !== null) === (project.approval && has(project.bits, "prompt")) &&
    (!files.length || has(project.bits, "files")),
  file: (data, c) => data.id === c.params.fileId && data.projectId === c.params.projectId,
  threads: (data, c) => data.projectId === c.params.projectId && pageValid(data, c) && unique(data.items) &&
    data.items.every((row, i, items) => !i || row.updated < items[i - 1].updated ||
      (row.updated === items[i - 1].updated && row.id < items[i - 1].id)),
  createThread: (data, c) => data.projectId === c.params.projectId &&
    typeof c.body?.title === "string" && data.title === c.body.title.trim().normalize("NFC"),
  deleteThread: (data, c) => data.id === c.params.threadId,
  messages: (data, c) => {
    if (data.thread.id !== c.params.threadId || !pageValid(data, c)) return false
    const { items, page } = data
    if (page.next && page.next !== String(items[0]?.seq)) return false
    if (page.previous && page.previous !== String(items.at(-1)?.seq)) return false
    if (c.query.since && page.previous) return false
    const upper = Number(c.query.before ?? Number.MAX_SAFE_INTEGER)
    let previous = Number(c.query.since ?? c.query.after ?? 0), bytes = 0
    const seen = new Set<string>()
    for (const row of items) {
      const key = row.taskId + row.role
      const size = messageBytes(row)
      bytes += size
      if (seen.has(key) || row.seq <= previous || row.seq >= upper || bytes > limits.historyBytes) return false
      if (row.role === "user" && (row.stopReason !== undefined || size > limits.promptBytes)) return false
      seen.add(key)
      previous = row.seq
    }
    return true
  },
  searchMessages: (data, c) => {
    const { upper, scan, items, page } = data
    const { first, last, count, bytes } = scan
    const { term, cursor, projectRevision } = c.body ?? {}
    if (typeof term !== "string" || data.threadId !== c.params.threadId || data.projectRevision !== projectRevision) return false
    if (count === 0) return !cursor && !upper && !first && !last && !bytes && !items.length && !page.next
    // A page with no hits may still advance through committed messages.
    if (!upper || !first || !last || upper >= Number.MAX_SAFE_INTEGER || (cursor ? first >= upper : first !== upper) ||
      first < last || count > first - last + 1 || (count === 1) !== (first === last) ||
      items.length > count || !descending(items) || bytes < count || page.next === cursor) return false
    const pattern = messageLiteral(term)
    let units = 0
    return items.every(hit => {
      const end = hit.offset + hit.match.length
      const left = Math.min(hit.offset, limits.searchContext) - hit.prefix.length
      const right = Math.min(hit.units - end, limits.searchContext) - hit.suffix.length
      units += hit.units
      return hit.seq <= first && hit.seq >= last && units <= bytes &&
        (hit.newer === null ? hit.seq === upper : hit.newer > hit.seq && hit.newer <= upper) &&
        (hit.role !== "user" || hit.units <= limits.promptBytes) &&
        left >= 0 && left <= 1 && right >= 0 && right <= 1 &&
        pattern.exec(hit.match)?.[0] === hit.match && !hasTeamCredential(hit.prefix + hit.match + hit.suffix)
    })
  },
  summary: (data, c) => data.projectId === c.params.projectId && unique(data.pending) &&
    data.total === data.pending.length + data.reviews + data.history,
  usage: (data, c) => {
    const day = 86_400_000
    const today = data.asOf - data.asOf % day
    if (data.projectId !== c.params.projectId || data.scope !== (c.query.scope ?? "mine") ||
      data.days !== Number(c.query.days ?? 7) || (data.scope === "project" && c.account?.role !== "admin") ||
      data.from !== today - (data.days - 1) * day) return false
    let end = today + day, replies = 0, tokens = 0, cost = 0
    for (const row of data.items) {
      if (row.day % day !== 0 || row.day < data.from || row.day >= end) return false
      end = row.day
      if (row.priced > row.reported || row.reported > row.replies ||
        (row.estimatedUsdMicros === null) !== (row.priced === 0)) return false
      const counts = [row.input, row.output, row.cacheRead, row.cacheWrite]
      const sum = counts.reduce((n, part) => n + part, 0)
      const amount = row.estimatedUsdMicros ?? 0
      if (sum < row.reported || counts.some(part => part > row.reported * limits.tokensPerComponent) ||
        amount < row.priced || amount > row.priced * limits.usdMicrosPerReply) return false
      replies += row.replies
      tokens += sum
      cost += amount
    }
    return [replies, tokens, cost].every(Number.isSafeInteger)
  },
  active: tasks("active"),
  reviews: tasks("reviews"),
  history: tasks("history"),
  task: (data, c) => data.id === c.params.taskId,
  taskPrompt: (data, c) => data.taskId === c.params.taskId && data.revision === Number(c.query.revision),
  decideTask: (data, c) => {
    if (data.id !== c.params.taskId || data.revision !== Number(c.body?.taskRevision) + 1) return false
    switch (c.body?.action) {
      case "approve": return data.state === "queued"
      case "reject": return data.state === "rejected"
      case "dismiss": return data.state === "dismissed"
      case "cancel": return data.state === "cancelled" || data.state === "interrupted"
      default: return false
    }
  },
  serviceStatus: (data, c) => c.account?.role === "admin" &&
    data.workers + data.viewers <= limits.connections && data.running <= data.workers &&
    ((data.viewerResets === 0) === (data.lastResetAgoMs === null)) &&
    (data.lastResetAgoMs === null || data.lastResetAgoMs <= data.uptimeMs) &&
    maintenanceValid(data.expiry, data.uptimeMs) && maintenanceValid(data.recovery, data.uptimeMs),
  members: (data, c) => pageValid(data, c) && unique(data.items) &&
    data.items.filter(row => row.role === "admin" && row.active && row.activated).length <= data.administrators,
  member: ({ member, asOf }, c) => member.id === c.params.memberId &&
    (!member.activated || member.active) && (member.active || !member.grantCount) &&
    (member.expires === null || (member.active && !member.activated && member.expires > asOf)),
  grants: (data, c) => data.member.id === c.params.memberId && pageValid(data, c) && unique(data.items) &&
    data.items.every(row => grant(row, c.query.access !== "granted")),
  grant: (data, c) => data.member.id === c.params.memberId && data.project.id === c.params.projectId &&
    grant(data.project, true) && (data.member.active || data.project.bits === 0),
  devices: (data, c) => pageValid(data, c) && unique(data.items) &&
    data.items.every(row => (!c.query.enrolled || row.enrolled) && (row.reviewers !== null) === (row.approval && row.enrolled)),
  device: ({ memberId, project, bits, version, enrollmentVersion, asOf }, c) =>
    c.account?.role === "admin" && memberId === c.account.id && project.id === c.params.projectId &&
    (enrollmentVersion === null || enrollmentVersion <= version) && grant({ bits }, true) &&
    (project.expires === null || project.expires > asOf) &&
    (project.reviewers !== null) === (project.approval && project.enrolled) &&
    (project.enrolled ? project.expires === null : !bits && !project.online && !project.owner),
  projectMembers: (data, c) => data.projectId === c.params.projectId &&
    pageValid(data, c) && unique(data.items) && data.items.every(row => grant(row)),
  assignOwner: (data, c) => data.projectId === c.params.projectId && (data.owner?.id ?? null) === c.body?.ownerId,
  audit: (data, c) => {
    if (!pageValid(data, c) || !descending(data.items)) return false
    const term = typeof c.query.q === "string" ? searchKey(c.query.q) : ""
    const labels = Array.isArray(c.query.labels) ? c.query.labels : []
    if (!term && !labels.length) return true
    if (id.is(term)) return data.items.every(row => row.requestId === term || row.target === term)
    return data.items.every(row =>
      (labels.includes("system") && row.actor === null) ||
      (labels.includes("denied") && row.action.startsWith("deny_")) || labels.includes(row.action) ||
      (term && [row.actor, row.action, row.targetName, row.relatedMember].some(value => value && searchKey(value).includes(term))))
  },
  checkInvitation: ({ memberId, invalid }, c) => {
    const choices = c.body?.initialGrants
    return memberId === c.account?.id && objectValue(choices) &&
      new Set(invalid).size === invalid.length && invalid.every(id => Object.hasOwn(choices, id))
  },
  invite: (data, c) => data.memberRevision === 1 &&
    (data.code === null || credential(data.code, credentialKinds.invite, c.team)) &&
    data.grantCount === Object.keys(c.body?.initialGrants ?? {}).length &&
    typeof c.body?.name === "string" && data.name === c.body.name.trim().normalize("NFC"),
  editMember: ({ id, memberRevision, changed, version, invitation }, c) => {
    const observed = c.body?.memberRevision
    const account = c.body?.account
    const grants = c.body?.grants
    if (id !== c.params.memberId || typeof observed !== "number" || memberRevision !== observed + Number(changed)) return false
    if (objectValue(account) && (typeof account.version !== "number" || version !== account.version + Number(changed))) return false
    if (objectValue(grants)) {
      const edited = Object.values(grants).some(item => objectValue(item) && item.before !== item.bits)
      if (edited !== changed && (edited || !account)) return false
    }
    return !invitation || (changed && objectValue(account) && account.active === true && invitation.id === id &&
      invitation.memberRevision === memberRevision && invitation.version === version &&
      credential(invitation.code, credentialKinds.invite, c.team))
  },
  resetMember: (data, c) => data.id === c.params.memberId && data.version === Number(c.body?.version) + 1 &&
    credential(data.code, credentialKinds.invite, c.team),
  registerProject: (data, c) => enrollment(data, c, 1) && typeof c.body?.name === "string" && typeof c.body.device === "string" &&
    data.name === c.body.name.trim().normalize("NFC") && data.device === c.body.device.trim().normalize("NFC"),
  renewProject: (data, c) => data.id === c.params.projectId && enrollment(data, c, Number(c.body?.projectRevision)),
  replaceHost: (data, c) => data.id === c.params.projectId && enrollment(data, c, Number(c.body?.projectRevision) + 1),
}

export function validReply<K extends Operation>(
  operation: K, value: unknown, context: Context,
): value is { ok: true; requestId: string; data: Result<K> } {
  const spec = operations[operation]
  if (!spec.success.is(value)) return false
  if (spec.durable) {
    const data: unknown = value.data
    const ticket = "receipt" in value ? value.receipt : undefined
    if (!receipt.is(ticket) || !objectValue(data) ||
      ticket.operationId !== context.body?.operationId || ticket.resourceId !== data.id) return false
    if (operation === "submitTask") {
      const source = context.body?.retryOf ?? context.body?.replacePending
      if (objectValue(source) && source.taskId === data.id) return false
      if (!ticket.replayed && (data.revision !== 1 || (data.state !== "queued" && data.state !== "approval"))) return false
    }
  }
  const check = checks[operation] as Validate<K> | undefined
  return !check || check(value.data as Result<K>, context)
}
