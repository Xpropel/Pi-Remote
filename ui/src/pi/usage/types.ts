/**
 * P10 "Usage Activity" shared data contract (`usage.activity.v1`, single source of truth).
 *
 * Pipeline: pi session jsonl (local on device) -> extension aggregates `UsageSnapshotV1` -> relay validates/caches ->
 * viewer reads via `usage_get`/`usage_snapshot` frames -> all 3 settings pages render "Usage Activity".
 *
 * Red lines (see `.agents/tasks/pi-ui-refs-2026-10-26/p10-usage-data-plan.md`):
 * - **Never read/send/display monetary amounts** (pi `usage.cost` is unreliable);
 * - Aggregate counts only: **no message text, titles, cwd, or message IDs**;
 * - Bucketed by device local timezone; `totalTokens` = API processed volume (re-reports context each turn), so copy says "Token activity/usage";
 * - Backward compatibility: peers without `usage.activity.v1` cap never send unknown frames and degrade to empty state.
 *
 * Pure types/constants (no React / no Node): shared by UI, relay, extension mirror, and tests;
 * extension is single-file installed (cannot import repo files), mirrored internally and verified by `test/usage-contract.test.mjs`.
 */

/** Capability flag (protocol/v4.json caps; declared by both extension CLIENT_CAPS and relay). */
export const USAGE_ACTIVITY_CAP = "usage.activity.v1" as const
/** Snapshot/protocol version (bump on breaking changes; new fields must be optional). */
export const USAGE_ACTIVITY_VERSION = "usage.activity.v1" as const

/** Maximum days retained in snapshot (over a year of heatmap; truncates oldest and sets `truncated`). */
export const USAGE_DAYS_MAX = 400
/** Maximum model breakdown rows (UI folds rank 5+ into "Other"; aggregator emits up to 8). */
export const USAGE_MODELS_MAX = 8
/** Snapshot JSON byte limit (validated by relay; oversized snapshots are dropped/truncated). */
export const USAGE_SNAPSHOT_MAX_BYTES = 256 * 1024
/** Relay timeout when requesting device refresh (falls back to cache/empty; protocol limits.usageRequestTimeoutMs = 8000). */
export const USAGE_REQUEST_TIMEOUT_MS = 8000
/**
 * Viewer wait timeout (UI usage low-24): derived from protocol 8s + 1s buffer so relay timeout/stale frames arrive first.
 * **Do not** hardcode separate timeouts like 12_000 elsewhere (legacy 12s in useRelay should reference this constant).
 */
export const USAGE_VIEWER_TIMEOUT_MS = USAGE_REQUEST_TIMEOUT_MS + 1000
/** Relay cache freshness TTL (within this window `usage_get` skips device rescan). */
export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000
/** Device incremental cache version (`usage-days.json`; mismatch triggers full rescan). */
export const USAGE_CACHE_VERSION = 1

/** Local timezone descriptor (carried with snapshot; relay does no timezone math). */
export interface UsageTimezone {
  /** IANA name (e.g. Asia/Shanghai); "local" if unavailable. */
  id: string
  /** Signed UTC offset in minutes at sample time (UTC+8 = 480, New York = -300; valid range +/-840). */
  offsetMinutes: number
}

