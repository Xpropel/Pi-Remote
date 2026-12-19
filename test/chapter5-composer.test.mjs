// Chapter 5 composer state machine S0-S7 / keyboard routing / same-tick concurrency lock pure-logic tests.
// P7 B2e (decision 17): removed 3 legacy composer component/CSS tests; pure-logic tests remain.
// No browser, no React; Node >=22.18 strips TS types directly.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  ACK_TIMEOUT_MS,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_TOTAL_BYTES,
  COMPOSER_TEXT_MAX,
  S4_SEND_MODE,
  acquireInFlight,
  createSendLock,
  decideEnter,
  decideEscape,
  deriveComposer,
  expireInFlight,
  inFlightExpired,
  placeholderFor,
  releaseInFlight,
} from "../ui/src/chat/composerMachine.ts"
import { deliveryPlan } from "../ui/src/chat/composerTools.ts"
import {
  BACK_TO_BOTTOM_SCROLL_MS,
  BACK_TO_BOTTOM_SIZE_PX,
  BACK_TO_BOTTOM_SMOOTH_MAX_PX,
  BACK_TO_BOTTOM_THRESHOLD_PX,
  COPY_FEEDBACK_HOLD_MS,
  HOVER_REVEAL_IN_MS,
  HOVER_REVEAL_OUT_MS,
  KBD_FONT_PX,
  MOTION_LOOP_BUDGET,
  PRESS_MS,
  PRESS_SCALE,
  SENDING_HINT_DELAY_MS,
  SESSION_SWITCH_MS,
  SESSION_SWITCH_OFFSET_PX,
  SLASH_ROW_HEIGHT_PX,
  TOOLTIP_FIRST_DELAY_MS,
  TOOLTIP_WARM_WINDOW_MS,
  backToBottomPlan,
  backToBottomVisible,
  connectionChip,
  copyFeedbackAfter,
  selectLoopBudget,
  sendingHintVisible,
} from "../ui/src/chat/composer/interaction.ts"

const IDLE = { draft: "", online: true, deviceOnline: true, deviceName: "MacBook" }

test("S0: empty input cannot send but remains editable; desktop mentions Enter, mobile never does", () => {
  const desktop = deriveComposer(IDLE)
  assert.equal(desktop.state, "S0")
  assert.equal(desktop.canSend, false)
  assert.equal(desktop.canType, true)
  assert.equal(desktop.sendKind, "none")
  assert.equal(desktop.delivery, null)
  assert.equal(desktop.stopVisible, false)
  assert.equal(desktop.blockReason, "empty")
  assert.equal(desktop.placeholder, "Message Pi on MacBook, press Enter to send…")

  const mobile = deriveComposer({ ...IDLE, mobile: true })
  assert.equal(mobile.placeholder, "Message Pi on MacBook…")
  assert.equal(mobile.placeholder.includes("Enter"), false, "mobile placeholder must not mention key names")

  const unknown = deriveComposer({})
  assert.equal(unknown.placeholder, "Message local Pi, press Enter to send…")

  assert.equal(deriveComposer({ ...IDLE, draft: "   \n\t " }).state, "S0", "whitespace-only remains S0")
})

