// S2 round 5 · notices:
//   1. "A task needs your response" retracts by scope once all notified waits end (answered / canceled / turn stopped);
//   2. pi auto-retry notices use human-readable copy matching transcript errors without exposing raw errorMessage;
//      attempts, success, and failure replace each other.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const host = await import("../ui/src/pi/model/settingsHost.ts")
const settings = await import("../ui/src/pi/settings/model.ts")
const bridge = await import("../ui/src/chat/composer/noticeBridge.ts")
const core = await import("../ui/src/chat/noticeCore.ts")

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const gate = host.notificationGateOf(
  settings.mergeSettingsPrefs(settings.createDefaultSettingsPrefs(), { notifyWaiting: true, notifyOnlyWhenAway: false }),
)
const titlesOf = (state) => [...state.visible, ...state.queue].map((item) => item.title)

describe("waiting notice retraction", () => {
  const step = (ledger, waitingKeys, knownKeys = waitingKeys) => host.waitingNoticeStep(ledger, { ready: true, waitingKeys, knownKeys })
  /** Simulate one useWaitingNotice step: return next ledger and step outcome. */
  const run = (ledger, waitingKeys, knownKeys) => {
    const r = step(ledger, waitingKeys, knownKeys)
    const announced = r.fresh.length > 0 ? host.waitingNoticeAnnounced(r.ledger, r.fresh) : r.ledger
    return { ledger: announced, fresh: r.fresh, retract: r.retract }
  }

  test("waiting notice carries WAITING_NOTICE_SCOPE and retracts once when all notified waits clear", () => {
    assert.equal(host.notificationNoticeOf(gate, "waiting", false).scope, host.WAITING_NOTICE_SCOPE)
    let r = run(null, [])
    r = run(r.ledger, ["dialog:A:1"])
    assert.deepEqual(r.fresh, ["dialog:A:1"])
    assert.equal(r.retract, false)
    r = run(r.ledger, [])
    assert.equal(r.retract, true, "retracts after dialog closes")
    r = run(r.ledger, [])
    assert.equal(r.retract, false, "retracts only once")
  })

  test("keeps notice while another notified wait remains; retracts only after all clear", () => {
    let r = run(null, [])
    r = run(r.ledger, ["dialog:A:1"])
    r = run(r.ledger, ["dialog:A:1", "dialog:B:2"])
    assert.deepEqual(r.fresh, ["dialog:B:2"])
    r = run(r.ledger, ["dialog:B:2"])
    assert.equal(r.retract, false, "B is still waiting")
    r = run(r.ledger, [])
    assert.equal(r.retract, true)
  })

  test("does not retract when nothing was announced (setting off / already open on load)", () => {
    let r = step(null, ["dialog:A:1"])
    r = step(r.ledger, ["dialog:A:1", "dialog:B:2"])
    assert.deepEqual(r.fresh, ["dialog:B:2"], "still detects new wait")
    r = step(r.ledger, [])
    assert.equal(r.retract, false, "never announced, so never retracts")
  })

  test("room switch: while wait still exists in roster/ledger, neither retracts nor re-notifies", () => {
    let r = run(null, [])
    r = run(r.ledger, ["dialog:A:1"])
    r = run(r.ledger, [], ["dialog:A:1"])
    assert.equal(r.retract, false, "still waiting in ledger")
    r = run(r.ledger, ["dialog:A:1"])
    assert.deepEqual(r.fresh, [], "does not re-notify same wait")
    assert.equal(r.retract, false)
  })

  test("notice stack retraction removes only waiting cards and keeps turn completion card", () => {
    const waiting = host.notificationNoticeOf(gate, "waiting", false)
    const done = host.notificationNoticeOf(
      host.notificationGateOf(settings.mergeSettingsPrefs(settings.createDefaultSettingsPrefs(), { notifyComplete: true, notifyOnlyWhenAway: false })),
      "done",
      false,
    )
    let state = core.pushNotice(core.emptyNotices(), done, 0)
    state = core.pushNotice(state, waiting, 10)
    state = core.pushNotice(state, waiting, 20)
    assert.deepEqual(titlesOf(state).sort(), ["A task needs your response", "Task complete"].sort())
    state = core.retractNoticeScope(state, host.WAITING_NOTICE_SCOPE, 30)
    assert.deepEqual(titlesOf(state), ["Task complete"])
  })

  test("wiring: useWaitingNotice updates ledger before retracting and marks announced only when shown", () => {
    const hook = code(read("pi/hooks/useCompletionNotice.ts"))
    assert.match(hook, /retractNoticeScope: \(scope: string\) => void/)
    assert.match(
      hook,
      /ledgerRef\.current = step\.ledger\s*if \(step\.retract\) retractNoticeScope\(WAITING_NOTICE_SCOPE\)\s*if \(!enabled \|\| step\.fresh\.length === 0\) return/,
    )
    assert.match(hook, /if \(notice\) pushNotice\(notice\)/)
    assert.match(hook, /if \(notice \|\| systemVisible\) \{\s*ledgerRef\.current = waitingNoticeAnnounced\(ledgerRef\.current, step\.fresh\)\s*\}/)
    assert.match(hook, /\}, \[waitingKeys, knownKeys, ready, away, enabled, gate, pushNotice, retractNoticeScope\]\)/)
    assert.match(read("relay/useRelay.ts"), /retractNoticeScope: noticeStack\.retract,/)
  })
})

