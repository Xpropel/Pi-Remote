// S2 round 6 · notices:
//   1. N9 return validation: queued notices (especially displaced ones) must still be valid before showing —
//      discard if older than their ttl (2x for error) or if their originating context (room:<id>) was retracted;
//   2. Compaction errors use human-readable copy matching turn errors without exposing raw errorMessage;
//      session_compact_failed no longer raises a duplicate notice;
//   3. Gallery LiveRoute notice stack matches useRelay (retract, actions, Esc, clear).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const core = await import("../ui/src/chat/noticeCore.ts")
const bridge = await import("../ui/src/chat/composer/noticeBridge.ts")
const host = await import("../ui/src/pi/model/settingsHost.ts")
const settings = await import("../ui/src/pi/settings/model.ts")

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const ids = (items) => items.map((item) => item.id)
const titles = (items) => items.map((item) => item.title)

const gate = host.notificationGateOf(
  settings.mergeSettingsPrefs(settings.createDefaultSettingsPrefs(), { notifyWaiting: true, notifyOnlyWhenAway: false }),
)
const waiting = host.notificationNoticeOf(gate, "waiting", false)
const switched = bridge.legacyNoticeInput({ text: "Switched to “s2”", tone: "warn", context: "room:r2" }, false)
const sticky = { id: "s", level: "warning", title: "Session storage limit reached", sticky: true }

