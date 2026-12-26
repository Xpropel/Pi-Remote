// P10 contract/protocol/formatting tests (pure functions + static contracts, no network):
// shared validate/format + protocol cap/limits sync + extension/relay mirrored constants + useRelay frame entry assertions.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  formatTokenCount, formatCount, usageDeltaOf, heatmapScaleOf,
  localDayKey, addDaysToDayKey, dayKeyDiff, weekdayOfDayKey, dayKeyRange,
} from "../ui/src/pi/usage/format.ts"
import { validateUsageSnapshot, piUsageEmptySnapshot, USAGE_SENSITIVE_KEY_POLICY } from "../ui/src/pi/usage/validate.ts"
import usage from "../deploy/lib/attach-usage.cjs"
import { usageSnapshot, usageRefresh, usageCancel, usageReply, isQueryFrame, isResultFrame } from "../deploy/lib/contract.generated.mjs"
import { CLIENT_CAPS } from "../deploy/lib/attach-env.cjs"
import { USAGE_ACTIVITY_VERSION, USAGE_DAYS_MAX, USAGE_MODELS_MAX, USAGE_SNAPSHOT_MAX_BYTES, USAGE_REQUEST_TIMEOUT_MS, USAGE_CACHE_TTL_MS } from "../ui/src/pi/usage/types.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const proto = JSON.parse(read("protocol/v5.json"))
const relayProto = JSON.parse(read("relay/protocol.json"))

test("formatting: token K/M, thousands separators, delta, and heatmap quantiles (long tail)", () => {
  assert.equal(formatTokenCount(0), "0")
  assert.equal(formatTokenCount(999), "999")
  assert.equal(formatTokenCount(1000), "1K")
  assert.equal(formatTokenCount(1530), "1.5K")
  assert.equal(formatTokenCount(86400), "86.4K")
  assert.equal(formatTokenCount(12_600_000), "12.6M")
  assert.equal(formatCount(3214), "3,214")
  assert.deepEqual(usageDeltaOf(120, 100), { show: true, dir: "up", ratio: 0.2, text: "↑20%" })
  assert.equal(usageDeltaOf(100, 0).show, false, "hide delta when previous window has no data")
  assert.equal(usageDeltaOf(100, 0).text, "Accumulating data")
  // Long tail: 90 x 1 + 5 x 100 + 1 x 10000; quantile bucketing places the outlier in the highest bucket.
  const values = [...Array(90).fill(1), ...Array(5).fill(100), 10000]
  const scale = heatmapScaleOf(values)
  assert.equal(scale.levels, 5)
  assert.equal(scale.bucketOf(0), 0)
  assert.equal(scale.bucketOf(10000), 4)
  assert.ok(scale.thresholds.length >= 1)
  assert.equal(scale.bucketOf(1) <= scale.bucketOf(10000), true)
})

test("local day keys / add / weekday / range: month boundaries, weekdays, and 365-day span", () => {
  assert.match(localDayKey(Date.UTC(2026, 9, 27, 4, 0, 0)), /^2026-10-2[67]$/)
  assert.equal(addDaysToDayKey("2026-10-31", 1), "2026-11-01")
  assert.equal(addDaysToDayKey("2026-01-01", -1), "2025-12-31")
  assert.equal(dayKeyDiff("2026-10-01", "2026-10-27"), 26)
  assert.equal(weekdayOfDayKey("2026-10-27"), 2, "2026-10-27 is Tuesday")
  const range = dayKeyRange("2026-10-25", "2026-10-27")
  assert.deepEqual(range, ["2026-10-25", "2026-10-26", "2026-10-27"])
  assert.equal(dayKeyRange("2026-01-01", "2026-12-31").length, 365)
})

