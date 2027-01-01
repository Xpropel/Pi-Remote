/**
 * `usage.activity.v1` snapshot validator (pure functions, tested directly with node --test).
 *
 * Calendar validity and ordering are stricter than the basic wire shape.
 * Project only valid days and reject snapshots with unexpected fields.
 */
import {
  USAGE_ACTIVITY_VERSION,
  USAGE_DAYS_MAX,
  USAGE_MODELS_MAX,
  USAGE_SNAPSHOT_MAX_BYTES,
  type UsageDay,
  type UsagePeak,
  type UsageSnapshotV1,
  type UsageTimezone,
} from "./types.ts"
import { usageSnapshot } from "../../relay/data/contract.generated.ts"
import { isValidDayKey } from "./format.ts"
import { t, tpl } from "../../i18n/index.ts"

export type UsageValidationResult =
  | {
      ok: true
      snapshot: UsageSnapshotV1
      /** Per-day isolation: number of discarded malformed days (0 = complete data). */
      droppedDays: number
      /** Summary of drop reasons (max 20 entries, diagnostics/hints only, no session content). */
      warnings: string[]
    }
  | { ok: false; errors: string[] }

/** Timezone offset limit (UTC+/-14:00, in minutes). Matches extension -getTimezoneOffset(), **signed**. */
export const USAGE_TZ_OFFSET_MAX = 840
const FORBIDDEN_KEYS = new Set(["cost", "content", "cwd", "title", "text", "path", "body", "prompt", "messagesText"])
export const USAGE_SENSITIVE_KEY_POLICY = [...FORBIDDEN_KEYS]
/** Max daily warnings listed at once (prevents flooding when 400 days are malformed). */
export const USAGE_DROPPED_WARNINGS_MAX = 20

/** Valid calendar `YYYY-MM-DD` (rejects Feb 31 or non-leap Feb 29 without Date.parse normalization). */
export function isUsageDateKey(value: unknown): value is string {
  return isValidDayKey(value)
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Number.isInteger(v)
const isNonNegativeInt = (v: unknown): v is number => isInt(v) && v >= 0
/** UTC offset in minutes: negative west (New York -300), positive east (Shanghai +480). */
const isSignedOffsetMinutes = (v: unknown): v is number => isInt(v) && v >= -USAGE_TZ_OFFSET_MAX && v <= USAGE_TZ_OFFSET_MAX

/** Deep scan for sensitive keys (reject on match: aggregates may not carry text/paths/cost). */
function sensitiveKeyPath(value: unknown, path = "$"): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = sensitiveKeyPath(value[i], `${path}[${i}]`)
      if (hit) return hit
    }
    return null
  }
  if (!isRecord(value)) return null
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) return `${path}.${k}`
    const hit = sensitiveKeyPath(v, `${path}.${k}`)
    if (hit) return hit
  }
  return null
}

/** Single-day validation: error collection is **local** so one bad day only drops itself (M-3 per-day isolation). */
function validateDay(raw: unknown, i: number): { day: UsageDay | null; errors: string[] } {
  const where = `days[${i}]`
  const errors: string[] = []
  if (!isRecord(raw)) {
    errors.push(tpl`${where} must be an object`)
    return { day: null, errors }
  }
  if (!isUsageDateKey(raw.date)) errors.push(tpl`${where}.date must be a valid YYYY-MM-DD date`)
  const tokens = raw.tokens
  if (!isRecord(tokens)) errors.push(tpl`${where}.tokens must be an object`)
  else {
    for (const k of ["total", "input", "output", "cacheRead", "cacheWrite"]) if (!isNonNegativeInt(tokens[k])) errors.push(tpl`${where}.tokens.${k} must be a non-negative integer`)
  }
  const messages = raw.messages
  if (!isRecord(messages)) errors.push(tpl`${where}.messages must be an object`)
  else for (const k of ["user", "assistant"]) if (!isNonNegativeInt(messages[k])) errors.push(tpl`${where}.messages.${k} must be a non-negative integer`)
  if (!isNonNegativeInt(raw.sessions)) errors.push(tpl`${where}.sessions must be a non-negative integer`)
  return { day: errors.length ? null : (raw as unknown as UsageDay), errors }
}

function validatePeak(raw: unknown, name: string, errors: string[]): UsagePeak | null {
  if (raw == null) return null
  if (!isRecord(raw) || !isUsageDateKey(raw.date) || !isNonNegativeInt(raw.value)) {
    errors.push(tpl`summary.peaks.${name} must be { date, value } or null`)
    return null
  }
  return raw as unknown as UsagePeak
}