describe("N9 return validation", () => {
  test("repro: 'Switched to' displaced by waiting notice expires before waiting retracts and does not reappear", () => {
    let state = core.pushNotice(core.emptyNotices(), switched, 0)
    state = core.pushNotice(state, waiting, 2_600)
    assert.deepEqual(titles(state.visible), ["A task needs your response"])
    assert.deepEqual(titles(state.queue), ["Switched to “s2”"], "stays at head of queue while still fresh")
    const retracted = core.retractNoticeScope(state, host.WAITING_NOTICE_SCOPE, 9_000)
    assert.deepEqual(retracted.visible, [], "does not bring back stale switch notice after waiting retracts")
    assert.deepEqual(retracted.queue, [])
    const expired = core.tickNotices(state, 2_600 + 8_000)
    assert.deepEqual(expired.visible, [], "same when waiting notice expires on its own")
    assert.deepEqual(expired.queue, [])
  })

  test("short interruption (within ttl) restores the displaced notice with a fresh ttl (N7 preserved)", () => {
    let state = core.pushNotice(core.emptyNotices(), switched, 0)
    state = core.pushNotice(state, waiting, 1_000)
    state = core.retractNoticeScope(state, host.WAITING_NOTICE_SCOPE, 3_000)
    assert.deepEqual(titles(state.visible), ["Switched to “s2”"])
    assert.equal(state.visible[0].expiresAt, 3_000 + 8_000)
  })

  test("noticeStaleAt: pushedAt + ttl; 2x for error; 60s with actions; sticky never expires", () => {
    const at = (level, extra = {}) => core.noticeStaleAt({ level, actions: [], sticky: false, pushedAt: 1_000, ...extra })
    const retry = [{ id: "retry", label: "Retry" }]
    assert.equal(at("info"), 6_000)
    assert.equal(at("success"), 5_000)
    assert.equal(at("warning"), 9_000)
    assert.equal(at("error"), 25_000, "error displaced by warning can still return (R4)")
    assert.equal(at("warning", { actions: retry }), 61_000)
    assert.equal(at("error", { actions: retry }), 121_000)
    assert.equal(at("error", { sticky: true }), null)
  })

  test("R4 preserved: error displaced by warning returns unless interrupted past 24s", () => {
    let state = core.pushNotice(core.emptyNotices(), { id: "e", level: "error", title: "Turn error" }, 0)
    state = core.pushNotice(state, { id: "w", level: "warning", title: "A session already exists in this directory; switched to it" }, 5_000)
    assert.deepEqual(ids(core.tickNotices(state, 13_000).visible), ["e"])
    let held = core.pushNotice(core.emptyNotices(), { id: "e", level: "error", title: "Turn error" }, 0)
    held = core.pushNotice(held, { id: "w", level: "warning", title: "A task needs your response" }, 5_000)
    held = core.pauseNotice(held, "w", "hover", 6_000)
    held = core.resumeNotice(held, "w", "hover", 30_000)
    held = core.tickNotices(held, 30_000 + 7_000)
    assert.deepEqual(held.visible, [], "old error is stale after hovering warning for too long")
    assert.deepEqual(held.queue, [])
  })

  test("stale queued cards behind sticky notice clear on time; displaced sticky notice returns", () => {
    let state = core.pushNotice(core.emptyNotices(), sticky, 0)
    state = core.pushNotice(state, { id: "i", level: "info", title: "Copied" }, 1_000)
    assert.equal(state.queue.length, 1)
    state = core.tickNotices(state, 6_000)
    assert.deepEqual(state.queue, [])
    assert.deepEqual(ids(state.visible), ["s"])

    let evicted = core.pushNotice(core.emptyNotices(), sticky, 0)
    evicted = core.pushNotice(evicted, { id: "e", level: "error", title: "Send failed" }, 600_000)
    assert.deepEqual(ids(evicted.queue), ["s"])
    evicted = core.tickNotices(evicted, 600_000 + 12_000)
    assert.deepEqual(ids(evicted.visible), ["s"])
  })

  test("dedupe merge (N3) refreshes pushedAt", () => {
    let state = core.pushNotice(core.emptyNotices(), sticky, 0)
    state = core.pushNotice(state, { level: "info", title: "Copied", dedupeKey: "copy" }, 1_000)
    state = core.pushNotice(state, { level: "info", title: "Copied", dedupeKey: "copy" }, 5_000)
    state = core.tickNotices(state, 7_000)
    assert.equal(state.queue.length, 1)
    assert.equal(state.queue[0].count, 2)
    assert.equal(core.tickNotices(state, 10_000).queue.length, 0)
  })

  test("caller-supplied createdAt is ignored in favor of reducer pushedAt", () => {
    let state = core.pushNotice(core.emptyNotices(), sticky, 0)
    state = core.pushNotice(state, { id: "i", level: "info", title: "Old timestamp", createdAt: -1_000_000 }, 1_000)
    assert.equal(state.queue[0].pushedAt, 1_000)
    assert.equal(core.tickNotices(state, 5_000).queue.length, 1)
  })

  test("hidden page freezes visible notice (R4), while long-frozen stale notice is discarded when displaced", () => {
    let state = core.pushNotice(core.emptyNotices(), { id: "e", level: "error", title: "Turn error" }, 0)
    state = core.setNoticesHidden(state, true, 1_000)
    assert.equal(core.tickNotices(state, 600_000).visible.length, 1, "does not expire in background")
    state = core.pushNotice(state, { id: "w", level: "warning", title: "A task needs your response" }, 600_000)
    assert.deepEqual(ids(state.visible), ["w"])
    assert.deepEqual(state.queue, [])
  })

  test("context retraction drops queued notices for that context without removing visible ones or deduping siblings", () => {
    let state = core.pushNotice(core.emptyNotices(), { id: "done", level: "success", title: "Task complete", context: "room:A" }, 0)
    state = core.pushNotice(state, { id: "w", level: "warning", title: "A task needs your response", scope: host.WAITING_NOTICE_SCOPE }, 1_000)
    assert.deepEqual(ids(state.queue), ["done"])
    state = core.retractNoticeScope(state, "room:A", 2_000)
    assert.deepEqual(state.queue, [], "leaving A drops queued completion notice for A")
    assert.deepEqual(ids(state.visible), ["w"])

    const shown = core.retractNoticeScope(core.pushNotice(core.emptyNotices(), switched, 0), "room:r2", 1_000)
    assert.deepEqual(titles(shown.visible), ["Switched to “s2”"], "visible notice finishes displaying")

    let both = core.pushNotice(core.emptyNotices(), { id: "x", level: "warning", title: "x", context: "room:A" }, 0)
    both = core.pushNotice(both, { id: "y", level: "warning", title: "y", context: "room:A" }, 100)
    assert.deepEqual(ids(both.visible), ["y"])
    assert.deepEqual(ids(both.queue), ["x"])
  })

  test("store timer tracks queued noticeStaleAt and reschedules early ticks", () => {
    const store = code(read("chat/composer/noticeStore.ts"))
    assert.match(store, /\.\.\.state\.queue\.map\(noticeStaleAt\)/)
    assert.match(store, /dispatch\(\{ type: "tick", now: Date\.now\(\) \}\)\s*scheduleTick\(\)/)
  })
})

