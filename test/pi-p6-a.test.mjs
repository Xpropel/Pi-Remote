// P6 lane a (PLAN 6.2 phone navigation, 6.4 first-frame theme & prefs):
// - pure functions in ui/src/pi/model/phoneRoute.ts;
// - theme rules in ui/src/pi/model/prefs.ts (new key -> legacy pi-remote.theme -> system);
// - ui/index.html first-frame script run inside node:vm and compared against prefs.ts;
// - source contracts (static mode skips nav, PiApp uses usePiTheme, light color-scheme).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { PI_LAYOUT_BREAKPOINT, isDesktop } from "../ui/src/shell/breakpoints.ts"
import {
  isPhonePushPage,
  PHONE_PAGE_EASING,
  phoneBaseOf,
  phoneHistoryStep,
  phoneLayersOf,
  phoneNavInit,
  phonePageDepth,
  phonePageFrames,
  phonePageOf,
  phonePageTransition,
  phonePushClosed,
  phoneRouteOf,
  phoneRouteStep,
  samePhoneRoute,
} from "../ui/src/pi/model/phoneRoute.ts"
import {
  DEFAULT_PI_PREFS,
  LEGACY_STYLE_KEY,
  LEGACY_THEME_KEY,
  migratePiPrefs,
  PI_PREFS_KEY,
  piThemePrefOf,
  resolvePiTheme,
  storedThemeOf,
} from "../ui/src/pi/model/prefs.ts"
import { parseMobileRoute } from "../ui/src/mobile/model.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const INDEX = { screen: "index" }
const conv = (sessionId, deviceId) => (deviceId ? { screen: "conversation", sessionId, deviceId } : { screen: "conversation", sessionId })

