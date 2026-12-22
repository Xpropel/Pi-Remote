// Settings v2 · Round 5 regression fixes (pure Node, no browser):
//   1. MULTI-01 cross-tab per-field merge: tab A changes appearance, tab B changes unrelated pref, both persist; shortcuts merge per action;
//   2. storage event sync (source wiring) without full-object overwrite;
//   3. OFFLINE-01 / OFFLINE-02: usage shows cached state and locks segments when offline; model refresh is disabled with reason;
//   4. LAYOUT-01 / VIS-01: long-string wrapping and add-device row containment.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const model = await import("../ui/src/pi/settings/model.ts")

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map),
  }
}

/* ------------------------------------------------------------------ */
/* MULTI-01 per-field merge                                           */
/* ------------------------------------------------------------------ */

test("MULTI-01 two tabs editing different fields: later patch does not overwrite earlier field", () => {
  const storage = memoryStorage()
  // A: switch to light (appearanceTheme only)
  const afterA = model.patchSettingsLocal(storage, { appearanceTheme: "light" })
  assert.equal(afterA.appearanceTheme, "light")

  // B: change unrelated reducedMotion (B still holds stale appearanceTheme in memory, submits only its own patch)
  const afterB = model.patchSettingsLocal(storage, { reducedMotion: true })
  assert.equal(afterB.reducedMotion, true)
  assert.equal(afterB.appearanceTheme, "light", "unrelated write from B reverted A's appearanceTheme")

  // Third tab changing other fields preserves the first two
  const afterC = model.patchSettingsLocal(storage, { notifySound: true, usageRange: "weekly" })
  assert.equal(afterC.notifySound, true)
  assert.equal(afterC.usageRange, "weekly")
  const stored = model.loadSettingsLocal(storage).prefs
  assert.equal(stored.appearanceTheme, "light")
  assert.equal(stored.reducedMotion, true)
  assert.equal(stored.notifySound, true)
  assert.equal(JSON.parse(storage.getItem(model.SETTINGS_STORAGE_KEY)).v, model.SETTINGS_STORAGE_VERSION)
})

test("MULTI-01 shortcuts merge per action: edits from A and B both persist", () => {
  const defaults = model.createDefaultSettingsPrefs()
  const latest = { ...defaults.shortcuts, newSession: ["Ctrl", "N"] }
  // Tab B still has defaults (stale) and only changed globalSearch.
  const nextFromB = { ...defaults.shortcuts, globalSearch: ["Ctrl", "K"] }
  const merged = model.mergeSettingsShortcuts(defaults.shortcuts, latest, nextFromB)
  assert.deepEqual(merged.newSession, ["Ctrl", "N"], "stale table from B overwrote A's newSession")
  assert.deepEqual(merged.globalSearch, ["Ctrl", "K"])
  assert.deepEqual(merged.archiveSession, defaults.shortcuts.archiveSession, "unchanged action keeps latest stored value")
})

test("MULTI-01 reset defaults performs explicit full replacement (not merge)", () => {
  const storage = memoryStorage()
  model.patchSettingsLocal(storage, { appearanceTheme: "light", reducedMotion: true, defaultDeviceId: "d-x" })
  const reset = model.replaceSettingsLocal(storage, model.resetSettingsPrefs())
  assert.equal(reset.appearanceTheme, "system")
  assert.equal(reset.reducedMotion, false)
  assert.equal(reset.defaultDeviceId, "")
  assert.deepEqual(model.loadSettingsLocal(storage).prefs, reset)
})

test("MULTI-01 settingsPrefsEqual checks every field including shortcut actions", () => {
  const base = model.createDefaultSettingsPrefs()
  assert.equal(model.settingsPrefsEqual(base, model.createDefaultSettingsPrefs()), true)
  assert.equal(model.settingsPrefsEqual(base, model.setSettingsPref(base, "appearanceTheme", "light")), false)
  assert.equal(model.settingsPrefsEqual(base, model.setSettingsPref(base, "reducedMotion", true)), false)
  assert.equal(
    model.settingsPrefsEqual(base, model.mergeSettingsPrefs(base, { shortcuts: { ...base.shortcuts, newSession: ["Ctrl", "N"] } })),
    false,
    "shortcut action changes must be detected by storage sync",
  )
  const sameShortcuts = model.mergeSettingsPrefs(base, { shortcuts: { ...base.shortcuts } })
  assert.equal(model.settingsPrefsEqual(base, sameShortcuts), true)
})

