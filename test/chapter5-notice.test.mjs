// Chapter 5 Notice V2 (M1-M8) pure reducer tests: single slot, queue cap 5, merge by key,
// P7 B2e (decision 17): removed NoticeStack.tsx source test; noticeCore/noticeBridge/noticeStore behavior tests remain.
// Error preemption, warning actions, hover/focus pause, dismissal, and slot admission.
// No browser or React; Node >=22.18 strips TS types and imports .ts directly.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  NOTICE_QUEUE_LIMIT,
  NOTICE_MAX_VISIBLE,
  NOTICE_MAX_VISIBLE_MOBILE,
  NOTICE_MAX_ACTIONS,
  NOTICE_WARNING_ACTION_TTL_MS,
  announcementFor,
  clearNotices,
  dismissNotice,
  dismissTopNotice,
  emptyNotices,
  noticeActionCloses,
  noticeDedupeKey,
  noticeEntersSlot,
  noticeReducer,
  noticeTtlMs,
  pauseNotice,
  pushNotice,
  resumeNotice,
  retractNoticeScope,
  setNoticeMaxVisible,
  setNoticesHidden,
  tickNotices,
} from "../ui/src/chat/noticeCore.ts"
import { legacyNoticeInput, NOTICE_LINK_DOWN_SCOPE, noticeChannel, noticeLevelForTone } from "../ui/src/chat/composer/noticeBridge.ts"

const ids = (rows) => rows.map((row) => row.id)

function add(state, id, level, now = 0, extra = {}) {
  return pushNotice(state, { id, level, title: id, ...extra }, now)
}

test("V2 defaults: 1 visible card (desktop & mobile), queue cap 5", () => {
  assert.equal(NOTICE_MAX_VISIBLE, 1)
  assert.equal(NOTICE_MAX_VISIBLE_MOBILE, 1)
  assert.equal(NOTICE_QUEUE_LIMIT, 5)
  const state = emptyNotices()
  assert.equal(state.maxVisible, 1)
  assert.deepEqual(state.visible, [])
  assert.deepEqual(state.queue, [])
})

test("single slot: warning preempts info, error preempts warning, backfill follows error > warning > info/success", () => {
  let state = emptyNotices()
  state = add(state, "i1", "info", 0)
  state = add(state, "s1", "success", 1)
  state = add(state, "w1", "warning", 2)
  assert.deepEqual(ids(state.visible), ["w1"], "warning preempts info/success")

  state = add(state, "e1", "error", 3)
  assert.deepEqual(ids(state.visible), ["e1"], "error preempts warning")
  assert.deepEqual(ids(state.queue), ["w1", "i1", "s1"], "only 1 visible; queue ordered by priority")

  state = dismissNotice(state, "e1", 4)
  assert.deepEqual(ids(state.visible), ["w1"], "warning backfills after error dismissed")
  assert.equal(state.visible[0].expiresAt, 8004, "backfill resets full ttl")

  state = dismissNotice(state, "w1", 5)
  assert.deepEqual(ids(state.visible), ["i1"])
  assert.deepEqual(ids(state.queue), ["s1"])
})

test("M4 merge: same dedupeKey reuses card, takes latest text, increments count, resets ttl while visible", () => {
  let state = emptyNotices()
  state = add(state, "a", "warning", 0, { title: "Attachment too large", body: "First", dedupeKey: "attach.limit" })
  state = add(state, "b", "warning", 1000, { title: "Attachment over limit", body: "Second", dedupeKey: "attach.limit" })

  assert.equal(state.visible.length, 1, "same key does not add another card")
  const merged = state.visible[0]
  assert.equal(merged.id, "a", "keeps original id")
  assert.equal(merged.count, 2)
  assert.equal(merged.title, "Attachment over limit")
  assert.equal(merged.body, "Second")
  assert.equal(merged.expiresAt, 9000, "warning 8s resets from merge time")
  assert.equal(tickNotices(state, 8999).visible.length, 1)
  assert.equal(tickNotices(state, 9000).visible.length, 0)

  const plain = add(emptyNotices(), "p1", "info", 0, { title: "Same copy" })
  const sameText = add(plain, "p2", "info", 10, { title: "Same copy" })
  assert.equal(sameText.visible.length, 1)
  assert.equal(sameText.queue.length, 1, "never merges by text without dedupeKey")
})