test("S0-S7 all reachable; S1 routes to prompt, S2 locks send while keeping input editable", () => {
  const states = [
    deriveComposer(IDLE).state,
    deriveComposer({ ...IDLE, draft: "Hello" }).state,
    deriveComposer({ ...IDLE, draft: "Next", sending: true }).state,
    deriveComposer({ ...IDLE, generating: true }).state,
    deriveComposer({ ...IDLE, generating: true, draft: "Queue" }).state,
    deriveComposer({ ...IDLE, online: false, draft: "Offline draft" }).state,
    deriveComposer({ ...IDLE, draft: "Retry", failurePulse: true, lastFailure: { retryable: true } }).state,
    deriveComposer({ ...IDLE, revoked: true }).state,
  ]
  assert.deepEqual(states, ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"])

  const ready = deriveComposer({ ...IDLE, draft: "Hello" })
  assert.equal(ready.canSend, true)
  assert.equal(ready.canType, true)
  assert.equal(ready.blockReason, null)
  assert.equal(ready.sendKind, "send")
  assert.deepEqual(ready.delivery, deliveryPlan("auto", false))
  assert.equal(ready.delivery.command, "prompt")

  const sending = deriveComposer({ ...IDLE, draft: "Keep typing", sending: true })
  assert.equal(sending.state, "S2")
  assert.equal(sending.canSend, false, "S2 locks send action")
  assert.equal(sending.canType, true, "S2 keeps typing enabled")
  assert.equal(sending.sendKind, "none")
  assert.equal(sending.delivery, null)
  assert.equal(sending.blockReason, "sending")
  assert.equal(sending.placeholder, "Sending; you can keep typing…")
  assert.equal(decideEnter({ ui: sending }).action, "noop", "Enter during S2 is a silent noop")

  const sendingWhileGenerating = deriveComposer({ ...IDLE, draft: "Queue", sending: true, generating: true })
  assert.equal(sendingWhileGenerating.state, "S2")
  assert.equal(sendingWhileGenerating.stopVisible, true, "must not hide Stop while awaiting ack during generation")
})

test("S3/S4: empty draft while generating shows Stop only; with draft both Send and Stop show using follow_up", () => {
  const empty = deriveComposer({ ...IDLE, generating: true })
  assert.equal(empty.state, "S3")
  assert.equal(empty.canSend, false)
  assert.equal(empty.stopVisible, true)
  assert.equal(empty.sendKind, "none")
  assert.equal(empty.placeholder, "Pi is replying; press Enter to queue your message…")

  const queued = deriveComposer({ ...IDLE, generating: true, draft: "Later" })
  assert.equal(queued.state, "S4")
  assert.equal(queued.canSend, true)
  assert.equal(queued.stopVisible, true, "S4 shows Send alongside Stop")
  assert.equal(queued.sendKind, "queue")
  assert.deepEqual(queued.delivery, deliveryPlan("follow_up", true))
  assert.equal(queued.delivery.command, "follow_up")
  assert.equal(S4_SEND_MODE, "follow_up")
  assert.equal(deliveryPlan("auto", true).command, "steer", "auto uses steer when busy; S4 must not reuse it")
  assert.notDeepEqual(queued.delivery, deliveryPlan("auto", true))
  assert.equal(decideEnter({ ui: queued }).action, "queue")

  const mobile = deriveComposer({ ...IDLE, generating: true, draft: "Later", mobile: true })
  assert.equal(mobile.placeholder, "Pi is replying; you can keep typing…")
  assert.equal(mobile.placeholder.includes("Enter"), false)
})

test("S5: disconnected / device offline / device busy stay editable and enqueue to outbox without immediate send", () => {
  const cases = [
    { facts: { online: false }, placeholder: "Offline; your message will be queued when ready and sent automatically when reconnected…" },
    { facts: { deviceOnline: false }, placeholder: "MacBook is offline; you can draft a message now and send it when reconnected…" },
    { facts: { deviceBusy: true }, placeholder: "Device is busy; message will be queued and sent automatically when it’s idle…" },
  ]
  for (const item of cases) {
    const ui = deriveComposer({ ...IDLE, draft: "Draft now", ...item.facts })
    assert.equal(ui.state, "S5", JSON.stringify(item.facts))
    assert.equal(ui.canType, true, "S5 must remain editable")
    assert.equal(ui.canSend, true, "S5 enqueues on send rather than disabling")
    assert.equal(ui.sendKind, "outbox")
    assert.equal(ui.delivery, null, "S5 does not invoke prompt/follow_up directly")
    assert.equal(ui.placeholder, item.placeholder)
    assert.equal(decideEnter({ ui }).action, "enqueue")
  }

  const offlineEmpty = deriveComposer({ ...IDLE, draft: "", online: false })
  assert.equal(offlineEmpty.state, "S0")
  assert.equal(offlineEmpty.canSend, false)
  assert.equal(offlineEmpty.placeholder, "Offline; your message will be queued when ready and sent automatically when reconnected…", "empty input also displays offline placeholder")

  const mobileOffline = deriveComposer({ ...IDLE, online: false, draft: "Offline", mobile: true })
  assert.equal(mobileOffline.placeholder, "Offline; message will be queued…")
  assert.equal(mobileOffline.placeholder.includes("Enter"), false)
})

test("S6: failure pulse lasts one frame and falls back to S1/S0 without rewriting draft", () => {
  const failed = deriveComposer({
    ...IDLE,
    draft: "New user text",
    failurePulse: true,
    lastFailure: { retryable: true },
  })
  assert.equal(failed.state, "S6")
  assert.equal(failed.fallbackState, "S1")
  assert.equal(failed.canSend, true)
  assert.equal(failed.sendKind, "send")
  assert.equal(failed.canRetry, true)
  assert.deepEqual(failed.failure, { retryable: true })
  assert.equal(failed.placeholder, "Message Pi on MacBook, press Enter to send…")

  const nextFrame = deriveComposer({ ...IDLE, draft: "New user text", lastFailure: { retryable: true } })
  assert.equal(nextFrame.state, "S1", "falls back on next frame")
  assert.equal(nextFrame.fallbackState, null)
  assert.equal(nextFrame.canRetry, true, "bubble retry action remains")
  assert.equal(nextFrame.canType, true)

  const emptyFailure = deriveComposer({
    ...IDLE,
    draft: "",
    failurePulse: true,
    lastFailure: { retryable: false },
  })
  assert.equal(emptyFailure.state, "S6")
  assert.equal(emptyFailure.fallbackState, "S0")
  assert.equal(emptyFailure.canRetry, false)
  assert.equal(emptyFailure.canSend, false)

  assert.equal(decideEnter({ ui: failed }).action, "send", "S6 Enter follows fallback state")
  assert.equal(decideEnter({ ui: emptyFailure }).action, "noop")
})

test("S7: revoked/readonly disables typing, attachments, send, and stop", () => {
  const revoked = deriveComposer({ ...IDLE, draft: "Half written", revoked: true, generating: true, sending: true })
  assert.equal(revoked.state, "S7")
  assert.equal(revoked.canSend, false)
  assert.equal(revoked.canType, false)
  assert.equal(revoked.canAttach, false)
  assert.equal(revoked.stopVisible, false)
  assert.equal(revoked.sendKind, "none")
  assert.equal(revoked.delivery, null)
  assert.equal(revoked.blockReason, "revoked")
  assert.equal(revoked.placeholder, "This device has been revoked; cannot send messages")
  assert.equal(decideEnter({ ui: revoked }).action, "noop")

  const readonly = deriveComposer({ ...IDLE, readonly: true })
  assert.equal(readonly.state, "S7")
  assert.equal(readonly.blockReason, "readonly")
  assert.equal(readonly.placeholder, "This session is read-only; cannot send messages")
})

test("overlong: exact limit is allowed; above 100000 chars locks send while staying editable", () => {
  const atLimit = deriveComposer({ ...IDLE, draft: "x".repeat(COMPOSER_TEXT_MAX) })
  assert.equal(atLimit.state, "S1")
  assert.equal(atLimit.overLimit, false)
  assert.equal(atLimit.canSend, true)

  const over = deriveComposer({ ...IDLE, draft: "x".repeat(COMPOSER_TEXT_MAX + 1) })
  assert.equal(over.state, "S1")
  assert.equal(over.canSend, false, "cannot send when over limit")
  assert.equal(over.canType, true, "must stay editable to trim text")
  assert.equal(over.overLimit, true)
  assert.equal(over.blockReason, "overlong")
  assert.equal(over.delivery, null, "no delivery plan when blocked")
  assert.equal(over.sendTitle.includes(String(COMPOSER_TEXT_MAX)), true)
})

test("attachment limits: uploading/failed/>5/>25MB lock send; at limit blocks adding more", () => {
  const ready = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: 2, totalBytes: 1024 },
  })
  assert.equal(ready.canSend, true)
  assert.equal(ready.canAttach, true)
  assert.equal(ready.attachmentBlocked, false)

  const uploading = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: 1, uploading: 1 },
  })
  assert.equal(uploading.canSend, false)
  assert.equal(uploading.attachmentBlocked, true)
  assert.equal(uploading.blockReason, "attachment-uploading")
  assert.equal(uploading.delivery, null)

  const failed = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: 1, failed: 1 },
  })
  assert.equal(failed.canSend, false)
  assert.equal(failed.blockReason, "attachment-failed")

  const tooMany = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: ATTACHMENT_MAX_COUNT + 1, totalBytes: 1024 },
  })
  assert.equal(tooMany.canSend, false)
  assert.equal(tooMany.blockReason, "attachment-count")
  assert.equal(tooMany.canAttach, false)

  const atCount = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: ATTACHMENT_MAX_COUNT, totalBytes: 1024 },
  })
  assert.equal(atCount.canSend, true, "5 attachments may still send")
  assert.equal(atCount.canAttach, false, "cannot add a 6th attachment")

  const tooBig = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: 1, totalBytes: ATTACHMENT_MAX_TOTAL_BYTES + 1 },
  })
  assert.equal(tooBig.canSend, false)
  assert.equal(tooBig.blockReason, "attachment-size")

  const atBytes = deriveComposer({
    ...IDLE,
    draft: "with files",
    attachments: { count: 1, totalBytes: ATTACHMENT_MAX_TOTAL_BYTES },
  })
  assert.equal(atBytes.canSend, true, "exact 25MB limit may send")
  assert.equal(atBytes.canAttach, false, "adding more would exceed total limit")
})

