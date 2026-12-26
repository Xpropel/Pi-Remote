// Pi-Remote settings v2 · host consumption pure logic (Node, no browser).
//
// Pins four preference -> host decision contracts:
//   - privacyMode is a local preference (default false, normalized per field, storage round-trip);
//   - default device auto-selects only when online, no current selection (or offline), and not manually picked, once per id;
//   - notification gates: waiting/error/complete x onlyWhenAway/always x sound/badge; privacy mode omits body;
//   - shortcuts: preference keycaps -> event match (modifier-order agnostic), browser reserved keys, input/overlay guards.
import test from "node:test"
import assert from "node:assert/strict"

const host = await import("../ui/src/pi/model/settingsHost.ts")
const model = await import("../ui/src/pi/settings/model.ts")

const prefsOf = (patch = {}) => model.mergeSettingsPrefs(model.createDefaultSettingsPrefs(), patch)
const gateOf = (patch = {}) => host.notificationGateOf(prefsOf(patch))
const key = (k, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

/* ------------------------------------------------------------------ Local preferences */

test("privacyMode: defaults off, normalizes per field, round-trips storage, falls back on bad values", () => {
  const defaults = model.createDefaultSettingsPrefs()
  assert.equal(defaults.privacyMode, false)
  assert.equal(model.DEFAULT_SETTINGS_PREFS.privacyMode, false)

  const on = model.setSettingsPref(defaults, "privacyMode", true)
  assert.equal(on.privacyMode, true)
  assert.equal(defaults.privacyMode, false, "pure function must not mutate input")

  const parsed = model.parseSettingsLocal({ v: 1, prefs: { privacyMode: true }, updatedAt: 7 })
  assert.equal(parsed.prefs.privacyMode, true)
  assert.equal(parsed.prefs.notifyWaiting, true, "other fields fall back to defaults")
  assert.equal(model.parseSettingsLocal({ v: 1, prefs: { privacyMode: "yes" } }).prefs.privacyMode, false)
  assert.equal(model.parseSettingsLocal({ v: 1, prefs: {} }).prefs.privacyMode, false, "missing legacy field defaults off")

  const storage = new Map()
  const fake = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
  }
  assert.equal(model.saveSettingsLocal(fake, on), true)
  const reread = model.loadSettingsLocal(fake).prefs
  assert.equal(reread.privacyMode, true)
  assert.equal(host.readPiSettingsPrefs(fake).privacyMode, true)
  assert.equal(host.readPiSettingsPrefs(null).privacyMode, false)
})

/* ------------------------------------------------------------------ Default device */

test("default device: auto-selects only when online with no/offline selection; skips when manual, already applied, or offline", () => {
  const devices = [
    { id: "d-mbp", online: true },
    { id: "d-win", online: false },
  ]
  const base = { devices, selectedDeviceId: null, defaultDeviceId: "d-mbp", manual: false, appliedDefaultId: null }
  assert.equal(host.defaultDevicePickOf(base), "d-mbp", "no selection -> pick default device")
  assert.equal(host.defaultDevicePickOf({ ...base, selectedDeviceId: "d-win" }), "d-mbp", "current selection offline -> pick default")
  assert.equal(host.defaultDevicePickOf({ ...base, selectedDeviceId: "d-nope" }), "d-mbp", "current selection missing -> treated as offline")
  assert.equal(host.defaultDevicePickOf({ ...base, selectedDeviceId: "d-mbp" }), null, "already selected -> no-op")
  assert.equal(
    host.defaultDevicePickOf({ ...base, devices: [...devices, { id: "d-studio", online: true }], selectedDeviceId: "d-studio" }),
    null,
    "another online device selected -> keep user choice",
  )
  assert.equal(host.defaultDevicePickOf({ ...base, manual: true }), null, "manually chosen this session -> do not override")
  assert.equal(host.defaultDevicePickOf({ ...base, appliedDefaultId: "d-mbp" }), null, "apply same default device only once")
  assert.equal(host.defaultDevicePickOf({ ...base, defaultDeviceId: "" }), null, "no default device configured")
  assert.equal(host.defaultDevicePickOf({ ...base, defaultDeviceId: "d-win" }), null, "default device offline")
  assert.equal(host.defaultDevicePickOf({ ...base, autoConnectDevice: false }), null, "skipped when auto-connect is disabled")
})

