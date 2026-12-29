// P10 usage.activity.v1 aggregation unit tests (fixture jsonl; never reads real ~/.pi or network).
// Covers: basic counts/semantics, day boundaries & timezones, model switching & long tail,
// compaction/abandoned branches/non-message entries, bad lines, empty directory, incremental cache
// (hit/single-file change/delete/corruption/timezone change), 400-day cap, computer/shared parity.
import test from "node:test"
import { Worker } from "node:worker_threads"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import usage from "../deploy/lib/attach-usage.cjs"
import { AttachController } from "../deploy/attach.cjs"
import { connectCatalog } from "./helpers/attach-v5.cjs"
import { usageSnapshot } from "../deploy/lib/contract.generated.mjs"
import { addDaysToDayKey, localDayKey } from "../ui/src/pi/usage/format.ts"

const scanUsage = options => usage.usageScanSnapshot({ deviceId: "usage-fixture", ...options })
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

function liveUsageLog(t, { inherited = false, terminated = true } = {}) {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = inherited ? SESSION_DAY - 60_000 : SESSION_DAY
  const rows = [
    { ...sessionRow(), ...(inherited ? { parentSession: "parent" } : {}) },
    msg("user", base, { id: "original-question", content: "sample-private-body" }),
    ...Array.from({ length: 1600 }, (_, i) => msg("user", base + 1, { id: "item-" + i, content: "测试".repeat(125) })),
    msg("assistant", base + 2, { id: "last-output", usage: usageOf(200), model: "old" }),
  ]
  const file = writeSession(root, "active", rows)
  if (!terminated) fs.truncateSync(file, fs.statSync(file).size - 1)
  assert.ok(fs.statSync(file).size > 1024 * 1024)
  const options = { sessionRoot: root, now: SESSION_DAY + 86400000, cachePath: path.join(root, "cache.json"), memo: {},
    indexed: new Map([[file, { row: { active: true } }]]),
  }
  const append = (...events) => fs.appendFileSync(file, events.map(row => JSON.stringify(row) + "\n").join(""))
  const snapshot = async (params = {}) => (await scanUsage({ ...options, ...params })).snapshot
  async function matchesFresh(result) {
    const full = await snapshot({ useCache: false, memo: undefined })
    for (const key of ["days", "range", "summary"]) assert.deepEqual(result[key], full[key])
    for (const key of ["errors", "truncated", "files", "skippedFiles"]) {
      assert.equal(result.coverage[key], full.coverage[key])
    }
  }
  return { file, options, snapshot, append, matchesFresh }
}

test("a growing usage log verifies the old bytes but parses only new messages across refreshes", async t => {
  const { snapshot, append, options, matchesFresh } = liveUsageLog(t)
  const first = await snapshot()
  assert.equal(first.summary.totals.tokens, 200)
  for (let n = 0; n < 3; n++) {
    append(msg("user", SESSION_DAY + 500 + n), msg("assistant", SESSION_DAY + 86400000, {
      model: "new", usage: usageOf(30 + n),
    }))
    let decoded = 0
    const parse = JSON.parse
    const tracker = t.mock.method(JSON, "parse", (raw, ...rest) => {
      if (typeof raw === "string" && raw.startsWith('{"type":"message"')) decoded++
      return parse(raw, ...rest)
    })
    let next
    try { next = await snapshot() } finally { tracker.mock.restore() }
    assert.equal(decoded, 2)
    assert.equal(next.coverage.parsedFiles, 1)
    assert.equal(next.days[0].sessions, 1)
    assert.equal(next.days[1].sessions, 0)
    assert.equal(next.summary.totals.tokens, [230, 261, 293][n])
    await matchesFresh(next)
    assert.equal((await snapshot()).coverage.parsedFiles, 0)
  }
  const disk = fs.readFileSync(options.cachePath, "utf8")
  assert.doesNotMatch(disk, /sample-private-body|original-question/)
  assert.doesNotMatch(JSON.stringify(options.memo, (_, v) => v instanceof Map ? [...v] : v), /sample-private-body|original-question/)
  assert.equal((await snapshot({ memo: {} })).coverage.parsedFiles, 0)
})

test("growth after a replacement near the end of an old usage prefix invalidates its counters", async t => {
  const { snapshot, append, file, matchesFresh } = liveUsageLog(t)
  await snapshot()
  const old = fs.readFileSync(file, "utf8")
  const changed = old.replace('"totalTokens":200', '"totalTokens":400').replace('"model":"old"', '"model":"fix"')
  assert.notEqual(changed, old)
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(old))
  fs.writeFileSync(file, changed)
  append(msg("assistant", SESSION_DAY, { usage: usageOf(7) }))
  const next = await snapshot()
  assert.equal(next.summary.totals.tokens, 407)
  await matchesFresh(next)
  // After a truncate the old excerpt must never mask a smaller session.
  fs.writeFileSync(file, JSON.stringify(sessionRow()) + "\n")
  append(msg("assistant", SESSION_DAY, { usage: usageOf(33) }))
  const shorter = await snapshot()
  assert.equal(shorter.summary.totals.tokens, 33)
  await matchesFresh(shorter)
})

test("usage appends respect an unfinished final line and the inherited prefix of a long fork", async t => {
  const open = liveUsageLog(t, { terminated: false })
  await open.snapshot()
  fs.appendFileSync(open.file, "unexpected continuation\n")
  open.append(msg("assistant", SESSION_DAY, { usage: usageOf(40) }))
  const broken = await open.snapshot()
  assert.equal(broken.summary.totals.tokens, 40)
  assert.ok(broken.coverage.truncated)
  await open.matchesFresh(broken)

  const fork = liveUsageLog(t, { inherited: true })
  assert.equal((await fork.snapshot()).summary.totals.tokens, 0)
  fork.append(msg("assistant", SESSION_DAY - 1, { usage: usageOf(5000) }),
    msg("assistant", SESSION_DAY, { usage: usageOf(31) }))
  const result = await fork.snapshot()
  assert.equal(result.summary.totals.tokens, 31)
  await fork.matchesFresh(result)
})

test("large appends in an indexed usage library reuse checked totals across the disk checkpoint", async t => {
  const { snapshot, options, append, matchesFresh } = liveUsageLog(t)
  for (let i = 0; i < 512; i++) writeSession(options.sessionRoot, "small-" + i, [sessionRow()])
  await snapshot()
  const { memo } = options
  assert.ok(memo.offsets)
  const initial = fs.readFileSync(options.cachePath)
  append(msg("assistant", SESSION_DAY + 10, { model: "existing", usage: usageOf(121) }))
  const next = await snapshot()
  assert.ok(memo.delta)
  assert.equal(next.coverage.cacheHitFiles, 512)
  assert.equal(next.summary.totals.tokens, 321)
  assert.deepEqual(fs.readFileSync(options.cachePath), initial)
  // The next disk checkpoint must include both the in-memory update
  // and a newly appended message. Restart with an empty in-memory memo.
  memo.since = Date.now() - 61_000
  append(msg("assistant", SESSION_DAY + 100, { model: "next", usage: usageOf(47) }))
  const checked = await snapshot()
  assert.equal(checked.summary.totals.tokens, 368)
  assert.equal(memo.delta, undefined)
  await matchesFresh(checked)
  const restarted = await snapshot({ memo: {} })
  assert.equal(restarted.coverage.cacheHitFiles, 513)
  assert.deepEqual(restarted.days, checked.days)
})

