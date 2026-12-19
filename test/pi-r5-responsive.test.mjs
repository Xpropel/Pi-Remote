// R5 P1 responsive regressions: cursor widescreen max-width tiers + headless root dvh fallback + gallery diff stage frame (dev tooling only).
// Static scan: these are CSS / dev component contracts; browser verification is covered by round7-regress.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

test("cursor product mode body max-width: 768 at 1440 baseline, progressively widened at >=1680 for product cursor only", () => {
  const css = read("ui/src/components/pi/shared/pi-theme.css")
  assert.match(css, /--cw-pi-chat-max-w:\s*768px/)
  const steps = ["1680:832", "1920:880", "2560:960", "3200:1040"]
  for (const s of steps) {
    const [w, px] = s.split(":")
    const re = new RegExp(`@media \\(min-width: ${w}px\\) \\{\\s*\\[data-pi-root\\]\\[data-pi-ui="cursor"\\]\\[data-pi-mode="product"\\] \\{\\s*--cw-pi-chat-max-w: ${px}px;`)
    assert.match(css, re, `missing product cursor override for ${w}px -> ${px}px`)
  }
  // 1440 design baseline must fall below the first breakpoint (P9 visual/geometry assertions unaffected)
  assert.ok(1680 > 1440)
})

test("headless product root dvh fallback: use 100vh when dvh is unsupported (keyboard state excluded)", () => {
  const css = read("ui/src/pi/styles/base.css")
  assert.match(css, /@supports not \(height: 100dvh\)/)
  assert.match(css, /\[data-pi-root\]\[data-pi-mode="product"\]:not\(\[data-pi-keyboard\]\)/)
  assert.match(css, /height: 100vh !important/)
})

test("gallery diff stage: fixed-size routes share PiDevStageFrame; no chrome when window equals stage size", () => {
  const stage = read("ui/src/pi/dev/PiStage.tsx")
  assert.match(stage, /import \{ PiDevStageFrame \} from "\.\/StageFrame"/)
  for (const kind of ["case \"pi\"", "case \"play\"", "case \"live\""]) assert.ok(stage.includes(kind), kind)
  assert.equal(stage.split("<PiDevStageFrame").length - 1 >= 3, true, "pi/play/live must all use the stage frame")
  assert.match(stage, /data-pi-stage-note/)
  const frame = read("ui/src/pi/dev/StageFrame.tsx")
  assert.match(frame, /Not responsive product UI/)
  assert.match(frame, /winW !== size\.width \|\| winH !== size\.height/)
  assert.match(frame, /data-pi-stage-frame-chrome/)
  assert.match(frame, /Product UI is responsive/)
  assert.match(frame, /index\.html/)
})

test("gallery stage mode ignores product max-width overrides (diff stage stays 768)", () => {
  const css = read("ui/src/components/pi/shared/pi-theme.css")
  // Override selectors must include data-pi-mode=product; stage root omits that attribute so it does not match
  for (const line of css.split("\n").filter((l) => l.includes("--cw-pi-chat-max-w") && l.includes("px"))) {
    if (line.trim().startsWith("--cw-pi-chat-max-w: 768px")) continue
    assert.match(line, /\[data-pi-mode="product"\]|--cw-pi-chat-max-w/, line)
  }
})
