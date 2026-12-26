// P4 prefabs (lane-p4pre): shortcut matching and Esc layering (PLAN 4.2), highlight routing and shiki tokens (PLAN 4.4),
// reduced-motion pure logic (PLAN 4.5). Pure Node test loading .ts sources directly from ui/src/pi;
// shiki runs in Node, so python / bash / go use real shiki tokenization.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  PI_SHORTCUT_KEYS,
  escTargetOf,
  piPlatformOf,
  piShortcutAllowed,
  piShortcutOf,
} from "../ui/src/pi/model/shortcuts.ts"
import { focusKindOf, isEditableTarget } from "../ui/src/pi/hooks/usePiShortcuts.ts"
import {
  PI_SYNTAX_FOREGROUND,
  PI_SYNTAX_THEME,
  highlightLangOfPath,
  highlightRouteOf,
  highlightToLines,
  toHighlightLines,
} from "../ui/src/pi/model/highlight.ts"
import {
  HIGHLIGHT_CACHE_MAX_CHARS,
  HIGHLIGHT_CACHE_MAX_ENTRIES,
  HIGHLIGHT_CACHE_MAX_ENTRY_CHARS,
  cachedHighlight,
  clearHighlightCache,
  highlightCacheStats,
  highlightLinesFor,
} from "../ui/src/components/pi/conversation/highlightCache.ts"
import {
  PAGE_TRANSITION_MS,
  REDUCED_MOTION_QUERY,
  motionOf,
  readReducedMotion,
  subscribeReducedMotion,
} from "../ui/src/pi/hooks/useReducedMotion.ts"

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")

/** Build a key event with no modifiers pressed by default */
function key(k, mods = {}) {
  return { key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods }
}
const mac = (k, mods = {}) => piShortcutOf(key(k, { metaKey: true, ...mods }), "mac")
const win = (k, mods = {}) => piShortcutOf(key(k, { ctrlKey: true, ...mods }), "other")

// ---------- 4.2 Shortcuts ----------

test("shortcuts: five Cmd combos on mac map to one action each", () => {
  assert.equal(mac("O", { shiftKey: true }), "new-session")
  assert.equal(mac("o", { shiftKey: true }), "new-session")
  assert.equal(mac("k"), "command-palette")
  assert.equal(mac("b"), "toggle-sidebar")
  assert.equal(mac("."), "toggle-pane")
  assert.equal(mac(","), "settings")
})

test("shortcuts: Windows / Linux use Ctrl; Meta (Win key) does not trigger", () => {
  assert.equal(win("O", { shiftKey: true }), "new-session")
  assert.equal(win("k"), "command-palette")
  assert.equal(win("b"), "toggle-sidebar")
  assert.equal(win("."), "toggle-pane")
  assert.equal(win(","), "settings")
  assert.equal(piShortcutOf(key("k", { metaKey: true }), "other"), null)
})

test("shortcuts: Ctrl cannot substitute for Cmd on mac; Cmd+Ctrl together does not match", () => {
  assert.equal(piShortcutOf(key("k", { ctrlKey: true }), "mac"), null)
  assert.equal(mac("k", { ctrlKey: true }), null)
  assert.equal(win("k", { metaKey: true }), null)
})

test("shortcuts: Cmd+K only opens command palette (D-01); Shift+Cmd+K does not trigger", () => {
  assert.equal(mac("k"), "command-palette")
  assert.equal(mac("K", { shiftKey: true }), null)
  assert.equal(PI_SHORTCUT_KEYS["command-palette"].mac, "⌘K")
  const actions = Object.keys(PI_SHORTCUT_KEYS)
  assert.equal(actions.filter((a) => PI_SHORTCUT_KEYS[a].mac === "⌘K").length, 1)
  assert.ok(!actions.some((a) => /search/.test(a)), "no search shortcut")
})

test("shortcuts: Shift applies only to Shift+Cmd+O; bare Cmd+O is reserved for the browser", () => {
  assert.equal(mac("o"), null)
  assert.equal(mac("B", { shiftKey: true }), null)
  assert.equal(mac(">", { shiftKey: true, code: "Period" }), null)
  assert.equal(mac("<", { shiftKey: true, code: "Comma" }), null)
})