/** Validate + enforce privacy/size limits; when ok=false, `errors` lists all reasons (relay logs and drops).
 *
 * Degradation rules (M-3):
 *  - **Sensitive keys** (text/paths/cost...) and **structural errors** (top-level fields, summary/coverage/cache, non-array days,
 *    >400 days, ordering/duplicates) -> reject whole snapshot;
 *  - **Dirty single day** (bad count field / invalid date) -> drop only that day, keep the rest,
 *    return `droppedDays` and warning summaries, and rebuild `range` from surviving days so one bad field doesn't blank the page. */
export function validateUsageSnapshot(raw: unknown): UsageValidationResult {
  const errors: string[] = []
  if (!isRecord(raw)) return { ok: false, errors: [t("Snapshot must be an object")] }
  const hit = sensitiveKeyPath(raw)
  if (hit) return { ok: false, errors: [tpl`Snapshot contains sensitive/disallowed fields: ${hit} (only aggregate counts are allowed; must not include body/title/cwd/cost)`] }
  if (raw.v !== USAGE_ACTIVITY_VERSION) errors.push(tpl`v must be ${USAGE_ACTIVITY_VERSION}`)
  if (!isInt(raw.generatedAt) || raw.generatedAt <= 0 || raw.generatedAt >= Date.UTC(9999, 11, 31)) errors.push(t("generatedAt must be a positive integer (ms)"))
  if (typeof raw.deviceId !== "string" || !raw.deviceId.trim()) errors.push(t("deviceId must be a string"))
  const tz = raw.timezone
  if (!isRecord(tz) || typeof tz.id !== "string" || !tz.id || !isSignedOffsetMinutes(tz.offsetMinutes)) {
    errors.push(t("timezone must be { id: string, offsetMinutes: int (UTC±14h, may be negative) }"))
  }
  const range = raw.range
  if (!isRecord(range)) errors.push(t("range must be an object"))
  else {
    for (const k of ["firstDay", "lastDay"]) if (range[k] != null && !isUsageDateKey(range[k])) errors.push(tpl`range.${k} must be null or YYYY-MM-DD`)
    if (!isNonNegativeInt(range.days)) errors.push(t("range.days must be a non-negative integer"))
  }
  const daysRaw = raw.days
  const days: UsageDay[] = []
  const warnings: string[] = []
  let droppedDays = 0
  if (!Array.isArray(daysRaw)) errors.push(t("days must be an array"))
  else {
    if (daysRaw.length > USAGE_DAYS_MAX) errors.push(tpl`days cannot exceed ${USAGE_DAYS_MAX} days`)
    for (let i = 0; i < daysRaw.length; i++) {
      const { day, errors: dayErrors } = validateDay(daysRaw[i], i)
      if (day) {
        days.push(day)
        continue
      }
      droppedDays += 1
      if (warnings.length < USAGE_DROPPED_WARNINGS_MAX) warnings.push(tpl`Discarded ${dayErrors[0] ?? `days[${i}]`} (data for that day is incomplete)`)
    }
    if (droppedDays > warnings.length) warnings.push(tpl`Another ${droppedDays - warnings.length} days of incomplete data were discarded`)
    // Ordering/duplicates are structural constraints (cannot tell which entry to drop): reject whole snapshot.
    for (let i = 1; i < days.length; i++) {
      if (days[i - 1].date >= days[i].date) {
        errors.push(t("days must be in strictly ascending date order with no duplicates"))
        break
      }
    }
    if (isRecord(range) && isInt(range.days)) {
      // When bad days were dropped, range is rebuilt from surviving days; otherwise validate full consistency.
      if (droppedDays === 0) {
        if (range.days !== days.length) errors.push(t("range.days does not match days.length"))
        const first = days.length ? days[0].date : null
        const last = days.length ? days[days.length - 1].date : null
        if (range.firstDay !== first) errors.push(t("range.firstDay does not match the first day in days"))
        if (range.lastDay !== last) errors.push(t("range.lastDay does not match the last day in days"))
      }
    }
  }
  const summary = raw.summary
  if (!isRecord(summary)) errors.push(t("summary must be an object"))
  else {
    const totals = summary.totals
    if (!isRecord(totals)) errors.push(t("summary.totals must be an object"))
    else for (const k of ["tokens", "messagesUser", "messagesAssistant", "sessions", "activeDays"]) if (!isNonNegativeInt(totals[k])) errors.push(tpl`summary.totals.${k} must be a non-negative integer`)
    const streaks = summary.streaks
    if (!isRecord(streaks) || !isNonNegativeInt(streaks.current) || !isNonNegativeInt(streaks.longest)) errors.push(t("summary.streaks must be { current, longest } non-negative integers"))
    const peaks = summary.peaks
    if (!isRecord(peaks)) errors.push(t("summary.peaks must be an object"))
    else {
      validatePeak(peaks.tokens, "tokens", errors)
      validatePeak(peaks.messages, "messages", errors)
    }
    const models = summary.models
    if (!Array.isArray(models)) errors.push(t("summary.models must be an array"))
    else {
      if (models.length > USAGE_MODELS_MAX) errors.push(tpl`summary.models cannot exceed ${USAGE_MODELS_MAX} rows`)
      for (let i = 0; i < models.length; i++) {
        const m = models[i]
        if (!isRecord(m) || typeof m.provider !== "string" || typeof m.model !== "string" || !isNonNegativeInt(m.tokens)) {
          errors.push(tpl`summary.models[${i}] must be { provider, model, tokens }`)
        }
      }
    }
    if (summary.modelsWindowDays !== 30) errors.push(t("summary.modelsWindowDays must be 30"))
  }
  const coverage = raw.coverage
  if (!isRecord(coverage)) errors.push(t("coverage must be an object"))
  else {
    for (const k of ["files", "parsedFiles", "cacheHitFiles", "skippedFiles", "errors", "scanMs"]) if (!isNonNegativeInt(coverage[k])) errors.push(tpl`coverage.${k} must be a non-negative integer`)
    if (typeof coverage.truncated !== "boolean") errors.push(t("coverage.truncated must be a boolean"))
    if (coverage.source !== "pi-sessions") errors.push(t("coverage.source must be \"pi-sessions\""))
  }
  const cache = raw.cache
  if (!isRecord(cache)) errors.push(t("cache must be an object"))
  else {
    if (typeof cache.hit !== "boolean") errors.push(t("cache.hit must be a boolean"))
    if (cache.generatedFrom !== "incremental" && cache.generatedFrom !== "full") errors.push(t("cache.generatedFrom must be \"incremental\" | \"full\""))
  }
  if (errors.length) return { ok: false, errors }
  // Per-day isolation: malformed days dropped; rebuild range from survivors (summary stays as device-reported).
  const snapshot = droppedDays
    ? ({
        ...raw,
        days,
        range: { firstDay: days[0]?.date ?? null, lastDay: days[days.length - 1]?.date ?? null, days: days.length },
      } as unknown as UsageSnapshotV1)
    : (raw as unknown as UsageSnapshotV1)
  if (!usageSnapshot.is(snapshot)) return { ok: false, errors: [t("Incomplete fields")] }
  const size = new TextEncoder().encode(JSON.stringify(snapshot)).length
  if (size > USAGE_SNAPSHOT_MAX_BYTES) return { ok: false, errors: [tpl`Snapshot ${size}B exceeds limit of ${USAGE_SNAPSHOT_MAX_BYTES}B`] }
  return { ok: true, snapshot, droppedDays, warnings }
}

