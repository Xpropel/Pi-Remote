// Chapter 3 mobile P0: pure logic + source contracts for breakpoints, sizes, routes, and status copy.
// Pure Node test (no browser); model.ts has no React / DOM dependencies.
// P7 B2b (Decision 17): old mobile shell (mobile/*.tsx, mobile.css, App.tsx, pages/*) was removed along with tests reading their source;
// behavior tests for mobile/{model,useMobileNavigation,useMobileViewport}.ts and deviceStripModel remain;
// phone sizing / safe area / 100dvh / 16px input now read from the new UI (pi-theme.css, PiFollowUpComposer, phoneRoute); phone navigation behavior is in test/pi-p6-a.test.mjs.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let sortDevicesForStrip
let MOBILE_SHELL_MAX, PHONE_MAX, contentMaxWidth, deviceBarHeight, deviceContextText, deviceSessionCount, isCompactHeight, isMobileShellWidth, isPhoneWidth, isShortHeight, mobileMetaText, mobileRouteUrl, mobileSessionTime, mobileStatusText, mobileStatusTone, pagePadding, parseMobileRoute, routeIsConversation, sessionRowHeight, sheetMiddleHeight, topBarHeight
try {
  ;({ sortDevicesForStrip } = await import("../ui/src/chat/deviceStripModel.ts"))
  ;({
    MOBILE_SHELL_MAX,
    PHONE_MAX,
    contentMaxWidth,
    deviceBarHeight,
    deviceContextText,
    deviceSessionCount,
    isCompactHeight,
    isMobileShellWidth,
    isPhoneWidth,
    isShortHeight,
    mobileMetaText,
    mobileRouteUrl,
    mobileSessionTime,
    mobileStatusText,
    mobileStatusTone,
    pagePadding,
    parseMobileRoute,
    routeIsConversation,
    sessionRowHeight,
    sheetMiddleHeight,
    topBarHeight,
  } = await import("../ui/src/mobile/model.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const viewport = source("../ui/src/mobile/useMobileViewport.ts")
const indexHtml = source("../ui/index.html")
const suite = JSON.parse(source("./suite.json"))

test("breakpoints: desktop shell starts at 1024; <768 is phone, 768-1023 remains mobile shell", () => {
  assert.equal(MOBILE_SHELL_MAX, 1023)
  assert.equal(PHONE_MAX, 767)
  assert.equal(isMobileShellWidth(1023), true)
  assert.equal(isMobileShellWidth(1024), false)
  assert.equal(isPhoneWidth(767), true)
  assert.equal(isPhoneWidth(768), false)
})

test("page padding tiers: 320-359:12 / 360-430:16 / 431-600:20 / 601+:24", () => {
  assert.equal(pagePadding(320), 12)
  assert.equal(pagePadding(359), 12)
  assert.equal(pagePadding(360), 16)
  assert.equal(pagePadding(390), 16)
  assert.equal(pagePadding(430), 16)
  assert.equal(pagePadding(431), 20)
  assert.equal(pagePadding(600), 20)
  assert.equal(pagePadding(601), 24)
  assert.equal(pagePadding(844), 24)
})

test("dimensions: top bar 52, device bar 48, session row 52 (Layout V2 no longer shrinks on short height)", () => {
  assert.equal(topBarHeight(844), 52)
  assert.equal(topBarHeight(620), 52)
  assert.equal(topBarHeight(480), 52)
  assert.equal(deviceBarHeight(844), 48)
  assert.equal(deviceBarHeight(620), 48)
  assert.equal(deviceBarHeight(480), 48)
  assert.equal(sessionRowHeight(844), 52)
  assert.equal(sessionRowHeight(620), 52)
  assert.equal(sessionRowHeight(480), 52)
  assert.equal(isCompactHeight(620), true)
  assert.equal(isCompactHeight(621), false)
  assert.equal(isShortHeight(480), true)
  assert.equal(isShortHeight(481), false)
  assert.equal(contentMaxWidth(844), 720)
  assert.equal(contentMaxWidth(390), 760)
  assert.equal(sheetMiddleHeight(560), 0.56)
  assert.equal(sheetMiddleHeight(500), 0.64)
})

test("route parsing: missing session is list; device/session can coexist; empty values are ignored", () => {
  assert.deepEqual(parseMobileRoute(""), { screen: "index" })
  assert.deepEqual(parseMobileRoute("?device=studio-mac"), { screen: "index", deviceId: "studio-mac" })
  assert.deepEqual(parseMobileRoute("?session=s2"), { screen: "conversation", sessionId: "s2" })
  assert.deepEqual(parseMobileRoute("?device=studio-mac&session=s2"), { screen: "conversation", sessionId: "s2", deviceId: "studio-mac" })
  assert.deepEqual(parseMobileRoute("?session=%20%20&device="), { screen: "index" })
  assert.equal(routeIsConversation(parseMobileRoute("?session=s2")), true)
  assert.equal(routeIsConversation(parseMobileRoute("?device=d1")), false)
})

test("route URL: preserves unknown query/hash, removes session on list, writes device+session on conversation", () => {
  assert.equal(
    mobileRouteUrl("/m", "?skin=codex&session=old&keep=1", "", { screen: "index", deviceId: "d1" }),
    "/m?skin=codex&keep=1&device=d1",
  )
  assert.equal(
    mobileRouteUrl("/m", "?skin=codex&device=old", "#thread", { screen: "conversation", sessionId: "s2", deviceId: "d1" }),
    "/m?skin=codex&device=d1&session=s2#thread",
  )
  assert.equal(mobileRouteUrl("/b/m", "", "", { screen: "index" }), "/b/m")
})

test("SessionMeta allows only 5 statuses: Connected / Connecting / Disconnected / Outputting / Waiting for device to come online", () => {
  const allowed = new Set(["Connected", "Connecting", "Disconnected", "Outputting", "Waiting for device to come online"])
  const cases = [
    [{ online: true, everConnected: true, busy: false }, "Connected"],
    [{ online: false, everConnected: false, busy: false }, "Connecting"],
    [{ online: false, everConnected: true, busy: false }, "Disconnected"],
    [{ online: true, everConnected: true, busy: true }, "Outputting"],
    [{ online: true, everConnected: true, busy: false, hasDevice: true, deviceOnline: false }, "Waiting for device to come online"],
    [{ online: true, everConnected: true, busy: true, roomDown: true }, "Disconnected"],
  ]
  for (const [input, expected] of cases) {
    const text = mobileStatusText(input)
    assert.equal(text, expected)
    assert.equal(allowed.has(text), true, `${text} is not in the 5 allowed statuses`)
  }
  assert.equal(mobileStatusTone("Connected"), "ok")
  assert.equal(mobileStatusTone("Outputting"), "ok")
  assert.equal(mobileStatusTone("Connecting"), "warn")
  assert.equal(mobileStatusTone("Disconnected"), "bad")
  assert.equal(mobileMetaText("Studio Mac", "Connected"), "Studio Mac · Connected")
  assert.equal(mobileMetaText("", "Connecting"), "Local · Connecting")
})

test("device strip sort: online first, earliest firstSeenAt first; current device is selected without moving to front", () => {
  const devices = [
    { id: "a", name: "A", online: true, firstSeenAt: 1, lastAttachAt: 900 },
    { id: "b", name: "B", online: false, firstSeenAt: 2, lastAttachAt: 800 },
    { id: "c", name: "C", online: true, firstSeenAt: 5, lastAttachAt: 500 },
    { id: "d", name: "D", online: true, firstSeenAt: 50, lastAttachAt: 100 },
  ]
  assert.deepEqual(sortDevicesForStrip(devices).map((row) => row.id), ["a", "c", "d", "b"], "online first, ascending by firstSeenAt within group")
  assert.equal(sortDevicesForStrip.length, 1, "sort takes no selectedId: selecting never triggers reordering")
  assert.deepEqual(sortDevicesForStrip(devices).map((row) => row.id), ["a", "c", "d", "b"], "repeated sorting is stable")
  assert.equal(devices[0].id, "a", "sorting must not mutate input array")

  // Legacy data without firstSeenAt falls back to lastAttachAt; missing timestamp sorts last without faking now.
  const legacy = [
    { id: "new", name: "New", online: true, firstSeenAt: null, lastAttachAt: 900 },
    { id: "old", name: "Old", online: true, firstSeenAt: null, lastAttachAt: 100 },
    { id: "unknown", name: "Unknown", online: true, firstSeenAt: null, lastAttachAt: null },
  ]
  assert.deepEqual(sortDevicesForStrip(legacy).map((row) => row.id), ["old", "new", "unknown"])

  // Tie-break on equal firstSeenAt by name / id.
  const tied = [
    { id: "b", name: "B", online: true, firstSeenAt: 7, lastAttachAt: 1 },
    { id: "a", name: "A", online: true, firstSeenAt: 7, lastAttachAt: 9 },
  ]
  assert.deepEqual(sortDevicesForStrip(tied).map((row) => row.id), ["a", "b"])

})


test("device bar / session time: session count is never fabricated; time uses real ts only", () => {
  assert.equal(deviceContextText(true, 3), "Connected · 3 sessions")
  assert.equal(deviceContextText(false, 0), "Not connected · 0 sessions")
  assert.equal(deviceSessionCount(true, 6, 3), 6)
  assert.equal(deviceSessionCount(false, 6, 3), 3)
  const now = new Date(2026, 9, 22, 14, 0, 0).getTime()
  assert.equal(mobileSessionTime(0, now), "")
  assert.equal(mobileSessionTime(Number.NaN, now), "")
  assert.equal(mobileSessionTime(now - 30_000, now), "Just now")
  assert.equal(mobileSessionTime(now - 5 * 60_000, now), "5 minutes ago")
  assert.equal(mobileSessionTime(now - 2 * 3_600_000, now), "2 hours ago")
  assert.equal(mobileSessionTime(now - 3 * 86_400_000, now), "3 days ago")
  assert.equal(mobileSessionTime(new Date(2026, 7, 3, 12).getTime(), now), "8/3")
})


test("navigation stack source: pushState/popstate + deep-link synthetic index + overlay sentinel", () => {
  const navigation = source("../ui/src/mobile/useMobileNavigation.ts")
  assert.match(navigation, /pushState/)
  assert.match(navigation, /popstate/)
  assert.match(navigation, /__piMobileLayer/)
  assert.match(navigation, /__piMobile/)
  assert.match(navigation, /replaceState/)
  // P7 B2b: caller switched from old MobileApp.tsx to usePiPhoneNav
  const phoneNav = source("../ui/src/pi/hooks/usePiPhoneNav.ts")
  assert.match(phoneNav, /useMobileNavigation/)
  assert.match(phoneNav, /overlayCount/)
  assert.match(phoneNav, /closeTopOverlay/)
})
test("viewport source: focus + visualViewport + 120/0.82 enter, 48/120ms exit", () => {
  assert.match(viewport, /visualViewport/)
  assert.match(viewport, /focusin/)
  assert.match(viewport, /ENTER_GAP = 120/)
  assert.match(viewport, /ENTER_RATIO = 0\.82/)
  assert.match(viewport, /EXIT_GAP = 48/)
  assert.match(viewport, /EXIT_DELAY_MS = 120/)
  assert.match(viewport, /requestAnimationFrame/)
  assert.match(viewport, /--app-height/)
})






test("viewport: zoom stays enabled, keeps cover + interactive-widget; test script includes this file", () => {
  assert.match(indexHtml, /viewport-fit=cover/)
  assert.match(indexHtml, /interactive-widget=resizes-content/)
  assert.doesNotMatch(indexHtml, /user-scalable=no|maximum-scale=1/)
  assert.ok(suite.parallel.includes("test/mobile.test.mjs"))
})
test("phone product mode checks new UI: safe area env(), 100vh -> 100dvh fallback, top bar / row height 52, 16px input, 240ms transition (P7 B2b)", () => {
  const piTheme = source("../ui/src/components/pi/shared/pi-theme.css")
  const composer = source("../ui/src/components/pi/composer/PiFollowUpComposer.tsx")
  const phoneRoute = source("../ui/src/pi/model/phoneRoute.ts")
  assert.match(piTheme, /--cw-pi-safe-top:\s*env\(safe-area-inset-top, 0px\)/)
  assert.match(piTheme, /--cw-pi-safe-bottom:\s*env\(safe-area-inset-bottom, 0px\)/)
  assert.match(piTheme, /--cw-pi-safe-left:\s*env\(safe-area-inset-left, 0px\)/)
  assert.match(piTheme, /height:\s*100vh;/)
  assert.match(piTheme, /@supports \(height: 100dvh\)/)
  assert.doesNotMatch(piTheme, /100svh|100lvh/, "must not use svh/lvh for mobile root height")
  const touchNoneRules = [...piTheme.matchAll(/([^{}]+)\{([^{}]*touch-action\s*:\s*none[^{}]*)\}/g)]
  for (const [, sel] of touchNoneRules) {
    const trimmed = sel.trim()
    assert.doesNotMatch(trimmed, /(?:^|,)\s*(?:html|body|\*|:root|\[data-pi-root\])\s*(?:$|,)/, `must not set global touch-action:none (${trimmed})`)
  }
  assert.match(piTheme, /--cw-pi-topbar-h-phone:\s*52px;/)
  assert.match(piTheme, /--cw-pi-row-h-phone:\s*52px;/)
  assert.match(piTheme, /prefers-reduced-motion/)
  assert.match(composer, /16px on mobile/)
  assert.match(phoneRoute, /export const PHONE_PAGE_EASING = "cubic-bezier\(0\.32, 0\.72, 0, 1\)"/)
})
