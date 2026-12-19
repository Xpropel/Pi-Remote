// Pi-Remote settings v2 · round 5 A11Y regression checks (pure Node, no browser):
//   1. Desktop / mobile settings root is a dialog (role / aria-modal / accessible name) with focus management wiring;
//   2. select / slider :focus-visible rings use a neutral token with specificity overriding pi-theme;
//   3. Light / dark secondary text >= 4.5, switch off/on and slider non-text contrast >= 3 (recomputed from tokens);
//   4. radiogroup supports ArrowLeft/Right (wrapping, skipping disabled), leaving Space native.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "")

const radio = await import("../ui/src/pi/settings/radioNav.ts")

/* ------------------------------------------------------------------ */
/* Color parser (hex / rgb[a] / color(srgb) / var / color-mix / transparent) */
/* ------------------------------------------------------------------ */

function hexColor(text) {
  const h = text.slice(1)
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h
  const alpha = full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1
  return { r: parseInt(full.slice(0, 2), 16), g: parseInt(full.slice(2, 4), 16), b: parseInt(full.slice(4, 6), 16), a: alpha }
}

function parseColor(text, vars, depth = 0) {
  if (depth > 12) throw new Error(`color parse recursion too deep: ${text}`)
  const value = String(text).trim()
  if (!value) return null
  if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 }
  if (value.startsWith("var(")) {
    const name = value.slice(4, value.indexOf(")")).trim()
    assert.ok(vars.has(name), `missing token: ${name}`)
    return parseColor(vars.get(name), vars, depth + 1)
  }
  if (value.startsWith("#")) return hexColor(value)
  if (value.startsWith("color(srgb")) {
    const parts = value.slice(value.indexOf("srgb") + 4, value.lastIndexOf(")")).replace("/", " ").trim().split(/\s+/)
    return {
      r: Math.round(Number(parts[0]) * 255),
      g: Math.round(Number(parts[1]) * 255),
      b: Math.round(Number(parts[2]) * 255),
      a: parts[3] == null ? 1 : Number(parts[3]),
    }
  }
  if (value.startsWith("rgb")) {
    const parts = value.slice(value.indexOf("(") + 1, value.lastIndexOf(")")).split(/[,/ ]+/).filter(Boolean).map(Number)
    return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] == null ? 1 : parts[3] }
  }
  if (value.startsWith("color-mix(")) {
    const inner = value.slice(value.indexOf("(") + 1, value.lastIndexOf(")"))
    assert.match(inner, /^in srgb,/i, `only srgb color-mix supported: ${value}`)
    const rest = inner.replace(/^in srgb,\s*/i, "")
    // Shape: var(--x) 54%, var(--y) 46% (second percentage optional).
    const match = /^(.*?)\s+([\d.]+)%\s*,\s*(.*?)(?:\s+([\d.]+)%)?$/s.exec(rest)
    assert.ok(match, `color-mix parse failed: ${value}`)
    const left = parseColor(match[1], vars, depth + 1)
    const right = parseColor(match[3], vars, depth + 1)
    const leftPct = Number(match[2]) / 100
    const rightPct = match[4] == null ? 1 - leftPct : Number(match[4]) / 100
    const sum = leftPct + rightPct
    // CSS color-mix interpolates in premultiplied alpha.
    const alpha = (left.a * leftPct + right.a * rightPct) / sum
    assert.ok(alpha > 0, `color-mix result is fully transparent: ${value}`)
    return {
      r: (left.r * left.a * leftPct + right.r * right.a * rightPct) / sum / alpha,
      g: (left.g * left.a * leftPct + right.g * right.a * rightPct) / sum / alpha,
      b: (left.b * left.a * leftPct + right.b * right.a * rightPct) / sum / alpha,
      a: alpha,
    }
  }
  throw new Error(`unrecognized color: ${value}`)
}

function over(fg, bg) {
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  }
}

function luminance(color) {
  const f = (v) => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(color.r) + 0.7152 * f(color.g) + 0.0722 * f(color.b)
}

