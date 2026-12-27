import { array, bool, choice, dictionary, integer, literal, model, nullable, object, optional, string, union, type Infer, type Schema } from "./schema.mts"

export const VERSION = 2
export const BASE = "/team/v2/"
export const limits = Object.freeze({
  page: 40, active: 100, logins: 32, connections: 256, promptBytes: 32 * 1024, responseBytes: 192 * 1024,
  historyBytes: 512 * 1024, contextBytes: 96 * 1024, fileBytes: 96 * 1024,
  files: 16, snapshotBytes: 384 * 1024, grantChanges: 512, taskPreviewBytes: 512, rejectionUnits: 280,
  searchUnits: 120, searchRows: 256, searchBytes: 1024 * 1024, searchMatches: 12, searchContext: 96, searchMs: 8,
  tokensPerComponent: 10_000_000, usdMicrosPerReply: 1_000_000_000,
})

export const rights = Object.freeze({
  view: 1, prompt: 2, launch: 4, files: 8, schedule: 16, approve: 32, delete: 64,
})
export type Right = keyof typeof rights
export const required = Object.freeze({ view: 1, prompt: 3, launch: 7, files: 9, schedule: 19, approve: 35, delete: 65 })
export const permissionTemplates = Object.freeze({
  none: 0, reader: 1, contributor: 7, reviewer: 35, full: 127,
})
export function has(bits: number, right: Right) {
  return Object.hasOwn(required, right) && (bits & required[right]) === required[right]
}
export function adjust(bits: number, right: Right, on: boolean) {
  if (on) return bits | required[right]
  for (const key of Object.keys(rights) as Right[]) {
    if (required[key] & rights[right]) bits &= ~rights[key]
  }
  return bits
}

export const id = model("Id", string({ pattern: /^[a-f0-9]{32}$/ }))
export const operationId = model("OperationId", string({ pattern: /^[A-Za-z0-9_-]{16,90}$/ }))
export const revision = model("Revision", integer(1))
export const timestamp = model("UnixMilliseconds", integer(1, 8640000000000000))
export const name = model("Name", string({ min: 1, max: 64 }))
export const title = model("ThreadTitle", string({ min: 1, max: 120 }))
export const credential = model("Credential", string({ min: 1, max: 256 }))
export const credentialKinds = Object.freeze({
  member: "ptm1", invite: "pti1", host: "pth1", enrollment: "pte1", session: "pts1",
})
// A name field can truncate a pasted key. Recognize the namespace and
// team ID even when some or all of the secret did not fit.
export const credentialMarker = /pt[miehs]1\.[a-f0-9]{32}\./i
export const hasTeamCredential = (text: string) => credentialMarker.test(text)
export const sharedTextFields = ["name", "device", "title", "message", "rejectionReason", "term"] as const
export const loginDevice = model("LoginDevice", object({
  id, created: timestamp, current: bool, online: bool,
  platform: choice("android", "ios", "windows", "macos", "linux", "other"),
}))
export const role = model("Role", choice("member", "admin"))
export const bits = model("PermissionBits", integer(0, 127))
export const fileName = model("SnapshotName", string({ min: 1, max: 150 }))
export const fileContent = model("SnapshotContent", string({ bytes: limits.fileBytes }))
export const prompt = model("Prompt", string({ min: 1, bytes: limits.promptBytes, pattern: /\S/ }))
export const reply = model("Reply", string({ min: 1, bytes: limits.responseBytes }))

