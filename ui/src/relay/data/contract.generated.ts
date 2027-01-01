// Generated from protocol/personal.mts and v5.json by protocol/build-data.cjs.
/**
 * Canonical v5 personal data protocol. Each codec supplies the runtime
 * check, TypeScript type and JSON Schema for both ends of the connection.
 * No dependencies, Node APIs or dynamic code generation. Run
 * node protocol/build-data.cjs after changing the wire.
 */
type JsonSchema = Record<string, unknown>
type Codec<T> = { schema: JsonSchema; is(value: unknown): value is T }
type Value<C> = C extends Codec<infer T> ? T : never
type Fields = Record<string, Codec<unknown>>
type Shape<F extends Fields> = {
  [K in keyof F as F[K] extends { optional: true } ? never : K]: Value<F[K]>
} & {
  [K in keyof F as F[K] extends { optional: true } ? K : never]?: Value<F[K]>
}

const definitions: Record<string, JsonSchema> = {}
function codec<T>(schema: JsonSchema, test: (input: unknown) => boolean): Codec<T> {
  return { schema, is: (input: unknown): input is T => test(input) }
}
function named<T>(name: string, value: Codec<T>) {
  if (Object.hasOwn(definitions, name)) throw new Error("Duplicate schema name: " + name)
  definitions[name] = value.schema
  return codec<T>({ $ref: "#/$defs/" + name }, value.is)
}
function optional<T>(value: Codec<T>) {
  return { ...value, optional: true as const }
}
function literal<const T extends string | number | boolean | null>(value: T) {
  return codec<T>({ const: value }, input => input === value)
}
function choices<const T extends string[]>(...values: T) {
  const set = new Set<string>(values)
  return codec<T[number]>({ enum: values }, input => typeof input === "string" && set.has(input))
}
function integer(minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  return codec<number>({ type: "integer", minimum, maximum }, v =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= minimum && v <= maximum)
}
function text(minimum = 0, maximum = 0, pattern?: RegExp) {
  return codec<string>({
    type: "string", ...(minimum && { minLength: minimum }), ...(maximum && { maxLength: maximum }),
    ...(pattern && { pattern: pattern.source }),
  }, v => typeof v === "string" && v.length >= minimum && (!maximum || v.length <= maximum) &&
    (!pattern || pattern.test(v)))
}
function list<T>(item: Codec<T>, max?: number, min = 0) {
  return codec<T[]>({
    type: "array", items: item.schema, ...(min && { minItems: min }),
    ...(max !== undefined && { maxItems: max }),
  }, v => Array.isArray(v) && v.length >= min && (max === undefined || v.length <= max) && v.every(item.is))
}
function pair<A, B>(a: Codec<A>, b: Codec<B>) {
  return codec<[A, B]>({ type: "array", prefixItems: [a.schema, b.schema], minItems: 2, maxItems: 2 },
    v => Array.isArray(v) && v.length === 2 && a.is(v[0]) && b.is(v[1]))
}
function oneOf<const Options extends Codec<unknown>[]>(...options: Options) {
  return codec<Value<Options[number]>>({ anyOf: options.map(v => v.schema) }, input => options.some(v => v.is(input)))
}
function nullable<T>(value: Codec<T>) { return oneOf(literal(null), value) }
function record(input: unknown): input is Record<string, unknown> {
  return input != null && typeof input === "object" && !Array.isArray(input)
}
function object<F extends Fields>(fields: F, extensions = false) {
  const entries = Object.entries(fields)
  const required = entries.filter(([, field]) => !("optional" in field)).map(([key]) => key)
  return codec<Shape<F>>({
    type: "object", properties: Object.fromEntries(entries.map(([k, v]) => [k, v.schema])),
    required, additionalProperties: extensions,
  }, input => {
    if (!record(input)) return false
    for (const key of required) if (!Object.hasOwn(input, key)) return false
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue
      if (Object.hasOwn(fields, key)) {
        if (!fields[key].is(input[key])) return false
      } else if (!extensions) return false
    }
    return true
  })
}

export const DATA_PROTOCOL = 5 as const
// A plaintext search or export may need two consecutive reads. The
// relay finishes inspecting its local history before it starts the host
// request. A viewer's single deadline must allow for both stages.
export const FILE_READ_MS = { inspection: 10_000, search: 12_000, export: 20_000 } as const
export const DATA_LIMITS = {
  roomCommandBytes: 8388608, roomCommandCtMax: 11534336, livePreviewCtMax: 262144,
  messageDeliveryCtMax: 2048, messageDeliveryBytes: 1024,
  shellInputChars: 65536, shellPacketCtMax: 1048576,
  page: 200, changes: 100, search: 40, searchChars: 100, check: 200,
  bodySearchQueryMin: 2, bodySearchQueryMax: 100, bodySearchFilesMax: 200, bodySearchResultsMax: 20,
  bodySearchMatchesPerSession: 50, bodySearchSnippetsPerSession: 3, bodySearchSnippetChars: 160,
  settingsPageDefault: 50,
  mcpPage: 100, mcpBytes: 131072, mcpEditBytes: 92160,
  modelImport: 200, modelPage: 100, modelBytes: 262144,
  // A saved selection spans multiple pages and providers. One qualified
  // selector can include the longest provider, a slash and the longest ID.
  modelSelection: 4096, modelSelectorChars: 120 + 1 + 160,
  requestId: 64, usageDays: 400, models: 8,
  minCatalogCheck: 256, catalogReplacements: 64, patchBytes: 98304, batchRows: 16384, batchParts: 128, removals: 200,
  inventoryRows: 262144, inventoryParts: 16384, sourceOverrides: 1024,
} as const
const bool = codec<boolean>({ type: "boolean" }, x => typeof x === "boolean")
const count = integer()
const version = integer(1)
export const requestId = named("RequestId", text(1, DATA_LIMITS.requestId, /^[a-zA-Z0-9_-]+$/))
const id = named("Identity", text(1, 256, /^\S(?:.*\S)?$/))
const sessionId = named("SessionId", text(1, 128, /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/))
const token32 = named("Token32", text(32, 32, /^[a-f0-9]+$/))
export const sessionAccess = named("SessionAccess", choices("all", "projects"))
export const accessRevision = named("AccessRevision", token32)
export type SessionAccess = Value<typeof sessionAccess>
// These settings apply to one live Pi bridge. Opening a second viewer
// does not publish a policy. An explicit edit must replace the complete
// revision the user reviewed, including its exact exempt commands.
const approvals = list(text(1, 160, /^(?!\s)(?!.*\s$)[^\p{Cc}\u2028\u2029]+$/u), 64)
const approvalFields = {
  scope: choices("read-only", "workspace", "full"),
  allowlist: codec<string[]>({ ...approvals.schema, uniqueItems: true },
    value => approvals.is(value) && new Set(value).size === value.length),
}
export const approvalGate = named("ApprovalGate", object({
  enabled: bool, tier: optional(choices("high-risk", "all-non-readonly", "list")),
  tools: optional(list(text(1, 128, /^(?!\s)(?!.*\s$)[^\p{Cc}\u2028\u2029]+$/u), 64)),
}))
export const approvalQuery = named("ApprovalQuery", object({}))
export const approvalPolicy = named("ApprovalPolicy", object({ revision: token32, ...approvalFields }))
export const approvalUpdate = named("ApprovalUpdate", object({ expectedRevision: token32, ...approvalFields }))
export const approvalReceipt = named("ApprovalReceipt", object({ ok: literal(true), revision: token32, ...approvalFields }))
export type ApprovalPolicy = Value<typeof approvalPolicy>
export type ApprovalUpdate = Value<typeof approvalUpdate>
export type ApprovalReceipt = Value<typeof approvalReceipt>
const deviceAccess = { deviceId: id, accessRevision }
const cursor = named("Cursor", text(1, 128, /^[A-Za-z0-9_-]{16}\.[1-9][0-9]{0,14}$/))
const revision = named("Revision", text(16, 16, /^[A-Za-z0-9_-]+$/))
const code = named("ErrorCode", text(1, 80, /^[a-z][a-z0-9_]*$/))
const sealed = named("SealedPreview", object({ enc: literal(1), ct: text(1) }))
const model = named("Model", object({ provider: optional(text()), modelId: text(1), name: optional(text()) }))
const fileRevision = named("FileRevision", text(1, 128, /^[A-Za-z0-9_-]+$/))
const session = named("Session", object({
  fileRevision: nullable(fileRevision),
  id: sessionId, name: text(), path: text(), parentSession: nullable(text()),
  firstMessage: nullable(oneOf(text(), sealed)), cwd: text(),
  updatedAt: count, messageCount: count, sizeBytes: count, active: bool, online: bool,
  clearedAt: optional(version), lastModel: optional(model), lastThinkingLevel: optional(text()),
}))
const changes = named("SessionChanges", object({
  baseRevision: revision, baseCount: version, removed: list(sessionId, DATA_LIMITS.changes),
  upsert: list(object({ index: count, session }), DATA_LIMITS.changes),
}))
const sessionParams = { ...deviceAccess, limit: optional(integer(1, DATA_LIMITS.page)) }
const pageInfo = {
  deviceId: id, revision, nextCursor: nullable(cursor), truncated: bool,
  nextReadAfterMs: optional(integer(1, 1000)),
}
const page = { ...pageInfo, total: count }
const sessionList = {
  params: named("ListParams", oneOf(
    object({ ...sessionParams, cursor: optional(cursor) }),
    object({ ...sessionParams, ifRevision: revision, loaded: optional(version) }),
  )),
  data: named("SessionList", oneOf(
    object({ ...page, kind: literal("page"), sessions: list(session, DATA_LIMITS.page) }),
    object({ ...page, kind: literal("unchanged") }),
    object({ ...page, kind: literal("changes"), changes }),
  )),
}
const sessionSearch = {
  params: named("SearchParams", object({
    ...deviceAccess, query: text(1, DATA_LIMITS.searchChars, /\S/),
    cursor: optional(cursor), limit: optional(integer(1, DATA_LIMITS.search)),
  })),
  data: named("SessionMatches", object({ ...pageInfo, sessions: list(session, DATA_LIMITS.search) })),
}
const sessionGet = {
  params: named("SessionTarget", object({ ...deviceAccess, sessionId })),
  data: named("SessionLookup", object({ deviceId: id, revision, session })),
}
const sessionCheck = {
  params: named("CheckParams", object({ ...deviceAccess, ids: list(sessionId, DATA_LIMITS.check, 1) })),
  data: named("SessionCheck", object({
    ...deviceAccess, removed: list(sessionId, DATA_LIMITS.check),
    restored: list(pair(sessionId, version), DATA_LIMITS.check), pending: list(sessionId, DATA_LIMITS.check),
  })),
}
const archiveMeta = {
  id: sessionId, name: optional(nullable(text())), cwd: optional(text()),
  messageCount: optional(count),
  lastModel: optional(model), lastThinkingLevel: optional(text()), truncated: optional(bool), omitted: optional(count),
}
const archive = named("Archive", oneOf(
  object({ ...archiveMeta, firstMessage: optional(nullable(text())), messages: list(object({
    id: text(), role: choices("user", "assistant"), text: text(), timestamp: optional(count),
  })) }),
  object({ ...archiveMeta, firstMessage: optional(nullable(sealed)), enc: literal(1), ct: text(1), messages: list(object({}), 0) }),
))
const previewTarget = { deviceId: id, sessionId }
const sessionPreview = {
  params: named("PreviewParams", object({ ...previewTarget, accessRevision })),
  data: named("Preview", oneOf(
    object({ ...previewTarget, state: literal("loading") }),
    object({ ...previewTarget, state: literal("unavailable"), code }),
    object({ ...previewTarget, state: literal("ready"), session: archive }),
  )),
}
export type SessionRow = Value<typeof session>
export type SessionList = Value<typeof sessionList.data>
export type SessionMatches = Value<typeof sessionSearch.data>
export type SessionCheck = Value<typeof sessionCheck.data>
export type SessionPreviewData = Value<typeof sessionPreview.data>
export const isArchive = archive.is

