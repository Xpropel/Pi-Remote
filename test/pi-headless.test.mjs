// P2.5 headless infrastructure (visual-less root / viewport / frame) and cursor PiRoot reuse regression.
// Originally in pi-ui-independence.test.mjs; variant independence guards were removed with the Claude / Codex skins, leaving only Cursor UI structural checks.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { PI_SAFE_AREA, PI_KEYBOARD_HEIGHT, PI_STAGE_HEIGHT, piRootGeometry } from "../ui/src/pi/headless/geometry.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const HEADLESS = path.join(ROOT, "ui/src/pi/headless")
/** Strip /* *\/ and // comments (without touching "https://" inside strings) */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), "utf8")

describe("headless: root / viewport / frame", () => {
  const headlessFiles = ["frame.ts", "geometry.ts", "usePiRootGeometry.ts", "root.tsx", "index.ts"]
  const headlessSource = (name) => stripComments(fs.readFileSync(path.join(HEADLESS, name), "utf8"))

  test("headless module files exist and index.ts exports frame / geometry / root", () => {
    for (const name of headlessFiles) assert.ok(fs.existsSync(path.join(HEADLESS, name)), `Missing ui/src/pi/headless/${name}`)
    const index = headlessSource("index.ts")
    for (const part of ["./frame", "./geometry", "./usePiRootGeometry", "./root"]) assert.ok(index.includes(part), `index.ts missing ${part} export`)
  })

  test("headless is visual-less: does not import CSS / cursor components / kit or declare --cw-* tokens", () => {
    for (const name of headlessFiles) {
      const src = headlessSource(name)
      assert.doesNotMatch(src, /from\s+"[^"]+\.css"/, `${name} must not import CSS`)
      assert.doesNotMatch(src, /from\s+"@\/components\/kit/, `${name} must not import kit`)
      assert.doesNotMatch(src, /from\s+"@\/components\/pi\/(?!shared\/viewport|shared\/frame)/, `${name} must not import cursor widgets (except types)`)
      assert.doesNotMatch(src, /--cw-/, `${name} must not contain --cw- tokens`)
    }
  })

  test("piRootGeometry: stage / product geometry and PiFrame match P6.1 PiRoot", () => {
    // Stage 1440x900 (no keyboard)
    const desktopStage = piRootGeometry({ viewport: "desktop" })
    assert.deepEqual(
      [desktopStage.mode, desktopStage.product, desktopStage.phone, desktopStage.keyboardOpen, desktopStage.keyboardH, desktopStage.vvHeight, desktopStage.vvOffsetTop, desktopStage.safeTop],
      ["stage", false, false, false, 0, PI_STAGE_HEIGHT.desktop, 0, PI_SAFE_AREA.desktop.top],
    )
    // Stage 390x844 with keyboard: safe area 47/34, visual viewport = 844 - 336
    const phoneStageKb = piRootGeometry({ viewport: "phone", keyboard: true })
    assert.deepEqual([phoneStageKb.keyboardOpen, phoneStageKb.keyboardH, phoneStageKb.vvHeight, phoneStageKb.safeTop], [true, PI_KEYBOARD_HEIGHT, PI_STAGE_HEIGHT.phone - PI_KEYBOARD_HEIGHT, PI_SAFE_AREA.phone.top])
    // keyboard=true has no effect on desktop layout (keyboard applies only on phone)
    assert.equal(piRootGeometry({ viewport: "desktop", keyboard: true }).keyboardOpen, false)
    // Product mode: phone keyboard open -> root shifts by offsetTop, keyboardH = layout bottom - visual bottom; frame passed to widgets
    const device = { keyboard: true, height: 508, offsetTop: 96, layoutHeight: 844 }
    const product = piRootGeometry({ viewport: "phone", device, safeTop: 47 })
    assert.deepEqual(
      [product.mode, product.product, product.keyboardOpen, product.keyboardH, product.vvHeight, product.vvOffsetTop, product.safeTop],
      ["product", true, true, 844 - 96 - 508, 508, 96, 47],
    )
    assert.deepEqual(product.frame, { mode: "product", keyboardOpen: true, vvHeight: 508, vvOffsetTop: 96, safeTop: 47, keyboardH: 844 - 96 - 508 })
    // Product mode: desktop (keyboard always closed) and phone keyboard closed
    const productDesktop = piRootGeometry({ viewport: "desktop", device: { keyboard: false, height: 900, offsetTop: 0, layoutHeight: 900 }, safeTop: 0 })
    assert.deepEqual([productDesktop.keyboardOpen, productDesktop.keyboardH, productDesktop.vvHeight], [false, 0, 900])
    // Pure function: identical inputs yield identical outputs (no side effects)
    assert.deepEqual(piRootGeometry({ viewport: "phone", keyboard: true }), phoneStageKb)
  })

  test("PiHeadlessRoot: writes <html> data attributes, product fixed/100dvh geometry, safe-area probe, PiFrameContext, data-pi-ui", () => {
    const src = headlessSource("root.tsx")
    // <html> mirror + unmount cleanup
    assert.match(src, /el\.setAttribute\("data-pi-theme", theme\)/)
    assert.match(src, /el\.setAttribute\("data-pi-layout", viewport\)/)
    assert.match(src, /el\.setAttribute\("data-pi-mode", "product"\)/)
    // Product mode fills fixed + 100dvh; when keyboard is open, shift to offsetTop with bottom pinned to layout viewport bottom
    assert.match(src, /position: "fixed"/)
    assert.match(src, /height: "100dvh"/)
    assert.match(src, /geometry\.keyboardOpen \? \{ top: geometry\.vvOffsetTop, bottom: 0, height: "auto" \} : null/)
    // Stage mode absolute inset-0
    assert.match(src, /position: "absolute", top: 0, right: 0, bottom: 0, left: 0/)
    // Safe-area measurement probe does not rely on cursor tokens (measures env directly)
    assert.match(src, /env\(safe-area-inset-top, 0px\)/)
    assert.match(src, /data-pi-safe-probe=""/)
    // data-pi-ui (matched as "cursor" by pi-theme.css product-mode width rules) / data-pi-theme / data-pi-layout / data-pi-mode written on root
    assert.match(src, /data-pi-ui=\{ui\}/)
    assert.match(src, /data-pi-theme=\{theme\}/)
    assert.match(src, /data-pi-layout=\{viewport\}/)
    assert.match(src, /data-pi-mode=\{product \? "product" : undefined\}/)
    assert.match(src, /PiFrameContext\.Provider value=\{geometry\.frame\}/)
    // Visual-less: headless defines no class names and imports no CSS
    assert.doesNotMatch(src, /from\s+"[^"]+\.css"/)
    assert.doesNotMatch(src, /className="[^"]+"/)
  })

  test("cursor PiRoot reuses headless: delegates layout logic with zero DOM/class regressions", () => {
    const piRoot = stripComments(read("ui/src/components/pi/shared/PiRoot.tsx"))
    assert.match(piRoot, /from "@\/pi\/headless"/)
    assert.match(piRoot, /PiHeadlessRoot/)
    assert.match(piRoot, /usePiRootGeometry/)
    // No longer computes geometry, writes <html> attributes, or renders probe itself (all handled by headless)
    for (const gone of ["ResizeObserver", "STAGE_HEIGHT =", "useLayoutEffect", "useRef", "useState", "data-pi-root=", "data-pi-mode="]) {
      assert.ok(!piRoot.includes(gone), `PiRoot still contains extracted logic: ${gone}`)
    }
    // Cursor visual classes / tokens stay unchanged (zero regression): product base, stage adds absolute inset-0
    for (const cls of [
      "overflow-hidden bg-(--cw-bg) text-(length:--cw-text-base) leading-(--cw-leading-base) text-(--cw-text) antialiased",
      "absolute inset-0",
      '"--cw-pi-safe-top"',
      '"--cw-pi-safe-bottom"',
      '"--cw-pi-keyboard-h"',
    ]) {
      assert.ok(piRoot.includes(cls), `PiRoot missing original style / var: ${cls}`)
    }
    // PI_SAFE_AREA / PI_KEYBOARD_HEIGHT remain re-exported from PiRoot (existing imports unchanged)
    assert.match(piRoot, /export \{ PI_KEYBOARD_HEIGHT, PI_SAFE_AREA, PI_STAGE_HEIGHT \} from "@\/pi\/headless\/geometry"/)
  })

  test("components/pi/shared/frame.ts stays legacy entry: re-exports headless frame types / context / usePiFrame and keeps cursor phone dock context", () => {
    const frame = stripComments(read("ui/src/components/pi/shared/frame.ts"))
    assert.match(frame, /export \{ PiFrameContext, usePiFrame \} from "@\/pi\/headless\/frame"/)
    assert.match(frame, /export type \{ PiDeviceFrame, PiFrame \} from "@\/pi\/headless\/frame"/)
    assert.match(frame, /PiDockLayoutContext/)
    assert.match(frame, /usePiDockLayout/)
  })

  test("cursor regression: pi-theme.css root geometry rules stay intact (headless inline styles match as fallback)", () => {
    const css = stripComments(read("ui/src/components/pi/shared/pi-theme.css"))
    assert.match(css, /\[data-pi-root\]\[data-pi-mode="product"\] \{\s*position: fixed;/)
    assert.match(css, /height: 100vh;/)
    assert.match(css, /@supports \(height: 100dvh\)/)
  })
})