test("auto-archive: autoArchiveCutoffMsOf and effectiveSidebarArchivesOf skip online/active/pinned/timestamp-less sessions", () => {
  const now = Date.UTC(2026, 10, 15, 0, 0, 0)
  const dayMs = 86_400_000
  assert.equal(host.autoArchiveCutoffMsOf("never", now), null)
  assert.equal(host.autoArchiveCutoffMsOf("7d", now), now - 7 * dayMs)
  assert.equal(host.autoArchiveCutoffMsOf("30d", now), now - 30 * dayMs)

  const archives = host.effectiveSidebarArchivesOf({
    manualArchives: ["d::manual"],
    autoArchive: "7d",
    now,
    pins: ["d::pinned-list"],
    sessions: [
      { key: "d::stale", updatedAt: now - 8 * dayMs },
      { key: "d::fresh", updatedAt: now - 2 * dayMs },
      { key: "d::active", updatedAt: now - 10 * dayMs, active: true },
      { key: "d::online", updatedAt: now - 10 * dayMs, online: true },
      { key: "d::pinned-flag", updatedAt: now - 10 * dayMs, pinned: true },
      { key: "d::pinned-list", updatedAt: now - 10 * dayMs },
      { key: "d::no-ts", updatedAt: 0 },
      { key: "d::manual", updatedAt: now - 1 * dayMs },
    ],
  })
  assert.deepEqual(archives, ["d::manual", "d::stale"])
})

/* ------------------------------------------------------------------ Notifications */

test("notification gates: waiting / error / complete x away-only / always x sound / badge", () => {
  const gate = gateOf()
  assert.deepEqual(gate, {
    waiting: true,
    error: true,
    complete: false,
    onlyWhenAway: true,
    sound: false,
    badge: true,
    system: false,
    privacy: false,
  })

  // System desktop notification sends only when enabled and away
  const sysOn = gateOf({ notifySystem: true })
  assert.equal(sysOn.system, true)
  assert.equal(host.notificationSystemVisible(sysOn, "waiting", true), true)
  assert.equal(host.notificationSystemVisible(sysOn, "waiting", false), false)
  assert.equal(host.notificationSystemVisible(sysOn, "done", true), false)

  // Complete defaults off; waiting and error stay on.
  assert.equal(host.notificationEventOn(gate, "done"), false)
  assert.equal(host.notificationEventOn(gate, "error"), true)
  assert.equal(host.notificationEventOn(gate, "waiting"), true)

  const allOn = gateOf({ notifyComplete: true, notifySound: true })
  assert.equal(host.notificationBadgeVisible(allOn, "done", true), true)
  assert.equal(host.notificationBadgeVisible(allOn, "done", false), false, "away-only: no badge while active")
  assert.equal(host.notificationSoundVisible(allOn, "done", false), false, "away-only: silent while active")
  assert.equal(host.notificationSoundVisible(allOn, "done", true), true)

  const always = gateOf({ notifyComplete: true, notifySound: true, notifyOnlyWhenAway: false })
  assert.equal(host.notificationBadgeVisible(always, "done", false), true, "always: badge shown while active")
  assert.equal(host.notificationSoundVisible(always, "done", false), true, "always: plays while active")
  assert.equal(host.notificationAwayOk(always, false), true)

  const badgeOff = gateOf({ notifyComplete: true, notifyBadge: false })
  assert.equal(host.notificationBadgeVisible(badgeOff, "done", true), false, "badge off -> no tab alert")
  assert.equal(host.titleWaitingCountOf(badgeOff, 3), 0, "badge off -> waiting prefix off")
  const waitingOff = gateOf({ notifyWaiting: false })
  assert.equal(host.titleWaitingCountOf(waitingOff, 3), 0)
  assert.equal(host.titleWaitingCountOf(allOn, 3), 3)
  // Away-only applies to waiting badge as well; always keeps it visible.
  assert.equal(host.notificationBadgeVisible(allOn, "waiting", false), false)
  assert.equal(host.notificationBadgeVisible(gateOf({ notifyOnlyWhenAway: false }), "waiting", false), true)

  const errorOff = gateOf({ notifyError: false, notifyComplete: true })
  assert.equal(host.notificationEventOn(errorOff, "error"), false)
  assert.equal(host.notificationBadgeVisible(errorOff, "error", true), false)
})