test("validation: empty snapshot passes; sensitive keys / unsorted dates / cost / oversized snapshots rejected", () => {
  const empty = piUsageEmptySnapshot({ deviceId: "d1" })
  assert.equal(validateUsageSnapshot(empty).ok, true)
  assert.deepEqual(USAGE_SENSITIVE_KEY_POLICY.includes("cost"), true)
  const withCost = piUsageEmptySnapshot({ deviceId: "d1" })
  withCost.days = [{ date: "2026-10-20", tokens: { total: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, messages: { user: 1, assistant: 0 }, sessions: 1 }]
  withCost.range = { firstDay: "2026-10-20", lastDay: "2026-10-20", days: 1 }
  withCost.summary.totals.tokens = 1
  withCost.cost = 0.01
  assert.equal(validateUsageSnapshot(withCost).ok, false)
  const unsorted = piUsageEmptySnapshot({ deviceId: "d1" })
  unsorted.days = [
    { date: "2026-10-21", tokens: { total: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, messages: { user: 0, assistant: 0 }, sessions: 1 },
    { date: "2026-10-20", tokens: { total: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, messages: { user: 0, assistant: 0 }, sessions: 1 },
  ]
  unsorted.range = { firstDay: "2026-10-21", lastDay: "2026-10-20", days: 2 }
  assert.equal(validateUsageSnapshot(unsorted).ok, false)
  // Oversized: 8 model rows x huge strings.
  const big = piUsageEmptySnapshot({ deviceId: "d1" })
  big.summary.models = Array.from({ length: USAGE_MODELS_MAX }, (_, i) => ({ provider: "p".repeat(20000), model: "m".repeat(20000) + i, tokens: i }))
  assert.equal(validateUsageSnapshot(big).ok, false)
})

test("usage protocol limits and the only computer-side source match the v5 schema", () => {
  assert.equal(USAGE_ACTIVITY_VERSION, "usage.activity.v1")
  assert.equal(typeof proto.caps["usage.activity.v1"], "string")
  assert.equal(proto.limits.usageDaysMax, USAGE_DAYS_MAX)
  assert.equal(proto.limits.usageModelsMax, USAGE_MODELS_MAX)
  assert.equal(proto.limits.usageSnapshotMaxBytes, USAGE_SNAPSHOT_MAX_BYTES)
  assert.equal(proto.limits.usageRequestTimeoutMs, USAGE_REQUEST_TIMEOUT_MS)
  assert.deepEqual(relayProto, proto, "relay/protocol.json must stay in sync with v5.json")
  assert.equal(CLIENT_CAPS.includes("usage.activity.v1"), true)
  assert.equal(CLIENT_CAPS.includes("usage.cancel"), true)
  assert.doesNotMatch(read("extension/pi-remote-sync.ts"), /const CLIENT_CAPS = \[[^\]]*"usage\.activity\.v1"/)
  assert.equal(USAGE_CACHE_TTL_MS, 5 * 60 * 1000)
})

test("usage.get needs a device and accepts an optional force, with a closed response shape", () => {
  const request = { type: "query", id: "usage-1", op: "usage.get", params: { deviceId: "one", accessRevision: "d".repeat(32), force: true } }
  assert.equal(isQueryFrame(request), true)
  assert.equal(isQueryFrame({ ...request, params: {} }), false)
  assert.equal(isQueryFrame({ ...request, params: { deviceId: "one" } }), false)
  assert.equal(isQueryFrame({ ...request, params: { ...request.params, room: "active" } }), false)
  const snapshot = usage.usageEmptySnapshot({ deviceId: "one" })
  const snapshotId = "4".repeat(32)
  const params = { ...request.params, ifSnapshotId: snapshotId }
  assert.ok(isQueryFrame({ ...request, params }))
  for (const ifSnapshotId of [null, "old", "4".repeat(33), "z".repeat(32), 1]) {
    assert.equal(isQueryFrame({ ...request, params: { ...params, ifSnapshotId } }), false)
  }
  const frame = { type: "result", id: request.id, op: request.op, ok: true }
  const data = { deviceId: "one", available: true, receivedAt: 10, stale: false, snapshotId }
  assert.ok(isResultFrame({ ...frame, data: { ...data, unchanged: true } }))
  assert.ok(isResultFrame({ ...frame, data: { ...data, snapshot } }))
  for (const value of [data, { ...data, unchanged: false }, { ...data, snapshot, unchanged: true },
    { ...data, unchanged: true, privateNote: "no" }, { ...data, snapshot, snapshotId: "" }]) {
    assert.equal(isResultFrame({ ...frame, data: value }), false)
  }
  assert.equal(usageSnapshot.is(snapshot), true)
  assert.equal(validateUsageSnapshot(snapshot).ok, true)
  assert.equal(usageSnapshot.is({ ...snapshot, cwd: "/private" }), false)
  assert.equal(usageSnapshot.is({ ...snapshot, coverage: { ...snapshot.coverage, text: "local" } }), false)
})

test("the generated protocol covers each computer usage frame, without viewer conditions", () => {
  const ref = { deviceId: "workstation", requestId: "sample_request" }
  const snapshot = usage.usageEmptySnapshot(ref)
  const refresh = { type: "usage_refresh", ...ref }
  const cancel = { type: "usage_cancel", ...ref }
  const reply = { type: "usage_snapshot", ...ref, ok: true, snapshot }
  for (const [codec, frame] of [[usageRefresh, refresh], [usageCancel, cancel], [usageReply, reply]]) {
    assert.ok(codec.is(frame))
    assert.equal(codec.is({ ...frame, deviceId: "../work" }), false)
    assert.equal(codec.is({ ...frame, ifSnapshotId: "3".repeat(32) }), false)
    assert.equal(codec.is({ ...frame, privateNote: "unexpected" }), false)
  }
  assert.equal(usageRefresh.is(cancel), false)
  assert.equal(usageCancel.is(refresh), false)
  const error = { type: "usage_snapshot", ...ref, ok: false, code: "busy" }
  assert.ok(usageReply.is(error))
  assert.equal(usageReply.is({ ...error, snapshot }), false)
  assert.equal(usageReply.is({ ...error, code: "admin_required" }), false)
})
