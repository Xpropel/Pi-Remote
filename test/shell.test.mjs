// Chapter 2 P0 desktop shell: breakpoints, two-tier sidebar, session row fallbacks, tokens, source guards.
// Legacy desktop shell files were removed in P7 B2a; retained models (breakpoints, shellModel,
// searchModel, deviceStripModel, connectionChip, useLinkState) remain tested here, layout dimensions
// are read from pi-theme.css, and Cmd+K checks shortcuts.ts and PiSidebar.
import test from "node:test"
import { calls, memberName, nodes, sourceFile, ts } from "./helpers/ts-source.mjs"
import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { createDisplayClock, watchDisplayClock, watchVisibleClock } from "../ui/src/pi/hooks/displayClock.ts"
import { setNativeAppActive } from "../ui/src/platform/appVisibility.ts"
import { BREAKPOINTS, PI_LAYOUT_BREAKPOINT, bpOf, isDesktop, isDesktopBreakpoint } from "../ui/src/shell/breakpoints.ts"
import {
  LINK_DEGRADE_MS,
  LINK_RECOVERED_MS,
  degradedLinkState,
  linkLabel,
  linkStateOf,
  sessionActivityAt,
  sessionPreview,
  sessionTimeLabel,
  sidebarDefault,
  sidebarWidth,
} from "../ui/src/shell/shellModel.ts"
import {
  BODY_SEARCH_QUERY_MAX,
  BODY_SEARCH_QUERY_MIN,
  SEARCH_DEBOUNCE_MS,
  bodySearchErrorText,
  contentCoverage,
  contentResultCount,
  highlightParts,
  searchCountLabel,
  searchSessions,
} from "../ui/src/shell/searchModel.ts"
import { SHELL_DEVICE_LIMIT, shellDeviceSelection, sortShellDevices } from "../ui/src/shell/deviceStripModel.ts"
import { deviceFirstSeenAt } from "../ui/src/chat/deviceStripModel.ts"
import { devicesFromRoomList } from "../ui/src/relay/devices.ts"
import { CONNECTION_OFFLINE_AFTER_MS, connectionChip } from "../ui/src/chat/composer/interaction.ts"

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")

test("desktop shell breakpoints: 768 / 1024 / 1280 / 1600 / 1920 boundaries", () => {
  assert.deepEqual([...BREAKPOINTS], [768, 1024, 1280, 1600, 1920])
  assert.equal(bpOf(0), "xs")
  assert.equal(bpOf(767), "xs")
  assert.equal(bpOf(768), "sm")
  assert.equal(bpOf(1023), "sm")
  assert.equal(bpOf(1024), "md")
  assert.equal(bpOf(1279), "md")
  assert.equal(bpOf(1280), "lg")
  assert.equal(bpOf(1599), "lg")
  assert.equal(bpOf(1600), "xl")
  assert.equal(bpOf(1919), "xl")
  assert.equal(bpOf(1920), "2xl")
  // P11 migration: product layout breakpoint 1024 -> 768 (<=767 mobile / >=768 desktop)
  assert.equal(PI_LAYOUT_BREAKPOINT, 768)
  assert.equal(isDesktop(767), false)
  assert.equal(isDesktop(768), true)
  assert.equal(isDesktop(1023), true)
  assert.equal(isDesktop(1024), true)
  assert.equal(isDesktopBreakpoint("sm"), false)
  assert.equal(isDesktopBreakpoint("md"), true)
})


test("sidebar two modes: md defaults to rail, lg+ defaults to expanded; widths 240 / 256 / 48", () => {
  assert.equal(sidebarDefault("md"), "rail")
  assert.equal(sidebarDefault("lg"), "expanded")
  assert.equal(sidebarDefault("xl"), "expanded")
  assert.equal(sidebarDefault("2xl"), "expanded")
  assert.equal(sidebarWidth("md", "expanded"), 240)
  assert.equal(sidebarWidth("md", "rail"), 48)
  assert.equal(sidebarWidth("lg", "expanded"), 256)
  assert.equal(sidebarWidth("lg", "rail"), 48)
  assert.equal(sidebarWidth("2xl", "expanded"), 256)
})