function contrast(a, b) {
  const l1 = luminance(a)
  const l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

/* ------------------------------------------------------------------ */
/* Token blocks                                                        */
/* ------------------------------------------------------------------ */

const TOKENS = stripComments(read("ui/src/pi/settings/tokens.css"))
const STYLES = ["cursor"]
const THEMES = ["light", "dark"]

function blockOf(source, selectorStart) {
  const at = source.indexOf(selectorStart)
  assert.notEqual(at, -1, `missing selector: ${selectorStart}`)
  const open = source.indexOf("{", at)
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

function declarationsOf(source) {
  const map = new Map()
  for (const line of source.split(";")) {
    const at = line.indexOf(":")
    if (at < 0) continue
    const name = line.slice(0, at).trim()
    if (!name.startsWith("--")) continue
    map.set(name, line.slice(at + 1).trim())
  }
  return map
}

const baseVars = declarationsOf(blockOf(TOKENS, "[data-pi-settings] {"))
const SKIN_VARS = {}
for (const style of STYLES) {
  for (const theme of THEMES) {
    const selector = `[data-pi-settings][data-pi-settings-style="${style}"][data-pi-theme="${theme}"]`
    const vars = new Map(baseVars)
    for (const [name, value] of declarationsOf(blockOf(TOKENS, selector))) vars.set(name, value)
    SKIN_VARS[`${style}-${theme}`] = vars
  }
}

/** Worst-case composited backdrop: white for light, lighter glass for dark. */
const PAGE_BASE = { light: { r: 255, g: 255, b: 255 }, dark: { r: 42, g: 42, b: 46 } }

function paletteOf(key) {
  const vars = SKIN_VARS[key]
  const theme = key.endsWith("dark") ? "dark" : "light"
  const base = PAGE_BASE[theme]
  const page = over(parseColor(vars.get("--st-page-bg"), vars), base)
  const menu = over(parseColor(vars.get("--st-menu-bg"), vars), base)
  const card = over(parseColor(vars.get("--st-card-bg"), vars), page)
  const tile = over(parseColor(vars.get("--st-tile-bg"), vars), card)
  const pick = (name) => over(parseColor(vars.get(name), vars), card)
  return {
    vars,
    theme,
    page,
    menu,
    card,
    tile,
    text1: pick("--st-text-1"),
    text2: pick("--st-text-2"),
    text3: pick("--st-text-3"),
    text4: pick("--st-text-4"),
    switchOff: pick("--st-switch-off"),
    switchOn: pick("--st-switch-on"),
    switchKnobOn: pick("--st-switch-knob-on"),
    sliderAccent: pick("--st-slider-accent"),
    accentStrong: pick("--st-accent-strong"),
    accentSoft: over(parseColor(vars.get("--st-accent-soft"), vars), card),
    focusRing: over(parseColor(vars.get("--st-field-focus-ring"), vars), card),
    wait: pick("--st-wait"),
    badgeBridgeBg: over(parseColor(vars.get("--st-badge-bridge-bg"), vars), card),
    badgeBridgeFg: pick("--st-badge-bridge-fg"),
  }
}

/* ------------------------------------------------------------------ */
/* 1. Dialog semantics and focus wiring                                */
/* ------------------------------------------------------------------ */

const settingsPage = stripComments(read("ui/src/pi/settings/SettingsPage.tsx"))
const mobilePage = stripComments(read("ui/src/pi/settings/mobile/MobileSettingsPage.tsx"))
const focusHook = stripComments(read("ui/src/pi/settings/dialogFocus.ts"))

test("A11Y-01 desktop / mobile settings root: role=dialog + aria-modal + aria-label=Settings + programmatic focus fallback", () => {
  for (const [name, source] of [["desktop", settingsPage], ["mobile", mobilePage]]) {
    assert.match(source, /role="dialog"/, `${name} root missing role=dialog`)
    assert.match(source, /aria-modal="true"/, `${name} root missing aria-modal`)
    assert.match(source, /aria-label=\{t\("Settings"\)\}/, `${name} root missing aria-label=Settings`)
    assert.match(source, /tabIndex=\{-1\}/, `${name} root missing tabIndex=-1 fallback`)
    assert.match(source, /useSettingsDialogFocus\(\{/, `${name} missing focus management`)
  }
})

test("A11Y-01 focuses first nav item / mobile back button; Esc returns to session; close restores trigger focus", () => {
  assert.match(settingsPage, /initialFocusSelector:\s*"\.settings-nav-item"/, "desktop does not focus first nav item")
  assert.match(settingsPage, /onEscape:\s*act\.back/, "desktop Esc does not return to session")
  assert.match(settingsPage, /escapeBlocked:\s*\(\)\s*=>\s*piDialogOf\(p\)\s*!=\s*null/, "desktop Esc does not yield to nested overlays")
  assert.match(mobilePage, /initialFocusSelector:\s*"\.sm-back"/, "mobile does not focus back button")
  assert.match(mobilePage, /onEscape:\s*back/, "mobile Esc does not use layered back")
  assert.match(mobilePage, /escapeBlocked:\s*\(\)\s*=>\s*piDialogOf\(p\)\s*!=\s*null/, "mobile Esc does not yield to sheet")

  assert.match(focusHook, /focusableWithin\(root\)/, "missing focusable list")
  assert.match(focusHook, /event\.shiftKey/, "missing Shift+Tab reverse wrap")
  assert.match(focusHook, /focusables\[focusables\.length - 1\]\.focus/, "Shift+Tab does not wrap to last item")
  assert.match(focusHook, /focusables\[0\]\.focus/, "Tab does not wrap to first item")
  assert.match(focusHook, /window\.addEventListener\("keydown", onKeyDownCapture, true\)/, "missing capture-phase Esc handling")
  assert.match(focusHook, /if \(claimed \|\| event\.defaultPrevented\) return/, "Esc ignores overlay preventDefault")
  assert.match(focusHook, /event\.stopPropagation\(\)/, "Esc does not stop propagation when settings is topmost")
  assert.match(focusHook, /hasOpenNestedOverlay\(root\)/, "Esc/Tab does not yield to nested overlays")
  assert.match(focusHook, /requestAnimationFrame\(\(\) => \{/, "close does not restore focus on next frame")
  assert.match(focusHook, /restoreTriggerOf\(returnFocus\.current\)/, "close does not restore trigger")
  assert.match(focusHook, /visibleSettingsTrigger\(\)/, "missing aria-label fallback when mobile trigger remounts")
  assert.match(focusHook, /firstFocusableOutsideSettings\(\)/, "missing fallback when trigger unmounted")
  assert.match(focusHook, /cancelAnimationFrame\(restoreFrame\.current\)/, "StrictMode cleanup missing cancelAnimationFrame")
})

test("A11Y-01 Esc closes settings without dismissing nested overlays simultaneously", () => {
  assert.match(settingsPage, /piDialogOf\(p\)/, "desktop does not detect host dialog / sheet")
  assert.match(mobilePage, /piDialogOf\(p\)/, "mobile does not detect host dialog / sheet")
  assert.match(focusHook, /\[role="dialog"\]\[aria-modal="true"\]/, "DOM guard misses nested dialog")
  assert.match(focusHook, /\[role="menu"\]/, "DOM guard misses menu")
  assert.match(focusHook, /\[data-pi-dialog\]/, "DOM guard misses Pi dialog")
})

/* ------------------------------------------------------------------ */
/* 2. select / slider focus ring                                       */
/* ------------------------------------------------------------------ */

const settingsCss = stripComments(read("ui/src/pi/settings/settings.css"))
const mobileCss = stripComments(read("ui/src/pi/settings/mobile/mobile.css"))

test("A11Y-02 select / slider use high-specificity neutral 2px focus ring (not pi-theme blue)", () => {
  assert.match(
    settingsCss,
    /\[data-pi-settings\]\[data-pi-settings-style\]\[data-pi-theme\]\s+\.settings-select:focus-visible/,
    "desktop select focus ring lacks specificity",
  )
  assert.match(
    settingsCss,
    /\[data-pi-settings\]\[data-pi-settings-style\]\[data-pi-theme\]\s+\.settings-slider:focus-visible/,
    "desktop slider focus ring lacks specificity",
  )
  assert.match(settingsCss, /outline:\s*2px solid var\(--st-field-focus-ring\)/, "focus ring is not 2px neutral token")
  assert.match(settingsCss, /outline-offset:\s*2px/, "focus ring missing offset")
  assert.doesNotMatch(settingsCss, /outline:\s*2px solid var\(--cw-blue\)/, "focus ring must not use blue")
  assert.match(
    mobileCss,
    /\[data-pi-settings\]\[data-pi-settings-mobile\]\[data-pi-settings-style\]\[data-pi-theme\]\s+\.sm-select:focus-visible/,
    "mobile select focus ring lacks specificity",
  )
  const tokens = stripComments(read("ui/src/pi/settings/tokens.css"))
  assert.match(tokens, /--st-field-focus-ring:\s*color-mix\(in srgb, var\(--st-text-1\) 72%, var\(--st-menu-bg\)\)/, "missing neutral focus ring token")
})

/* ------------------------------------------------------------------ */
/* 3. Contrast (recomputed from light / dark tokens)                   */
/* ------------------------------------------------------------------ */

test("A11Y-03 light / dark secondary text: text-3 / text-4 meet >= 4.5 on card and page with preserved hierarchy", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      for (const [name, color] of [
        ["text-3/card", p.text3],
        ["text-4/card", p.text4],
        ["text-4/page", over(parseColor(p.vars.get("--st-text-4"), p.vars), p.page)],
      ]) {
        const ratio = contrast(color, name.endsWith("/page") ? p.page : p.card)
        assert.ok(ratio >= 4.5, `${key} ${name} is only ${ratio.toFixed(2)}:1`)
      }
      // Hierarchy: lighter is weaker on light theme; darker is weaker on dark theme.
      const weakens = (a, b) => (theme === "light" ? luminance(a) > luminance(b) : luminance(a) < luminance(b))
      assert.ok(weakens(p.text4, p.text3), `${key} text-4 should be weaker than text-3`)
      assert.ok(weakens(p.text3, p.text2), `${key} text-3 should be weaker than text-2`)
    }
  }
})

test("A11Y-03 badge text meets >= 4.5 (bridge / reserved, composited over own background)", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      const bridge = contrast(p.badgeBridgeFg, p.badgeBridgeBg)
      assert.ok(bridge >= 4.5, `${key} bridge badge is only ${bridge.toFixed(2)}:1`)
      const reserved = contrast(p.text3, p.tile)
      assert.ok(reserved >= 4.5, `${key} reserved badge is only ${reserved.toFixed(2)}:1`)
    }
  }
})