// A host can read only its own named catalog selection. The relay sends
// an explicit minimum protection mode, never a filesystem path.
const previewRef = { deviceId: sessionId, previewId: requestId }
const previewFile = { ...previewRef, sessionId, fileRevision }
export const previewRead = named("PreviewRead", object({
  type: literal("session_preview"), ...previewFile, requireSealed: bool,
}))
export const previewCancel = named("PreviewCancel", object({
  type: literal("session_preview_cancel"), ...previewRef, sessionId,
}))
export const previewReply = named("PreviewReply", oneOf(
  object({ type: literal("session_archive"), ...previewRef, fileRevision, session: archive }),
  object({ type: literal("session_preview_result"), ...previewFile, ok: literal(false),
    code: choices("not_found", "session_switched", "payload_too_large", "crypto_required", "busy", "timeout", "server_error") }),
))

// A usage summary is a closed schema all the way to the daily records.
// No caller can attach an extra free-form field to the aggregate cache.
const date = named("Day", text(10, 10, /^\d{4}-\d{2}-\d{2}$/))
const usagePeak = nullable(object({ date, value: count }))
const usageDay = named("UsageDay", object({
  date, tokens: object({ total: count, input: count, output: count, cacheRead: count, cacheWrite: count }),
  messages: object({ user: count, assistant: count }), sessions: count,
}))
// A completed scan can have more recorded dates than the display window.
// File/scan failures are independent and still mark coverage as truncated.
const usageRange = object({
  firstDay: nullable(date), lastDay: nullable(date),
  days: integer(0, DATA_LIMITS.usageDays), hasEarlierDays: optional(literal(true)),
})
export const usageSnapshot = named("UsageSnapshot", object({
  v: literal("usage.activity.v1"), deviceId: id, generatedAt: version,
  timezone: object({ id: text(1, 128), offsetMinutes: integer(-840, 840) }),
  range: codec<Value<typeof usageRange>>({
    ...usageRange.schema,
    dependentSchemas: { hasEarlierDays: { properties: { days: { const: DATA_LIMITS.usageDays } } } },
  }, value => usageRange.is(value) && (!value.hasEarlierDays || value.days === DATA_LIMITS.usageDays)),
  days: list(usageDay, DATA_LIMITS.usageDays),
  summary: object({
    totals: object({ tokens: count, messagesUser: count, messagesAssistant: count, sessions: count, activeDays: count }),
    streaks: object({ current: count, longest: count }),
    peaks: object({ tokens: usagePeak, messages: usagePeak }),
    models: list(object({ provider: text(0, 200), model: text(0, 512), tokens: count }), DATA_LIMITS.models),
    modelsWindowDays: literal(30),
  }),
  coverage: object({
    files: count, parsedFiles: count, cacheHitFiles: count, skippedFiles: count,
    truncated: bool, errors: count, scanMs: count, source: literal("pi-sessions"),
  }),
  cache: object({ hit: bool, generatedFrom: choices("incremental", "full") }),
}))
// The relay owns the scan request ID. A viewer condition is never an
// input to the computer and cannot turn into a path or a filter.
const scanRef = { deviceId: sessionId, requestId }
export const usageRefresh = named("UsageRefresh", object({ type: literal("usage_refresh"), ...scanRef }))
export const usageCancel = named("UsageCancel", object({ type: literal("usage_cancel"), ...scanRef }))
const scanResult = { type: literal("usage_snapshot"), ...scanRef }
export const usageReply = named("UsageReply", oneOf(
  object({ ...scanResult, ok: literal(true), snapshot: usageSnapshot }),
  object({ ...scanResult, ok: literal(false),
    code: choices("bad_args", "busy", "device_offline", "internal", "timeout", "unsupported") }),
))

// Version the exact report accepted by this relay. A conditional hit still
// checks the current sharing grant and carries current freshness information.
const usageVersion = { deviceId: id, available: literal(true), receivedAt: version, stale: bool, snapshotId: token32 }
const usage = {
  params: named("UsageParams", object({ ...deviceAccess, force: optional(bool), ifSnapshotId: optional(token32) })),
  data: named("Usage", oneOf(
    object({ ...usageVersion, snapshot: usageSnapshot }),
    object({ ...usageVersion, unchanged: literal(true) }),
    object({ deviceId: id, available: literal(false), reason: choices("no_data", "device_offline", "unsupported", "timeout", "stale") }),
  )),
}
export type UsageSnapshot = Value<typeof usageSnapshot>
export type UsageData = Value<typeof usage.data>

// Timers belong to a specific copy of a session. A viewer supplies an
// account precondition, never an authority to select another account.
// Only a live computer without a confirmed grant can use a null revision.
const scheduleId = named("ScheduleId", text(12, 36, /^sch_[a-z0-9]{8,32}$/))
const scheduleLane = choices("steer", "follow_up")
const scheduleTarget = { deviceId: id, roomId: sessionId, ifAccountId: id, clearedAt: count, accessRevision: nullable(accessRevision) }
const scheduleTimes = {
  text: text(1, 1024 * 1024), segment: scheduleLane, expireAt: optional(version),
  maxFires: optional(integer(1, 10000)), replaces: optional(scheduleId),
}
const onceTiming = { kind: literal("once"), at: version }
const repeatTiming = { kind: literal("every"), intervalMs: integer(60000) }
const scheduleBase = {
  id: scheduleId, roomId: sessionId, deviceId: nullable(id), accountId: id,
  segment: scheduleLane, nextAt: version, firedCount: count, maxFires: optional(integer(1, 10000)),
  expireAt: version, createdAt: version, stateAt: version,
  state: choices("armed", "held", "retired", "failed"),
  retireReason: optional(choices("canceled", "session_ended", "expired", "max_fires", "missed",
    "delivery_failed", "confirmed_late", "replaced")),
  textPreview: text(0, 128), hasText: bool, deliveryPending: optional(literal(true)),
  pendingAction: optional(choices("cancel", "dismiss")),
  dispatching: optional(literal(true)), lastDelivery: optional(choices("delivered", "canceled")),
  deliveryUnknown: optional(literal(true)), lastFiredAt: optional(version), lastError: optional(text(0, 2048)),
}
export const scheduleItem = named("Schedule", oneOf(
  object({ ...scheduleBase, ...onceTiming }), object({ ...scheduleBase, ...repeatTiming }),
))
export const scheduleUpdate = named("ScheduleUpdate", object({
  accountId: id, deviceId: id, roomId: sessionId, clearedAt: count, accessRevision: nullable(accessRevision),
  schedules: list(scheduleItem),
}))
const scheduleRequest = named("ScheduleRequest", object({ ...scheduleTarget, scheduleId }))
const scheduleQueries = {
  "schedules.list": { params: named("ScheduleTarget", object(scheduleTarget)), data: scheduleUpdate },
  "schedules.text": { params: scheduleRequest,
    data: named("ScheduleText", object({ deviceId: id, roomId: sessionId, id: scheduleId, text: text(1, 1024 * 1024) })) },
}
const scheduleWrites = {
  "schedules.create": { params: named("NewSchedule", oneOf(
    object({ ...scheduleTarget, ...scheduleTimes, ...onceTiming }),
    object({ ...scheduleTarget, ...scheduleTimes, ...repeatTiming }),
  )), data: scheduleItem },
  "schedules.cancel": { params: scheduleRequest, data: scheduleItem },
}
export type ScheduleTarget = Shape<typeof scheduleTarget>
export type ScheduleUpdate = Value<typeof scheduleUpdate>