test("Enter routing: desktop sends/queues/enqueues, Shift+Enter inserts newline, mobile always inserts newline", () => {
  const s1 = deriveComposer({ ...IDLE, draft: "send" })
  const s4 = deriveComposer({ ...IDLE, generating: true, draft: "queue" })
  const s5 = deriveComposer({ ...IDLE, online: false, draft: "wait" })
  const s0 = deriveComposer(IDLE)
  const s3 = deriveComposer({ ...IDLE, generating: true })

  assert.equal(decideEnter({ ui: s1 }).action, "send")
  assert.equal(decideEnter({ ui: s4 }).action, "queue")
  assert.equal(decideEnter({ ui: s5 }).action, "enqueue")
  assert.equal(decideEnter({ ui: s0 }).action, "noop")
  assert.equal(decideEnter({ ui: s3 }).action, "noop")

  assert.equal(decideEnter({ ui: s1, shiftKey: true }).action, "newline")
  assert.equal(decideEnter({ ui: s1, mobile: true }).action, "newline")
  assert.equal(decideEnter({ ui: s1, mobile: true, shiftKey: true }).action, "newline")
  assert.equal(decideEnter({ ui: s1, menuOpen: true }).action, "menu")
  assert.equal(decideEnter({ ui: s1, menuOpen: true, isComposing: true }).action, "ime")
  assert.equal(decideEnter({ ui: s1, isComposing: true }).action, "ime")
  assert.equal(decideEnter({ ui: s1, compositionJustEnded: true }).action, "ime", "Enter on compositionend tick stays IME commit")
})