test("shortcuts: Alt held disables all shortcuts", () => {
  for (const k of ["k", "b", ".", ","]) assert.equal(mac(k, { altKey: true }), null)
  assert.equal(mac("O", { shiftKey: true, altKey: true }), null)
  assert.equal(piShortcutOf(key("Escape", { altKey: true }), "mac"), null)
})

test("shortcuts: falls back to code when keyboard layout remaps key", () => {
  assert.equal(mac("л", { code: "KeyK" }), "command-palette")
  assert.equal(mac("и", { code: "KeyB" }), "toggle-sidebar")
  assert.equal(mac("ю", { code: "Period" }), "toggle-pane")
  assert.equal(mac("б", { code: "Comma" }), "settings")
  assert.equal(mac("Щ", { shiftKey: true, code: "KeyO" }), "new-session")
})

test("shortcuts: unmodified letters, /, and ? are not shortcuts (no single-key shortcuts)", () => {
  for (const k of ["k", "b", "o", "O", "/", "?", ".", ","]) {
    assert.equal(piShortcutOf(key(k), "mac"), null)
    assert.equal(piShortcutOf(key(k, { shiftKey: true }), "other"), null)
  }
})

test("shortcuts: IME composition (isComposing / keyCode 229) and key repeat never trigger, including Esc", () => {
  assert.equal(mac("k", { isComposing: true }), null)
  assert.equal(mac("k", { keyCode: 229 }), null)
  assert.equal(mac("k", { repeat: true }), null)
  assert.equal(piShortcutOf(key("Escape", { isComposing: true }), "mac"), null)
  assert.equal(piShortcutOf(key("Escape", { repeat: true }), "mac"), null)
})

test("shortcuts: all five Cmd combos and Esc still match when focus is in an input", () => {
  assert.equal(mac("k", { editable: true }), "command-palette")
  assert.equal(mac("O", { shiftKey: true, editable: true }), "new-session")
  assert.equal(win(",", { editable: true }), "settings")
  assert.equal(piShortcutOf(key("Escape", { editable: true }), "mac"), "escape")
})

test("shortcuts: only bare Esc enters layering; modified Esc is ignored", () => {
  assert.equal(piShortcutOf(key("Escape"), "mac"), "escape")
  assert.equal(piShortcutOf(key("Escape"), "other"), "escape")
  assert.equal(piShortcutOf(key("Escape", { metaKey: true }), "mac"), null)
  assert.equal(piShortcutOf(key("Escape", { shiftKey: true }), "other"), null)
})

test("shortcuts: open menu or overlay blocks Cmd combos while Esc still layers", () => {
  const none = { menuOpen: false, overlayOpen: false }
  for (const a of ["new-session", "command-palette", "toggle-sidebar", "toggle-pane", "settings"]) {
    assert.equal(piShortcutAllowed(a, none), true)
    assert.equal(piShortcutAllowed(a, { menuOpen: true, overlayOpen: false }), false)
    assert.equal(piShortcutAllowed(a, { menuOpen: false, overlayOpen: true }), false)
  }
  assert.equal(piShortcutAllowed("escape", { menuOpen: true, overlayOpen: true }), true)
})

test("shortcuts: Esc layering = menu -> overlay -> stop generating (K06) -> none", () => {
  const base = { menuOpen: false, overlayOpen: false, canStop: false, focus: "other" }
  assert.equal(escTargetOf({ ...base, menuOpen: true, overlayOpen: true, canStop: true }), "menu")
  assert.equal(escTargetOf({ ...base, overlayOpen: true, canStop: true }), "overlay")
  assert.equal(escTargetOf({ ...base, canStop: true }), "stop")
  assert.equal(escTargetOf({ ...base, canStop: true, focus: "composer" }), "stop")
  assert.equal(escTargetOf(base), "none")
  assert.equal(escTargetOf({ ...base, focus: "composer" }), "none")
})

test("shortcuts: when focus is in other inputs (rename/search), Esc does not stop generation but still closes menu / overlay", () => {
  const base = { menuOpen: false, overlayOpen: false, canStop: true, focus: "editable" }
  assert.equal(escTargetOf(base), "none")
  assert.equal(escTargetOf({ ...base, menuOpen: true }), "menu")
  assert.equal(escTargetOf({ ...base, overlayOpen: true }), "overlay")
})