describe("context tagging", () => {
  test("legacy setNotice context passes through verbatim when supplied", () => {
    assert.equal(switched.context, "room:r2")
    assert.equal(switched.level, "warning")
    assert.equal("context" in bridge.legacyNoticeInput({ text: "Copied", tone: "warn" }, false), false)
  })

  test("useRelay tags both 'Switched to' notices with room:<id> and retracts on clearRoom", () => {
    const relay = code(read("relay/useRelay.ts"))
    assert.match(relay, /type Notice = \{ text: string; tone: "warn" \| "bad"; codes\?: NoticeCode\[\]; scope\?: string; context\?: string \} \| null/)
    assert.match(relay, /setNotice\(\{ text: tpl`Switched to “\$\{roomTitle\(picked\.room\)\}”`, tone: "warn", context: `room:\$\{picked\.room\.id\}` \}\)/)
    assert.match(relay, /setNotice\(\{ text: tpl`Switched to “\$\{roomTitle\(switched\)\}”`, tone: "warn", context: `room:\$\{switched\.id\}` \}\)/)
    assert.match(relay, /if \(roomRef\.current\) retractNoticeStack\(`room:\$\{roomRef\.current\}`\)/)
    assert.match(relay, /pushNotice\(legacyNoticeInput\(next, linkDown\)\)/)
  })

  test("turn outcome notices carry room:<roomId>; waiting reminders are global", () => {
    const hook = code(read("pi/hooks/useCompletionNotice.ts"))
    assert.match(hook, /pushNotice\(\{ \.\.\.notice, context: `room:\$\{signal\.roomId\}` \}\)/)
    assert.match(hook, /pushNotice\(notice\)/)
    assert.match(read("pi/model/settingsHost.ts"), /context\?: string/)
  })
})

describe("compaction error notices", () => {
  const say = bridge.compactionErrorNotice

  test("model service errors reuse turn error classification without leaking raw payloads", () => {
    const busy = say('Compaction failed: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')
    assert.equal(busy.tone, "bad")
    assert.match(busy.text, /^Context compaction failed: /)
    assert.match(busy.text, /\(529\)$/)
    assert.doesNotMatch(busy.text, /overloaded|\{|Compaction/)
    const auto = say("Auto-compaction failed: 401 Unauthorized")
    assert.match(auto.text, /^Context compaction failed: .+\(401\)$/)
    assert.doesNotMatch(auto.text, /Unauthorized|Auto-compaction/)
  })

  test("known pi compaction outcomes map to dedicated messages", () => {
    assert.deepEqual(say("Already compacted"), { text: "Context was just compacted; nothing new to compact", tone: "warn" })
    assert.deepEqual(say("Nothing to compact (session too small)"), { text: "Session is still short; no compaction needed", tone: "warn" })
    assert.deepEqual(say("Compaction cancelled"), { text: "Context compaction aborted", tone: "warn" })
    assert.deepEqual(say("Context overflow recovery failed after one compact-and-retry attempt."), {
      text: "Context still exceeds the model's limit after compaction. Try a model with a larger context window",
      tone: "bad",
    })
  })

  test("unrecognized or non-string errors fall back to 'Context compaction failed'", () => {
    assert.deepEqual(say("Compaction failed: something odd happened"), { text: "Context compaction failed", tone: "bad" })
    assert.deepEqual(say(undefined), { text: "Context compaction failed", tone: "bad" })
    assert.deepEqual(say({ message: "x" }), { text: "Context compaction failed", tone: "bad" })
  })

  test("useRelay routes compaction_end errors via compactionErrorNotice and silences session_compact_failed", () => {
    const relay = code(read("relay/useRelay.ts"))
    assert.match(relay, /else if \(event\.errorMessage\) setNotice\(compactionErrorNotice\(event\.errorMessage\)\)/)
    assert.match(relay, /case "session_compact_failed":\s*break/)
    assert.doesNotMatch(relay, /Compaction failed: \$\{/)
  })
})

describe("gallery LiveRoute notice stack wiring", () => {
  const live = code(read("pi/dev/LiveRoute.tsx"))

  test("matches useRelay notice stack API and uses the real store", () => {
    for (const [field, store] of [
      ["pushNotice", "push"],
      ["dismissNotice", "dismiss"],
      ["dismissTopNotice", "dismissTop"],
      ["pauseNotice", "pause"],
      ["resumeNotice", "resume"],
      ["runNoticeAction", "runAction"],
      ["clearNotices", "clear"],
      ["retractNoticeScope", "retract"],
    ]) {
      assert.match(live, new RegExp(`${field}: noticeStore\\.${store},`), field)
    }
    const relay = code(read("relay/useRelay.ts"))
    for (const field of ["dismissTopNotice", "runNoticeAction", "clearNotices", "retractNoticeScope"]) {
      assert.match(relay, new RegExp(`\\b${field}\\b`), `useRelay also exposes ${field}`)
    }
  })

  test("notify=waiting-stop opens prompt then closes after 3s to exercise scope retraction", () => {
    assert.match(live, /kind === "waiting-stop" \? kind : null/)
    assert.match(live, /const waits = notify === "waiting" \|\| notify === "waiting-stop"/)
    assert.match(live, /notify === "waiting-stop" \? window\.setTimeout\(\(\) => setWaitingEvent\(false\), 3600\) : undefined/)
  })
})
