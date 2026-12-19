// Design tokens (P7 B2d full rewrite, plan §8.3, decision 17): the legacy UI token layer (style/design-tokens.css, design-theme.ts, index.css, shell.css) was removed,
// along with legacy V1-R4 token lists, three-theme/skin, and legacy first-frame script tests (see R2/test-rewrite.md). This now checks the new UI tokens:
// - ui/src/pi/styles/tokens.css :root defines exactly 131 --cw-* names (official token table; P10 removed 2 traffic-light size tokens);
// - pi-theme.css dark block only overrides names defined in light (tokens.css / tokens.local.css / pi-theme.css light block), adding none;
// - index.html first-frame theme script (structure; rule-by-rule vm checks live in test/pi-p6-a.test.mjs).
// The P2.6 contrast block (pi contrast) at the end of the file is preserved as-is.
import test, { describe } from "node:test"
import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
const THEME_STORAGE_KEY = "pi-remote.theme"
const THEME_BRIDGE_ATTRIBUTE = "data-pi-theme"
const indexHtml = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "")
const piTokensCss = stripComments(readFileSync(new URL("../ui/src/pi/styles/tokens.css", import.meta.url), "utf8"))
const piTokensLocalCss = stripComments(readFileSync(new URL("../ui/src/pi/styles/tokens.local.css", import.meta.url), "utf8"))
const piThemeCss = stripComments(readFileSync(new URL("../ui/src/components/pi/shared/pi-theme.css", import.meta.url), "utf8"))
// Two small helpers used by the contrast block at the end of the file.

function blockAfter(source, marker) {
  const at = source.indexOf(marker)
  assert.notEqual(at, -1, `missing selector / directive: ${marker}`)
  const open = source.indexOf("{", at)
  assert.notEqual(open, -1, `no { after ${marker}`)
  let depth = 0
  for (let k = open; k < source.length; k += 1) {
    const char = source[k]
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, k)
    }
  }
  throw new Error(`unclosed block: ${marker}`)
}