test("session timestamp tiers: HH:mm today, Yesterday HH:mm, M/d this year, yyyy/M/d prior years", () => {
  const now = new Date(2026, 9, 22, 14, 30).getTime()
  assert.equal(sessionTimeLabel(new Date(2026, 9, 22, 9, 5).getTime(), now), "09:05")
  assert.equal(sessionTimeLabel(new Date(2026, 9, 21, 23, 59).getTime(), now), "Yesterday 23:59")
  assert.equal(sessionTimeLabel(new Date(2026, 7, 3, 12, 0).getTime(), now), "8/3")
  assert.equal(sessionTimeLabel(new Date(2025, 11, 31, 12, 0).getTime(), now), "2025/12/31")
  assert.equal(sessionTimeLabel(0, now), "")
  assert.equal(sessionTimeLabel(Number.NaN, now), "")
})

test("session preview falls back only to cwd; activity time falls back to room lastActivity without inventing values", () => {
  assert.equal(sessionPreview({ cwd: "/Users/user/CLI/Pi-Remote" }), "/Users/user/CLI/Pi-Remote")
  assert.equal(sessionPreview({ cwd: "" }), "")
  const rooms = [{ id: "room-1", lastActivity: 1_700_000_000_000 }]
  assert.equal(sessionActivityAt({ id: "room-1", updatedAt: 0 }, rooms), 1_700_000_000_000)
  assert.equal(sessionActivityAt({ id: "room-1", updatedAt: 1_700_000_500_000 }, rooms), 1_700_000_500_000)
  assert.equal(sessionActivityAt({ id: "gone", updatedAt: 0 }, rooms), 0)
})

test("link three states: authed / everConnected / never; labels separate from color semantics", () => {
  assert.equal(linkStateOf({ authed: true, everConnected: false, retryAt: null }), "connected")
  assert.equal(linkStateOf({ authed: false, everConnected: true, retryAt: 123 }), "reconnecting")
  assert.equal(linkStateOf({ authed: false, everConnected: false, retryAt: 123 }), "reconnecting")
  assert.equal(linkStateOf({ authed: false, everConnected: false, retryAt: null }), "offline")
  assert.equal(linkLabel("connected"), "Connected")
  assert.equal(linkLabel("reconnecting"), "Reconnecting")
  assert.equal(linkLabel("offline"), "Offline")
})

test("device strip: online first, ascending firstSeenAt within group, cap 6 + N, selected device not pinned", () => {
  const device = (id, online, firstSeenAt = null, lastAttachAt = null) => ({
    id,
    accountId: "a",
    name: id,
    platform: "linux",
    online,
    projects: [],
    firstSeenAt,
    // Intentionally opposite of firstSeenAt so sorting by lastAttachAt would fail
    lastAttachAt,
    windowExpiresAt: null,
    auth: "token",
    paired: true,
  })
  const devices = [
    device("d5", false, 105, 900),
    device("d2", true, 102, 300),
    device("d0", true, 100, 500),
    device("d7", false, 107, 100),
    device("d1", true, 101, 700),
    device("d3", false, 103, 600),
    device("d4", false, 104, 400),
    device("d6", false, 106, 200),
  ]
  const ordered = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]
  assert.equal(SHELL_DEVICE_LIMIT, 6)
  assert.deepEqual(sortShellDevices(devices).map((row) => row.id), ordered, "online first, ascending firstSeenAt within group")

  const fallback = shellDeviceSelection(devices, null)
  assert.deepEqual(fallback.visible.map((row) => row.id), ordered.slice(0, 6))
  assert.equal(fallback.overflow, 2)
  assert.equal(fallback.current, null)

  // Selecting d7 must not move it into slot 1; it stays in overflow
  const picked = shellDeviceSelection(devices, "d7")
  assert.equal(picked.current?.id, "d7")
  assert.deepEqual(picked.visible.map((row) => row.id), ordered.slice(0, 6))
  assert.equal(picked.visible.some((row) => row.id === "d7"), false, "selected device outside top 6 stays in overflow")
  assert.equal(picked.overflow, 2)

  // Selecting an early device only changes highlight, not slot order
  const early = shellDeviceSelection(devices, "d2")
  assert.equal(early.visible[0].id, "d0")
  assert.deepEqual(early.visible.map((row) => row.id), picked.visible.map((row) => row.id), "click changes selected only, never reorders")
})

