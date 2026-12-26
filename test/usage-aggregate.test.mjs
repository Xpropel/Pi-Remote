// P10 usage.activity.v1 aggregation unit tests (fixture jsonl; never reads real ~/.pi or network).
// Covers: basic counts/semantics, day boundaries & timezones, model switching & long tail,
// compaction/abandoned branches/non-message entries, bad lines, empty directory, incremental cache
// (hit/single-file change/delete/corruption/timezone change), 400-day cap, extension/shared parity.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { createJiti } from "jiti"
import { addDaysToDayKey, localDayKey } from "../ui/src/pi/usage/format.ts"

const require = createRequire(import.meta.url)
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
const shared = await import("../ui/src/pi/usage/validate.ts")
const sharedTypes = await import("../ui/src/pi/usage/types.ts")

const SESSION_DAY = Date.UTC(2026, 9, 20, 12, 0, 0) // 2026-10-20T12:00Z
const mkTemp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-"))

const msg = (role, ts, opts = {}) => ({
  type: "message",
  id: opts.id ?? `m-${Math.random().toString(36).slice(2)}`,
  timestamp: new Date(ts).toISOString(),
  message: {
    role,
    timestamp: ts,
    ...(role === "assistant" ? { provider: opts.provider ?? "stepfun", model: opts.model ?? "step-5-preview", stopReason: opts.stopReason ?? "stop" } : null),
    ...(opts.usage ? { usage: opts.usage } : null),
    ...(opts.content ? { content: opts.content } : null),
  },
})
const usageOf = (totalTokens, input = totalTokens, output = 0, extra = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens, ...extra })
const sessionRow = (ts = SESSION_DAY) => ({ type: "session", version: 3, id: "s-test", timestamp: new Date(ts).toISOString(), cwd: "/tmp/project" })