test("Escape precedence: menu -> popover -> modal -> notice -> stop -> none", () => {
  assert.equal(decideEscape({ menuOpen: true, modalOpen: true, noticeCount: 2, generating: true }), "menu")
  assert.equal(decideEscape({ popoverOpen: true, modalOpen: true, noticeCount: 2, generating: true }), "popover")
  assert.equal(decideEscape({ modalOpen: true, noticeCount: 2, generating: true }), "modal")
  assert.equal(decideEscape({ noticeCount: 2, generating: true }), "notice")
  assert.equal(decideEscape({ generating: true }), "stop")
  assert.equal(decideEscape({}), "none")
})

test("in-flight pure functions: accepts once per tick; mismatched ack cannot release lock", () => {
  const first = acquireInFlight(null, "cid-a", 1000)
  assert.equal(first.acquired, true)
  assert.equal(first.next.token, "cid-a")
  assert.equal(first.expired, null)

  const second = acquireInFlight(first.next, "cid-b", 1000)
  assert.equal(second.acquired, false, "second acquire in same tick must be rejected")
  assert.equal(second.next, first.next, "rejected state returned unchanged")

  const wrongAck = releaseInFlight(first.next, "cid-b")
  assert.equal(wrongAck, first.next, "late/wrong token ack must not clear lock")
  assert.equal(releaseInFlight(first.next, "cid-a"), null)

  assert.equal(inFlightExpired(first.next, 1000 + ACK_TIMEOUT_MS - 1), false)
  assert.equal(inFlightExpired(first.next, 1000 + ACK_TIMEOUT_MS), true, "expires at 8s")
  const expired = expireInFlight(first.next, 1000 + ACK_TIMEOUT_MS)
  assert.equal(expired.next, null)
  assert.equal(expired.expired, "cid-a")

  const afterExpiry = acquireInFlight(first.next, "cid-c", 1000 + ACK_TIMEOUT_MS)
  assert.equal(afterExpiry.acquired, true)
  assert.equal(afterExpiry.expired, "cid-a")
})

