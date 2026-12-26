// S2 round 5 · tablet tier (viewport 768-1023): desktop shell sidebar collapses to a 56px rail by default,
// expands as an overlay (collapses on outside click / Esc / opening a session), and the right pane floats over content
// without squeezing the conversation column; >= 1024 unchanged and tablet does not read/write desktop collapse prefs.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const drawer = await import("../ui/src/pi/hooks/useSidebarDrawer.ts")

const read = (p) => fs.readFileSync(new URL(`../ui/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
const numOf = (src, name, unit = "") => {
  const m = new RegExp(`${name}:\\s*(\\d+)${unit};`).exec(src)
  assert.ok(m, `cannot find ${name}`)
  return Number(m[1])
}
const pxOf = (src, name) => numOf(src, name, "px")

describe("overlay store (useSidebarDrawer)", () => {
  test("isTabletWidth: only 768-1023 matches tablet tier", () => {
    assert.deepEqual(
      [767, 768, 820, 1000, 1023, 1024, 1440].map(drawer.isTabletWidth),
      [false, true, true, true, true, false, false],
    )
  })

  test("outside tablet tier: opening overlay is a no-op and toggleSidebarOrDrawer delegates to desktop pref", () => {
    drawer.setSidebarDrawerActive(false)
    const idle = drawer.sidebarDrawerState()
    assert.deepEqual({ ...idle }, { active: false, open: false })
    drawer.setSidebarDrawerOpen(true)
    assert.equal(drawer.sidebarDrawerState(), idle, "keeps stable snapshot reference when unchanged")
    let desktop = 0
    drawer.toggleSidebarOrDrawer(() => desktop++)
    assert.equal(desktop, 1)
    assert.equal(drawer.sidebarDrawerState(), idle)
  })

  test("tablet tier: toggles overlay without touching desktop pref; resets on exit and re-entry", () => {
    drawer.setSidebarDrawerActive(true)
    assert.deepEqual({ ...drawer.sidebarDrawerState() }, { active: true, open: false }, "defaults to narrow rail on tablet entry")
    let desktop = 0
    const toggleDesktop = () => desktop++
    drawer.toggleSidebarOrDrawer(toggleDesktop)
    assert.equal(drawer.sidebarDrawerState().open, true)
    const opened = drawer.sidebarDrawerState()
    drawer.setSidebarDrawerOpen(true)
    assert.equal(drawer.sidebarDrawerState(), opened, "no new snapshot for identical value")
    drawer.toggleSidebarOrDrawer(toggleDesktop)
    assert.equal(drawer.sidebarDrawerState().open, false)
    assert.equal(desktop, 0, "tablet tier does not write sidebarCollapsed")
    drawer.setSidebarDrawerOpen(true)
    drawer.setSidebarDrawerActive(false)
    assert.deepEqual({ ...drawer.sidebarDrawerState() }, { active: false, open: false }, "collapses overlay on leaving tablet tier")
    drawer.setSidebarDrawerActive(true)
    assert.equal(drawer.sidebarDrawerState().open, false, "does not remember prior open state")
    drawer.setSidebarDrawerActive(false)
  })
})

describe("PiDesktopShell tablet tier", () => {
  const shell = code(read("src/components/pi/shared/PiShell.tsx"))

  test("sidebar slot stays narrow rail width while sidebar floats in sheet layer; desktop renders inline", () => {
    assert.match(shell, /const sidebarAsDrawer = tablet \|\| sidebarOverlayOnly/)
    assert.match(shell, /\{sidebarAsDrawer \? \(\s*<div data-pi-sidebar-slot="" className="relative h-full w-\(--cw-pi-tablet-rail-w\) shrink-0">/)
    assert.match(
      shell,
      /data-pi-sidebar-float=""\s*data-open=\{drawerOpen \? "" : undefined\}\s*className=\{cn\("absolute inset-y-0 left-0 z-\(--cw-pi-z-sheet\) flex"/,
    )
    assert.match(shell, /\) : \(\s*sidebar\s*\)\}/)
    assert.match(shell, /const drawerOpen = sidebarAsDrawer && sidebarOverlay/)
  })

  test("scrim lives in popover layer (above pane, below floating sidebar) and closes on click", () => {
    assert.match(
      shell,
      /\{drawerOpen && \(\s*<div data-pi-sidebar-scrim="" aria-hidden className="absolute inset-0 z-\(--cw-pi-z-popover\)" onClick=\{onSidebarOverlayClose\} \/>/,
    )
    const theme = read("src/components/pi/shared/pi-theme.css")
    const z = (name) => numOf(theme, name)
    assert.ok(z("--cw-pi-z-raised") < z("--cw-pi-z-popover"), "scrim covers pane")
    assert.ok(z("--cw-pi-z-popover") < z("--cw-pi-z-sheet"), "sidebar overlay sits above scrim")
    assert.ok(z("--cw-pi-z-sheet") < z("--cw-pi-z-modal"), "modals remain on top")
  })

  test("pane floats in raised layer on tablet without squeezing conversation column; notices shift left of pane", () => {
    assert.match(shell, /const paneInFlow = paneOpen && !tablet/)
    assert.match(shell, /"--cw-pi-chat-w": paneInFlow \? "100%" : "var\(--cw-pi-chat-max-w\)"/)
    assert.match(shell, /"--cw-pi-chat-gutter": paneInFlow \? "24px" : "40px"/)
    assert.match(shell, /data-floating=\{tablet \? "" : undefined\}/)
    assert.match(shell, /tablet \? "absolute inset-y-0 right-0 z-\(--cw-pi-z-raised\) max-w-full shadow-\(--cw-shadow-popover\)" : "relative"/)
    assert.match(shell, /style=\{paneOpen && tablet \? \{ right: paneFloatW \} : undefined\}/)
  })

  test("narrow rail width equals collapsed sidebar width (56)", () => {
    const rail = pxOf(read("src/components/pi/shared/pi-theme.css"), "--cw-pi-tablet-rail-w")
    assert.equal(rail, 56)
    assert.equal(rail, pxOf(read("src/pi/sidebar/tokens.css"), "--sb-width-collapsed"))
  })
})

describe("DesktopApp / sidebar / shortcut wiring", () => {
  const app = code(read("src/pi/containers/DesktopApp.tsx"))

  test("tablet tier activates only in product mode at 768-1023 and cleans up on unmount or resize", () => {
    assert.match(app, /const tabletWidth = useWidthValue\(isTabletWidth\)/)
    assert.match(app, /const tablet = tabletWidth && frame\.mode === "product"/)
    assert.match(app, /const sidebarAsDrawer = tablet \|\| iosCompactLandscape/)
    assert.match(app, /setSidebarDrawerActive\(sidebarAsDrawer\)\s*return \(\) => setSidebarDrawerActive\(false\)\s*\}, \[sidebarAsDrawer\]\)/)
    assert.match(app, /const drawerOpen = useSidebarDrawer\(\)\.open && sidebarAsDrawer/)
  })

  test("Esc closes overlay; switching room/view collapses it; focus returns to rail expand button", () => {
    assert.match(app, /usePiLayer\(drawerOpen, "overlay", closeDrawer\)/)
    assert.match(app, /setSidebarDrawerOpen\(false\)\s*\}, \[relay\.roomId, ui\.view\]\)/)
    assert.match(app, /closest\("\[data-pi-sidebar-float\]"\) != null/)
    assert.match(app, /querySelector<HTMLElement>\("\[data-pi-sidebar-float\] \[data-sb-collapse\]"\)\?\.focus\(\)/)
    assert.match(read("src/pi/sidebar/components/SidebarToolRow.tsx"), /data-sb-collapse=""/)
  })

  test("all toggle-sidebar entry points route through toggleSidebarOrDrawer", () => {
    assert.match(app, /toggleSidebar: \(\) => toggleSidebarOrDrawer\(props\.act\.toggleSidebar\)/)
    assert.match(app, /onToggleSidebar: act\.toggleSidebar/)
    assert.match(app, /sidebarAsDrawer \? \{ open: drawerOpen, toggle: act\.toggleSidebar, close: closeDrawer \} : undefined/)
    assert.match(app, /<PiDesktopShell\s+tablet=\{tablet\}\s+sidebarOverlayOnly=\{iosCompactLandscape\}\s+sidebarOverlay=\{drawerOpen\}\s+onSidebarOverlayClose=\{closeDrawer\}/)
    assert.match(app, /sidebar=\{<SidebarContainer \{\.\.\.p\} theme=\{theme\} drawer=\{drawer\} \/>\}/)
    const host = code(read("src/pi/hooks/PiSettingsHost.tsx"))
    assert.match(host, /case "toggleSidebar":\s*toggleSidebarOrDrawer\(act\.toggleSidebar\)\s*return true/)
  })

  test("sidebar reads/writes sidebarCollapsed only on desktop and closes overlay before navigation", () => {
    assert.match(code(read("src/pi/containers/SidebarContainer.tsx")), /<CursorUnifiedSidebar p=\{p\} theme=\{theme\} drawer=\{drawer\} \/>/)
    const sb = code(read("src/pi/containers/CursorUnifiedSidebar.tsx"))
    assert.match(sb, /const collapsed = drawer \? !drawer\.open : ui\.prefs\.sidebarCollapsed/)
    assert.match(sb, /toggleCollapse: drawer \? drawer\.toggle : \(\) => act\.setPref\("sidebarCollapsed", !ui\.prefs\.sidebarCollapsed\)/)
    assert.equal((sb.match(/ui\.prefs\.sidebarCollapsed/g) ?? []).length, 2, "sidebarCollapsed only read/written on desktop branch")
    assert.match(sb, /drawer\?\.close\(\)\s*run\(\.\.\.args\)/)
    assert.match(sb, /selectSession: openRowByKey/)
    assert.match(sb, /closeDrawer\?\.\(\)\s+act\.setSearch\(null\)\s+openSessionRow/)
    for (const name of ["selectBodyHit", "newSession", "openSettings", "openInbox", "back"]) {
      assert.match(sb, new RegExp(`${name}: (?:ui\\.view === "session" \\? undefined : )?leave\\(`), name)
    }
  })
})

test("README documents >= 768 desktop shell with 768-1023 tablet tier", () => {
  const readme = read("README.md")
  assert.match(readme, /≥ 768 uses the desktop shell \(`containers\/DesktopApp\.tsx`\)/)
  assert.match(readme, /768-1023 is the tablet tier of the desktop shell: the sidebar collapses by default to a 56px rail/)
  assert.match(readme, /Tablet expand\/collapse state does not persist to preferences; ≥ 1024 continues to follow the user's desktop choice/)
  assert.doesNotMatch(readme, /≥ ?1024 (?:uses|is) desktop|1024 breakpoint/)
})
