// P11 B0 framework contract tests (pure Node, no browser):
// types/surfaces/geometry, model (status/time/grouping/pin-archive/devices/identity), storage (scope isolation/resilience/toggle),
// tokens.css (both Cursor light/dark selectors and palette variables complete and self-contained), breakpoint 768, serverName fallback.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const types = await import("../ui/src/pi/sidebar/types.ts")
const model = await import("../ui/src/pi/sidebar/model.ts")
const storage = await import("../ui/src/pi/sidebar/storage.ts")
const gallery = await import("../ui/src/pi/sidebar/gallery.ts")
const mobile = await import("../ui/src/pi/mobile/types.ts")
const server = await import("../ui/src/pi/model/serverName.ts")
const variants = await import("../ui/src/pi/variants/types.ts")

test("contract constants: 1 style x 2 themes, complete surfaces, geometry matches spec", () => {
  assert.deepEqual([...types.PI_SIDEBAR_STYLES], ["cursor"])
  assert.deepEqual([...types.PI_SIDEBAR_THEMES], ["dark", "light"])
  assert.deepEqual([...types.PI_SIDEBAR_STYLES], variants.PI_UI_VARIANT_LIST.map((v) => v.id))
  assert.equal(types.PI_SIDEBAR_SURFACES.length, 14)
  assert.equal(types.PI_MOBILE_SURFACES.length, 12)
  assert.equal(new Set(types.PI_SIDEBAR_SURFACES.map((s) => s.id)).size, 14)
  assert.equal(new Set(types.PI_MOBILE_SURFACES.map((s) => s.id)).size, 12)
  assert.deepEqual(
    { w: types.PI_SIDEBAR_METRICS.widthDefault, min: types.PI_SIDEBAR_METRICS.widthMin, max: types.PI_SIDEBAR_METRICS.widthMax, collapsed: types.PI_SIDEBAR_METRICS.widthCollapsed, pad: types.PI_SIDEBAR_METRICS.padX, session: types.PI_SIDEBAR_METRICS.sessionH },
    { w: 272, min: 220, max: 360, collapsed: 56, pad: 12, session: 28 },
  )
  assert.equal(types.PI_SIDEBAR_METRICS.alignX, 29.5)
  assert.equal(types.PI_SIDEBAR_METRICS.pinBox, 19)
  assert.equal(types.PI_SIDEBAR_METRICS.archiveBox, 14)
  assert.equal(types.PI_SIDEBAR_METRICS.bubbleW, 230)
  assert.equal(mobile.PI_MOBILE_NAV_DEFAULT, "list")
  assert.equal(mobile.PI_MOBILE_METRICS.topBarH, 54)
  assert.equal(mobile.PI_MOBILE_METRICS.sessionRowH, 60)
  assert.equal(mobile.PI_MOBILE_METRICS.swipeActionsW, 148)
  assert.equal(mobile.PI_MOBILE_METRICS.swipeActionW, 74)
  assert.equal(mobile.PI_MOBILE_METRICS.safeAreaBottom, 30)
  assert.equal(gallery.PI_SIDEBAR_GALLERY_PRESETS.length, 2)
  assert.deepEqual(gallery.PI_SIDEBAR_GALLERY_PRESETS.map((p) => p.id), ["cursor-dark", "cursor-light"])
  assert.equal(gallery.piSidebarGalleryPresetOf("cursor")?.style, "cursor")
})

test("honest status degradation: priority error > waiting > running > idle; unknown = idle without chip", () => {
  assert.equal(model.sidebarStatusOf({}).tone, "idle")
  assert.equal(model.sidebarStatusOf({}).showChip, false)
  assert.equal(model.sidebarStatusOf({ running: true }).tone, "running")
  assert.equal(model.sidebarStatusOf({ running: true }).showChip, true)
  assert.equal(model.sidebarStatusOf({ running: true, waiting: true }).tone, "waiting")
  assert.equal(model.sidebarStatusOf({ running: true, waiting: true, error: true }).tone, "error")
  assert.equal(model.sidebarStatusOf({ error: true }).showChip, false)
  assert.equal(model.sidebarToneLabel("idle"), "Idle")
})