// The room and device projections also carry capability-specific fields
// (e.g. dialogs and model details). Only these rows permit extensions.
const room = named("Room", object({
  id: sessionId, deviceId: id, accountId: id, online: bool, busy: bool, cwd: text(),
  requiresSealedContent: optional(bool),
}, true))
// An unregistered room or a device awaiting its first confirmed policy
// has no history authority. Both fields must appear together.
const pairRef = named("PairRef", text(36, 36, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/))
const deviceRow = object({
  pairRef: optional(pairRef),
  id, name: optional(text()), online: bool, requiresSealedContent: optional(bool), sessionAccess: optional(sessionAccess), accessRevision: optional(accessRevision),
}, true)
const device = named("Device", codec<Value<typeof deviceRow>>({
  ...deviceRow.schema, dependentRequired: { sessionAccess: ["accessRevision"], accessRevision: ["sessionAccess"] },
}, row => deviceRow.is(row) && Object.hasOwn(row, "sessionAccess") === Object.hasOwn(row, "accessRevision")))
const inboxKey = text(1, 1024)
const inboxEntry = named("InboxEntry", object({ key: inboxKey, receiptId: optional(token32) }, true))
// Only the exact settled row that was displayed can be acknowledged.
// Reading a visible turn has an extra live-subscription check. Neither
// operation can forward commands to Pi or carry administrator credentials.
const inboxTarget = {
  ifAccountId: id, roomId: sessionId, deviceId: nullable(id), key: inboxKey,
  expectedAt: version, ifReceiptId: token32,
}
const inboxChange = {
  params: named("InboxTarget", object(inboxTarget)),
  data: named("InboxReceipt", object({ accountId: id, roomId: sessionId, deviceId: nullable(id),
    key: inboxKey, at: version, receiptId: token32, changed: bool })),
}
export function isInboxMutation(op: unknown): op is "inbox.read" | "inbox.dismiss" {
  return op === "inbox.read" || op === "inbox.dismiss"
}
// Controller ids last for one authenticated connection. Only the first
// result needs a self id. The same update can serve all observers of an
// account, without revealing which room each connection is viewing.
const controllerId = named("ControllerId", text(17, 17, /^ctrl_[0-9a-f]{12}$/))
const controller = named("Controller", object({
  id: controllerId, category: choices("web", "phone", "tablet"), appKind: choices("web", "android_app", "ios_app", "pwa"),
  platform: choices("macos", "windows", "linux", "ios", "ipados", "android", "unknown"),
  browser: text(0, 32), label: text(1, 80), version: text(0, 24), connectedAt: version,
}))
const controllerAddress = text(1, 2048, /^https?:\/\//)
export const controllerAccess = named("ControllerAccess", object({
  publicUrl: oneOf(literal(""), controllerAddress), lanUrls: list(controllerAddress, 32),
  tailscaleUrl: optional(controllerAddress), tailscaleUrls: optional(list(controllerAddress, 32)),
  ipv6Urls: optional(list(controllerAddress, 3)), viewerPort: integer(1, 65535), serverName: text(0, 64),
}))
const controllerFields = { accountId: id, revision: version, controllers: list(controller), access: controllerAccess }
export const controllerUpdate = named("ControllerUpdate", object(controllerFields))
const controllerWatch = {
  params: object({ ifAccountId: id }),
  data: named("ControllerWatch", object({ ...controllerFields, selfId: controllerId })),
}
export type ControllerUpdate = Value<typeof controllerUpdate>
export type ControllerAccess = Value<typeof controllerAccess>
export const viewerEndpoints = named("ViewerEndpoints", object({ accountId: id, relayId: token32, access: controllerAccess }))
export type ViewerEndpoints = Value<typeof viewerEndpoints>

const rosterFields = {
  rosterRev: version, rooms: list(room), devices: list(device), inbox: list(inboxEntry),
  cleanupPending: bool, transportLimited: optional(bool),
}
const roster = {
  params: object({}),
  data: named("Roster", object(rosterFields)),
}
function collection<T>(item: Codec<T>) {
  const key = text(1, 1024)
  return object({ upsert: list(item), removed: list(key), order: optional(list(key)) })
}
const rosterUpdate = named("RosterUpdate", oneOf(
  object({ kind: literal("snapshot"), ...rosterFields }),
  object({
    kind: literal("changes"), rosterRev: version, baseRev: version, cleanupPending: optional(bool),
    rooms: optional(collection(room)), devices: optional(collection(device)), inbox: optional(collection(inboxEntry)),
  }),
))
export type RosterData = Value<typeof roster.data>
export type RosterUpdate = Value<typeof rosterUpdate>
export const isRosterData = roster.data.is

// A saved setting, a patch and an effective Pi room setting have
// different lifetimes. Keep the on-disk edit surface explicit. Arbitrary
// Pi configuration (including credentials) must never enter a reply.
function nonempty<T>(value: Codec<T>) {
  return codec<T>({ ...value.schema, minProperties: 1 }, v => value.is(v) && Object.keys(v as object).length > 0)
}
function dictionary<T>(key: Codec<string>, value: Codec<T>, maxProperties: number) {
  return codec<Record<string, T>>({
    type: "object", propertyNames: key.schema, additionalProperties: value.schema, maxProperties,
  }, v => record(v) && Object.keys(v).length <= maxProperties && Object.entries(v).every(([k, item]) =>
    key.is(k) && value.is(item)))
}
function modelPair<T>(value: Codec<T>) {
  const dependentRequired = { defaultProvider: ["defaultModel"], defaultModel: ["defaultProvider"] }
  return codec<T>({ ...value.schema, dependentRequired }, v => value.is(v) && record(v) &&
    Object.hasOwn(v, "defaultProvider") === Object.hasOwn(v, "defaultModel"))
}

// Share the same C0/DEL exclusion in the runtime and the JSON Schema.
// These fields are single lines. Session names and paths may use words reserved for object keys.
const singleLineGuard = String.raw`(?!.*[\x00-\x1f\x7f])`
const trimmedName = String.raw`${singleLineGuard}\S(?:.*\S)?`
const safeLabel = new RegExp(String.raw`^(?!(?:__proto__|constructor|prototype)$)${trimmedName}$`)
const absolutePath = new RegExp(String.raw`^(?=\/|[A-Za-z]:[\\/]|\\\\)${singleLineGuard}.*\S$`)
const workspace = named("Workspace", text(1, 4096, absolutePath))
const profileTarget = { deviceId: sessionId, workspace: optional(workspace) }
const profileKey = named("ProfileKey", text(1, 200, safeLabel))
const thinking = named("ThinkingLevel", choices("off", "minimal", "low", "medium", "high", "xhigh", "max"))
const delivery = choices("one-at-a-time", "all")
const modelSelector = named("ModelSelector", text(1, DATA_LIMITS.modelSelectorChars, safeLabel))
const modelList = named("ModelList", list(modelSelector, DATA_LIMITS.modelSelection))
const levels = named("ModelLevels", dictionary(modelSelector, thinking, DATA_LIMITS.modelSelection))
const resource = text(1, 500, safeLabel)
const resources = named("ResourceList", list(resource, 200))
const packages = named("Packages", list(oneOf(resource, object({
  source: resource, extensions: optional(resources), skills: optional(resources),
  prompts: optional(resources), themes: optional(resources),
})), 200))
const tools = named("ToolList", list(profileKey, 100))
const launcher = choices("hidden", "tmux", "terminal", "console")
const idle = integer(0, 1440)
const trust = choices("ask", "always", "never")
const runtime = { launcher, idleTimeoutMinutes: idle }
const sharedFields = {
  steeringMode: optional(delivery), followUpMode: optional(delivery), hideThinkingBlock: optional(bool),
  defaultModel: optional(profileKey), defaultProvider: optional(profileKey),
}
const nestedFields = {
  images: optional(nonempty(object({ blockImages: optional(bool), autoResize: optional(bool) }))),
  compaction: optional(nonempty(object({
    enabled: optional(bool), reserveTokens: optional(count), keepRecentTokens: optional(count),
  }))),
}
const globalFields = {
  defaultProjectTrust: optional(trust), enableInstallTelemetry: optional(bool), enableSkillCommands: optional(bool),
}
const projectFields = {
  ...sharedFields, ...nestedFields, defaultThinkingLevel: optional(thinking),
  enabledModels: optional(modelList), modelThinkingLevels: optional(levels),
}
const projectSettings = named("ProjectSettings", object(projectFields))
const profileSettings = named("ProfileSettings", object({
  ...projectFields, ...globalFields, defaultTools: optional(tools), skills: optional(resources),
  prompts: optional(resources), extensions: optional(resources), packages: optional(packages),
  piRemote: object({ ...runtime, launcherLocked: optional(literal(true)), idleTimeoutLocked: optional(literal(true)) }),
}))
const projectEdit = {
  ...sharedFields, defaultThinkingLevel: optional(nullable(thinking)),
  enabledModels: optional(nullable(modelList)), modelThinkingLevels: optional(nullable(levels)),
}
const globalEdit = {
  ...globalFields, defaultTools: optional(nullable(tools)), skills: optional(nullable(resources)),
  prompts: optional(nullable(resources)), extensions: optional(nullable(resources)), packages: optional(nullable(packages)),
}
const projectPatch = named("ProjectPatch", modelPair(nonempty(object({ ...projectEdit, ...nestedFields }))))
const profilePatch = named("ProfilePatch", modelPair(nonempty(object({
  ...projectEdit, ...nestedFields, ...globalEdit,
  piRemote: optional(nonempty(object({ launcher: optional(launcher), idleTimeoutMinutes: optional(idle) }))),
}))))
const flatProject = {
  ...projectEdit, "images.blockImages": optional(bool), "images.autoResize": optional(bool),
  "compaction.enabled": optional(bool), "compaction.reserveTokens": optional(count), "compaction.keepRecentTokens": optional(count),
}
const projectApplied = named("ProjectApplied", modelPair(nonempty(object(flatProject))))
const profileApplied = named("ProfileApplied", modelPair(nonempty(object({
  ...flatProject, ...globalEdit, "piRemote.launcher": optional(launcher), "piRemote.idleTimeoutMinutes": optional(idle),
}))))
const profileBase = { deviceId: sessionId, revision: token32, settings: profileSettings }
const globalScope = { ...profileBase, workspace: literal(null), projectOverride: literal(null) }
const projectScope = { ...profileBase, workspace, projectOverride: projectSettings }
const profileRead = {
  params: named("ProfileTarget", object(profileTarget)),
  data: named("ProfileData", oneOf(object(globalScope), object(projectScope))),
}
const profileUpdate = {
  params: named("ProfileEdit", oneOf(
    object({ deviceId: sessionId, ifRevision: token32, patch: profilePatch }),
    object({ deviceId: sessionId, workspace, ifRevision: token32, patch: projectPatch }),
  )),
  data: named("ProfileUpdate", oneOf(
    object({ ...globalScope, applied: profileApplied, restartRequired: bool }),
    object({ ...projectScope, applied: projectApplied, restartRequired: bool }),
  )),
}
const profileChanged = named("ProfileChanged", object({ deviceId: sessionId, workspace: nullable(workspace), revision: token32 }))
export type ProfileData = Value<typeof profileRead.data>
export type ProfilePatch = Value<typeof profilePatch>
export type ProjectPatch = Value<typeof projectPatch>
export type ProfileUpdate = Value<typeof profileUpdate.data>
export type ProfileSettings = Value<typeof profileSettings>
export type ProjectSettings = Value<typeof projectSettings>
export type ProfileChanged = Value<typeof profileChanged>
export const isSavedSettings = profileSettings.is
export const isProjectSettings = projectSettings.is
export const isProfileData = profileRead.data.is
export const isProfilePatch = profilePatch.is
export const isProjectPatch = projectPatch.is
export const isProfileUpdate = profileUpdate.data.is

// Profile payloads have already passed their closed codecs. Arrays are
// ordered, including model choices. Dictionary order is immaterial.
function sameSetting(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, i) => sameSetting(value, b[i]))
  }
  if (!record(a) || !record(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameSetting(a[k], b[k]))
}