/** Empty fixture for previews and unit tests. Live reads use the actual response. */
export function piUsageEmptySnapshot(options: { deviceId?: string; timezone?: UsageTimezone; generatedAt?: number } = {}): UsageSnapshotV1 {
  const tz = options.timezone ?? { id: "local", offsetMinutes: -new Date().getTimezoneOffset() }
  return {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: options.generatedAt ?? Date.now(),
    deviceId: options.deviceId ?? "preview",
    timezone: tz,
    range: { firstDay: null, lastDay: null, days: 0 },
    days: [],
    summary: {
      totals: { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 },
      streaks: { current: 0, longest: 0 },
      peaks: { tokens: null, messages: null },
      models: [],
      modelsWindowDays: 30,
    },
    coverage: { files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0, truncated: false, errors: 0, scanMs: 0, source: "pi-sessions" },
    cache: { hit: false, generatedFrom: "full" },
  }
}

// The wire object is immutable. Reuse its calendar check and normalized
// day array when a revalidation changes only the freshness metadata.
const checked = new WeakMap<UsageSnapshotV1, ReturnType<typeof validateUsageSnapshot>>()
export function checkedUsage(snapshot: UsageSnapshotV1) {
  const known = checked.get(snapshot)
  if (known) return known
  const result = validateUsageSnapshot(snapshot)
  if (result.ok) checked.set(snapshot, result)
  return result
}