/** Write a session file at dir/--proj--/name.jsonl */
function writeSession(root, name, rows) {
  const dir = path.join(root, "--proj--")
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${name}.jsonl`)
  fs.writeFileSync(file, rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n", "utf8")
  return file
}

test("basic counting: user counts role=user only; assistant usage counts tokens/models; sessions grouped by header day", async () => {
  const root = mkTemp()
  try {
    writeSession(root, "a", [
      sessionRow(SESSION_DAY),
      msg("system", SESSION_DAY),
      msg("user", SESSION_DAY + 1000, { content: [{ type: "text", text: "hello body must not leak" }] }),
      msg("assistant", SESSION_DAY + 2000, { usage: usageOf(100, 90, 10) }),
      msg("toolResult", SESSION_DAY + 3000, { content: [{ type: "text", text: "tool output" }] }),
      msg("user", SESSION_DAY + 4000),
      msg("assistant", SESSION_DAY + 5000, { usage: usageOf(50, 40, 10), model: "gpt-6.1-sol", provider: "openai-codex" }),
      msg("custom", SESSION_DAY + 6000),
    ])
    writeSession(root, "b", [
      sessionRow(SESSION_DAY + 86_400_000),
      msg("user", SESSION_DAY + 86_400_000 + 1000),
      msg("assistant", SESSION_DAY + 86_400_000 + 2000, { usage: usageOf(25, 20, 5), stopReason: "error" }),
    ])
    const { snapshot, diagnostics } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "usage-days.json"), now: SESSION_DAY + 3 * 86_400_000 })
    const v = shared.validateUsageSnapshot(snapshot)
    assert.equal(v.ok, true, JSON.stringify(v))
    assert.equal(snapshot.v, sharedTypes.USAGE_ACTIVITY_VERSION)
    assert.equal(snapshot.days.length, 2)
    const [d1, d2] = snapshot.days
    assert.equal(d1.sessions, 1)
    assert.equal(d1.messages.user, 2)
    assert.equal(d1.messages.assistant, 2)
    assert.deepEqual(d1.tokens, { total: 150, input: 130, output: 20, cacheRead: 0, cacheWrite: 0 })
    assert.equal(d2.messages.assistant, 1, "failed assistant turn is still counted")
    assert.equal(snapshot.summary.totals.tokens, 175)
    assert.equal(snapshot.summary.totals.messagesUser, 3)
    assert.equal(snapshot.summary.totals.messagesAssistant, 3)
    assert.equal(snapshot.summary.totals.sessions, 2)
    assert.equal(snapshot.summary.models.length, 2)
    assert.equal(snapshot.summary.models[0].tokens, 125, "past 30 days sorted by model tokens desc (step-5-preview: 100+25)")
    assert.equal(diagnostics.parsedFiles, 2)
    // Privacy: no body, title, cwd, or cost leaks
    const json = JSON.stringify(snapshot)
    for (const bad of ["hello body", "tool output", "/tmp/project", "cost", "cwd"]) assert.equal(json.includes(bad), false, bad)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("day boundary uses local timezone: same UTC instant lands on different days in Shanghai vs New York; TZ change invalidates cache", async () => {
  const root = mkTemp()
  const oldTz = process.env.TZ
  try {
    writeSession(root, "tz", [sessionRow(Date.UTC(2026, 9, 26, 17, 30, 0)), msg("user", Date.UTC(2026, 9, 26, 17, 30, 0))])
    process.env.TZ = "Asia/Shanghai"
    const sh = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "cache.json"), now: Date.UTC(2026, 9, 27, 12) })
    assert.deepEqual(sh.snapshot.days.map((d) => d.date), ["2026-10-27"], "Shanghai = 10-27 01:30")
    process.env.TZ = "America/New_York"
    const ny = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "cache.json"), now: Date.UTC(2026, 9, 27, 12) })
    assert.deepEqual(ny.snapshot.days.map((d) => d.date), ["2026-10-26"], "New York = 10-26 13:30")
    assert.equal(ny.diagnostics.cacheHit, false, "timezone change invalidates cache and triggers rescan")
  } finally {
    process.env.TZ = oldTz
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("model switching and long tail: ignores model_change rows, groups by assistant.model, caps at 8", async () => {
  const root = mkTemp()
  try {
    const rows = [sessionRow()]
    rows.push({ type: "model_change", id: "mc", provider: "stepfun", modelId: "should-be-ignored" })
    for (let i = 0; i < 12; i++) rows.push(msg("assistant", SESSION_DAY + i * 1000, { provider: "p", model: `m${i}`, usage: usageOf((i + 1) * 10) }))
    writeSession(root, "models", rows)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 86_400_000 })
    assert.ok(snapshot.summary.models.length <= 8)
    assert.ok(snapshot.summary.models.every((m) => m.model !== "should-be-ignored"))
    assert.equal(snapshot.summary.models[0].model, "m11", "sorted by tokens descending")
    assert.equal(snapshot.summary.models.reduce((n, m) => n + m.tokens, 0) > 0, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("compaction/abandoned branches/non-message rows: counts only message user/assistant entries", async () => {
  const root = mkTemp()
  try {
    writeSession(root, "mixed", [
      sessionRow(),
      msg("system", SESSION_DAY),
      msg("user", SESSION_DAY + 1000),
      { type: "compaction", id: "c1", timestamp: new Date(SESSION_DAY + 2000).toISOString(), summary: "compaction summary must not leak" },
      { type: "compactionSummary", role: "user", content: "compaction summary" },
      { type: "branchSummary", role: "assistant", content: "branch summary" },
      msg("assistant", SESSION_DAY + 3000, { usage: usageOf(10) }),
      // Abandoned branch: user/assistant entries with other parentIds in same file still count (v1 behavior)
      msg("user", SESSION_DAY + 4000, { id: "abandoned-user" }),
      msg("assistant", SESSION_DAY + 5000, { id: "abandoned-assistant", usage: usageOf(5) }),
    ])
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 86_400_000 })
    assert.equal(snapshot.days[0].messages.user, 2)
    assert.equal(snapshot.days[0].messages.assistant, 2)
    assert.equal(snapshot.days[0].tokens.total, 15)
    assert.equal(JSON.stringify(snapshot).includes("compaction summary"), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("bad jsonl lines, missing header, and empty dir: bad lines increment errors without aborting", async () => {
  const root = mkTemp()
  try {
    writeSession(root, "bad", ["{not json", sessionRow(), msg("user", SESSION_DAY), msg("assistant", SESSION_DAY + 1000, { usage: usageOf(7) }), "{\"type\":\"message\"}"])
    writeSession(root, "noheader", [msg("user", SESSION_DAY + 86_400_000), msg("assistant", SESSION_DAY + 86_400_000 + 1000, { usage: usageOf(3) })])
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 3 * 86_400_000 })
    assert.equal(snapshot.coverage.errors >= 1, true)
    assert.equal(snapshot.summary.totals.sessions, 2, "file without header still counts as 1 session")
    assert.equal(snapshot.summary.totals.tokens, 10)
    const emptyRoot = mkTemp()
    const { snapshot: empty } = await ext.usageScanSnapshot({ sessionRoot: emptyRoot, cachePath: path.join(emptyRoot, "c.json"), now: Date.now() })
    assert.deepEqual(empty.days, [])
    assert.equal(empty.summary.totals.tokens, 0)
    assert.equal(shared.validateUsageSnapshot(empty).ok, true)
    fs.rmSync(emptyRoot, { recursive: true, force: true })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("incremental cache: hit, single-file append, deletion, corruption, and 400-day cap", async () => {
  const root = mkTemp()
  const cachePath = path.join(root, "usage-days.json")
  try {
    const fileA = writeSession(root, "a", [sessionRow(), msg("user", SESSION_DAY), msg("assistant", SESSION_DAY + 1000, { usage: usageOf(10) })])
    writeSession(root, "b", [sessionRow(), msg("user", SESSION_DAY), msg("assistant", SESSION_DAY + 1000, { usage: usageOf(20) })])
    const first = await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(first.diagnostics.cacheHit, false)
    assert.equal(first.snapshot.cache.generatedFrom, "full")
    const second = await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(second.diagnostics.cacheHit, true)
    assert.equal(second.diagnostics.cacheHitFiles, 2)
    assert.equal(second.diagnostics.parsedFiles, 0)
    assert.equal(second.snapshot.summary.totals.tokens, 30)
    // Append to a single file -> rescan only that file
    fs.appendFileSync(fileA, JSON.stringify(msg("assistant", SESSION_DAY + 2000, { usage: usageOf(5) })) + "\n")
    const third = await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(third.diagnostics.parsedFiles, 1)
    assert.equal(third.diagnostics.cacheHitFiles, 1)
    assert.equal(third.snapshot.summary.totals.tokens, 35)
    // Delete file -> contribution removed
    fs.rmSync(path.join(root, "--proj--", "b.jsonl"))
    const fourth = await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(fourth.snapshot.summary.totals.tokens, 15)
    assert.equal(fourth.snapshot.summary.totals.sessions, 1)
    // Corrupt cache -> full rescan
    fs.writeFileSync(cachePath, "{broken")
    const fifth = await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(fifth.diagnostics.cacheHit, false)
    assert.equal(fifth.snapshot.summary.totals.tokens, 15)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }

  // 400-day cap (401 session days)
  const big = mkTemp()
  try {
    const rows = [sessionRow(Date.UTC(2025, 0, 1, 12))]
    for (let i = 0; i <= 400; i++) {
      const ts = Date.UTC(2025, 0, 1, 12) + i * 86_400_000
      rows.push(msg("user", ts))
    }
    writeSession(big, "long", rows)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: big, cachePath: path.join(big, "c.json"), now: Date.UTC(2026, 2, 1) })
    assert.equal(snapshot.days.length, sharedTypes.USAGE_DAYS_MAX)
    assert.equal(snapshot.coverage.truncated, true)
    assert.equal(shared.validateUsageSnapshot(snapshot).ok, true)
  } finally { fs.rmSync(big, { recursive: true, force: true }) }
})

test("extension and shared contract parity: versions, constants, and empty snapshot validate", async () => {
  assert.equal(ext.USAGE_ACTIVITY_VERSION, sharedTypes.USAGE_ACTIVITY_VERSION)
  assert.equal(ext.USAGE_DAYS_MAX, sharedTypes.USAGE_DAYS_MAX)
  assert.equal(ext.USAGE_MODELS_MAX, sharedTypes.USAGE_MODELS_MAX)
  const empty = ext.usageEmptySnapshot({ deviceId: "dev-1" })
  const v = shared.validateUsageSnapshot(empty)
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.equal(empty.summary.modelsWindowDays, sharedTypes.USAGE_MODELS_MAX === 8 ? 30 : 30)
  // Empty snapshot has no range data
  assert.equal(empty.range.firstDay, null)
  assert.equal(empty.days.length, 0)
})


test("summary.totals accumulates only the last 30 days (anchored to local today) while retaining historical days", async () => {
  const root = mkTemp()
  try {
    // Local-timezone-safe timestamps: today, today-29, today-40
    const { localDayKey, addDaysToDayKey } = await import("../ui/src/pi/usage/format.ts")
    const now = Date.now()
    const today = localDayKey(now)
    const dayKeyOf = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 12, 0, 0).getTime() }
    const todayMs = dayKeyOf(today)
    const edgeMs = dayKeyOf(addDaysToDayKey(today, -29))
    const oldMs = dayKeyOf(addDaysToDayKey(today, -40))
    writeSession(root, "window", [
      sessionRow(todayMs),
      msg("user", oldMs, { id: "old-user" }),
      msg("assistant", oldMs + 1000, { id: "old-a", provider: "oldp", model: "oldm", usage: usageOf(1000) }),
      msg("user", edgeMs, { id: "edge-user" }),
      msg("assistant", edgeMs + 1000, { id: "edge-a", provider: "edgep", model: "edgem", usage: usageOf(7) }),
      msg("user", todayMs - 1000, { id: "today-user" }),
      msg("assistant", todayMs, { id: "today-a", provider: "todayp", model: "todaym", usage: usageOf(3) }),
    ])
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
    assert.equal(snapshot.days.length, 3, "historical day (40 days ago) stays in days")
    assert.equal(snapshot.summary.totals.tokens, 10, "totals cover last 30 days only: 7 + 3 (excludes 1000 from 40 days ago)")
    assert.equal(snapshot.summary.totals.messagesUser, 2, "user messages in last 30 days: -29d + today")
    assert.equal(snapshot.summary.totals.messagesAssistant, 2)
    assert.equal(snapshot.summary.totals.sessions, 1, "session header is today")
    assert.equal(snapshot.summary.models.reduce((n, m) => n + m.tokens, 0), 10, "model breakdown matches 30-day window")
    assert.equal(snapshot.summary.models.some((m) => m.model === "oldm"), false, "model from 40 days ago excluded from 30-day breakdown")
    assert.equal(snapshot.summary.modelsWindowDays, 30)
    assert.deepEqual(shared.validateUsageSnapshot(snapshot).ok, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})


test("streak and activeDays share semantics: days with messages but no new session still count as active", async () => {
  const root = mkTemp()
  try {
    const now = Date.now()
    const { localDayKey: dayKeyOfMs } = await import("../ui/src/pi/usage/format.ts")
    const today = localDayKey(now)
    const dayMs = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 12, 0, 0).getTime() }
    const d1 = addDaysToDayKey(today, -3)
    const d2 = addDaysToDayKey(today, -2)
    const d3 = addDaysToDayKey(today, -1)
    writeSession(root, "streak-messages", [
      sessionRow(dayMs(d1)), // only d1 has a new session; d2/d3 have messages only
      msg("user", dayMs(d1) + 1000),
      msg("user", dayMs(d2) + 1000),
      msg("assistant", dayMs(d2) + 2000, { usage: usageOf(5) }),
      msg("user", dayMs(d3) + 1000),
    ])
    assert.equal(dayKeyOfMs(dayMs(d1)), d1)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
    assert.equal(snapshot.summary.totals.activeDays, 3, "active days in last 30 days = 3 (d1/d2/d3)")
    assert.equal(snapshot.summary.streaks.longest, 3, "longest streak = 3 (continues across message-only days)")
    assert.equal(snapshot.summary.streaks.current, 3, "current streak = 3 (includes yesterday)")
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("9 consecutive days + isolated yesterday: longest=9 / current=1 (R9 real-data expectation)", async () => {
  const root = mkTemp()
  try {
    const now = Date.now()
    const today = localDayKey(now)
    const dayMs = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 12, 0, 0).getTime() }
    // 9 consecutive active days: -14..-6 (only first day has session header)
    const streakStart = addDaysToDayKey(today, -14)
    const rows = [sessionRow(dayMs(streakStart))]
    for (let i = 0; i < 9; i++) {
      const key = addDaysToDayKey(streakStart, i)
      rows.push(msg("user", dayMs(key) + 1000))
      if (i === 4) rows.push(msg("assistant", dayMs(key) + 2000, { usage: usageOf(10) }))
    }
    // Isolated activity yesterday (none today) -> current = 1
    rows.push(msg("user", dayMs(addDaysToDayKey(today, -1)) + 1000))
    writeSession(root, "streak-nine", rows)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
    assert.equal(snapshot.summary.streaks.longest, 9, "longest streak = 9")
    assert.equal(snapshot.summary.streaks.current, 1, "current streak = 1 (yesterday only)")
    assert.equal(snapshot.summary.totals.activeDays, 10, "active days in last 30 days = 9 + 1")
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})


test("peaks.messages counts user messages only (excluding assistant): picks user peak day", async () => {
  const root = mkTemp()
  try {
    const now = Date.now()
    const today = localDayKey(now)
    const dayMs = (key) => { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 12, 0, 0).getTime() }
    const dayA = addDaysToDayKey(today, -2) // user 3 + assistant 100 -> 103 total, but only 3 user
    const dayB = addDaysToDayKey(today, -1) // user 10 + assistant 2 -> 12 total, user peak 10
    const rows = [sessionRow(dayMs(dayA))]
    for (let i = 0; i < 3; i++) rows.push(msg("user", dayMs(dayA) + i * 1000, { id: `a-u${i}` }))
    for (let i = 0; i < 100; i++) rows.push(msg("assistant", dayMs(dayA) + 10_000 + i * 1000, { id: `a-a${i}`, usage: usageOf(10) })) // 1000 tokens
    for (let i = 0; i < 10; i++) rows.push(msg("user", dayMs(dayB) + i * 1000, { id: `b-u${i}` }))
    for (let i = 0; i < 2; i++) rows.push(msg("assistant", dayMs(dayB) + 20_000 + i * 1000, { id: `b-a${i}`, usage: usageOf(1) }))
    writeSession(root, "peaks", rows)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
    assert.deepEqual(snapshot.summary.peaks.tokens, { date: dayA, value: 1000 }, "tokens peak = day with highest totalTokens (dayA 1000)")
    assert.deepEqual(snapshot.summary.peaks.messages, { date: dayB, value: 10 }, "messages peak = day with highest user messages (dayB 10)")
    assert.equal(snapshot.summary.modelsWindowDays, 30)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("usage cache distinguishes roots and replacements with the same size and modified time", async () => {
  const tmp = mkTemp()
  try {
    const write = (name, tokens) => {
      const file = writeSession(path.join(tmp, name), "same", [
        sessionRow(), msg("assistant", SESSION_DAY, { id: "abc", usage: usageOf(tokens) }),
      ])
      fs.utimesSync(file, 1700000000, 1700000000)
      return file
    }
    const scan = (name) => ext.usageScanSnapshot({
      sessionRoot: path.join(tmp, name), cachePath: path.join(tmp, "cache.json"), now: SESSION_DAY,
    })
    write("first", 12)
    const copy = write("second", 33)
    assert.equal((await scan("first")).snapshot.summary.totals.tokens, 12)
    assert.equal((await scan("first")).diagnostics.cacheHitFiles, 1)
    assert.equal((await scan("second")).snapshot.summary.totals.tokens, 33)
    fs.renameSync(copy, copy + ".saved")
    write("second", 80)
    assert.equal((await scan("second")).snapshot.summary.totals.tokens, 80)
    assert.ok(!fs.readFileSync(path.join(tmp, "cache.json"), "utf8").includes("same.jsonl"))
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test("a scan cap keeps recent work and reports partial coverage", async () => {
  const root = mkTemp()
  try {
    for (const [i, name] of ["a", "b", "z"].entries()) {
      const file = writeSession(root, name, [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(10 ** i) })])
      fs.utimesSync(file, 1700000000 + i, 1700000000 + i)
    }
    const opts = { sessionRoot: root, cachePath: path.join(root, "days.json"), now: SESSION_DAY, maxFiles: 2 }
    const result = await ext.usageScanSnapshot(opts)
    assert.equal(result.snapshot.summary.totals.tokens, 110)
    assert.equal(result.snapshot.coverage.truncated, true)
    assert.equal((await ext.usageScanSnapshot(opts)).diagnostics.cacheHitFiles, 2)
    const all = await ext.usageScanSnapshot({ ...opts, maxFiles: 3 })
    assert.equal(all.snapshot.coverage.truncated, false)
    assert.equal(all.snapshot.summary.totals.tokens, 111)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("a damaged cache entry is recalculated without discarding healthy files", async () => {
  const root = mkTemp()
  try {
    const cachePath = path.join(root, "days.json")
    const scan = () => ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY })
    for (const i of [10, 11]) writeSession(root, "sample" + i, [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(i) })])
    await scan()
    const data = JSON.parse(fs.readFileSync(cachePath, "utf8"))
    Object.values(data.files)[0].days = null
    fs.writeFileSync(cachePath, JSON.stringify(data))
    const result = await scan()
    assert.equal(result.snapshot.summary.totals.tokens, 21)
    assert.equal(result.diagnostics.cacheHitFiles, 1)
    assert.equal(result.diagnostics.parsedFiles, 1)
    assert.equal((await scan()).diagnostics.cacheHitFiles, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("streaming preserves usage after long text, binary data, escapes and split Unicode characters", async () => {
  const root = mkTemp()
  try {
    const content = [
      { type: "image", data: "A".repeat(590000), mimeType: "image/png" },
      { type: "text", text: "原".repeat(70000) + '"\\\\"' + "🍑".repeat(140000) + "\n" },
      { type: "text", text: '{"usage":{"totalTokens":2000}}' },
    ]
    const rows = [sessionRow(), { type: "message", message: { role: "assistant", content,
      provider: "test", model: "actual", timestamp: SESSION_DAY, usage: usageOf(80) } },
      msg("user", SESSION_DAY, { content: "last line" })]
    writeSession(root, "giant", rows)
    const { snapshot } = await ext.usageScanSnapshot({ sessionRoot: root, cachePath: path.join(root, "days.json"), now: SESSION_DAY })
    assert.equal(snapshot.summary.totals.tokens, 80)
    assert.equal(snapshot.summary.totals.messagesUser, 1)
    assert.equal(snapshot.summary.totals.messagesAssistant, 1)
    assert.equal(snapshot.coverage.errors, 0)
    assert.equal(snapshot.coverage.truncated, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("an aborted scan closes the open stream and preserves the last complete usage cache", async t => {
  const root = mkTemp(), cachePath = path.join(root, "last.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = writeSession(root, "abort", [sessionRow(), msg("user", SESSION_DAY)])
  await ext.usageScanSnapshot({ sessionRoot: root, cachePath, now: SESSION_DAY })
  const before = fs.readFileSync(cachePath)
  fs.appendFileSync(file, (JSON.stringify(msg("user", SESSION_DAY)) + "\n").repeat(5000))
  const controller = new AbortController()
  const original = fs.createReadStream
  let opened = 0, closed
  const open = t.mock.method(fs, "createReadStream", (target, options) => {
    const input = original(target, options)
    if (target === file) {
      opened++
      closed = new Promise(resolve => input.once("close", resolve))
      input.once("data", () => controller.abort())
    }
    return input
  })
  // The bundled extension imports the node:fs namespace. Update that
  // live binding as well as the CommonJS default used by the harness.
  syncBuiltinESMExports()
  t.after(() => { open.mock.restore(); syncBuiltinESMExports() })
  await assert.rejects(ext.usageScanSnapshot({ sessionRoot: root, cachePath, signal: controller.signal }), { name: "AbortError" })
  assert.equal(opened, 1)
  await closed
  assert.deepEqual(fs.readFileSync(cachePath), before)
  await assert.rejects(ext.usageScanSnapshot({ sessionRoot: root, cachePath, signal: controller.signal }), { name: "AbortError" })
  assert.equal(opened, 1, "pre-cancelled request never opens a file")
})

test("a queued usage refresh stays with its original device socket and a cancelled request never emits a snapshot", async t => {
  const home = mkTemp()
  for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: home, PI_REMOTE_DEVICE_ID: "usage-host" })) {
    const saved = process.env[key]
    process.env[key] = value
    t.after(() => { if (saved == null) delete process.env[key]; else process.env[key] = saved })
  }
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const bridge = new ext.Bridge()
  bridge.ws = {}
  bridge.connected = bridge.authed = true
  bridge.cwd = home
  bridge.relayCaps = new Set(["usage.cancel"])
  const frames = []
  bridge.send = frame => { frames.push(frame); return true }
  let unblock
  bridge.usageQueue = new Promise(resolve => { unblock = resolve })
  const request = { type: "usage_refresh", deviceId: "usage-host", requestId: "old" }
  const first = bridge.refreshUsage(request)
  bridge.handle({ ...request, type: "usage_cancel", deviceId: "unrelated" })
  assert.equal(bridge.usageReads.get("old").controller.signal.aborted, false)
  bridge.handle({ ...request, type: "usage_cancel" })
  assert.equal(bridge.usageReads.get("old").controller.signal.aborted, true)
  const stale = bridge.refreshUsage({ ...request, requestId: "stale" })
  bridge.ws = {}
  unblock()
  await Promise.all([first, stale])
  assert.equal(bridge.usageReads.size, 0)
  assert.deepEqual(frames, [])
  await bridge.refreshUsage({ ...request, requestId: "current" })
  assert.deepEqual(frames.map(x => [x.type, x.requestId]), [["usage_snapshot", "current"]])
  assert.equal(bridge.usageReads.size, 0)
})