test("time/summary: Just now / Nm / Nh / Yesterday / M/D; empty summary without events (never fabricated)", () => {
  const now = new Date(2026, 9, 27, 15, 0, 0).getTime()
  assert.equal(model.relativeTimeLabel(now, now - 30_000), "Just now")
  assert.equal(model.relativeTimeLabel(now, now - 5 * 60_000), "5m")
  assert.equal(model.relativeTimeLabel(now, now - 2 * 3_600_000), "2h")
  assert.equal(model.relativeTimeLabel(now, new Date(2026, 9, 26, 10, 0, 0).getTime()), "Yesterday")
  assert.equal(model.relativeTimeLabel(now, new Date(2026, 9, 20, 10, 0, 0).getTime()), "10/20")
  assert.equal(model.relativeTimeLabel(now, undefined), "")
  assert.equal(model.relativeTimeLabel(now, 0), "")
  assert.equal(model.sidebarSummaryLineOf(undefined), "")
  assert.equal(model.sidebarSummaryLineOf("  "), "")
  assert.equal(model.sidebarSummaryLineOf("Running e2e, 34 steps passed"), "Running e2e, 34 steps passed")
})

test("D-3 full timestamp: fullTimeLabel always shows year and zero-padded HH:mm; empty for bad values", () => {
  assert.equal(model.fullTimeLabel(new Date(2026, 10, 4, 21, 7).getTime()), "2026-11-4 21:07")
  assert.equal(model.fullTimeLabel(new Date(2026, 0, 2, 9, 5).getTime()), "2026-1-2 09:05")
  assert.equal(model.fullTimeLabel(undefined), "")
  assert.equal(model.fullTimeLabel(null), "")
  assert.equal(model.fullTimeLabel(0), "")
  assert.equal(model.fullTimeLabel(Number.NaN), "")
})

test("D-3 stored row time: relative within 1 hour, then date + HH:mm (drops year in same year, keeps year across years)", () => {
  const now = new Date(2026, 10, 5, 15, 0, 0).getTime()
  assert.equal(model.storedTimeLabel(now, now - 30_000), "Just now")
  assert.equal(model.storedTimeLabel(now, now - 5 * 60_000), "5m")
  assert.equal(model.storedTimeLabel(now, new Date(2026, 10, 5, 9, 30).getTime()), "11/5 09:30")
  assert.equal(model.storedTimeLabel(now, new Date(2026, 10, 4, 21, 7).getTime()), "11/4 21:07")
  assert.equal(model.storedTimeLabel(now, new Date(2025, 11, 31, 23, 59).getTime()), "2025-12-31 23:59")
  assert.equal(model.storedTimeLabel(now, undefined), "")
  assert.equal(model.storedTimeLabel(now, 0), "")
  // The D-3 failure shape: two stored rows in one workspace, same title,
  // ~14 minutes apart on an earlier day -- relative labels collide ("1h"/date
  // only), stored labels must not.
  const a = model.storedTimeLabel(now, new Date(2026, 10, 4, 21, 7).getTime())
  const b = model.storedTimeLabel(now, new Date(2026, 10, 4, 21, 21).getTime())
  assert.notEqual(a, b)
})

test("D-3 row aria-label: title + full timestamp; falls back to title alone; overlay preserves more/expanded", () => {
  const at = new Date(2026, 10, 4, 21, 7).getTime()
  assert.equal(model.sidebarRowLabel("demo-project", at), "demo-project · 2026-11-4 21:07")
  assert.equal(model.sidebarRowLabel("demo-project", undefined), "demo-project")
  assert.equal(model.sidebarRowLabel("demo-project", 0), "demo-project")
  const session = { key: "dev::s1", id: "s1", title: "demo-project", status: model.sidebarStatusOf({}), timeLabel: "", cwd: "/w/demo", selected: false, pinned: false, archived: false, groupId: "cwd:/w/demo" }
  const group = { id: "dev:/w/demo", kind: "workspace", label: "demo", cwd: "/w/demo", collapsed: false, sessions: [session], count: 1, more: 14, expanded: false }
  const out = model.sidebarGroupsWithOverlay({ groups: [group], pins: [], archives: [] })
  assert.equal(out[0].more, 14)
  assert.equal(out[0].expanded, false)
})