const memberFields = { id, name, role, revision }
export const member = model("Member", object(memberFields))
export const projectMember = model("ProjectMember", object({ ...memberFields, bits }))
export const owner = model("ProjectOwner", nullable(object({ id, name })))
export const impact = model("Impact", object({ queued: integer(), running: integer(), revision }))
export const entry = model("MemberEntry", object({
  ...memberFields, active: bool, activated: bool, expires: nullable(timestamp), grantCount: integer(), impact,
}))
const projectFields = { id, device: name, name, revision, approval: bool }
export const project = model("Project", object(projectFields))
const grantFields = { ...projectFields, online: bool, bits, owner }
export const granted = model("GrantedProject", object(grantFields))
// Personal review counts never belong in the administrator's grant sheet.
export const listedProject = model("ListedProject", object({ ...grantFields, reviews: optional(revision) }))
export const currentProject = model("CurrentProject", object({ ...grantFields, reviewerAvailable: nullable(bool) }))
export const device = model("DeviceProject", object({
  ...projectFields, online: bool, enrolled: bool, expires: nullable(timestamp), owner, reviewers: nullable(integer()),
}))
export const snapshot = model("Snapshot", object({ id, name: fileName }))
export const sharedFiles = array(object({ name: fileName, content: fileContent }), limits.files)
const publishedFile = model("PublishedFile", object({
  id, name: fileName, bytes: integer(0, limits.fileBytes), sha256: string({ pattern: /^[a-f0-9]{64}$/ }),
}))
const inventory = { project, snapshotRevision: id, files: array(publishedFile, limits.files) }
export const snapshotInventory = model("SnapshotInventory", object(inventory))
export const snapshotPublication = model("SnapshotPublication", object({ ...inventory, changed: bool }))
export const thread = model("Thread", object({ id, title, updated: timestamp }))
export const initialGrants = model("InitialGrants", dictionary(id, object({
  projectRevision: revision, ownerId: nullable(id), bits: integer(1, 127),
}), limits.grantChanges, 1))
// A grant can lose its meaning even if the member has not changed, e.g.
// the device was replaced or the target became its designated contact.
export const grantEdits = model("GrantEdits", dictionary(id, object({
  projectRevision: revision, ownerId: nullable(id), before: bits, bits,
}), limits.grantChanges, 1))
const editGuard = { proof: optional(credential), memberRevision: revision, impact }
export const memberEdit = model("MemberEdit", union(
  object({ ...editGuard, grants: grantEdits }),
  object({ ...editGuard, account: object({ version: revision, role, active: literal(true) }), grants: optional(grantEdits) }),
  object({ ...editGuard, account: object({ version: revision, role, active: literal(false) }) }),
))
const invitationFields = { id, name, grantCount: integer(), memberRevision: revision, version: revision }
export const invitation = model("Invitation", object({ ...invitationFields, code: credential, expires: timestamp }))
export const replayedInvitation = model("ReplayedInvitation", object({ ...invitationFields, code: literal(null), expires: literal(null) }))
export const invitationReceipt = model("InvitationReceipt", union(invitation, replayedInvitation))
export const enrollment = model("Enrollment", object({
  id, name, device: name, code: credential, expires: timestamp, version: revision, projectRevision: revision,
}))
// Known labels are selectable by independent clients. Keep the stored
// action open to historic entries and precise deny_<reason> codes.
export const auditLabels = [
  "initialize", "login", "logout", "revoke_login", "prepare_join", "join", "invite", "invite_grant",
  "permissions", "disable", "reset_key", "recovery", "restore", "register_project", "renew_registration",
  "enroll", "revoke_project", "reset_host", "host_grant", "assign_owner", "clear_owner", "publish_files", "clear_private_tasks",
  "create_session", "delete_session", "schedule", "queue", "resubmit", "dispatch", "approve", "reject",
  "cancel", "dismiss", "missed", "interrupted", "failed", "blocked", "private_content", "done", "denied", "system",
] as const
export type AuditLabel = typeof auditLabels[number]
export const searchKey = (text: string) => text.trim().normalize("NFC").toLowerCase()
export const auditEntry = model("AuditEntry", object({
  seq: revision, created: timestamp, actor: nullable(name), action: string({ min: 1, max: 96 }),
  target: nullable(id), targetName: nullable(name), relatedMember: nullable(name), requestId: nullable(id), version: revision,
}))