test("verified usage counters stay bounded and exclude complete log lines and decoded image content", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const options = { sessionRoot: root, cachePath: path.join(root, "cache.json"), memo: {}, now: SESSION_DAY }
  const files = []
  const content = [{ type: "text", text: "private-image-caption" },
    { type: "image", mimeType: "image/png", data: "AZa9+/".repeat(180000) }]
  for (let n = 0; n < 10; n++) {
    files.push(writeSession(root, "photos-" + n, [sessionRow(), msg("user", SESSION_DAY, { content })]))
  }
  // A static cold import should never pay to fingerprint every log.
  const initial = await scanUsage(options)
  assert.equal(initial.snapshot.summary.totals.sessions, 10)
  assert.equal(options.memo.prefixes.size, 0)
  for (const f of files) fs.appendFileSync(f, JSON.stringify(msg("user", SESSION_DAY)) + "\n")
  await scanUsage(options)
  const entries = options.memo.prefixes
  assert.ok(entries.size > 0 && entries.size <= 8)
  for (const state of entries.values()) {
    assert.ok(Buffer.byteLength(state.counters) <= 32 * 1024)
    assert.doesNotMatch(JSON.stringify(state), /private-image-caption|AZa9|\.jsonl/)
  }
  for (const f of files) {
    fs.appendFileSync(f, JSON.stringify(msg("assistant", SESSION_DAY, { usage: usageOf(7), content })) + "\n")
  }
  const edited = await scanUsage(options)
  const fresh = await scanUsage({ ...options, useCache: false, memo: undefined })
  assert.equal(edited.snapshot.summary.totals.tokens, 70)
  assert.deepEqual(edited.snapshot.days, fresh.snapshot.days)
  assert.ok(options.memo.prefixes.size <= 8)
})

test("an append starting halfway through a block keeps the full reader's image and line limits", async t => {
  const root = mkTemp(), block = 64 * 1024
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = writeSession(root, "half", [sessionRow()])
  const options = { sessionRoot: root, cachePath: path.join(root, "cache.json"), memo: {}, now: SESSION_DAY,
    indexed: new Map([[file, { row: { active: true } }]]),
  }
  fs.appendFileSync(file, " ".repeat(20 * block + block / 2 - fs.statSync(file).size - 1) + "\n")
  await scanUsage(options)
  assert.equal(options.memo.prefixes.size, 1)
  // Four complete base64 blocks are skippable. Dropping an extra partial
  // block would incorrectly let this row through the 8 MiB line limit.
  const message = JSON.stringify(msg("user", SESSION_DAY, {
    content: [{ type: "text", text: "@" }, { type: "image", data: "A".repeat(5 * block) }],
  }))
  const length = 132 * block + 64
  fs.appendFileSync(file, message.replace("@", "x".repeat(length - message.length + 1)) + "\n")
  const full = await scanUsage({ ...options, memo: undefined, useCache: false })
  const open = fs.promises.open
  t.mock.method(fs.promises, "open", async (target, ...args) => {
    const handle = await open(target, ...args)
    if (target === file) {
      const read = handle.read.bind(handle)
      handle.read = (buffer, offset, bytes, position) =>
        read(buffer, offset, Math.min(bytes, block + 127), position)
    }
    return handle
  })
  const added = await scanUsage(options)
  assert.equal(full.snapshot.coverage.errors, 1)
  assert.equal(added.snapshot.coverage.errors, 1)
  assert.equal(added.snapshot.coverage.truncated, true)
  assert.deepEqual(added.snapshot.days, full.snapshot.days)
})

test("canceling while verifying a long usage prefix never publishes a partially read update", async t => {
  const { snapshot, file, append, options, matchesFresh } = liveUsageLog(t)
  await snapshot()
  const previous = fs.readFileSync(options.cachePath)
  const stamp = options.memo.identity
  append(msg("assistant", SESSION_DAY + 1, { usage: usageOf(13) }))
  const cancel = new AbortController()
  const open = fs.promises.open
  let closed = 0
  const patch = t.mock.method(fs.promises, "open", async (path, ...args) => {
    const handle = await open(path, ...args)
    if (path !== file) return handle
    const read = handle.read.bind(handle)
    const close = handle.close.bind(handle)
    handle.read = async (...input) => {
      const data = await read(...input)
      cancel.abort()
      return data
    }
    handle.close = async () => { closed++; return close() }
    return handle
  })
  try { await assert.rejects(snapshot({ signal: cancel.signal }), { name: "AbortError" }) }
  finally { patch.mock.restore() }
  assert.equal(closed, 1)
  assert.equal(options.memo.identity, stamp)
  assert.deepEqual(fs.readFileSync(options.cachePath), previous)
  await matchesFresh(await snapshot())
})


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
    const { snapshot, diagnostics } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "usage-days.json"), now: SESSION_DAY + 3 * 86_400_000 })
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

test("usage counts real Pi turns once across a fork, a nested copy and an appended reply", async t => {
  const root = mkTemp(), cachePath = path.join(root, "cache.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const day = 86_400_000
  const original = [msg("user", SESSION_DAY + 1),
    msg("assistant", SESSION_DAY + 2, { model: "source", usage: usageOf(140, 123, 17) })]
  const first = writeSession(root, "source", [sessionRow(), ...original])
  const branchDay = SESSION_DAY + day
  const next = [msg("user", branchDay + 1),
    msg("assistant", branchDay + 2, { model: "branch", usage: usageOf(25, 20, 5) })]
  const branch = writeSession(root, "branch", [
    { ...sessionRow(branchDay), id: "branch", parentSession: first },
    { type: "model_change", timestamp: new Date(SESSION_DAY).toISOString() },
    ...original, ...next,
  ])
  const cloneDay = SESSION_DAY + 2 * day
  const copy = writeSession(root, "copy", [
    { ...sessionRow(cloneDay), id: "copy", parentSession: branch },
    ...original, ...next,
  ])
  const options = { sessionRoot: root, cachePath, now: cloneDay + 100 }
  for (const warm of [false, true]) {
    const { snapshot, diagnostics } = await scanUsage(options)
    assert.equal(snapshot.summary.totals.tokens, 165)
    assert.equal(snapshot.summary.totals.sessions, 3)
    assert.deepEqual(snapshot.days.map(d => [d.sessions, d.messages.user, d.messages.assistant, d.tokens.total]),
      [[1, 1, 1, 140], [1, 1, 1, 25], [1, 0, 0, 0]])
    assert.deepEqual(snapshot.summary.models.map(m => [m.model, m.tokens]), [["source", 140], ["branch", 25]])
    assert.equal(diagnostics.cacheHitFiles, warm ? 3 : 0)
    assert.equal(diagnostics.errors, 0)
    assert.ok(!fs.readFileSync(cachePath, "utf8").includes(first))
  }
  const reply = [msg("user", cloneDay + 1), msg("assistant", cloneDay + 2, { usage: usageOf(19) })]
  fs.appendFileSync(copy, reply.map(m => JSON.stringify(m) + "\n").join(""))
  const refresh = await scanUsage(options)
  assert.equal(refresh.diagnostics.parsedFiles, 1)
  assert.equal(refresh.snapshot.summary.totals.tokens, 184)
  assert.equal(refresh.snapshot.summary.totals.messagesUser, 3)
  assert.equal(refresh.snapshot.summary.totals.messagesAssistant, 3)
  assert.deepEqual(refresh.snapshot.days.at(-1).tokens, { total: 19, input: 19, output: 0, cacheRead: 0, cacheWrite: 0 })

  // The previous format counted inherited rows again. Never reuse even a
  // correctly stamped record written with that counting rule.
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"))
  cache.v = 4
  fs.writeFileSync(cachePath, JSON.stringify(cache))
  assert.equal((await scanUsage(options)).diagnostics.parsedFiles, 3)
})

test("usage excludes only pre-creation copies, never later work or ordinary backdated records", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const reply = (when, units) => msg("assistant", when, { id: "repeated", usage: usageOf(units) })
  const older = SESSION_DAY - 1000
  const copied = reply(older, 80)
  writeSession(root, "plain", [sessionRow(), copied])
  writeSession(root, "fork", [
    { ...sessionRow(), id: "branch", parentSession: "/unavailable/parent.jsonl" },
    copied,
    // At the creation instant, the stored entry is new even if the model
    // registered an earlier timestamp in the inner message.
    { ...reply(older, 20), timestamp: new Date(SESSION_DAY).toISOString() },
    reply(older, 4),
  ])
  writeSession(root, "unknown-time", [
    { ...sessionRow(), id: "branch2", parentSession: "missing.jsonl" },
    { ...reply(older, 6), timestamp: undefined },
  ])
  const { snapshot } = await scanUsage({ sessionRoot: root, now: SESSION_DAY + 1000 })
  assert.equal(snapshot.summary.totals.tokens, 110)
  assert.equal(snapshot.summary.totals.messagesAssistant, 4)
  assert.equal(snapshot.summary.totals.sessions, 3)
  assert.equal(snapshot.coverage.errors, 0)
  assert.ok(!JSON.stringify(snapshot).includes("unavailable/parent"))
})