test("grouping/pin/archive/devices/identity: stable key, cwd grouping, pin order, archive hiding, no fabricated devices", () => {
  assert.equal(model.sidebarSessionKeyOf("dev1", "room1"), "dev1::room1")
  assert.equal(model.sidebarWorkspaceGroupId(undefined), "ungrouped")
  assert.equal(model.sidebarWorkspaceGroupId("/Users/user/CLI/Pi-Remote/"), "cwd:/Users/user/CLI/Pi-Remote")
  assert.equal(model.sidebarWorkspaceLabel("/Users/user/CLI/Pi-Remote"), "Pi-Remote")
  assert.equal(model.sidebarWorkspaceLabel(undefined), "Ungrouped")
  const mk = (key, groupId) => ({ key, id: key, title: key, status: model.sidebarStatusOf({}), timeLabel: "", cwd: "", selected: false, pinned: false, archived: false, groupId })
  const groups = [
    { id: "g1", kind: "workspace", label: "g1", collapsed: false, count: 3, sessions: [mk("s1", "g1"), mk("s2", "g1"), mk("s3", "g1")] },
    { id: "g2", kind: "workspace", label: "g2", collapsed: false, count: 1, sessions: [mk("s4", "g2")] },
  ]
  const overlaid = model.sidebarGroupsWithOverlay({ groups, pins: ["s2", "s1"], archives: ["s3"] })
  assert.equal(overlaid[0].kind, "pinned")
  assert.deepEqual(overlaid[0].sessions.map((s) => s.key), ["s2", "s1"])
  assert.deepEqual(overlaid.map((g) => g.sessions.map((s) => s.key)), [["s2", "s1"], [], ["s4"]]) // s2/s1 pinned, s3 archived; g1 empty
  assert.equal(overlaid.reduce((n, g) => n + g.count, 0), 3, "visible rows = 2 pinned + 1 in g2")
  const archiveView = model.sidebarGroupsWithOverlay({ groups, pins: ["s2"], archives: ["s3"], archiveView: true })
  assert.deepEqual(archiveView.flatMap((g) => g.sessions.map((s) => s.key)), ["s3"])
  const devices = [
    { id: "d1", name: "MacBook Pro", online: true, current: false },
    { id: "d2", name: "Windows PC", online: false, current: false },
  ]
  assert.equal(model.selectedDeviceOf(devices, null)?.id, "d1")
  assert.equal(model.selectedDeviceOf(devices, "nope")?.id, "d1")
  const rows = model.sidebarDeviceRows(devices, "d2")
  assert.deepEqual(rows.map((d) => [d.id, d.current, d.statusLabel]), [["d1", false, "Online"], ["d2", true, "Current"]])
  assert.equal(model.selectedDeviceOf([], "d1"), null, "empty roster never fabricates a device")
  assert.equal(model.sidebarVisibleSessionCount(overlaid), 3)
  assert.deepEqual(model.sidebarPinOrderOf(groups.flatMap((g) => g.sessions), ["s4", "s1"]), ["s4", "s1"])
})

test("identity row serverName fallback: configured name > hostname without port > local relay; never embeds user identity", () => {
  assert.equal(server.serverDisplayName("Shanghai Relay", "pi-remote.example.com:7002"), "Shanghai Relay")
  assert.equal(server.serverDisplayName("", "pi-remote.example.com:7002"), "pi-remote.example.com")
  assert.equal(server.serverDisplayName(null, "[::1]:7002"), "::1")
  assert.equal(server.serverDisplayName(undefined, "192.168.1.10:7002"), "192.168.1.10")
  assert.equal(server.serverDisplayName("", ""), server.SERVER_NAME_FALLBACK)
  assert.equal(server.serverDisplayName("  ", null), server.SERVER_NAME_FALLBACK)
  assert.equal(server.serverTooltipOf("", "host", "http://host:7002"), "http://host:7002")
  assert.equal(server.hostnameOnlyOf("host:7002"), "host")
})