function declarations(source) {
  const out = new Map()
  const re = /(--[a-z0-9-]+)\s*:\s*([^;{}]+);/g
  let match
  while ((match = re.exec(source))) out.set(match[1], match[2].trim())
  return out
}
/** Custom property names declared inside the first block starting at selector. */
function namesIn(css, selector) {
  const at = css.indexOf(selector)
  assert.ok(at >= 0, `cannot find ${selector}`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return [...css.slice(open + 1, close).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])
}
test("new tokens: pi/styles/tokens.css :root defines exactly 131 unique --cw-* names", () => {
  const names = namesIn(piTokensCss, ":root")
  assert.equal(names.length, 131)
  assert.equal(new Set(names).size, 131)
  assert.deepEqual(names.filter((n) => !n.startsWith("--cw-")), [])
})
test("new tokens: pi-theme.css dark block only overrides names defined in light (one token set, light/dark values)", () => {
  const lightNames = new Set([...namesIn(piTokensCss, ":root"), ...namesIn(piTokensLocalCss, ":root"), ...namesIn(piThemeCss, ":root:root[data-pi-theme],")])
  const dark = namesIn(piThemeCss, ':root:root[data-pi-theme="dark"],')
  assert.ok(dark.length > 0)
  assert.deepEqual(dark.filter((n) => !lightNames.has(n)), [], "dark block defines a token missing from light")
  assert.equal(new Set(dark).size, dark.length, "duplicate token name in dark block")
})
// P7 B1: index.html uses the new UI first-frame script (formerly next.html, P6.4). Rule-by-rule vm parity against pi/model/prefs.ts lives in test/pi-p6-a.test.mjs;
// here we pin structure only: script is in head before the module entry, reads pi_remote_pi_prefs and legacy pi-remote.theme (read-only migration), writes data-pi-theme only.
// Legacy "write data-theme / restore ThemeId skin" was removed with the old UI (decision 1: only data-pi-theme remains).
test("first-frame theme: index.html inline script precedes module entry and reads fixed localStorage keys", () => {
  assert.match(indexHtml, /<html lang="en">/)
  assert.ok(indexHtml.includes('"pi_remote_pi_prefs"'), "first-frame script reads new prefs key")
  assert.ok(indexHtml.includes(`"${THEME_STORAGE_KEY}"`), "legacy pi-remote.theme is read-only migration fallback")
  assert.match(indexHtml, /prefers-color-scheme:\s*dark/)
  assert.ok(indexHtml.includes(`setAttribute("${THEME_BRIDGE_ATTRIBUTE}"`), "first-frame script writes data-pi-theme")
  assert.doesNotMatch(indexHtml, /setAttribute\("data-theme"/, "no longer writes legacy data-theme")
  assert.match(indexHtml, /<meta name="color-scheme" content="light dark" \/>/)
  const scriptAt = indexHtml.indexOf("pi_remote_pi_prefs")
  const headEnd = indexHtml.indexOf("</head>")
  const moduleAt = indexHtml.indexOf('type="module"')
  assert.ok(scriptAt > 0 && scriptAt < headEnd, "theme script must be inside head before styles/React")
  assert.ok(moduleAt > headEnd, "module entry remains at end of body")
  assert.match(indexHtml, /<script type="module" src="\/src\/pi\/main\.tsx"><\/script>/, "entry is the new UI")
})
// ---------------------------------------------------------------------------
// pi contrast (PLAN 2.6; design §4.6 contrast table, v1.2 D-03 / v1.3 R2-D-03). Preserved during P7.3 rewrite (plan §8.3).
// Reads both new UI token sheets: ui/src/pi/styles/tokens.css (light :root) and ui/src/components/pi/shared/pi-theme.css
// (Pi vars and light darkening in `:root:root[data-pi-theme], [data-pi-root]`, dark overrides in `[data-pi-theme="dark"]`).
// All three layers land on the same element (PiRoot), so merging in cascade order and resolving var() matches computed browser styles.
// tokens.local.css defines no colors in this table and is skipped. The error marker "!" text colors are read from PiSidebar.tsx class names.
// Rules follow §4.6: readable text >= 4.5; non-text like focus ring and error marker "!" >= 3; "avoid" rows assert ratio stays below the threshold
// to catch accidental future misuse. Every pair also checks the rounded ratio documented in §4.6 (within 0.01).
const PI_TEXT_MIN = 4.5
const PI_NON_TEXT_MIN = 3
const PI_RATIO_TOLERANCE = 0.01
const PI_LIGHT_SELECTOR = ":root:root[data-pi-theme],"
const PI_DARK_SELECTOR = ':root:root[data-pi-theme="dark"],'
const PI_LIGHTBOX_ON_PAGE = ["--cw-pi-lightbox-bg", "--cw-bg"]

let piThemeCache
function piTheme() {
  if (piThemeCache) return piThemeCache
  const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "")
  const tokens = strip(readFileSync(new URL("../ui/src/pi/styles/tokens.css", import.meta.url), "utf8"))
  const theme = strip(readFileSync(new URL("../ui/src/components/pi/shared/pi-theme.css", import.meta.url), "utf8"))
  const root = declarations(blockAfter(tokens, ":root {"))
  const lightBlock = declarations(blockAfter(theme, PI_LIGHT_SELECTOR))
  const darkBlock = declarations(blockAfter(theme, PI_DARK_SELECTOR))
  piThemeCache = {
    lightBlock,
    darkBlock,
    vars: {
      light: new Map([...root, ...lightBlock]),
      dark: new Map([...root, ...lightBlock, ...darkBlock]),
    },
  }
  return piThemeCache
}

function piParseColor(value) {
  const text = value.trim()
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1]
    const channel = (k) => Number.parseInt(digits.slice(k, k + 2), 16)
    return { r: channel(0), g: channel(2), b: channel(4), a: 1 }
  }
  const rgb = text.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
  throw new Error(`unrecognized color: ${value}`)
}