test("device sorting: online first, fallback to lastAttachAt, missing times last, deterministic ties", () => {
  const device = (id, online, firstSeenAt = null, lastAttachAt = null) => ({
    id,
    accountId: "a",
    name: id,
    platform: "linux",
    online,
    projects: [],
    firstSeenAt,
    lastAttachAt,
    windowExpiresAt: null,
    auth: "token",
    paired: true,
  })
  const mixed = [device("offline-first", false, 1), device("online-late", true, 999)]
  assert.deepEqual(sortShellDevices(mixed).map((row) => row.id), ["online-late", "offline-first"], "online ranks ahead of earlier offline device")

  // Legacy relay/index lacking firstSeenAt falls back to lastAttachAt; missing both ranks last
  const legacy = [
    device("legacy-new", true, null, 900),
    device("legacy-old", true, null, 100),
    device("unknown", true, null, null),
    device("legacy-mid", true, null, 500),
  ]
  assert.equal(deviceFirstSeenAt(legacy[0]), 900, "legacy data falls back to lastAttachAt")
  assert.equal(deviceFirstSeenAt(legacy[2]), 0, "missing timestamp never fabricated")
  assert.deepEqual(sortShellDevices(legacy).map((row) => row.id), ["legacy-old", "legacy-mid", "legacy-new", "unknown"])

  // Equal firstSeenAt breaks ties deterministically without mutating input array
  const tied = [device("b", true, 7), device("a", true, 7), device("c", true, 7)]
  const before = tied.map((row) => row.id)
  const first = sortShellDevices(tied).map((row) => row.id)
  assert.deepEqual(first, ["a", "b", "c"])
  assert.deepEqual(sortShellDevices(tied).map((row) => row.id), first, "repeated sorts are stable")
  assert.deepEqual(tied.map((row) => row.id), before, "sort must not mutate input")
})

test("Device parsing: firstSeenAt comes from relay; stays null when omitted by legacy relay", () => {
  const [parsed] = devicesFromRoomList([{ id: "d1", online: true, firstSeenAt: 42, lastAttachAt: 99 }], [])
  assert.equal(parsed.firstSeenAt, 42)
  assert.equal(deviceFirstSeenAt(parsed), 42)
  const [legacy] = devicesFromRoomList([{ id: "old", online: true, lastAttachAt: 99 }], [])
  assert.equal(legacy.firstSeenAt, null, "legacy relay omission stays null instead of defaulting to now")
  assert.equal(deviceFirstSeenAt(legacy), 99, "sorting falls back to lastAttachAt")
})