describe("phonePageOf: active page", () => {
  const pageBase = { view: "session", pane: null, phonePage: "chat", search: null, roomId: "r-s1" }

  test("P12 fix (review High-5): cold start connecting/no-devices still opens settings/new; connecting only suppresses chat", () => {
    for (const boot of ["connecting", "no-devices", "all-offline", "ready"]) {
      assert.equal(phonePageOf({ ...pageBase, boot, view: "new" }), "new", `${boot}: new view ignores boot state`)
      assert.equal(phonePageOf({ ...pageBase, boot, view: "settings" }), "settings", `${boot}: settings view ignores boot state`)
    }
    // connecting/no-devices suppress chat -> list; ready/all-offline show chat when roomId is present
    assert.equal(phonePageOf({ ...pageBase, boot: "connecting" }), "list")
    assert.equal(phonePageOf({ ...pageBase, boot: "no-devices" }), "list")
    assert.equal(phonePageOf({ ...pageBase, boot: "all-offline" }), "chat")
    assert.equal(phonePageOf({ ...pageBase, boot: "ready" }), "chat")
    // Push pages override search/empty roomId/pane; pane yields to list while connecting
    assert.equal(phonePageOf({ ...pageBase, boot: "connecting", view: "settings", search: "q" }), "settings")
    assert.equal(phonePageOf({ ...pageBase, boot: "connecting", view: "new", roomId: "" }), "new")
    assert.equal(phonePageOf({ ...pageBase, boot: "ready", pane: "changes" }), "pane")
    assert.equal(phonePageOf({ ...pageBase, boot: "connecting", pane: "changes" }), "list")
  })

  test("boot x view matrix: only settings/new ignore boot state; other branches preserve semantics", () => {
    const expected = (i) => {
      if (i.view === "new") return "new"
      if (i.view === "settings") return "settings"
      if (i.boot !== "connecting" && !i.opening && i.pane && i.roomId && i.phonePage === "chat") return "pane"
      if (i.opening) return "chat"
      return i.boot === "connecting" || i.boot === "no-devices" || !i.roomId || i.phonePage === "list" || i.search != null ? "list" : "chat"
    }
    let n = 0
    for (const boot of ["connecting", "no-devices", "all-offline", "ready"])
      for (const view of ["session", "new", "settings"])
        for (const pane of [null, "changes"])
          for (const phonePage of ["list", "chat"])
            for (const search of [null, "", "keyboard"])
              for (const roomId of ["", "r-s1"]) {
                const input = { boot, view, pane, phonePage, search, roomId }
                assert.equal(phonePageOf(input), expected(input), JSON.stringify(input))
                n++
              }
    assert.equal(n, 288)
  })

  test("opening deep-linked session renders chat even while connecting / without roomId / with saved pane; new and settings take precedence", () => {
    const base = { boot: "ready", view: "session", pane: null, phonePage: "list", search: null, roomId: "", opening: true }
    assert.equal(phonePageOf(base), "chat")
    assert.equal(phonePageOf({ ...base, boot: "connecting" }), "chat")
    assert.equal(phonePageOf({ ...base, pane: "changes", phonePage: "chat", roomId: "r-s1" }), "chat")
    assert.equal(phonePageOf({ ...base, view: "new" }), "new")
    assert.equal(phonePageOf({ ...base, view: "settings" }), "settings")
  })

  test("767/768 breakpoint (P11): <=767 uses phone shell; >=768 uses desktop shell", () => {
    assert.equal(PI_LAYOUT_BREAKPOINT, 768)
    assert.equal(isDesktop(767), false, "767 stays mobile")
    assert.equal(isDesktop(768), true, "768+ uses desktop")
    // Phone routing is independent of viewport width: settings/new open even while connecting
    assert.equal(phonePageOf({ boot: "connecting", view: "settings", pane: null, phonePage: "chat", search: null, roomId: "r-s1" }), "settings")
    assert.equal(phonePageOf({ boot: "connecting", view: "new", pane: null, phonePage: "list", search: null, roomId: "" }), "new")
  })

  test("push pages, depth, and transition direction", () => {
    assert.deepEqual(["list", "chat", "new", "settings", "pane"].filter(isPhonePushPage), ["new", "settings", "pane"])
    assert.deepEqual(["list", "chat", "new", "settings", "pane"].map(phonePageDepth), [0, 1, 2, 2, 2])
    assert.equal(phonePageTransition(null, "chat"), null, "no animation on initial entry")
    assert.equal(phonePageTransition("chat", "chat"), null)
    assert.equal(phonePageTransition("list", "chat"), "forward")
    assert.equal(phonePageTransition("chat", "pane"), "forward")
    assert.equal(phonePageTransition("list", "settings"), "forward")
    assert.equal(phonePageTransition("chat", "list"), "back")
    assert.equal(phonePageTransition("new", "list"), "back")
    assert.equal(phonePageTransition("pane", "chat"), "back")
  })

  test("transition keyframes and easing match legacy mobile.css (240ms, cubic-bezier(0.32, 0.72, 0, 1), push 100%, back -24%)", () => {
    assert.equal(PHONE_PAGE_EASING, "cubic-bezier(0.32, 0.72, 0, 1)")
    assert.deepEqual(phonePageFrames("forward"), [
      { transform: "translateX(100%)", opacity: 0.82 },
      { transform: "translateX(0)", opacity: 1 },
    ])
    assert.equal(phonePageFrames("back")[0].transform, "translateX(-24%)")
    assert.equal(phonePageFrames("back").at(-1).transform, "translateX(0)")
  })
})