test("A11Y-04 light / dark switches: off/on tracks and thumbs meet >= 3", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      const offCard = contrast(p.switchOff, p.card)
      assert.ok(offCard >= 3, `${key} off track/card ${offCard.toFixed(2)}:1`)
      const thumbOff = contrast({ r: 255, g: 255, b: 255, a: 1 }, p.switchOff)
      assert.ok(thumbOff >= 3, `${key} off thumb/track ${thumbOff.toFixed(2)}:1`)
      const onCard = contrast(p.switchOn, p.card)
      assert.ok(onCard >= 3, `${key} on track/card ${onCard.toFixed(2)}:1`)
      const thumbOn = contrast(p.switchKnobOn, p.switchOn)
      assert.ok(thumbOn >= 3, `${key} on thumb/track ${thumbOn.toFixed(2)}:1`)
    }
  }
})

test("A11Y-04 mobile on-state switch thumb / neutral track >= 3", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      const ratio = contrast(p.switchKnobOn, p.switchOn)
      assert.ok(ratio >= 3, `${key} mobile on thumb/track ${ratio.toFixed(2)}:1`)
    }
  }
  const mobileCss = stripComments(read("ui/src/pi/settings/mobile/mobile.css"))
  assert.match(mobileCss, /\.sm-switch\.is-on \.sm-switch-track \{[^}]*background: var\(--st-switch-on\)/, "mobile on track missing neutral token")
  assert.match(mobileCss, /\.sm-switch\.is-on \.sm-switch-thumb \{[^}]*background: var\(--st-switch-knob-on\)/, "mobile on thumb missing knob token")
})