test("storage: account::device isolation, bad-data fallback, pin/archive mutual exclusion, folder collapse persistence, width clamp", () => {
  const scope1 = storage.sidebarStorageScope("admin", "dev1")
  const scope2 = storage.sidebarStorageScope("admin", "dev2")
  assert.notEqual(scope1, scope2)
  assert.match(scope1, /^admin::dev1$/)
  assert.equal(storage.sidebarStorageScope("", ""), "anonymous::local")
  assert.equal(storage.clampSidebarWidth(999), 360)
  assert.equal(storage.clampSidebarWidth(100), 220)
  assert.equal(storage.clampSidebarWidth("abc"), 272)
  assert.equal(storage.clampSidebarWidth(undefined), 272)
  let state = storage.emptySidebarLocalState()
  state = storage.toggleSidebarPin(state, scope1, "dev1::room1")
  state = storage.toggleSidebarPin(state, scope1, "dev1::room2")
  assert.deepEqual(storage.sidebarScopeStateOf(state, scope1).pins, ["dev1::room1", "dev1::room2"])
  state = storage.toggleSidebarArchive(state, scope1, "dev1::room1")
  assert.deepEqual(storage.sidebarScopeStateOf(state, scope1).archives, ["dev1::room1"])
  assert.deepEqual(storage.sidebarScopeStateOf(state, scope1).pins, ["dev1::room2"], "archiving automatically unpins")
  assert.deepEqual(storage.sidebarScopeStateOf(state, scope2).pins, [], "scope isolation")
  state = storage.setSidebarFolderCollapsed(state, scope2, "cwd:/tmp/p", true)
  assert.equal(storage.sidebarScopeStateOf(state, scope2).folders["cwd:/tmp/p"], true)
  const round = storage.parseSidebarLocalState(storage.serializeSidebarLocalState(state))
  assert.deepEqual(storage.sidebarScopeStateOf(round, scope1), storage.sidebarScopeStateOf(state, scope1))
  const bad = storage.parseSidebarLocalState("{bad json")
  assert.deepEqual(bad, storage.emptySidebarLocalState())
  const wrongVersion = storage.parseSidebarLocalState({ v: 99, scopes: { x: { pins: ["a"] } } })
  assert.deepEqual(wrongVersion, storage.emptySidebarLocalState())
  const dirty = storage.parseSidebarLocalState({ v: 1, scopes: { s: { pins: ["a", "a", 3, ""], archives: "x", folders: { g: "yes", h: false }, updatedAt: "no" } } })
  assert.deepEqual(storage.sidebarScopeStateOf(dirty, "s").pins, ["a"])
  assert.deepEqual(storage.sidebarScopeStateOf(dirty, "s").archives, [])
  assert.deepEqual(storage.sidebarScopeStateOf(dirty, "s").folders, { h: false })
  const pruned = storage.pruneSidebarScopeKeys(state, scope1, ["dev1::room2"])
  assert.deepEqual(storage.sidebarScopeStateOf(pruned, scope1).pins, ["dev1::room2"])
  assert.deepEqual(storage.sidebarScopeStateOf(pruned, scope1).archives, [])
  assert.deepEqual(storage.sidebarScopeStateOf(storage.clearSidebarScope(state, scope1), scope1), { pins: [], archives: [], folders: {}, updatedAt: 0 })
  assert.equal(storage.PI_SIDEBAR_LOCAL_STORAGE_KEY, "pi_remote_pi_sidebar_local")
})

