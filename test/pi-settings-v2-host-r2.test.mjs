// Settings v2 · Round 2 host consumption (P1-2 / R10):
//   1. sendKey preference (Enter / Ctrl+Enter) is actually consumed in the composer keyboard path;
//   2. notifications (waiting / error / done x away-only / always x sound / in-app / badge) fire on real events per toggles.
//
// Pure decisions driven directly; React wiring pinned with source assertions (no browser launched).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const sendKey = await import("../ui/src/pi/headless/composerSendKey.ts")
const settings = await import("../ui/src/pi/settings/model.ts")
const host = await import("../ui/src/pi/model/settingsHost.ts")
const sound = await import("../ui/src/chat/composer/soundDecision.ts")
const core = await import("../ui/src/chat/noticeCore.ts")

const key = (patch = {}) => ({
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...patch,
})

/* ------------------------------------------------------------------ */
/* 1. sendKey pure decisions                                          */
/* ------------------------------------------------------------------ */

test("sendKey default / normalize: missing or bad values fall back to enter; valid values pass through", () => {
  assert.equal(settings.DEFAULT_SETTINGS_PREFS.sendKey, "enter")
  assert.equal(sendKey.PI_SEND_KEY_DEFAULT, "enter")
  assert.deepEqual([...sendKey.PI_SEND_KEYS], ["enter", "ctrl-enter"])
  assert.equal(sendKey.normalizeSendKey(undefined), "enter")
  assert.equal(sendKey.normalizeSendKey("ctrl-enter"), "ctrl-enter")
  assert.equal(sendKey.normalizeSendKey("enter"), "enter")
  assert.equal(sendKey.normalizeSendKey("cmd-enter"), "enter")
  assert.equal(settings.parseSettingsLocal({ v: 1, prefs: { sendKey: "ctrl-enter" } }).prefs.sendKey, "ctrl-enter")
  assert.equal(settings.parseSettingsLocal({ v: 1, prefs: { sendKey: "boom" } }).prefs.sendKey, "enter")
})

test("sendKey=enter: Enter sends, Ctrl/Cmd+Enter inserts newline, Shift+Enter always inserts newline", () => {
  const d = (patch) => sendKey.decideComposerEnter(key(patch), "enter")
  assert.equal(d({}), "send")
  assert.equal(d({ ctrlKey: true }), "newline")
  assert.equal(d({ metaKey: true }), "newline")
  assert.equal(d({ shiftKey: true }), "newline", "Shift+Enter always inserts newline")
  assert.equal(d({ ctrlKey: true, shiftKey: true }), "newline", "Shift combos always insert newline")
  assert.equal(d({ metaKey: true, shiftKey: true }), "newline")
  assert.equal(d({ altKey: true }), "ignore", "Alt combos are left alone")
  assert.equal(d({ ctrlKey: true, altKey: true }), "ignore")
})

test("sendKey=ctrl-enter: Enter inserts newline, Ctrl/Cmd+Enter sends, Shift+Enter always inserts newline", () => {
  const d = (patch) => sendKey.decideComposerEnter(key(patch), "ctrl-enter")
  assert.equal(d({}), "newline")
  assert.equal(d({ ctrlKey: true }), "send")
  assert.equal(d({ metaKey: true }), "send")
  assert.equal(d({ shiftKey: true }), "newline")
  assert.equal(d({ ctrlKey: true, shiftKey: true }), "newline")
  assert.equal(d({ altKey: true }), "ignore")
  assert.equal(d({ ctrlKey: true, altKey: true }), "ignore")
})

test("IME composition / non-Enter / mobile Enter ignore preference (see R3 matrix for Ctrl/Cmd combos)", () => {
  for (const pref of ["enter", "ctrl-enter"]) {
    const d = (patch) => sendKey.decideComposerEnter(key(patch), pref)
    assert.equal(d({ isComposing: true }), "ignore", `${pref}: do not send/newline during IME composition`)
    assert.equal(d({ keyCode: 229 }), "ignore", `${pref}: Safari IME composition keyCode 229`)
    assert.equal(d({ key: "a" }), "ignore")
    assert.equal(d({ mobile: true }), "native", `${pref}: bare mobile Enter keeps native newline`)
    assert.equal(d({ mobile: true, shiftKey: true }), "native", `${pref}: mobile Shift+Enter stays native newline`)
    assert.equal(d({ mobile: true, altKey: true }), "native", `${pref}: mobile Alt+Enter stays native newline`)
  }
})

