// P11 sidebar a11y/functional P1 guards: local search filter, unclipped hover popover, status tone mapping, keyboard reachability, contrast tokens.
import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const read = (path) => readFile(new URL(`../ui/src/pi/sidebar/${path}`, import.meta.url), "utf8")

test("search overlay filters locally in shared core (session title/workspace/cwd, max 20, empty copy, aria-modal)", async () => {
  const source = await read("components/SidebarSearchOverlay.tsx")
  assert.equal(source.includes("useMemo"), true)
  assert.equal(source.includes("group.sessions"), true)
  assert.equal(source.includes("slice(0, 20)"), true)
  assert.equal(source.includes("No sessions or workspaces match"), true)
  assert.equal(source.includes('aria-modal="true"'), true)
})

test("hover card is a true portal overlay: createPortal to body + position:fixed + z-index >= 1000", async () => {
  const card = await read("components/SidebarHoverCard.tsx")
  assert.equal(card.includes("createPortal"), true)
  assert.equal(card.includes("document.body"), true)
  const css = await read("sidebar.css")
  assert.equal(css.includes(".sb-bubble {\n  position: fixed;"), true)
  assert.equal(css.includes("z-index: 1000"), true)
})

test("status dot uses data-tone x --sb-error/--sb-run/--sb-wait (no longer data-status/--sb-err)", async () => {
  const css = await read("sidebar.css")
  for (const tone of ["running", "waiting", "error"]) assert.equal(css.includes(`[data-tone="${tone}"]`), true)
  assert.equal(css.includes("[data-status="), false)
  assert.equal(css.includes("--sb-err,"), false)
})

test("keyboard access: pin/archive visible on focus-within, search Esc, device menu arrow keys, focusable resize separator", async () => {
  const css = await read("sidebar.css")
  assert.equal(css.includes(":focus-within .sb-row-actions"), true)
  const search = await read("components/SidebarSearchOverlay.tsx")
  assert.equal(search.includes('event.key === "Escape"'), true)
  const menu = await read("components/SidebarDeviceMenu.tsx")
  assert.equal(menu.includes("ArrowDown"), true)
  const sidebar = await read("UnifiedSidebar.tsx")
  assert.equal(sidebar.includes("tabIndex={0}"), true)
  assert.equal(sidebar.includes('role="separator"'), true)
})

test("contrast tokens raised (dark t5/icon-muted no longer use old low-contrast values)", async () => {
  const css = await read("tokens.css")
  assert.equal(css.includes("--sb-t5: #5f5f66;"), false)
  assert.equal(css.includes("--sb-icon-muted: #55555c;"), false)
  assert.equal(css.includes("--sb-t5: #b3afa4;"), false)
})

test("unselected session title contrast >= 4.5 in both light and dark (conservative worst-case backgrounds)", async () => {
  const tokens = await read("tokens.css")
  // Two color blocks match tokens.css order (dark first, light second); extract t2 (used by unselected titles)
  const t2s = [...tokens.matchAll(/--sb-t2:\s*(#[0-9a-fA-F]{6}|rgba\([^)]*\))/g)].map((m) => m[1])
  assert.equal(t2s.length, 2)
  const parse = (color) => {
    if (color.startsWith("#")) {
      const n = parseInt(color.slice(1), 16)
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
    }
    const m = color.match(/rgba?\(([^)]+)\)/)
    const parts = m[1].split(",").map((x) => Number(x.trim()))
    return [parts[0] / 255, parts[1] / 255, parts[2] / 255]
  }
  const lum = (rgb) => {
    const c = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  // Conservative: dark against #0d0d0d, light against #ffffff
  const bgs = [lum(parse("#0d0d0d")), lum(parse("#ffffff"))]
  t2s.forEach((value, i) => {
    const r = ratio(lum(parse(value)), bgs[i])
    assert.ok(r >= 4.5, `theme ${i + 1} unselected title contrast ${r.toFixed(2)} < 4.5 (${value})`)
  })
})


const readRoot = (path) => readFile(new URL(`../ui/src/${path}`, import.meta.url), "utf8")

test("D-3 identifiable rows: row aria-label and hover card carry full timestamp, time slot has title tooltip", async () => {
  const row = await read("components/SidebarSessionRow.tsx")
  assert.equal(row.includes("session.dateTimeLabel"), true)
  assert.equal(row.includes("aria-label={session.dateTimeLabel ? `${session.title} · ${session.dateTimeLabel}` : session.title}"), true)
  assert.equal(row.includes('title={session.dateTimeLabel}'), true)
  const card = await read("components/SidebarHoverCard.tsx")
  assert.equal(card.includes("session.dateTimeLabel"), true)
  const swipe = await readRoot("pi/mobile/SwipeRow.tsx")
  assert.equal(swipe.includes("session.dateTimeLabel"), true)
  const longPress = await readRoot("pi/mobile/LongPressCard.tsx")
  assert.equal(longPress.includes("session.dateTimeLabel"), true)
})

test("D-3 stored row time: desktop and mobile sidebars switch between storedTimeLabel and relativeTimeLabel and populate dateTimeLabel", async () => {
  const shells = [
    "pi/containers/CursorUnifiedSidebar.tsx",
    "pi/mobile/useMobileSidebarData.ts",
  ]
  for (const path of shells) {
    const source = await readRoot(path)
    assert.equal(source.includes("storedTimeLabel"), true, path)
    assert.equal(source.includes("fullTimeLabel"), true, path)
    assert.equal(source.includes("dateTimeLabel:"), true, path)
  }
})

test("D-3 group reachability: truncated groups render More N / Collapse and hosts wire toggleExpanded", async () => {
  const sections = await read("components/SidebarSections.tsx")
  assert.equal(sections.includes("sb-groupmore"), true)
  assert.equal(sections.includes('{t("More ")}{group.more}'), true)
  assert.equal(sections.includes("group.expanded"), true)
  const css = await read("sidebar.css")
  assert.equal(css.includes(".sb-root .sb-groupmore"), true)
  const hosts = [
    "pi/containers/CursorUnifiedSidebar.tsx",
    "pi/containers/PhoneApp.tsx",
  ]
  for (const path of hosts) {
    const source = await readRoot(path)
    assert.equal(source.includes("toggleExpanded"), true, path)
  }
  const listHome = await readRoot("pi/mobile/MobileListHome.tsx")
  assert.equal(listHome.includes("pm-group-more"), true)
  const drawer = await readRoot("pi/mobile/MobileDrawerNav.tsx")
  assert.equal(drawer.includes("pm-group-more"), true)
})

test("P2 wrap-up: portal bubble inside .sb-root, raised ink3 contrast, light non-text status dots >= 3, focus restore", async () => {
  const card = await read("components/SidebarHoverCard.tsx")
  assert.equal(card.includes("document.querySelector(\"[data-pi-sidebar]\")"), true)
  const css = await read("sidebar.css")
  assert.equal(css.includes(".sb-search-empty { color: var(--sb-t3"), true)
  const tokens = await read("tokens.css")
  assert.equal(tokens.includes("--sb-wait: #a06b00;"), true)
  assert.equal(tokens.includes("--sb-online: #1f7a44;"), true)
  const sidebar = await read("UnifiedSidebar.tsx")
  assert.equal(sidebar.includes("wasSearchOpen"), true)
  const menu = await read("components/SidebarDeviceMenu.tsx")
  assert.equal(menu.includes("[role=\"menuitem\"]',)") || menu.includes('.querySelector<HTMLButtonElement>'), true)
})
