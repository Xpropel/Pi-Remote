/** The viewer consumes the same closed aggregate schema as the relay and
 * host. The daily series is in the computer's calendar. Totals and model
 * shares cover the last 30 days, while peaks cover the entire series. */
import { DATA_LIMITS, type UsageData, type UsageSnapshot } from "../../relay/data/contract.generated.ts"

export const USAGE_ACTIVITY_VERSION = "usage.activity.v1" satisfies UsageSnapshot["v"]
export const USAGE_DAYS_MAX = DATA_LIMITS.usageDays
export const USAGE_MODELS_MAX = DATA_LIMITS.models
export const USAGE_SNAPSHOT_MAX_BYTES = 256 * 1024
export const USAGE_REQUEST_TIMEOUT_MS = 8000
/** Allow one additional second for a cached response after a device timeout. */
export const USAGE_VIEWER_TIMEOUT_MS = USAGE_REQUEST_TIMEOUT_MS + 1000
export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000

export type UsageSnapshotV1 = UsageSnapshot
export type UsageDay = UsageSnapshot["days"][number]
export type UsageTimezone = UsageSnapshot["timezone"]
export type UsageSummary = UsageSnapshot["summary"]
export type UsagePeak = NonNullable<UsageSummary["peaks"]["tokens"]>
export type UsageModelSlice = UsageSummary["models"][number]
export type UsageUnavailableReason = Extract<UsageData, { available: false }>["reason"]
export type UsageCoverage = UsageSnapshot["coverage"]