test("usage excludes copied turns across midnight and repairs only the affected v5 cache entry", async t => {
  const root = mkTemp(), cachePath = path.join(root, "cache.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const midnight = new Date(2026, 9, 21).getTime()
  const now = midnight - 1
  const turns = [msg("user", now - 2), msg("assistant", now - 1, { usage: usageOf(140) })]
  const source = writeSession(root, "parent", [sessionRow(now - 3), ...turns])
  writeSession(root, "child", [{ ...sessionRow(midnight), id: "child", parentSession: source }, ...turns])
  const options = { sessionRoot: root, cachePath, now, memo: {} }
  const verify = ({ snapshot }) => {
    assert.equal(snapshot.summary.totals.tokens, 140)
    assert.equal(snapshot.summary.totals.messagesUser, 1)
    assert.equal(snapshot.summary.totals.messagesAssistant, 1)
    assert.equal(snapshot.summary.totals.sessions, 1)
    assert.equal(snapshot.coverage.errors, 1)
    assert.equal(snapshot.coverage.truncated, true)
  }
  verify(await scanUsage(options))
  const warm = await scanUsage(options)
  verify(warm)
  assert.equal(warm.diagnostics.cacheHitFiles, 2)

  // Older v5 scans ignored the future header, then counted the copied
  // turns and inferred another session on the parent day.
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"))
  const [key, child] = Object.entries(cache.files).find(([, row]) => row.errors)
  const parent = Object.values(cache.files).find(row => !row.errors)
  cache.files[key] = {
    revision: child.revision, size: child.size, days: parent.days, models: parent.models,
    errors: 1, invalid: 0, discarded: 0, checkedDay: localDayKey(now),
  }
  fs.writeFileSync(cachePath, JSON.stringify(cache))
  const repaired = await scanUsage(options)
  verify(repaired)
  assert.equal(repaired.diagnostics.parsedFiles, 1)
  assert.equal(repaired.diagnostics.cacheHitFiles, 1)
  assert.equal((await scanUsage(options)).diagnostics.cacheHitFiles, 2)
  const next = await scanUsage({ ...options, now: midnight })
  assert.equal(next.diagnostics.parsedFiles, 1)
  assert.equal(next.snapshot.coverage.errors, 0)
  assert.equal(next.snapshot.coverage.truncated, false)
  assert.deepEqual(next.snapshot.days.map(day => [day.date, day.sessions, day.tokens.total]),
    [[localDayKey(now), 1, 140], [localDayKey(midnight), 1, 0]])
})

test("usage trusts only the first session header for a branch boundary", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const midnight = new Date(2026, 9, 21).getTime()
  const now = midnight - 1
  const parentSession = "not-a-readable-source.jsonl"
  const reply = tokens => msg("assistant", now - 10, { usage: usageOf(tokens) })
  writeSession(root, "future", [
    { ...sessionRow(midnight), parentSession }, sessionRow(now), reply(100),
    { ...reply(7), timestamp: new Date(midnight).toISOString() },
  ])
  writeSession(root, "invalid", [
    { ...sessionRow(now), timestamp: "invalid", parentSession },
    { ...sessionRow(now), parentSession }, reply(3),
  ])
  const { snapshot } = await scanUsage({ sessionRoot: root, now })
  assert.equal(snapshot.coverage.errors, 4)
  assert.equal(snapshot.coverage.truncated, true)
  assert.equal(snapshot.summary.totals.tokens, 10)
  assert.equal(snapshot.summary.totals.messagesAssistant, 2)
  assert.equal(snapshot.summary.totals.sessions, 1)
})

test("usage labels keep model identifiers without copying credentials or local model paths into reports or cache", async t => {
  const root = mkTemp(), cachePath = path.join(root, "cache.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const labels = [
    "/private-fixture/models/local.gguf", "C:\\private-fixture\\models\\demo", "~/private-fixture/local",
    "Authorization: Bearer private-fixture", "route?access_token=private-fixture", "api_key=private-fixture",
  ]
  const rows = labels.map(label => msg("assistant", SESSION_DAY, { provider: label, model: label, usage: usageOf(3) }))
  rows.push(msg("assistant", SESSION_DAY, { provider: "local", model: "vendor/demo:latest", usage: usageOf(5) }))
  writeSession(root, "models", [sessionRow(), ...rows])
  const options = { sessionRoot: root, now: SESSION_DAY, cachePath }
  for (const warm of [false, true]) {
    const { snapshot } = await scanUsage(options)
    assert.equal(JSON.stringify(snapshot).includes("private-fixture"), false)
    assert.equal(fs.readFileSync(cachePath, "utf8").includes("private-fixture"), false)
    assert.equal(snapshot.cache.hit, warm)
    assert.deepEqual(snapshot.summary.models, [
      { provider: "unknown", model: "unknown", tokens: labels.length * 3 },
      { provider: "local", model: "vendor/demo:latest", tokens: 5 },
    ])
    assert.equal(snapshot.summary.totals.tokens, labels.length * 3 + 5)
  }
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"))
  const byModel = Object.values(Object.values(cache.files)[0].models)[0]
  byModel[JSON.stringify([labels[0], labels[3]])] = 1
  fs.writeFileSync(cachePath, JSON.stringify(cache))
  const repaired = await scanUsage(options)
  assert.equal(repaired.diagnostics.parsedFiles, 1)
  assert.ok(!JSON.stringify(repaired.snapshot).includes("private-fixture"))
  assert.ok(!fs.readFileSync(cachePath, "utf8").includes("private-fixture"))
})

test("day boundary uses local timezone: same UTC instant lands on different days in Shanghai vs New York; TZ change invalidates cache", async () => {
  const root = mkTemp()
  const oldTz = process.env.TZ
  try {
    writeSession(root, "tz", [sessionRow(Date.UTC(2026, 9, 26, 17, 30, 0)), msg("user", Date.UTC(2026, 9, 26, 17, 30, 0))])
    process.env.TZ = "Asia/Shanghai"
    const sh = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "cache.json"), now: Date.UTC(2026, 9, 27, 12) })
    assert.deepEqual(sh.snapshot.days.map((d) => d.date), ["2026-10-27"], "Shanghai = 10-27 01:30")
    process.env.TZ = "America/New_York"
    const ny = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "cache.json"), now: Date.UTC(2026, 9, 27, 12) })
    assert.deepEqual(ny.snapshot.days.map((d) => d.date), ["2026-10-26"], "New York = 10-26 13:30")
    assert.equal(ny.diagnostics.cacheHit, false, "timezone change invalidates cache and triggers rescan")
  } finally {
    process.env.TZ = oldTz
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("seasonal offset changes preserve local dates while the day window and timezone rules stay current", async t => {
  const tz = process.env.TZ
  t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz })
  process.env.TZ = "America/New_York"
  for (const [transition, before, after] of [
    [Date.UTC(2027, 2, 14, 7), -300, -240],
    [Date.UTC(2027, 10, 7, 6), -240, -300],
  ]) {
    const sessionRoot = mkTemp(), cachePath = path.join(sessionRoot, "days.json")
    t.after(() => fs.rmSync(sessionRoot, { recursive: true, force: true }))
    const options = { sessionRoot, cachePath, memo: {} }
    const summer = Date.UTC(2026, 6, 15, 4, 30)
    const winter = Date.UTC(2027, 0, 15, 4, 30)
    writeSession(sessionRoot, "seasons", [
      sessionRow(summer), msg("user", winter),
      msg("assistant", transition - 29 * 86400000, { usage: usageOf(60) }),
      msg("assistant", transition - 1, { usage: usageOf(5) }),
    ])
    const first = await scanUsage({ ...options, now: transition - 1 })
    assert.deepEqual(first.snapshot.days.slice(0, 2).map(row => row.date), ["2026-07-15", "2027-01-14"])
    assert.equal(first.snapshot.timezone.offsetMinutes, before)
    assert.equal(first.snapshot.summary.totals.tokens, 65)
    for (const memo of [options.memo, {}]) {
      const next = await scanUsage({ ...options, now: transition, memo })
      assert.equal(next.snapshot.timezone.offsetMinutes, after)
      assert.equal(next.diagnostics.cacheHitFiles, process.versions.tz || memo !== options.memo ? 1 : 0)
      assert.deepEqual(next.snapshot.days, first.snapshot.days)
    }
    const tomorrow = await scanUsage({ ...options, now: transition + 86400000 })
    assert.equal(tomorrow.snapshot.summary.totals.tokens, 5)
    assert.equal(tomorrow.diagnostics.parsedFiles, 0)

    const data = JSON.parse(fs.readFileSync(cachePath, "utf8"))
    data.timezone.rules = "earlier-rules"
    fs.writeFileSync(cachePath, JSON.stringify(data))
    const rechecked = await scanUsage({ ...options, now: transition + 86400000 })
    assert.equal(rechecked.diagnostics.parsedFiles, 1)
    assert.deepEqual(rechecked.snapshot.days, first.snapshot.days)
    // A legacy cache lacks a timezone rules version. Its original offset
    // must still match before it can provide even a single day's counts.
    data.timezone = first.snapshot.timezone
    fs.writeFileSync(cachePath, JSON.stringify(data))
    const legacy = { ...options, memo: {} }
    assert.equal((await scanUsage({ ...legacy, now: transition - 1 })).diagnostics.cacheHitFiles, 1)
    assert.equal((await scanUsage({ ...options, memo: {}, now: transition })).diagnostics.parsedFiles, 1)
    // After the repeated hour, Bogotá has New York's offset but no
    // summer transition. July's early UTC entry belongs to a different day.
    if (after === -300) {
      process.env.TZ = "America/Bogota"
      const moved = await scanUsage({ ...options, now: transition + 86400000 })
      assert.equal(moved.snapshot.timezone.offsetMinutes, after)
      assert.equal(moved.diagnostics.parsedFiles, 1)
      assert.equal(moved.snapshot.days[0].date, "2026-07-14")
    }
  }
})

