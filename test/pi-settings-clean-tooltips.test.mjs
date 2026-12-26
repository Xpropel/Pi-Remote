// Settings page copy cleanup and 1.5s hover tooltip contract tests (pure Node, no browser).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")

const uiSource = read("ui/src/pi/settings/ui.tsx")
const mobileAtomsSource = read("ui/src/pi/settings/mobile/atoms.tsx")
const settingsCss = read("ui/src/pi/settings/settings.css")

const DESKTOP_PAGES = [
  "UsagePage.tsx",
  "GeneralPage.tsx",
  "ModelPage.tsx",
  "ApprovalPage.tsx",
  "ExtensionsPage.tsx",
  "AppearancePage.tsx",
  "DevicesPage.tsx",
  "IdentitySection.tsx",
  "NotificationsPage.tsx",
  "ShortcutsPage.tsx",
  "PrivacyPage.tsx",
  "AboutPage.tsx",
]

const MOBILE_PAGES = DESKTOP_PAGES

test("SettingsHoverTitle: fixed 1500ms delay, clears immediately on leave / pointerdown / scroll / Escape", () => {
  assert.match(uiSource, /export const SETTINGS_TITLE_TOOLTIP_DELAY_MS = 1500/)
  assert.match(uiSource, /export function SettingsHoverTitle\(/)
  assert.match(uiSource, /window\.setTimeout\([\s\S]*?SETTINGS_TITLE_TOOLTIP_DELAY_MS\)/)
  assert.match(uiSource, /role="tooltip"/)
  for (const event of ["onMouseEnter", "onMouseLeave", "onPointerDown", "scroll", "Escape"]) {
    assert.ok(uiSource.includes(event), `SettingsHoverTitle missing ${event} trigger/cleanup path`)
  }
  assert.match(uiSource, /setTip\(null\)/)
})

test("desktop and mobile primitives forward tooltip to titles and group labels", () => {
  assert.match(uiSource, /export interface SettingsRowProps[\s\S]{0,200}tooltip\?: string/)
  assert.match(mobileAtomsSource, /export interface MobileRowProps[\s\S]{0,200}tooltip\?: string/)
  for (const fn of [
    "SettingsPageTitle",
    "SettingsGroup",
    "SettingsRow",
    "SettingsReadOnlyRow",
    "SettingsActionRow",
    "SettingsActionBar",
    "SettingsRadioGroup",
    "SettingsInlineRadio",
    "SettingsSelect",
    "SettingsSlider",
    "SettingsColorDots",
  ]) {
    assert.match(uiSource, new RegExp(`export function ${fn}\\b[\\s\\S]{0,600}\\btooltip\\b`), `${fn} missing tooltip prop`)
  }

  for (const fn of [
    "MobileGroup",
    "MobileRow",
    "MobileReadOnlyRow",
    "MobileActionRow",
    "MobileActionBar",
    "MobileSwitchRow",
    "MobileField",
    "MobileSelect",
  ]) {
    assert.match(mobileAtomsSource, new RegExp(`export function ${fn}\\b[\\s\\S]{0,600}\\btooltip\\b`), `${fn} missing tooltip prop`)
  }
  assert.match(mobileAtomsSource, /import \{[\s\S]*SettingsHoverTitle[\s\S]*\} from "\.\.\/ui\.tsx"/)
})

test("settings.css hover tooltip uses only --st-* tokens, pairs squircle, and honors reduced motion", () => {
  const start = settingsCss.indexOf(".settings-has-tooltip")
  assert.ok(start >= 0, "settings.css missing .settings-has-tooltip rule")
  const block = settingsCss.slice(start)
  assert.deepEqual(block.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g) ?? [], [])
  assert.match(block, /\.settings-title-tip\b/)
  assert.match(block, /\.settings-title-tip--above\b/)
  assert.match(block, /--cw-pi-z-raised/)
  assert.match(block, /border-radius:\s*var\(--st-radius-row\)/)
  assert.match(block, /corner-shape:\s*squircle/)
  assert.match(settingsCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.settings-title-tip/)
})