test("insertComposerNewline: handles caret, selection, and out-of-range indices", () => {
  assert.deepEqual(sendKey.insertComposerNewline("abcd", 2, 2), { draft: "ab\ncd", caret: 3 })
  assert.deepEqual(sendKey.insertComposerNewline("abcd", 1, 3), { draft: "a\nd", caret: 2 }, "replaces selection")
  assert.deepEqual(sendKey.insertComposerNewline("", 0, 0), { draft: "\n", caret: 1 })
  assert.deepEqual(sendKey.insertComposerNewline("ab", -5, 99), { draft: "\n", caret: 1 }, "clamps out-of-range selection")
  assert.deepEqual(sendKey.insertComposerNewline("ab", -5, 1), { draft: "\nb", caret: 1 }, "clamps negative start to 0")
  assert.deepEqual(sendKey.insertComposerNewline("ab", 2, 1), { draft: "ab\n", caret: 3 }, "reversed selection treated as caret")
})

/* ------------------------------------------------------------------ */
/* 1b. sendKey wiring: all composer inputs share the same hook        */
/* ------------------------------------------------------------------ */

const COMPOSERS = [
  "ui/src/components/pi/composer/PiFollowUpComposer.tsx",
  "ui/src/components/pi/composer/PiEmptyComposer.tsx",
]

