/**
 * UI-side shapes and pure functions for scheduled/heartbeat runs (design D §3.7): relay owns the schedule table; this file handles
 * inbound sanitization (schedules inside room_list entries / schedule_update frames), status-line copy,
 * and source-label parsing for queued entry cids. Create/cancel commands call sendQuery in useRelay.
 */

import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { translate as __piT, tpl } from "../i18n/index.ts"

export type ScheduleSegment = "steer" | "follow_up"
export type ScheduleKind = "once" | "every"
export type ScheduleState = "armed" | "retired" | "failed"
export type ScheduleRetireReason = "canceled" | "session_ended" | "expired" | "max_fires" | "missed" | "delivery_failed"

export type ScheduleEntry = {
  id: string
  roomId: string
  deviceId: string | null
  /**
   * Full body text. Present only on entries from an older relay; the list
   * wire shape of a current relay carries textPreview/hasText instead and
   * the full body is fetched on demand (schedule_text) when needed.
   */
  text?: string
  /** Leading preview of the body as carried by the list wire shape. */
  textPreview?: string
  /** Whether the relay holds body text for this entry. */
  hasText?: boolean
  segment: ScheduleSegment
  kind: ScheduleKind
  /** Target timestamp for once */
  at?: number
  /** Interval for every (>=60s) */
  intervalMs?: number
  /** Next fire timestamp (maintained by relay) */
  nextAt: number
  firedCount: number
  maxFires?: number
  expireAt: number
  state: ScheduleState
  retireReason?: ScheduleRetireReason
  createdAt: number
  stateAt: number
  lastFiredAt?: number
  lastError?: string
}

/** Params for schedule_create (roomId filled with current room by useRelay). */
export type ScheduleCreateInput = {
  text: string
  segment: ScheduleSegment
  kind: ScheduleKind
  at?: number
  intervalMs?: number
  maxFires?: number
  expireAt?: number
}

const SEGMENTS: ReadonlySet<string> = new Set(["steer", "follow_up"])
const KINDS: ReadonlySet<string> = new Set(["once", "every"])
const STATES: ReadonlySet<string> = new Set(["armed", "retired", "failed"])
const REASONS: ReadonlySet<string> = new Set(["canceled", "session_ended", "expired", "max_fires", "missed", "delivery_failed"])
const ID_RE = /^sch_[a-z0-9]{8,32}$/
const CID_RE = /^(sch_[a-z0-9]{8,32})_(\d{1,9})$/

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function cleanEntry(raw: unknown): ScheduleEntry | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null
  if (typeof r.roomId !== "string" || !r.roomId) return null
  // Body: a current relay sends only textPreview/hasText in lists; an older
  // relay sends the full text. An entry with neither form is malformed.
  const fullText = typeof r.text === "string" && r.text ? r.text : undefined
  const preview = typeof r.textPreview === "string" ? r.textPreview : undefined
  if (!fullText && preview === undefined) return null
  if (typeof r.segment !== "string" || !SEGMENTS.has(r.segment)) return null
  if (typeof r.kind !== "string" || !KINDS.has(r.kind)) return null
  if (typeof r.state !== "string" || !STATES.has(r.state)) return null
  const nextAt = num(r.nextAt)
  const expireAt = num(r.expireAt)
  const createdAt = num(r.createdAt)
  if (nextAt == null || expireAt == null || createdAt == null) return null
  const entry: ScheduleEntry = {
    id: r.id,
    roomId: r.roomId,
    deviceId: typeof r.deviceId === "string" ? r.deviceId : null,
    // Normalize both wire generations onto one shape: keep the full text
    // when it rode along, and always derive preview/hasText so display code
    // never has to care which generation produced the entry.
    ...(fullText ? { text: fullText } : {}),
    textPreview: preview ?? (fullText ? Array.from(fullText).slice(0, 60).join("") : undefined),
    hasText: typeof r.hasText === "boolean" ? r.hasText : !!fullText,
    segment: r.segment as ScheduleSegment,
    kind: r.kind as ScheduleKind,
    nextAt,
    firedCount: typeof r.firedCount === "number" && Number.isSafeInteger(r.firedCount) && r.firedCount >= 0 ? r.firedCount : 0,
    expireAt,
    state: r.state as ScheduleState,
    createdAt,
    stateAt: num(r.stateAt) ?? createdAt,
  }
  if (entry.kind === "once") {
    const at = num(r.at)
    if (at == null) return null
    entry.at = at
  } else {
    const intervalMs = num(r.intervalMs)
    if (intervalMs == null) return null
    entry.intervalMs = intervalMs
  }
  if (typeof r.maxFires === "number" && Number.isSafeInteger(r.maxFires) && r.maxFires >= 1) entry.maxFires = r.maxFires
  if (typeof r.retireReason === "string" && REASONS.has(r.retireReason)) entry.retireReason = r.retireReason as ScheduleRetireReason
  const lastFiredAt = num(r.lastFiredAt)
  if (lastFiredAt != null) entry.lastFiredAt = lastFiredAt
  if (typeof r.lastError === "string" && r.lastError) entry.lastError = r.lastError
  return entry
}