test("UsageActivity page removes redundant guide copy and legends while keeping technical hover tooltips", () => {
  const desktopUsage = stripComments(read("ui/src/pi/settings/pages/UsagePage.tsx"))
  const mobileUsage = stripComments(read("ui/src/pi/settings/mobile/pages/UsagePage.tsx"))

  for (const banned of [
    "Your pi usage on this machine",
    "Each square represents one day; darker means higher usage",
    "Set a monthly budget in the top right",
    "Calculated over active days in the past 30 days",
    "Used in the past year",
    "settings-usage-legend",
    "settings-usage-heat-foot",
    "settings-usage-footnote",
  ]) {
    assert.ok(!desktopUsage.includes(banned), `desktop UsagePage still contains redundant copy: ${banned}`)
  }

  for (const banned of [
    "Each square represents one day",
    "darker means higher usage",
    "Set a monthly budget in the top right",
    "Calculated over active days in the past 30 days",
    "sm-heat-foot",
  ]) {
    assert.ok(!mobileUsage.includes(banned), `mobile UsagePage still contains redundant copy: ${banned}`)
  }

  assert.match(desktopUsage, /status\.coverage/)
  assert.match(desktopUsage, /tooltip=/)
  assert.match(mobileUsage, /status\.warning/)
  assert.match(mobileUsage, /tooltip=/)
})

test("all settings pages remove obvious filler copy and keep 1.5s hover tooltips for core concepts", () => {
  const allDesktop = DESKTOP_PAGES.map((name) => stripComments(read(`ui/src/pi/settings/pages/${name}`))).join("\n")
  const allMobile = MOBILE_PAGES.map((name) => stripComments(read(`ui/src/pi/settings/mobile/pages/${name}`))).join("\n")

  for (const banned of [
    "Use function key to open search when disabled",
    "Automatically summarize older messages when the conversation gets long to free space",
    "Automatically use the first line of the first message as the session title",
    "Register skills as /skill:name commands; you can still invoke them manually when disabled",
    "Disabled skills and servers will not appear in sessions.",
    "Changes apply immediately across the interface and are saved only in this browser.",
    "Click the shortcut on the right of any row to rebind it.",
    "Personal remote sessions · Single user",
    "Pi-Remote is a personal project for personal use only.",
    "Export redacted diagnostic JSON, check GitHub for updates, or view open-source licenses",
    "Enter name, endpoint URL, and API key; supports OpenAI / Anthropic / Google endpoints",
  ]) {
    assert.ok(!allDesktop.includes(banned), `desktop settings page still contains redundant copy: ${banned}`)
    assert.ok(!allMobile.includes(banned), `mobile settings page still contains redundant copy: ${banned}`)
  }

  for (const [page, requiredTooltipToken] of [
    ["ModelPage.tsx", "safety buffer in tokens reserved"],
    ["ModelPage.tsx", "MODEL_THINKING_LEVELS_COPY"],
    ["ApprovalPage.tsx", "APPROVAL_TRUST_NOTE"],
    ["ExtensionsPage.tsx", "Extensions have full system permissions"],
    ["DevicesPage.tsx", "DEVICE_RTT_SCOPE"],
    ["IdentitySection.tsx", "IDENTITY_PHASE_NOTE"],
    ["NotificationsPage.tsx", "Send system notifications through the browser"],
    ["PrivacyPage.tsx", "modify device data"],
    ["AboutPage.tsx", "Clearing only removes this browser"],
  ]) {
    const d = read(`ui/src/pi/settings/pages/${page}`)
    const m = read(`ui/src/pi/settings/mobile/pages/${page}`)
    assert.match(d, new RegExp(`tooltip=[\\s\\S]{0,240}${requiredTooltipToken}`), `desktop ${page} missing tooltip: ${requiredTooltipToken}`)
    assert.match(m, new RegExp(`tooltip=[\\s\\S]{0,240}${requiredTooltipToken}`), `mobile ${page} missing tooltip: ${requiredTooltipToken}`)
  }
})