test("send lock controller: triple click sends once; re-acquires after timeout", async () => {
  let clock = 0
  const lock = createSendLock({ now: () => clock })

  let sent = 0
  const submit = async (token) => {
    if (!lock.acquire(token)) return "locked"
    sent += 1
    await Promise.resolve()
    lock.release(token)
    return "sent"
  }

  const results = await Promise.all([submit("cid-1"), submit("cid-2"), submit("cid-3")])
  assert.equal(sent, 1, "Promise.all triple click sends exactly once")
  assert.deepEqual(results.sort(), ["locked", "locked", "sent"])

  clock = 500
  assert.equal(lock.acquire("cid-4"), true)
  assert.equal(lock.locked(), true)
  assert.equal(lock.acquire("cid-5"), false)
  assert.equal(lock.release("cid-wrong"), false)
  assert.equal(lock.release("cid-4"), true)
  assert.equal(lock.locked(), false)

  clock = 1000
  assert.equal(lock.acquire("cid-6"), true)
  clock = 1000 + ACK_TIMEOUT_MS
  assert.equal(lock.locked(), false, "lock auto-expires at ack timeout")
  assert.equal(lock.current(), null)
  clock = 1000 + ACK_TIMEOUT_MS
  assert.equal(lock.acquire("cid-7"), true)

  clock = 1000 + ACK_TIMEOUT_MS * 2
  assert.equal(lock.expire(), "cid-7")
  assert.equal(lock.locked(), false)
})

test("UI sending state derives from lock: enters S2 immediately while staying editable", () => {
  let clock = 0
  const lock = createSendLock({ now: () => clock })
  assert.equal(lock.acquire("cid"), true)
  const ui = deriveComposer({ ...IDLE, draft: "Next draft", sending: lock.locked() })
  assert.equal(ui.state, "S2")
  assert.equal(ui.canSend, false)
  assert.equal(ui.canType, true)
  clock += ACK_TIMEOUT_MS
  assert.equal(lock.locked(), false)
  assert.equal(deriveComposer({ ...IDLE, draft: "Next draft", sending: lock.locked() }).state, "S1")
})

test("placeholder copy matches state and never contradicts current action", () => {
  assert.equal(placeholderFor("S1", { deviceName: "Study Mac" }), "Message Pi on Study Mac, press Enter to send…")
  assert.equal(placeholderFor("S3", {}), "Pi is replying; press Enter to queue your message…")
  assert.equal(placeholderFor("S5", { online: false, mobile: true }), "Offline; message will be queued…")
  assert.equal(placeholderFor("S5", { deviceOnline: false }), "Device is offline; you can draft a message now and send it when reconnected…")
  assert.equal(placeholderFor("S5", { deviceBusy: true }), "Device is busy; message will be queued and sent automatically when it’s idle…")
  assert.equal(placeholderFor("S7", { revoked: true }), "This device has been revoked; cannot send messages")

  // Key hints appear only when desktop is idle; mobile/offline/generating never promise Enter to send.
  assert.equal(placeholderFor("S1", { mobile: true }).includes("Enter"), false)
  assert.equal(placeholderFor("S5", { deviceBusy: true }).includes("Enter"), false)
  assert.equal(placeholderFor("S3", { mobile: true }).includes("Enter"), false)
})