test("M4 merge: queued item with same key merges in place", () => {
  let state = emptyNotices()
  state = add(state, "visible", "warning", 0)
  state = add(state, "q", "info", 1, { title: "Old", dedupeKey: "outbox.pause" })
  state = add(state, "q2", "info", 2, { title: "New", dedupeKey: "outbox.pause" })

  assert.deepEqual(ids(state.visible), ["visible"])
  assert.deepEqual(ids(state.queue), ["q"])
  assert.equal(state.queue[0].count, 2)
  assert.equal(state.queue[0].title, "New")
})

test("M3 error preemption: non-error shown <50% ttl requeues; >50% drops", () => {
  let early = add(emptyNotices(), "i", "info", 0)
  early = add(early, "e", "error", 1000)
  assert.deepEqual(ids(early.visible), ["e"])
  assert.deepEqual(ids(early.queue), ["i"], "shown 1s (<2.5s) requeues at front")

  let late = add(emptyNotices(), "i", "info", 0)
  late = add(late, "e", "error", 4000)
  assert.deepEqual(ids(late.visible), ["e"])
  assert.deepEqual(ids(late.queue), [], "shown 4s (>2.5s) drops")

  let warning = add(emptyNotices(), "w", "warning", 0)
  warning = add(warning, "e", "error", 7000)
  assert.deepEqual(ids(warning.queue), ["w"], "preempted warning always requeues")

  let errors = add(emptyNotices(), "e1", "error", 0)
  errors = add(errors, "e2", "error", 1)
  assert.deepEqual(ids(errors.visible), ["e2"], "R4: newer error shows first")
  assert.deepEqual(ids(errors.queue), ["e1"], "older error requeues at front")
})

test("M5 scope replacement: replaces visible/queued items in same scope only", () => {
  let state = emptyNotices()
  state = add(state, "down", "warning", 0, { title: "Connection lost", scope: "connection" })
  state = add(state, "up", "success", 2, { title: "Reconnected", scope: "connection" })
  assert.deepEqual(ids(state.visible), ["up"], "recovery replaces disconnect warning")

  let queued = emptyNotices()
  queued = add(queued, "visible", "warning", 0)
  queued = add(queued, "old", "info", 1, { scope: "connection" })
  queued = add(queued, "new", "success", 2, { scope: "connection" })
  assert.deepEqual(ids(queued.visible), ["visible"], "visible card in other scope untouched")
  assert.deepEqual(ids(queued.queue), ["new"], "old queued item in same scope removed")
})

test("M2 queue cap 5: evicts oldest info/success, then warning, then error", () => {
  let state = add(emptyNotices(), "visible", "warning", 0)
  for (let index = 0; index < 7; index += 1) state = add(state, `i${index}`, "info", index + 1)
  assert.equal(state.visible.length, 1)
  assert.equal(state.visible[0].id, "visible", "info does not preempt warning")
  assert.equal(state.queue.length, NOTICE_QUEUE_LIMIT, "queue strictly capped at 5")
  assert.deepEqual(ids(state.queue), ["i2", "i3", "i4", "i5", "i6"], "drops oldest two info items")

  state = add(state, "warn", "warning", 20)
  assert.equal(state.queue.length, 5)
  assert.deepEqual(ids(state.visible), ["warn"], "R4: new warning shows first")
  assert.equal(state.queue[0].id, "visible", "displaced warning requeues at front; info evicted first")

  let errors = add(emptyNotices(), "visible-error", "error", 0)
  for (let index = 0; index < 7; index += 1) errors = add(errors, `e${index}`, "error", index + 1)
  assert.equal(errors.queue.length, 5, "all-error queue still capped at 5")
  assert.deepEqual(ids(errors.visible), ["e6"], "newest error stays visible")
  assert.deepEqual(ids(errors.queue), ["e5", "e4", "e3", "e2", "e1"], "keeps 5 newest behind visible")
})

