/** Validated schedule previews, status copy and queued delivery labels. */
import { scheduleItem, type ScheduleUpdate } from "./data/contract.generated.ts"
import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { translate as __piT, tpl } from "../i18n/index.ts"

export type ScheduleEntry = ScheduleUpdate["schedules"][number]
export type ScheduleSegment = ScheduleEntry["segment"]
export type ScheduleKind = ScheduleEntry["kind"]
export type ScheduleState = ScheduleEntry["state"]
export type ScheduleRetireReason = NonNullable<ScheduleEntry["retireReason"]>

/** The form supplies timing and message fields, never routing or authorization. */
export type ScheduleCreateInput = {
  replaces?: string
  text: string
  segment: ScheduleSegment
  kind: ScheduleKind
  at?: number
  intervalMs?: number
  maxFires?: number
  expireAt?: number
}

const CID_RE = /^(sch_[a-z0-9]{8,32})_(\d{1,9})$/

export function scheduleDisplayText(entry: ScheduleEntry): string {
  return entry.textPreview
}

/** Once a run is at the host, stopping the timer only prevents future runs. */
export function scheduleCancelAction(entry: ScheduleEntry) {
  const preview = scheduleDisplayText(entry)
  if (entry.pendingAction) {
    const label = entry.pendingAction === "dismiss" ? tpl`Retry dismissal of ${preview}` : tpl`Retry cancellation of ${preview}`
    return { text: __piT("Retry"), title: __piT("Retry"), label }
  }
  if (entry.state === "held") {
    return { text: __piT("Dismiss"), label: tpl`Dismiss restored message: ${preview}`, title: __piT("Dismiss") }
  }
  if (entry.kind === "every" && (entry.dispatching || entry.deliveryPending)) {
    return { text: __piT("Stop timer"), label: tpl`Stop timer for ${preview}`, title: __piT("Stop timer") }
  }
  return { text: __piT("Cancel"), label: tpl`Cancel schedule: ${preview}`, title: __piT("Cancel schedule") }
}

/** Roster extensions must obey the same schema as a direct read or update.
 * A roster never owns a full message body. */
export function parseScheduleEntries(raw: unknown): ScheduleEntry[] {
  return Array.isArray(raw) ? raw.filter(scheduleItem.is) : []
}

export const EMPTY_SCHEDULES: Record<string, ScheduleEntry[]> = Object.freeze(Object.create(null))

/** Keep the map sparse. The roster can contain thousands of inactive
 * rooms. Only rooms with visible timers need a client-side bucket. */
export function updateScheduleMap(map: Record<string, ScheduleEntry[]>, id: string, items: ScheduleEntry[]) {
  if (!items.length && !Object.hasOwn(map, id)) return map
  const next: Record<string, ScheduleEntry[]> = Object.assign(Object.create(null), map)
  if (items.length) next[id] = items
  else delete next[id]
  return next
}

export function scheduleMapOfRooms(rawRooms: unknown): { map: Record<string, ScheduleEntry[]>; seen: boolean } {
  const map: Record<string, ScheduleEntry[]> = Object.create(null)
  let seen = false
  if (!Array.isArray(rawRooms)) return { map, seen }
  for (const raw of rawRooms) {
    if (!raw || typeof raw !== "object") continue
    const r = raw as Record<string, unknown>
    if (typeof r.id !== "string" || !Array.isArray(r.schedules)) continue
    seen = true
    if (!r.schedules.length) continue
    const rows = parseScheduleEntries(r.schedules).filter(item =>
      item.roomId === r.id && item.deviceId === r.deviceId && item.accountId === r.accountId)
    if (rows.length) map[r.id] = rows
  }
  return { map: Object.keys(map).length ? map : EMPTY_SCHEDULES, seen }
}

/** Parse cid of a scheduled delivery: sch_<id>_<fireNo>; returns null if not from a schedule. */
export function parseScheduleCid(cid: unknown): { scheduleId: string; fireNo: number } | null {
  if (typeof cid !== "string") return null
  const m = CID_RE.exec(cid)
  if (!m) return null
  const fireNo = Number(m[2])
  if (!Number.isSafeInteger(fireNo) || fireNo < 1) return null
  return { scheduleId: m[1], fireNo }
}

/** Source label on queued card (§3.7: scheduleId/fireNo ride down on cid; card annotates accordingly). */
export function scheduleSourceLabel(cid: unknown): string | null {
  const parsed = parseScheduleCid(cid)
  return parsed ? tpl`Scheduled · run ${parsed.fireNo}` : null
}