test("V2 micro-interaction constants: hover 120/80, press 0.97/80, switch 160+4, copy 1.2s, back-to-bottom 120/32", () => {
  assert.equal(HOVER_REVEAL_IN_MS, 120)
  assert.equal(HOVER_REVEAL_OUT_MS, 80)
  assert.equal(PRESS_SCALE, 0.97)
  assert.equal(PRESS_MS, 80)
  assert.equal(SESSION_SWITCH_MS, 160)
  assert.equal(SESSION_SWITCH_OFFSET_PX, 4)
  assert.equal(COPY_FEEDBACK_HOLD_MS, 1200)
  assert.equal(BACK_TO_BOTTOM_THRESHOLD_PX, 120)
  assert.equal(BACK_TO_BOTTOM_SIZE_PX, 32)
  assert.equal(BACK_TO_BOTTOM_SMOOTH_MAX_PX, 2000)
  assert.equal(BACK_TO_BOTTOM_SCROLL_MS, 240)
  assert.equal(SLASH_ROW_HEIGHT_PX, 30)
  assert.equal(KBD_FONT_PX, 11)
  assert.equal(TOOLTIP_FIRST_DELAY_MS, 500)
  assert.equal(TOOLTIP_WARM_WINDOW_MS, 3000)
  assert.equal(MOTION_LOOP_BUDGET, 2)
  assert.equal(copyFeedbackAfter(true), "copied")
  assert.equal(copyFeedbackAfter(false), "failed")
})

test("back-to-bottom button: visible when distance >120 and (unread>0 or streaming); smooth <=2000; caps at 99+", () => {
  assert.equal(backToBottomVisible(120, 1, false), false, "hidden at exact threshold 120")
  assert.equal(backToBottomVisible(121, 0, false), false, "hidden when scrolling up with nothing new")
  assert.equal(backToBottomVisible(121, 1, false), true)
  assert.equal(backToBottomVisible(121, 0, true), true, "icon only while streaming")
  assert.deepEqual(backToBottomPlan({ distancePx: 1999, unread: 10 }), {
    visible: true,
    behavior: "smooth",
    label: "10 new messages",
    unread: 10,
  })
  assert.equal(backToBottomPlan({ distancePx: 2001, unread: 1 }).behavior, "instant")
  assert.equal(backToBottomPlan({ distancePx: 3000, unread: 120 }).label, "99+ new messages")
})

test("sending hint delay: hidden <=200ms, shown >200ms", () => {
  assert.equal(SENDING_HINT_DELAY_MS, 200)
  for (const elapsed of [0, 1, 50, 199, 200]) assert.equal(sendingHintVisible(elapsed), false, String(elapsed))
  for (const elapsed of [201, 1200]) assert.equal(sendingHintVisible(elapsed), true, String(elapsed))
})

test("connection chip 6 states: single dot + label; retry attempt/countdown from 2nd attempt", () => {
  const connecting = connectionChip({ authed: false, everConnected: false, retryAt: null })
  assert.equal(connecting.state, "connecting")
  assert.equal(connecting.breathing, true)

  const firstRetry = connectionChip({ authed: false, everConnected: true, retryAt: 5000, retryCount: 1, now: 0 })
  assert.equal(firstRetry.state, "reconnecting")
  assert.equal(firstRetry.countdownSeconds, null)
  assert.equal(firstRetry.label, "Reconnecting…")

  const laterRetry = connectionChip({ authed: false, everConnected: true, retryAt: 12_000, retryCount: 3, now: 0 })
  assert.equal(laterRetry.countdownSeconds, 12)
  assert.match(laterRetry.label, /Attempt 3/)
  assert.equal(laterRetry.breathing, true)

  const offline = connectionChip({ authed: false, everConnected: true, retryAt: null })
  assert.equal(offline.state, "offline")
  assert.equal(offline.breathing, false)
  assert.equal(offline.shape, "ring")

  const deviceOffline = connectionChip({
    authed: true,
    everConnected: true,
    retryAt: null,
    device: { name: "MacBook", online: false },
  })
  assert.equal(deviceOffline.state, "device-offline")
  assert.equal(deviceOffline.label, "MacBook offline")

  const busy = connectionChip({ authed: true, everConnected: true, retryAt: null, busy: true })
  assert.equal(busy.state, "device-busy")
  assert.equal(busy.breathing, false)

  const connected = connectionChip({ authed: true, everConnected: true, retryAt: null })
  assert.equal(connected.state, "connected")
  assert.equal(connected.tone, "success")
  assert.equal(connected.breathing, false)
})