test("search: case-insensitive match on title, cwd, and firstMessage; ignores absent last-preview field", () => {
  assert.equal(SEARCH_DEBOUNCE_MS, 120)
  const rows = [
    { id: "a", title: "Desktop shell unified layout", cwd: "/Users/user/CLI/Pi-Remote", firstMessage: "Align the layout first" },
    { id: "b", title: "Review PR #481", cwd: "/Users/user/work/web", firstMessage: "Please review this PR" },
    { id: "c", title: "Organize design tokens", cwd: "/Users/user/CLI/Pi-Remote/docs", firstMessage: "First message mentions ivorytower" },
  ]
  assert.deepEqual(searchSessions(rows, "pr #481").map((row) => row.id), ["b"])
  assert.deepEqual(searchSessions(rows, "PI-REMOTE").map((row) => row.id), ["a", "c"])
  assert.deepEqual(searchSessions(rows, "tokens").map((row) => row.id), ["c"])
  assert.deepEqual(searchSessions(rows, "docs").map((row) => row.id), ["c"])
  assert.deepEqual(searchSessions(rows, "last message text").map((row) => row.id), [])
  // R4-2: firstMessage is part of the local search surface
  assert.deepEqual(searchSessions(rows, "ivorytower").map((row) => row.id), ["c"], "matches words only present in firstMessage")
  assert.deepEqual(searchSessions(rows, "review this").map((row) => row.id), ["b"], "matches substring in firstMessage")
  assert.deepEqual(searchSessions(rows, "").map((row) => row.id), ["a", "b", "c"])
  assert.deepEqual(searchSessions(rows, "   ").map((row) => row.id), ["a", "b", "c"])
  assert.equal(rows.length, 3, "filter must not mutate input array")
  assert.equal(searchCountLabel(5), "Found 5 sessions")
})

test("device content search advertises the same bounds as v5, including partial and skipped files", () => {
  const proto = JSON.parse(source("../protocol/v5.json"))
  assert.equal(BODY_SEARCH_QUERY_MIN, proto.limits.bodySearchQueryMin)
  assert.equal(BODY_SEARCH_QUERY_MAX, proto.limits.bodySearchQueryMax)
  assert.equal(contentResultCount(1), "1 result")
  assert.equal(contentResultCount(3), "3 results")
  assert.equal(contentCoverage({ scannedFiles: 7, partialFiles: 2, skippedFiles: 3, totalFiles: 12 }),
    "Searched 7 of 12 files · 2 partially searched · 3 skipped")
  assert.match(bodySearchErrorText("device_offline", ""), /not connected/i)
  assert.match(bodySearchErrorText("timeout", ""), /timed out/i)
  assert.match(bodySearchErrorText("stale_cursor", ""), /again/i)
  assert.match(bodySearchErrorText("crypto_required", ""), /content key/i)
})

test("message results are rendered as text by each search surface", () => {
  const sourceFiles = [
    "pi/sidebar/components/SidebarSearchOverlay.tsx", "pi/mobile/MobileSearchPage.tsx",
    "components/pi/composer/PiCommandPalette.tsx",
  ]
  for (const path of sourceFiles) {
    const view = source("../ui/src/" + path)
    assert.match(view, /hit\.snippet/)
    assert.doesNotMatch(view, /dangerouslySetInnerHTML/)
  }
})

test("search highlighting: marks matched spans without altering original casing", () => {
  assert.deepEqual(highlightParts("Desktop shell layout", ""), [{ text: "Desktop shell layout", hit: false }])
  assert.deepEqual(highlightParts("Desktop shell layout", "shell"), [
    { text: "Desktop ", hit: false },
    { text: "shell", hit: true },
    { text: " layout", hit: false },
  ])
  assert.deepEqual(highlightParts("Review PR #481", "pr"), [
    { text: "Review ", hit: false },
    { text: "PR", hit: true },
    { text: " #481", hit: false },
  ])
  assert.deepEqual(highlightParts("aaaa", "aa"), [
    { text: "aa", hit: true },
    { text: "aa", hit: true },
  ])
  assert.deepEqual(highlightParts("", "x"), [])
})

test("link 30s degradation and recovery durations", () => {
  assert.equal(LINK_DEGRADE_MS, 30_000)
  assert.equal(LINK_RECOVERED_MS, 1_600)
  assert.equal(degradedLinkState("connected", 99_000), "connected")
  assert.equal(degradedLinkState("offline", 0), "offline")
  assert.equal(degradedLinkState("reconnecting", 29_999), "reconnecting")
  assert.equal(degradedLinkState("reconnecting", 30_000), "offline")
})