describe("auto-retry notices", () => {
  const OVERLOADED = '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'

  test("reason reuses transcript error classification with status code and hides raw text", () => {
    assert.equal(bridge.autoRetryReasonOf(OVERLOADED), "Model provider is busy (529)")
    assert.equal(bridge.autoRetryReasonOf("429 status code (no body)"), "Too many requests (429)")
    assert.equal(bridge.autoRetryReasonOf("Connection error."), "Network connection interrupted")
    assert.equal(bridge.autoRetryReasonOf("fetch failed"), "Network connection interrupted")
    assert.equal(bridge.autoRetryReasonOf("Request timed out."), "Request timed out")
    assert.equal(bridge.autoRetryReasonOf("Something odd happened"), "Model service error")
    assert.equal(bridge.autoRetryReasonOf('{"weird":true}'), "Model service error")
    assert.equal(bridge.autoRetryReasonOf(undefined), "Model service error")
  })

  test("an explicit proxy denial cannot imply lost model access or a pending retry", () => {
    for (const raw of [
      "fetch failed (Proxy response (403) !== 200 when HTTP Tunneling)",
      "CONNECT tunnel failed, response 403",
    ]) {
      assert.equal(bridge.isRetryableTurnError(raw), false);
      assert.equal(bridge.autoRetryReasonOf(raw), "The proxy denied the model connection (403)");
    }
    assert.equal(bridge.autoRetryReasonOf("403 access denied"), "You don't have permission to use this model (403)");
    assert.equal(bridge.autoRetryReasonOf("constructor"), "Model service error");
    assert.equal(bridge.autoRetryReasonOf("toString"), "Model service error");
    assert.equal(bridge.isRetryableTurnError("fetch failed: Proxy response (502) !== 200"), true);
    assert.equal(bridge.isRetryableTurnError("429: insufficient_quota"), false);
  });

  test("start notice includes reason and attempt count; bare retry stays on progress channel", () => {
    const start = bridge.autoRetryStartNotice({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: OVERLOADED })
    assert.deepEqual(start, { text: "Model provider is busy (529), retrying (1/3)", tone: "warn", scope: bridge.AUTO_RETRY_NOTICE_SCOPE })
    assert.equal(bridge.autoRetryStartNotice({ attempt: 2, errorMessage: "fetch failed" }).text, "Network connection interrupted, retrying", "omits incomplete counts")
    assert.equal(bridge.autoRetryStartNotice({ attempt: "x", maxAttempts: 3, errorMessage: "fetch failed" }).text, "Network connection interrupted, retrying")
    const bare = bridge.autoRetryStartNotice({ attempt: 1, maxAttempts: 3 })
    assert.deepEqual(bare, { text: "Retrying", tone: "warn", codes: ["progress"] })
    assert.equal(bridge.noticeChannel(bare.codes), "progress")
    for (const notice of [start, bridge.autoRetryStartNotice({ errorMessage: "Something odd happened" })]) {
      assert.doesNotMatch(notice.text, /[{}"]|overloaded|Something/, "raw payload stays out of notice")
    }
  })

  test("end notice covers success, cancelled, and failure with attempt count and reason", () => {
    assert.deepEqual(bridge.autoRetryEndNotice({ success: true, attempt: 2 }), { text: "Retry succeeded", tone: "warn", scope: bridge.AUTO_RETRY_NOTICE_SCOPE })
    for (const finalError of ["Retry cancelled", "Retry canceled.", "retry was cancelled"]) {
      assert.deepEqual(bridge.autoRetryEndNotice({ success: false, attempt: 1, finalError }), { text: "Stopped retrying", tone: "warn", scope: bridge.AUTO_RETRY_NOTICE_SCOPE }, finalError)
    }
    assert.deepEqual(bridge.autoRetryEndNotice({ success: false, attempt: 3, finalError: OVERLOADED }), {
      text: "Failed after 3 retries: Model provider is busy (529)",
      tone: "bad",
      scope: bridge.AUTO_RETRY_NOTICE_SCOPE,
    })
    assert.equal(bridge.autoRetryEndNotice({ success: false, finalError: "Something odd happened" }).text, "Automatic retry failed: Model service error")
    assert.equal(bridge.autoRetryEndNotice({ success: false, attempt: 2 }).text, "Failed after 2 retries")
  })

  test("stack replacement keeps only the latest retry attempt / outcome notice", () => {
    const push = (state, notice, now) => core.pushNotice(state, bridge.legacyNoticeInput(notice, false), now)
    let state = push(core.emptyNotices(), bridge.autoRetryStartNotice({ attempt: 1, maxAttempts: 3, errorMessage: OVERLOADED }), 0)
    state = push(state, bridge.autoRetryStartNotice({ attempt: 2, maxAttempts: 3, errorMessage: OVERLOADED }), 10)
    assert.deepEqual(titlesOf(state), ["Model provider is busy (529), retrying (2/3)"])
    state = push(state, bridge.autoRetryEndNotice({ success: false, attempt: 3, finalError: OVERLOADED }), 20)
    assert.deepEqual(titlesOf(state), ["Failed after 3 retries: Model provider is busy (529)"])
    assert.equal(state.visible[0].level, "error")
    state = push(core.emptyNotices(), bridge.autoRetryStartNotice({ attempt: 1, maxAttempts: 3, errorMessage: OVERLOADED }), 0)
    state = push(state, bridge.autoRetryEndNotice({ success: true, attempt: 1 }), 10)
    assert.deepEqual(titlesOf(state), ["Retry succeeded"])
  })

  test("autoRetryStateOf, autoRetryActivityText, and isRetryableTurnError classify cleanly without countdown", () => {
    const state = bridge.autoRetryStateOf({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4200, errorMessage: OVERLOADED }, 1000)
    assert.deepEqual(state, { attempt: 2, maxAttempts: 3, retryAt: 5200, reason: "Model provider is busy (529)" })
    assert.equal(bridge.autoRetryActivityText(state), "Retrying (2/3) · Model provider is busy (529)")
    assert.equal(bridge.autoRetryActivityText(bridge.autoRetryStateOf({ attempt: 1, maxAttempts: 3, delayMs: 0 }, 0)), "Retrying (1/3)…")
    assert.equal(bridge.autoRetryActivityText(bridge.autoRetryStateOf({ delayMs: 3000, errorMessage: "fetch failed" }, 0)), "Retrying · Network connection interrupted")
    assert.equal(bridge.autoRetryActivityText(bridge.autoRetryStateOf({}, 0)), "Retrying…")
    assert.doesNotMatch(bridge.autoRetryActivityText(state), /overloaded_error|\d+s\b/i)
    assert.equal(bridge.isRetryableTurnError("Connection error."), true)
    assert.equal(bridge.isRetryableTurnError("429 status code"), true)
    assert.equal(bridge.isRetryableTurnError(OVERLOADED), true)
    assert.equal(bridge.isRetryableTurnError("Request timed out."), true)
    assert.equal(bridge.isRetryableTurnError("insufficient_quota"), false)
    assert.equal(bridge.isRetryableTurnError("401 invalid_api_key"), false)
    assert.equal(bridge.isRetryableTurnError("maximum context length"), false)
    assert.equal(bridge.isRetryableTurnError(""), false)
  })

  test("wiring: useRelay surfaces auto_retry inline via noticeBridge state without top toast notices", () => {
    const relay = code(read("relay/useRelay.ts"))
    assert.match(relay, /import \{[^}]*\bautoRetryActivityText\b[^}]*\bautoRetryStateOf\b[^}]*\} from "@\/chat\/composer\/noticeBridge"/)
    assert.match(relay, /case "auto_retry_start":[\s\S]{0,400}?setAutoRetry\(autoRetryStateOf\(event\)\)\s*setActivity\(autoRetryActivityText\(autoRetryStateOf\(event\)\)\)\s*break/)
    assert.match(relay, /case "auto_retry_end":[\s\S]{0,200}?clearRetryFallback\(false\)\s*setActivity\(event\.success \? t\("Outputting"\) : ""\)\s*break/)
    const at = relay.indexOf('case "auto_retry_start":')
    const retry = relay.slice(at, relay.indexOf("case ", relay.indexOf('case "auto_retry_end":') + 1))
    assert.doesNotMatch(retry, /setNotice\(/, "auto-retry stays inline and must not push top toast banners")
    assert.doesNotMatch(retry, /event\.errorMessage|event\.finalError/, "raw error text goes straight to noticeBridge")
  })
})