// ref: token name resolved under theme; "light:--x" always resolves under light (lightbox comparison rows); "#..." / "rgba(...)" are literals.
// Follows var(--x) references inside compound values such as `2px solid var(--cw-blue)`.
function piColor(theme, ref, trail = []) {
  if (ref.startsWith("light:")) return piColor("light", ref.slice("light:".length), trail)
  if (!ref.startsWith("--")) return piParseColor(ref)
  const vars = piTheme().vars[theme]
  assert.ok(vars.has(ref), `missing token ${ref} in ${theme}`)
  const value = vars.get(ref)
  const inner = value.match(/var\(\s*(--[a-z0-9-]+)/)
  if (!inner) return piParseColor(value)
  assert.ok(!trail.includes(inner[1]), `circular reference: ${[...trail, ref, inner[1]].join(" -> ")}`)
  return piColor(theme, inner[1], [...trail, ref])
}

// Backdrop: token/literal color, or [top, bottom] composited by alpha onto an opaque backdrop and rounded to 8-bit
// (§4.6: "rgba(0,0,0,.85) over #F7F7F7 = #252525").
function piBackdrop(theme, bg) {
  if (Array.isArray(bg)) {
    const [top, bottom] = [piColor(theme, bg[0]), piBackdrop(theme, bg[1])]
    const mix = (upper, lower) => Math.round(upper * top.a + lower * (1 - top.a))
    return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 }
  }
  const color = piColor(theme, bg)
  assert.equal(color.a, 1, `${bg} under ${theme} is translucent; write it as [top, bottom]`)
  return color
}