test("A11Y-04 light / dark slider accent vs card >= 3", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      const ratio = contrast(p.sliderAccent, p.card)
      assert.ok(ratio >= 3, `${key} slider accent/card ${ratio.toFixed(2)}:1`)
    }
  }
})

test("A11Y-02 focus ring token is neutral and >= 3 vs card", () => {
  for (const style of STYLES) {
    for (const theme of THEMES) {
      const key = `${style}-${theme}`
      const p = paletteOf(key)
      const ratio = contrast(p.focusRing, p.card)
      assert.ok(ratio >= 3, `${key} focus ring/card ${ratio.toFixed(2)}:1`)
      const spread = Math.max(p.focusRing.r, p.focusRing.g, p.focusRing.b) - Math.min(p.focusRing.r, p.focusRing.g, p.focusRing.b)
      assert.ok(spread <= 16, `${key} focus ring not neutral enough (spread ${spread.toFixed(0)})`)
    }
  }
})

/* ------------------------------------------------------------------ */
/* 4. radiogroup arrow keys                                            */
/* ------------------------------------------------------------------ */

test("P3 radiogroup: arrow keys wrap, skip disabled, and start from edges when unset", () => {
  assert.equal(radio.radioArrowStep("ArrowRight"), 1)
  assert.equal(radio.radioArrowStep("ArrowDown"), 1)
  assert.equal(radio.radioArrowStep("ArrowLeft"), -1)
  assert.equal(radio.radioArrowStep("ArrowUp"), -1)
  assert.equal(radio.radioArrowStep("Space"), 0)
  assert.equal(radio.radioArrowStep("Enter"), 0)

  const options = [{}, {}, {}]
  assert.equal(radio.nextEnabledOptionIndex(options, 0, 1), 1)
  assert.equal(radio.nextEnabledOptionIndex(options, 2, 1), 0, "wraps right")
  assert.equal(radio.nextEnabledOptionIndex(options, 0, -1), 2, "wraps left")
  assert.equal(radio.nextEnabledOptionIndex(options, -1, 1), 0, "right from unset selects first")
  assert.equal(radio.nextEnabledOptionIndex(options, -1, -1), 2, "left from unset selects last")
  assert.equal(radio.nextEnabledOptionIndex([{}, { disabled: true }, {}], 0, 1), 2, "skips disabled")
  assert.equal(radio.nextEnabledOptionIndex([{ disabled: true }, { disabled: true }], -1, 1), -1, "all disabled")
  assert.equal(radio.nextEnabledOptionIndex([], -1, 1), -1)
})