test("model switching and long tail: ignores model_change rows, groups by assistant.model, caps at 8", async () => {
  const root = mkTemp()
  try {
    const rows = [sessionRow()]
    rows.push({ type: "model_change", id: "mc", provider: "stepfun", modelId: "should-be-ignored" })
    for (let i = 0; i < 12; i++) rows.push(msg("assistant", SESSION_DAY + i * 1000, { provider: "p", model: `m${i}`, usage: usageOf((i + 1) * 10) }))
    writeSession(root, "models", rows)
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 86_400_000 })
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 86_400_000 })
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now: SESSION_DAY + 3 * 86_400_000 })
    assert.equal(snapshot.coverage.errors >= 1, true)
    assert.equal(snapshot.summary.totals.sessions, 2, "file without header still counts as 1 session")
    assert.equal(snapshot.summary.totals.tokens, 10)
    const emptyRoot = mkTemp()
    const { snapshot: empty } = await scanUsage({ sessionRoot: emptyRoot, cachePath: path.join(emptyRoot, "c.json"), now: Date.now() })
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
    const first = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(first.diagnostics.cacheHit, false)
    assert.equal(first.snapshot.cache.generatedFrom, "full")
    const second = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(second.diagnostics.cacheHit, true)
    assert.equal(second.diagnostics.cacheHitFiles, 2)
    assert.equal(second.diagnostics.parsedFiles, 0)
    assert.equal(second.snapshot.summary.totals.tokens, 30)
    // Append to a single file -> rescan only that file
    fs.appendFileSync(fileA, JSON.stringify(msg("assistant", SESSION_DAY + 2000, { usage: usageOf(5) })) + "\n")
    const third = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(third.diagnostics.parsedFiles, 1)
    assert.equal(third.diagnostics.cacheHitFiles, 1)
    assert.equal(third.snapshot.summary.totals.tokens, 35)
    // Delete file -> contribution removed
    fs.rmSync(path.join(root, "--proj--", "b.jsonl"))
    const fourth = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
    assert.equal(fourth.snapshot.summary.totals.tokens, 15)
    assert.equal(fourth.snapshot.summary.totals.sessions, 1)
    // Corrupt cache -> full rescan
    fs.writeFileSync(cachePath, "{broken")
    const fifth = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY + 86_400_000 })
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
    const { snapshot } = await scanUsage({ sessionRoot: big, cachePath: path.join(big, "c.json"), now: Date.UTC(2026, 2, 1) })
    assert.equal(snapshot.days.length, sharedTypes.USAGE_DAYS_MAX)
    assert.equal(snapshot.range.hasEarlierDays, true)
    assert.equal(snapshot.coverage.truncated, false)
    assert.equal(shared.validateUsageSnapshot(snapshot).ok, true)
  } finally { fs.rmSync(big, { recursive: true, force: true }) }
})