test("M3 warning preemption: displaces info/success/older warning/error; info/success never preempt", () => {
  let info = add(emptyNotices(), "i", "info", 0)
  info = add(info, "w", "warning", 100)
  assert.deepEqual(ids(info.visible), ["w"], "warning preempts info")
  assert.deepEqual(ids(info.queue), ["i"])

  let success = add(emptyNotices(), "s", "success", 0)
  success = add(success, "w", "warning", 100)
  assert.deepEqual(ids(success.visible), ["w"], "warning preempts success")

  let warning = add(emptyNotices(), "w1", "warning", 0)
  warning = add(warning, "w2", "warning", 100)
  assert.deepEqual(ids(warning.visible), ["w2"], "R4: new warning preempts old warning")
  assert.deepEqual(ids(warning.queue), ["w1"])

  let error = add(emptyNotices(), "e", "error", 0)
  error = add(error, "w", "warning", 100)
  assert.deepEqual(ids(error.visible), ["w"], "R4: new warning is not buried behind old error")
  assert.deepEqual(ids(error.queue), ["e"])

  let noPreempt = add(emptyNotices(), "w", "warning", 0)
  noPreempt = add(noPreempt, "i", "info", 100)
  noPreempt = add(noPreempt, "s", "success", 200)
  assert.deepEqual(ids(noPreempt.visible), ["w"], "info/success never preempt")
})

test("M4 default dedupe key: uses first stable code when dedupeKey omitted", () => {
  assert.equal(noticeDedupeKey({ codes: ["composer.ack-timeout", "other"] }), "composer.ack-timeout")
  assert.equal(noticeDedupeKey({ dedupeKey: "explicit", codes: ["code"] }), "explicit")
  assert.equal(noticeDedupeKey({}), null)

  let state = pushNotice(emptyNotices(), { level: "warning", title: "Old text", codes: ["same.code"] }, 0)
  state = pushNotice(state, { level: "warning", title: "New text", codes: ["same.code"] }, 1000)
  assert.equal(state.visible.length, 1)
  assert.equal(state.visible[0].count, 2)
  assert.equal(state.visible[0].title, "New text")
  assert.equal(state.visible[0].dedupeKey, "same.code")
  state = pushNotice(state, { level: "warning", title: "Third text", codes: ["same.code"] }, 2000)
  assert.equal(state.visible.length, 1)
  assert.equal(state.visible[0].count, 3, "three sends share one card with count 3")
  assert.equal(state.visible[0].expiresAt, 10_000, "ttl restarts from third trigger")
})

test("M7 hard admission gate: progress/connectivity codes or channels are rejected", () => {
  assert.equal(noticeEntersSlot({}), true)
  assert.equal(noticeEntersSlot({ codes: ["other"] }), true)
  for (const code of ["progress", "compaction", "summarization", "truncated", "lazy-send", "connectivity"]) {
    assert.equal(noticeEntersSlot({ codes: [code] }), false, code)
    const state = pushNotice(emptyNotices(), { level: "warning", title: code, codes: [code] }, 0)
    assert.deepEqual(state.visible, [])
    assert.deepEqual(state.queue, [])
  }
  assert.equal(noticeEntersSlot({ channel: "progress" }), false)
  assert.equal(noticeEntersSlot({ channel: "connectivity" }), false)
})

test("M1/M8 warning actions: caps at 2 actions with 60s ttl", () => {
  assert.equal(NOTICE_MAX_ACTIONS, 2)
  const input = {
    level: "warning",
    title: "Connection unstable",
    actions: [
      { id: "retry", label: "Retry", kind: "primary" },
      { id: "details", label: "Details" },
      { id: "ignore", label: "Ignore" },
    ],
  }
  const state = pushNotice(emptyNotices(), input, 0)
  assert.equal(state.visible[0].actions.length, 2, "third action trimmed")
  assert.deepEqual(state.visible[0].actions.map((action) => action.id), ["retry", "details"])
  assert.equal(state.visible[0].expiresAt, NOTICE_WARNING_ACTION_TTL_MS)
})