function settingAt(document: unknown, field: string): unknown {
  return record(document) && Object.hasOwn(document, field) ? document[field] : undefined
}

/** Applied fields and the resulting document must both confirm the
 * submitted patch. Clearing a field removes it from the selected scope. */
export function matchesProfileUpdate(
  input: { ifRevision: string; patch: ProfilePatch }, update: ProfileUpdate, previous?: ProfileData,
) {
  if (input.ifRevision === update.revision && (update.restartRequired || (previous && (
    !sameSetting(previous.settings, update.settings) || !sameSetting(previous.projectOverride, update.projectOverride)
  )))) return false
  const saved = update.projectOverride ?? update.settings
  let fields = 0
  function confirms(path: string, value: unknown, actual: unknown) {
    fields++
    return sameSetting(value, settingAt(update.applied, path)) && sameSetting(value === null ? undefined : value, actual)
  }
  for (const [field, value] of Object.entries(input.patch)) {
    const actual = settingAt(saved, field)
    if (field === "compaction" || field === "images" || field === "piRemote") {
      if (!record(value)) return false
      for (const [child, leaf] of Object.entries(value)) {
        if (!confirms(field + "." + child, leaf, settingAt(actual, child))) return false
      }
    } else if (!confirms(field, value, actual)) return false
  }
  return Object.keys(update.applied).length === fields
}


// The computer and viewer search lowercase text but display the original.
// Some letters expand during lowercasing (İ becomes i plus a combining dot).
// Walk the original once for ordered matches. A hit inside an expansion
// includes its entire source character. Ordinary text needs no mapping.
const unchangedOffset = (at: number) => at
export function originalSearchOffsets(text: string, lower: string): (at: number, end?: boolean) => number {
  if (text.length === lower.length) return unchangedOffset
  let source = 0, folded = 0
  return (at, end = false) => {
    if (at < folded) source = folded = 0
    while (source < text.length && folded < at) {
      const point = text.codePointAt(source)
      if (point === undefined) break
      const character = String.fromCodePoint(point)
      const next = folded + character.toLowerCase().length
      if (next > at) return end ? source + character.length : source
      source += character.length
      folded = next
    }
    return source
  }
}

// Content queries can span lines. Check for NUL across the entire value.
const contentText = text(DATA_LIMITS.bodySearchQueryMin, DATA_LIMITS.bodySearchQueryMax, /^(?![\s\S]*\0)(?=\S)[\s\S]*\S$/)
const sealedQuery = object({ enc: literal(1), ct: text(1, 4096) })
const sealedHits = object({ enc: literal(1), ct: text(1, 524288) })
const hitFields = object({
  id: sessionId, session: text(1, 4096), title: text(1, 256), cwd: text(1, 4096),
  fileRevision, mtime: count, clearedAt: count, matchCount: integer(1, DATA_LIMITS.bodySearchMatchesPerSession),
  snippets: list(object({ text: text(1, DATA_LIMITS.bodySearchSnippetChars), entryId: optional(sessionId) }),
    DATA_LIMITS.bodySearchSnippetsPerSession, 1),
})
// The host includes at most one example per matching message. Mirror
// the count bound in the standalone schema as well as the live reader.
const contentHit = named("ContentHit", codec<Value<typeof hitFields>>({
  ...hitFields.schema,
  allOf: Array.from({ length: DATA_LIMITS.bodySearchSnippetsPerSession - 1 }, (_, index) => ({
    if: { properties: { matchCount: { const: index + 1 } } },
    then: { properties: { snippets: { maxItems: index + 1 } } },
  })),
}, value => hitFields.is(value) && value.snippets.length <= value.matchCount))
const contentHits = named("ContentHits", list(contentHit, DATA_LIMITS.bodySearchResultsMax))
export const isContentHits = contentHits.is
const contentStats = {
  scannedFiles: integer(0, DATA_LIMITS.bodySearchFilesMax),
  partialFiles: integer(0, DATA_LIMITS.bodySearchFilesMax), skippedFiles: integer(0, DATA_LIMITS.bodySearchFilesMax),
  results: oneOf(contentHits, sealedHits),
}
export const contentPage = named("ContentPage", object(contentStats))
export type ContentPage = Value<typeof contentPage>
const inputFields = {
  deviceId: sessionId, query: oneOf(contentText, sealedQuery), limit: integer(1, DATA_LIMITS.bodySearchResultsMax),
}
const contentInput = named("ContentInput", object(inputFields))
export type ContentInput = Value<typeof contentInput>
export const isContentInput = contentInput.is
const contentSearch = named("ContentSearch", object({
  type: literal("content_search"), requestId, ...inputFields,
  files: list(object({ id: sessionId, fileRevision, clearedAt: count }), DATA_LIMITS.bodySearchFilesMax),
}))
export type ContentSearch = Value<typeof contentSearch>

// IDs, not versions, identify a candidate on this page. Keep the set
// from the uniqueness check to identify overlapping reads on the host.
export function readContentSearch(frame: unknown) {
  if (!contentSearch.is(frame)) return null
  const offered = new Set<string>()
  for (const file of frame.files) {
    if (offered.has(file.id)) return null
    offered.add(file.id)
  }
  return { frame, offered }
}
const sessionContent = {
  params: named("ContentQuery", object({
    deviceId: sessionId, accessRevision, query: oneOf(contentText, sealedQuery),
    limit: optional(integer(1, DATA_LIMITS.bodySearchResultsMax)), cursor: optional(cursor),
  })),
  data: named("ContentResult", object({
    deviceId: sessionId, revision, nextCursor: nullable(cursor), truncated: bool, totalFiles: count, ...contentStats,
  })),
}
export type ContentHit = Value<typeof contentHit>
export type ContentResult = Value<typeof sessionContent.data>
export type ContentQuery = Value<typeof sessionContent.params>