test("privacy mode: title omits session body; in-app notices carry event type only", () => {
  const normal = gateOf({ notifyComplete: true })
  const privacy = gateOf({ notifyComplete: true, privacyMode: true })
  assert.equal(host.titleRoomOf("Fix login button", normal), "Fix login button")
  assert.equal(host.titleRoomOf("Fix login button", privacy), "", "title hides body in privacy mode")

  const notice = host.notificationNoticeOf(normal, "done", true)
  assert.deepEqual(notice, { level: "success", title: "Task complete", dedupeKey: "notify:done", scope: "notify:turn-end" })
  assert.deepEqual(host.notificationNoticeOf(privacy, "done", true), notice, "privacy mode keeps identical notice copy (already body-free)")
  assert.deepEqual(host.notificationNoticeOf(normal, "error", true), { level: "error", title: "Turn error", dedupeKey: "notify:error", scope: "notify:turn-end" })
  assert.equal(host.notificationNoticeOf(normal, "done", false), null, "away-only: no in-app notice while active")
  assert.deepEqual(host.notificationNoticeOf(gateOf({ notifyComplete: true, notifyOnlyWhenAway: false }), "done", false), notice)
  assert.equal(host.notificationNoticeOf(gateOf({ notifyComplete: false }), "done", true), null)
  assert.equal(host.notificationNoticeOf(gateOf({ notifyError: false }), "error", true), null)
})

/* ------------------------------------------------------------------ Shortcuts */

test("shortcuts: 16 default actions, custom binding match, modifier-order agnostic, skips IME composing and repeats", () => {
  const defaults = model.defaultSettingsShortcuts()
  const bindings = host.shortcutBindingsOf(defaults)
  assert.equal(bindings.length, 16)
  assert.deepEqual(
    bindings.map((item) => item.id),
    [
      "newSession",
      "globalSearch",
      "archiveSession",
      "pinSession",
      "previousSession",
      "nextSession",
      "toggleSidebar",
      "openSettings",
      "sendMessage",
      "insertNewline",
      "stopGeneration",
      "switchModel",
      "cycleThinkingLevel",
      "toggleThinkingBlock",
      "queueSend",
      "steerSend",
    ],
  )
  assert.equal(bindings[0].route, "new-session")
  assert.equal(bindings[8].route, "composer.send")

  assert.equal(host.shortcutHitOf(defaults, key("N", { metaKey: true }), "mac").id, "newSession")
  assert.equal(host.shortcutHitOf(defaults, key("k", { metaKey: true }), "mac").id, "globalSearch")
  assert.equal(host.shortcutHitOf(defaults, key("k", { ctrlKey: true }), "other").id, "globalSearch")
  assert.equal(host.shortcutHitOf({ ...defaults, globalSearch: ["Ctrl", "A"] }, key("k", { ctrlKey: true }), "other"), null)
  assert.equal(host.shortcutHitOf({ ...defaults, newSession: ["Ctrl", "K"] }, key("k", { ctrlKey: true }), "other").id, "newSession")
  assert.equal(host.shortcutHitOf(defaults, key("Enter"), "mac").id, "sendMessage")
  assert.equal(host.shortcutHitOf(defaults, key("Enter", { shiftKey: true }), "mac").id, "insertNewline")
  assert.equal(host.shortcutHitOf(defaults, key("Escape"), "mac").id, "stopGeneration")
  assert.equal(host.shortcutHitOf(defaults, key("o", { ctrlKey: true }), "other").id, "toggleThinkingBlock")

  // Custom binding: Ctrl+Alt+N; modifier order in storage is ignored
  const custom = model.mergeSettingsPrefs(prefsOf(), { shortcuts: { ...defaults, newSession: ["⌥", "Ctrl", "N"] } }).shortcuts
  assert.equal(host.shortcutHitOf(custom, key("N", { ctrlKey: true, altKey: true }), "other").id, "newSession")
  assert.equal(host.shortcutHitOf(custom, key("N", { metaKey: true }), "mac"), null, "default binding replaced (no Cmd+N in map)")

  assert.equal(host.shortcutHitOf(defaults, key("N", { metaKey: true, isComposing: true }), "mac"), null)
  assert.equal(host.shortcutHitOf(defaults, key("N", { metaKey: true, keyCode: 229 }), "mac"), null)
  assert.equal(host.shortcutHitOf(defaults, key("N", { metaKey: true, repeat: true }), "mac"), null)
  assert.equal(host.shortcutHitOf(defaults, key("Shift", { shiftKey: true }), "mac"), null, "modifier-only key never fires")
})