test("M8 ttl: info 5s / success 4s / warning 8s / error 12s / actions 60s / sticky null", () => {
  assert.equal(noticeTtlMs("info"), 5000)
  assert.equal(noticeTtlMs("success"), 4000)
  assert.equal(noticeTtlMs("warning"), 8000)
  assert.equal(noticeTtlMs("warning", [{ id: "retry", label: "Retry" }]), NOTICE_WARNING_ACTION_TTL_MS)
  assert.equal(noticeTtlMs("error"), 12_000)
  assert.equal(noticeTtlMs("error", [{ id: "retry", label: "Retry" }]), NOTICE_WARNING_ACTION_TTL_MS)
  assert.equal(noticeTtlMs("error", [], true), null)

  const action = add(emptyNotices(), "a", "warning", 0, { actions: [{ id: "retry", label: "Retry" }] })
  assert.equal(action.visible[0].expiresAt, NOTICE_WARNING_ACTION_TTL_MS)
  assert.equal(tickNotices(action, NOTICE_WARNING_ACTION_TTL_MS - 1).visible.length, 1)
  assert.equal(tickNotices(action, NOTICE_WARNING_ACTION_TTL_MS).visible.length, 0)

  const error = add(emptyNotices(), "e", "error", 0)
  assert.equal(tickNotices(error, 11_999).visible.length, 1)
  assert.equal(tickNotices(error, 12_000).visible.length, 0, "R4: error no longer persists forever")
  const sticky = add(emptyNotices(), "cap", "error", 0, { sticky: true })
  assert.equal(tickNotices(sticky, 10 ** 9).visible.length, 1, "sticky status does not auto-dismiss")
})

test("M8 hover/focus pause stacks reasons and resumes with remaining duration", () => {
  let state = add(emptyNotices(), "a", "info", 0)
  state = pauseNotice(state, "a", "hover", 4000)
  assert.equal(state.visible[0].expiresAt, null)
  assert.equal(state.visible[0].remainingMs, 1000)

  state = pauseNotice(state, "a", "focus", 4100)
  assert.deepEqual(state.visible[0].pausedBy, ["hover", "focus"])
  assert.equal(tickNotices(state, 20_000).visible.length, 1, "does not expire while paused")

  state = resumeNotice(state, "a", "hover", 20_000)
  assert.deepEqual(state.visible[0].pausedBy, ["focus"])
  state = resumeNotice(state, "a", "focus", 30_000)
  assert.equal(state.visible[0].expiresAt, 31_000)
  assert.equal(tickNotices(state, 30_999).visible.length, 1)
  assert.equal(tickNotices(state, 31_000).visible.length, 0)
})

test("dismiss: explicit id, dismissTop, retractScope, clear all backfill from queue", () => {
  let state = add(emptyNotices(), "a", "info", 0)
  state = add(state, "b", "warning", 1)
  state = dismissNotice(state, "a", 2000)
  assert.deepEqual(ids(state.visible), ["b"])

  let top = emptyNotices()
  top = add(top, "old", "info", 0)
  top = add(top, "new", "info", 1)
  top = dismissTopNotice(top, 10)
  assert.deepEqual(ids(top.visible), ["new"])

  let scoped = add(emptyNotices(), "conn", "warning", 0, { scope: "connection" })
  scoped = add(scoped, "waiting", "info", 1)
  scoped = retractNoticeScope(scoped, "connection", 10)
  assert.deepEqual(ids(scoped.visible), ["waiting"], "queue backfills after retract")

  const cleared = clearNotices(scoped)
  assert.deepEqual(cleared.visible, [])
  assert.deepEqual(cleared.queue, [])
})

