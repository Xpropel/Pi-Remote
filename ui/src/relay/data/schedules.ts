import { t } from "../../i18n/index.ts"
import { RelayError, errorCode } from "../devices.ts"
import type { ScheduleCreateInput, ScheduleEntry } from "../schedule.ts"
import { sameTarget, type SessionTarget } from "../sessionTarget.ts"
import { randomBinding } from "./binding.ts"
import type { MutationMap } from "./contract.generated.ts"
import { resultUnknown } from "./mutationClient.ts"
import type { QueryClient } from "./queryClient.ts"
import { matchingSchedule, scheduleTarget } from "./scheduleScope.ts"

type State = {
  room: () => string
  target: (room: string) => SessionTarget | null
  login: () => string
  socket: () => unknown
  entries: () => Record<string, ScheduleEntry[]>
}
type Intent = { key: string; login: string; room: string; target: SessionTarget }

function changed() {
  return new RelayError("session_switched", t("Target session changed; operation was not executed"))
}

/** The form retains its input object for an explicit retry. Bind that intent
 * to the original login and session copy across transport reconnects. */
export class ScheduleClient {
  private readonly api: Pick<QueryClient, "query" | "mutate">
  private readonly state: State
  private readonly attempts = new WeakMap<ScheduleCreateInput, Intent>()

  constructor(api: Pick<QueryClient, "query" | "mutate">, state: State) {
    this.api = api
    this.state = state
  }

  readonly create = async (input: ScheduleCreateInput, expectedRoom?: string): Promise<ScheduleEntry> => {
    const room = this.state.room()
    if (!room) throw new RelayError("no_room", t("No session is open"))
    const target = this.state.target(room)
    if (!target || target.enc || (expectedRoom !== undefined && room !== expectedRoom)) throw changed()
    const socket = this.state.socket()
    const login = this.state.login()
    const intent = this.attempts.get(input) ?? { room, target, key: randomBinding(), login }
    const current = () => {
      const now = this.state.target(intent.room)
      return this.state.socket() === socket && this.state.login() === intent.login &&
        this.state.room() === intent.room && sameTarget(intent.target, now) && !now?.enc
    }
    if (!current()) throw changed()
    this.attempts.set(input, intent)
    const { kind, at, intervalMs, ...body } = input
    const timing = kind === "once" && at !== undefined ? { kind, at } :
      kind === "every" && intervalMs !== undefined ? { kind, intervalMs } : null
    if (!timing) throw new RelayError("bad_args", t("Request failed"))
    const params: MutationMap["schedules.create"]["params"] = { ...body, ...timing, ...scheduleTarget(room, target) }
    try {
      const item = await this.api.mutate("schedules.create", params, current, intent.key)
      if (!current() || !matchingSchedule(params, item)) throw resultUnknown()
      return item
    } catch (error) {
      if (errorCode(error) !== "result_unknown") throw error
      throw new RelayError("result_unknown", t("Creation unconfirmed. Retry with the same settings to check this schedule."))
    }
  }

  /** A session menu may operate on a background room. Resolve the actual
   * selected item, never substitute the foreground room for a stale id. */
  private lookup(scheduleId: string) {
    for (const list of Object.values(this.state.entries())) {
      const entry = list.find(row => row.id === scheduleId)
      if (!entry) continue
      const { roomId } = entry
      const target = this.state.target(roomId)
      if (!target) return null
      const params = { ...scheduleTarget(roomId, target), scheduleId }
      if (!matchingSchedule(params, entry)) return null
      const socket = this.state.socket()
      const login = this.state.login()
      const current = () => this.state.socket() === socket && this.state.login() === login &&
        sameTarget(target, this.state.target(roomId))
      return { params, current }
    }
    return null
  }

  readonly cancel = async (id: string): Promise<void> => {
    const intent = this.lookup(id)
    if (!intent) throw changed()
    const { params, current } = intent
    const item = await this.api.mutate("schedules.cancel", params, current)
    if (!current() || item.id !== id || !matchingSchedule(params, item)) throw resultUnknown()
  }

  readonly text = async (id: string): Promise<string | null> => {
    const intent = this.lookup(id)
    if (!intent) return null
    const { params, current } = intent
    const body = await this.api.query("schedules.text", params).catch(() => null)
    if (!body || !current() || !this.state.entries()[params.roomId]?.some(item => item.id === id)) return null
    return body.text
  }
}