export const activeStates = ["queued", "approval", "running"] as const
export const historyStates = ["interrupted", "failed", "rejected", "missed"] as const
export const taskState = model("TaskState", choice(...activeStates, ...historyStates, "cancelled", "done", "dismissed", "blocked"))
// A worker can report only these bounded, non-sensitive failure codes.
// Administrative transitions and interruptions belong to the server.
const workerIssues = [
  "response_too_large", "invalid_result", "worker_failed", "provider_proxy", "provider_connection",
  "provider_access", "provider_quota", "provider_rate_limit", "provider_unavailable", "provider_context",
] as const
export const workerIssue = choice(...workerIssues)
export const taskIssues = [
  "cancelled", "permissions_changed", "worker_disconnected", "server_restart", "worker_interrupted", ...workerIssues,
] as const
export const taskIssue = model("TaskIssue", nullable(choice(...taskIssues)))
export const taskSection = model("TaskSection", choice("active", "reviews", "history"))
export const decision = model("Decision", choice("approve", "reject", "cancel", "dismiss"))
export const rejectionReason = model("RejectionReason", string({ min: 1, max: limits.rejectionUnits }))
export const retrySource = model("RetrySource", object({ taskId: id, taskRevision: revision }))
export type RetrySource = Infer<typeof retrySource>
const taskFields = { id, threadId: id, revision }
export const taskStatus = model("TaskStatus", object({ ...taskFields, state: choice(...activeStates) }))
export const taskItem = model("TaskItem", object({
  ...taskFields, state: choice(...activeStates, ...historyStates), seq: revision, memberId: id, own: bool,
  author: name, title, preview: string({ min: 1, bytes: limits.taskPreviewBytes }),
  promptBytes: integer(1, limits.promptBytes), due: nullable(timestamp), created: timestamp,
  updated: nullable(timestamp), issue: taskIssue, rejectionReason: optional(rejectionReason),
}))
export const taskPrompt = model("TaskPrompt", object({
  taskId: id, projectId: id, threadId: id, revision, prompt, reviewId: nullable(id), rejectionReason: optional(rejectionReason),
}))
export const taskSummary = model("TaskSummary", object({
  projectId: id, pending: array(taskStatus, limits.active), total: integer(), reviews: integer(), history: integer(),
}))
export const taskResult = model("TaskResult", object({ id, state: taskState, revision }))
export const message = model("Message", object({
  seq: revision, taskId: id, author: name, role: choice("user", "assistant"), body: reply,
  created: timestamp, stopReason: optional(literal("length")),
}))

export const cursor = model("Cursor", string({ min: 1, max: 1536, pattern: /^[a-zA-Z0-9_-]+$/ }))
export const page = model("Page", object({ previous: nullable(cursor), next: nullable(cursor) }))
export function collection<T>(shape: Schema<T>) {
  return { page, items: array(shape, limits.page) }
}
export const messages = model("Messages", object({
  ...collection(message), thread: object({ id, projectId: id, title }), running: nullable(id),
}))
export const searchTerm = model("MessageSearchTerm", string({ min: 1, max: limits.searchUnits, pattern: /\S/ }))
export const messageSearch = model("MessageSearch", object({ projectRevision: revision, term: searchTerm, cursor: optional(cursor) }))
// Escape every regexp operator. The UI and server use the same Unicode
// literal comparison and offsets point into the unmodified source text.
export const messageLiteral = (term: string) => new RegExp(term.replace(/[.*+?^{}()|[\]\\$]/g, "\\$&"), "iu")
export const messageMatch = model("MessageMatch", object({
  seq: revision, newer: nullable(revision), taskId: id, author: name, role: choice("user", "assistant"), created: timestamp,
  offset: integer(0, limits.responseBytes - 1), units: integer(1, limits.responseBytes),
  prefix: string({ max: limits.searchContext }), match: string({ min: 1, max: 2 * limits.searchUnits }),
  suffix: string({ max: limits.searchContext }),
}))
export const messageMatches = model("MessageMatches", object({
  threadId: id, projectId: id, projectRevision: revision, upper: nullable(revision),
  scan: object({
    first: nullable(revision), last: nullable(revision),
    count: integer(0, limits.searchRows), bytes: integer(0, limits.searchBytes),
  }),
  items: array(messageMatch, limits.searchMatches), page: object({ previous: literal(null), next: nullable(cursor) }),
}))
export type MessageMatch = Infer<typeof messageMatch>
export type MessageMatches = Infer<typeof messageMatches>
export const receiptFields = { operationId, resourceId: id }
export const receipt = model("Receipt", object({ ...receiptFields, replayed: bool }))

