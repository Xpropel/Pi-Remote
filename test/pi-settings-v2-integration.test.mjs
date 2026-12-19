// Pi-Remote Settings v2 · integration guard (pure Node, no browser).
//
// Phase 2 pages live under ui/src/pi/settings/**; this test guards that desktop / phone mount the new settings pages:
// - desktop: DesktopApp -> SettingsRoute -> unified SettingsPage, explicitly passing theme;
// - phone: PhoneApp -> SettingsRoute -> standalone mobile MobileSettingsPage;
// - back to session: default back / exit calls p.act.openSession(); host does not override onBack / onExit;
// - root attributes: data-pi-settings-style is always cursor, theme passed from host;
// - pairing overlay (shared PI_UI_IDS.pairing / hostDiag);
// - mobile interaction page reads/writes ui.prefs.mobileNav;
// - legacy settings page stays as fallback, never rendered on active settings routes.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

const settingsTypes = await import("../ui/src/pi/settings/types.ts")

const FILES = {
  desktopApp: "ui/src/pi/containers/DesktopApp.tsx",
  phoneApp: "ui/src/pi/containers/PhoneApp.tsx",
  settingsRoute: "ui/src/pi/containers/SettingsRoute.tsx",
  settingsPage: "ui/src/pi/settings/SettingsPage.tsx",
  mobilePage: "ui/src/pi/settings/mobile/MobileSettingsPage.tsx",
  interaction: "ui/src/pi/settings/mobile/pages/InteractionPage.tsx",
}
const code = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, stripComments(read(file))]))

/* ------------------------------------------------------------------ desktop entry */

test("desktop active settings mounts unified SettingsPage (legacy Pi settings page no longer rendered)", () => {
  // Desktop / phone share SettingsRoute (desktop branch)
  assert.match(code.desktopApp, /import \{ SettingsRoute \} from "\.\/SettingsRoute"/)
  assert.equal((code.desktopApp.match(/<SettingsRoute\b/g) ?? []).length, 2, "both DesktopApp settings fallbacks should use SettingsRoute")
  assert.match(code.settingsRoute, /<SettingsPage\b/, "SettingsRoute desktop branch must render SettingsPage")
  assert.match(code.settingsRoute, /theme=\{theme \?\? themeFromDocument\(\)\}/, "SettingsRoute must pass resolved theme to SettingsPage")
  assert.doesNotMatch(code.desktopApp, /<SettingsContainer\b|<PiSettingsPage\b/, "DesktopApp must not render legacy settings page")
})

/* ------------------------------------------------------------------ phone entry */

test("phone active settings mounts standalone mobile system (not squeezed desktop page)", () => {
  assert.match(code.phoneApp, /from "\.\/SettingsRoute"/)
  assert.match(code.phoneApp, /page === "settings"\) return <SettingsRoute\b/, "PhoneApp settings page must go through SettingsRoute")
  assert.match(code.settingsRoute, /<MobileSettingsPage\b/, "SettingsRoute phone branch must render MobileSettingsPage")
  assert.match(code.settingsRoute, /<PairingContainer\b/, "phone settings missing pairing sheet")
  assert.match(code.settingsRoute, /<HostDiagContainer\b/, "phone settings missing host diagnostics sheet")
  assert.doesNotMatch(code.phoneApp, /<SettingsContainer\b/, "PhoneApp must not render legacy settings page")
})

test("settings preserves return to original session: default back / exit = p.act.openSession; mobile Esc matches", () => {
  assert.match(code.settingsPage, /p\.act\.openSession\(\)/, "desktop settings default back must return to session")
  assert.match(code.mobilePage, /p\.act\.openSession\(\)/, "mobile settings default exit must return to session")
  // R5 a11y: Esc goes through shared useSettingsDialogFocus instead of custom keydown listeners.
  assert.match(code.mobilePage, /useSettingsDialogFocus\(\{/, "mobile settings missing shared dialog focus / Esc wiring")
  assert.match(code.mobilePage, /onEscape: back/, "mobile settings Esc must use the same back handler")
  // Host must not override onBack / onExit (settings pages own back navigation)
  const settingsTags = code.settingsRoute.match(/<(?:SettingsPage|MobileSettingsPage)\b[\s\S]*?\/>/g) ?? []
  assert.ok(settingsTags.length >= 2, "fewer settings mount points than expected")
  for (const tag of settingsTags) {
    assert.doesNotMatch(tag, /\bon(?:Back|Exit)=/, "host must not override default back navigation")
  }
})

test("entry points and shortcuts preserved: desktop still exposes openSettings", () => {
  assert.match(code.desktopApp, /onOpenSettings: act\.openSettings/, "DesktopApp shortcut openSettings wiring missing")
})

/* ------------------------------------------------------------------ root attrs / interaction prefs */

test("root attributes: both settings shells emit data-pi-settings-style=\"cursor\" and resolved theme", () => {
  assert.deepEqual([...settingsTypes.SETTINGS_THEMES], ["dark", "light"])
  for (const theme of settingsTypes.SETTINGS_THEMES) assert.equal(settingsTypes.settingsThemeOf(theme), theme)
  for (const key of ["settingsPage", "mobilePage"]) {
    assert.match(code[key], /data-pi-settings-style="cursor"/, `${FILES[key]} missing style attribute`)
    assert.match(code[key], /data-pi-theme=\{activeTheme\}/, `${FILES[key]} missing theme attribute`)
  }
})

test("mobile interaction page reads/writes ui.prefs.mobileNav; phone shell consumes it", () => {
  assert.match(code.interaction, /p\.ui\.prefs\.mobileNav/, "interaction page must read host pref")
  assert.match(code.interaction, /p\.act\.setPref\("mobileNav"/, "interaction page must write host pref immediately")
  assert.match(code.phoneApp, /ui\.prefs\.mobileNav/, "phone shell must consume mobileNav")
})

/* ------------------------------------------------------------------ pairing overlay */

test("shared pairing id opens pairing overlay", () => {
  // Desktop overlay slot mounts PairingContainer; phone SettingsRoute mounts its own
  assert.match(code.desktopApp, /<PairingContainer\b/)
  assert.match(code.settingsRoute, /<PairingContainer\b/)
})

/* ------------------------------------------------------------------ legacy fallback */

test("legacy settings page kept as fallback, unused legacy container removed, active path does not import it", () => {
  const legacyPage = "ui/src/components/pi/composer/PiSettingsPage.tsx"
  assert.ok(fs.existsSync(path.join(ROOT, legacyPage)), `legacy settings file missing: ${legacyPage}`)
  assert.ok(!fs.existsSync(path.join(ROOT, "ui/src/pi/containers/SettingsContainer.tsx")), "unused legacy settings container should be removed")
  for (const key of ["desktopApp", "phoneApp"]) {
    assert.doesNotMatch(code[key], /from "\.\/SettingsContainer"/, `${FILES[key]} still imports legacy settings container`)
  }
})

test("this test is registered in root package.json npm test", () => {
  const pkg = JSON.parse(read("package.json"))
  assert.ok(pkg.scripts.test.split(/\s+/).includes("test/pi-settings-v2-integration.test.mjs"))
})