/** Token aggregates (unit: tokens; non-negative integers. `total` = API processed volume including re-reported context). */
export interface UsageTokens {
  /** Sum of `assistant.message.usage.totalTokens` (primary metric). */
  total: number
  /** Sum of `usage.input` (excludes cache; see data-feasibility section 5). */
  input: number
  /** Sum of `usage.output` (reasoning is already included in output; do not double count). */
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Message counts (unit: messages). */
export interface UsageMessages {
  /** Counts `role=user` only (excludes system/toolResult/custom...). */
  user: number
  /** `role=assistant` (includes failed turns error/aborted). */
  assistant: number
}

/** Aggregates for one calendar day (device local timezone). */
export interface UsageDay {
  /** YYYY-MM-DD (local timezone). */
  date: string
  tokens: UsageTokens
  messages: UsageMessages
  /** Sessions started on this day (one jsonl = one session, bucketed by header timestamp). */
  sessions: number
}

/** Model breakdown entry (sorted by tokens desc, max USAGE_MODELS_MAX; UI merges rank 5+ into "Other"). */
export interface UsageModelSlice {
  provider: string
  model: string
  /** Total tokens for this model over the last 30 days. */
  tokens: number
}
/** Backward-compatible alias (legacy draft name). */
export type UsageModelRow = UsageModelSlice

/** Single-day peak. */
export interface UsagePeak {
  date: string
  value: number
}

/** Summary totals: **last 30 days** (anchored to device local today, inclusive; prior 30-day delta computed by UI from `days`); streak/peaks span full window. */
export interface UsageTotals {
  tokens: number
  messagesUser: number
  messagesAssistant: number
  sessions: number
  /** Number of days with any session (matches design "active if any session on that day"). */
  activeDays: number
}

/** Single-day peaks. */
export interface UsagePeaks {
  /** Peak single-day **totalTokens** in snapshot window (API processed volume). */
  tokens: UsagePeak | null
  /** Peak single-day **user message count** in snapshot window (`role=user` only, excludes assistant; design "most active day"). */
  messages: UsagePeak | null
}

/** Snapshot summary (`summary` field). */
export interface UsageSummary {
  /**
   * **Last 30 days** (anchored to device local today, inclusive): matches design summary cards;
   * UI computes prior-30-day delta from `days` (not precomputed here); older history is **excluded** from totals.
   * Window matches `modelsWindowDays = 30`; streak/peaks see field comments (all-time / snapshot window).
   */
  totals: UsageTotals
  /** Anchored to last day; `current` includes today (0 if no activity today). */
  streaks: { current: number; longest: number }
  peaks: UsagePeaks
  /** Last 30 days model breakdown (tokens desc, <= USAGE_MODELS_MAX). */
  models: UsageModelSlice[]
  modelsWindowDays: 30
}

/** Snapshot coverage metadata (diagnostics / empty states only; not primary display metrics). */
export interface UsageCoverage {
  files: number
  parsedFiles: number
  cacheHitFiles: number
  skippedFiles: number
  truncated: boolean
  errors: number
  scanMs: number
  source: "pi-sessions"
}

/** Snapshot source (relay/UI diagnostics). */
export interface UsageSnapshotCacheInfo {
  hit: boolean
  generatedFrom: "incremental" | "full"
}

/** `usage.activity.v1` snapshot (extension -> relay -> viewer). */
export interface UsageSnapshotV1 {
  v: typeof USAGE_ACTIVITY_VERSION
  /** Generation timestamp (ms). */
  generatedAt: number
  deviceId?: string
  timezone: UsageTimezone
  range: {
    /** Earliest existing session day; null if no data. */
    firstDay: string | null
    lastDay: string | null
    /** days.length */
    days: number
  }
  /** Ascending, deduplicated, <= USAGE_DAYS_MAX. */
  days: UsageDay[]
  summary: UsageSummary
  coverage: UsageCoverage
  cache: UsageSnapshotCacheInfo
}

/* ------------------------------------------------------------------------------------------------
 * Frame contract (viewer <-> relay <-> extension)
 * ---------------------------------------------------------------------------------------------- */

/** viewer -> relay: request usage activity for a device (`requestId` generated by viewer and echoed back). */
export interface UsageGetFrame {
  type: "usage_get"
  /** Viewers may only query devices owned by their account (unknown/unauthorized -> empty state). */
  deviceId: string
  requestId: string
  /** true = bypass relay cache and ask device to rescan (settings pull-to-refresh). */
  force?: boolean
}

/** relay -> extension: request incremental rescan (extension replies with `usage_snapshot`). */
export interface UsageRefreshFrame {
  type: "usage_refresh"
  deviceId: string
  requestId: string
}

/** Empty-state reason (mapped to UI copy; not an error). */
export type UsageUnavailableReason = "no_data" | "device_offline" | "unsupported" | "timeout" | "stale"

/** relay -> viewer / extension -> relay: snapshot or empty state. */
export interface UsageSnapshotFrame {
  type: "usage_snapshot"
  /** Owning device: new relays always echo requested deviceId; older relays omitting it match by requestId (compat fallback). */
  deviceId: string
  /** Echoed request id to viewer; also optional on extension -> relay. */
  requestId?: string
  /** false = empty state (no data/offline/legacy/timeout); snapshot is absent. */
  available: boolean
  reason?: UsageUnavailableReason
  snapshot?: UsageSnapshotV1
  /** Relay frame receive timestamp when serving cache (ms). */
  receivedAt?: number
  /** true = cached data is stale or device offline, still usable (UI may note "data may be outdated"). */
  stale?: boolean
}

/** Relay cache file shape (`data/accounts/<acct>/usage/<device>.json`). */
export interface UsageRelayCacheFile {
  v: typeof USAGE_CACHE_VERSION
  accountId: string
  deviceId: string
  receivedAt: number
  snapshot: UsageSnapshotV1
}