// A file target is captured when the user makes a selection. Paths are
// display metadata and never a selector for an offline file operation.
const sessionFile = { deviceId: sessionId, sessionId, fileRevision }
const fileTarget = { ...sessionFile, clearedAt: count, accessRevision }
const roomSwitch = named("RoomSwitch", object({ sessionId, fileRevision, clearedAt: count }))
export type RoomSwitch = Value<typeof roomSwitch>
export const isRoomSwitch = roomSwitch.is
const nameEdit = { name: text(1, 200, new RegExp(`^${trimmedName}$`)) }
const forkPoint = { entryId: sessionId, position: optional(choices("at", "before")) }
const deleteMode = { requireTrash: bool }
const exportFormat = choices("text", "jsonl")
const exportOptions = { format: optional(exportFormat), binding: optional(token32) }
const exportLimit = 512 * 1024
const createdSession = named("CreatedSession", object({
  id: sessionId, fileRevision, clearedAt: literal(0), path: text(1), cwd: text(), name: nullable(text()),
  updatedAt: count, messageCount: count, sizeBytes: count, parentSession: nullable(text()),
}))
const sessionRename = {
  params: named("RenameParams", object({ ...fileTarget, ...nameEdit })),
  data: named("Renamed", object({ ...sessionFile, ...nameEdit })),
}
const sessionFork = {
  params: named("ForkParams", oneOf(object(fileTarget), object({ ...fileTarget, ...forkPoint }))),
  data: named("Forked", object({ ...sessionFile, session: createdSession })),
}
const sessionDelete = {
  params: named("DeleteParams", object({ ...fileTarget, ...deleteMode })),
  data: named("Deleted", object({ ...sessionFile, method: choices("trash", "unlink") })),
}
const sessionExport = {
  params: named("ExportParams", object({ ...fileTarget, ...exportOptions })),
  data: named("Exported", object({
    ...sessionFile, format: exportFormat, bytes: integer(0, exportLimit), chars: integer(0, exportLimit),
    text: oneOf(text(0, exportLimit), object({ enc: literal(1), ct: text(1, 2 * 1024 * 1024) })),
  })),
}
const fileApi = {
  "sessions.rename": sessionRename, "sessions.fork": sessionFork, "sessions.delete": sessionDelete,
  "sessions.export": sessionExport,
}
const atComputer = { type: literal("session_file"), requestId, ...sessionFile }
const fileCommand = named("FileCommand", oneOf(
  object({ ...atComputer, op: literal("sessions.rename"), ...nameEdit }),
  object({ ...atComputer, op: literal("sessions.delete"), ...deleteMode }),
  object({ ...atComputer, op: literal("sessions.fork") }),
  object({ ...atComputer, op: literal("sessions.fork"), ...forkPoint }),
  object({ ...atComputer, op: literal("sessions.export"), ...exportOptions }),
))
export type SessionFileTarget = Shape<typeof fileTarget>
export type SessionFileOp = keyof typeof fileApi
export type SessionFileData<O extends SessionFileOp = SessionFileOp> = Value<(typeof fileApi)[O]["data"]>
export type SessionFileFrame = Value<typeof fileCommand>
export type CreatedSession = Value<typeof createdSession>
export const isSessionFileFrame = fileCommand.is
export function isSessionFileData<O extends SessionFileOp>(op: O, data: unknown): data is SessionFileData<O>
export function isSessionFileData(op: unknown, data: unknown): data is SessionFileData
export function isSessionFileData(op: unknown, data: unknown): data is SessionFileData {
  return typeof op === "string" && Object.hasOwn(fileApi, op) && fileApi[op as SessionFileOp].data.is(data)
}

// The computer catalog is independent of any running Pi room. An entry
// exposes the source of a credential, never its value or a hint of it.
const providerId = named("ProviderId", text(1, 120, safeLabel))
const modelId = named("ModelId", text(1, 160, safeLabel))
const modelName = named("ModelName", text(1, 160, safeLabel))
const modelApi = named("ModelApi", text(1, 80, safeLabel))
const serviceUrl = named("ServiceUrl", text(1, 1000, safeLabel))
const modelInputs = named("ModelInputs", list(choices("text", "image"), 2, 1))
const contextWindow = integer(1, 10_000_000)
const outputTokens = integer(1, 2_000_000)
const spec = {
  id: modelId, name: optional(modelName), reasoning: optional(bool), input: optional(modelInputs),
  contextWindow: optional(contextWindow), maxTokens: optional(outputTokens),
}
const modelSpec = named("ModelSpec", object(spec))
const serviceInfo = { api: optional(modelApi), baseUrl: optional(serviceUrl), baseUrlHidden: optional(literal(true)) }
const catalogModel = named("CatalogModel", object({
  ...spec, ...serviceInfo, provider: providerId, available: bool, editable: bool,
  thinkingLevels: optional(list(thinking, 7)), fast: optional(bool),
}))
const providerInfo = named("ProviderInfo", object({
  id: providerId, name: optional(modelName), ...serviceInfo, authHeader: optional(bool),
  inModelsJson: bool, inAuthJson: bool, configured: bool,
  keySource: choices("none", "env", "oauth", "auth", "models", "command", "unknown"),
  modelCount: count, availableCount: count, canDiscover: bool,
}))
const providerPatch = object({
  name: optional(nullable(modelName)), api: optional(nullable(modelApi)),
  baseUrl: optional(nullable(serviceUrl)), authHeader: optional(nullable(bool)),
})
const modelEdit = named("ModelEdit", object({
  id: modelId, name: optional(nullable(modelName)), api: optional(nullable(modelApi)),
  baseUrl: optional(nullable(serviceUrl)), reasoning: optional(nullable(bool)),
  input: optional(nullable(modelInputs)), contextWindow: optional(nullable(contextWindow)),
  maxTokens: optional(nullable(outputTokens)),
}))
const providerSave = { kind: literal("provider.save") }
const modelChange = named("ModelChange", oneOf(
  object({ ...providerSave, patch: nonempty(providerPatch), credential: object({ action: literal("keep") }) }),
  object({ ...providerSave, patch: providerPatch, credential: oneOf(
    object({ action: literal("clear") }),
    object({ action: literal("replace"), binding: token32, key: object({ enc: literal(1), ct: text(1, 16384) }) }),
  ) }),
  object({ kind: literal("provider.remove") }),
  object({ kind: literal("model.save"), originalId: optional(modelId), model: modelEdit }),
  object({ kind: literal("model.remove"), modelId }),
  object({ kind: literal("models.import"), models: list(modelSpec, DATA_LIMITS.modelImport, 1) }),
))
const providerTarget = { deviceId: sessionId, provider: providerId, ifRevision: token32 }
const catalogFilter = {
  deviceId: sessionId, query: optional(text(1, 100, safeLabel)), cursor: optional(cursor),
  limit: optional(integer(1, DATA_LIMITS.modelPage)),
}
const modelRevision = { deviceId: sessionId, revision: token32 }
const modelsChanged = named("ModelsChanged", object(modelRevision))
const catalogTotals = {
  ...modelRevision, total: count, nextCursor: nullable(cursor), catalog: choices("installed", "configured"),
}
const savedModel = {
  ...modelRevision, provider: providerId, changed: bool, restartRequired: bool,
}
function modelsEndpoint<const Op extends string, F extends Fields, T>(op: Op, fields: F, data: Codec<T>) {
  return {
    params: object(fields), data,
    command: object({ type: literal("models_request"), requestId, op: literal(op), ...fields }),
  }
}
const providers = modelsEndpoint("models.providers", catalogFilter, named("ProviderPage", object({
  ...catalogTotals, availableCount: count, providers: list(providerInfo, DATA_LIMITS.modelPage),
})))
const modelsList = modelsEndpoint("models.list", {
  ...catalogFilter, provider: optional(providerId), availableOnly: optional(bool),
}, named("ModelPage", object({ ...catalogTotals, models: list(catalogModel, DATA_LIMITS.modelPage) })))
const modelsDiscover = modelsEndpoint("models.discover", providerTarget, named("DiscoveredModels", object({
  ...modelRevision, provider: providerId, endpoint: serviceUrl,
  protocol: choices("openai-compatible", "google-generative-ai", "anthropic-messages", "ollama"),
  models: list(modelSpec, DATA_LIMITS.modelImport), totalFound: count, truncated: bool,
  existingIds: list(modelId, DATA_LIMITS.modelImport),
})))
const modelsUpdate = modelsEndpoint("models.update", { ...providerTarget, change: modelChange },
  named("SavedModel", oneOf(object(savedModel), object({ ...savedModel, added: count, existing: count }))))
