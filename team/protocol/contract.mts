// This is the only HTTP route table. It drives validation and documentation
// as well as the request and result types consumed by the web application.
import { array, bool, choice, integer, literal, model, nullable, object, optional, string, union, type Infer, type Schema } from "./schema.mts"
import {
  BASE, VERSION, activeStates, historyStates, auditEntry, auditLabels, bits, collection, credential, currentProject, cursor, device, enrollment, entry, fileContent,
  fileName, granted, id, impact, invitation, invitationReceipt, limits, loginDevice, member, messages, name, operationId, owner, project, projectMember, prompt,
  listedProject, memberEdit, receipt, rejectionReason, revision, snapshot, taskIssue, taskItem, taskPrompt, taskResult, taskState, taskSummary, thread, timestamp, title,
  hasTeamCredential, initialGrants, messageMatches, messageSearch, retrySource, sharedFiles,
  receiptFields, replayedInvitation, snapshotInventory, snapshotPublication, usageReport, usageScope,
} from "./models.mts"

const noQuery = object({})
const boundaries = { before: optional(cursor), after: optional(cursor) }
const directoryFields = { ...boundaries, q: optional(string({ min: 1, max: 120 })) }
const directoryQuery = object(directoryFields)
const activeQuery = object({ ...directoryFields, state: optional(choice(...activeStates)) })
const historyQuery = object({ ...directoryFields, state: optional(choice(...historyStates)) })
const projectQuery = object({ ...directoryFields, reviews: optional(literal("pending")) })
const deviceQuery = object({ ...directoryFields, enrolled: optional(literal("true")) })
const grantQuery = object({ ...directoryFields, access: optional(literal("granted")) })
const labels = array(choice(...auditLabels), auditLabels.length, 1)
const labelCharacters = auditLabels.join(",").length
const auditQuery = object({ ...directoryFields, labels: optional({
  json: {
    ...labels.json, uniqueItems: true,
    description: "Include rows matching any label or the text in q. system matches an absent actor and denied matches deny_* actions. Omit labels for exact request and target ID searches.",
  },
  is: (value: unknown): value is Infer<typeof labels> => labels.is(value) && new Set(value).size === value.length,
}) })
const sequence = string({ pattern: /^[1-9][0-9]{0,15}$/ })
const messageQuery = object({
  before: optional(sequence), after: optional(sequence), since: optional(string({ pattern: /^(0|[1-9][0-9]{0,15})$/ })),
})
const empty = object({})
const guard = { version: revision, proof: optional(credential) }
const projectGuard = { ...guard, projectRevision: revision }
const write = { operationId, projectRevision: revision }
const submission = { ...write, message: prompt, due: optional(nullable(timestamp)) }
const transition = { ...write, taskRevision: revision }
const review = { ...transition, reviewId: optional(id) }
const team = model("Team", object({ id, name }))
const policy = model("Policy", object({ requireAdminProof: bool }))

const maintenance = model("MaintenanceCheck", union(
  object({ state: literal("starting") }),
  object({ state: literal("ready"), lastSuccessAgoMs: integer(), recoveredAgoMs: nullable(integer()) }),
  object({
    state: literal("delayed"), failures: integer(1), delayMs: integer(), lastSuccessAgoMs: nullable(integer()),
  }),
))
const connections = integer(0, limits.connections)
const serviceStatus = model("ServiceStatus", object({
  asOf: timestamp, uptimeMs: integer(), viewers: connections, workers: connections, running: connections,
  pendingInterruptions: integer(), viewerResets: integer(), lastResetAgoMs: nullable(integer()),
  expiry: maintenance, recovery: maintenance,
}))

const access = model("ProjectAccess", object({ project: currentProject, files: array(snapshot, limits.files) }))
const tasks = model("Tasks", object({ projectId: id, ...collection(taskItem), total: integer() }))

export type Surface = "public" | "auth" | "operator" | "host" | "member" | "admin"
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
function read<P extends string, S extends Surface, R, Q = Infer<typeof noQuery>>(path: P, surface: S, data: Schema<R>, query?: Schema<Q>) {
  return {
    method: "GET" as const, path, surface, data, query: (query ?? noQuery) as Schema<Q>,
    body: literal(null), durable: false as const,
    success: object({ ok: literal(true), requestId: id, data }),
  }
}
function action<M extends Exclude<Method, "GET">, P extends string, S extends Surface, B, R, D extends boolean = false>(
  method: M, path: P, surface: S, body: Schema<B>, data: Schema<R>, durable?: D,
) {
  const common = { ok: literal(true), requestId: id, data }
  return {
    method, path, surface, data, query: noQuery, body, durable: durable ?? false,
    success: durable ? object({ ...common, receipt }) : object(common),
  }
}