test("shortcuts: repeated Esc closes one layer at a time", () => {
  const state = { menuOpen: true, overlayOpen: true, canStop: true, focus: "composer" }
  const seen = []
  for (;;) {
    const t = escTargetOf(state)
    seen.push(t)
    if (t === "menu") state.menuOpen = false
    else if (t === "overlay") state.overlayOpen = false
    else if (t === "stop") state.canStop = false
    else break
  }
  assert.deepEqual(seen, ["menu", "overlay", "stop", "none"])
})

test("shortcuts: platform detection and display labels", () => {
  assert.equal(piPlatformOf({ platform: "MacIntel" }), "mac")
  assert.equal(piPlatformOf({ userAgentData: { platform: "macOS" } }), "mac")
  assert.equal(piPlatformOf({ platform: "iPad" }), "mac")
  assert.equal(piPlatformOf({ platform: "Win32" }), "other")
  assert.equal(piPlatformOf({ platform: "Linux x86_64" }), "other")
  assert.equal(piPlatformOf(null), "other")
  assert.deepEqual(PI_SHORTCUT_KEYS["new-session"], { mac: "⇧⌘O", other: "Ctrl+Shift+O" })
  assert.equal(PI_SHORTCUT_KEYS["toggle-pane"].mac, "⌘.")
  assert.equal(PI_SHORTCUT_KEYS.settings.mac, "⌘,")
})

test("shortcuts: focus classification (for hook)", () => {
  const el = (tagName, extra = {}) => ({ tagName, closest: () => null, ...extra })
  assert.equal(isEditableTarget(el("INPUT")), true)
  assert.equal(isEditableTarget(el("textarea")), true)
  assert.equal(isEditableTarget(el("SELECT")), true)
  assert.equal(isEditableTarget(el("DIV", { isContentEditable: true })), true)
  assert.equal(isEditableTarget(el("SPAN", { closest: (s) => (s.includes("contenteditable") ? {} : null) })), true)
  assert.equal(isEditableTarget(el("BUTTON")), false)
  assert.equal(isEditableTarget(null), false)
  assert.equal(isEditableTarget({}), false)

  const composerBox = el("TEXTAREA", { closest: (s) => (s.includes("pi-follow-up-composer") ? {} : null) })
  const emptyBox = el("TEXTAREA", { closest: (s) => (s.includes("pi-empty-composer") ? {} : null) })
  assert.equal(focusKindOf(composerBox), "composer")
  assert.equal(focusKindOf(emptyBox), "composer")
  assert.equal(focusKindOf(el("INPUT")), "editable")
  assert.equal(focusKindOf(el("BUTTON")), "other")
  assert.equal(focusKindOf(el("INPUT"), () => true), "composer")
})

