import { array, bool, choice, integer, literal, model, nullable, object, optional, string, union, type Infer } from "./schema.mts"
import { BASE, VERSION, credential, id, limits, prompt, reply, revision, workerUsage } from "./models.mts"

export const sockets = { viewer: BASE + "events", worker: BASE + "worker" } as const
const hello = { type: literal("hello"), mode: literal("team"), version: literal(VERSION), teamId: id }
export const viewerHello = model("ViewerHello", object({ ...hello, channel: literal("viewer") }))
export const workerHello = model("WorkerHello", object({ ...hello, channel: literal("worker") }))
export const viewerAuth = model("ViewerAuth", object({ type: literal("authenticate"), token: credential }))
export const workerAuth = model("WorkerAuth", object({ type: literal("authenticate"), token: credential, instanceId: id }))
export const viewerReady = model("ViewerReady", object({ type: literal("ready"), seq: literal(0) }))
export const workerReady = model("WorkerReady", object({
  type: literal("ready"), projectId: id, projectRevision: revision,
}))

const offset = integer(0, limits.responseBytes)
const position = { taskId: id, offset }
const watch = { watchId: revision, projectId: nullable(id), threadId: nullable(id) }
export const subscribe = model("Subscribe", object({
  type: literal("subscribe"), ...watch, administration: bool, devices: optional(bool), resume: optional(object(position)),
}))

const seq = revision
const subscribed = model("Subscribed", object({
  type: literal("subscribed"), seq, ...watch, available: bool,
  preview: nullable(object({ ...position, text: string({ bytes: limits.responseBytes }) })),
}))
const progressFields = { type: literal("progress"), projectId: id, threadId: id, ...position, text: reply }
const recipientFields = { seq, watchId: revision }
// A broadcast may share the large immutable payload across recipients. Both
// pieces must validate against the same fields as the complete wire object.
export const progressData = object(progressFields)
export const progressRecipient = object(recipientFields)
const progress = model("Progress", object({ ...progressFields, ...recipientFields }))
const change = model("Change", union(
  object({ type: literal("change"), seq, resource: choice("directory", "workload", "audit", "projects", "logins", "workers") }),
  object({ type: literal("change"), seq, resource: choice("project", "threads", "files"), projectId: id }),
  object({ type: literal("change"), seq, resource: literal("tasks"), projectId: id, addedOnly: optional(literal(true)) }),
  object({ type: literal("change"), seq, resource: choice("messages", "removed"), projectId: id, threadId: id, tasks: bool }),
))
const accessChanged = model("AccessChanged", object({
  type: literal("access"), seq, projectId: id, revoked: bool,
}))
const pulse = model("Pulse", object({ type: literal("pulse"), seq }))
export const viewerEvent = model("ViewerEvent", union(subscribed, progress, change, accessChanged, pulse))

const work = { taskId: id, projectRevision: revision }
const offer = model("Offer", object({ type: literal("offer"), ...work }))
const skip = model("Skip", object({ type: literal("skip"), taskId: id }))
const run = model("Run", object({
  type: literal("run"), ...work, threadId: id, message: prompt,
  history: array(object({ role: choice("user", "assistant"), body: string({ bytes: limits.contextBytes }) }), 24),
}))
const abort = model("Abort", object({
  type: literal("abort"), taskId: id, reason: choice("stopped", "response_too_large", "invalid_progress"),
}))
const settled = model("Settled", object({
  type: literal("settled"), taskId: id, disposition: choice("committed", "discarded", "failed"),
  error: optional(choice("bad_message", "response_too_large", "invalid_progress", "invalid_result")),
}))
export const workerEvent = model("WorkerEvent", union(offer, skip, run, abort, settled))
export const claim = model("Claim", object({ type: literal("claim"), taskId: id }))
export const workerProgress = model("WorkerProgress", object({ type: literal("progress"), ...position, text: reply }))
export const result = model("WorkerResult", union(
  object({ type: literal("result"), taskId: id, state: literal("done"), text: reply,
    stopReason: optional(literal("length")), usage: optional(workerUsage) }),
  object({ type: literal("result"), taskId: id, state: literal("interrupted") }),
  object({
    type: literal("result"), taskId: id, state: literal("failed"),
    issue: choice("response_too_large", "invalid_result", "worker_failed"),
  }),
))

export type ViewerEvent = Infer<typeof viewerEvent>
export type Change = Infer<typeof change>
export type Subscribe = Infer<typeof subscribe>
export type WorkerEvent = Infer<typeof workerEvent>
export type WorkerResult = Infer<typeof result>