describe("overlays and push pages", () => {
  test("history overlay stack bottom-to-top: push -> palette -> sheet (back closes sheet first)", () => {
    assert.deepEqual(phoneLayersOf({ page: "chat", paletteOpen: false, sheet: false }), [])
    assert.deepEqual(phoneLayersOf({ page: "chat", paletteOpen: false, sheet: true }), ["sheet"])
    assert.deepEqual(phoneLayersOf({ page: "settings", paletteOpen: true, sheet: true }), ["push", "palette", "sheet"])
    assert.deepEqual(phoneLayersOf({ page: "pane", paletteOpen: false, sheet: false }), ["push"])
    assert.deepEqual(phoneLayersOf({ page: "list", paletteOpen: true, sheet: false }), ["palette"])
  })

  test("base page beneath push page: chat when active room exists, otherwise list", () => {
    assert.equal(phoneBaseOf({ boot: "ready", phonePage: "chat", roomId: "r-s1" }), "chat")
    assert.equal(phoneBaseOf({ boot: "ready", phonePage: "chat", roomId: "" }), "list")
    assert.equal(phoneBaseOf({ boot: "ready", phonePage: "list", roomId: "r-s1" }), "list")
    assert.equal(phoneBaseOf({ boot: "connecting", phonePage: "chat", roomId: "r-s1" }), "list")
    assert.equal(phoneBaseOf({ boot: "no-devices", phonePage: "chat", roomId: "r-s1" }), "list")
    assert.equal(phoneBaseOf({ boot: "all-offline", phonePage: "chat", roomId: "r-s1" }), "chat")
  })

  test("closing push page: new room pushes forward; unchanged room returns to list if base was list", () => {
    // list -> new session (sets phonePage=chat) -> back with same roomId -> list
    assert.deepEqual(phonePushClosed({ base: "list", roomAtOpen: "", roomId: "", phonePage: "chat" }), { kind: "list" })
    assert.deepEqual(phonePushClosed({ base: "list", roomAtOpen: "r-s1", roomId: "r-s1", phonePage: "chat" }), { kind: "list" })
    // First message starts a new room -> push into chat
    assert.deepEqual(phonePushClosed({ base: "list", roomAtOpen: "r-s1", roomId: "r-new", phonePage: "chat" }), { kind: "forward", sessionId: "r-new" })
    assert.deepEqual(phonePushClosed({ base: "chat", roomAtOpen: "", roomId: "r-new", phonePage: "chat" }), { kind: "forward", sessionId: "r-new" })
    assert.deepEqual(phonePushClosed({
      base: "list", roomAtOpen: "copy", deviceAtOpen: "desk", roomId: "copy", deviceId: "office", phonePage: "chat",
    }), { kind: "forward", sessionId: "copy" })
    // chat -> changes/settings -> back stays on chat
    assert.deepEqual(phonePushClosed({ base: "chat", roomAtOpen: "r-s1", roomId: "r-s1", phonePage: "chat" }), { kind: "none" })
    // list -> settings -> already back on list
    assert.deepEqual(phonePushClosed({ base: "list", roomAtOpen: "r-s1", roomId: "r-s1", phonePage: "list" }), { kind: "none" })
  })
})

