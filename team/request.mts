// Server-only request types. The browser and the server use the same
// path, query, body and response declarations in protocol/contract.mts.
import type { Body, MemberOperation, Mutation, Operation, Params, Query, Result, operations } from "./protocol/contract.mjs"
import type { Member } from "./protocol/models.mjs"
import type { TeamLive } from "./live.js"
import type { TeamStore } from "./jobs.js"

export type Actor = Member & { hash: string }
export type Host = Result<"inspectHost">["project"] & { hash: string }
export type JobChange = { project: string, member: string, thread?: string | null, state: string }
export type Effects = {
  replayed?: boolean
  unchanged?: boolean
  activated?: boolean
  reviewCoverage?: Set<string>
  clearedOwners?: string[]
  granted?: string
  revoked?: Set<string>
  affected?: { member: string, state: string, project?: string, thread?: string | null }[]
  project?: string
  changedJob?: JobChange
}

type Shared = {
  store: TeamStore
  live: TeamLive
  requestId: string
  outcome: Effects
}

export type RequestContext = Shared & ReturnType<typeof import("./routing.js").resolve> & {
  actor?: Actor
  host?: Host
  body: Record<string, unknown> | null
  device?: Result<"logins">["items"][number]["platform"]
}

type Identity<K extends Operation> = K extends MemberOperation ? { actor: Actor }
  : typeof operations[K]["surface"] extends "host" ? { host: Host }
  : K extends "login" ? { device: Result<"logins">["items"][number]["platform"] }
  : unknown

export type Input<K extends Operation> = Shared & Identity<K> & {
  operation: K
  params: Params<K>
  query: Query<K>
  body: Body<K>
}

export type Handlers = { [K in Operation]: (input: Input<K>) => Result<K> }
type Notification<K extends Operation> = (input: Input<K>, data: Result<K>) => void
export type MutationNotifications = { [K in Mutation]: Notification<K> }
export type Notifications = { [K in Operation]?: Notification<K> }