const modelsQueries = { "models.providers": providers, "models.list": modelsList, "models.discover": modelsDiscover }
const modelsApi = { ...modelsQueries, "models.update": modelsUpdate }
const modelsCommand = named("ModelsCommand", oneOf(
  providers.command, modelsList.command, modelsDiscover.command, modelsUpdate.command,
))
export type ProviderInfo = Value<typeof providerInfo>
export type ModelSpec = Value<typeof modelSpec>
export type ModelEdit = Value<typeof modelEdit>
export type CatalogModel = Value<typeof catalogModel>
export type ModelChange = Value<typeof modelChange>
export type ModelsOp = keyof typeof modelsApi
export type ModelsData<O extends ModelsOp = ModelsOp> = Value<(typeof modelsApi)[O]["data"]>
export type ModelsFrame = Value<typeof modelsCommand>
export type ModelsChanged = Value<typeof modelsChanged>
export const isModelsFrame = modelsCommand.is
export function isModelsData<O extends ModelsOp>(op: O, data: unknown): data is ModelsData<O>
export function isModelsData(op: unknown, data: unknown): data is ModelsData
export function isModelsData(op: unknown, data: unknown): data is ModelsData {
  return typeof op === "string" && Object.hasOwn(modelsApi, op) && modelsApi[op as ModelsOp].data.is(data)
}

/** A no-op keeps its revision and cannot require a restart. */
export function matchesSettingsRevision(
  ifRevision: string, data: { changed: boolean; revision: string; restartRequired: boolean },
) {
  return data.changed ? data.revision !== ifRevision : data.revision === ifRevision && !data.restartRequired
}

/** Retain only the receipt coordinates while a computer edits its catalog.
 * Import adds new IDs and skips existing ones without changing them. */
export function modelReceiptCheck({ deviceId, provider, ifRevision, change }: Value<typeof modelsUpdate.params>) {
  const importing = change.kind === "models.import" ? change.models.length : 0
  const removing = change.kind === "model.remove" || change.kind === "provider.remove"
  return (data: ModelsData<"models.update">) => {
    if (data.deviceId !== deviceId || data.provider !== provider || !matchesSettingsRevision(ifRevision, data)) return false
    if (!importing) return !("added" in data) && (!removing || data.changed)
    return "added" in data && data.added + data.existing === importing && data.changed === (data.added > 0)
  }
}

// Saved MCP configuration belongs to a computer and an optional explicit
// project. Runtime registrations and tools come from a live Pi room. No
// command, URL, error text, header, argument or environment value appears
// in these public projections.
const mcpName = named("McpName", text(1, 120, /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]+$/))
const mcpRuntime = named("McpRuntime", object({
  sessionId, projectTrusted: nullable(bool), available: bool, truncated: bool,
  registrations: list(mcpName, 100), namespaces: list(object({ name: mcpName, toolCount: count }), 100),
}))
export type McpRuntime = Value<typeof mcpRuntime>
export const isMcpRuntime = mcpRuntime.is
const mcpExposure = named("McpExposure", choices("codemode", "deferred", "direct", "hidden"))
const mcpTimeout = integer(1, 86400)
const mcpRow = named("McpRow", object({
  name: mcpName, transport: choices("stdio", "http", "unknown"), source: choices("global", "project", "override", "inherited"),
  enabled: bool, exposure: mcpExposure, timeout: optional(mcpTimeout), editable: bool, shadowsGlobal: bool,
  hasCommand: bool, hasArgs: bool, hasUrl: bool, hasCwd: bool, hasDescription: bool,
  envCount: count, headerCount: count, toolExposureCount: count, hasManagedAuth: bool,
}))
const mcpPublic = {
  enabled: optional(nullable(bool)), exposure: optional(nullable(mcpExposure)), timeout: optional(nullable(mcpTimeout)),
}
const mcpChange = named("McpChange", oneOf(
  object({ kind: literal("settings"), patch: nonempty(object(mcpPublic)) }),
  object({ kind: literal("remove") }),
  object({ kind: literal("sealed"), binding: token32, body: object({ enc: literal(1), ct: text(1, DATA_LIMITS.mcpBytes) }) }),
))

// Decrypted on the computer only. Absence preserves a field, null clears
// it, and a map changes only the keys present in the patch. The computer
// additionally validates Pi transport semantics and credential ownership.
const mcpMap = named("McpMap", nullable(nonempty(dictionary(text(1, 120, safeLabel), nullable(text(0, 2000)), 64))))
const mcpEdit = named("McpEdit", object({
  ...mcpPublic, kind: choices("create", "edit"), transport: choices("stdio", "http"), newName: optional(mcpName),
  command: optional(text(1, 500)), args: optional(list(text(0, 1000), 64)), url: optional(text(1, 2000)),
  description: optional(nullable(text(1, 500))), env: optional(mcpMap), headers: optional(mcpMap),
}))
const mcpBound = { deviceId: sessionId, workspace: nullable(workspace) }
const mcpIdentity = { name: mcpName, ifRevision: token32 }
const mcpEnvelope = named("McpEnvelope", object({
  type: literal("mcp.edit"), ...mcpBound, ...mcpIdentity, binding: token32, edit: mcpEdit,
}))
const mcpVersion = { ...mcpBound, revision: token32 }
const mcpChanged = named("McpChanged", object(mcpVersion))
const mcpReceipt = { ...mcpVersion, changed: bool, restartRequired: bool }
function mcpEndpoint<const Op extends string, F extends Fields, T, H extends Fields>(op: Op, fields: F, data: Codec<T>, host: H) {
  return {
    params: object({ ...fields, accessRevision }), data,
    command: object({ type: literal("mcp_request"), requestId, op: literal(op), ...fields, ...host }),
  }
}
const mcpServers = mcpEndpoint("mcp.servers", {
  ...profileTarget, query: optional(text(1, 100, safeLabel)), cursor: optional(cursor), limit: optional(integer(1, DATA_LIMITS.mcpPage)),
}, named("McpPage", object({
  ...mcpVersion, total: count, invalidCount: count, nextCursor: nullable(cursor), servers: list(mcpRow, DATA_LIMITS.mcpPage),
})), {})
const mcpUpdate = mcpEndpoint("mcp.update", { ...profileTarget, ...mcpIdentity, change: mcpChange },
  named("McpReceipt", oneOf(object({ ...mcpReceipt, server: mcpRow }), object({ ...mcpReceipt, removed: mcpName }))),
  { allowProcess: bool })
const mcpApi = { "mcp.servers": mcpServers, "mcp.update": mcpUpdate }
const mcpCommand = named("McpCommand", oneOf(mcpServers.command, mcpUpdate.command))
export type McpOp = keyof typeof mcpApi
export type McpRow = Value<typeof mcpRow>
export type McpExposure = Value<typeof mcpExposure>
export type McpChange = Value<typeof mcpChange>
export type McpEdit = Value<typeof mcpEdit>
export type McpEnvelope = Value<typeof mcpEnvelope>
export type McpData<O extends McpOp = McpOp> = Value<(typeof mcpApi)[O]["data"]>
export type McpFrame = Value<typeof mcpCommand>
export type McpChanged = Value<typeof mcpChanged>
export const isMcpEdit = mcpEdit.is
export const isMcpEnvelope = mcpEnvelope.is
export const isMcpFrame = mcpCommand.is
export function isMcpData<O extends McpOp>(op: O, data: unknown): data is McpData<O>
export function isMcpData(op: unknown, data: unknown): data is McpData
export function isMcpData(op: unknown, data: unknown): data is McpData {
  return typeof op === "string" && Object.hasOwn(mcpApi, op) && mcpApi[op as McpOp].data.is(data)
}

export function matchesMcpScope(row: McpRow, project: boolean) {
  return (project ? row.source !== "global" : row.source === "global") &&
    (row.transport !== "unknown" || !row.editable) &&
    (!row.shadowsGlobal || row.source === "project" || row.source === "override")
}

export function matchesMcpFields(row: McpRow, patch: Shape<typeof mcpPublic>) {
  return (patch.enabled == null || row.enabled === patch.enabled) &&
    (patch.exposure == null || row.exposure === patch.exposure) &&
    (patch.timeout == null || row.timeout === patch.timeout)
}

/** Match a schema-checked reply to its request. The first page of an
 * empty search is valid. A continuation must return at least one row.
 * Only the originating computer can interpret the opaque cursor prefix. */
export function matchesSettingsPage(
  input: { limit?: number; cursor?: string },
  data: ModelsData<"models.list" | "models.providers"> | McpData<"mcp.servers">,
) {
  const rows = "servers" in data ? data.servers : "providers" in data ? data.providers : data.models
  const start = input.cursor ? Number(input.cursor.slice(17)) : 0
  const end = start + rows.length
  if (rows.length > (input.limit ?? DATA_LIMITS.settingsPageDefault) || (input.cursor && !rows.length)) return false
  if (data.nextCursor) {
    if (!rows.length || end >= data.total || Number(data.nextCursor.slice(17)) !== end) return false
  } else if (end !== data.total) return false
  return !("providers" in data) || matchesProviderCount(data)
}

/** The count covers the whole filtered result. It can exceed the sum
 * on a partial page, but must match exactly after the final append. */
export function matchesProviderCount(data: ModelsData<"models.providers">, providers = data.providers) {
  let sum = 0
  for (const row of providers) {
    if (row.availableCount > row.modelCount) return false
    sum += row.availableCount
  }
  return providers.length === data.total ? sum === data.availableCount : sum <= data.availableCount
}

const signedAdminFields = {
  adminSig: text(1, 1024), adminBy: sessionId, adminTs: version, adminNonce: text(8, 128),
}
export const signedAdmin = named("SignedAdmin", object(signedAdminFields))
type AdminGrant =
  | { adminToken?: string; adminSig?: never }
  | ({ adminToken?: never } & Value<typeof signedAdmin>)