test("shortcuts: usePiShortcuts listens on bubble phase, skips defaultPrevented, leaves legacy useShortcuts untouched", () => {
  const src = read("../ui/src/pi/hooks/usePiShortcuts.ts")
  assert.match(src, /addEventListener\("keydown", onKeyDown\)/)
  assert.doesNotMatch(src, /addEventListener\("keydown", onKeyDown, true\)/)
  assert.match(src, /if \(event\.defaultPrevented\) return/)
  assert.match(src, /from "\.\.\/model\/shortcuts\.ts"/)
  assert.doesNotMatch(src, /components\/pi\//, "hook must not depend on concrete components")
})

// ---------- 4.4 Code Highlighting ----------

test("highlight: 6 kit-supported languages (with aliases) route to kit tokenizer", () => {
  const cases = {
    ts: "ts", typescript: "ts", mts: "ts", TSX: "tsx", js: "js", javascript: "js", mjs: "js", cjs: "js",
    jsx: "jsx", json: "json", html: "html", " HTML ": "html",
  }
  for (const [input, lang] of Object.entries(cases)) {
    assert.deepEqual(highlightRouteOf(input), { via: "kit", lang }, input)
  }
})

test("highlight: empty, text, and plaintext route to plain", () => {
  for (const input of [undefined, null, "", "  ", "text", "txt", "plain", "plaintext", "PlainText"]) {
    assert.deepEqual(highlightRouteOf(input), { via: "plain" }, String(input))
  }
})

test("highlight: other languages route to shiki with common aliases normalized", () => {
  assert.deepEqual(highlightRouteOf("python"), { via: "shiki", lang: "python" })
  assert.deepEqual(highlightRouteOf("py"), { via: "shiki", lang: "python" })
  assert.deepEqual(highlightRouteOf("bash"), { via: "shiki", lang: "bash" })
  assert.deepEqual(highlightRouteOf("sh"), { via: "shiki", lang: "bash" })
  assert.deepEqual(highlightRouteOf("zsh"), { via: "shiki", lang: "bash" })
  assert.deepEqual(highlightRouteOf("shell"), { via: "shiki", lang: "bash" })
  assert.deepEqual(highlightRouteOf("go"), { via: "shiki", lang: "go" })
  assert.deepEqual(highlightRouteOf("golang"), { via: "shiki", lang: "go" })
  assert.deepEqual(highlightRouteOf("rust"), { via: "shiki", lang: "rust" })
  assert.deepEqual(highlightRouteOf("css"), { via: "shiki", lang: "css" })
  assert.deepEqual(highlightRouteOf("py title=a.py"), { via: "shiki", lang: "python" }, "fence meta uses only the first word")
})

test("highlight: file path -> language name -> route", () => {
  assert.equal(highlightLangOfPath("ui/src/a.tsx"), "tsx")
  assert.equal(highlightLangOfPath("scripts/run.py"), "py")
  assert.equal(highlightLangOfPath("deploy/push.sh"), "sh")
  assert.equal(highlightLangOfPath("cmd/main.go"), "go")
  assert.equal(highlightLangOfPath("C:\\x\\y.MJS"), "mjs")
  assert.equal(highlightLangOfPath("Dockerfile"), "docker")
  assert.equal(highlightLangOfPath("Makefile"), "make")
  assert.equal(highlightLangOfPath("README"), "text")
  assert.equal(highlightLangOfPath(".gitignore"), "text")
  assert.equal(highlightRouteOf(highlightLangOfPath("a/b.ts")).via, "kit")
  assert.equal(highlightRouteOf(highlightLangOfPath("a/b.py")).via, "shiki")
  assert.equal(highlightRouteOf(highlightLangOfPath("README")).via, "plain")
})

const SYNTAX_VAR = /^var\(--cw-syntax-[a-z-]+(, var\(--(cw-syntax-[a-z-]+|cw-text(-2)?)\))?\)$/
const HEX_OR_RGB = /#[0-9a-f]{3,8}\b|rgba?\(/i

test("highlight: every theme color is a --cw-syntax-* variable (default foreground = --cw-text), no hardcoded colors", () => {
  assert.equal(PI_SYNTAX_THEME.colors["editor.foreground"], PI_SYNTAX_FOREGROUND)
  assert.equal(PI_SYNTAX_FOREGROUND, "var(--cw-text)")
  for (const rule of PI_SYNTAX_THEME.settings) {
    const fg = rule.settings.foreground
    if (!rule.scope) {
      assert.equal(fg, PI_SYNTAX_FOREGROUND)
      continue
    }
    assert.match(fg, SYNTAX_VAR, String(rule.scope))
    assert.doesNotMatch(fg, HEX_OR_RGB)
  }
})

test("highlight: toHighlightLines strips default foreground, converts italic, and merges same-style tokens (pure)", () => {
  const lines = toHighlightLines([
    [
      { content: "def", color: "var(--cw-syntax-keyword)", fontStyle: 0 },
      { content: " ", color: "var(--cw-text)", fontStyle: 0 },
      { content: "f", color: "VAR(--CW-TEXT)", fontStyle: 0 },
      { content: "", color: "var(--cw-syntax-string)" },
    ],
    [{ content: "# c", color: "var(--cw-syntax-comment, var(--cw-text-2))", fontStyle: 1 }],
    [],
  ])
  assert.deepEqual(lines, [
    [{ text: "def", color: "var(--cw-syntax-keyword)" }, { text: " f" }],
    [{ text: "# c", color: "var(--cw-syntax-comment, var(--cw-text-2))", italic: true }],
    [],
  ])
})

const SAMPLES = {
  python: [
    "import os",
    "",
    "def load(path: str) -> dict:",
    "    # read config",
    '    return {"a": 1, "n": None}',
    'print(load("x"))',
  ].join("\n"),
  bash: [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'NAME="pi"',
    'if [ -n "$NAME" ]; then',
    '  echo "hi $NAME" && exit 0',
    "fi",
  ].join("\n"),
  go: [
    "package main",
    "",
    'import "fmt"',
    "",
    "// entry",
    "func main() {",
    "\tx := 42",
    '\tfmt.Println("hi", x, nil)',
    "}",
  ].join("\n"),
}

/** Find token in tokenized lines whose text matches exactly */
const find = (lines, text) => lines.flat().find((t) => t.text === text)

for (const [lang, code] of Object.entries(SAMPLES)) {
  test(`highlight: ${lang} tokenized via shiki using only --cw-syntax-* color variables`, async () => {
    const lines = await highlightToLines(code, lang)
    assert.ok(lines, "shiki should highlight")
    assert.equal(lines.length, code.split("\n").length, "line count matches source")
    assert.equal(lines.map((l) => l.map((t) => t.text).join("")).join("\n"), code, "source text preserved verbatim")
    const colored = lines.flat().filter((t) => t.color)
    assert.ok(colored.length >= 5, "has enough colored tokens")
    for (const t of lines.flat()) {
      if (t.color === undefined) continue
      assert.match(t.color, SYNTAX_VAR, `${lang}: ${JSON.stringify(t)}`)
      assert.doesNotMatch(t.color, HEX_OR_RGB)
    }
    const kinds = new Set(colored.map((t) => t.color.match(/--cw-syntax-([a-z-]+)/)[1]))
    for (const k of ["keyword", "string", "comment"]) assert.ok(kinds.has(k), `${lang} includes ${k}`)
  })
}

test("highlight: key token colors match (python / bash / go)", async () => {
  const py = await highlightToLines(SAMPLES.python, "py")
  assert.equal(find(py, "def").color, "var(--cw-syntax-keyword)")
  assert.equal(find(py, "load").color, "var(--cw-syntax-func, var(--cw-syntax-keyword))")
  assert.equal(find(py, "# read config").italic, true)
  assert.match(find(py, "# read config").color, /--cw-syntax-comment/)
  assert.match(find(py, "1").color, /--cw-syntax-number/)

  const sh = await highlightToLines(SAMPLES.bash, "sh")
  assert.match(find(sh, "#!/usr/bin/env bash").color, /--cw-syntax-comment/)
  assert.equal(find(sh, "if").color, "var(--cw-syntax-keyword)")
  assert.equal(find(sh, "fi").color, "var(--cw-syntax-keyword)")
  assert.equal(find(sh, '"pi"').color, "var(--cw-syntax-string)")

  const go = await highlightToLines(SAMPLES.go, "golang")
  assert.equal(find(go, "func").color, "var(--cw-syntax-keyword)")
  assert.equal(find(go, "package").color, "var(--cw-syntax-keyword)")
  assert.equal(find(go, '"fmt"').color, "var(--cw-syntax-string)")
  assert.match(find(go, "Println").color, /--cw-syntax-func/)
  assert.match(find(go, "// entry").color, /--cw-syntax-comment/)
})

test("highlight: unknown language returns null (caller renders plain text); \\r\\n treated as \\n", async () => {
  assert.equal(await highlightToLines("x = 1", "no-such-lang-xyz"), null)
  const lines = await highlightToLines("a = 1\r\nb = 2", "python")
  assert.equal(lines.length, 2)
  assert.equal(lines[1].map((t) => t.text).join(""), "b = 2")
})

test("highlight: shiki is only dynamically imported (keeps shiki grammars out of main chunk)", () => {
  const src = read("../ui/src/pi/model/highlight.ts")
  const staticImports = src.match(/^import\s[^\n]*from\s+["']shiki[^"']*["']/gm) ?? []
  for (const line of staticImports) assert.match(line, /^import type /, line)
  assert.doesNotMatch(src, /from\s+["']@shikijs\//)
  assert.match(src, /import\("shiki"\)/)
})

// ---------- 4.5 reduced-motion ----------

/** Fake matchMedia: records queries, toggles matches, and fires change listeners */
function fakeMatchMedia(initial, { legacy = false } = {}) {
  const listeners = new Set()
  const state = { matches: initial, queries: [], listeners }
  const mql = {
    get matches() {
      return state.matches
    },
  }
  if (legacy) {
    mql.addListener = (fn) => listeners.add(fn)
    mql.removeListener = (fn) => listeners.delete(fn)
  } else {
    mql.addEventListener = (type, fn) => type === "change" && listeners.add(fn)
    mql.removeEventListener = (type, fn) => type === "change" && listeners.delete(fn)
  }
  const matchMedia = (q) => {
    state.queries.push(q)
    return mql
  }
  const flip = (v) => {
    state.matches = v
    for (const fn of [...listeners]) fn()
  }
  return { matchMedia, state, flip }
}

test("reduced-motion: query string and reader", () => {
  assert.equal(REDUCED_MOTION_QUERY, "(prefers-reduced-motion: reduce)")
  const on = fakeMatchMedia(true)
  assert.equal(readReducedMotion(on.matchMedia), true)
  assert.deepEqual(on.state.queries, [REDUCED_MOTION_QUERY])
  assert.equal(readReducedMotion(fakeMatchMedia(false).matchMedia), false)
})

test("reduced-motion: returns false without window / matchMedia (Node/SSR) or when matchMedia throws", () => {
  assert.equal(typeof globalThis.window, "undefined")
  assert.equal(readReducedMotion(), false)
  assert.equal(readReducedMotion(null), false)
  assert.equal(readReducedMotion(() => { throw new Error("boom") }), false)
  const unsubscribe = subscribeReducedMotion(() => {})
  assert.equal(typeof unsubscribe, "function")
  unsubscribe()
})

test("reduced-motion: subscribes to system setting changes and stops after unsubscribe (including legacy Safari addListener)", () => {
  for (const legacy of [false, true]) {
    const mm = fakeMatchMedia(false, { legacy })
    let calls = 0
    const unsubscribe = subscribeReducedMotion(() => calls++, mm.matchMedia)
    assert.equal(mm.state.listeners.size, 1)
    mm.flip(true)
    assert.equal(calls, 1)
    assert.equal(readReducedMotion(mm.matchMedia), true)
    unsubscribe()
    assert.equal(mm.state.listeners.size, 0)
    mm.flip(false)
    assert.equal(calls, 1)
  }
})

test("reduced-motion: four motions controlled by motionOf (design §4.7)", () => {
  assert.deepEqual(motionOf(false), {
    pageTransitionMs: PAGE_TRANSITION_MS,
    sheetSlide: true,
    fadeOut: true,
    scrollBehavior: "smooth",
  })
  assert.equal(PAGE_TRANSITION_MS, 240)
  assert.deepEqual(motionOf(true), { pageTransitionMs: 0, sheetSlide: false, fadeOut: false, scrollBehavior: "auto" })
})

test("reduced-motion: file header documents controlled motions and notes spinner is handled in CSS", () => {
  const src = read("../ui/src/pi/hooks/useReducedMotion.ts")
  const header = src.slice(0, src.indexOf("*/"))
  for (const word of ["240ms page transition", "PiSheet slide-in", "Reconnected", 'behavior "auto"', "spinner", "pi-theme.css"]) {
    assert.ok(header.includes(word), word)
  }
  assert.match(src, /useSyncExternalStore/)
})

// UI low-risk 19: cross-mount highlight cache so switching views reuses highlighted tokens without flashing plain text.
test("highlight cache: same lang+code hits cache across mounts; separate languages store separately", async () => {
  clearHighlightCache()
  const lines = [[{ text: "def", color: "var(--cw-syntax-keyword)" }], [{ text: "  1" }]]
  let calls = 0
  const load = async () => {
    calls += 1
    return lines
  }
  assert.equal(cachedHighlight("def x():\n  return 1", "python"), undefined, "cache miss before highlighting")
  assert.equal(await highlightLinesFor("def x():\n  return 1", "python", load), lines)
  assert.equal(calls, 1)
  // Simulate remount: synchronous cache lookup returns highlighted lines immediately (no plain-text flash)
  assert.equal(cachedHighlight("def x():\n  return 1", "python"), lines)
  assert.equal(await highlightLinesFor("def x():\n  return 1", "python", load), lines)
  assert.equal(calls, 1, "second call hits cache")
  // Same source under a different language uses a distinct key
  assert.equal(cachedHighlight("def x():\n  return 1", "bash"), undefined)
  await highlightLinesFor("def x():\n  return 1", "bash", load)
  assert.equal(calls, 2)
  clearHighlightCache()
})

test("highlight cache: concurrent mounts share one highlight pass (in-flight dedupe); failures/unknown langs are not cached", async () => {
  clearHighlightCache()
  const lines = [[{ text: "ok" }]]
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const load = async () => {
    calls += 1
    await gate
    return lines
  }
  const first = highlightLinesFor("x = 1", "go", load)
  const second = highlightLinesFor("x = 1", "go", load)
  assert.equal(calls, 1, "two mounts trigger only one highlight call")
  release()
  assert.equal(await first, lines)
  assert.equal(await second, lines)
  assert.equal(cachedHighlight("x = 1", "go"), lines)

  // null (unknown language / load failure) is not cached so subsequent attempts can retry
  clearHighlightCache()
  let nullCalls = 0
  const nullLoad = async () => {
    nullCalls += 1
    return null
  }
  assert.equal(await highlightLinesFor("lang?", "no-such-lang", nullLoad), null)
  assert.equal(cachedHighlight("lang?", "no-such-lang"), undefined)
  await highlightLinesFor("lang?", "no-such-lang", nullLoad)
  assert.equal(nullCalls, 2, "failed results are not cached")
  // Loader errors do not propagate; callers receive null
  assert.equal(await highlightLinesFor("boom", "go", async () => { throw new Error("x") }), null)
  clearHighlightCache()
})

test("highlight cache: entry and char limits evict LRU; oversized single block is not cached", async () => {
  clearHighlightCache()
  const lines = [[{ text: "z" }]]
  const load = async () => lines
  for (let index = 0; index <= HIGHLIGHT_CACHE_MAX_ENTRIES; index += 1) {
    await highlightLinesFor(`code-${index}`, "python", load)
  }
  const stats = highlightCacheStats()
  assert.equal(stats.entries, HIGHLIGHT_CACHE_MAX_ENTRIES, "entry count capped")
  assert.equal(cachedHighlight("code-0", "python"), undefined, "LRU entry evicted first")
  assert.ok(cachedHighlight(`code-${HIGHLIGHT_CACHE_MAX_ENTRIES}`, "python"), "newest entry retained")

  // Character budget: 6 blocks of 100KB exceed 512KB and must stay within the cap
  clearHighlightCache()
  for (let index = 0; index < 6; index += 1) {
    await highlightLinesFor(`${index}`.padEnd(100_000, "x"), "python", load)
  }
  const budget = highlightCacheStats()
  assert.ok(budget.chars <= HIGHLIGHT_CACHE_MAX_CHARS, `char count ${budget.chars} should be <= ${HIGHLIGHT_CACHE_MAX_CHARS}`)
  assert.ok(budget.entries < 6)

  // Single block over cap: result is returned but not cached so one block cannot evict everything
  clearHighlightCache()
  const huge = "y".repeat(HIGHLIGHT_CACHE_MAX_ENTRY_CHARS + 1)
  assert.equal(await highlightLinesFor(huge, "python", load), lines)
  assert.deepEqual(highlightCacheStats(), { entries: 0, chars: 0 })
  clearHighlightCache()
})

test("highlight cache wiring: PiCodeBlock / PiFilePane use cached hook; original hook untouched", () => {
  const block = read("../ui/src/components/pi/conversation/PiCodeBlock.tsx")
  const pane = read("../ui/src/components/pi/conversation/PiFilePane.tsx")
  assert.match(block, /useCachedHighlightLines/)
  assert.match(pane, /useCachedHighlightLines/)
  assert.doesNotMatch(block, /@\/pi\/hooks\/useHighlightLines/)
  assert.doesNotMatch(pane, /@\/pi\/hooks\/useHighlightLines/)
  const cache = read("../ui/src/components/pi/conversation/highlightCache.ts")
  // Cache only successful results: null branch must not be written (only if (lines))
  assert.match(cache, /if \(lines\) cacheHighlight\(code, lang, lines\)/)
})

test("language, extension and mime names do not inherit object properties", async () => {
  const { fileLangLabelOf, highlightLabelOf } = await import("../ui/src/pi/model/highlight.ts")
  for (const lang of ["constructor", "__proto__", "prototype"]) {
    assert.deepEqual(highlightRouteOf(lang), { via: "shiki", lang })
    assert.equal(highlightLabelOf(lang), null)
    assert.equal(highlightLangOfPath("/work/" + lang), "text")
    assert.equal(fileLangLabelOf(lang, "demo.py"), "Python")
    assert.equal(await highlightToLines("plain", lang), null)
  }
})

test("expensive generated sources skip highlighting before starting a worker", async () => {
  const { canHighlightSource } = await import("../ui/src/pi/model/highlight.ts")
  assert.equal(canHighlightSource("hello\n完整", "python"), true)
  for (const source of ["x".repeat(2049), "row\n".repeat(600), ("a".repeat(100) + "\n").repeat(340)]) {
    assert.equal(canHighlightSource(source, "js"), false)
    assert.equal(await highlightToLines(source, "python"), null)
  }
})

test("a previous account's late tokenization cannot refill the cache", async () => {
  clearHighlightCache()
  let done
  const result = highlightLinesFor("old", "python", () => new Promise(resolve => { done = resolve }))
  clearHighlightCache()
  done([[{ text: "old" }]])
  assert.equal(await result, null)
  assert.deepEqual(highlightCacheStats(), { entries: 0, chars: 0 })
})

test("one worker bounds pending highlights and ignores late results after cancellation", async t => {
  const { workerHighlight, stopHighlighting } = await import("../ui/src/components/pi/conversation/highlightQueue.ts")
  const saved = Object.getOwnPropertyDescriptor(globalThis, "Worker")
  const instances = []
  class MockWorker {
    requests = []
    constructor() { instances.push(this) }
    postMessage(request) { this.requests.push(request) }
    terminate() { this.stopped = true }
    answer(index) {
      const { id, code } = this.requests[index]
      this.onmessage({ data: { id, lines: [[{ text: code }]] } })
    }
  }
  t.after(() => {
    stopHighlighting()
    if (saved) Object.defineProperty(globalThis, "Worker", saved)
    else delete globalThis.Worker
  })
  Object.defineProperty(globalThis, "Worker", { value: MockWorker, configurable: true })
  assert.equal(await workerHighlight("x".repeat(4096), "python"), null)
  assert.equal(instances.length, 0)
  const batch = Array.from({ length: 8 }, (_, i) => workerHighlight("x = " + i, "python"))
  assert.equal(await workerHighlight("overflow", "python"), null)
  assert.equal(instances.length, 1)
  const old = instances[0]
  assert.equal(old.requests.length, 1)
  old.answer(0)
  assert.deepEqual(await batch.shift(), [[{ text: "x = 0" }]])
  assert.equal(old.requests.length, 2)
  stopHighlighting()
  assert.equal(old.stopped, true)
  assert.deepEqual(await Promise.all(batch), Array(7).fill(null))
  const current = workerHighlight("new", "go")
  old.answer(1)
  instances[1].answer(0)
  assert.deepEqual(await current, [[{ text: "new" }]])
})

test("render snapshots share the subscribed media query per window and unsubscribe independently", () => {
  const initial = Object.getOwnPropertyDescriptor(globalThis, "window")
  const install = value => Object.defineProperty(globalThis, "window", { configurable: true, value })
  try {
    for (const legacy of [false, true]) {
      const media = fakeMatchMedia(false, { legacy })
      install({ matchMedia: media.matchMedia })
      let first = 0, second = 0
      const detach = subscribeReducedMotion(() => first++)
      const other = subscribeReducedMotion(() => second++)
      for (let i = 0; i < 100; i++) assert.equal(readReducedMotion(), false)
      media.flip(true)
      assert.equal(readReducedMotion(), true)
      detach()
      media.flip(false)
      assert.deepEqual([first, second], [1, 2])
      other()
      assert.equal(media.state.listeners.size, 0)
      media.flip(true)
      assert.equal(readReducedMotion(), true, "an unsubscribed query still tracks later OS changes")
      assert.deepEqual(media.state.queries, [REDUCED_MOTION_QUERY])
    }
    for (const matchMedia of [undefined, () => { throw new Error("unavailable") }]) {
      install({ matchMedia })
      assert.equal(readReducedMotion(), false)
      subscribeReducedMotion(() => assert.fail("no WebView subscription"))()
    }
  } finally {
    if (initial) Object.defineProperty(globalThis, "window", initial)
    else delete globalThis.window
  }
})