test("attach and shared contract parity: versions, constants, and empty snapshot validate", async () => {
  assert.equal(usage.USAGE_ACTIVITY_VERSION, sharedTypes.USAGE_ACTIVITY_VERSION)
  assert.equal(usage.USAGE_DAYS_MAX, sharedTypes.USAGE_DAYS_MAX)
  assert.equal(usage.USAGE_MODELS_MAX, sharedTypes.USAGE_MODELS_MAX)
  const empty = usage.usageEmptySnapshot({ deviceId: "dev-1" })
  const v = shared.validateUsageSnapshot(empty)
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.equal(empty.summary.modelsWindowDays, 30)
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "c.json"), now })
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
    const scan = (name) => scanUsage({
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
    const result = await scanUsage(opts)
    assert.equal(result.snapshot.summary.totals.tokens, 110)
    assert.equal(result.snapshot.coverage.truncated, true)
    assert.equal((await scanUsage(opts)).diagnostics.cacheHitFiles, 2)
    const all = await scanUsage({ ...opts, maxFiles: 3 })
    assert.equal(all.snapshot.coverage.truncated, false)
    assert.equal(all.snapshot.summary.totals.tokens, 111)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("a damaged cache entry is recalculated without discarding healthy files", async () => {
  const root = mkTemp()
  try {
    const cachePath = path.join(root, "days.json")
    const scan = () => scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY })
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

test("a UTF-8 BOM on the first line preserves the session start day, even after a cached parse error", async t => {
  const root = mkTemp(), cachePath = path.join(root, "cache.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = SESSION_DAY + 86_400_000
  const options = { sessionRoot: root, cachePath, now }
  const file = writeSession(root, "bom", [
    "\uFEFF" + JSON.stringify(sessionRow(SESSION_DAY)), msg("user", now),
  ])
  const verify = ({ snapshot }) => {
    assert.equal(snapshot.coverage.errors, 0)
    assert.equal(snapshot.coverage.truncated, false)
    assert.deepEqual(snapshot.days.map(d => [d.sessions, d.messages.user]), [[1, 0], [0, 1]])
  }
  verify(await scanUsage(options))
  const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"))
  const entry = Object.values(cached.files)[0]
  // A previous host missed the header and counted the session on the
  // day of the first message. No filesystem change fixes that cache.
  entry.errors = 1
  delete entry.days[localDayKey(SESSION_DAY)]
  entry.days[localDayKey(now)].sessions = 1
  fs.writeFileSync(cachePath, JSON.stringify(cached))
  const fresh = await scanUsage(options)
  assert.equal(fresh.diagnostics.parsedFiles, 1)
  verify(fresh)
  assert.equal((await scanUsage(options)).diagnostics.cacheHitFiles, 1)
  fs.appendFileSync(file, "\uFEFF" + JSON.stringify(msg("user", now)) + "\n")
  const invalid = await scanUsage(options)
  assert.equal(invalid.diagnostics.errors, 1, "a marker inside the stream is still malformed JSON")
  assert.equal(invalid.snapshot.summary.totals.messagesUser, 1)
  assert.equal((await scanUsage(options)).diagnostics.cacheHitFiles, 1)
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
    const { snapshot } = await scanUsage({ sessionRoot: root, cachePath: path.join(root, "days.json"), now: SESSION_DAY })
    assert.equal(snapshot.summary.totals.tokens, 80)
    assert.equal(snapshot.summary.totals.messagesUser, 1)
    assert.equal(snapshot.summary.totals.messagesAssistant, 1)
    assert.equal(snapshot.coverage.errors, 0)
    assert.equal(snapshot.coverage.truncated, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test("an image key split between chunks preserves usage and repairs just the affected cache entry", async t => {
  const root = mkTemp(), cachePath = path.join(root, "cache.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const options = { sessionRoot: root, now: SESSION_DAY, cachePath }
  writeSession(root, "small", [sessionRow(), msg("user", SESSION_DAY)])
  const file = writeSession(root, "image", [sessionRow()])
  const block = Buffer.alloc(64 * 1024, "A")
  const row = JSON.stringify(msg("assistant", SESSION_DAY, {
    usage: usageOf(81), content: [{ type: "text", text: "private" }, { type: "image", data: "@payload" }],
  }))
  const padding = block.length - fs.statSync(file).size - row.indexOf('"data":"') - 3
  const [prefix, suffix] = row.replace("private", "private" + "x".repeat(padding)).split("@payload")
  fs.appendFileSync(file, prefix)
  for (let i = 0; i < 132; i++) fs.appendFileSync(file, block)
  fs.appendFileSync(file, suffix + "\n")
  const verify = ({ snapshot }) => {
    assert.equal(snapshot.summary.totals.tokens, 81)
    assert.equal(snapshot.summary.totals.messagesAssistant, 1)
    assert.equal(snapshot.summary.totals.messagesUser, 1)
    assert.equal(snapshot.coverage.errors, 0)
    assert.equal(snapshot.coverage.truncated, false)
  }
  verify(await scanUsage(options))
  const text = fs.readFileSync(cachePath, "utf8")
  assert.ok(!text.includes("private"))
  const cache = JSON.parse(text)
  const previous = Object.values(cache.files).find(entry => entry.size === fs.statSync(file).size)
  // An older host discarded the whole message as too long. Reuse the
  // healthy file while correcting the stale counters without a log edit.
  Object.assign(previous, { days: {}, models: {}, errors: 1 })
  fs.writeFileSync(cachePath, JSON.stringify(cache))
  const repaired = await scanUsage(options)
  verify(repaired)
  assert.equal(repaired.diagnostics.parsedFiles, 1)
  assert.equal(repaired.diagnostics.cacheHitFiles, 1)
  const again = await scanUsage(options)
  verify(again)
  assert.equal(again.diagnostics.cacheHitFiles, 2)
  // Ordinary text still counts towards the line budget. Cache the
  // partial result without retrying the stable oversized row forever.
  fs.appendFileSync(file, '{"type":"message","message":{"role":"user","content":"')
  for (let i = 0; i < 132; i++) fs.appendFileSync(file, block)
  fs.appendFileSync(file, '"}}\n')
  const oversized = await scanUsage(options)
  assert.equal(oversized.snapshot.summary.totals.tokens, 81)
  assert.equal(oversized.diagnostics.errors, 1)
  assert.equal(oversized.diagnostics.truncated, true)
  assert.equal((await scanUsage(options)).diagnostics.cacheHitFiles, 2)
})

test("an aborted scan closes the open stream and preserves the last complete usage cache", async t => {
  const root = mkTemp(), cachePath = path.join(root, "last.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = writeSession(root, "abort", [sessionRow(), msg("user", SESSION_DAY)])
  await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY })
  const before = fs.readFileSync(cachePath)
  fs.appendFileSync(file, (JSON.stringify(msg("user", SESSION_DAY)) + "\n").repeat(5000))
  const controller = new AbortController()
  const original = fs.promises.open
  let opened = 0, closed = false
  t.mock.method(fs.promises, "open", async (target, options) => {
    const input = await original(target, options)
    if (target === file) {
      opened++
      const read = input.read.bind(input)
      input.read = async (...args) => {
        const result = await read(...args)
        controller.abort()
        return result
      }
      input.once("close", () => { closed = true })
    }
    return input
  })
  await assert.rejects(scanUsage({ sessionRoot: root, cachePath, signal: controller.signal }), { name: "AbortError" })
  assert.equal(opened, 1)
  assert.equal(closed, true)
  assert.deepEqual(fs.readFileSync(cachePath), before)
  await assert.rejects(scanUsage({ sessionRoot: root, cachePath, signal: controller.signal }), { name: "AbortError" })
  assert.equal(opened, 1, "pre-cancelled request never opens a file")
})

function attachFixture(t) {
  const home = mkTemp()
  const agentDir = path.join(home, "agent")
  const cwd = path.join(home, "workspace")
  fs.mkdirSync(cwd)
  const ctl = new AttachController({
    agentDir, deviceId: "usage-host", projects: [cwd],
    env: { PI_CODING_AGENT_DIR: agentDir, HOME: home }, exitHome: home,
    attachFile: path.join(home, "window.json"), writeOut() {}, exit() {}, status: false,
  })
  const frames = []
  connectCatalog(ctl, frames)
  t.after(() => {
    ctl.shutdown()
    fs.rmSync(home, { recursive: true, force: true })
  })
  const refresh = requestId => ctl.handleMessage({ type: "usage_refresh", deviceId: ctl.deviceId, requestId })
  const cancel = (requestId, deviceId = ctl.deviceId) => ctl.handleMessage({ type: "usage_cancel", deviceId, requestId })
  return { ctl, frames, refresh, cancel, cwd, agentDir }
}

test("a viewer condition or malformed cancellation cannot change the computer scan", async t => {
  const { ctl, frames, refresh } = attachFixture(t)
  const request = refresh("running")
  const job = ctl.usageRead
  const ref = { deviceId: ctl.deviceId, ifSnapshotId: "f".repeat(32) }
  ctl.handleMessage({ ...ref, type: "usage_cancel", requestId: "running" })
  assert.equal(ctl.usageRead, job)
  assert.deepEqual([...job.requests], ["running"])
  ctl.handleMessage({ ...ref, type: "usage_refresh", requestId: "bad" })
  assert.equal(ctl.usageRead, job)
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0], { type: "usage_snapshot", requestId: "bad", deviceId: ctl.deviceId, ok: false, code: "bad_args" })
  await request
  assert.equal(frames.length, 2)
  assert.equal(frames[1].requestId, "running")
  assert.ok(frames[1].ok)
})

test("usage refreshes share one scan with cancellation scoped to request, device and socket", async t => {
  const { ctl, frames, refresh, cancel } = attachFixture(t)
  const first = refresh("one")
  const second = refresh("two")
  assert.equal(first, second)
  const read = ctl.usageRead
  cancel("one", "unrelated")
  assert.deepEqual([...read.requests], ["one", "two"])
  cancel("one")
  assert.equal(read.controller.signal.aborted, false)
  await first
  assert.deepEqual(frames.map(x => [x.type, x.requestId, x.ok]), [["usage_snapshot", "two", true]])
  assert.equal(usageSnapshot.is(frames[0].snapshot), true)
  assert.equal(frames[0].snapshot.coverage.truncated, false)
  assert.equal(ctl.usageRead, null)

  const next = refresh("aborted")
  const controller = ctl.usageRead.controller
  cancel("aborted")
  assert.equal(controller.signal.aborted, true)
  await next
  const stale = refresh("stale")
  connectCatalog(ctl, frames)
  await Promise.all([stale, refresh("current")])
  assert.deepEqual(frames.map(x => x.requestId), ["two", "current"])
  assert.equal(ctl.usageRead, null)
})

test("a warm computer refresh still verifies both the active scope and every file, without reopening the aggregate cache", async t => {
  const root = mkTemp(), cachePath = path.join(root, "warm.json"), memo = {}
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = writeSession(root, "one", [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(10) })])
  const options = { sessionRoot: root, cachePath, now: SESSION_DAY, memo }
  const first = await scanUsage(options)
  const open = fs.promises.open
  let cacheReads = 0
  t.mock.method(fs.promises, "open", async (target, flags, mode) => {
    if (target === cachePath) cacheReads++
    return open(target, flags, mode)
  })
  const next = await scanUsage({ ...options, now: SESSION_DAY + 5000 })
  assert.equal(next.snapshot.generatedAt, SESSION_DAY + 5000)
  assert.equal(next.diagnostics.cacheHitFiles, 1)
  assert.equal(next.diagnostics.parsedFiles, 0)
  assert.equal(cacheReads, 0)
  assert.deepEqual(first.snapshot.summary, next.snapshot.summary)
  next.snapshot.days[0].tokens.total = 1234
  assert.equal((await scanUsage(options)).snapshot.days[0].tokens.total, 10)
  const previous = fs.statSync(file)
  const content = fs.readFileSync(file, "utf8").replaceAll(":10", ":20")
  fs.writeFileSync(file, content)
  fs.utimesSync(file, previous.atime, previous.mtime)
  const edited = await scanUsage(options)
  assert.equal(cacheReads, 1)
  assert.equal(edited.diagnostics.parsedFiles, 1)
  assert.equal(edited.snapshot.summary.totals.tokens, 20)
  fs.writeFileSync(cachePath, "{broken")
  assert.equal((await scanUsage(options)).diagnostics.parsedFiles, 1)
  fs.unlinkSync(file)
  assert.equal((await scanUsage(options)).snapshot.summary.totals.sessions, 0)
})

test("small live edits retain bounded counters instead of rewriting the entire cache and restart verifies them from disk", async t => {
  const root = mkTemp(), cachePath = path.join(root, "checkpoint.json"), memo = {}
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const rows = [sessionRow(), msg("user", SESSION_DAY, { content: "session-body-is-not-cached" })]
  for (let i = 0; i < 512; i++) writeSession(root, "small-" + i, rows)
  const options = { sessionRoot: root, cachePath, now: SESSION_DAY, memo }
  const cold = await scanUsage(options)
  assert.equal(cold.snapshot.summary.totals.sessions, 512)
  assert.equal(cold.diagnostics.parsedFiles, 512)
  const first = fs.readFileSync(cachePath)
  assert.equal(first.includes("session-body-is-not-cached"), false)
  if (process.platform !== "win32") assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600)
  for (let i = 0; i < 2; i++) {
    writeSession(root, "small-" + i, [...rows, msg("assistant", SESSION_DAY, { usage: usageOf(100) })])
    const edited = await scanUsage(options)
    assert.equal(edited.diagnostics.parsedFiles, 1)
    assert.equal(edited.diagnostics.cacheHitFiles, 511)
    assert.equal(edited.snapshot.summary.totals.tokens, (i + 1) * 100)
    assert.equal(fs.readFileSync(cachePath).equals(first), true)
    assert.equal(JSON.stringify([...memo.delta]).includes("session-body-is-not-cached"), false)
  }
  const restarted = await scanUsage({ ...options, memo: {} })
  assert.equal(restarted.diagnostics.parsedFiles, 2)
  assert.equal(restarted.diagnostics.cacheHitFiles, 510)
  assert.equal(restarted.snapshot.summary.totals.tokens, 200)
  assert.equal(fs.readFileSync(cachePath).equals(first), false)
  assert.equal((await scanUsage(options)).diagnostics.parsedFiles, 0)
})

test("canceling a cache read or a staged cache write closes handles and leaves the previous document intact", async t => {
  const root = mkTemp(), cachePath = path.join(root, "prior.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const options = { sessionRoot: root, cachePath, now: SESSION_DAY }
  const file = writeSession(root, "one", [sessionRow(), msg("user", SESSION_DAY)])
  await scanUsage(options)
  const bytes = fs.readFileSync(cachePath)
  fs.appendFileSync(file, JSON.stringify(msg("assistant", SESSION_DAY, { usage: usageOf(80) })) + "\n")
  const open = fs.promises.open
  for (const method of ["read", "writeFile"]) {
    const controller = new AbortController()
    let closed = false
    const wrapped = t.mock.method(fs.promises, "open", async (target, flags, mode) => {
      const fd = await open(target, flags, mode)
      if (method === "read" ? target === cachePath : target.startsWith(cachePath + ".")) {
        const perform = fd[method].bind(fd)
        fd[method] = async (...args) => {
          const result = await perform(...args)
          controller.abort()
          return result
        }
        fd.once("close", () => { closed = true })
      }
      return fd
    })
    await assert.rejects(scanUsage({ ...options, signal: controller.signal }), { name: "AbortError" })
    wrapped.mock.restore()
    assert.equal(closed, true)
    assert.equal(fs.readFileSync(cachePath).equals(bytes), true)
    assert.equal(fs.readdirSync(root).some(name => name.endsWith(".tmp")), false)
  }
})

test("a linked cache is neither followed nor replaced", async t => {
  const root = mkTemp(), cachePath = path.join(root, "linked.json")
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const original = path.join(root, "untouched.json")
  writeSession(root, "one", [sessionRow(), msg("user", SESSION_DAY)])
  fs.writeFileSync(original, "{}")
  for (const link of [fs.linkSync, ...(process.platform === "win32" ? [] : [fs.symlinkSync])]) {
    link(original, cachePath)
    const before = fs.lstatSync(cachePath)
    const result = await scanUsage({ sessionRoot: root, cachePath, now: SESSION_DAY })
    assert.equal(result.diagnostics.parsedFiles, 1)
    assert.equal(fs.readFileSync(original, "utf8"), "{}")
    assert.equal(fs.lstatSync(cachePath).ino, before.ino)
    fs.unlinkSync(cachePath)
  }
})

test("usage for live rooms updates only the changed counters and agrees with a fresh full read", async t => {
  const root = mkTemp()
  const profile = path.join(root, "profile")
  const sessionRoot = path.join(profile, "sessions")
  const cachePath = path.join(profile, "usage-days-v5.json")
  const now = Date.now() - 1000
  const prior = now - 86400000
  // Keep one filesystem timestamp throughout, so varying clock
  // precision cannot change which edits are identified by a size hint.
  const time = new Date(Math.floor(prior / 1000) * 1000)
  const entries = Array.from({ length: 512 }, (_, index) => {
    const id = "room-" + index
    const file = writeSession(sessionRoot, id, [
      { ...sessionRow(prior), id, cwd: root },
      msg("user", prior, { id: "ask", content: "Local message" }),
      msg("assistant", prior, { id: "answer", usage: usageOf(2), model: "base" }),
    ])
    fs.utimesSync(file, time, time)
    return { id, file }
  })
  const ctl = new AttachController({
    env: { HOME: root, PI_CODING_AGENT_DIR: profile }, agentDir: profile, projects: [root],
    deviceId: "usage-fixture", attachFile: path.join(root, "window.json"), exitHome: root,
    status: false, launcher: "hidden", writeOut() {}, exit() {},
  })
  t.after(() => { ctl.shutdown(); fs.rmSync(root, { recursive: true, force: true }) })
  const frames = []
  connectCatalog(ctl, frames)
  ctl.onlineRooms = entries.slice(0, 2).map(({ id }) => ({ id, online: true }))
  await ctl.publishLibrary()
  assert.equal(ctl.publishedSessions.size, entries.length)
  const open = fs.promises.open
  let cacheBytes = 0, sessionReads = 0
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    const fd = await open(file, ...args)
    if (file === cachePath) {
      const read = fd.read.bind(fd)
      fd.read = async (...args) => {
        const data = await read(...args)
        cacheBytes += data.bytesRead
        return data
      }
    }
    if (file.endsWith(".jsonl")) sessionReads++
    return fd
  })
  let serial = 0
  const refresh = async () => {
    cacheBytes = sessionReads = 0
    const requestId = "usage_" + ++serial
    await ctl.handleMessage({ type: "usage_refresh", requestId, deviceId: ctl.deviceId })
    const response = frames.find(frame => frame.requestId === requestId)
    assert.equal(response?.ok, true)
    assert.ok(usageSnapshot.is(response.snapshot))
    const { coverage } = response.snapshot
    assert.equal(coverage.truncated, false)
    assert.equal(coverage.cacheHitFiles + coverage.parsedFiles, entries.length)
    return response.snapshot
  }
  const fresh = async actual => {
    const { snapshot } = await scanUsage({ sessionRoot, now: actual.generatedAt, useCache: false })
    assert.deepEqual(actual.summary, snapshot.summary)
    assert.deepEqual(actual.days, snapshot.days)
  }
  const append = (i, tokens) => {
    const file = entries[i].file
    const next = msg("assistant", now, { id: "extra-" + tokens, model: "live", usage: usageOf(tokens) })
    fs.appendFileSync(file, JSON.stringify(next) + "\n")
    fs.utimesSync(file, time, time)
  }
  const cold = await refresh()
  assert.equal(cold.summary.totals.tokens, 1024)
  assert.equal(sessionReads, entries.length)
  const disk = fs.readFileSync(cachePath)
  append(0, 20)
  const first = await refresh()
  assert.equal(first.summary.totals.tokens, 1044)
  assert.equal(first.coverage.parsedFiles, 1)
  assert.ok(cacheBytes > 0 && cacheBytes < 1024)
  assert.equal(sessionReads, 1)
  append(0, 23)
  append(1, 17)
  const both = await refresh()
  assert.equal(both.summary.totals.tokens, 1084)
  assert.equal(both.coverage.parsedFiles, 2)
  assert.ok(cacheBytes > 0 && cacheBytes < 1024)
  assert.equal(sessionReads, 2)
  assert.ok(fs.readFileSync(cachePath).equals(disk))
  await fresh(both)

  // A normal rewrite can reduce the model totals and active dates.
  writeSession(sessionRoot, entries[0].id, [
    { ...sessionRow(now), id: entries[0].id, cwd: root },
    msg("assistant", now, { id: "rewrite", model: "replacement", usage: usageOf(3) }),
  ])
  fs.utimesSync(entries[0].file, time, time)
  const rewritten = await refresh()
  assert.equal(cacheBytes, 0)
  assert.equal(sessionReads, 1)
  await fresh(rewritten)
  append(5, 11)
  append(0, 3)
  const outside = await refresh()
  assert.ok(cacheBytes > 0 && cacheBytes < 1024)
  assert.equal(sessionReads, 2)
  await fresh(outside)
  ctl.onlineRooms = [{ id: entries[6].id, online: true }]
  await ctl.rescanOnce()
  const roomOnly = await refresh()
  assert.equal(cacheBytes, 0)
  assert.equal(sessionReads, 0)
  assert.deepEqual(roomOnly.summary, outside.summary)
  append(6, 13)
  const switched = await refresh()
  assert.ok(cacheBytes > 0 && cacheBytes < 1024)
  await fresh(switched)
  append(6, 14)
  const latest = await refresh()
  assert.equal(cacheBytes, 0)
  assert.equal(sessionReads, 1)
  assert.equal(latest.summary.totals.tokens, switched.summary.totals.tokens + 14)
  const unchanged = await refresh()
  assert.equal(cacheBytes, 0)
  assert.equal(sessionReads, 0)
  assert.deepEqual(unchanged.days, latest.days)

  // Once the ordinary one-minute interval elapses, a complete write
  // checkpoints all previous active updates before a process restart.
  ctl.usageMemo.since = Date.now() - 61000
  append(6, 19)
  const persisted = await refresh()
  assert.equal(cacheBytes, disk.length)
  assert.equal(sessionReads, 1)
  assert.equal(ctl.usageMemo.delta, undefined)
  assert.equal(persisted.summary.totals.tokens, latest.summary.totals.tokens + 19)
  ctl.usageMemo = {}
  const reopened = await refresh()
  assert.equal(reopened.coverage.cacheHitFiles, entries.length)
  assert.deepEqual(reopened.summary, persisted.summary)
  assert.deepEqual(reopened.days, persisted.days)

  // The same active room can move within the next filesystem enumeration.
  // A new session and another activity must both make the next report.
  const id = "000-earlier"
  const file = writeSession(sessionRoot, id, [
    { ...sessionRow(now), id, cwd: root },
    msg("assistant", now, { model: "extra", usage: usageOf(7) }),
  ])
  entries.push({ id, file })
  append(6, 5)
  const beforeInsert = fs.statSync(cachePath).size
  const expanded = await refresh()
  assert.equal(cacheBytes, beforeInsert)
  assert.equal(sessionReads, 2)
  assert.equal(expanded.summary.totals.tokens, reopened.summary.totals.tokens + 12)
  await fresh(expanded)
})

test("usage for a long-running group keeps the regular disk cache when live counters exceed the memory budget", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const memo = {}, cachePath = path.join(root, "days.json")
  let changed
  const day = 86400000
  for (let i = 0; i < 512; i++) {
    const id = "room-" + i
    const rows = [{ ...sessionRow(), id }]
    if (i < 64) {
      for (let n = 0; n < 40; n++) rows.push(msg("assistant", SESSION_DAY - n * day, { usage: usageOf(10), model: "example-" + i + "-" + n }))
    }
    const file = writeSession(root, id, rows)
    if (i === 0) changed = file
  }
  const options = { sessionRoot: root, cachePath, memo, now: SESSION_DAY }
  const before = await scanUsage(options)
  assert.equal(before.snapshot.coverage.truncated, false)
  assert.equal(memo.offsets, undefined)
  fs.appendFileSync(changed, JSON.stringify(msg("assistant", SESSION_DAY, { usage: usageOf(9) })) + "\n")
  const after = await scanUsage(options)
  assert.equal(after.snapshot.coverage.truncated, false)
  assert.equal(after.snapshot.coverage.parsedFiles, 1)
  assert.equal(after.snapshot.coverage.cacheHitFiles, 511)
  assert.equal(after.snapshot.summary.totals.tokens, before.snapshot.summary.totals.tokens + 9)
  assert.equal(memo.offsets, undefined)
})

