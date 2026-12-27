// Shared tablet/foldable pure TS foundation contract tests (tablet/SHARED-CONTRACT.md §3).
// Directly imports ui/src/platform/windowMetrics.ts and ui/src/pi/tablet/formFactor.ts in Node.
import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { setNativeAppActive } from "../ui/src/platform/appVisibility.ts"
import {
  PI_WINDOW_METRICS_PLUGIN_NAME,
  WINDOW_METRICS_CHANGE_EVENT,
  getWindowMetrics,
  inferWebFoldingFeatures,
  readWebWindowMetricsSnapshot,
  sanitizeWindowMetricsSnapshot,
  subscribeWindowMetrics,
  windowMetricsEqual,
} from "../ui/src/platform/windowMetrics.ts"
import {
  FORM_FACTOR_HYSTERESIS_PX,
  TABLET_COMPACT_MIN_W,
  TABLET_PANE_DEFAULT_W,
  TABLET_PANE_MAX_W,
  TABLET_PANE_MIN_W,
  TABLET_REGULAR_MIN_W,
  TABLET_SIDEBAR_DEFAULT_W,
  TABLET_SIDEBAR_MAX_W,
  TABLET_SIDEBAR_MIN_W,
  TABLET_WORKSTATION_MIN_W,
  applyFormFactorToDocument,
  clampTabletPaneWidth,
  clampTabletSidebarWidth,
  dualPaneSegmentsOf,
  foldCssVarsOf,
  isFoldFormFactor,
  isTabletOrFoldFormFactor,
  primarySeparatingFoldOf,
  resolveFormFactor,
  rootDatasetAttrsOf,
  tabletopSegmentsOf,
  tabletLayoutColumnsOf,
} from "../ui/src/pi/tablet/formFactor.ts"

const DUO_HINGE = {
  bounds: { x: 540, y: 0, width: 34, height: 720 },
  isSeparating: true,
  orientation: "vertical",
  state: "flat",
  occlusionType: "full",
}

const FOLD_TABLETOP = {
  bounds: { x: 0, y: 420, width: 840, height: 12 },
  isSeparating: true,
  orientation: "horizontal",
  state: "half-opened",
  occlusionType: "full",
}