describe("route <-> UI mapping", () => {
  test("phoneRouteOf / samePhoneRoute: resolved copies on different devices are separate conversations", () => {
    assert.deepEqual(phoneRouteOf("chat", "r-s1", "d-mbp"), conv("r-s1", "d-mbp"))
    assert.deepEqual(phoneRouteOf("chat", "r-s1", null), conv("r-s1"))
    assert.deepEqual(phoneRouteOf("chat", "", "d-mbp"), INDEX)
    assert.deepEqual(phoneRouteOf("list", "r-s1", "d-mbp"), INDEX)
    assert.ok(samePhoneRoute(conv("r-s1", "d-mbp"), conv("r-s1")))
    assert.equal(samePhoneRoute(conv("r-s1", "d-mbp"), conv("r-s1", "office")), false)
    assert.deepEqual(phoneHistoryStep(conv("r-s1", "d-mbp"), conv("r-s1", "office")), { kind: "push", sessionId: "r-s1", deviceId: "office" })
    assert.ok(samePhoneRoute(INDEX, { screen: "index", deviceId: "d-mbp" }))
    assert.ok(!samePhoneRoute(conv("r-s1"), conv("r-s2")))
    assert.ok(!samePhoneRoute(conv("r-s1"), INDEX))
  })

  test("phoneNavInit reconciles initial URL with UI state", () => {
    // Production cold start: URL is index and relay has not selected a session -> stay on list
    assert.deepEqual(phoneNavInit({ route: INDEX, ownConversation: false, base: "list", roomId: "" }), { kind: "list" })
    assert.deepEqual(phoneNavInit({ route: INDEX, ownConversation: false, base: "list", roomId: "r-s1" }), { kind: "list" })
    // Resized from desktop to phone while already in chat -> rewrite entry without state
    assert.deepEqual(phoneNavInit({ route: INDEX, ownConversation: false, base: "chat", roomId: "r-s1", deviceId: "d-mbp" }), {
      kind: "rewrite",
      route: conv("r-s1", "d-mbp"),
      keepState: false,
    })
    // External deep link -> open target session
    assert.deepEqual(phoneNavInit({ route: conv("r-s4", "d-mbp"), ownConversation: false, base: "chat", roomId: "r-s1" }), { kind: "open", sessionId: "r-s4", deviceId: "d-mbp" })
    assert.deepEqual(phoneNavInit({ route: conv("r-s4"), ownConversation: false, base: "list", roomId: "" }), { kind: "open", sessionId: "r-s4" })
    // Own entry whose UI switched session while on desktop -> rewrite URL keeping state
    assert.deepEqual(phoneNavInit({ route: conv("r-s4"), ownConversation: true, base: "chat", roomId: "r-s1" }), { kind: "rewrite", route: conv("r-s1"), keepState: true })
    // A desktop switch between copies still changes the destination.
    assert.deepEqual(phoneNavInit({
      route: conv("copy", "desk"), ownConversation: true, base: "chat", roomId: "copy", deviceId: "office",
    }), { kind: "rewrite", route: conv("copy", "office"), keepState: true })
    assert.deepEqual(phoneNavInit({
      route: conv("copy", "desk"), ownConversation: false, base: "chat", roomId: "copy", deviceId: "office",
    }), { kind: "open", sessionId: "copy", deviceId: "desk" })
    // Own entry after reload before relay connects -> open target session
    assert.deepEqual(phoneNavInit({ route: conv("r-s4"), ownConversation: true, base: "list", roomId: "" }), { kind: "open", sessionId: "r-s4" })
    assert.deepEqual(phoneNavInit({ route: conv("r-s1"), ownConversation: true, base: "chat", roomId: "r-s1" }), { kind: "open", sessionId: "r-s1" })
  })

  test("phoneRouteStep handles browser back/forward", () => {
    assert.deepEqual(phoneRouteStep(INDEX, "chat", "r-s1"), { kind: "list" })
    assert.deepEqual(phoneRouteStep(INDEX, "list", "r-s1"), { kind: "none" })
    assert.deepEqual(phoneRouteStep(conv("r-s1"), "list", "r-s1"), { kind: "chat" })
    assert.deepEqual(phoneRouteStep(conv("r-s1"), "chat", "r-s1"), { kind: "none" })
    assert.deepEqual(phoneRouteStep(conv("r-s2", "d-tp"), "list", "r-s1"), { kind: "open", sessionId: "r-s2", deviceId: "d-tp" })
  })

  test("phoneHistoryStep handles UI page/session changes", () => {
    assert.deepEqual(phoneHistoryStep(INDEX, conv("r-s1", "d-mbp")), { kind: "push", sessionId: "r-s1", deviceId: "d-mbp" })
    assert.deepEqual(phoneHistoryStep(conv("r-s1"), INDEX), { kind: "back" })
    assert.deepEqual(phoneHistoryStep(conv("r-s1"), conv("r-s2")), { kind: "push", sessionId: "r-s2" })
    assert.deepEqual(phoneHistoryStep(conv("r-s1", "d-mbp"), conv("r-s1")), { kind: "none" }, "same session does not push again")
    assert.deepEqual(phoneHistoryStep(INDEX, INDEX), { kind: "none" })
  })

  test("URL scheme reuses mobile/model.ts: ?device=&session=", () => {
    assert.deepEqual(parseMobileRoute("?device=d-mbp&session=r-s1"), conv("r-s1", "d-mbp"))
    assert.deepEqual(parseMobileRoute("?session=nope"), conv("nope"))
    assert.deepEqual(parseMobileRoute(""), INDEX)
  })
})