// Pi uses four disjoint counters. Zero in all four means it received no
// usage report. A missing or zero price is unknown, never a free reply.
const counters = ["input", "output", "cacheRead", "cacheWrite"] as const
const counter = integer(0, limits.tokensPerComponent)
const metering = object({
  input: counter, output: counter, cacheRead: counter, cacheWrite: counter,
  estimatedUsdMicros: nullable(integer(1, limits.usdMicrosPerReply)),
})
export const workerUsage = model("WorkerUsage", {
  json: { ...metering.json, anyOf: counters.map(key => ({ properties: { [key]: { minimum: 1 } } })) },
  is: (value: unknown): value is Infer<typeof metering> => metering.is(value) && counters.some(key => value[key] > 0),
})
export const usageScope = model("UsageScope", choice("mine", "project"))
export const usageDay = model("UsageDay", object({
  day: timestamp, replies: revision, reported: integer(), priced: integer(),
  input: integer(), output: integer(), cacheRead: integer(), cacheWrite: integer(),
  estimatedUsdMicros: nullable(integer(1)),
}))
export const usageReport = model("UsageReport", object({
  projectId: id, projectRevision: revision, scope: usageScope, days: union(literal(7), literal(30)),
  from: timestamp, asOf: timestamp, items: array(usageDay, 30),
}))
export type UsageDay = Infer<typeof usageDay>
export type UsageScope = Infer<typeof usageScope>
export const errorCodes = [
  "invalid", "bad_message", "bad_key", "bad_invite", "invalid_host", "invalid_origin", "unauthorized",
  "verify_key", "forbidden", "origin_denied", "last_admin", "self_reset", "self_grant", "self_approval",
  "duplicate_member", "duplicate_project", "queue_full", "conflict", "past_due", "missing", "method",
  "prerequisite", "unknown_member", "file_limit", "file_name", "file_type", "too_large", "json_required",
  "slow_down", "unavailable", "review_required", "invalid_owner", "private_content",
] as const
export const failure = model("Failure", object({
  ok: literal(false), requestId: id,
  error: object({ code: choice(...errorCodes), retryable: bool, retryAfterMs: optional(integer()) }),
}))

export type Member = Infer<typeof member>
export type Entry = Infer<typeof entry>
export type Device = Infer<typeof device>
export type ProjectOwner = Infer<typeof owner>
export type Granted = Infer<typeof granted>
export type CurrentProject = Infer<typeof currentProject>
export type Audit = Infer<typeof auditEntry>
export type Snapshot = Infer<typeof snapshot>
export type Invitation = Infer<typeof invitation>
export type Enrollment = Infer<typeof enrollment>
export type Ticket = Infer<typeof invitationReceipt> | Enrollment
export type Thread = Infer<typeof thread>
export type TaskStatus = Infer<typeof taskStatus>
export type TaskItem = Infer<typeof taskItem>
export type TaskSummary = Infer<typeof taskSummary>
export type TaskSection = Infer<typeof taskSection>
export type Decision = Infer<typeof decision>
export type Messages = Infer<typeof messages>
export type Page = Infer<typeof page>
export type Receipt = Infer<typeof receipt>
export type Failure = Infer<typeof failure>