describe("resolveFormFactor (6-tier state machine + +/-16px hysteresis)", () => {
  test("classifies all width tiers including iPad mini 744pt", () => {
    assert.equal(TABLET_COMPACT_MIN_W, 700)
    assert.equal(TABLET_REGULAR_MIN_W, 1024)
    assert.equal(TABLET_WORKSTATION_MIN_W, 1180)
    assert.equal(FORM_FACTOR_HYSTERESIS_PX, 16)

    assert.equal(resolveFormFactor({ width: 390 }), "compact")
    assert.equal(resolveFormFactor({ width: 699 }), "compact")
    assert.equal(resolveFormFactor({ width: 700 }), "tablet-compact")
    assert.equal(resolveFormFactor({ width: 744 }), "tablet-compact") // iPad mini portrait
    assert.equal(resolveFormFactor({ width: 820 }), "tablet-compact") // iPad Air portrait
    assert.equal(resolveFormFactor({ width: 834 }), "tablet-compact") // iPad Pro 11 portrait
    assert.equal(resolveFormFactor({ width: 1023 }), "tablet-compact")
    assert.equal(resolveFormFactor({ width: 1024 }), "tablet-regular")
    assert.equal(resolveFormFactor({ width: 1179 }), "tablet-regular")
    assert.equal(resolveFormFactor({ width: 1180 }), "tablet-workstation")
    assert.equal(resolveFormFactor({ width: 1366 }), "tablet-workstation")
  })

  test("physical separating foldingFeature overrides width tiers immediately", () => {
    assert.equal(resolveFormFactor({ width: 1114, foldingFeatures: [DUO_HINGE], prev: "compact" }), "dual-pane")
    assert.equal(resolveFormFactor({ width: 840, foldingFeatures: [FOLD_TABLETOP], prev: "tablet-compact" }), "tabletop")
    // Non-separating soft crease or flat horizontal hinge falls through to width tiers
    assert.equal(
      resolveFormFactor({ width: 840, foldingFeatures: [{ ...DUO_HINGE, isSeparating: false }] }),
      "tablet-compact",
    )
    assert.equal(
      resolveFormFactor({ width: 840, foldingFeatures: [{ ...FOLD_TABLETOP, state: "flat" }] }),
      "tablet-compact",
    )
    assert.equal(primarySeparatingFoldOf([DUO_HINGE]), DUO_HINGE)
    assert.equal(primarySeparatingFoldOf([{ ...DUO_HINGE, isSeparating: false }]), null)
  })

  test("+/-16px hysteresis stabilizes Stage Manager / freeform edge drags", () => {
    // Around 700
    assert.equal(resolveFormFactor({ width: 715, prev: "compact" }), "compact")
    assert.equal(resolveFormFactor({ width: 716, prev: "compact" }), "tablet-compact")
    assert.equal(resolveFormFactor({ width: 684, prev: "tablet-compact" }), "tablet-compact")
    assert.equal(resolveFormFactor({ width: 683, prev: "tablet-compact" }), "compact")

    // Around 1024
    assert.equal(resolveFormFactor({ width: 1039, prev: "tablet-compact" }), "tablet-compact")
    assert.equal(resolveFormFactor({ width: 1040, prev: "tablet-compact" }), "tablet-regular")
    assert.equal(resolveFormFactor({ width: 1008, prev: "tablet-regular" }), "tablet-regular")
    assert.equal(resolveFormFactor({ width: 1007, prev: "tablet-regular" }), "tablet-compact")

    // Around 1180
    assert.equal(resolveFormFactor({ width: 1195, prev: "tablet-regular" }), "tablet-regular")
    assert.equal(resolveFormFactor({ width: 1196, prev: "tablet-regular" }), "tablet-workstation")
    assert.equal(resolveFormFactor({ width: 1164, prev: "tablet-workstation" }), "tablet-workstation")
    assert.equal(resolveFormFactor({ width: 1163, prev: "tablet-workstation" }), "tablet-regular")

    // Leaving a fold state resolves directly without hysteresis stickiness
    assert.equal(resolveFormFactor({ width: 1180, prev: "dual-pane" }), "tablet-workstation")
    assert.equal(resolveFormFactor({ width: 390, prev: "tabletop" }), "compact")
  })

  test("column policy defaults workstation to dual-pane (2 cols) and expands to 3 only when pinned", () => {
    assert.equal(isFoldFormFactor("dual-pane"), true)
    assert.equal(isFoldFormFactor("tabletop"), true)
    assert.equal(isFoldFormFactor("tablet-workstation"), false)
    assert.equal(isTabletOrFoldFormFactor("compact"), false)
    assert.equal(isTabletOrFoldFormFactor("tablet-compact"), true)

    assert.equal(tabletLayoutColumnsOf("compact"), 1)
    assert.equal(tabletLayoutColumnsOf("tabletop"), 1)
    assert.equal(tabletLayoutColumnsOf("dual-pane"), 2)
    assert.equal(tabletLayoutColumnsOf("tablet-compact"), 2)
    assert.equal(tabletLayoutColumnsOf("tablet-workstation"), 2)
    assert.equal(tabletLayoutColumnsOf("tablet-workstation", { panePinned: true }), 3)
    assert.equal(tabletLayoutColumnsOf("tablet-workstation", { sidebarCollapsed: true, panePinned: false }), 1)
    assert.equal(tabletLayoutColumnsOf("tablet-workstation", { sidebarCollapsed: true, panePinned: true }), 2)

    assert.equal(clampTabletSidebarWidth(100), TABLET_SIDEBAR_MIN_W)
    assert.equal(clampTabletSidebarWidth(999), TABLET_SIDEBAR_MAX_W)
    assert.equal(clampTabletSidebarWidth(Number.NaN), TABLET_SIDEBAR_DEFAULT_W)
    assert.equal(clampTabletPaneWidth(100), TABLET_PANE_MIN_W)
    assert.equal(clampTabletPaneWidth(999), TABLET_PANE_MAX_W)
    assert.equal(clampTabletPaneWidth(Number.NaN), TABLET_PANE_DEFAULT_W)
  })

  test("segments, CSS vars, and root dataset attributes match SHARED-CONTRACT §3.2", () => {
    assert.deepEqual(dualPaneSegmentsOf({ width: 1114, foldingFeatures: [DUO_HINGE] }), {
      leftWidth: 540,
      hingeWidth: 34,
      rightWidth: 540,
    })
    assert.equal(dualPaneSegmentsOf({ width: 1114, foldingFeatures: [FOLD_TABLETOP] }), null)

    assert.deepEqual(tabletopSegmentsOf({ height: 900, foldingFeatures: [FOLD_TABLETOP] }), {
      topHeight: 420,
      hingeHeight: 12,
      bottomHeight: 468,
    })
    assert.equal(tabletopSegmentsOf({ height: 900, foldingFeatures: [DUO_HINGE] }), null)

    assert.deepEqual(foldCssVarsOf({ foldingFeatures: [], keyboardInsetBottom: 0 }), {
      "--pi-fold-x": "0px",
      "--pi-fold-y": "0px",
      "--pi-fold-w": "0px",
      "--pi-fold-h": "0px",
      "--pi-kb-inset": "0px",
    })

    const snap = {
      platform: "android",
      deviceClass: "foldable",
      width: 1114,
      height: 720,
      windowMode: "full",
      foldingFeatures: [DUO_HINGE],
      hardwareKeyboardConnected: true,
      keyboardInsetBottom: 248,
    }
    assert.deepEqual(rootDatasetAttrsOf(snap, "dual-pane"), {
      "data-pi-platform": "android",
      "data-pi-form-factor": "dual-pane",
      "data-pi-window-mode": "full",
      "data-pi-hw-keyboard": "true",
    })

    const attrs = new Map()
    const props = new Map()
    const doc = {
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        style: { setProperty: (k, v) => props.set(k, v) },
      },
    }
    applyFormFactorToDocument(doc, snap, "dual-pane")
    assert.equal(attrs.get("data-pi-form-factor"), "dual-pane")
    assert.equal(attrs.get("data-pi-hw-keyboard"), "true")
    assert.equal(props.get("--pi-fold-x"), "540px")
    assert.equal(props.get("--pi-fold-w"), "34px")
    assert.equal(props.get("--pi-kb-inset"), "248px")
  })
})