test("responsive cap: lowering maxVisible from 2 to 1 returns extras to queue", () => {
  let state = emptyNotices({ maxVisible: 2 })
  state = add(state, "a", "info", 0)
  state = add(state, "b", "info", 1)
  state = add(state, "c", "info", 2)
  assert.deepEqual(ids(state.visible), ["a", "b"])

  state = setNoticeMaxVisible(state, 1, 10)
  assert.deepEqual(ids(state.visible), ["a"])
  assert.deepEqual(ids(state.queue), ["b", "c"])
})

test("actions close by default unless keepOpen; announcement politeness follows level", () => {
  assert.equal(noticeActionCloses({ id: "retry", label: "Retry" }), true)
  assert.equal(noticeActionCloses({ id: "detail", label: "View details", keepOpen: true }), false)
  assert.deepEqual(announcementFor({ level: "error", title: "Send failed", body: "Please retry" }), {
    politeness: "assertive",
    text: "Send failed. Please retry",
  })
  assert.deepEqual(announcementFor({ level: "warning", title: "Connection lost", body: "" }), {
    politeness: "polite",
    text: "Connection lost",
  })
})

test("reducer sequence: push / pause / resume / tick / dismiss-top / clear", () => {
  let state = emptyNotices()
  state = noticeReducer(state, { type: "push", notice: { id: "a", level: "info", title: "A" }, now: 0 })
  assert.equal(state.visible.length, 1)
  state = noticeReducer(state, { type: "pause", id: "a", reason: "hover", now: 1000 })
  state = noticeReducer(state, { type: "tick", now: 10_000 })
  assert.equal(state.visible.length, 1, "tick does not remove paused card")
  state = noticeReducer(state, { type: "resume", id: "a", reason: "hover", now: 10_000 })
  state = noticeReducer(state, { type: "tick", now: 14_000 })
  assert.equal(state.visible.length, 0)

  state = noticeReducer(state, { type: "push", notice: { id: "b", level: "error", title: "B" }, now: 14_000 })
  state = noticeReducer(state, { type: "dismiss-top", now: 14_001 })
  assert.equal(state.visible.length, 0)

  state = noticeReducer(state, { type: "clear" })
  assert.deepEqual(state.visible, [])
  assert.deepEqual(state.queue, [])
})

test("M7 routing: progress/connectivity go to status row; legacy tones map cleanly", () => {
  assert.equal(noticeChannel(["connectivity", "progress"]), "connectivity")
  assert.equal(noticeChannel(["connectivity"]), "connectivity")
  for (const code of ["progress", "compaction", "summarization", "truncated", "lazy-send"]) {
    assert.equal(noticeChannel([code]), "progress", code)
  }
  assert.equal(noticeChannel(["other"]), "stack")
  assert.equal(noticeChannel(), "stack")
  assert.equal(noticeLevelForTone("bad"), "error")
  assert.equal(noticeLevelForTone("warn"), "warning")
})

test("useNotices always uses NOTICE_MAX_VISIBLE (1) across desktop and mobile", () => {
  const source = readFileSync(new URL("../ui/src/chat/composer/useNotices.ts", import.meta.url), "utf8")
  assert.match(source, /NOTICE_MAX_VISIBLE/)
  assert.doesNotMatch(source, /NOTICE_MAX_VISIBLE_MOBILE/, "V2 matches on both layouts")
  assert.match(source, /setMaxVisible\(NOTICE_MAX_VISIBLE\)/)
})


test("R4 priority: new warning preempts old error and error backfills after expiry", () => {
  let state = add(emptyNotices(), "turn-error", "error", 0, { title: "Turn error" })
  state = add(state, "already-running", "warning", 5_000, { title: "Session already running in this folder; switched to it" })
  assert.deepEqual(ids(state.visible), ["already-running"], "new warning shows immediately")
  assert.deepEqual(ids(state.queue), ["turn-error"], "old error requeues at front")
  state = tickNotices(state, 5_000 + 8_000)
  assert.deepEqual(ids(state.visible), ["turn-error"], "error backfills after warning expires")
  assert.equal(state.visible[0].expiresAt, 13_000 + 12_000, "backfilled error gets full 12s ttl")
  // info / success still never preempt
  const calm = add(add(emptyNotices(), "e", "error", 0), "s", "success", 10)
  assert.deepEqual(ids(calm.visible), ["e"])
})

