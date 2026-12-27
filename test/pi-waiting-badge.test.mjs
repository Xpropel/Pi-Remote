// P9 fix lane W (review-1 P2-2): tab title + favicon "waiting for answer" indicator (pure functions + source checks).
// - presence.pageTitle: waiting prefixes "? ", higher priority than "● " (running) and "✓"; unchanged when not waiting;
// - badgeMarks: waiting badge (blue circle with white ?), title prefix "? ", priority badgeKindOf (waiting > done/error),
//   prefix stripping (never produces "? ?" or "? ●");
// - attention.attentionWaitingCountOf: count source (waiting items from attentionItemsOf, including other-room waiting/waitingPrompt);
// - wiring: PiSettingsHost passes waiting to usePageTitle / useCompletionBadge; faviconBadge avoids touching title while waiting.
// Pure Node test: imports .ts directly without React / DOM.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pageTitle } from "../ui/src/relay/presence.ts"
import { attentionItemsOf, attentionWaitingCountOf } from "../ui/src/relay/attention.ts"
import {
  BADGE_COLOR,
  badgeKindOf,
  badgeTitle,
  completionBadgeSvg,
  stripTitleMark,
  svgDataUri,
} from "../ui/src/chat/composer/badgeMarks.ts"

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8")
const ORIGINAL_SVG = readFileSync(new URL("../ui/public/favicon.svg", import.meta.url), "utf8")

describe("presence.pageTitle: waiting title prefix", () => {
  const base = { room: "Fix bug", busy: false, unseenDone: false, linkLost: false }
  test("waiting -> '? '; existing behavior unchanged when not waiting", () => {
    assert.equal(pageTitle({ ...base, waiting: true }), "? Fix bug · pi")
    assert.equal(pageTitle({ ...base, waiting: true, room: "" }), "? pi")
    // Existing behavior (no waiting / waiting=false)
    assert.equal(pageTitle(base), "Fix bug · pi")
    assert.equal(pageTitle({ ...base, busy: true }), "● Fix bug · pi")
    assert.equal(pageTitle({ ...base, unseenDone: true }), "✓ Fix bug · pi")
    assert.equal(pageTitle({ ...base, linkLost: true }), "Disconnected · Fix bug · pi")
    assert.equal(pageTitle({ ...base, waiting: false, busy: true }), "● Fix bug · pi")
  })
  test("priority: waiting > ● (running) > ✓ (background done)", () => {
    assert.equal(pageTitle({ ...base, waiting: true, busy: true }), "? Fix bug · pi")
    assert.equal(pageTitle({ ...base, waiting: true, unseenDone: true }), "? Fix bug · pi")
    assert.equal(pageTitle({ ...base, waiting: true, busy: true, unseenDone: true }), "? Fix bug · pi")
    // Disconnected still stays first (cannot answer while disconnected)
    assert.equal(pageTitle({ ...base, waiting: true, linkLost: true }), "Disconnected · Fix bug · pi")
  })
})

describe("badgeMarks: waiting badge color / title prefix / priority", () => {
  test("color and title prefix: waiting = blue (--cw-blue #047ABD) + '? '; done/error unchanged", () => {
    assert.equal(BADGE_COLOR.waiting, "#047ABD")
    assert.equal(BADGE_COLOR.done, "#047ABD")
    assert.equal(BADGE_COLOR.error, "#9C4558")
    assert.equal(badgeTitle("Session · pi", "waiting"), "? Session · pi")
    assert.equal(badgeTitle("", "waiting"), "? pi", "empty title falls back to pi")
  })
  test("stripTitleMark removes leading ? / ● / ✓ / ! so prefixes never stack", () => {
    assert.equal(stripTitleMark("? Session · pi"), "Session · pi")
    assert.equal(stripTitleMark("● Session · pi"), "Session · pi")
    assert.equal(stripTitleMark("Disconnected · Session · pi"), "Disconnected · Session · pi", "only strips leading status glyph")
    assert.equal(badgeTitle(badgeTitle("Session · pi", "waiting"), "waiting"), "? Session · pi", "does not stack")
    assert.equal(badgeTitle(badgeTitle("Session · pi", "done"), "waiting"), "? Session · pi", "waiting overrides done")
    assert.equal(badgeTitle(badgeTitle("Session · pi", "waiting"), "done"), "● Session · pi", "done after waiting does not inherit ?")
  })
  test("badgeKindOf priority: waiting > done / error; omitted waiting preserves old behavior", () => {
    assert.equal(badgeKindOf({ waiting: 1, completion: "done" }), "waiting")
    assert.equal(badgeKindOf({ waiting: 3, completion: "error" }), "waiting")
    assert.equal(badgeKindOf({ waiting: 1, completion: null }), "waiting")
    assert.equal(badgeKindOf({ waiting: 0, completion: "done" }), "done")
    assert.equal(badgeKindOf({ waiting: 0, completion: "error" }), "error")
    assert.equal(badgeKindOf({ waiting: 0, completion: null }), null)
    assert.equal(badgeKindOf({ completion: "done" }), "done", "omitted waiting defaults to 0")
  })
})