function piLuminance({ r, g, b }) {
  const linear = (value) => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function piContrast(fg, bg) {
  const [high, low] = [piLuminance(fg), piLuminance(bg)].sort((x, y) => y - x)
  return (high + 0.05) / (low + 0.05)
}

function piHex({ r, g, b }) {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`
}

// PiRowMarker error badge: solid red circle with centered "!" (design §4.7). Reads bg token and both theme text colors from class names.
function piErrorMarker() {
  const source = readFileSync(new URL("../ui/src/components/pi/shared/PiSidebar.tsx", import.meta.url), "utf8")
  const className = source.match(/className="([^"]*\bbg-\(--cw-pi-error\)[^"]*)"/)?.[1]
  assert.ok(className, "cannot find error marker className (bg-(--cw-pi-error)) in PiSidebar.tsx")
  const classes = className.split(/\s+/)
  const dark = classes.map((name) => name.match(/^in-data-\[pi-theme=dark\]:text-\[(#[0-9a-f]{6})\]$/i)?.[1]).find(Boolean)
  assert.ok(classes.includes("text-white"), `error marker light text is not text-white: ${className}`)
  assert.ok(dark, `error marker missing dark text color in-data-[pi-theme=dark]:text-[#...]: ${className}`)
  return { bg: "--cw-pi-error", light: "#ffffff", dark }
}

// §4.6 contrast table, one entry per row. verdict: use = must meet min; avoid = marked "avoid", must stay below min.
// pairs: [foreground/marker, backdrop, documented contrast ratio].
const PI_CONTRAST_TABLE = [
  {
    row: "secondary #6A6B6D on bg / sidebar / surface",
    theme: "light",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-text-secondary", "--cw-bg", 4.98],
      ["--cw-pi-text-secondary", "--cw-sidebar-bg", 4.6],
      ["--cw-pi-text-secondary", "--cw-surface", 5.24],
    ],
  },
  {
    row: "secondary #6A6B6D on chip / selected row (avoid, use text-2)",
    theme: "light",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-text-secondary", "--cw-chip-bg", 4.27],
      ["--cw-pi-text-secondary", "--cw-row-selected", 4.12],
    ],
  },
  {
    row: "text-2 #57585A on chip / selected row / palette selected / palette",
    theme: "light",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-text-2", "--cw-chip-bg", 5.71],
      ["--cw-text-2", "--cw-row-selected", 5.5],
      ["--cw-text-2", "--cw-palette-row-selected", 5.09],
      ["--cw-text-2", "--cw-palette-bg", 5.97],
    ],
  },
  {
    row: "dark secondary #8E8E93 on bg / sidebar / surface / status line",
    theme: "dark",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-text-secondary", "--cw-bg", 5.55],
      ["--cw-pi-text-secondary", "--cw-sidebar-bg", 5.22],
      ["--cw-pi-text-secondary", "--cw-surface", 4.87],
      ["--cw-pi-text-secondary", "--cw-pi-status-line-bg", 4.81],
    ],
  },
  {
    row: "dark secondary #8E8E93 on selected row / chip (avoid, use text-2)",
    theme: "dark",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-text-secondary", "--cw-row-selected", 4.15],
      ["--cw-pi-text-secondary", "--cw-chip-bg", 4.27],
    ],
  },
  {
    row: "dark text-2 #B4B4B8 on selected row / chip / palette selected",
    theme: "dark",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-text-2", "--cw-row-selected", 6.55],
      ["--cw-text-2", "--cw-chip-bg", 6.74],
      ["--cw-text-2", "--cw-palette-row-selected", 6.09],
    ],
  },
  {
    row: "cost warning avoids --cw-orange #B88A2E as text",
    theme: "light",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [["--cw-orange", "--cw-surface", 3.08]],
  },
  {
    row: "cost warning --cw-pi-warning #8A6516 on surface / white / bg",
    theme: "light",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-warning", "--cw-surface", 5.22],
      ["--cw-pi-warning", "#ffffff", 5.31],
      ["--cw-pi-warning", "--cw-bg", 4.96],
    ],
  },
  {
    row: "dark cost warning #D9AE57 on surface / pane",
    theme: "dark",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-warning", "--cw-surface", 7.67],
      ["--cw-pi-warning", "--cw-surface-pane", 8.04],
    ],
  },
  {
    row: "thinking body / phase label on bg",
    theme: "light",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-thinking-body", "--cw-bg", 4.98],
      ["--cw-thinking-phase", "--cw-bg", 6.65],
    ],
  },
  {
    row: "dark thinking body / phase label on bg",
    theme: "dark",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-thinking-body", "--cw-bg", 5.55],
      ["--cw-thinking-phase", "--cw-bg", 8.75],
    ],
  },
  {
    row: 'default placeholder --cw-text-4 #A8A8A8 carries no critical info (only "Continue asking…")',
    theme: "light",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [["--cw-text-4", "--cw-surface", 2.34]],
  },
  {
    row: "focus ring --cw-pi-focus-ring (--cw-blue #047ABD) on bg / sidebar / selected row (non-text)",
    theme: "light",
    verdict: "use",
    min: PI_NON_TEXT_MIN,
    pairs: [
      ["--cw-pi-focus-ring", "--cw-bg", 4.33],
      ["--cw-pi-focus-ring", "--cw-sidebar-bg", 4.0],
      ["--cw-pi-focus-ring", "--cw-row-selected", 3.58],
    ],
  },
  {
    row: "dark focus ring #3A9BD9 on bg / selected row (non-text)",
    theme: "dark",
    verdict: "use",
    min: PI_NON_TEXT_MIN,
    pairs: [
      ["--cw-pi-focus-ring", "--cw-bg", 5.92],
      ["--cw-pi-focus-ring", "--cw-row-selected", 4.43],
    ],
  },
  {
    row: "lightbox text --cw-pi-lightbox-fg #B4B4B8 / #FFFFFF over light page",
    theme: "light",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-lightbox-fg", PI_LIGHTBOX_ON_PAGE, 7.42],
      ["#ffffff", PI_LIGHTBOX_ON_PAGE, 15.33],
    ],
  },
  {
    row: "lightbox text --cw-pi-lightbox-fg #B4B4B8 / #FFFFFF over dark page",
    theme: "dark",
    verdict: "use",
    min: PI_TEXT_MIN,
    pairs: [
      ["--cw-pi-lightbox-fg", PI_LIGHTBOX_ON_PAGE, 9.98],
      ["#ffffff", PI_LIGHTBOX_ON_PAGE, 20.62],
    ],
  },
  {
    // Control row: lightbox ignores theme, so both pages compare against light #6A6B6D.
    row: "secondary #6A6B6D on lightbox backdrop (avoid: lightbox uses fixed colors)",
    theme: "light",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [["--cw-pi-text-secondary", PI_LIGHTBOX_ON_PAGE, 2.87]],
  },
  {
    row: "secondary #6A6B6D on lightbox backdrop, dark page (avoid)",
    theme: "dark",
    verdict: "avoid",
    min: PI_TEXT_MIN,
    pairs: [["light:--cw-pi-text-secondary", PI_LIGHTBOX_ON_PAGE, 3.87]],
  },
  {
    row: 'error marker "!": light white text on #9C4558 (non-text)',
    theme: "light",
    verdict: "use",
    min: PI_NON_TEXT_MIN,
    pairs: [["marker:light", "marker:bg", 6.17]],
  },
  {
    row: 'error marker "!": dark #161617 on #E0899B (non-text)',
    theme: "dark",
    verdict: "use",
    min: PI_NON_TEXT_MIN,
    pairs: [["marker:dark", "marker:bg", 7.08]],
  },
  {
    row: 'error marker "!": dark must not use white text (only 2.55)',
    theme: "dark",
    verdict: "avoid",
    min: PI_NON_TEXT_MIN,
    pairs: [["#ffffff", "marker:bg", 2.55]],
  },
]