/* ---------------- Status line copy (§3.7 final format) ---------------- */

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/** Canonical minute used by datetime-local. The input does not carry an offset. */
export function toLocalInputValue(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function utcOffset(at: number): string {
  const minutes = -new Date(at).getTimezoneOffset()
  return `UTC${minutes < 0 ? "-" : "+"}${pad2(Math.floor(Math.abs(minutes) / 60))}:${pad2(Math.abs(minutes) % 60)}`
}

/** A local minute can have zero, one or two matching instants. Round-trip
 * each candidate to reject gaps and include non-hour clock changes. */
export function localScheduleTimes(value: string): number[] {
  const local = new Date(value)
  const anchor = local.getTime()
  if (!Number.isFinite(anchor) || toLocalInputValue(anchor) !== value) return []
  const offset = local.getTimezoneOffset()
  const candidates = new Set([anchor])
  for (const side of [-86400000, 86400000]) {
    const other = new Date(anchor + side).getTimezoneOffset()
    if (other === offset) continue
    const at = anchor + (other - offset) * 60000
    if (toLocalInputValue(at) === value) candidates.add(at)
  }
  return [...candidates].sort((left, right) => left - right)
}

export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

// Keep the displayed date, offset and possible instants from the same zone.
// Typing in the message must not reinterpret an otherwise unchanged time.
export function scheduleTime(when: string, zone = deviceTimeZone(), choice?: number, submitted = false) {
  const times = localScheduleTimes(when).map(at => ({ at, offset: utcOffset(at) }))
  const instant = times.length === 1 ? times[0].at : times.find(time => time.at === choice)?.at
  return { when, zone, times, instant, submitted }
}

export function inDeviceZone(time: ReturnType<typeof scheduleTime>) {
  const zone = deviceTimeZone()
  if (time.zone === zone) return time
  // An unsent local minute follows the phone. Once submitted, show the
  // same instant in the new zone, including the correct repeated hour.
  if (time.submitted && time.instant !== undefined) {
    return scheduleTime(toLocalInputValue(time.instant), zone, time.instant, true)
  }
  return scheduleTime(time.when, zone, time.times.length > 1 ? time.instant : undefined)
}

export function formatClock(at: number): string {
  const d = new Date(at)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function startOfDay(t: number): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Today/tomorrow timestamp with date: Today 21:30 / Tomorrow 09:00 / Oct 30 09:00 / Jan 2, 2027 09:00. */
export function formatDayTime(at: number, now: number): string {
  const day = startOfDay(at)
  const today = startOfDay(now)
  const repeated = localScheduleTimes(toLocalInputValue(at)).length > 1
  const clock = repeated ? `${formatClock(at)} ${utcOffset(at)}` : formatClock(at)
  if (day === today) return tpl`Today ${clock}`
  // The next local date may be 23 or 25 hours away.
  const tomorrow = new Date(today)
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (day === startOfDay(tomorrow.getTime())) return tpl`Tomorrow ${clock}`
  const d = new Date(at)
  const md = tpl`${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === new Date(now).getFullYear() ? tpl`${md} ${clock}` : tpl`${d.getFullYear()} ${md} ${clock}`
}

export function formatInterval(intervalMs: number): string {
  const minutes = Math.round(intervalMs / 60000)
  if (minutes === 1) return __piT("Every minute")
  if (minutes === 60) return __piT("Every hour")
  if (minutes >= 60 && minutes % 60 === 0) return tpl`Every ${minutes / 60} hours`
  return tpl`Every ${minutes} minutes`
}

const SEGMENT_TEXT: Record<ScheduleSegment, string> = {
  steer: __piT("Insert into current turn"),
  follow_up: __piT("Send after the turn ends"),
}

const RETIRE_TEXT: Record<ScheduleRetireReason, string> = {
  replaced: __piT("Ended"),
  canceled: __piT("Canceled"),
  session_ended: __piT("Ended · session ended"),
  expired: __piT("Expired"),
  max_fires: __piT("Completed"),
  missed: __piT("Invalidated · delivery window missed"),
  confirmed_late: __piT("Delivery confirmed late. The schedule remains stopped."),
  delivery_failed: __piT("Delivery failed"),
}

/** Schedule card status line: armed reports cadence and next fire time; terminal states report outcome (§3.7 one-line format). */
export function scheduleStatusLine(entry: ScheduleEntry, now: number): string {
  if (entry.pendingAction && entry.lastError) return localizeServerMessage(entry.lastError)
  if (entry.state === "held") return __piT("On hold after restore. Check the conversation before scheduling again.")
  if (entry.state === "failed") {
    if (entry.deliveryUnknown) return __piT("Delivery unconfirmed. Check the session before retrying.")
    return entry.lastError ? tpl`Delivery failed · ${localizeServerMessage(entry.lastError)}` : RETIRE_TEXT.delivery_failed
  }
  if (entry.state === "retired") {
    if (entry.deliveryPending && entry.retireReason !== "max_fires") return __piT("Timer stopped. The last run may still be in the host queue.")
    if (entry.deliveryPending) return __piT("Waiting for delivery confirmation")
    if (entry.retireReason === "canceled" || entry.retireReason === "session_ended" || entry.retireReason === "expired") {
      if (entry.lastDelivery === "delivered") return __piT("Timer stopped. The last message was delivered to Pi.")
      if (entry.lastDelivery === "canceled") return __piT("Timer stopped. The last message was canceled in Pi.")
    }
    if (entry.kind === "once" && entry.lastDelivery === "delivered") return __piT("Delivered to Pi")
    const base = entry.retireReason ? RETIRE_TEXT[entry.retireReason] : __piT("Ended")
    if (entry.retireReason === "max_fires" && entry.kind === "every") {
      return entry.firedCount === 1 ? __piT("Trigger limit reached · 1 run") : tpl`Trigger limit reached · ${entry.firedCount} times total`
    }
    return base
  }
  if (entry.lastError) return localizeServerMessage(entry.lastError)
  if (entry.dispatching) return entry.kind === "every"
    ? __piT("Sent to Pi. Stopping the timer only stops future runs.")
    : __piT("Sent to Pi. If still waiting, cancel it in the queue.")
  if (entry.deliveryPending) return __piT("Waiting for delivery confirmation. Further runs are paused.")
  if (entry.kind === "once") {
    return tpl`⏰ ${formatDayTime(entry.at ?? entry.nextAt, now)} · once · ${SEGMENT_TEXT[entry.segment]}`
  }
  const parts = [`🔁 ${formatInterval(entry.intervalMs ?? 0)}`]
  if (entry.firedCount === 1) parts.push(__piT("Triggered once"))
  else parts.push(entry.firedCount > 0 ? tpl`Triggered ${entry.firedCount} times` : __piT("Not triggered"))
  parts.push(tpl`Next ${formatDayTime(entry.nextAt, now)}`)
  return parts.join(" · ")
}