test("the first large usage scan batches small logs off-thread and closes its reader when the page leaves", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const zone = process.env.TZ
  process.env.TZ = "America/New_York"
  t.after(() => {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })
  // At the same UTC hour, the prior local day in winter and today's
  // date in summer must agree across the worker and main thread.
  const january = Date.UTC(2026, 0, 15, 4, 30)
  const july = Date.UTC(2026, 6, 15, 4, 30)
  const n = 1100
  for (let i = 0; i < n; i++) {
    writeSession(root, "room-" + i, [
      { ...sessionRow(january), id: "room-" + i, ...(i % 2 && { parentSession: "earlier.jsonl" }) },
      ...(i % 2 ? [msg("user", january - 2), msg("assistant", january - 1, { usage: usageOf(140) })] : []),
      msg("user", july, { content: "Local note" }),
      msg("assistant", july, { model: i % 2 ? "half" : "other", usage: usageOf(3) }),
    ])
  }
  writeSession(root, "long", [
    { ...sessionRow(january), id: "long" },
    msg("user", july, { content: "ordinary note ".repeat(2000) }),
    msg("assistant", july, { model: "long", usage: usageOf(11) }),
  ])
  const cachePath = path.join(root, "days.json")
  const options = { sessionRoot: root, cachePath, now: july + 86400000 }
  const stop = new AbortController()
  const post = Worker.prototype.postMessage
  let sent = 0, exited, cancel = true, active = false
  const threads = new Set()
  t.mock.method(Worker.prototype, "postMessage", function(batch, ...args) {
    if (Array.isArray(batch) && batch[0]?.file?.startsWith(root)) {
      assert.ok(batch.length <= 128)
      assert.ok(batch.every(row => row.size <= 16384 && Object.keys(row).sort().join() === "file,size,stamp"))
      sent += batch.length
      threads.add(this.threadId)
      if (!active) {
        active = true
        exited = new Promise((resolve, reject) => {
          const guard = setTimeout(() => reject(new Error("Usage helper did not exit")), 5000)
          this.once("exit", () => { clearTimeout(guard); active = false; resolve() })
        })
      }
      if (cancel) setImmediate(() => stop.abort())
    }
    return post.call(this, batch, ...args)
  })
  await assert.rejects(scanUsage({ ...options, signal: stop.signal }), { name: "AbortError" })
  await exited
  assert.ok(sent > 0 && sent < n)
  assert.equal(fs.existsSync(cachePath), false)
  threads.clear()
  sent = 0
  cancel = false
  const open = fs.promises.open
  const direct = []
  t.mock.method(fs.promises, "open", (name, ...args) => {
    if (name.endsWith(".jsonl")) direct.push(name)
    return open(name, ...args)
  })
  const first = await scanUsage(options)
  await exited
  assert.equal(threads.size, 1)
  const batched = sent
  assert.ok(batched > n / 2)
  assert.equal(batched + direct.length, n + 1)
  assert.ok(direct.includes(path.join(root, "--proj--", "long.jsonl")))
  assert.equal(first.snapshot.coverage.parsedFiles, n + 1)
  assert.equal(first.snapshot.coverage.truncated, false)
  assert.equal(first.snapshot.summary.totals.messagesUser, n + 1)
  assert.equal(first.snapshot.summary.totals.tokens, n * 3 + 11)
  assert.equal(first.snapshot.days[0].tokens.total, 0, "worker skips an inherited prefix too")
  assert.deepEqual(first.snapshot.days.map(day => [day.date, day.sessions, day.messages.user]),
    [["2026-01-14", n + 1, 0], ["2026-07-15", 0, n + 1]])
  const second = await scanUsage(options)
  assert.equal(second.snapshot.coverage.cacheHitFiles, n + 1)
  assert.deepEqual(second.snapshot.summary, first.snapshot.summary)
  assert.deepEqual(second.snapshot.days, first.snapshot.days)
  assert.equal(sent, batched)
})