test("MULTI-01 SettingsContext: reads latest storage before writing, listens to storage, never writes stale full object", () => {
  const source = read("ui/src/pi/settings/SettingsContext.tsx")
  assert.match(source, /loadSettingsLocal\(target\(\)\)\.prefs/, "must read latest storage before write")
  assert.match(source, /mergeSettingsPrefs\(latest, effective\)/, "must merge patch onto latest prefs")
  assert.match(source, /mergeSettingsShortcuts\(/, "shortcuts must merge per action")
  assert.match(source, /window\.addEventListener\("storage", onStorage\)/, "missing cross-tab storage sync")
  assert.match(source, /settingsPrefsEqual\(latest, latestPrefs\.current\)/, "storage sync must compare values")
  assert.match(source, /window\.dispatchEvent\(new Event\(SETTINGS_PREFS_EVENT\)\)/, "must broadcast in same frame after write")
  assert.doesNotMatch(source, /setPrefs\(\(current\) => setSettingsPref\(current/, "must not write back stale state")
  assert.doesNotMatch(source, /useEffect\(\(\) => \{\s*saveSettingsLocal\(target\(\), prefs\)/, "must not write whole prefs on every render")
})

/* ------------------------------------------------------------------ */
/* device offline detection                                           */
/* ------------------------------------------------------------------ */

test("device offline checks only relay devices / selectedDevice.online fields", () => {
  assert.equal(
    model.settingsDeviceOfflineOf({ deviceMode: true, selectedDevice: { online: false }, selectedDeviceId: "d-win" }),
    true,
  )
  assert.equal(model.settingsDeviceOfflineOf({ deviceMode: true, selectedDevice: { online: true } }), false)
  assert.equal(
    model.settingsDeviceOfflineOf({
      deviceMode: true,
      selectedDevice: null,
      selectedDeviceId: "d-win",
      devices: [{ id: "d-win", online: false }],
    }),
    true,
    "must fall back to devices roster when selectedDevice is missing",
  )
  assert.equal(model.settingsDeviceOfflineOf({ deviceMode: true, selectedDevice: null, devices: [] }), false, "no devices is not offline")
  assert.equal(model.settingsDeviceOfflineOf({ deviceMode: false, selectedDevice: { online: false } }), false, "no gating outside device mode")
})

/* ------------------------------------------------------------------ */
/* OFFLINE-01 / OFFLINE-02                                            */
/* ------------------------------------------------------------------ */

test("OFFLINE-01 Usage: marks cached state and locks segmented controls when device offline or relay cached", () => {
  const page = read("ui/src/pi/settings/pages/UsagePage.tsx")
  assert.match(page, /settingsDeviceOfflineOf\(relay\)/)
  assert.match(page, /const offlineCache = deviceOffline \|\| usage\.stale \|\| usage\.reason === "device_offline"/)
  assert.match(page, /disabled=\{offlineCache\}/, "metric / view toggles must be disabled in cache mode")
  assert.match(page, /data-settings-usage-offline=/, "missing testable offline cache marker")
  assert.match(page, /Device offline; showing the last cached data \(may not be up to date\)/)
  assert.match(page, /Metrics \/ view options are locked/)

  const mobile = read("ui/src/pi/settings/mobile/pages/UsagePage.tsx")
  assert.match(mobile, /disabled=\{offlineCache\}/)
  assert.match(mobile, /Device offline; showing the last cached data \(may not be up to date\)/)
})

test("OFFLINE-02 ModelPage: disables model catalog refresh when device is offline with reason", () => {
  const page = read("ui/src/pi/settings/pages/ModelPage.tsx")
  assert.match(page, /const deviceOffline = settingsDeviceOfflineOf\(relay\)/)
  assert.match(page, /disabled=\{!refreshReady \|\| modelsLoading\}/, "refresh button must stay disabled when offline")
  assert.match(page, /Device is offline, so the model catalog can't be refreshed; try again when the device reconnects/, "missing offline reason")
})

/* ------------------------------------------------------------------ */
/* LAYOUT-01 / VIS-01                                                 */
/* ------------------------------------------------------------------ */

test("LAYOUT-01 long URLs / strings wrap inside page box", () => {
  const css = read("ui/src/pi/settings/settings.css")
  assert.match(css, /\.settings-page \{[^}]*overflow-wrap: anywhere/s)
  assert.match(css, /\.settings-page \{[^}]*word-break: break-word/s)
  assert.match(css, /\.settings-row-description \{[^}]*overflow-wrap: anywhere/s)
  assert.match(css, /\.settings-row-description \{[^}]*word-break: break-word/s)
  assert.match(css, /\.settings-card \{[^}]*max-width: 100%/s)
  assert.match(css, /\.settings-card \{[^}]*min-width: 0/s)
  assert.match(css, /\.settings-row \{[^}]*min-width: 0/s)
  assert.match(css, /\.settings-row-title-text \{[^}]*overflow-wrap: anywhere/s)
})

test("VIS-01 add-device row stays contained within page box", () => {
  const devices = read("ui/src/pi/settings/pages/devices.css")
  // Page scope (0,2,0) overrides shell `.settings-root button` (0,1,1); width and margin must apply together.
  assert.match(devices, /\.settings-devices \.settings-device-add \{[^}]*width: calc\(100% \+ 32px\)/s)
  assert.match(devices, /\.settings-devices \.settings-device-add \{[^}]*margin: 0 -16px/s)
  assert.doesNotMatch(devices, /^\.settings-device-add \{\n  display: flex;[\s\S]*?width: calc\(100% \+ 32px\)/m)
})

test("local edits preserve newer fields and retry on a changed snapshot without falling back on a read failure", () => {
  const storage = memoryStorage()
  const key = model.SETTINGS_STORAGE_KEY
  const existing = { v: 1, prefs: { privacyMode: true, language: "ja", extra: true, shortcuts: { future: ["a"] } }, futureVersionField: 3 }
  storage.setItem(key, JSON.stringify(existing))
  const edit = original => model.setSettingsPref(original, "reducedMotion", true)
  const interrupted = { ...storage, getItem() { throw Error("unavailable") } }
  const original = storage.getItem(key)
  assert.equal(model.editSettingsLocal(interrupted, edit).ok, false)
  assert.equal(storage.getItem(key), original)
  let reads = 0
  const concurrent = { ...storage, getItem(k) {
    if (++reads === 2) storage.setItem(key, JSON.stringify({ ...existing, prefs: { ...existing.prefs, language: "es" } }))
    return storage.getItem(k)
  } }
  const result = model.editSettingsLocal(concurrent, edit)
  assert.equal(result.ok, true)
  assert.equal(result.prefs.privacyMode, true)
  assert.equal(result.prefs.language, "es")
  const raw = JSON.parse(storage.getItem(key))
  assert.equal(raw.prefs.extra, true)
  assert.deepEqual(raw.prefs.shortcuts.future, ["a"])
  assert.equal(raw.futureVersionField, 3)
  assert.equal(raw.prefs.reducedMotion, true)
})

test("unreadable, future, and corrupt records remain distinct from deliberate local resets", () => {
  const key = model.SETTINGS_STORAGE_KEY
  const storage = memoryStorage()
  const edit = original => model.setSettingsPref(original, "language", "ja")
  const future = JSON.stringify({ v: 2, prefs: { privacyMode: true } })
  storage.setItem(key, future)
  assert.equal(model.editSettingsLocal(storage, edit).reason, "version")
  assert.equal(storage.getItem(key), future)
  for (const raw of [future, undefined, "", "null", "{}", "[]", "{malformed", '{"v":1,"prefs":false}']) {
    assert.equal(model.liveSettingsPrefs(raw), null)
  }
  assert.deepEqual(model.liveSettingsPrefs(null), model.createDefaultSettingsPrefs())
  storage.setItem(key, "{bad")
  const restricted = { ...storage, setItem(k) { if (k !== key) throw Error("quota") } }
  assert.equal(model.editSettingsLocal(restricted, edit).ok, false)
  assert.equal(storage.getItem(key), "{bad")
  assert.equal(model.editSettingsLocal(storage, edit).ok, true)
  assert.equal(storage.getItem(key + "_recovery"), "{bad")
  storage.setItem(key, "{other")
  assert.equal(model.editSettingsLocal(storage, edit).reason, "recovery")
  assert.equal(storage.getItem(key), "{other")
  assert.equal(storage.getItem(key + "_recovery"), "{bad")
})

test("persisting a shell change only updates this tab's edits, including when a theme adoption was batched", async () => {
  const { persistPiPrefs, DEFAULT_PI_PREFS: defaults, PI_PREFS_KEY: key } = await import("../ui/src/pi/model/prefs.ts")
  const storage = memoryStorage()
  const prior = { ...defaults, approvalGateEnabled: true, sidebarWidth: 349, theme: "dark", future: "keep" }
  storage.setItem(key, JSON.stringify(prior))
  assert.equal(persistPiPrefs(storage, null, defaults).ok, true)
  assert.deepEqual(JSON.parse(storage.getItem(key)), prior)
  const mine = { ...defaults, mobileNav: "drawer", theme: "light" }
  assert.equal(persistPiPrefs(storage, defaults, mine, "light").ok, true)
  assert.deepEqual(JSON.parse(storage.getItem(key)), { ...prior, mobileNav: "drawer" })
  const future = JSON.stringify({ ...prior, v: 9 })
  storage.setItem(key, future)
  assert.equal(persistPiPrefs(storage, defaults, mine).ok, false)
  assert.equal(storage.getItem(key), future)
  storage.setItem(key, "{broken")
  persistPiPrefs(storage, null, defaults)
  assert.equal(storage.getItem(key), "{broken", "render never silently replaces a corrupt record")
})