test("every composer imports and uses useComposerEnter instead of hardcoding Enter handling", () => {
  for (const file of COMPOSERS) {
    const src = read(file)
    assert.match(src, /from "@\/pi\/headless\/useComposerEnter"/, `${file} must import shared Enter decision`)
    assert.match(src, /useComposerEnter\(\{/, `${file} must use useComposerEnter`)
    assert.doesNotMatch(src, /event\.key === "Enter"/, `${file} must not keep its own Enter branch`)
  }
})

test("sendKey flows from settings store to composer: PiSettingsHost provides prefs.sendKey, hook reads same key", () => {
  const hostSrc = read("ui/src/pi/hooks/PiSettingsHost.tsx")
  const prefsHook = read("ui/src/pi/hooks/usePiSettingsPrefs.ts")
  const context = read("ui/src/pi/headless/sendKeyContext.ts")
  const provider = read("ui/src/pi/headless/sendKeyProvider.tsx")
  const hook = read("ui/src/pi/headless/useComposerEnter.ts")
  assert.match(hostSrc, /const prefs = usePiSettingsPrefs\(\)/)
  assert.match(hostSrc, /<PiSendKeyProvider value=\{prefs\.sendKey\}>/)
  assert.match(prefsHook, /SETTINGS_STORAGE_KEY/)
  assert.match(context, /useContext\(PiSendKeyContext\)/)
  assert.match(provider, /normalizeSendKey\(value\)/)
  assert.match(hook, /const sendKey = usePiSendKey\(\)/)
  assert.match(hook, /decideComposerEnter\(/)
  assert.match(hook, /insertComposerNewline\(value, start, end\)/)
  assert.match(hook, /event\.preventDefault\(\)/)
  assert.match(hook, /el\.setSelectionRange\(at, at\)/)
  assert.match(hook, /isComposing: event\.nativeEvent\.isComposing/)
  assert.match(hook, /keyCode: event\.keyCode/)
})

/* ------------------------------------------------------------------ */
/* 2. Notification pure decisions                                     */
/* ------------------------------------------------------------------ */

const NOTIFY_FIELDS = {
  waiting: "notifyWaiting",
  done: "notifyComplete",
  error: "notifyError",
}

const gateOf = (patch) => host.notificationGateOf(settings.mergeSettingsPrefs(settings.createDefaultSettingsPrefs(), patch))

test("notification matrix: waiting / done / error x away-only / always x sound / badge / in-app", () => {
  const booleans = [false, true]
  for (const isWaiting of booleans) {
    for (const isComplete of booleans) {
      for (const isError of booleans) {
        for (const onlyWhenAway of booleans) {
          for (const withSound of booleans) {
            for (const withBadge of booleans) {
              for (const away of booleans) {
                const gate = gateOf({
                  notifyWaiting: isWaiting,
                  notifyComplete: isComplete,
                  notifyError: isError,
                  notifyOnlyWhenAway: onlyWhenAway,
                  notifySound: withSound,
                  notifyBadge: withBadge,
                })
                for (const kind of ["waiting", "done", "error"]) {
                  const enabled = kind === "waiting" ? isWaiting : kind === "done" ? isComplete : isError
                  const awayOk = !onlyWhenAway || away
                  const expected = enabled && awayOk
                  const notice = host.notificationNoticeOf(gate, kind, away)
                  assert.equal(Boolean(notice), expected, `notice ${kind} enabled=${enabled} awayOk=${awayOk}`)
                  if (notice) {
                    assert.equal(notice.level, kind === "waiting" ? "warning" : kind === "error" ? "error" : "success")
                    assert.equal(notice.title.toLowerCase().includes("session"), false, "notice copy must not include session name")
                  }
                  assert.equal(host.notificationSoundVisible(gate, kind, away), expected && withSound)
                  assert.equal(host.notificationBadgeVisible(gate, kind, away), expected && withBadge)
                }
              }
            }
          }
        }
      }
    }
  }
})

test("waiting notice: fires only on newly added keys; skips initial snapshot / unchanged set / closed keys", () => {
  assert.deepEqual(host.freshWaitingKeys(null, ["a", "b"]), [], "do not backfill waits already open on load")
  assert.deepEqual(host.freshWaitingKeys(["a"], ["a"]), [])
  assert.deepEqual(host.freshWaitingKeys(["a"], ["a", "b"]), ["b"])
  assert.deepEqual(host.freshWaitingKeys(["a", "b"], ["b", "c"]), ["c"], "one closing and another opening is still a new event")
  assert.deepEqual(host.freshWaitingKeys(["a"], []), [])
  const gate = gateOf({ notifyWaiting: true, notifyOnlyWhenAway: false, notifySound: true })
  assert.equal(host.notificationNoticeOf(gate, "waiting", false)?.title, "A task needs your response")
  assert.equal(host.notificationSoundVisible(gate, "waiting", false), true)
  assert.equal(host.notificationBadgeVisible(gate, "waiting", false), true)
  assert.equal(host.notificationNoticeOf(gateOf({ notifyWaiting: false }), "waiting", true), null)
})

test("R4 waiting notice baseline: wait for first real data; do not backfill already-open waits (including late live card); rebuild on reconnect", () => {
  const step = (ledger, ready, waitingKeys, knownKeys = []) => host.waitingNoticeStep(ledger, { ready, waitingKeys, knownKeys })
  // Before data arrives: empty set must not become baseline
  let r = step(null, false, [])
  assert.equal(r.ledger, null)
  assert.deepEqual(r.fresh, [])
  // auth_result arrives: peer room B is waiting; current room A wait is only in ledger (live card not here yet)
  r = step(r.ledger, true, ["dialog:B:1"], ["dialog:A:7", "dialog:B:1"])
  assert.deepEqual(r.fresh, [], "do not backfill waits open on load")
  // Current room snapshot arrives: live card dialog:A:7 appears, still old
  r = step(r.ledger, true, ["dialog:A:7", "dialog:B:1"], ["dialog:A:7", "dialog:B:1"])
  assert.deepEqual(r.fresh, [], "late current-room live card must not backfill")
  // Only genuinely new waits notify
  r = step(r.ledger, true, ["dialog:A:7", "dialog:B:1", "dialog:C:2"], ["dialog:A:7", "dialog:B:1", "dialog:C:2"])
  assert.deepEqual(r.fresh, ["dialog:C:2"])
  // After A:7 closes and disappears, reopening same id counts as new
  r = step(r.ledger, true, ["dialog:B:1", "dialog:C:2"], ["dialog:B:1", "dialog:C:2"])
  assert.deepEqual(r.fresh, [])
  r = step(r.ledger, true, ["dialog:A:7", "dialog:B:1", "dialog:C:2"], ["dialog:A:7", "dialog:B:1", "dialog:C:2"])
  assert.deepEqual(r.fresh, ["dialog:A:7"], "disappeared baseline key no longer suppresses new event")
  // Disconnect clears ledger; reconnect snapshot does not backfill
  r = step(r.ledger, false, [], ["dialog:A:7", "dialog:B:1", "dialog:C:2"])
  assert.equal(r.ledger, null)
  r = step(r.ledger, true, ["dialog:B:1"], ["dialog:A:7", "dialog:B:1", "dialog:C:2"])
  r = step(r.ledger, true, ["dialog:A:7", "dialog:B:1", "dialog:C:2"], ["dialog:A:7", "dialog:B:1", "dialog:C:2"])
  assert.deepEqual(r.fresh, [], "old waits returned on reconnect must not backfill")
})

test("R4 notice copy: waiting uses unified wording; coalesces duplicates and replaces old turn outcomes", () => {
  const gate = gateOf({ notifyWaiting: true, notifyComplete: true, notifyError: true, notifyOnlyWhenAway: false })
  const waiting = host.notificationNoticeOf(gate, "waiting", false)
  const done = host.notificationNoticeOf(gate, "done", false)
  const error = host.notificationNoticeOf(gate, "error", false)
  assert.equal(waiting.title, "A task needs your response")
  assert.equal(waiting.title.toLowerCase().includes("confirm"), false, "no longer says waiting for confirmation")
  assert.equal(waiting.dedupeKey, "notify:waiting")
  assert.equal(waiting.scope, host.WAITING_NOTICE_SCOPE)
  assert.equal(done.scope, host.TURN_END_NOTICE_SCOPE)
  assert.equal(error.scope, host.TURN_END_NOTICE_SCOPE)
  assert.notEqual(done.dedupeKey, error.dedupeKey)
  // Notice stack: same type merges to xN; done/error replace each other instead of queueing +1
  let state = core.emptyNotices()
  state = core.pushNotice(state, waiting, 0)
  state = core.pushNotice(state, waiting, 10)
  assert.equal(state.visible.length + state.queue.length, 1)
  assert.equal(state.visible[0].count, 2)
  state = core.pushNotice(core.emptyNotices(), error, 0)
  state = core.pushNotice(state, done, 10)
  assert.deepEqual(state.visible.map((item) => item.title), ["Task complete"])
  assert.deepEqual(state.queue, [], "older turn result is replaced by newer result")
  // Generic waiting copy stays unified across sidebar / inbox / status line / presence / notices
  for (const rel of [
    "ui/src/pi/model/settingsHost.ts",
    "ui/src/pi/model/inboxView.ts",
    "ui/src/pi/containers/InboxContainer.tsx",
    "ui/src/relay/attention.ts",
    "ui/src/relay/roomStatus.ts",
    "ui/src/relay/presence.ts",
  ]) {
    const src = read(rel)
    assert.doesNotMatch(src, /"A task is waiting for your confirmation"|"Waiting for you to handle"|"Popup waiting for handling"/, rel)
  }
})

test("waiting chime uses a distinct tone pattern different from done / error", () => {
  const waiting = sound.toneSpecsFor("waiting")
  assert.equal(waiting.length, 2)
  assert.ok(waiting.every((tone) => tone.to >= tone.from), "waiting tones ascend like a question")
  assert.notDeepEqual(waiting, sound.toneSpecsFor("done"))
  assert.notDeepEqual(waiting, sound.toneSpecsFor("error"))
})

test("notification wiring: host consumes waiting keys; hook plays in-app notice and chime on new keys", () => {
  const hostSrc = read("ui/src/pi/hooks/PiSettingsHost.tsx")
  const hook = read("ui/src/pi/hooks/useCompletionNotice.ts")
  const gallery = read("ui/src/pi/dev/LiveRoute.tsx")
  assert.match(hostSrc, /const attention = useAttentionState\(relay\)/)
  assert.match(
    hostSrc,
    /useWaitingNotice\(relay, \{\s*gate,\s*enabled: notifications,\s*waitingKeys: attention\.waitingKeys,\s*knownKeys: attention\.knownWaitingKeys,\s*ready: relay\.authed,\s*\}\)/,
  )
  assert.match(hostSrc, /knownWaitingKeys: waitingKeysOf\(attentionItemsOf\(\{ \.\.\.snapshot, currentRoomId: "", dialogs: \[\], uiPrompt: null \}\)\)/)
  assert.match(hook, /export function useWaitingNotice/)
  assert.match(hook, /waitingNoticeStep\(ledgerRef\.current, \{ ready, waitingKeys, knownKeys \}\)/)
  assert.match(hook, /notificationNoticeOf\(gate, "waiting", away\)/)
  assert.match(hook, /playCompletionSound\("waiting", \{ enabled: gate\.sound, requireAway: gate\.onlyWhenAway \}\)/)
  assert.match(hook, /notificationSoundVisible\(gate, "waiting", away\)/)
  assert.match(hook, /if \(!enabled \|\| step\.fresh\.length === 0\) return/)
  // Gallery controlled events: done / error = turnEnd; waiting = new ui_prompt after mount.
  assert.match(gallery, /kind === "done" \|\| kind === "error" \|\| kind === "waiting"/)
  assert.match(gallery, /uiPrompt: \{ kind: "confirm", title: "Waiting for your confirmation \(gallery controlled event\)"/)
  assert.match(gallery, /pushNotice: noticeStore\.push/)
  assert.match(gallery, /notices: noticeState\.visible/)
})

test("disabled toggles emit no notice, sound, or badge for waiting / done / error", () => {
  const off = gateOf({
    notifyWaiting: false,
    notifyComplete: false,
    notifyError: false,
    notifySound: true,
    notifyOnlyWhenAway: false,
    notifyBadge: true,
  })
  for (const kind of ["waiting", "done", "error"]) {
    assert.equal(host.notificationNoticeOf(off, kind, false), null, `${kind} in-app notice disabled`)
    assert.equal(host.notificationSoundVisible(off, kind, false), false, `${kind} sound disabled`)
    assert.equal(host.notificationBadgeVisible(off, kind, true), false, `${kind} badge disabled`)
  }
})