/** Row display text: the full body when it rode along (older relay), else the list preview. */
export function scheduleDisplayText(entry: ScheduleEntry): string {
  return entry.text ?? entry.textPreview ?? ""
}

/** schedule_text ack payload: the on-demand full body for one schedule ({ id, text }). */
export function parseScheduleTextData(raw: unknown): { id: string; text: string } | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return null
  if (typeof r.text !== "string") return null
  return { id: r.id, text: r.text }
}

/** Sanitize one schedule list (shared by schedule_update frame / room_list entry / ack reply). */
export function parseScheduleEntries(raw: unknown): ScheduleEntry[] {
  if (!Array.isArray(raw)) return []
  const out: ScheduleEntry[] = []
  for (const item of raw) {
    const entry = cleanEntry(item)
    if (entry) out.push(entry)
  }
  return out
}

/**
 * Build "room -> schedule list" snapshot from raw room_list entries. seen=false means none of the entries
 * carried a schedules field (older relay): caller should leave local copy untouched.
 */
export function scheduleMapOfRooms(rawRooms: unknown): { map: Record<string, ScheduleEntry[]>; seen: boolean } {
  const map: Record<string, ScheduleEntry[]> = {}
  let seen = false
  if (!Array.isArray(rawRooms)) return { map, seen }
  for (const raw of rawRooms) {
    if (!raw || typeof raw !== "object") continue
    const r = raw as Record<string, unknown>
    if (typeof r.id !== "string" || !Array.isArray(r.schedules)) continue
    seen = true
    map[r.id] = parseScheduleEntries(r.schedules)
  }
  return { map, seen }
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
  const clock = formatClock(at)
  if (day === today) return tpl`Today ${clock}`
  if (day === today + 24 * 60 * 60 * 1000) return tpl`Tomorrow ${clock}`
  const d = new Date(at)
  const md = tpl`${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === new Date(now).getFullYear() ? tpl`${md} ${clock}` : tpl`${d.getFullYear()} ${md} ${clock}`
}

export function formatInterval(intervalMs: number): string {
  const minutes = Math.round(intervalMs / 60000)
  if (minutes >= 60 && minutes % 60 === 0) return tpl`Every ${minutes / 60} hours`
  return tpl`Every ${minutes} minutes`
}

const SEGMENT_TEXT: Record<ScheduleSegment, string> = {
  steer: __piT("Insert into current turn"),
  follow_up: __piT("Send after the turn ends"),
}

const RETIRE_TEXT: Record<ScheduleRetireReason, string> = {
  canceled: __piT("Canceled"),
  session_ended: __piT("Ended · session ended"),
  expired: __piT("Expired"),
  max_fires: __piT("Completed"),
  missed: __piT("Invalidated · delivery window missed"),
  delivery_failed: __piT("Delivery failed"),
}

/** Schedule card status line: armed reports cadence and next fire time; terminal states report outcome (§3.7 one-line format). */
export function scheduleStatusLine(entry: ScheduleEntry, now: number): string {
  if (entry.state === "failed") {
    return entry.lastError ? tpl`Delivery failed · ${localizeServerMessage(entry.lastError)}` : RETIRE_TEXT.delivery_failed
  }
  if (entry.state === "retired") {
    const base = entry.retireReason ? RETIRE_TEXT[entry.retireReason] : __piT("Ended")
    if (entry.retireReason === "max_fires" && entry.kind === "every") return tpl`Trigger limit reached · ${entry.firedCount} times total`
    return base
  }
  if (entry.kind === "once") {
    return tpl`⏰ ${formatDayTime(entry.at ?? entry.nextAt, now)} · once · ${SEGMENT_TEXT[entry.segment]}`
  }
  const parts = [`🔁 ${formatInterval(entry.intervalMs ?? 0)}`]
  parts.push(entry.firedCount > 0 ? tpl`Triggered ${entry.firedCount} times` : __piT("Not triggered"))
  parts.push(tpl`Next ${formatDayTime(entry.nextAt, now)}`)
  return parts.join(" · ")
}
