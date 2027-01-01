// S2 round 5 · Global appearance preferences: PiSettingsHost mirrors accent / font size / density / UI font to <html data-pi-*>,
// and pi-theme.css section 5 overrides tokens by attribute (accent -> --sb-run / --st-accent; font size -> --cw-text-* and sidebar rows; density -> row heights).
// Also verifies the JS file icon token --cw-file-icon-js.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const host = await import("../ui/src/pi/model/settingsHost.ts")
const settings = await import("../ui/src/pi/settings/model.ts")
const types = await import("../ui/src/pi/settings/types.ts")

const read = (p) => fs.readFileSync(new URL(`../ui/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const css = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "")

const THEME = css(read("src/components/pi/shared/pi-theme.css"))
const TOKENS = css(read("src/pi/styles/tokens.css"))
const ST_TOKENS = css(read("src/pi/settings/tokens.css"))
const SB_TOKENS = css(read("src/pi/sidebar/tokens.css"))
const SIDEBAR_CSS = css(read("src/pi/sidebar/sidebar.css"))

/** Declaration block following a selector (last item in a comma-separated list) */
const blockOf = (src, selector) => {
  const at = src.indexOf(`${selector} {`)
  assert.ok(at >= 0, `cannot find ${selector}`)
  const open = src.indexOf("{", at + selector.length)
  return src.slice(open + 1, src.indexOf("}", open))
}
const varOf = (body, name) => {
  const m = new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`).exec(body)
  assert.ok(m, `cannot find ${name}`)
  return m[1].trim()
}
const px = (value) => {
  assert.match(value, /^\d+px$/)
  return Number.parseInt(value, 10)
}

/** Counts only the class column (attributes, pseudo-classes): :where counts 0, :is/:not take the highest argument */
const specificity = (selector) => {
  let extra = 0
  const rest = selector
    .replace(/:where\((?:[^()]|\([^()]*\))*\)/g, "")
    .replace(/:(?:is|not)\(((?:[^()]|\([^()]*\))*)\)/g, (_, args) => {
      extra += Math.max(...args.split(",").map((arg) => specificity(arg.trim())))
      return ""
    })
  const attrs = rest.match(/\[[^\]]*\]/g) ?? []
  const bare = rest.replace(/\[[^\]]*\]/g, "")
  return attrs.length + (bare.match(/:[a-z-]+/g) ?? []).length + (bare.match(/\.[a-z][\w-]*/gi) ?? []).length + extra
}

