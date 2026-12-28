// Pi-Remote settings v2 · phase 1 framework contract tests (pure Node, no browser).
// Guards: 11-page IA / desktop geometry / light & dark --st-* tokens sourced from unified sidebar tokens / scoped CSS /
//         no window traffic-light controls / bridge & reserved badge semantics /
//         General page wiring & read-only state / new localStorage key versioning and per-field validation.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SETTINGS_DIR = path.join(ROOT, "ui/src/pi/settings")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "")
const normalizeColor = (value) => value.replace(/\s+/g, "").toLowerCase()
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g

const types = await import("../ui/src/pi/settings/types.ts")
const model = await import("../ui/src/pi/settings/model.ts")

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx|css)$/.test(entry.name)) out.push(full)
  }
  return out
}

const settingsSources = walk(SETTINGS_DIR)
const settingsSourceText = settingsSources.map((file) => fs.readFileSync(file, "utf8")).join("\n")

function blockOf(source, selectorStart) {
  const at = source.indexOf(selectorStart)
  assert.notEqual(at, -1, `missing selector: ${selectorStart}`)
  const open = source.indexOf("{", at)
  assert.notEqual(open, -1, `no '{' after ${selectorStart}`)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1
    if (source[i] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  throw new Error(`unclosed block: ${selectorStart}`)
}

test("11-page IA: order, labels, icons, groups, wide usage column", () => {
  assert.deepEqual([...types.SETTINGS_PAGE_IDS], [
    "general", "model", "approval", "extensions", "appearance", "devices",
    "notifications", "shortcuts", "privacy", "usage", "about",
  ])
  assert.equal(types.SETTINGS_PAGES.length, 11)
  assert.equal(new Set(types.SETTINGS_PAGE_IDS).size, 11)
  assert.deepEqual(types.SETTINGS_PAGES.map((page) => page.label), [
    "General", "Models & sessions", "Approval & execution", "Extensions", "Appearance", "Device",
    "Notifications", "Keyboard shortcuts", "Data & privacy", "Usage activity", "About",
  ])
  for (const page of types.SETTINGS_PAGES) {
    assert.ok(page.icon, `${page.id} missing icon name`)
    assert.ok(Object.keys(types.SETTINGS_PAGE_GROUP_LABELS).includes(page.group), `${page.id} invalid group`)
  }
  assert.equal(types.SETTINGS_PAGE_META.usage.wide, true, "usage page uses wide 880 layout")
  assert.deepEqual(types.SETTINGS_PAGES.filter((page) => page.wide).map((page) => page.id), ["usage"])
  assert.equal(types.settingsPageIdOf("usage"), "usage")
  assert.equal(types.settingsPageIdOf("nope"), "general")
})

test("desktop geometry and theme contract: 260 / 30 / 15 / 692 / 880, light / dark", () => {
  assert.deepEqual(types.SETTINGS_METRICS, {
    railWidth: 260,
    navRowHeight: 30,
    navIconSize: 15,
    contentWidth: 692,
    contentWidthWide: 880,
    pagePaddingTop: 24,
    pagePaddingX: 34,
  })
  assert.deepEqual([...types.SETTINGS_THEMES], ["dark", "light"])
  assert.equal(types.settingsThemeOf("light"), "light")
  assert.equal(types.settingsThemeOf(null), null)
})

test("light/dark tokens: selectors complete, 22 color slots each, all color literals come from unified sidebar tokens", () => {
  const tokens = stripComments(read("ui/src/pi/settings/tokens.css"))
  const sidebar = stripComments(read("ui/src/pi/sidebar/tokens.css"))
  const required = [
    "--st-page-bg", "--st-rail-bg", "--st-border",
    "--st-text-1", "--st-text-2", "--st-text-3", "--st-text-4", "--st-text-5", "--st-icon",
    "--st-menu-bg", "--st-menu-border", "--st-selected-bg", "--st-hover-bg",
    "--st-accent", "--st-accent-soft", "--st-online", "--st-wait", "--st-error", "--st-idle",
    "--st-tile-bg", "--st-backdrop", "--st-selected-ring",
  ]
  for (const style of ["cursor"]) {
    for (const theme of types.SETTINGS_THEMES) {
      const self = `[data-pi-settings][data-pi-settings-style="${style}"][data-pi-theme="${theme}"]`
      // Ancestor theme selector uses :where() to lower specificity (root attribute wins); stays compatible with legacy form.
      const ancestor = `[data-pi-theme="${theme}"] [data-pi-settings][data-pi-settings-style="${style}"]`
      const ancestorWhere = `:where([data-pi-theme="${theme}"]) [data-pi-settings][data-pi-settings-style="${style}"]`
      assert.ok(tokens.includes(self), `${style}/${theme} missing root-attribute selector`)
      assert.ok(tokens.includes(ancestor) || tokens.includes(ancestorWhere), `${style}/${theme} missing ancestor theme selector`)
      const block = blockOf(tokens, self)
      const missing = required.filter((name) => !block.includes(`${name}:`))
      assert.deepEqual(missing, [], `${style}/${theme} missing slots: ${missing.join(", ")}`)
      assert.ok((block.match(COLOR_RE) ?? []).length >= 21, `${style}/${theme} insufficient color values`)
    }
  }

  // Token-layer color literals must come verbatim from the unified sidebar tokens; no bespoke settings colors allowed.
  const sidebarColors = new Set((sidebar.match(COLOR_RE) ?? []).map(normalizeColor))
  const tokenColors = [...new Set((tokens.match(COLOR_RE) ?? []).map(normalizeColor))]
  const bespoke = tokenColors.filter((color) => !sidebarColors.has(color))
  assert.deepEqual(bespoke, [], `bespoke settings colors: ${bespoke.join(", ")}`)
  assert.ok(tokenColors.length >= 20)

  // Component styles must not hardcode color literals; consume semantic tokens only.
  const css = stripComments(read("ui/src/pi/settings/settings.css"))
  assert.deepEqual(css.match(COLOR_RE) ?? [], [], "settings.css must not hardcode colors")
  assert.match(tokens, /--st-rail-w:\s*260px/)
  assert.match(tokens, /--st-content-w:\s*692px/)
  assert.match(tokens, /--st-content-w-wide:\s*880px/)
  assert.match(tokens, /--st-nav-h:\s*30px/)
  assert.match(tokens, /--st-nav-icon:\s*15px/)
})

test("styles are fully scoped; only page/group titles use display font (sans-serif); no window controls", () => {
  const css = stripComments(read("ui/src/pi/settings/settings.css"))
  const rules = [...css.matchAll(/([^{}]+)\{/g)]
    .map((match) => match[1].trim())
    .filter((selector) => selector && !selector.startsWith("@"))
  for (const selectorList of rules) {
    for (const raw of selectorList.split(",")) {
      const selector = raw.trim()
      if (!selector) continue
      assert.ok(
        selector.startsWith("[data-pi-settings]") || selector.startsWith(".settings-root") || selector.startsWith(".settings-"),
        `unscoped settings rule: ${selector}`,
      )
    }
  }

  const tokens = stripComments(read("ui/src/pi/settings/tokens.css"))
  assert.equal((tokens.match(/--st-font-display:/g) ?? []).length, 1, "only one base display font token")
  assert.match(tokens, /--st-font-display:\s*var\(--st-font-sans\)/)
  assert.doesNotMatch(tokens, /--st-font-serif/, "serif stack removed along with Claude skin")
  assert.equal((css.match(/font-family:\s*var\(--st-font-display\)/g) ?? []).length, 2, "only page and group titles use display font")
  assert.match(css, /\.settings-page-title\s*\{[^}]*font-family:\s*var\(--st-font-display\)/)
  assert.match(css, /\.settings-group-label\s*\{[^}]*font-family:\s*var\(--st-font-display\)/)
  assert.match(css, /\.settings-rail-title\s*\{[^}]*font-family:\s*var\(--st-font-sans\)/, "rail title stays sans-serif")

  // Spec rule: web client renders no macOS-style window traffic-light controls.
  assert.doesNotMatch(settingsSourceText, /traffic[-_ ]?light|\u7ea2\u7eff\u706f|window-controls?/i)
})

test("local persistence: new key, version, per-field validation, fallback on bad data, pure updates", () => {
  assert.equal(model.SETTINGS_STORAGE_KEY, "pi_remote_pi_settings_v2")
  assert.equal(model.SETTINGS_STORAGE_VERSION, 1)
  assert.doesNotMatch(settingsSourceText, /pi_remote_pi_prefs|PI_PREFS_KEY/, "must not read or write legacy pref key")

  const defaults = model.DEFAULT_SETTINGS_PREFS
  assert.equal(defaults.startView, "last")
  assert.equal(defaults.sendKey, "enter")
  assert.equal(defaults.autoScroll, true)
  assert.equal(defaults.autoArchive, "never")
  assert.equal(defaults.sidebarPersistentSearch, true)
  assert.equal(defaults.speechToText, true)
  assert.equal(defaults.dictationShortcut, "Caps Lock")
  assert.equal(defaults.dictationLanguage, "auto")
  const spoken = model.setSettingsPref(defaults, "dictationLanguage", "zh-CN")
  assert.equal(spoken.language, "en")
  assert.equal(spoken.dictationLanguage, "zh-CN")
  assert.equal(model.setSettingsPref(spoken, "language", "ja").dictationLanguage, "zh-CN")
  assert.equal(model.normalizeSettingsPrefs({ dictationLanguage: "unsupported" }, spoken).dictationLanguage, "zh-CN")
  assert.equal(model.normalizeSettingsPrefs({ language: "fr" }).dictationLanguage, "auto")
  assert.equal("appearanceStyle" in defaults, false, "only one UI style remains; no longer stored")
  assert.equal(defaults.appearanceTheme, "system")
  assert.equal(defaults.fontSize, "standard")
  assert.equal(defaults.density, "compact")
  assert.equal(defaults.reducedMotion, false)
  assert.equal(defaults.notifyWaiting, true)
  assert.equal(defaults.notifyError, true)
  assert.equal(defaults.notifyComplete, false)
  assert.equal(defaults.notifyOnlyWhenAway, true)
  assert.equal(defaults.notifySound, false)
  assert.equal(defaults.notifyBadge, true)
  assert.equal(defaults.shortcuts.newSession.join(" "), "⌘ N")
  assert.equal(defaults.shortcuts.stopGeneration.join(" "), "Esc")
  assert.equal(defaults.shortcuts.steerSend.join(" "), "⌥ ⇧ Enter")
  assert.equal(Object.keys(defaults.shortcuts).length, 16)
  assert.equal(defaults.retention, "forever")
  assert.equal(defaults.autoConnectDevice, true)
  assert.equal(defaults.defaultDeviceId, "", "defaultDeviceId starts empty until set from Device page")

  const before = structuredClone(defaults)
  const next = model.setSettingsPref(defaults, "autoScroll", false)
  assert.equal(next.autoScroll, false)
  assert.equal(defaults.autoScroll, true, "setSettingsPref must not mutate input")
  assert.deepEqual(defaults, before)
  assert.equal(next.shortcuts.newSession.join(" "), "⌘ N", "updating ordinary prefs preserves shortcuts")

  const merged = model.mergeSettingsPrefs(next, {
    notifySound: true,
    shortcuts: { ...next.shortcuts, newSession: ["Ctrl", "N"] },
  })
  assert.equal(merged.notifySound, true)
  assert.deepEqual(merged.shortcuts.newSession, ["Ctrl", "N"])
  assert.deepEqual(merged.shortcuts.globalSearch, ["⌘", "K"], "batch shortcut update deep-merges")

  const dirty = model.parseSettingsLocal({
    v: 1,
    updatedAt: 17,
    prefs: {
      autoScroll: "no",
      sendKey: "nope",
      fontSize: "huge",
      contentWidth: 99999,
      shortcuts: { newSession: ["Alt", "N", "", 3], stopGeneration: [] },
      extraUnknown: "dropped",
    },
  })
  assert.equal(dirty.updatedAt, 17)
  assert.equal(dirty.prefs.autoScroll, true)
  assert.equal(dirty.prefs.sendKey, "enter")
  assert.equal(dirty.prefs.fontSize, "standard")
  assert.equal(dirty.prefs.contentWidth, types.SETTINGS_CONTENT_WIDTH_MAX)
  assert.deepEqual(dirty.prefs.shortcuts.newSession, ["Alt", "N"])
  assert.deepEqual(dirty.prefs.shortcuts.stopGeneration, ["Esc"], "empty binding falls back to default")
  assert.equal("extraUnknown" in dirty.prefs, false)

  // Legacy appearanceStyle (claude / codex): loads cleanly at same version, silently drops field while keeping accent/theme/etc.
  const legacy = model.parseSettingsLocal({ v: 1, updatedAt: 5, prefs: { appearanceStyle: "claude", accent: "clay", appearanceTheme: "dark", autoScroll: false } })
  assert.equal(legacy.updatedAt, 5)
  assert.equal("appearanceStyle" in legacy.prefs, false)
  assert.deepEqual([legacy.prefs.accent, legacy.prefs.appearanceTheme, legacy.prefs.autoScroll], ["clay", "dark", false])

  const wrongVersion = model.parseSettingsLocal({ v: 99, prefs: { autoScroll: false }, updatedAt: 9 })
  assert.equal(wrongVersion.v, 1)
  assert.equal(wrongVersion.prefs.autoScroll, true, "mismatched version resets whole payload to defaults")
  assert.equal(wrongVersion.updatedAt, 0)
  assert.deepEqual(model.parseSettingsLocal("{broken json").prefs, model.createDefaultSettingsPrefs())

  const memory = {
    value: null,
    getItem(key) {
      assert.equal(key, model.SETTINGS_STORAGE_KEY)
      return this.value
    },
    setItem(key, value) {
      assert.equal(key, model.SETTINGS_STORAGE_KEY)
      this.value = value
    },
  }
  assert.equal(model.saveSettingsLocal(memory, next, 1234), true)
  const raw = JSON.parse(memory.value)
  assert.equal(raw.v, 1)
  assert.equal(raw.updatedAt, 1234)
  assert.equal(raw.prefs.autoScroll, false)
  assert.deepEqual(model.loadSettingsLocal(memory).prefs, next)
  assert.equal(model.saveSettingsLocal(null, next), false)
})

test("status badge semantics: badge labels, inert detection, General page wiring", () => {
  assert.equal(types.SETTINGS_STATUS_BADGE.bridge, "Relay bridge required")
  assert.equal(types.SETTINGS_STATUS_BADGE.reserved, "Reserved for design")
  assert.equal(types.settingsItemInert("bridge"), true)
  assert.equal(types.settingsItemInert("reserved"), true)
  assert.equal(types.settingsItemInert("local"), false)
  assert.equal(types.settingsItemInert("existing", true), true)
  assert.equal(types.settingsItemInert("existing", false), false)

  const ui = read("ui/src/pi/settings/ui.tsx")
  const general = read("ui/src/pi/settings/pages/GeneralPage.tsx")
  assert.match(ui, /export function SettingsStatusBadge/)
  assert.match(ui, /data-settings-badge/)
  assert.match(read("ui/src/pi/settings/settings.css"), /\.settings-badge--reserved/)
  assert.match(ui, /export function SettingsReadOnlyRow/)
  assert.match(ui, /export function SettingsSwitch/)
  assert.match(ui, /export function SettingsRadioGroup/)
  assert.match(ui, /export function SettingsSegmented/)
  assert.match(ui, /export function SettingsSelect/)
  assert.match(ui, /export function SettingsSlider/)
  assert.match(ui, /export function SettingsColorDots/)
  assert.match(ui, /export function SettingsShortcutCapture/)

  // General page: delivery x2 + autoResizeImages use settings_set; connection diagnostics call real get_host_diag command.
  assert.equal((general.match(/status="bridge"/g) ?? []).length, 0, "General page is fully wired with no bridge badges left")
  assert.match(general, /get_host_diag/, "connection diagnostics should call get_host_diag")
  assert.match(general, /useSettingsDocument/)
  assert.match(general, /get_settings|settingsSetResultOf|useSettingsWriter/)
  assert.match(general, /steeringModePatch/)
  assert.match(general, /followUpModePatch/)
  assert.match(general, /autoResizeImagesPatch/)
  assert.doesNotMatch(general, /get_state/, "delivery modes read from get_settings rather than current session state")
  assert.match(general, /relay\.authed/)
  assert.match(general, /act\.openPairing/)
  assert.ok((general.match(/act\.setPref\(/g) ?? []).length >= 8, "local items must persist preferences immediately")
  assert.match(general, /serverDisplayName/)
})

test("shell and page files: 11 entries, data attributes, column widths, return to session, unified barrel", () => {
  const shell = read("ui/src/pi/settings/SettingsPage.tsx")
  assert.match(shell, /data-pi-settings=""/)
  assert.match(shell, /data-pi-settings-style="cursor"/)
  assert.match(shell, /data-pi-theme=\{activeTheme\}/)
  assert.match(shell, /data-pi-settings-page=\{activePage\}/)
  assert.match(shell, /settings-column--wide/)
  assert.match(shell, /p\.act\.openSession\(\)/)
  assert.match(shell, /SETTINGS_PAGES\.map/)
  assert.match(shell, /aria-current=\{current \? "page" : undefined\}/)

  const pageFiles = {
    GeneralPage: "general",
    ModelPage: "model",
    ApprovalPage: "approval",
    ExtensionsPage: "extensions",
    AppearancePage: "appearance",
    DevicesPage: "devices",
    NotificationsPage: "notifications",
    ShortcutsPage: "shortcuts",
    PrivacyPage: "privacy",
    UsagePage: "usage",
    AboutPage: "about",
  }
  for (const [component, id] of Object.entries(pageFiles)) {
    const source = read(`ui/src/pi/settings/pages/${component}.tsx`)
    assert.match(source, new RegExp(`export function ${component}\\(`), `${component} missing export`)
    assert.ok(source.includes(id), `${component} missing page id`)
    assert.ok(shell.includes(component), `SettingsPage does not mount ${component}`)
  }

  const barrel = read("ui/src/pi/settings/index.ts")
  assert.match(barrel, /export \* from "\.\/types\.ts"/)
  assert.match(barrel, /export \* from "\.\/model\.ts"/)
  assert.match(barrel, /export \* from "\.\/ui\.tsx"/)
  assert.match(barrel, /export \{ SettingsPage, SettingsPage as default \}/)
  assert.match(barrel, /GeneralPage/)
  assert.match(barrel, /AboutPage/)

  // File/export presence (content may evolve in later phases).
  for (const file of ["types.ts", "model.ts", "SettingsContext.tsx", "ui.tsx", "SettingsPage.tsx", "tokens.css", "settings.css", "index.ts"]) {
    assert.ok(fs.existsSync(path.join(SETTINGS_DIR, file)), `missing ${file}`)
  }
})