// Administrative reads are subject to the same identity check as
// registration writes. No other query can carry management credentials.
function authorized<T extends Record<string, Codec<unknown>>>(intent: T) {
  return oneOf(
    object({ ...intent, adminToken: optional(text(1, 4096)) }),
    object({ ...intent, ...signedAdminFields }),
  )
}
const pairingScope = { ifAccountId: id, ifBoot: requestId }
const viewerScope = { accountId: id, boot: requestId }
const pairingReceipt = { ...viewerScope, pairRef }
const pairingFingerprint = text(16, 16, /^[0-9a-f]{16}$/)
const pendingComputer = {
  ...pairingReceipt, name: text(1, 64), platform: text(1, 32, /^[a-z0-9_-]+$/),
  expiresAt: version, serverTime: version, checkDigits: text(2, 2, /^[0-9]{2}$/),
}
export const pairingReview = named("PairingReview", oneOf(
  object(pendingComputer),
  object({ ...pendingComputer, keyFp: pairingFingerprint, boxPub: text(1, 256) }),
))
export type PairingReview = Value<typeof pairingReview>
const pairingLookup = {
  params: object({ ...pairingScope, code: text(8, 8, /^[2-9A-HJ-NP-Z]{8}$/) }),
  data: pairingReview,
}
const pairingGrant = named("PairingGrant", object({
  to: pairingFingerprint, nonce: text(16, 16), ct: text(24, 684),
}))
const registrationRef = { viewerId: sessionId, registration: token32 }
const viewerCursor = named("ViewerCursor", text(34, 48, /^[0-9a-f]{32}\.[1-9][0-9]{0,9}$/))
const registeredViewer = named("RegisteredViewer", object({
  ...registrationRef, name: text(0, 64), keyFp: nullable(text(1, 64)), admin: bool,
  createdAt: count, revokedAt: nullable(version), online: bool,
}))
const viewerList = {
  params: object({ ...pairingScope, limit: optional(integer(1, 64)), cursor: optional(viewerCursor) }),
  data: named("ViewerPage", object({
    ...viewerScope, revision: token32, total: count, offset: count, nextCursor: nullable(viewerCursor),
    viewers: list(registeredViewer, 64),
  })),
}
export type ViewerPage = Value<typeof viewerList.data>
export type RegisteredViewer = Value<typeof registeredViewer>
const operations = {
  "pairings.lookup": pairingLookup,
  "viewers.list": viewerList,
  "controllers.watch": controllerWatch,
  ...scheduleQueries,
  "mcp.servers": mcpServers,
  ...modelsQueries,
  "sessions.export": sessionExport,
  "sessions.searchContent": sessionContent,
  "profile.read": profileRead,
  "sessions.list": sessionList,
  "sessions.search": sessionSearch,
  "sessions.check": sessionCheck,
  "sessions.get": sessionGet,
  "sessions.preview": sessionPreview,
  "usage.get": usage,
  "roster.get": roster,
}
export const queryError = named("QueryError", object({
  code, message: text(1, 1024), retryable: bool, retryAfterMs: optional(integer(1, 60000)),
}))
export type QueryError = Value<typeof queryError>
export type QueryOp = keyof typeof operations
export type QueryMap = {
  [K in QueryOp]: { params: Value<(typeof operations)[K]["params"]>; data: Value<(typeof operations)[K]["data"]> }
}
export type QueryFrame<O extends QueryOp = QueryOp> = O extends QueryOp ?
  { type: "query"; id: string; op: O; params: QueryMap[O]["params"] } & (O extends "viewers.list" ? AdminGrant : unknown) : never
export type ResultFrame<O extends QueryOp = QueryOp> = O extends QueryOp ?
  { type: "result"; id: string; op: O } & ({ ok: true; data: QueryMap[O]["data"] } | { ok: false; error: QueryError }) : never
export type CancelFrame<O extends QueryOp = QueryOp> = { type: "cancel"; id: string; op: O }
const viewerAccess = named("ViewerAccess", object({ accountId: id, viewerId: sessionId, viewerAdmin: bool }))
export type ViewerAccess = Value<typeof viewerAccess>
export type UpdateFrame =
  | { type: "update"; op: "controllers"; data: ControllerUpdate }
  | { type: "update"; op: "viewer.endpoints"; data: ViewerEndpoints }
  | { type: "update"; op: "schedules"; data: ScheduleUpdate }
  | { type: "update"; op: "viewer.access"; data: ViewerAccess }
  | { type: "update"; op: "sessions.check"; data: SessionCheck }
  | { type: "update"; op: "mcp"; data: McpChanged }
  | { type: "update"; op: "models"; data: ModelsChanged }
  | { type: "update"; op: "profile"; data: ProfileChanged }
  | { type: "update"; op: "roster"; data: RosterUpdate }
  | { type: "update"; op: "sessions.preview"; id: string; ok: true; data: SessionPreviewData }
  | { type: "update"; op: "sessions.preview"; id: string; ok: false; error: QueryError }

export function isQueryOp(op: unknown): op is QueryOp {
  return typeof op === "string" && Object.hasOwn(operations, op)
}
const names = Object.keys(operations) as QueryOp[]
export const queryNames: readonly QueryOp[] = Object.freeze(names)

function frames(op: QueryOp) {
  const target = { op: literal(op), id: requestId }
  const endpoint = operations[op]
  return {
    query: op === "viewers.list" ? authorized({ type: literal("query"), ...target, params: endpoint.params })
      : object({ type: literal("query"), ...target, params: endpoint.params }),
    result: oneOf(
      object({ type: literal("result"), ...target, ok: literal(true), data: endpoint.data }),
      object({ type: literal("result"), ...target, ok: literal(false), error: queryError }),
    ),
    cancel: object({ type: literal("cancel"), ...target }),
  }
}
const envelopes = Object.fromEntries(names.map(op => [op, frames(op)]))
const update = oneOf(
  object({ type: literal("update"), op: literal("controllers"), data: controllerUpdate }),
  object({ type: literal("update"), op: literal("viewer.endpoints"), data: viewerEndpoints }),
  object({ type: literal("update"), op: literal("schedules"), data: scheduleUpdate }),
  object({ type: literal("update"), op: literal("viewer.access"), data: viewerAccess }),
  object({ type: literal("update"), op: literal("mcp"), data: mcpChanged }),
  object({ type: literal("update"), op: literal("models"), data: modelsChanged }),
  object({ type: literal("update"), op: literal("sessions.check"), data: sessionCheck.data }),
  object({ type: literal("update"), op: literal("profile"), data: profileChanged }),
  object({ type: literal("update"), op: literal("roster"), data: rosterUpdate }),
  object({ type: literal("update"), op: literal("sessions.preview"), id: requestId, ok: literal(true), data: sessionPreview.data }),
  object({ type: literal("update"), op: literal("sessions.preview"), id: requestId, ok: literal(false), error: queryError }),
)
export function isQueryFrame(input: unknown): input is QueryFrame {
  return record(input) && isQueryOp(input.op) && envelopes[input.op].query.is(input)
}
export function isCancelFrame(input: unknown): input is CancelFrame {
  return record(input) && isQueryOp(input.op) && envelopes[input.op].cancel.is(input)
}
export function isResultFrame(input: unknown): input is ResultFrame {
  return record(input) && isQueryOp(input.op) && envelopes[input.op].result.is(input)
}
export function isUpdateFrame(input: unknown): input is UpdateFrame {
  return update.is(input)
}

// Mutations share the result error shape, but have a separate set of
// operations, idempotency keys and optional per-operation authorization.
// A read retry or a cancelled subscription can never execute a mutation.
// A pairing code is a single-use secret. Only issue returns it. The
// independent reference identifies an offer and later its registration.
// Display names can include accents, emoji and right-to-left text. Do
// not accept unpaired surrogates, controls or bidi overrides in this label.
export const viewerLabel = named("ViewerLabel", text(0, 64, /^[^\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]*$/u))
const viewerRegistration = object({
  ...pairingScope, viewerId: sessionId, name: optional(viewerLabel), admin: optional(bool),
  signPub: text(1, 256), boxPub: text(1, 256),
})
export type ViewerRegistration = Value<typeof viewerRegistration>
const deviceWrites = {
  "viewers.register": {
    params: viewerRegistration,
    data: object({ ...viewerScope, ...registrationRef, keyFp: text(1, 64), admin: bool }),
  },
  "viewers.update": {
    params: object({ ...pairingScope, viewerId: sessionId, ifRegistration: token32, name: viewerLabel, admin: bool }),
    data: object({ ...viewerScope, ...registrationRef, name: viewerLabel, admin: bool }),
  },
  "viewers.revoke": {
    params: object({ ...pairingScope, viewerId: sessionId, ifRegistration: token32 }),
    data: object({ ...viewerScope, ...registrationRef, closed: count, ackRotationRequired: literal(true) }),
  },
  "pairings.approve": {
    params: object({ ...pairingScope, ifPairRef: pairRef, contentKeyGrant: optional(pairingGrant) }),
    data: named("PairingApproval", object({ ...pairingReceipt, deviceId: sessionId, name: text(1, 64) })),
  },
  "pairings.create": {
    params: object({ ...pairingScope, name: optional(text(1, 64)), replacePairRef: optional(pairRef) }),
    data: named("PairingOffer", object({ ...pairingReceipt, expiresAt: version, serverTime: version,
      code: text(9, 9, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/) })),
  },
  "pairings.cancel": {
    params: object({ ...pairingScope, pairRef }),
    data: named("PairingCancellation", object({ ...pairingReceipt, cancelled: bool })),
  },
  "devices.revoke": {
    params: object({ ...pairingScope, deviceId: id, ifPairRef: nullable(pairRef) }),
    data: named("DeviceRevocation", object({ accountId: id, boot: requestId, deviceId: id, pairRef: nullable(pairRef),
      revoked: count, closed: count })),
  },
}
export function isDeviceAdminMutation(op: unknown): op is keyof typeof deviceWrites {
  return typeof op === "string" && Object.hasOwn(deviceWrites, op)
}
const mutations = {
  ...deviceWrites,
  ...scheduleWrites,
  "inbox.read": inboxChange, "inbox.dismiss": inboxChange,
  "mcp.update": mcpUpdate,
  "models.update": modelsUpdate,
  "profile.update": profileUpdate, "sessions.rename": sessionRename, "sessions.fork": sessionFork,
  "sessions.delete": sessionDelete,
}
const idempotencyKey = named("IdempotencyKey", text(16, 64, /^[a-zA-Z0-9_-]+$/))
export type MutationOp = keyof typeof mutations
export type MutationMap = {
  [K in MutationOp]: { params: Value<(typeof mutations)[K]["params"]>; data: Value<(typeof mutations)[K]["data"]> }
}
export type MutationFrame<O extends MutationOp = MutationOp> = O extends MutationOp ?
  { type: "mutation"; id: string; op: O; idempotencyKey: string; params: MutationMap[O]["params"] } &
    (O extends "inbox.read" | "inbox.dismiss" ? { adminToken?: never; adminSig?: never } : AdminGrant) : never
