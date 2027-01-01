// Pi-Remote settings v2 · host consumption wiring guards (pure Node, no browser).
// Ensures the host genuinely consumes local preferences:
//   - PiApp and #/live both mount PiSettingsHost;
//   - default device, 4 notification channels, shortcuts, and privacy data attributes are wired;
//   - privacy CSS covers desktop and mobile titles/summaries and reveals on hover/focus;
//   - all 16 shortcut actions have dispatcher branches;
//   - never requests system notification permission proactively or modifies real data.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

const FILES = {
  piApp: "ui/src/pi/PiApp.tsx",
  connected: "ui/src/pi/PersonalRelay.tsx",
  liveRoute: "ui/src/pi/dev/LiveRoute.tsx",
  host: "ui/src/pi/hooks/PiSettingsHost.tsx",
  prefsHook: "ui/src/pi/hooks/usePiSettingsPrefs.ts",
  noticeHook: "ui/src/pi/hooks/useCompletionNotice.ts",
  pure: "ui/src/pi/model/settingsHost.ts",
  headlessRoot: "ui/src/pi/headless/root.tsx",
  privacyContext: "ui/src/pi/headless/privacyContext.ts",
  privacyProvider: "ui/src/pi/headless/privacy.tsx",
  privacyCss: "ui/src/pi/styles/privacy.css",
  pageTitle: "ui/src/chat/hooks.ts",
  badge: "ui/src/chat/composer/faviconBadge.ts",
  sound: "ui/src/chat/composer/sound.ts",
  soundDecision: "ui/src/chat/composer/soundDecision.ts",
  sidebarLocal: "ui/src/pi/sidebar/useSidebarLocal.ts",
  shortcutsLogic: "ui/src/pi/settings/pages/shortcutsLogic.ts",
  settingsModel: "ui/src/pi/settings/model.ts",
  privacyPage: "ui/src/pi/settings/pages/PrivacyPage.tsx",
  mobilePrivacyPage: "ui/src/pi/settings/mobile/pages/PrivacyPage.tsx",
}
const code = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, stripComments(read(file))]))

const types = await import("../ui/src/pi/settings/types.ts")
const model = await import("../ui/src/pi/settings/model.ts")
const hostLogic = await import("../ui/src/pi/model/settingsHost.ts")
const shortcutsLogic = await import("../ui/src/pi/settings/pages/shortcutsLogic.ts")

/* ------------------------------------------------------------------ entry wiring */