test("tokens.css: Cursor light/dark selectors and palette variables complete, no cursor private vars, no global selectors", () => {
  const css = read("ui/src/pi/sidebar/tokens.css")
  for (const style of ["cursor"]) {
    for (const theme of ["dark", "light"]) {
      assert.match(css, new RegExp(`\\[data-pi-sidebar-style="${style}"\\]\\[data-pi-theme="${theme}"\\]`), `${style}/${theme} self-attribute selector`)
      assert.match(css, new RegExp(`\\[data-pi-theme="${theme}"\\] \\[data-pi-sidebar\\]\\[data-pi-sidebar-style="${style}"\\]`), `${style}/${theme} ancestor theme selector`)
    }
  }
  const colors = [
    "--sb-bg", "--sb-backdrop", "--sb-border", "--sb-t1", "--sb-t2", "--sb-t3", "--sb-t4", "--sb-t5", "--sb-icon", "--sb-icon-muted",
    "--sb-pill-bg", "--sb-pill-fg", "--sb-device-bg", "--sb-menu-bg", "--sb-menu-border", "--sb-menu-selected-bg", "--sb-menu-selected-fg",
    "--sb-menu-divider", "--sb-hover-bg", "--sb-hover-icon", "--sb-selected-bg", "--sb-selected-ring", "--sb-selected-shadow",
    "--sb-run", "--sb-run-soft", "--sb-run-glow", "--sb-wait", "--sb-error", "--sb-idle", "--sb-online",
    "--sb-bubble-bg", "--sb-bubble-border", "--sb-bubble-icon", "--sb-bubble-backdrop", "--sb-tile-bg", "--sb-tile-fg", "--sb-identity-fg",
    "--sb-main-bg", "--sb-ink1", "--sb-ink2", "--sb-ink3",
  ]
  for (const name of colors) {
    const occurrences = css.split(name + ":").length - 1
    assert.ok(occurrences >= 2, `${name} must exist in both light and dark sets (got ${occurrences})`)
  }
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /--cw-/, "must not reference cursor variables (except comments)")
  assert.doesNotMatch(css, /(^|\n)\s*(:root|html|body|\*)\s*\{/, "must not write global selectors")
  assert.match(read("ui/src/pi/mobile/types.ts"), /PI_MOBILE_NAV_COPY/)
})

test("host entrypoints: sidebar/mobile barrels export unified component and mobile shell", () => {
  const sidebarBarrel = read("ui/src/pi/sidebar/index.ts")
  assert.match(sidebarBarrel, /export \{ UnifiedSidebar \} from "\.\/UnifiedSidebar"/)
  assert.match(sidebarBarrel, /export type \{ UnifiedSidebarProps \}/)
  const mobileBarrel = read("ui/src/pi/mobile/index.ts")
  assert.match(mobileBarrel, /export \{ MobileNavShell, MobileSessionPage \}/)
  assert.match(mobileBarrel, /export \{ MobileNavSetting, MobileSettingsPicker \}/)
  // Single shared core: only one UnifiedSidebar component definition in the repo
  const walk = (dir, out = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(file, out)
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(file)
    }
    return out
  }
  const files = walk(path.join(ROOT, "ui/src"))
  const definitions = files.filter((file) => /export function UnifiedSidebar\b/.test(fs.readFileSync(file, "utf8")))
  assert.deepEqual(definitions.map((file) => path.relative(ROOT, file).split(path.sep).join("/")), ["ui/src/pi/sidebar/UnifiedSidebar.tsx"])
})


test("production CSS cascade guard: sidebar.css component rules must be scoped under .sb-root (overrides variant [data-pi-ui] button reset)", () => {
  const css = read("ui/src/pi/sidebar/sidebar.css")
  const rules = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((sel) => !sel.startsWith("/*"))
  const unscoped = []
  for (const selectorList of rules) {
    for (const selector of selectorList.split(",")) {
      const sel = selector.trim()
      if (!sel || sel.startsWith("/*")) continue
      // Root rules allow .sb-root / .sb-root[...]; all other component rules must start with .sb-root
      if (!sel.startsWith(".sb-root") && !sel.startsWith(".sb-root ") && !sel.startsWith("[data-pi-sidebar]")) unscoped.push(sel)
    }
  }
  assert.deepEqual(unscoped, [], "unscoped sidebar rules get overridden by variant global reset: " + unscoped.join(" | "))
  assert.match(css, /\.sb-root \.sb-row-main \{[^}]*padding:\s*0 0 0 34px/, "session row 34px left padding rule must exist and be scoped")
  assert.match(css, /\.sb-root \.sb-marker \{[^}]*margin-left:\s*-19\.5px/, "status dot alignment transform rule exists")
  assert.doesNotMatch(css, /^\.sb-row-main\s*\{/m, "no unscoped legacy rules may remain (would be overridden in prod cascade)")
  assert.doesNotMatch(css, /data-sb-skin=/, "component attribute is data-pi-sidebar-style, not legacy data-sb-skin")
})