describe("theme preference rules (prefs.ts)", () => {
  test("keys: pi_remote_pi_prefs (3-state) and legacy pi-remote.theme used only for migration", () => {
    assert.equal(PI_PREFS_KEY, "pi_remote_pi_prefs")
    assert.equal(LEGACY_THEME_KEY, "pi-remote.theme")
    assert.equal(DEFAULT_PI_PREFS.theme, "system")
  })

  test("storedThemeOf parses valid theme from JSON string or object, else null", () => {
    assert.equal(storedThemeOf('{"v":1,"theme":"dark"}'), "dark")
    assert.equal(storedThemeOf({ theme: "light" }), "light")
    assert.equal(storedThemeOf('{"theme":"system"}'), "system")
    for (const bad of [null, undefined, "", "not json", "[]", '{"theme":"blue"}', '{"v":1}', 42, '"dark"']) assert.equal(storedThemeOf(bad), null, String(bad))
  })

  test("piThemePrefOf: new key wins; falls back to legacy light/dark; else system", () => {
    assert.equal(piThemePrefOf('{"theme":"light"}', "dark"), "light")
    assert.equal(piThemePrefOf('{"theme":"system"}', "dark"), "system", "explicit system overrides legacy")
    assert.equal(piThemePrefOf(null, "dark"), "dark")
    assert.equal(piThemePrefOf('{"v":1}', "light"), "light")
    assert.equal(piThemePrefOf("not json", "dark"), "dark")
    assert.equal(piThemePrefOf(null, "system"), "system", "legacy key accepts only light/dark")
    assert.equal(piThemePrefOf(null, null), "system")
    assert.equal(piThemePrefOf(null), "system")
  })

  test("resolvePiTheme", () => {
    assert.equal(resolvePiTheme("system", true), "dark")
    assert.equal(resolvePiTheme("system", false), "light")
    assert.equal(resolvePiTheme("light", true), "light")
    assert.equal(resolvePiTheme("dark", false), "dark")
  })

  test("migratePiPrefs preserves P5 behavior and migrates legacy theme without touching other fields", () => {
    assert.equal(migratePiPrefs(null).theme, "system")
    assert.equal(migratePiPrefs('{"theme":"dark"}').theme, "dark")
    assert.equal(migratePiPrefs(null, null, "dark").theme, "dark")
    assert.equal(migratePiPrefs('{"v":1,"density":"compact"}', null, "light").theme, "light")
    assert.equal(migratePiPrefs('{"theme":"system"}', null, "dark").theme, "system")
    const legacy = JSON.stringify({ completionSound: true, dialogRemoteAnswer: true, theme: "dark" })
    assert.deepEqual(migratePiPrefs(null, legacy, "dark"), { ...DEFAULT_PI_PREFS, theme: "dark", completionSound: true, dialogRemoteAnswer: true })
    assert.deepEqual(migratePiPrefs(null, legacy), { ...DEFAULT_PI_PREFS, completionSound: true, dialogRemoteAnswer: true }, "theme inside legacy style key is ignored")
    assert.equal(LEGACY_STYLE_KEY, "pi_remote_style")
  })
})