describe("favicon SVG: waiting blue question-mark badge", () => {
  test("keeps original mark and overlays blue circle + white ? without affecting done/error", () => {
    const waiting = completionBadgeSvg(ORIGINAL_SVG, "waiting")
    assert.ok(waiting.includes('class="mark"'), "original mark path retained")
    assert.match(waiting, /<circle cx="438" cy="438" r="116" fill="#047ABD"/, "blue circle (--cw-blue light value)")
    assert.match(waiting, /M404 400a34 34 0 1 1 34 34v20/, "white question mark arc and stem")
    assert.match(waiting, /<circle cx="438" cy="508" r="18" fill="#ffffff"\/>/, "question mark dot")
    assert.doesNotMatch(waiting, /M438 366v104/, "must not draw error exclamation stroke")
    assert.match(waiting, /<\/svg>$/, "still valid closing SVG")
    // done / error badges remain unchanged (P7 B2g)
    const done = completionBadgeSvg(ORIGINAL_SVG, "done")
    assert.match(done, /r="116" fill="#047ABD"/)
    assert.doesNotMatch(done, /M404 400a34 34 0 1 1 34 34v20/)
    const error = completionBadgeSvg(ORIGINAL_SVG, "error")
    assert.match(error, /r="116" fill="#9C4558"/)
    assert.match(error, /M438 366v104/)
    // Color override works; invalid SVG passes through untouched
    assert.match(completionBadgeSvg(ORIGINAL_SVG, "waiting", "#123456"), /r="116" fill="#123456"/)
    assert.equal(completionBadgeSvg("not an svg", "waiting"), "not an svg")
    assert.match(svgDataUri(waiting), /^data:image\/svg\+xml,/)
  })
})

describe("attentionWaitingCountOf: count source", () => {
  const room = (id, extra = {}) => ({
    id,
    label: null,
    name: null,
    firstMessage: null,
    cwd: `/w/${id}`,
    online: true,
    busy: false,
    viewers: 1,
    lastActivity: 0,
    deviceId: "dev-1",
    ...extra,
  })
  const itemsOf = (extra = {}) =>
    attentionItemsOf({
      currentRoomId: "room-a",
      rooms: [room("room-a"), room("room-b")],
      dialogs: [],
      uiPrompt: null,
      turnEnd: null,
      selectedDevice: { id: "dev-1", name: "My PC", online: true },
      ...extra,
    })
  test("counts current-room dialog, other-room waiting, and waitingPrompt; excludes non-waiting items", () => {
    const current = itemsOf({ dialogs: [{ dialogId: "d-1", kind: "confirm", startedAt: 1 }] })
    assert.equal(attentionWaitingCountOf(current), 1)
    const other = itemsOf({
      rooms: [room("room-a"), room("room-b", { waiting: [{ dialogId: "d-2", kind: "select", startedAt: 2 }, { dialogId: "d-3", kind: "input", startedAt: 3 }] })],
    })
    assert.equal(attentionWaitingCountOf(other), 2)
    const promptOnly = itemsOf({
      rooms: [room("room-a"), room("room-b", { waiting: [], waitingPrompt: { kind: "confirm", title: "A confirm dialog is waiting on the host", at: 4 } })],
    })
    assert.equal(attentionWaitingCountOf(promptOnly), 1)
    const nonWaiting = itemsOf({
      roomTurnEnds: [{ seq: 1, at: 5, roomId: "room-b", error: true }],
      selectedDevice: { id: "dev-1", name: "My PC", online: false },
    })
    assert.equal(attentionWaitingCountOf(nonWaiting), 0, "error / offline does not count as waiting")
    assert.equal(attentionWaitingCountOf([]), 0)
  })
})

describe("wiring (source checks): PiApp computes waiting; faviconBadge skips title while waiting", () => {
  test("PiSettingsHost computes waiting via attentionItemsOf + attentionWaitingCountOf and passes it to hooks", () => {
    const app = read("ui/src/pi/PersonalRelay.tsx")
    assert.match(app, /<PiSettingsHost\b/)
    assert.doesNotMatch(app, /useCompletionBadge\(|usePageTitle\(/, "PiApp delegates notification hooks to PiSettingsHost")
    const host = read("ui/src/pi/hooks/PiSettingsHost.tsx")
    assert.match(host, /attentionItemsOf\(\{/)
    assert.match(host, /attentionWaitingCountOf\(/)
    assert.match(host, /usePageTitle\(relay, waitingVisible/)
    assert.match(host, /useCompletionBadge\(relay, waitingVisible/)
  })
  test("usePageTitle passes waiting to pageTitle; faviconBadge draws favicon only while waiting", () => {
    const hook = read("ui/src/chat/hooks.ts")
    assert.match(hook, /export function usePageTitle\(relay: Relay, waiting = 0, options: UsePageTitleOptions = \{\}\)/)
    assert.match(hook, /waiting: waiting > 0/)
    const badge = read("ui/src/chat/composer/faviconBadge.ts")
    assert.match(badge, /export function useCompletionBadge\(relay: BadgeRelay, waiting = 0, options: UseCompletionBadgeOptions = \{\}\)/)
    assert.match(badge, /badgeKindOf\(\{ waiting: waitingCount, completion: completionKind \}\)/)
    // Waiting branch must return before touching document.title (avoids MutationObserver stacking "? ?")
    const waitingAt = badge.indexOf('if (kind === "waiting") {')
    assert.ok(waitingAt > 0, "has waiting branch")
    const waitingBranch = badge.slice(waitingAt, badge.indexOf("return", waitingAt))
    assert.doesNotMatch(waitingBranch, /document\.title =/, "does not mutate title while waiting")
    const restoreAt = badge.indexOf("return restoreFavicon", waitingAt)
    assert.ok(restoreAt > waitingAt && restoreAt < badge.indexOf("new MutationObserver("), "waiting exits before observing titles")
    // Title prefix "? " lives in presence.pageTitle
    const presence = read("ui/src/relay/presence.ts")
    assert.match(presence, /if \(input\.waiting\) return `\? \$\{base\}`/)
  })
})