const rgbOf = (hex) => [0, 2, 4].map((i) => Number.parseInt(hex.replace("#", "").slice(i, i + 2), 16))
const channel = (c) => {
  const v = c / 255
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}
const luminance = (hex) => {
  const [r, g, b] = rgbOf(hex)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const mix = (fg, pct, bg) =>
  `#${rgbOf(fg).map((v, i) => Math.round((v * pct + rgbOf(bg)[i] * (100 - pct)) / 100).toString(16).padStart(2, "0")).join("")}`

const accentSel = (accent, theme) => `:root[data-pi-accent="${accent}"][data-pi-theme="${theme}"] :is([data-pi-sidebar], [data-pi-settings])`
const nonDefault = (list, fallback) => list.filter((value) => value !== fallback)

test("appearanceAttrsOf: default values (violet / standard / compact / system) omit attrs; non-defaults write verbatim", () => {
  assert.deepEqual([...host.PI_APPEARANCE_ATTRS], ["data-pi-accent", "data-pi-font-size", "data-pi-density", "data-pi-ui-font"])
  const d = settings.DEFAULT_SETTINGS_PREFS
  assert.deepEqual(
    { accent: d.accent, fontSize: d.fontSize, density: d.density, uiFont: d.uiFont },
    { accent: "violet", fontSize: "standard", density: "compact", uiFont: "system" },
  )
  assert.deepEqual(Object.values(host.appearanceAttrsOf(d)), [null, null, null, null])
  assert.deepEqual(host.appearanceAttrsOf({ accent: "clay", fontSize: "large", density: "relaxed", uiFont: "geist" }), {
    "data-pi-accent": "clay",
    "data-pi-font-size": "large",
    "data-pi-density": "relaxed",
    "data-pi-ui-font": "geist",
  })
})

test("PiSettingsHost: mirrors to <html> via layout effect, removes defaults and cleans up on unmount; imports font packages", () => {
  const src = code(read("src/pi/hooks/useAppearance.ts"))
  for (const owner of ["src/pi/PiApp.tsx", "src/pi/hooks/PiSettingsHost.tsx"]) {
    assert.match(code(read(owner)), /useAppearance\(ui, act, prefs\)/)
  }
  assert.match(src, /import "@fontsource-variable\/inter\/wght\.css"/)
  assert.match(src, /import "@fontsource-variable\/geist\/wght\.css"/)
  const at = src.indexOf("const { accent, fontSize, density, uiFont } = prefs")
  assert.ok(at >= 0)
  const effect = src.slice(at, src.indexOf("}, [accent, fontSize, density, uiFont])", at))
  assert.match(effect, /useLayoutEffect\(\(\) => \{\s*const el = document\.documentElement/)
  assert.match(effect, /const attrs = appearanceAttrsOf\(\{ accent, fontSize, density, uiFont \}\)/)
  assert.match(effect, /if \(value\) el\.setAttribute\(name, value\)\s*else el\.removeAttribute\(name\)/)
  assert.match(effect, /return \(\) => \{\s*for \(const name of PI_APPEARANCE_ATTRS\) el\.removeAttribute\(name\)/)
})

describe("pi-theme.css section 5", () => {
  test("every non-default option has a rule (missing one means the setting has no visible effect)", () => {
    for (const accent of nonDefault(types.SETTINGS_ACCENTS, "violet")) {
      for (const theme of ["light", "dark"]) blockOf(THEME, accentSel(accent, theme))
    }
    for (const size of nonDefault(types.SETTINGS_FONT_SIZES, "standard")) {
      blockOf(THEME, `:root:root[data-pi-font-size="${size}"]:not([data-pi-layout="phone"])`)
      assert.ok(THEME.includes(`:root:root[data-pi-font-size="${size}"][data-pi-layout="phone"],`), size)
      blockOf(THEME, `:root[data-pi-font-size="${size}"] [data-pi-root][data-pi-layout="phone"]`)
    }
    for (const density of nonDefault(types.SETTINGS_DENSITIES, "compact")) {
      blockOf(THEME, `:root:root[data-pi-density="${density}"]:not([data-pi-layout="phone"])`)
    }
    for (const font of nonDefault(types.SETTINGS_UI_FONTS, "system")) {
      assert.ok(THEME.includes(`:root:root[data-pi-ui-font="${font}"],`), font)
      blockOf(THEME, `:root:root[data-pi-ui-font="${font}"] :is([data-pi-sidebar], [data-pi-settings])`)
    }
  })

  test("specificity beats the overridden layer: sidebar/settings theme blocks and phone sizing (section 3)", () => {
    const beats = (ours, theirs, where) => {
      assert.ok(where.includes(theirs), `cannot find overridden selector ${theirs}`)
      assert.ok(specificity(ours) > specificity(theirs), `${ours} must beat ${theirs}`)
    }
    const accent = accentSel("blue", "light")
    beats(accent, '[data-pi-sidebar][data-pi-sidebar-style="cursor"][data-pi-theme="light"]', SB_TOKENS)
    beats(accent, '[data-pi-settings][data-pi-settings-style="cursor"][data-pi-theme="light"]', ST_TOKENS)
    beats(':root[data-pi-font-size="large"] [data-pi-root][data-pi-layout="phone"]', '[data-pi-root][data-pi-layout="phone"]', THEME)
    beats(':root:root[data-pi-font-size="large"][data-pi-layout="phone"]', ':root:root[data-pi-layout="phone"]', THEME)
    beats(':root:root[data-pi-ui-font="inter"] :is([data-pi-sidebar], [data-pi-settings])', '[data-pi-sidebar][data-pi-sidebar-style="cursor"][data-pi-theme="dark"]', SB_TOKENS)
    assert.equal(specificity(':where([data-pi-theme="light"]) [data-pi-settings][data-pi-settings-style="cursor"]'), 2, "sanity check: :where counts 0")
  })

  test("accents: text (--st-accent) contrast >= 4.5 on page/card, ring (--sb-run) >= 3 on sidebar; light luminance <= default violet", () => {
    const cardPct = {
      light: Number(/--st-card-bg: color-mix\(in srgb, var\(--st-text-1\) (\d+)%, var\(--st-page-bg\)\)/.exec(blockOf(ST_TOKENS, "[data-pi-settings]"))[1]),
      dark: Number(/--st-card-bg: color-mix\(in srgb, var\(--st-text-1\) (\d+)%, var\(--st-page-bg\)\)/.exec(blockOf(ST_TOKENS, ':where([data-pi-theme="dark"]) [data-pi-settings][data-pi-settings-style="cursor"]'))[1]),
    }
    for (const theme of ["light", "dark"]) {
      const st = blockOf(ST_TOKENS, `:where([data-pi-theme="${theme}"]) [data-pi-settings][data-pi-settings-style="cursor"]`)
      const sb = blockOf(SB_TOKENS, `[data-pi-theme="${theme}"] [data-pi-sidebar][data-pi-sidebar-style="cursor"]`)
      const page = varOf(st, "--st-page-bg")
      const card = mix(varOf(st, "--st-text-1"), cardPct[theme], page)
      const sidebar = varOf(sb, "--sb-bg")
      const violet = varOf(sb, "--sb-run")
      const alphaOf = (value) => /,\s*([\d.]+)\)$/.exec(value)[1]
      for (const accent of nonDefault(types.SETTINGS_ACCENTS, "violet")) {
        const body = blockOf(THEME, accentSel(accent, theme))
        const color = varOf(body, "--st-accent")
        const label = `${accent}/${theme}`
        assert.match(color, /^#[0-9a-f]{6}$/i, label)
        assert.equal(varOf(body, "--sb-run"), color, `${label}: sidebar running color matches settings accent`)
        assert.ok(contrast(color, page) >= 4.5, `${label} page ${contrast(color, page).toFixed(2)}`)
        assert.ok(contrast(color, card) >= 4.5, `${label} card ${contrast(color, card).toFixed(2)}`)
        assert.ok(contrast(color, sidebar) >= 3, `${label} sidebar ${contrast(color, sidebar).toFixed(2)}`)
        if (theme === "light") assert.ok(luminance(color) <= luminance(violet), `${label} luminance <= default violet (preserves soft badge readability)`)
        const rgb = rgbOf(color).join(", ")
        for (const [name, base] of [["--sb-run-soft", "--sb-run-soft"], ["--sb-run-glow", "--sb-run-glow"], ["--st-accent-soft", "--sb-run-soft"]]) {
          assert.equal(varOf(body, name), `rgba(${rgb}, ${alphaOf(varOf(sb, base))})`, `${label} ${name} matches default violet alpha`)
        }
      }
    }
  })

  test("font size: small/large shift one step (body, code, UI size, sidebar rows) on both desktop and phone baselines", () => {
    const phone = blockOf(THEME, '[data-pi-root][data-pi-layout="phone"]')
    const desktopBase = { text: px(varOf(TOKENS, "--cw-text-base")), code: px(varOf(TOKENS, "--cw-text-code")), leading: px(varOf(TOKENS, "--cw-leading-base")) }
    const phoneBase = { text: px(varOf(phone, "--cw-text-base")), code: px(varOf(phone, "--cw-text-code")), leading: px(varOf(phone, "--cw-leading-base")) }
    for (const [size, sign] of [["small", -1], ["large", 1]]) {
      const desktop = blockOf(THEME, `:root:root[data-pi-font-size="${size}"]:not([data-pi-layout="phone"])`)
      const mobile = blockOf(THEME, `:root[data-pi-font-size="${size}"] [data-pi-root][data-pi-layout="phone"]`)
      for (const [body, base, label] of [[desktop, desktopBase, "desktop"], [mobile, phoneBase, "phone"]]) {
        assert.equal(px(varOf(body, "--cw-text-base")), base.text + sign, `${label} ${size} body`)
        assert.equal(px(varOf(body, "--cw-text-code")), base.code + sign, `${label} ${size} code`)
        assert.equal(Math.sign(px(varOf(body, "--cw-leading-base")) - base.leading), sign, `${label} ${size} line-height follows`)
      }
      assert.equal(px(varOf(desktop, "--sb-font-size")), 13 + sign, `sidebar ${size}`)
    }
    const root = blockOf(SIDEBAR_CSS, ".sb-root")
    assert.match(root, /font-size: var\(--sb-font-size, 13px\);/)
    assert.match(root, /line-height: var\(--sb-line-height, 18px\);/)
  })

  test("density: standard/relaxed add 2/4px to desktop list/menu/popover rows; compact keeps token defaults; phone ignores density", () => {
    for (const [density, step] of [["standard", 2], ["relaxed", 4]]) {
      const body = blockOf(THEME, `:root:root[data-pi-density="${density}"]:not([data-pi-layout="phone"])`)
      assert.equal(px(varOf(body, "--cw-pi-density-step")), step)
      for (const name of ["--cw-row-h", "--cw-menu-row-h", "--cw-popover-row-h"]) {
        assert.equal(px(varOf(body, name)), px(varOf(TOKENS, name)) + step, `${density} ${name}`)
      }
    }
    assert.equal((SIDEBAR_CSS.match(/height: calc\(36px \+ var\(--cw-pi-density-step, 0px\)\);/g) ?? []).length, 3, "session / workspace / plain rows")
    assert.equal((SIDEBAR_CSS.match(/height: calc\(30px \+ var\(--cw-pi-density-step, 0px\)\);/g) ?? []).length, 2, "group header / more")
    const settingsCss = css(read("src/pi/settings/pages/appearance.css"))
    assert.doesNotMatch(settingsCss, /\[data-density/, "no longer scoped only to the appearance page")
    const row = ".settings-row:not(.settings-row--stack, .settings-row--note, .settings-row--subhead)"
    assert.match(blockOf(settingsCss, `:root[data-pi-density="standard"] [data-pi-settings] ${row}`), /min-height: 64px;\s*padding-block: 16px;/)
    assert.match(blockOf(settingsCss, `:root[data-pi-density="relaxed"] [data-pi-settings] ${row}`), /min-height: 72px;\s*padding-block: 20px;/)
  })

  test("UI font: kit/sidebar/settings font variables switch together and match imported font family names", () => {
    for (const [font, family] of [["inter", "Inter Variable"], ["geist", "Geist Variable"]]) {
      const body = blockOf(THEME, `:root:root[data-pi-ui-font="${font}"] :is([data-pi-sidebar], [data-pi-settings])`)
      assert.ok(varOf(body, "--cw-font-sans").startsWith(`"${family}", `), font)
      assert.match(varOf(body, "--cw-font-sans"), /, sans-serif$/)
      assert.equal(varOf(body, "--sb-font-sans"), "var(--cw-font-sans)")
      assert.equal(varOf(body, "--st-font-sans"), "var(--cw-font-sans)")
      assert.ok(read(`node_modules/@fontsource-variable/${font}/wght.css`).includes(`font-family: '${family}'`), `${font} font family name`)
    }
  })
})

test("AppearancePage: desktop persists content width and mono font; phone omits density", () => {
  const page = code(read("src/pi/settings/pages/AppearancePage.tsx"))
  assert.doesNotMatch(page, /data-density=|pageStyle/)
  assert.match(page, /CONTENT_WIDTH_PRESETS/)
  assert.match(page, /SETTINGS_MONO_FONTS/)
  assert.match(page, /<SettingsPageTitle title=\{t\("Appearance"\)\} \/>/)
  assert.doesNotMatch(page, /Changes apply immediately across the interface and are saved only in this browser\./, "redundant footer note removed")
  for (const key of ["accent", "fontSize", "density", "contentWidth", "uiFont", "monoFont"]) assert.match(page, new RegExp(`act\\.setPref\\("${key}", `), key)
  const mobile = code(read("src/pi/settings/mobile/pages/AppearancePage.tsx"))
  assert.doesNotMatch(mobile, /density|DENSIT/, "phone rows use touch sizing and ignore density")
  assert.match(mobile, /<MobileGroup label=\{t\("Animations"\)\}>/)
  assert.match(mobile, /Conversation text and code/, "phone font preview describes only what actually changes")
})

test("--cw-file-icon-js: distinct light/dark values separate from json; contrast >= 4.5 on text/card/pane backgrounds", () => {
  const light = blockOf(css(read("src/pi/styles/tokens.local.css")), ":root")
  const dark = blockOf(THEME, '[data-pi-root][data-pi-theme="dark"]')
  const lightBase = blockOf(TOKENS, ":root")
  for (const [label, body, bgs] of [
    ["light", light, ["--cw-bg", "--cw-surface", "--cw-surface-pane"].map((name) => varOf(lightBase, name))],
    ["dark", dark, ["--cw-bg", "--cw-surface", "--cw-surface-pane", "--cw-code-chip-bg"].map((name) => varOf(dark, name))],
  ]) {
    const js = varOf(body, "--cw-file-icon-js")
    assert.match(js, /^#[0-9a-f]{6}$/i)
    assert.notEqual(js.toLowerCase(), varOf(body, "--cw-file-icon-json").toLowerCase(), `${label}: no longer borrows json color`)
    for (const bg of bgs) assert.ok(contrast(js, bg) >= 4.5, `${label} ${js} on ${bg} ${contrast(js, bg).toFixed(2)}`)
  }
})