describe("ui/index.html first-frame script", () => {
  const html = read("ui/index.html")
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const SCRIPT = scripts.find((s) => s.includes("pi_remote_pi_prefs"))

  /** Run first-frame script inside a minimal fake DOM */
  function run({ stored = null, legacy = null, dark = false, throwing = false, noMatchMedia = false } = {}) {
    const store = new Map()
    if (stored != null) store.set(PI_PREFS_KEY, stored)
    if (legacy != null) store.set(LEGACY_THEME_KEY, legacy)
    const writes = []
    const attrs = {}
    const style = {}
    const meta = (own) => {
      const a = { name: "theme-color", media: `(prefers-color-scheme: ${own})`, "data-pi-theme-color": own }
      return { a, getAttribute: (k) => a[k] ?? null, setAttribute: (k, v) => (a[k] = String(v)) }
    }
    const metas = [meta("light"), meta("dark")]
    const mqListeners = []
    const winListeners = {}
    const mql = { matches: dark, addEventListener: (_type, fn) => mqListeners.push(fn) }
    const window = {
      localStorage: {
        getItem: (k) => {
          if (throwing) throw new Error("denied")
          return store.has(k) ? store.get(k) : null
        },
        setItem: (k, v) => writes.push([k, v]),
        removeItem: (k) => writes.push([k, null]),
      },
      matchMedia: noMatchMedia ? undefined : () => mql,
      addEventListener: (type, fn) => (winListeners[type] ??= []).push(fn),
    }
    const document = {
      documentElement: { setAttribute: (k, v) => (attrs[k] = String(v)), getAttribute: (k) => attrs[k] ?? null, style },
      querySelectorAll: (sel) => (sel === 'meta[name="theme-color"][data-pi-theme-color]' ? metas : []),
    }
    vm.runInNewContext(SCRIPT, { window, document })
    return {
      attrs,
      style,
      media: () => metas.map((m) => m.a.media),
      writes,
      system(next) {
        mql.matches = next
        for (const fn of mqListeners) fn()
      },
      storage(key, value) {
        if (value == null) store.delete(key)
        else store.set(key, value)
        for (const fn of winListeners.storage ?? []) fn({ key })
      },
    }
  }

  test("exactly one inline script uses the new key, placed after theme-color metas and before module script", () => {
    assert.ok(SCRIPT, "first-frame script not found")
    const at = html.indexOf(SCRIPT)
    assert.ok(at > html.lastIndexOf('<meta name="theme-color"'), "script must follow theme-color metas")
    assert.ok(at < html.indexOf('type="module"'), "script must precede module script")
    assert.ok(at < html.indexOf("</head>"))
  })

  test("matches prefs.ts across stored x legacy x system matrix (data-pi-theme, style.colorScheme)", () => {
    const storedCases = [null, '{"theme":"dark"}', '{"theme":"light"}', '{"theme":"system"}', '{"theme":"bogus"}', '{"v":1}', "not json", "[]", JSON.stringify('{"theme":"dark"}')]
    const legacyCases = [null, "light", "dark", "system", "bogus"]
    let n = 0
    for (const stored of storedCases)
      for (const legacy of legacyCases)
        for (const dark of [false, true]) {
          const want = resolvePiTheme(piThemePrefOf(stored, legacy), dark)
          const got = run({ stored, legacy, dark })
          const label = JSON.stringify({ stored, legacy, dark })
          assert.equal(got.attrs["data-pi-theme"], want, label)
          assert.equal(got.style.colorScheme, want, label)
          assert.deepEqual(got.writes, [], "first-frame script never writes storage")
          n++
        }
    assert.equal(n, 90)
  })

  test("theme-color: system follows media; fixed theme enables only matching meta", () => {
    assert.deepEqual(run({ dark: true }).media(), ["(prefers-color-scheme: light)", "(prefers-color-scheme: dark)"])
    assert.deepEqual(run({ stored: '{"theme":"dark"}', dark: false }).media(), ["not all", "all"])
    assert.deepEqual(run({ legacy: "light", dark: true }).media(), ["all", "not all"])
  })

  /* Only Cursor UI remains: legacy ui preference (claude/codex) is ignored on first frame. */
  test("legacy ui pref (claude / codex) does not affect first frame: omits data-pi-ui and temp bg, theme works", () => {
    for (const stored of ['{"v":1,"ui":"claude"}', '{"v":1,"ui":"codex","theme":"dark"}', '{"v":1,"ui":"claude","theme":"light"}', JSON.stringify('{"ui":"codex"}')]) {
      for (const dark of [false, true]) {
        const got = run({ stored, dark })
        const label = JSON.stringify({ stored, dark })
        assert.equal(got.attrs["data-pi-ui"], undefined, label)
        assert.equal(got.style.backgroundColor, undefined, label)
        assert.equal(got.attrs["data-pi-theme"], resolvePiTheme(piThemePrefOf(stored), dark), label)
        assert.deepEqual(got.writes, [], label)
      }
    }
    // Storage event from an older tab writing legacy ui still updates theme only
    const page = run({ dark: false })
    page.storage(PI_PREFS_KEY, '{"v":1,"ui":"claude","theme":"dark"}')
    assert.equal(page.attrs["data-pi-theme"], "dark")
    assert.equal(page.attrs["data-pi-ui"], undefined)
    assert.equal(page.style.backgroundColor, undefined)
  })

  test("follows matchMedia in system mode; ignores system changes when theme is fixed", () => {
    const sys = run({ dark: false })
    assert.equal(sys.attrs["data-pi-theme"], "light")
    sys.system(true)
    assert.equal(sys.attrs["data-pi-theme"], "dark")
    assert.equal(sys.style.colorScheme, "dark")
    const fixed = run({ stored: '{"theme":"light"}', dark: false })
    fixed.system(true)
    assert.equal(fixed.attrs["data-pi-theme"], "light")
  })

  test("syncs theme across tabs on storage event", () => {
    const page = run({ dark: false })
    page.storage(PI_PREFS_KEY, '{"v":1,"theme":"dark"}')
    assert.equal(page.attrs["data-pi-theme"], "dark")
    page.storage(PI_PREFS_KEY, '{"v":1,"theme":"system"}')
    assert.equal(page.attrs["data-pi-theme"], "light")
    page.storage("unrelated", "x")
    assert.equal(page.attrs["data-pi-theme"], "light")
  })

  test("handles throwing storage and missing matchMedia gracefully (system defaults to light)", () => {
    assert.equal(run({ throwing: true, dark: true }).attrs["data-pi-theme"], "dark")
    assert.equal(run({ noMatchMedia: true, stored: '{"theme":"system"}' }).attrs["data-pi-theme"], "light")
    assert.equal(run({ noMatchMedia: true, stored: '{"theme":"dark"}' }).attrs["data-pi-theme"], "dark")
  })

  test("meta tags: color-scheme light dark; light/dark theme-color; viewport cover and resizes-content without blocking zoom", () => {
    assert.match(html, /<meta name="color-scheme" content="light dark" \/>/)
    const colors = [...html.matchAll(/<meta name="theme-color"([^>]*)\/>/g)].map((m) => m[1])
    assert.equal(colors.length, 2)
    assert.match(colors[0], /media="\(prefers-color-scheme: light\)" content="#F7F7F7" data-pi-theme-color="light"/)
    assert.match(colors[1], /media="\(prefers-color-scheme: dark\)" content="#161617" data-pi-theme-color="dark"/)
    const viewport = html.match(/<meta name="viewport" content="([^"]*)"/)?.[1] ?? ""
    assert.match(viewport, /viewport-fit=cover/)
    assert.match(viewport, /interactive-widget=resizes-content/)
    assert.doesNotMatch(viewport, /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/)
  })

  test("never writes data-theme or style-nova (uses only data-pi-theme)", () => {
    const code = SCRIPT.replace(/\/\*[\s\S]*?\*\//g, "")
    assert.doesNotMatch(code, /"data-theme"|style-nova|classList/)
    assert.match(code, /setAttribute\("data-pi-theme", theme\)/)
  })
})