test("connectionChip 6 states: label / tone / breathing / shape; first reconnect does not fabricate attempt count", () => {
  const now = 1_000_000
  const base = { authed: true, everConnected: true, retryAt: null, now }

  const connecting = connectionChip({ ...base, authed: false, everConnected: false })
  assert.deepEqual(
    [connecting.state, connecting.label, connecting.tone, connecting.breathing],
    ["connecting", "Connecting…", "info", true],
  )

  const reconnecting = connectionChip({ ...base, authed: false, retryAt: now + 5_000, retryCount: 1 })
  assert.deepEqual(
    [reconnecting.state, reconnecting.label, reconnecting.tone, reconnecting.breathing],
    ["reconnecting", "Reconnecting…", "warning", true],
  )
  assert.equal(reconnecting.countdownSeconds, null, "first reconnect hides countdown")
  assert.doesNotMatch(reconnecting.label, /Attempt\s*1|·\s*\d+s/, "never fabricate attempt number")

  // U-7: dialing / authenticating clears retryAt, but is not Disconnected
  const dialing = connectionChip({ ...base, authed: false, retryAt: null, trying: true, retryCount: 2, downFor: 5_000 })
  assert.deepEqual(
    [dialing.state, dialing.label, dialing.tone, dialing.countdownSeconds, dialing.breathing],
    ["reconnecting", "Reconnecting…", "warning", null, true],
  )
  assert.equal(dialing.retryCount, 2, "preserves real retry count while attempting")

  const connected = connectionChip(base)
  assert.deepEqual(
    [connected.state, connected.label, connected.tone, connected.breathing],
    ["connected", "Connected", "success", false],
  )

  const offline = connectionChip({ ...base, authed: false })
  assert.deepEqual(
    [offline.state, offline.label, offline.tone, offline.shape, offline.breathing],
    ["offline", "Disconnected", "error", "ring", false],
  )

  const deviceOffline = connectionChip({ ...base, device: { name: "MacBook Pro", online: false } })
  assert.deepEqual(
    [deviceOffline.state, deviceOffline.label, deviceOffline.tone],
    ["device-offline", "MacBook Pro offline", "muted"],
  )

  const busy = connectionChip({ ...base, busy: true })
  assert.deepEqual(
    [busy.state, busy.label, busy.tone, busy.breathing],
    ["device-busy", "Running", "warning", false],
  )

  const states = new Set([connecting, reconnecting, connected, offline, deviceOffline, busy].map((chip) => chip.state))
  assert.deepEqual([...states].sort(), ["connected", "connecting", "device-busy", "device-offline", "offline", "reconnecting"])
})

test("connectionChip 30s degradation: transitions to disconnected on timeout, never on initial connect", () => {
  const now = 1_000_000
  const base = { authed: false, everConnected: true, retryAt: now + 5_000, now }
  assert.equal(CONNECTION_OFFLINE_AFTER_MS, 30_000)
  assert.equal(CONNECTION_OFFLINE_AFTER_MS, LINK_DEGRADE_MS, "chip matches link degradation threshold")

  const within = connectionChip({ ...base, downFor: 29_999 })
  assert.deepEqual([within.state, within.label, within.tone], ["reconnecting", "Reconnecting…", "warning"])

  const timedOut = connectionChip({ ...base, downFor: 30_000, offlineAfter: CONNECTION_OFFLINE_AFTER_MS })
  assert.deepEqual(
    [timedOut.state, timedOut.label, timedOut.tone, timedOut.shape, timedOut.breathing, timedOut.countdownSeconds],
    ["offline", "Disconnected", "error", "ring", false, null],
  )

  // Custom threshold shifts only the downgrade point; reconnect button remains usable
  assert.equal(connectionChip({ ...base, downFor: 5_000, offlineAfter: 5_000 }).state, "offline")
  assert.equal(connectionChip({ ...base, downFor: 4_999, offlineAfter: 5_000 }).state, "reconnecting")

  // First connect has no prior session: stays in connecting even after long wait
  const firstConnect = connectionChip({ authed: false, everConnected: false, retryAt: now + 5_000, now, downFor: 60_000 })
  assert.equal(firstConnect.state, "connecting")

  // 30s hard cutoff applies even while actively retrying
  assert.equal(connectionChip({ ...base, trying: true, downFor: 30_000 }).state, "offline")
})