export type MutationResult<O extends MutationOp = MutationOp> = O extends MutationOp ?
  { type: "result"; id: string; op: O } & ({ ok: true; data: MutationMap[O]["data"] } | { ok: false; error: QueryError }) : never
export function isMutationOp(op: unknown): op is MutationOp {
  return typeof op === "string" && Object.hasOwn(mutations, op)
}
export const mutationNames: readonly MutationOp[] = Object.freeze(Object.keys(mutations) as MutationOp[])

function mutationFrames(op: MutationOp) {
  const target = { op: literal(op), id: requestId }
  const endpoint = mutations[op]
  const intent = { type: literal("mutation"), ...target, idempotencyKey, params: endpoint.params }
  return {
    request: isInboxMutation(op) ? object(intent) : authorized(intent),
    result: oneOf(
      object({ type: literal("result"), ...target, ok: literal(true), data: endpoint.data }),
      object({ type: literal("result"), ...target, ok: literal(false), error: queryError }),
    ),
  }
}
const mutationEnvelopes = Object.fromEntries(mutationNames.map(op => [op, mutationFrames(op)]))
export function isMutationFrame(input: unknown): input is MutationFrame {
  return record(input) && isMutationOp(input.op) && mutationEnvelopes[input.op].request.is(input)
}
export function isMutationResult(input: unknown): input is MutationResult {
  return record(input) && isMutationOp(input.op) && mutationEnvelopes[input.op].result.is(input)
}


// The host channel has a single publisher per registered computer. A
// receipt identifies one transaction, including when only one page fits.
const generation = token32
const observed = named("Observation", object({
  id: sessionId, fileRevision, path: text(1), cwd: text(), name: nullable(text()),
  firstMessage: nullable(text()), firstMessageEnc: optional(sealed),
  active: bool, messageCount: count, sizeBytes: count, createdAt: count, updatedAt: count,
  parentSession: nullable(text()), lastModel: optional(model), lastThinkingLevel: optional(text()),
  projectFile: optional(literal(true)),
}))
const transaction = { deviceId: sessionId, generation, sequence: version }
const receipt = { type: literal("session_manifest_applied"), ...transaction, batchId: generation }
export const catalogPolicy = named("CatalogPolicy", object({
  generation, pageBytes: version, maxParts: integer(1, DATA_LIMITS.batchParts),
  maxRows: integer(1, DATA_LIMITS.batchRows), maxBytes: version,
}))
const location = { root: text(1), coverage: choices("tree", "flat", "both", "listed") }
// A proof is useful only for a complete observation. The relay checks
// against its own last committed proof, never a sender-provided revision.
const digest = text(64, 64, /^[0-9a-f]+$/)
// The registered computer reports opaque identifiers for resolved
// history locations. Null suspends the affected source. No contents of
// the project settings file or additional native paths travel here.
export const catalogSources = named("CatalogSources", object({
  root: nullable(digest),
  overrides: list(object({ project: digest, source: nullable(digest) }), DATA_LIMITS.sourceOverrides),
}))
export type CatalogSources = Value<typeof catalogSources>
const certified = { ...transaction, ...location, batchId: generation, resyncId: optional(generation) }
const atomic = { total: integer(DATA_LIMITS.minCatalogCheck, DATA_LIMITS.batchRows) }
const inventoryTotal = integer(DATA_LIMITS.minCatalogCheck, DATA_LIMITS.inventoryRows)
const presence = { total: inventoryTotal, presence: literal(true) }
const observationCheck = { type: literal("session_catalog_check"), ...certified, digest }
export const catalogCheck = named("CatalogCheck", oneOf(
  object({ ...observationCheck, ...atomic }), object({ ...observationCheck, ...presence }),
))
// A patch can only replace existing observations against an exact base.
// It can never imply an addition, removal, or restoration.
const observationPatch = {
  type: literal("session_catalog_patch"), ...certified, baseDigest: digest,
  replacements: list(observed, DATA_LIMITS.catalogReplacements, 1),
}
export const catalogPatch = named("CatalogPatch", oneOf(
  object({ ...observationPatch, ...atomic }), object({ ...observationPatch, ...presence }),
))
const observationPage = {
  type: literal("session_manifest"), ...transaction, scope: literal("device"),
  ...location, updatedAt: version, resyncId: optional(generation), sessions: list(observed, DATA_LIMITS.batchRows),
}
// A large inventory certifies presence across consecutive, independently
// acknowledged pages. None of the pages has authority to infer absence.
export const catalogInventory = named("CatalogInventory", object({
  id: generation, index: integer(0, DATA_LIMITS.inventoryParts - 1),
  count: integer(2, DATA_LIMITS.inventoryParts), total: inventoryTotal,
}))
export const catalogPage = named("CatalogPage", oneOf(
  object({ ...observationPage, full: bool, truncated: bool,
    batch: object({
      id: generation, index: integer(0, DATA_LIMITS.batchParts - 1), count: integer(1, DATA_LIMITS.batchParts),
      total: integer(0, DATA_LIMITS.batchRows),
    }),
    removed: optional(list(sessionId, DATA_LIMITS.removals, 1)),
  }),
  object({ ...observationPage, full: literal(true), truncated: literal(true), inventory: catalogInventory,
    batch: object({ id: generation, index: literal(0), count: literal(1), total: integer(1, DATA_LIMITS.batchRows) }),
  }),
))
export const catalogReceipt = named("CatalogReceipt", oneOf(
  object({ ...receipt, ok: literal(true), catalogDigest: optional(digest) }),
  object({ ...receipt, ok: literal(false), code, retryAfterMs: optional(integer(1, 60000)) }),
))
export const catalogHint = named("CatalogHint", object({
  type: literal("session_changed"), deviceId: sessionId, sessionId,
}))
export type CatalogPatch = Value<typeof catalogPatch>
export type CatalogCheck = Value<typeof catalogCheck>
export type CatalogPage = Value<typeof catalogPage>
export type CatalogReceipt = Value<typeof catalogReceipt>

export function dataSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Pi Remote personal data frames",
    description: "Use an authenticated v5 viewer for queries, results and updates, or a v5 host for computer operations. Only the server assigns account scope.",
    oneOf: [...names.flatMap(op => Object.values(envelopes[op]).map(frame => frame.schema)),
      ...mutationNames.flatMap(op => Object.values(mutationEnvelopes[op]).map(frame => frame.schema)),
      update.schema, catalogCheck.schema, catalogPatch.schema, catalogPage.schema, catalogReceipt.schema, catalogHint.schema,
      previewRead.schema, previewCancel.schema, previewReply.schema,
      usageRefresh.schema, usageCancel.schema, usageReply.schema,
      fileCommand.schema, modelsCommand.schema, mcpCommand.schema],
    $defs: definitions,
  }
}

export const SEALED_ROOM_COMMANDS = [
  "bash",
  "clone",
  "compact",
  "export_session",
  "follow_up",
  "fork",
  "get_active_tools",
  "get_all_tools",
  "get_approval_policy",
  "get_children",
  "get_entries",
  "get_entry",
  "get_fork_messages",
  "get_host_diag",
  "get_labels",
  "get_last_assistant_text",
  "get_messages",
  "get_projection",
  "get_system_prompt",
  "get_tree",
  "navigate_tree",
  "prompt",
  "queue_edit",
  "queue_get",
  "queue_send",
  "regenerate",
  "set_active_tools",
  "set_approval_policy",
  "steer"
] as const
export const ADMIN_ROOM_COMMANDS = ["set_active_tools","set_approval_policy"] as const
export const ADMIN_DEVICE_COMMANDS = ["harness_restart","restart_host","set_prevent_sleep","update_components","update_pi"] as const