test("an ordinary same-size rewrite mixed with an append uses only verified prior counters", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const memo = {}, cachePath = path.join(root, "days.json")
  const options = { sessionRoot: root, cachePath, memo, now: SESSION_DAY }
  const rows = [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(10) })]
  const files = Array.from({ length: 512 }, (_, i) => writeSession(root, "room-" + i, rows))
  const at = new Date(SESSION_DAY)
  fs.utimesSync(files[0], at, at)
  const cold = await scanUsage(options)
  assert.equal(cold.snapshot.summary.totals.tokens, 5120)
  const { hints, start, length, models } = memo.offsets
  assert.equal(hints.byteLength + start.byteLength + length.byteLength, files.length * 7)
  assert.ok(Buffer.byteLength(models) <= 32768)
  const previous = fs.readFileSync(files[0], "utf8")
  const updated = previous.replace('"input":10', '"input":20').replace('"totalTokens":10', '"totalTokens":20')
  assert.equal(previous.length, updated.length)
  fs.writeFileSync(files[0], updated)
  fs.utimesSync(files[0], at, at)
  fs.appendFileSync(files[1], JSON.stringify(msg("assistant", SESSION_DAY, { usage: usageOf(7) })) + "\n")
  const edit = await scanUsage(options)
  assert.equal(edit.snapshot.coverage.parsedFiles, 2)
  assert.equal(edit.snapshot.summary.totals.tokens, 5137)
  assert.deepEqual(edit.snapshot.days, (await scanUsage({ ...options, useCache: false })).snapshot.days)

  // One transcript can cause totals to saturate. Its next revision
  // needs an exact rebuild to recover the underlying values.
  writeSession(root, "room-0", [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(Number.MAX_SAFE_INTEGER) })])
  assert.equal((await scanUsage(options)).snapshot.summary.totals.tokens, Number.MAX_SAFE_INTEGER)
  writeSession(root, "room-0", [sessionRow(), msg("assistant", SESSION_DAY, { usage: usageOf(1) })])
  const smaller = await scanUsage(options)
  assert.equal(smaller.snapshot.summary.totals.tokens, 5118)
  assert.deepEqual(smaller.snapshot.summary, (await scanUsage({ ...options, useCache: false })).snapshot.summary)
})