describe("windowMetrics bridge (native plugin contract + Web/Node fallback)", () => {
  function viewport(plugin) {
    const frames = new Map()
    const document = Object.assign(new EventTarget(), { hidden: false })
    const visualViewport = Object.assign(new EventTarget(), { height: 720, offsetTop: 0 })
    let queries = 0
    let id = 0
    const win = Object.assign(new EventTarget(), {
      innerWidth: 1114, innerHeight: 720, visualViewport, document,
      Capacitor: { Plugins: { PiWindowMetrics: plugin } },
      getWindowSegments() { queries++; return [] },
      requestAnimationFrame(fn) { frames.set(++id, fn); return id },
      cancelAnimationFrame(key) { frames.delete(key) },
    })
    const flush = () => {
      for (const [key, fn] of [...frames]) {
        frames.delete(key)
        fn()
      }
    }
    const hide = hidden => {
      document.hidden = hidden
      document.dispatchEvent(new Event("visibilitychange"))
    }
    return { win, frames, hide, flush, queries: () => queries }
  }

  test("the newest native event and subsequent web bounds survive a delayed metrics read", async () => {
    const first = Promise.withResolvers()
    let change
    const app = viewport({
      getMetrics: () => first.promise,
      addListener(_event, cb) { change = cb; return { remove() {} } },
    })
    const seen = []
    const stop = subscribeWindowMetrics(snapshot => seen.push(snapshot), { win: app.win })
    const next = {
      platform: "android", deviceClass: "foldable", width: 1114, height: 720, windowMode: "split",
      foldingFeatures: [DUO_HINGE], hardwareKeyboardConnected: true, keyboardInsetBottom: 248,
    }
    change(next)
    app.win.innerHeight = 694
    app.win.dispatchEvent(new Event("resize"))
    app.flush()
    assert.deepEqual(seen.at(-1), { ...next, height: 694 })

    first.resolve({ ...next, windowMode: "full", keyboardInsetBottom: 0 })
    await first.promise
    app.flush()
    assert.equal(seen.length, 2)
    assert.equal(seen.at(-1).windowMode, "split")
    stop()
  })

  test("viewport bursts read the latest geometry once and paused pages recover without hidden work", () => {
    const app = viewport()
    const seen = []
    const stop = subscribeWindowMetrics(snapshot => seen.push(snapshot), { win: app.win })
    const resize = () => app.win.visualViewport.dispatchEvent(new Event("resize"))
    for (let i = 0; i < 60; i++) {
      app.win.visualViewport.height -= 2
      resize()
      app.win.visualViewport.dispatchEvent(new Event("scroll"))
    }
    assert.equal(app.queries(), 1)
    assert.equal(app.frames.size, 1)
    app.flush()
    assert.equal(app.queries(), 2)
    assert.equal(seen.at(-1).keyboardInsetBottom, 120)
    resize()
    app.hide(true)
    app.win.dispatchEvent(new Event("pagehide"))
    app.win.visualViewport.height = 540
    resize()
    app.hide(false)
    assert.equal(app.frames.size, 0)
    assert.equal(app.queries(), 2)
    app.win.dispatchEvent(new Event("pageshow"))
    app.flush()
    assert.equal(seen.at(-1).keyboardInsetBottom, 180)
    assert.equal(app.queries(), 3)
    stop()
    app.hide(true)
    app.hide(false)
    assert.equal(app.frames.size, 0)
  })

  test("foreground recovery uses the newest bridge state and does not roll back a WebView resize", async () => {
    const reads = []
    let change
    const app = viewport({
      getMetrics() { const gate = Promise.withResolvers(); reads.push(gate); return gate.promise },
      addListener(_event, cb) { change = cb; return { remove() {} } },
    })
    const seen = []
    const stop = subscribeWindowMetrics(snapshot => seen.push(snapshot), { win: app.win })
    const initial = { width: 1114, height: 720, windowMode: "split", platform: "android" }
    app.hide(true)
    change({ ...initial, windowMode: "dex" })
    app.win.dispatchEvent(new Event("resize"))
    assert.equal(app.frames.size, 0)
    app.hide(false)
    app.flush()
    assert.equal(seen.at(-1).windowMode, "dex")
    assert.equal(reads.length, 1)

    app.hide(true)
    app.hide(false)
    app.hide(false)
    assert.equal(reads.length, 2)
    app.win.innerWidth = 390
    app.win.dispatchEvent(new Event("resize"))
    app.flush()
    reads[1].resolve({ ...initial, windowMode: "freeform" })
    await reads[1].promise
    app.flush()
    assert.equal(seen.at(-1).windowMode, "freeform")
    assert.equal(seen.at(-1).width, 390)

    // A keyboard event queued just before suspension belongs to the
    // cancelled frame. Only an event received while hidden can replace
    // the fresh metrics read when the WebView resumes.
    change({ ...initial, keyboardInsetBottom: 216 })
    app.hide(true)
    app.hide(false)
    assert.equal(reads.length, 3)
    app.flush()
    assert.equal(seen.at(-1).keyboardInsetBottom, 0)
    reads[2].resolve({ ...initial, windowMode: "full", keyboardInsetBottom: 0 })
    await reads[2].promise
    app.flush()
    assert.equal(seen.at(-1).windowMode, "full")
    stop()
    reads[0].resolve(initial)
    await reads[0].promise
    assert.equal(app.frames.size, 0)
  })

  test("a synchronous native bridge failure still allows WebView resizes", () => {
    const unavailable = () => { throw new Error("Unsupported on this WebView") }
    const app = viewport({ getMetrics: unavailable, addListener: unavailable })
    app.win.getWindowSegments = unavailable
    const seen = []
    const stop = subscribeWindowMetrics(snapshot => seen.push(snapshot), { win: app.win })
    app.win.innerWidth = 390
    app.win.dispatchEvent(new Event("resize"))
    app.flush()
    assert.equal(seen.at(-1).width, 390)
    stop()
  })

  test("Android and document activity can resume in either order", () => {
    const app = viewport()
    const seen = []
    const stop = subscribeWindowMetrics(snapshot => seen.push(snapshot), { win: app.win })
    try {
      for (const nativeFirst of [true, false]) {
        setNativeAppActive(false)
        app.win.innerWidth -= 30
        app.win.dispatchEvent(new Event("resize"))
        assert.equal(app.frames.size, 0)
        app.hide(true)
        if (nativeFirst) setNativeAppActive(true)
        else app.hide(false)
        assert.equal(app.frames.size, 0)
        if (nativeFirst) app.hide(false)
        else setNativeAppActive(true)
        assert.equal(app.frames.size, 1)
        app.flush()
        assert.equal(seen.at(-1).width, app.win.innerWidth)
      }
      assert.equal(seen.length, 3)
    } finally {
      stop()
      setNativeAppActive(true)
    }
  })

  test("exports frozen Capacitor plugin and event names", () => {
    assert.equal(PI_WINDOW_METRICS_PLUGIN_NAME, "PiWindowMetrics")
    assert.equal(WINDOW_METRICS_CHANGE_EVENT, "windowMetricsChange")
  })

  test("infers vertical and horizontal folding features from Viewport Segments", () => {
    const vertical = inferWebFoldingFeatures(
      [
        { left: 0, top: 0, width: 540, height: 720 },
        { left: 574, top: 0, width: 540, height: 720 },
      ],
      1114,
      720,
    )
    assert.deepEqual(vertical, [DUO_HINGE])

    const horizontal = inferWebFoldingFeatures(
      [
        { x: 0, y: 0, width: 840, height: 420 },
        { x: 0, y: 432, width: 840, height: 468 },
      ],
      840,
      900,
    )
    assert.deepEqual(horizontal, [FOLD_TABLETOP])
    assert.deepEqual(inferWebFoldingFeatures([{ x: 0, y: 0, width: 400, height: 800 }], 400, 800), [])
  })

  test("sanitizes malformed native payloads safely and supports Web fallback", async () => {
    const fallback = readWebWindowMetricsSnapshot(
      {
        innerWidth: 744,
        innerHeight: 1133,
        visualViewport: { height: 833, offsetTop: 0 },
        matchMedia: () => ({ matches: false }),
      },
      "ios",
    )
    assert.equal(fallback.width, 744)
    assert.equal(fallback.height, 1133)
    assert.equal(fallback.keyboardInsetBottom, 300)
    assert.equal(fallback.platform, "ios")

    const sanitized = sanitizeWindowMetricsSnapshot(
      {
        platform: "bogus",
        deviceClass: "watch",
        width: -50,
        height: Number.NaN,
        windowMode: "floating",
        foldingFeatures: [{ bounds: { x: 10, y: 0, width: 20, height: 700 }, isSeparating: true, orientation: "vertical", state: "flat" }, null, { bad: true }],
        hardwareKeyboardConnected: "yes",
        keyboardInsetBottom: -10,
      },
      fallback,
    )
    assert.equal(sanitized.platform, "ios")
    assert.equal(sanitized.deviceClass, "tablet")
    assert.equal(sanitized.width, 744)
    assert.equal(sanitized.height, 1133)
    assert.equal(sanitized.windowMode, "full")
    assert.equal(sanitized.foldingFeatures.length, 1)
    assert.equal(sanitized.foldingFeatures[0].occlusionType, "none")
    assert.equal(sanitized.hardwareKeyboardConnected, false)
    assert.equal(sanitized.keyboardInsetBottom, 300)

    // Native plugin wins when present, falls back cleanly on rejection
    const okWin = {
      innerWidth: 744,
      innerHeight: 1133,
      Capacitor: {
        Plugins: {
          PiWindowMetrics: {
            getMetrics: async () => ({
              platform: "ios",
              deviceClass: "tablet",
              width: 744,
              height: 1133,
              windowMode: "split",
              foldingFeatures: [],
              hardwareKeyboardConnected: true,
              keyboardInsetBottom: 180,
            }),
          },
        },
      },
    }
    const nativeSnap = await getWindowMetrics(okWin)
    assert.equal(nativeSnap.windowMode, "split")
    assert.equal(nativeSnap.hardwareKeyboardConnected, true)
    assert.equal(nativeSnap.keyboardInsetBottom, 180)

    const failingWin = {
      innerWidth: 400,
      innerHeight: 800,
      Capacitor: {
        Plugins: {
          PiWindowMetrics: {
            getMetrics: async () => {
              throw new Error("bridge unavailable")
            },
          },
        },
      },
    }
    const recovered = await getWindowMetrics(failingWin)
    assert.equal(recovered.width, 400)
    assert.equal(recovered.height, 800)
  })

  test("subscribeWindowMetrics coalesces events, deduplicates snapshots, and unsubscribes cleanly", async () => {
    let listenerCb = null
    let removed = 0
    const events = []
    const rafQueue = []
    let nextRafId = 1
    const listeners = new Map()
    const win = {
      innerWidth: 1024,
      innerHeight: 768,
      requestAnimationFrame: (cb) => {
        const id = nextRafId++
        rafQueue.push({ id, cb })
        return id
      },
      cancelAnimationFrame: (id) => {
        const idx = rafQueue.findIndex((item) => item.id === id)
        if (idx >= 0) rafQueue.splice(idx, 1)
      },
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type) => listeners.delete(type),
      Capacitor: {
        Plugins: {
          PiWindowMetrics: {
            getMetrics: async () => ({
              platform: "android",
              deviceClass: "foldable",
              width: 1114,
              height: 720,
              windowMode: "full",
              foldingFeatures: [DUO_HINGE],
              hardwareKeyboardConnected: false,
              keyboardInsetBottom: 0,
            }),
            addListener: async (_name, cb) => {
              listenerCb = cb
              return { remove: () => { removed += 1 } }
            },
          },
        },
      },
    }

    const unsub = subscribeWindowMetrics((snap) => events.push(snap), { win })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(events.length, 1, "initial Web snapshot emitted synchronously")
    assert.equal(windowMetricsEqual(events[0], events[0]), true)

    // Native event + duplicate burst coalesce in a single animation frame
    listenerCb({
      platform: "android",
      deviceClass: "foldable",
      width: 1114,
      height: 720,
      windowMode: "full",
      foldingFeatures: [DUO_HINGE],
      hardwareKeyboardConnected: true,
      keyboardInsetBottom: 0,
    })
    listenerCb({
      platform: "android",
      deviceClass: "foldable",
      width: 1114,
      height: 720,
      windowMode: "full",
      foldingFeatures: [DUO_HINGE],
      hardwareKeyboardConnected: true,
      keyboardInsetBottom: 0,
    })
    while (rafQueue.length > 0) rafQueue.shift().cb()
    assert.equal(events.length, 2)
    assert.equal(events[1].hardwareKeyboardConnected, true)
    assert.equal(events[1].foldingFeatures.length, 1)

    // Unsubscribe cleans listeners idempotently
    unsub()
    unsub()
    await Promise.resolve()
    assert.equal(removed, 1)
    assert.equal(listeners.size, 0)
  })
})