test("R4 hovered/focused card is not preempted: new card queues at front until released", () => {
  let state = add(emptyNotices(), "reading", "warning", 0)
  state = pauseNotice(state, "reading", "focus", 1_000)
  state = add(state, "newer", "error", 2_000)
  assert.deepEqual(ids(state.visible), ["reading"], "focused card stays put")
  assert.deepEqual(ids(state.queue), ["newer"])
  state = resumeNotice(state, "reading", "focus", 3_000)
  state = tickNotices(state, 3_000 + 7_000)
  assert.deepEqual(ids(state.visible), ["newer"])
})

test("R4 hidden page freezes countdown (including newly pushed cards) and resumes on return", () => {
  let state = add(emptyNotices(), "a", "error", 0)
  state = setNoticesHidden(state, true, 2_000)
  assert.equal(state.hidden, true)
  assert.deepEqual(state.visible[0].pausedBy, ["hidden"])
  assert.equal(tickNotices(state, 10 ** 7).visible.length, 1, "does not expire in background")
  state = setNoticesHidden(state, false, 100_000)
  assert.equal(state.visible[0].expiresAt, 100_000 + 10_000, "resumes with 10s left")

  let hidden = noticeReducer(emptyNotices(), { type: "set-hidden", hidden: true, now: 0 })
  hidden = noticeReducer(hidden, { type: "push", notice: { id: "done", level: "success", title: "Task complete" }, now: 50 })
  assert.equal(hidden.visible[0].expiresAt, null, "notice pushed while hidden starts frozen")
  assert.equal(tickNotices(hidden, 60_000).visible.length, 1)
  hidden = noticeReducer(hidden, { type: "set-hidden", hidden: false, now: 60_000 })
  assert.equal(hidden.visible[0].expiresAt, 64_000, "4s starts upon return")
  // hover stacks with hidden: stays paused if still hovered on return
  let both = add(emptyNotices(), "b", "info", 0)
  both = pauseNotice(both, "b", "hover", 100)
  both = setNoticesHidden(both, true, 200)
  both = setNoticesHidden(both, false, 300)
  assert.deepEqual(both.visible[0].pausedBy, ["hover"])
  assert.equal(both.visible[0].expiresAt, null)

  const store = readFileSync(new URL("../ui/src/chat/composer/noticeStore.ts", import.meta.url), "utf8")
  assert.match(store, /document\.addEventListener\("visibilitychange", syncPageHidden\)/, "store tracks visibilitychange")
  assert.match(store, /type: "set-hidden", hidden: document\.visibilityState === "hidden"/)
})

test("R4 legacy setNotice: dedupes identical text, scopes offline notices to link-down, retracts on reconnect", () => {
  const offline = legacyNoticeInput({ text: "Connection unavailable", tone: "bad" }, true)
  assert.deepEqual(offline, { level: "error", title: "Connection unavailable", scope: NOTICE_LINK_DOWN_SCOPE, dedupeKey: "legacy:error:Connection unavailable" })
  const online = legacyNoticeInput({ text: "Connection unavailable", tone: "bad" }, false)
  assert.equal(online.scope, undefined, "online notice does not get link-down scope")
  assert.equal(legacyNoticeInput({ text: "x", tone: "warn", scope: "room:r1" }, true).scope, "room:r1", "caller scope takes precedence")

  let state = pushNotice(emptyNotices(), offline, 0)
  state = pushNotice(state, offline, 100)
  assert.equal(state.visible.length + state.queue.length, 1, "repeats merge into one slot")
  assert.equal(state.visible[0].count, 2)
  state = pushNotice(state, legacyNoticeInput({ text: "Send failed", tone: "bad" }, true), 200)
  assert.deepEqual(state.visible.map((item) => item.title), ["Send failed"])
  assert.equal(state.queue.length, 0, "newer offline notice replaces old one")
  state = pushNotice(state, legacyNoticeInput({ text: "Another local notice", tone: "warn" }, false), 300)
  state = retractNoticeScope(state, NOTICE_LINK_DOWN_SCOPE, 400)
  assert.deepEqual(state.visible.map((item) => item.title), ["Another local notice"], "retract removes only link-down notices")
  assert.equal(state.queue.length, 0)

  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /const linkDown = !authedRef\.current \|\| wsRef\.current\?\.readyState !== WebSocket\.OPEN/)
  assert.match(relay, /pushNotice\(legacyNoticeInput\(next, linkDown\)\)/)
  const authOk = relay.slice(relay.indexOf('if (type === "auth_result")'), relay.indexOf("const info = serverInfo(msg)"))
  assert.match(authOk, /retractNoticeStack\(NOTICE_LINK_DOWN_SCOPE\)/, "retracts on auth_result ok")
})