describe("pi contrast", () => {
  const resolveMarker = (ref) => {
    if (!ref.startsWith("marker:")) return ref
    return piErrorMarker()[ref.slice("marker:".length)]
  }

  for (const { row, theme, verdict, min, pairs } of PI_CONTRAST_TABLE) {
    test(`${theme} · ${row}: ${verdict === "use" ? ">=" : "<"} ${min}`, () => {
      for (const [fgRef, bgRef, expected] of pairs) {
        const fg = piColor(theme, resolveMarker(fgRef))
        assert.equal(fg.a, 1, `${fgRef} is translucent`)
        const bg = piBackdrop(theme, Array.isArray(bgRef) ? bgRef : resolveMarker(bgRef))
        const ratio = piContrast(fg, bg)
        const label = `${fgRef} ${piHex(fg)} / ${Array.isArray(bgRef) ? bgRef.join(" over ") : bgRef} ${piHex(bg)} = ${ratio.toFixed(3)}`
        if (verdict === "use") assert.ok(ratio >= min, `${label}, below ${min}`)
        else assert.ok(ratio < min, `${label}, marked "avoid" yet met ${min}`)
        assert.ok(Math.abs(ratio - expected) <= PI_RATIO_TOLERANCE, `${label}, §4.6 lists ${expected}`)
      }
    })
  }

  test("values match §4.6: secondary, warning, thinking references existing tokens, focus ring reads --cw-blue", () => {
    const hex = (theme, ref) => piHex(piColor(theme, ref))
    assert.equal(hex("light", "--cw-pi-text-secondary"), "#6a6b6d")
    assert.equal(hex("dark", "--cw-pi-text-secondary"), "#8e8e93")
    assert.equal(hex("light", "--cw-pi-warning"), "#8a6516")
    assert.equal(hex("dark", "--cw-pi-warning"), "#d9ae57")
    assert.equal(hex("light", "--cw-blue"), "#047abd")
    assert.equal(hex("dark", "--cw-blue"), "#3a9bd9")
    const { lightBlock, darkBlock } = piTheme()
    assert.equal(lightBlock.get("--cw-pi-focus-ring"), "2px solid var(--cw-blue)")
    // Thinking block: body = secondary, phase = text-2; both themes reference existing tokens rather than hardcoded colors.
    for (const block of [lightBlock, darkBlock]) {
      assert.equal(block.get("--cw-thinking-body"), "var(--cw-pi-text-secondary)")
      assert.equal(block.get("--cw-thinking-phase"), "var(--cw-text-2)")
    }
  })

  test("lightbox ignores theme: --cw-pi-lightbox-bg / -fg defined only in light block, never overridden in dark", () => {
    const { lightBlock, darkBlock } = piTheme()
    assert.equal(lightBlock.get("--cw-pi-lightbox-bg"), "rgba(0, 0, 0, 0.85)")
    assert.equal(lightBlock.get("--cw-pi-lightbox-fg")?.toLowerCase(), "#b4b4b8")
    assert.equal(darkBlock.has("--cw-pi-lightbox-bg"), false, "dark block must not override --cw-pi-lightbox-bg")
    assert.equal(darkBlock.has("--cw-pi-lightbox-fg"), false, "dark block must not override --cw-pi-lightbox-fg")
    // Composited backdrops match §4.6: light page #252525, dark page #030303.
    assert.equal(piHex(piBackdrop("light", PI_LIGHTBOX_ON_PAGE)), "#252525")
    assert.equal(piHex(piBackdrop("dark", PI_LIGHTBOX_ON_PAGE)), "#030303")
  })
})