test("product entry PiApp mounts PiSettingsHost without legacy notification hooks", () => {
  assert.match(code.piApp, /<PersonalRelay formFactorState=\{formFactorState\} entry=\{entry\}/)
  assert.match(code.connected, /const relay = useRelay\(entry\.account, entry\.phoneEntry\)/)
  assert.match(code.connected, /from "@\/pi\/hooks\/PiSettingsHost"/)
  assert.match(code.connected, /<PiSettingsHost\b[^>]*relay=\{relay\}[^>]*ui=\{ui\}[^>]*act=\{act\}/, "PiSettingsHost must receive relay / ui / act")
  assert.match(code.connected, /<CursorApp \{\.\.\.app\} \/>/, "UI tree remains inside PiSettingsHost")
  assert.doesNotMatch(code.piApp + code.connected, /useCompletionBadge\(|useCompletionSound\(|usePageTitle\(/, "PiApp must not wire notification hooks separately")
  assert.match(code.piApp, /import "@\/pi\/styles\/privacy\.css"/, "product entry must load privacy styles")
})

test("dev gallery #/live mounts PiSettingsHost on both stage and device branches with static side effects disabled", () => {
  assert.match(code.liveRoute, /from "@\/pi\/hooks\/PiSettingsHost"/)
  const hosts = code.liveRoute.match(/<PiSettingsHost\b[\s\S]*?>/g) ?? []
  assert.equal(hosts.length, 2, "both #/live branches must mount PiSettingsHost")
  assert.match(code.liveRoute, /notifications=\{interactive\}/, "static stage disables notifications")
  assert.match(code.liveRoute, /shortcuts=\{interactive\}/, "static stage disables shortcuts")
  assert.match(code.liveRoute, /defaultDevice=\{interactive\}/, "static stage disables default device selection")
  assert.match(code.liveRoute, /import "@\/pi\/styles\/privacy\.css"/)
})

test("gallery fake relay selectDevice updates state so default device selection is observable", () => {
  assert.match(code.liveRoute, /const \[devicePick, setDevicePick\] = useState<string \| null>\(null\)/)
  assert.match(code.liveRoute, /const selectDevice = useCallback\(\(id: string\) => \{\s*setDevicePick\(id\)/)
  assert.match(code.liveRoute, /selectedDeviceId = devicePick \?\? fake\.selectedDeviceId/)
  assert.match(code.liveRoute, /selectedDevice, selectDevice/)
})

/* ------------------------------------------------------------------ default device */

test("default device wiring runs only after auth via pure helper and tracks manual selection", () => {
  assert.match(code.host, /useDefaultDeviceSelection\(relay, prefs, defaultDevice\)/)
  assert.match(code.host, /if \(!enabled \|\| !authed\) return/, "skips auto-select before auth")
  assert.match(code.host, /defaultDevicePickOf\(\{/)
  assert.match(code.host, /manual: manual\.current/)
  assert.match(code.host, /appliedDefaultId: applied\.current/)
  assert.match(code.host, /selectDevice\(pick\)/)
  // Manual pick detection: selectedDeviceId changed after user interaction.
  assert.match(code.host, /window\.addEventListener\("pointerdown", mark/)
  assert.match(code.host, /window\.addEventListener\("keydown", mark/)
  assert.match(code.host, /current !== applied\.current && interacted\.current/)
})

/* ------------------------------------------------------------------ notifications */

test("all four notification consumers read from the same gate", () => {
  assert.match(code.host, /notificationGateOf\(prefs\)/)
  assert.match(code.host, /usePageTitle\(relay, waitingVisible/)
  assert.match(code.host, /completion: notifications && titleCompletionEnabled\(gate\)/)
  assert.match(code.host, /privacy: gate\.privacy/)
  assert.match(code.host, /always: !gate\.onlyWhenAway/)
  assert.match(code.host, /useCompletionBadge\(relay, waitingVisible/)
  assert.match(code.host, /enabled: notifications && gate\.badge/)
  assert.match(code.host, /waitingEnabled: gate\.waiting/)
  assert.match(code.host, /doneEnabled: gate\.complete/)
  assert.match(code.host, /errorEnabled: gate\.error/)
  assert.match(code.host, /useCompletionSound\(relay, \{\s*enabled: notifications && gate\.sound/)
  assert.match(code.host, /useCompletionNotice\(relay, \{ gate, enabled: notifications \}\)/)
  assert.match(code.noticeHook, /const kind = signal\.error \? "error" : "done"/)
  assert.match(code.noticeHook, /notificationNoticeOf\(gate, kind, away\)/)
  assert.match(code.noticeHook, /notificationSystemVisible\(gate, kind, away\)/)
  assert.match(code.noticeHook, /const pushNotice = relay\.pushNotice/)
  assert.match(code.noticeHook, /pushNotice\(\{ \.\.\.notice, context:/)
})

test("notification hooks accept preference options while keeping legacy defaults", () => {
  assert.match(code.pageTitle, /export interface UsePageTitleOptions/)
  assert.match(code.pageTitle, /completion = true, privacy = false, always = false/)
  assert.match(code.pageTitle, /room: privacy \? "" : room \? roomTitle\(room\) : ""/)
  assert.match(code.badge, /export interface UseCompletionBadgeOptions/)
  assert.match(code.badge, /enabled = true, waitingEnabled = true, doneEnabled = true, errorEnabled = true, onlyWhenAway = true/)
  assert.match(code.badge, /const waitingCount = enabled && waitingEnabled \? waiting : 0/)
  assert.match(code.sound, /export interface UseCompletionSoundOptions/)
  assert.match(code.sound, /const soundEnabled = enabled \?\? completionSoundEnabled\(\)/)
  assert.match(code.soundDecision, /enabled\?: boolean/)
  assert.match(code.soundDecision, /awayOnly\?: boolean/)
  assert.match(code.soundDecision, /input\.awayOnly === false \|\| input\.away/)
})

test("disabled notification preferences suppress reminders (pure logic)", () => {
  const prefs = model.createDefaultSettingsPrefs()
  const gate = hostLogic.notificationGateOf(prefs)
  assert.equal(gate.complete, false)
  assert.equal(gate.sound, false)
  assert.equal(hostLogic.notificationSoundVisible(gate, "done", true), false)
  assert.equal(hostLogic.notificationBadgeVisible(gate, "done", true), false)
  assert.equal(hostLogic.notificationNoticeOf(gate, "done", true), null)
  const soundOn = hostLogic.notificationGateOf(model.mergeSettingsPrefs(prefs, { notifySound: true, notifyComplete: true }))
  assert.equal(hostLogic.notificationSoundVisible(soundOn, "done", false), false, "away-only default stays silent while focused")
  assert.equal(
    hostLogic.notificationSoundVisible(hostLogic.notificationGateOf(model.mergeSettingsPrefs(prefs, { notifySound: true, notifyComplete: true, notifyOnlyWhenAway: false })), "done", false),
    true,
    "always mode plays even while focused",
  )
})

/* ------------------------------------------------------------------ privacy */

test("privacy mode sets data-pi-privacy on root and mirrors <html>", () => {
  assert.equal(Object.hasOwn(model.DEFAULT_SETTINGS_PREFS, "privacyMode"), true)
  assert.equal(model.DEFAULT_SETTINGS_PREFS.privacyMode, false)

  assert.match(code.privacyContext, /export const PiPrivacyContext = createContext\(false\)/)
  assert.match(code.privacyContext, /export function usePiPrivacy\(\)/)
  assert.match(code.privacyProvider, /<PiPrivacyContext\.Provider value=\{value\}>/)

  assert.match(code.headlessRoot, /const privacy = usePiPrivacy\(\)/)
  assert.match(code.headlessRoot, /data-pi-privacy=\{privacy \? "on" : undefined\}/)
  assert.match(code.headlessRoot, /if \(privacy\) el\.setAttribute\("data-pi-privacy", "on"\)/)
  assert.match(code.headlessRoot, /el\.removeAttribute\("data-pi-privacy"\)/)
  assert.match(code.host, /<PiPrivacyProvider value=\{gate\.privacy\}>/)
})

test("privacy CSS blurs desktop/mobile titles & summaries and reveals on hover/focus", () => {
  const css = code.privacyCss
  for (const selector of [
    ".sb-row-title",
    ".sb-bubble-title",
    ".pm-row-title",
    ".pm-row-line2",
    ".pm-drawer-session-title",
    ".pm-topbar-title-chat",
    '[data-slot="titlebar-title"]',
  ]) {
    assert.ok(css.includes(selector), `privacy CSS missing ${selector}`)
  }
  assert.match(css, /filter: blur\(/)
  assert.match(css, /\.sb-row-title:hover/)
  assert.match(css, /\.sb-row:focus-within \.sb-row-title/)
  assert.match(css, /filter: none;/)
  assert.match(css, /\[data-pi-privacy="on"\]/, "privacy styles must be gated by root attribute")
})

test("settings privacy toggle writes local pref on desktop & mobile without touching settings_set bridge", () => {
  for (const [label, page] of [
    ["desktop", code.privacyPage],
    ["mobile", code.mobilePrivacyPage],
  ]) {
    assert.match(page, /prefs\.privacyMode/, `${label} privacy switch must read local pref`)
    assert.match(page, /act\.setPref\("privacyMode"/, `${label} privacy switch must write local pref`)
    assert.match(page, /Blurs session titles and summaries on this device/, `${label} privacy switch must explain local-only redaction`)
    assert.doesNotMatch(page, /status="reserved"/, `${label} privacy switch must not stay reserved`)
    assert.doesNotMatch(page, /writer\.save\("privacyMode"/, `${label} privacy mode must not go through settings_set`)
  }
})

/* ------------------------------------------------------------------ shortcuts */

test("all 16 shortcut actions have host dispatcher branches and route entries", () => {
  const ids = types.SETTINGS_SHORTCUT_ACTIONS.map((action) => action.id)
  assert.equal(ids.length, 16)
  for (const id of ids) {
    assert.ok(id in shortcutsLogic.SHORTCUT_ACTION_ROUTES, `${id} missing route mapping`)
    assert.match(code.host, new RegExp(`case "${id}":`), `host dispatcher missing ${id}`)
  }
  assert.match(code.shortcutsLogic, /export function shortcutConflictsOf/)
  assert.match(code.host, /shortcutHitOf\(/)
  assert.match(code.host, /shortcutBlockedByOverlay/)
  assert.match(code.host, /shortcutBlockedByFocus/)
  assert.match(code.host, /focusKindOf\(event\.target\)/)
  assert.match(code.host, /window\.addEventListener\("keydown", onKeyDown\)/)
})

test("shortcuts yield when settings, menu, sheet, dialog, or palette is open", () => {
  assert.match(code.host, /settings: current\.ui\.view === "settings"/)
  assert.match(code.host, /menu: !!current\.ui\.menu/)
  assert.match(code.host, /sheet: !!current\.ui\.sheet/)
  assert.match(code.host, /dialog: !!current\.ui\.dialog/)
  assert.match(code.host, /palette: current\.ui\.paletteOpen/)
  assert.match(code.host, /if \(event\.defaultPrevented\) return/, "skips keys already handled by sub-shell")
  assert.match(code.host, /if \(current\.keyboardOpen && !shortcutHasStrongModifier\(hit\.keys\)\) return/)
  assert.match(code.host, /isInteractiveTarget\(event\.target\) && !shortcutHasStrongModifier/)
})

test("browser-reserved shortcuts notify once per combo", () => {
  assert.match(code.host, /hit\.browserConflict && !hinted\.current\.has\(hit\.signature\)/)
  assert.match(code.host, /hinted\.current\.add\(hit\.signature\)/)
  assert.match(code.host, /browserShortcutHintOf\(hit\)/)
  assert.match(code.pure, /Settings › Shortcuts/)
})

test("archive/pin persist in local store and sync across sidebar instances in the same tab", () => {
  assert.match(code.host, /useSidebarLocalState\(relay\.serverName \|\| "local", relay\.selectedDeviceId \?\? "", relay\.sidebarOwner\)/)
  assert.match(code.host, /sidebar\.togglePin\(key\)/)
  assert.match(code.host, /sidebar\.toggleArchive\(key\)/)
  assert.match(code.sidebarLocal, /const localListeners = new Set/)
  assert.match(code.sidebarLocal, /publishSidebarLocal\(next\)/)
  assert.match(code.sidebarLocal, /window\.addEventListener\("storage", onStorage\)/)
})

/* ------------------------------------------------------------------ safety / boundaries */

test("host and notification hooks never request permissions proactively or register ServiceWorker", () => {
  for (const key of ["host", "prefsHook", "piApp", "liveRoute"]) {
    assert.doesNotMatch(code[key], /Notification\.requestPermission|new Notification\(|serviceWorker\.register/, `${FILES[key]} must not request or spawn system notifications`)
  }
  assert.doesNotMatch(code.noticeHook, /Notification\.requestPermission|serviceWorker\.register/, "noticeHook must not request permission or register SW")
  assert.match(code.noticeHook, /Notification\.permission !== "granted"/, "system notifications trigger only when already granted")
  assert.match(code.noticeHook, /relay\.pushNotice/, "in-app notices use existing notice stack")
})

test("host reads pi_remote_pi_settings_v2 read-only", () => {
  assert.equal(model.SETTINGS_STORAGE_KEY, "pi_remote_pi_settings_v2")
  assert.match(code.prefsHook, /SETTINGS_STORAGE_KEY/)
  assert.match(code.prefsHook, /storage\.getItem\(/)
  assert.doesNotMatch(code.prefsHook, /storage\.setItem\(|localStorage\.setItem\(/, "host must not write back settings prefs")
  assert.match(code.host, /usePiSettingsPrefs\(\)/)
})