test("R4 layering: notice slot sits at raised z-index below popover/sheet/modal", () => {
  const shell = readFileSync(new URL("../ui/src/components/pi/shared/PiShell.tsx", import.meta.url), "utf8")
  const theme = readFileSync(new URL("../ui/src/components/pi/shared/pi-theme.css", import.meta.url), "utf8")
  const slots = [...shell.matchAll(/data-pi-notice-slot=""\s+className="([^"]+)"/g)].map((match) => match[1])
  assert.equal(slots.length, 3, "dual-pane + desktop + phone notice slots")
  for (const cls of slots) {
    assert.match(cls, /z-\(--cw-pi-z-raised\)/)
    assert.doesNotMatch(cls, /z-\(--cw-pi-z-(?:popover|sheet|modal|chrome)\)/)
  }
  const z = (name) => Number(theme.match(new RegExp(`--cw-pi-z-${name}: (\\d+);`))?.[1])
  assert.ok(z("raised") < z("popover") && z("popover") < z("sheet") && z("sheet") < z("modal"))
})

test("lifecycle driven solely by type fields: no string matching on title/body", () => {
  const source = readFileSync(new URL("../ui/src/chat/noticeCore.ts", import.meta.url), "utf8")
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
  assert.doesNotMatch(code, /(?:title|body)[^\n;]{0,60}\.(?:includes|match|test|search|indexOf)\s*\(/)
  assert.doesNotMatch(code, /new\s+RegExp\s*\([^)]*(?:title|body)/)
})

test("withdrawing several rooms never promotes another retired card or keeps its callback", async t => {
  const { noticeStore, getNoticeSnapshot, subscribeNotices, resetNoticeStoreForTest } =
    await import("../ui/src/chat/composer/noticeStore.ts")
  resetNoticeStoreForTest()
  t.after(resetNoticeStoreForTest)
  let calls = 0
  const action = { label: "Open", keepOpen: true }
  const add = (id, target) => noticeStore.push({
    id, title: id, level: "warning", actions: [action], ...target,
  }, () => calls++)
  add("first", { scope: "room:one", level: "error" })
  noticeStore.pause("first", "focus")
  add("second", { context: "room:two" })
  add("third", { context: "room:three", level: "info" })
  const [first] = getNoticeSnapshot().visible
  const [second, third] = getNoticeSnapshot().queue
  assert.deepEqual([first.id, second.id, third.id], ["first", "second", "third"])
  const snapshots = []
  const stop = subscribeNotices(() => snapshots.push(ids(getNoticeSnapshot().visible)))
  try {
    const gone = new Set(["one", "two"])
    noticeStore.retireRooms(gone)
    assert.deepEqual(snapshots, [["third"]])
    assert.equal(getNoticeSnapshot().queue.length, 0)
    noticeStore.runAction(first, action)
    noticeStore.runAction(second, action)
    assert.equal(calls, 0)
    noticeStore.runAction(third, action)
    assert.equal(calls, 1)
    noticeStore.retireRooms(new Set(["one", "two"]))
    assert.equal(snapshots.length, 1)
    noticeStore.retireRooms(new Set(["three"]))
    assert.deepEqual(snapshots, [["third"], []], "visible labels disappear when their grant is lost")
  } finally {
    stop()
  }
})