export const operations = {
  service: read("service", "public", object({ mode: literal("team"), version: literal(VERSION), team })),
  login: action("POST", "auth/sessions", "auth", object({ key: credential }), object({ session: credential, member, policy })),
  join: action("POST", "auth/claims", "auth", object({ code: credential, name }), object({ key: credential, name, expires: timestamp })),
  logout: action("DELETE", "auth/session", "member", empty, empty),
  me: read("me", "member", object({ team, member, policy })),
  logins: read("me/sessions", "member", object({
    page: object({ next: literal(null), previous: literal(null) }), items: array(loginDevice, limits.logins, 1),
  })),
  revokeLogin: action("DELETE", "me/sessions/{sessionId}", "member", object({ proof: credential }), object({ id })),

  projects: read("projects", "member", object({ ...collection(listedProject), total: integer(), reviews: integer() }), projectQuery),
  project: read("projects/{projectId}", "member", access),
  file: read("projects/{projectId}/files/{fileId}", "member", object({ projectId: id, id, name: fileName, content: fileContent })),
  threads: read("projects/{projectId}/threads", "member", object({ projectId: id, ...collection(thread) }), directoryQuery),
  createThread: action("POST", "projects/{projectId}/threads", "member", object({ ...write, title }),
    object({ projectId: id, id, title }), true),
  deleteThread: action("DELETE", "threads/{threadId}", "member", object({ ...write, proof: optional(credential) }),
    object({ id }), true),
  messages: read("threads/{threadId}/messages", "member", messages, messageQuery),
  searchMessages: {
    ...action("POST", "threads/{threadId}/messages/search", "member", messageSearch, messageMatches),
    readOnly: true as const,
  },

  summary: read("projects/{projectId}/tasks/summary", "member", taskSummary),
  usage: read("projects/{projectId}/usage", "member", usageReport, object({
    scope: optional(usageScope), days: optional(choice("7", "30")),
  })),
  active: read("projects/{projectId}/tasks/active", "member", tasks, activeQuery),
  reviews: read("projects/{projectId}/tasks/reviews", "member", tasks, directoryQuery),
  history: read("projects/{projectId}/tasks/history", "member", tasks, historyQuery),
  task: read("tasks/{taskId}", "member", object({
    id, state: taskState, revision, threadId: id, projectId: id, created: timestamp,
    dispatched: nullable(timestamp), due: nullable(timestamp), updated: nullable(timestamp), issue: taskIssue,
  })),
  taskPrompt: read("tasks/{taskId}/prompt", "member", taskPrompt, object({ revision: sequence })),
  submitTask: action("POST", "threads/{threadId}/tasks", "member", union(
    object({ ...submission, retryOf: optional(retrySource) }),
    object({ ...submission, replacePending: retrySource }),
  ), taskResult, true),
  decideTask: action("POST", "tasks/{taskId}/decisions", "member", union(
    object({ ...transition, action: choice("cancel", "dismiss") }),
    object({ ...review, action: literal("approve") }),
    object({ ...review, action: literal("reject"), rejectionReason: optional(rejectionReason) }),
  ), taskResult, true),

  serviceStatus: read("admin/status", "admin", serviceStatus),
  members: read("admin/members", "admin", object({
    version: revision, administrators: integer(1), ...collection(entry),
  }), directoryQuery),
  member: read("admin/members/{memberId}", "admin", object({ version: revision, asOf: timestamp, member: entry })),
  grants: read("admin/members/{memberId}/grants", "admin", object({
    version: revision, member: entry, ...collection(granted),
  }), grantQuery),
  grant: read("admin/members/{memberId}/grants/{projectId}", "admin", object({
    version: revision, member: entry, project: granted,
  })),
  devices: read("admin/projects", "admin", object({ version: revision, ...collection(device) }), deviceQuery),
  device: read("admin/projects/{projectId}", "admin", object({
    version: revision, asOf: timestamp, enrollmentVersion: nullable(revision), memberId: id, bits, project: device,
  })),
  projectMembers: read("admin/projects/{projectId}/members", "admin", object({
    projectId: id, projectRevision: revision, version: revision, owner, ...collection(projectMember),
  }), directoryQuery),
  assignOwner: action("PATCH", "admin/projects/{projectId}", "admin", object({
    ...projectGuard, ownerId: nullable(id),
  }), object({ projectId: id, owner })),
  audit: read("admin/audit", "admin", object({ ...collection(auditEntry) }), auditQuery),
  checkInvitation: {
    ...action("POST", "admin/invitations/check", "admin", object({ initialGrants }), object({
      version: revision, memberId: id, invalid: array(id, limits.grantChanges),
    })),
    readOnly: true as const,
  },
  invite: {
    ...action("POST", "admin/invitations", "admin", object({
      operationId, proof: optional(credential), name, initialGrants: optional(initialGrants),
    }), invitationReceipt, true),
    success: union(
      object({ ok: literal(true), requestId: id, data: invitation, receipt: object({ ...receiptFields, replayed: literal(false) }) }),
      object({ ok: literal(true), requestId: id, data: replayedInvitation, receipt: object({ ...receiptFields, replayed: literal(true) }) }),
    ),
  },
  editMember: action("PATCH", "admin/members/{memberId}", "admin", memberEdit, object({
    id, memberRevision: revision, version: revision, changed: bool, invitation: nullable(invitation),
  })),
  resetMember: action("POST", "admin/members/{memberId}/invitations", "admin", object({ ...guard, impact }), invitation),
  registerProject: action("POST", "admin/projects", "admin", object({ ...guard, name, device: name }), enrollment),
  renewProject: action("POST", "admin/projects/{projectId}/enrollments", "admin", object(projectGuard), enrollment),
  replaceHost: action("POST", "admin/projects/{projectId}/replacements", "admin",
    object({ ...projectGuard, proof: credential }), enrollment),
  removeProject: action("DELETE", "admin/projects/{projectId}", "admin", object(projectGuard), empty),

  inspectHost: {
    ...action("POST", "hosts/inspections", "operator", object({ code: credential }),
      object({ project, operator: name })),
    readOnly: true as const,
  },
  enrollHost: action("POST", "hosts/enrollments", "operator", object({
    projectId: id, code: credential, approval: bool, hostKey: credential,
    files: sharedFiles,
    grantOwner: bool,
  }), object({ project })),
  confirmHost: {
    ...action("POST", "hosts/confirmations", "operator", object({ projectId: id, key: credential }),
      object({ projectId: id })),
    readOnly: true as const,
  },
  hostSnapshots: read("hosts/{projectId}/snapshots", "host", snapshotInventory),
  publishSnapshots: action("PUT", "hosts/{projectId}/snapshots", "host", object({
    projectRevision: revision, snapshotRevision: id, files: sharedFiles,
  }), snapshotPublication),
} as const