test("shortcuts: browser reserved key detection and hint text", () => {
  assert.equal(host.browserShortcutConflictOf(["⌘", "N"], "mac"), true)
  assert.equal(host.browserShortcutConflictOf(["Ctrl", "N"], "other"), true)
  assert.equal(host.browserShortcutConflictOf(["⌘", "N"], "other"), false, "platform-scoped")
  assert.equal(host.browserShortcutConflictOf(["Ctrl", "L"], "other"), true, "Ctrl+L = address bar")
  assert.equal(host.browserShortcutConflictOf(["Ctrl", "L"], "mac"), false, "Ctrl+L is not browser-reserved on mac")
  assert.equal(host.browserShortcutConflictOf(["Ctrl", "Shift", "N"], "other"), false)

  const bindings = host.shortcutBindingsOf(model.defaultSettingsShortcuts())
  const newSession = host.shortcutHitOf(model.defaultSettingsShortcuts(), key("N", { metaKey: true }), "mac")
  assert.equal(newSession.browserConflict, true)
  assert.match(host.browserShortcutHintOf(newSession), /⌘N/)
  assert.match(host.browserShortcutHintOf(newSession), /Settings › Shortcuts/)
  // Text keys join with '+', mac modifier symbols stay compact
  assert.match(host.browserShortcutHintOf({ ...newSession, keys: ["Ctrl", "L"] }), /Shortcut Ctrl\+L conflicts/)
  assert.match(host.browserShortcutHintOf({ ...newSession, keys: ["Ctrl", "Shift", "O"] }), /Shortcut Ctrl\+Shift\+O conflicts/)
  assert.match(host.browserShortcutHintOf({ ...newSession, keys: ["⇧", "⌘", "O"] }), /Shortcut ⇧⌘O conflicts/)
  assert.equal(bindings.find((item) => item.id === "newSession").keys.join(""), "⌘N")
})

test("shortcut focus guard: inputs claim typing keys, composer keeps Esc, strong modifiers still dispatch", () => {
  assert.equal(host.shortcutBlockedByFocus(["Enter"], "composer"), true)
  assert.equal(host.shortcutBlockedByFocus(["⇧", "Enter"], "composer"), true)
  assert.equal(host.shortcutBlockedByFocus(["Esc"], "composer"), false, "Esc in composer still stops generation")
  assert.equal(host.shortcutBlockedByFocus(["⇧", "Tab"], "composer"), false, "Shift+Tab does not insert text (cycles thinking level)")
  assert.equal(host.shortcutBlockedByFocus(["⇧", "Tab"], "editable"), true, "Shift+Tab in plain inputs stays form navigation")
  assert.equal(host.shortcutBlockedByFocus(["Esc"], "editable"), true, "Esc in rename/search inputs belongs to the input")
  assert.equal(host.shortcutBlockedByFocus(["⌘", "K"], "editable"), false, "Cmd combos still dispatch inside inputs")
  assert.equal(host.shortcutBlockedByFocus(["Ctrl", "N"], "editable"), false)
  assert.equal(host.shortcutBlockedByFocus(["Enter"], "other"), false)
})

test("shortcuts: yield when menu / dialog / sheet / palette / settings overlay is open", () => {
  const closed = { menu: false, sheet: false, dialog: false, palette: false, settings: false }
  assert.equal(host.shortcutBlockedByOverlay(closed), false)
  for (const field of ["menu", "sheet", "dialog", "palette", "settings"]) {
    assert.equal(host.shortcutBlockedByOverlay({ ...closed, [field]: true }), true, `yields while ${field} is open`)
  }
})

test("privacy retention: retentionCutoffMsOf and filterSessionsByRetention keep live/current sessions safe", () => {
  const now = new Date("2026-11-15T12:00:00Z").getTime()
  assert.equal(host.retentionCutoffMsOf("forever", now), null)
  const cutoff30 = host.retentionCutoffMsOf("30d", now)
  assert.equal(typeof cutoff30, "number")

  const dayMs = 24 * 60 * 60 * 1000
  const sessions = [
    { id: "recent", updatedAt: now - 5 * dayMs, online: false, busy: false },
    { id: "stale-offline", updatedAt: now - 60 * dayMs, online: false, busy: false },
    { id: "stale-current", updatedAt: now - 60 * dayMs, online: false, busy: false },
    { id: "stale-online", updatedAt: now - 60 * dayMs, online: true, busy: false },
    { id: "stale-busy", updatedAt: now - 60 * dayMs, online: false, busy: true },
    { id: "no-timestamp", updatedAt: 0, online: false, busy: false },
  ]
  const filtered = host.filterSessionsByRetention(sessions, "30d", now, "stale-current")
  assert.deepEqual(
    filtered.map((s) => s.id),
    ["recent", "stale-current", "stale-online", "stale-busy", "no-timestamp"],
  )
  assert.equal(host.filterSessionsByRetention(sessions, "forever", now, "recent").length, sessions.length)
})