test("four open Pi sessions share one short-lived reader across simultaneous usage requests", async t => {
  const { ctl, frames, agentDir, cwd, refresh, cancel } = attachFixture(t)
  const sessionRoot = path.join(agentDir, "sessions")
  const now = Date.now() - 1000
  const count = 1050
  ctl.onlineRooms = Array.from({ length: 4 }, (_, i) => ({ id: "room-" + i, online: true }))
  for (let i = 0; i < count; i++) writeSession(sessionRoot, "room-" + i, [
    { ...sessionRow(now), id: "room-" + i, cwd },
    msg("assistant", now, { usage: usageOf(5) }),
  ])
  const post = Worker.prototype.postMessage
  const workers = new Set()
  let files = 0
  t.mock.method(Worker.prototype, "postMessage", function(batch, ...args) {
    if (Array.isArray(batch) && batch[0]?.file?.startsWith(sessionRoot)) {
      workers.add(this)
      files += batch.length
    }
    return post.call(this, batch, ...args)
  })
  const first = refresh("home")
  assert.equal(first, refresh("phone"))
  assert.equal(first, refresh("closed"))
  cancel("closed")
  await first
  assert.equal(files, count)
  assert.equal(workers.size, 1)
  assert.equal(ctl.usageRead, null)
  const replies = frames.filter(x => x.type === "usage_snapshot")
  assert.deepEqual(replies.map(x => x.requestId), ["home", "phone"])
  assert.equal(replies[0].snapshot.coverage.parsedFiles, count)
  assert.equal(replies[0].snapshot.summary.totals.tokens, count * 5)
  assert.deepEqual(replies[0].snapshot, replies[1].snapshot)
  await refresh("again")
  assert.equal(frames.at(-1).snapshot.coverage.cacheHitFiles, count)
  assert.equal(workers.size, 1)
  assert.equal(files, count)
})

test("the 400-day window moves back after a recent file is replaced, including from an incremental scan", async t => {
  const root = mkTemp()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const options = { sessionRoot: root, cachePath: path.join(root, "days.json"), now: SESSION_DAY, memo: {} }
  const at = i => SESSION_DAY - i * 86400000
  for (let i = 0; i < 512; i++) writeSession(root, "file-" + i, [sessionRow(at(1 + (i % 400)))])
  // Fix the edit timestamp and vary the length to exercise the indexed
  // path deterministically even on filesystems with coarse clocks.
  const edit = rows => {
    const file = writeSession(root, "file-0", rows)
    fs.utimesSync(file, new Date(SESSION_DAY), new Date(SESSION_DAY))
  }
  edit([sessionRow(at(1))])
  const original = (await scanUsage(options)).snapshot
  assert.equal(original.days.length, 400)
  assert.ok(!original.range.hasEarlierDays)
  assert.equal(original.coverage.truncated, false)
  edit([sessionRow(at(1)), msg("user", at(0))])
  const moved = (await scanUsage(options)).snapshot
  assert.equal(moved.range.hasEarlierDays, true)
  assert.equal(moved.range.firstDay, original.days[1].date)
  assert.equal(moved.summary.totals.messagesUser, 1)
  assert.equal(moved.coverage.parsedFiles, 1)
  const repeated = (await scanUsage(options)).snapshot
  assert.deepEqual(repeated.range, moved.range)
  assert.equal(repeated.coverage.cacheHitFiles, 512)
  assert.equal(repeated.coverage.truncated, false)
  const open = fs.promises.open
  let reads = 0
  t.mock.method(fs.promises, "open", async (file, flags, mode) => {
    if (file === options.cachePath) reads++
    return open(file, flags, mode)
  })
  edit([sessionRow(at(1)), msg("user", at(0)), msg("user", at(0) + 100)])
  const live = (await scanUsage(options)).snapshot
  assert.deepEqual(live.range, moved.range)
  assert.equal(live.summary.totals.messagesUser, 2)
  assert.equal(reads, 0, "the active file already has an in-memory counter")
  edit([sessionRow(at(1))])
  const restored = (await scanUsage(options)).snapshot
  assert.deepEqual(restored.range, original.range)
  assert.deepEqual(restored.days, original.days)
  assert.deepEqual(restored.summary, original.summary)
  assert.equal(restored.coverage.parsedFiles, 1)
})