test("a fresh display cadence samples immediately, while fixed gallery clocks have no running timer", t => {
  let now = 10_000
  t.mock.method(Date, "now", () => now)
  const idle = createDisplayClock(0, null)
  const fixed = createDisplayClock(1000, 77)
  const cleanup = fixed.subscribe(() => assert.fail("a pinned clock cannot tick"))
  assert.equal(idle.snapshot(), now)
  now += 180_000
  assert.equal(idle.snapshot(), 10_000, "stable until notified")
  assert.equal(createDisplayClock(1000, null).snapshot(), now, "no stale first second after a long pause")
  assert.equal(fixed.snapshot(), 77)
  cleanup()
})

test("one display timer per interval, no hidden ticks, immediate resume and no retained listeners", (t) => {
  const timers = new Map()
  let id = 0
  const view = Object.assign(new EventTarget(), {
    setInterval(fn, ms) {
      timers.set(++id, { fn, ms })
      return id
    },
    clearInterval(handle) { timers.delete(handle) },
  })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  view.document = doc
  const saved = { window: globalThis.window, document: globalThis.document }
  globalThis.window = view
  globalThis.document = doc
  const cleanup = []
  t.after(() => {
    for (const off of cleanup) off()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  const register = (ms, callback) => {
    const off = watchDisplayClock(ms, callback)
    cleanup.push(off)
    return off
  }
  const active = () => [...timers.values()].map(({ ms }) => ms).sort((a, b) => a - b)
  const change = hidden => {
    doc.hidden = hidden
    doc.dispatchEvent(new Event("visibilitychange"))
  }
  const seen = []
  const listener = now => seen.push(now)
  register(0, () => assert.fail("zero interval should stay inactive"))
  const a = register(1000, listener)
  const b = register(1000, listener)
  const c = register(60_000, listener)
  assert.deepEqual(active(), [1000, 60_000])
  const tick = [...timers.values()][0].fn
  tick()
  assert.equal(seen.length, 2)
  assert.equal(seen[0], seen[1])
  a()
  a()
  tick()
  assert.equal(seen.length, 3)
  change(true)
  assert.deepEqual(active(), [])
  const d = register(1000, listener)
  assert.deepEqual(active(), [])
  view.dispatchEvent(new Event("pageshow"))
  assert.equal(seen.length, 3)
  change(false)
  assert.deepEqual(active(), [1000, 60_000])
  assert.equal(seen.length, 6, "all three listeners refreshed without waiting a full period")
  view.dispatchEvent(new Event("pagehide"))
  assert.deepEqual(active(), [])
  view.dispatchEvent(new Event("pageshow"))
  assert.deepEqual(active(), [1000, 60_000])
  assert.equal(seen.length, 9)
  b()
  d()
  assert.deepEqual(active(), [60_000])
  c()
  assert.deepEqual(active(), [])
  change(false)
  assert.equal(seen.length, 9)
  const next = register(1000, listener)
  b()
  assert.deepEqual(active(), [1000])
  next()
  assert.deepEqual(active(), [])
  try {
    setNativeAppActive(false)
    const mounted = register(1000, listener)
    assert.deepEqual(active(), [], "an inactive Android WebView may still have a visible document")
    change(false)
    assert.equal(seen.length, 9)
    setNativeAppActive(true)
    assert.equal(seen.length, 10, "a suspended mount catches up immediately on native resume")
    const delayed = timers.values().next().value.fn
    setNativeAppActive(false)
    assert.deepEqual(active(), [])
    delayed()
    assert.equal(seen.length, 10, "a queued interval callback must stay silent")
    change(true)
    setNativeAppActive(true)
    assert.deepEqual(active(), [])
    change(false)
    assert.equal(seen.length, 11, "refresh once after both layers return")
    mounted()
  } finally {
    setNativeAppActive(true)
  }
})

test("reply clocks observe only visible times and release their shared observer and timer", t => {
  const saved = { window: globalThis.window, document: globalThis.document, IntersectionObserver: globalThis.IntersectionObserver }
  const timers = new Map()
  let now = 100_000
  t.mock.method(Date, "now", () => now)
  let handle = 0
  const view = Object.assign(new EventTarget(), {
    setTimeout(fn, ms) {
      const id = ++handle
      timers.set(id, { ms, fn() { timers.delete(id); fn() } })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    setInterval(fn, ms) {
      timers.set(++handle, { fn, ms })
      return handle
    },
    clearInterval(id) { timers.delete(id) },
  })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  view.document = doc
  const observed = new Set()
  const observers = []
  const cleanup = []
  globalThis.window = view
  globalThis.document = doc
  globalThis.IntersectionObserver = class {
    constructor(receive) {
      this.receive = receive
      observers.push(this)
    }
    observe(node) { observed.add(node) }
    unobserve(node) { observed.delete(node) }
    disconnect() { this.closed = true }
  }
  t.after(() => {
    for (const off of cleanup) off()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  const seen = []
  const first = { n: 1 }, second = { n: 2 }
  const add = node => {
    const off = watchVisibleClock(node, at => at + 1000 * node.n, () => seen.push(node))
    cleanup.push(off)
    return off
  }
  const a = add(first)
  const b = add(second)
  assert.equal(observers.length, 1)
  assert.equal(timers.size, 0)
  assert.equal(observed.size, 2)
  const show = (target, isIntersecting) => observers[0].receive([{ target, isIntersecting }])
  show(first, true)
  show(first, true)
  show(second, true)
  assert.deepEqual(seen, [first, second], "each newly visible label catches up immediately")
  assert.equal(timers.size, 1)
  assert.equal(timers.values().next().value.ms, 1000)
  show(first, false)
  assert.equal(timers.values().next().value.ms, 2000, "schedule only the remaining visible label")
  now += 2000
  timers.values().next().value.fn()
  assert.deepEqual(seen, [first, second, second], "scrolling away pauses only the old row")
  doc.hidden = true
  doc.dispatchEvent(new Event("visibilitychange"))
  assert.equal(timers.size, 0)
  now += 300_000
  doc.hidden = false
  doc.dispatchEvent(new Event("visibilitychange"))
  assert.deepEqual(seen, [first, second, second, second], "return refreshes the current label before rescheduling")
  assert.equal(timers.size, 1)
  show(second, false)
  assert.equal(timers.size, 0)
  show(first, true)
  assert.equal(timers.size, 1)
  try {
    setNativeAppActive(false)
    const before = seen.length
    show(second, true)
    show(first, false)
    assert.equal(timers.size, 0, "a delayed intersection cannot rearm hidden labels")
    assert.equal(seen.length, before)
    now += 300_000
    setNativeAppActive(true)
    assert.deepEqual(seen.slice(before), [second], "only the current label resumes")
    assert.equal(timers.size, 1)
    show(second, false)
    show(first, true)
  } finally {
    setNativeAppActive(true)
  }
  a()
  assert.equal(timers.size, 0)
  assert.equal(observed.size, 1)
  b()
  assert.equal(observers[0].closed, true)
  assert.equal(observed.size, 0)
  show(first, true)
  assert.equal(timers.size, 0, "late observer delivery cannot revive a detached label")

  delete globalThis.IntersectionObserver
  const fallback = add(first)
  assert.equal(timers.size, 1)
  fallback()
  assert.equal(timers.size, 0)
})

test("link status uses the shared display clock and exposes the relay attempt and dialing state", () => {
  const container = sourceFile("ui/src/pi/containers/LinkStatusContainer.tsx")
  const clocks = calls(container, "useNow")
  assert.equal(clocks.length, 1)
  const period = clocks[0].arguments[0]
  assert(ts.isConditionalExpression(period))
  assert.equal(period.whenTrue.text, "0")
  assert.equal(period.whenFalse.text, "1000")
  assert.deepEqual(nodes(period.condition, ts.isPropertyAccessExpression).map(memberName),
    ["relay.authed", "relay.browserOnline"])
  const time = memberName(clocks[0].parent.name)
  assert.ok(time)
  for (const hook of ["useLinkState", "pageLinkView"]) {
    const [read] = calls(container, hook)
    assert.deepEqual(read.arguments.map(memberName), ["relay", time])
  }
  const status = sourceFile("ui/src/shell/useLinkState.ts")
  assert(!nodes(status, ts.isCallExpression).some(call => ["setInterval", "window.setInterval"].includes(memberName(call.expression))))

  // Backoff, interruptions and reset behavior are exercised with a real
  // ConnectionCycle in ui-relay-connection.test.mjs.
  const relay = sourceFile("ui/src/relay/useRelay.ts")
  const names = ["retryCount", "retryAt", "trying", "reconnectNow"]
  assert(nodes(relay, ts.isReturnStatement).some(({ expression }) =>
    expression && ts.isObjectLiteralExpression(expression) &&
    names.every(name => expression.properties.some(field => field.name?.text === name))))
})

test("deviceStripModel source: marks selected device without pinning it to slot 1", () => {
  const deviceModelTs = source("../ui/src/shell/deviceStripModel.ts")
  assert.match(deviceModelTs, /selectedId/, "device strip highlights selected device")
  assert.doesNotMatch(deviceModelTs, /visible = current \? \[current/, "selected device is no longer pinned to slot 1")
})
test("layout dimensions read from pi-theme.css: sidebar 256 / rail 48 / pane 460 / chat 768 / topbar 44 / touch 44", () => {
  const piTheme = source("../ui/src/components/pi/shared/pi-theme.css")
  assert.match(piTheme, /--cw-pi-sidebar-w:\s*256px;/)
  assert.match(piTheme, /--cw-pi-rail-w:\s*48px;/)
  assert.match(piTheme, /--cw-pi-pane-w:\s*460px;/)
  assert.match(piTheme, /--cw-pi-chat-max-w:\s*768px;/)
  assert.match(piTheme, /--cw-pi-topbar-h:\s*44px;/)
  assert.match(piTheme, /--cw-pi-touch:\s*44px;/)
})
test("Cmd+K opens only the command palette; PiSidebar search row omits kbd badge (D-01)", () => {
  const shortcuts = source("../ui/src/pi/model/shortcuts.ts")
  const piSidebar = source("../ui/src/components/pi/shared/PiSidebar.tsx")
  assert.match(shortcuts, /"command-palette": \{ mac: "⌘K", other: "Ctrl\+K" \}/)
  assert.match(shortcuts, /if \(key === "k" \|\| code === "KeyK"\) return "command-palette"/)
  assert.equal(piSidebar.includes('kbd="⌘K"'), false, "sidebar search row omits Cmd+K keycap")
})

test("expanded lowercase matches highlight the original spelling without cutting adjacent emoji", () => {
  const body = "İstanbul 📑 Index.ts / INDEX.ts 🧩"
  assert.deepEqual(highlightParts(body, "index.ts"), [
    { text: "İstanbul 📑 ", hit: false }, { text: "Index.ts", hit: true }, { text: " / ", hit: false },
    { text: "INDEX.ts", hit: true }, { text: " 🧩", hit: false },
  ])
  assert.deepEqual(highlightParts("İİ📑", "i"), [
    { text: "İ", hit: true }, { text: "İ", hit: true }, { text: "📑", hit: false },
  ])
  assert.deepEqual(highlightParts("İOK", "i\u0307"), [{ text: "İ", hit: true }, { text: "OK", hit: false }])
  for (const term of ["İ", "INDEX.TS", "i", "📑", "Σ", "🧩", " i "]) {
    assert.equal(highlightParts(body, term).map(part => part.text).join(""), body)
  }
})
