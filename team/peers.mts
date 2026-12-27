import type { WebSocket } from "ws"
import type { Host } from "./request.mjs"
import type { ViewerEvent, WorkerEvent, Subscribe, Change } from "./protocol/events.mjs"

type WithoutSeq<T> = T extends { seq: number } ? Omit<T, "seq"> : never
export type Notice = WithoutSeq<ViewerEvent>
export type ChangeResource = Extract<Change, { projectId: string }>["resource"]
export type AdminResource = Extract<Change["resource"], "directory" | "workload" | "audit" | "workers">
export type AbortReason = Extract<WorkerEvent, { type: "abort" }>["reason"]
export type Settlement = Extract<WorkerEvent, { type: "settled" }>
export type Cursor = NonNullable<Subscribe["resume"]>
export type Viewer = {
  socket: WebSocket
  hash: string
  member: string
  project: string | null
  thread: string | null
  administration: boolean
  devices?: boolean
  cursor: Cursor | null
  watchId: number
  seq: number
}

export type Recipient = { id: string, role: string, bits: number }
export type Audience = {
  members?: Set<string>
  member?: string | null
  thread?: string | null
  review?: boolean
  addedOnly?: boolean
  refreshedHomes?: Set<Viewer>
}

export type Interrupted = { host: Host, taskId: string, thread: string, member: string }
export type Turn = Omit<Interrupted, "host"> & {
  bytes: number
  buffer?: Buffer | null
  publishedBytes?: number
  timer?: NodeJS.Timeout | null
  stopping?: number
  error?: Settlement["error"]
}
export type Worker = {
  socket: WebSocket
  host: Host
  instanceId: string
  offer: string | null
  sent?: number
  turn: Turn | null
}