export type Operation = keyof typeof operations
type Route<K extends Operation> = typeof operations[K]
export type MemberOperation = { [K in Operation]: Route<K>["surface"] extends "member" | "admin" ? K : never }[Operation]
export type ReadOperation = { [K in Operation]: Route<K>["method"] extends "GET" ? K : never }[Operation]
export type BodyRead = { [K in Operation]: Route<K> extends { readOnly: true } ? K : never }[Operation]
export type Mutation = Exclude<Operation, ReadOperation | BodyRead>
export type Result<K extends Operation> = Infer<Route<K>["data"]>
export type Body<K extends Operation> = Infer<Route<K>["body"]>
export type Query<K extends Operation> = Infer<Route<K>["query"]>
type Parameter<P extends string> = P extends `${string}{${infer Key}}${infer Tail}` ? Key | Parameter<Tail> : never
export type Params<K extends Operation> = Record<Parameter<Route<K>["path"]>, string>
export type ReadInput<K extends ReadOperation> = { params: Params<K>; query?: Query<K> }
export type BodyReadInput<K extends BodyRead> = { params: Params<K>; body: Body<K> }
export type WriteInput<K extends Mutation> = { params: Params<K>; body: Body<K> }

export const directions = ["after", "before", "since"] as const
export type QueryValues = Record<string, string | string[]>
export function validQuery(route: Operation, query: QueryValues) {
  const { q, labels } = query
  if (!operations[route].query.is(query)) return false
  if (directions.filter(key => Object.hasOwn(query, key)).length > 1) return false
  if ((route === "messages" || route === "taskPrompt") &&
    Object.values(query).some(value => !Number.isSafeInteger(Number(value)))) return false
  if (q === undefined) return true
  if (typeof q !== "string" || !q.trim() || hasTeamCredential(q)) return false
  return !(route === "audit" && labels && id.is(q.trim().toLowerCase()))
}

export function parseQuery(route: Operation, params: URLSearchParams) {
  const query: QueryValues = Object.fromEntries(params)
  if (Object.keys(query).length !== params.size) return
  if (route === "audit" && typeof query.labels === "string") {
    if (query.labels.length > labelCharacters) return
    query.labels = query.labels.split(",")
  }
  return validQuery(route, query) ? query : undefined
}

export function routePath<K extends Operation>(
  operation: K, params: Params<K>, query: QueryValues = {},
) {
  const pattern = operations[operation].path
  let count = 0
  const path = pattern.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = (params as Record<string, string>)[key]
    if (!id.is(value)) throw new TypeError("Invalid path parameter")
    count++
    return value
  })
  if (count !== Object.keys(params).length || !validQuery(operation, query)) throw new TypeError("Invalid request path")
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, Array.isArray(value) ? value.join(",") : value)
  }
  const suffix = search.toString()
  return BASE + path + (suffix ? "?" + suffix : "")
}