test("P3 all four radiogroups wire arrow keys and leave Space unhandled", () => {
  const ui = stripComments(read("ui/src/pi/settings/ui.tsx"))
  assert.equal((ui.match(/handleRadioArrow\(event, options, value/g) ?? []).length, 4, "not all four radiogroups handle arrows")
  assert.match(ui, /if \(!step \|\| blocked\) return/, "does not skip inert / disabled groups")
  assert.match(ui, /buttons\[next\]\?\.focus\(\)/, "does not move focus")
  assert.match(ui, /if \(!options\[next\]\?\.disabled\) onChange\?\.\(options\[next\]\.value\)/, "does not update selection")
  assert.doesNotMatch(ui, /event\.key === " "\) \{[\s\S]*?preventDefault/, "must not intercept Space")
})

/* ------------------------------------------------------------------ */
/* 5. Source regression: switch track overrides shell button reset     */
/* ------------------------------------------------------------------ */

test("A11Y-04 switch track is scoped under .settings-root to override button background reset", () => {
  assert.match(settingsCss, /\.settings-root \.settings-switch \{[\s\S]*?background:\s*var\(--st-switch-off\)/, "off track cleared by reset")
  assert.match(settingsCss, /\.settings-root \.settings-switch\.is-on \{[\s\S]*?background:\s*var\(--st-switch-on\)/, "on track cleared by reset")
  assert.match(settingsCss, /linear-gradient\([\s\S]*?var\(--st-slider-accent\)/, "slider fill missing darkened token")
  assert.match(settingsCss, /\.settings-badge--bridge \{[\s\S]*?color:\s*var\(--st-badge-bridge-fg\)/, "bridge badge missing darkened token")
  assert.match(settingsCss, /\.settings-badge--reserved \{[\s\S]*?color:\s*var\(--st-text-3\)/, "reserved badge missing darkened token")
})
