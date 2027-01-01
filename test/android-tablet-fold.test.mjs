/**
 * Unit & packaging contract tests for Android tablets, Surface Duo dual-screen,
 * foldables (tabletop posture), Samsung DeX, and S Pen interactions.
 *
 * Honors `tablet/SHARED-CONTRACT.md` and `tablet/PLAN-ANDROID-TABLET-FOLD.md` §B4.1.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  resolveAndroidBackAction,
  resolveDeXShortcut,
  shouldSuppressPenSwipe,
} from "../ui/src/platform/android.ts"
import {
  dualPaneSegmentsOf,
  foldCssVarsOf,
  resolveFormFactor,
  tabletopSegmentsOf,
} from "../ui/src/pi/tablet/formFactor.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

test("Android Gradle, Manifest, and MainActivity meet foldable/large-screen zero-rebuild requirements", () => {
  const varsGradle = read("android/variables.gradle")
  assert.match(varsGradle, /androidxWindowVersion\s*=\s*['"]1\.\d+\.\d+['"]/)

  const appGradle = read("android/app/build.gradle")
  assert.match(appGradle, /androidx\.window:window:\$androidxWindowVersion/)
  assert.match(appGradle, /androidx\.window:window-java:\$androidxWindowVersion/)

  const manifest = read("android/app/src/main/AndroidManifest.xml")
  assert.match(manifest, /android:resizeableActivity="true"/)
  const configMatch = /android:configChanges="([^"]+)"/.exec(manifest)
  assert.ok(configMatch, "MainActivity must declare android:configChanges")
  const tokens = new Set(configMatch[1].split("|"))
  for (const required of ["orientation", "screenSize", "smallestScreenSize", "screenLayout", "density", "fontScale"]) {
    assert.ok(tokens.has(required), `android:configChanges missing "${required}"`)
  }
  assert.match(manifest, /android:launchMode="singleTask"/)
  assert.match(manifest, /android:windowSoftInputMode="adjustResize"/)
  assert.match(manifest, /android\.permission\.POST_PROMOTED_NOTIFICATIONS/)

  const mainAct = read("android/app/src/main/java/com/piremote/app/MainActivity.java")
  assert.match(mainAct, /registerPlugin\(PiWindowMetricsPlugin\.class\)/)
  assert.match(mainAct, /WindowInsetsCompat\.Type\.displayCutout\(\)/)
  assert.match(mainAct, /resetContentChildHeight/)
  assert.match(mainAct, /#111111/)
  assert.match(mainAct, /#F5F6F8/)
  assert.match(mainAct, /notifyWindowMetricsChanged\(\)/)
})

test("PiWindowMetricsPlugin.java uses pure Java WindowInfoTrackerCallbackAdapter with clean teardown", () => {
  const pluginJava = read("android/app/src/main/java/com/piremote/app/PiWindowMetricsPlugin.java")
  const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/
  assert.equal(HAS_CJK.test(pluginJava), false, "PiWindowMetricsPlugin.java must remain pure ASCII/English")
  assert.match(pluginJava, /@CapacitorPlugin\(name = "PiWindowMetrics"\)/)
  assert.match(pluginJava, /WindowInfoTrackerCallbackAdapter/)
  assert.match(pluginJava, /windowMetricsChange/)
  assert.match(pluginJava, /public void getMetrics\(PluginCall call\)/)
  assert.match(pluginJava, /FoldingFeature\.Orientation\.VERTICAL/)
  assert.match(pluginJava, /FoldingFeature\.State\.HALF_OPENED/)
  assert.match(pluginJava, /FoldingFeature\.OcclusionType\.FULL/)
  assert.match(pluginJava, /semDesktopModeEnabled/)
  assert.match(pluginJava, /isInMultiWindowMode\(\)/)
  assert.match(pluginJava, /computeMaximumWindowMetrics/)
  assert.match(pluginJava, /HARDKEYBOARDHIDDEN_NO/)
  assert.match(pluginJava, /WindowInsetsCompat\.Type\.ime\(\)/)
  assert.match(pluginJava, /protected void handleOnStart\(\)/)
  assert.match(pluginJava, /protected void handleOnStop\(\)/)
  assert.match(pluginJava, /protected void handleOnDestroy\(\)/)
  assert.match(pluginJava, /removeWindowLayoutInfoListener/)
  assert.doesNotMatch(pluginJava, /kotlinx\.coroutines/)
})

test("Surface Duo 1/2 dual-pane and foldable tabletop compute zero-overlap hinge spans", () => {
  // Surface Duo 1: 1114x720 with 34px physical vertical hinge at x=540
  const duo1 = {
    width: 1114,
    height: 720,
    keyboardInsetBottom: 0,
    foldingFeatures: [
      {
        bounds: { x: 540, y: 0, width: 34, height: 720 },
        isSeparating: true,
        orientation: "vertical",
        state: "flat",
        occlusionType: "full",
      },
    ],
  }
  assert.equal(resolveFormFactor(duo1), "dual-pane")
  const duo1Seg = dualPaneSegmentsOf(duo1)
  assert.deepEqual(duo1Seg, { leftWidth: 540, hingeWidth: 34, rightWidth: 540 })
  assert.equal(duo1Seg.leftWidth + duo1Seg.hingeWidth + duo1Seg.rightWidth, duo1.width)
  assert.equal(foldCssVarsOf(duo1)["--pi-fold-x"], "540px")
  assert.equal(foldCssVarsOf(duo1)["--pi-fold-w"], "34px")

  // Surface Duo 2: 1184x836 with 12px physical vertical hinge at x=586
  const duo2 = {
    width: 1184,
    height: 836,
    keyboardInsetBottom: 0,
    foldingFeatures: [
      {
        bounds: { x: 586, y: 0, width: 12, height: 836 },
        isSeparating: true,
        orientation: "vertical",
        state: "flat",
        occlusionType: "full",
      },
    ],
  }
  assert.equal(resolveFormFactor(duo2), "dual-pane")
  const duo2Seg = dualPaneSegmentsOf(duo2)
  assert.deepEqual(duo2Seg, { leftWidth: 586, hingeWidth: 12, rightWidth: 586 })
  assert.equal(duo2Seg.leftWidth + duo2Seg.hingeWidth + duo2Seg.rightWidth, duo2.width)

  // Galaxy Z Fold / Pixel Fold tabletop half-opened: 884x1104 with horizontal hinge at y=548, h=8
  const tabletop = {
    width: 884,
    height: 1104,
    keyboardInsetBottom: 0,
    foldingFeatures: [
      {
        bounds: { x: 0, y: 548, width: 884, height: 8 },
        isSeparating: true,
        orientation: "horizontal",
        state: "half-opened",
        occlusionType: "none",
      },
    ],
  }
  assert.equal(resolveFormFactor(tabletop), "tabletop")
  const ttSeg = tabletopSegmentsOf(tabletop)
  assert.deepEqual(ttSeg, { topHeight: 548, hingeHeight: 8, bottomHeight: 548 })
  assert.equal(ttSeg.topHeight + ttSeg.hingeHeight + ttSeg.bottomHeight, tabletop.height)
  assert.equal(foldCssVarsOf(tabletop)["--pi-fold-y"], "548px")
  assert.equal(foldCssVarsOf(tabletop)["--pi-fold-h"], "8px")
})

test("Android Back layering, S Pen swipe suppression, and DeX hardware shortcuts", () => {
  const base = {
    hasPairEntry: false,
    hasMenu: false,
    hasSheet: false,
    hasDialog: false,
    paletteOpen: false,
    hasSearch: false,
    view: "session",
    hasPane: false,
    deviceHub: false,
    phonePage: "list",
    isPhone: false,
  }
  assert.equal(
    resolveAndroidBackAction({ ...base, hasTabletOverlayPane: true, hasTabletOverlaySidebar: true, hasPane: true }),
    "close-overlay-pane",
  )
  assert.equal(
    resolveAndroidBackAction({ ...base, hasTabletOverlaySidebar: true, hasPane: true }),
    "close-overlay-sidebar",
  )
  assert.equal(
    resolveAndroidBackAction({ ...base, view: "settings", hasTabletOverlayPane: true }),
    "close-settings",
  )
  assert.equal(resolveAndroidBackAction(base), "exit")

  // S Pen swipe protection
  assert.equal(shouldSuppressPenSwipe("pen"), true)
  assert.equal(shouldSuppressPenSwipe("touch"), false)
  assert.equal(shouldSuppressPenSwipe("mouse"), false)
  assert.equal(shouldSuppressPenSwipe(undefined), false)
  assert.match(read("ui/src/pi/mobile/SwipeRow.tsx"), /shouldSuppressPenSwipe\(event\.pointerType\)/)

  // Samsung DeX / hardware keyboard shortcuts
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "k" }), "palette")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "N" }), "new-session")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "b" }), "toggle-sidebar")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "\\" }), "toggle-pane")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "1" }), "tab-1")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "4" }), "tab-4")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, key: "." }), "abort")
  assert.equal(resolveDeXShortcut({ key: "Escape" }), "escape")
  assert.equal(resolveDeXShortcut({ ctrlKey: true, altKey: true, key: "k" }), null)
  assert.equal(resolveDeXShortcut({ key: "k" }), null)
})

test("tablet-android.css and TabletTabletopDock honor scoping, hinge clearance, and zero literal colors in TSX", () => {
  const indexCss = read("ui/src/pi/styles/index.css")
  assert.match(indexCss, /@import\s+"\.\.\/tablet\/tablet-android\.css";/)

  const androidCss = read("ui/src/pi/tablet/tablet-android.css")
  assert.match(androidCss, /:root\[data-pi-platform="android"\]/)
  assert.match(androidCss, /grid-template-columns:\s*var\(--pi-fold-x,\s*50%\)\s+var\(--pi-fold-w,\s*0px\)\s+minmax\(0,\s*1fr\)/)
  assert.match(androidCss, /grid-template-rows:\s*var\(--pi-fold-y,\s*50%\)\s+var\(--pi-fold-h,\s*0px\)\s+minmax\(0,\s*1fr\)/)
  assert.match(androidCss, /\[data-pi-dual-hinge\][\s\S]*pointer-events:\s*none/)
  assert.match(androidCss, /\.pi-tabletop-hinge[\s\S]*pointer-events:\s*none/)
  assert.match(androidCss, /data-pi-tablet-pane-pinned="false"/)
  assert.match(androidCss, /data-pi-window-mode="dex"/)

  const dockTsx = read("ui/src/pi/tablet/TabletTabletopDock.tsx")
  assert.doesNotMatch(dockTsx, /#[0-9a-fA-F]{3,8}\b|rgba?\(/)
  assert.match(dockTsx, /data-pi-tabletop-dock/)
  assert.match(dockTsx, /data-pi-tabletop-action="allow"/)
  assert.match(dockTsx, /data-pi-tabletop-action="deny"/)
  assert.match(dockTsx, /TABLETOP_SHELL_KEYS/)

  const piApp = read("ui/src/pi/PiApp.tsx")
  assert.match(piApp, /useFormFactor\(\)/)
  const connected = read("ui/src/pi/PersonalRelay.tsx")
  assert.match(connected, /resolveDeXShortcut/)
  assert.match(connected, /close-overlay-pane/)
  assert.match(connected, /close-overlay-sidebar/)

  // Web-style Surface Duo dual-pane wiring: Left = rail + conversation, Center = blank hinge, Right = Changes/Files/Terminal/Shell pane.
  const piShell = read("ui/src/components/pi/shared/PiShell.tsx")
  assert.match(piShell, /data-pi-dual-pane=""/)
  assert.match(piShell, /data-pi-dual-left=""/)
  assert.match(piShell, /data-pi-dual-hinge=""/)
  assert.ok(piShell.indexOf("data-pi-dual-left") < piShell.indexOf("data-pi-dual-hinge"), "Conversation stays on left plane")
  assert.ok(piShell.indexOf("data-pi-dual-hinge") < piShell.indexOf('className="pi-dual-pane-right'), "Inspector pane stays on right plane")

  const desktopApp = read("ui/src/pi/containers/DesktopApp.tsx")
  assert.match(desktopApp, /dualPane=\{dualPaneMode\}/)
  assert.match(desktopApp, /\(ui\.pane \|\| dualPaneMode\) \? <PaneContainer/)
})