describe("source contracts", () => {
  test("PhoneApp: static mode skips navigation; interactive mode uses usePiPhoneNav", () => {
    const app = read("ui/src/pi/containers/PhoneApp.tsx")
    assert.match(app, /usePiStatic\(\) \? <PhoneShell \{\.\.\.props\} \/> : <PhoneNavShell \{\.\.\.props\} \/>/)
    assert.match(app, /usePiPhoneNav\(props,/)
    const nav = read("ui/src/pi/hooks/usePiPhoneNav.ts")
    assert.match(nav, /from "@\/mobile\/useMobileNavigation"/)
    assert.match(nav, /parseMobileRoute/)
    assert.match(nav, /usePiMotion\(\)/)
  })

  test("PiApp uses usePiTheme(prefs.theme) instead of observing <html>", () => {
    const app = read("ui/src/pi/PiApp.tsx")
    assert.match(app, /usePiTheme\(ui\.prefs\.theme, act\)/)
    assert.doesNotMatch(app, /subscribeTheme|readTheme|MutationObserver/)
  })

  test("pi-theme.css keeps light color-scheme rule separate before light block header", () => {
    const css = read("ui/src/components/pi/shared/pi-theme.css")
    assert.match(css, /:root:root\[data-pi-theme="light"\] \{\s*color-scheme: light;\s*\}/)
    assert.ok(css.indexOf(":root:root[data-pi-theme],") < css.indexOf(':root:root[data-pi-theme="light"]'))
    assert.ok(css.indexOf(':root:root[data-pi-theme="light"]') < css.indexOf(':root:root[data-pi-theme="dark"],'))
  })
})