test("loop animation budget: max 2 active; streaming caret never degrades", () => {
  const all = [
    { id: "skeleton", kind: "skeleton" },
    { id: "spinner", kind: "spinner" },
    { id: "connection", kind: "connection" },
    { id: "caret", kind: "caret" },
  ]
  const budget = selectLoopBudget(all)
  assert.deepEqual(budget.active.map((loop) => loop.kind), ["caret", "connection"])
  assert.deepEqual(budget.degraded.map((loop) => loop.kind), ["spinner", "skeleton"])

  const noCaret = selectLoopBudget(all.filter((loop) => loop.kind !== "caret"))
  assert.deepEqual(noCaret.active.map((loop) => loop.kind), ["connection", "spinner"])
  assert.deepEqual(noCaret.degraded.map((loop) => loop.kind), ["skeleton"])
})




test("P3-2 image-only messages are sendable instead of treated as empty", () => {
  const idle = deriveComposer({ ...IDLE, pendingImages: 1 })
  assert.equal(idle.state, "S1", "image-only while idle should be S1")
  assert.equal(idle.canSend, true)
  assert.equal(idle.blockReason, null)
  assert.equal(idle.sendKind, "send")

  const blankText = deriveComposer({ ...IDLE, draft: "  \n ", pendingImages: 2 })
  assert.equal(blankText.state, "S1", "whitespace + image counts as content")
  assert.equal(blankText.canSend, true)

  const generating = deriveComposer({ ...IDLE, generating: true, pendingImages: 1 })
  assert.equal(generating.state, "S4", "image-only while generating should be S4")
  assert.equal(generating.canSend, true)

  const offline = deriveComposer({ ...IDLE, online: false, pendingImages: 1 })
  assert.equal(offline.state, "S5", "image-only while offline should be S5")
  assert.equal(offline.sendKind, "outbox")

  const enter = decideEnter({ ui: idle })
  assert.equal(enter.action, "send", "Enter sends image-only draft")

  // Legacy callers passing only attachments.count share the same rule
  const viaAttachments = deriveComposer({ ...IDLE, attachments: { count: 1 } })
  assert.equal(viaAttachments.state, "S1")
  assert.equal(viaAttachments.canSend, true)

  // Neither text nor images stays empty
  const empty = deriveComposer({ ...IDLE, pendingImages: 0 })
  assert.equal(empty.state, "S0")
  assert.equal(empty.blockReason, "empty")
})

test("P3-3 draft persistence: scoped by room, deletes on clear, evicts LRU over limit", async () => {
  const { readRoomDraft, saveRoomDraft, parseDraftTable, pruneDraftTable, DRAFTS_MAX_ROOMS } = await import(
    "../ui/src/relay/drafts.ts"
  )
  const map = new Map()
  const fake = {
    get: (k) => (map.has(k) ? map.get(k) : null),
    set: (k, v) => {
      map.set(k, v)
      return true
    },
    remove: (k) => {
      map.delete(k)
    },
  }

  saveRoomDraft("room-a", "Half written", fake, 1000)
  saveRoomDraft("room-b", "Other room text", fake, 2000)
  assert.equal(readRoomDraft("room-a", fake), "Half written")
  assert.equal(readRoomDraft("room-b", fake), "Other room text", "drafts stay isolated per room")

  saveRoomDraft("room-a", "", fake, 3000)
  assert.equal(readRoomDraft("room-a", fake), "", "clearing deletes entry so it never resurrects")
  assert.equal(readRoomDraft("room-b", fake), "Other room text")

  const table = {}
  for (let i = 0; i < DRAFTS_MAX_ROOMS + 5; i += 1) table[`r${i}`] = { text: `t${i}`, at: i }
  const pruned = pruneDraftTable(table)
  assert.equal(Object.keys(pruned).length, DRAFTS_MAX_ROOMS)
  assert.equal(pruned.r0, undefined, "oldest draft evicted first")
  assert.ok(pruned[`r${DRAFTS_MAX_ROOMS + 4}`], "newest draft retained")

  assert.deepEqual(parseDraftTable("not json"), {})
  assert.deepEqual(parseDraftTable(null), {})
})
