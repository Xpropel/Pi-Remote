// P4 R4 shared accessibility / resilience infrastructure tests (static scan + pure logic, no browser):
// - Shared error boundary for UI render failures (friendly fallback + reload action + role=alert)
// - reduced-motion / focus-visible shared CSS covering [data-pi-root] subtree
// - v1.4: text inputs use neutral focus border (buttons/links keep shared focus ring)
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const UI = "ui/src"

test("error boundary: PiApp wraps UI tree in PiVariantBoundary with reload recovery", () => {
  const app = read(`${UI}/pi/PersonalRelay.tsx`)
  assert.match(app, /<PiVariantBoundary>\s*<CursorApp \{\.\.\.app\} \/>\s*<\/PiVariantBoundary>/)
  const boundary = read(`${UI}/pi/PiVariantBoundary.tsx`)
  for (const needle of ['role="alert"', 'aria-live="assertive"', "data-pi-variant-error", "window.location.reload()", "getDerivedStateFromError", "componentDidCatch"]) {
    assert.ok(boundary.includes(needle), `error boundary missing ${needle}`)
  }
  // Prints details only in dev; never exposes stack traces in production.
  assert.match(boundary, /import\.meta\.env\?\.DEV/)
  // Must not import the UI tree it wraps so it can still render on failure.
  assert.doesNotMatch(boundary, /from "@\/pi\/variants\/cursor/)
  assert.doesNotMatch(boundary, /from "@\/components|from "@\/chat|from "@\/shell/)
})

test("reduced-motion: shared CSS covers [data-pi-root] subtree (root = PiHeadlessRoot)", () => {
  const css = read(`${UI}/components/pi/shared/pi-theme.css`)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
  const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"))
  assert.match(block, /\[data-pi-root\],\s*\n\s*\[data-pi-root\] \*/)
  assert.match(block, /animation: none !important/)
  assert.match(block, /transition: none !important/)
  assert.match(block, /scroll-behavior: auto !important/)
  // PiRoot renders PiHeadlessRoot which sets data-pi-root.
  assert.match(read(`${UI}/components/pi/shared/PiRoot.tsx`), /<PiHeadlessRoot/)
  assert.match(read(`${UI}/pi/headless/root.tsx`), /"data-pi-root": ""|data-pi-root=""/)
})

test("focus-visible: buttons/links share token ring; text inputs use neutral border", () => {
  const css = read(`${UI}/components/pi/shared/pi-theme.css`)
  assert.match(css, /\[data-pi-root\] :focus-visible/)
  assert.match(css, /var\(--cw-pi-focus-ring\)/)
  assert.match(css, /:root:root\[data-pi-theme\] :focus-visible/)
  // Token defined in theme stylesheet, not hardcoded.
  assert.match(css, /--cw-pi-focus-ring:/)
  // v1.4: text inputs avoid blue ring and use neutral border token for light/dark.
  assert.match(css, /--cw-pi-field-focus-border:/)
  assert.match(css, /:is\(input, textarea, select\):focus-visible/)
  assert.match(css, /:is\(input, textarea, select\):focus-visible[\s\S]{0,80}?outline: none;/)
  assert.match(css, /--cw-pi-field-focus-border: #8b8b91/)
})

test("a11y baseline: error state is keyboard-accessible without mouse", () => {
  const app = read(`${UI}/pi/PersonalRelay.tsx`)
  assert.match(app, /PiVariantBoundary/)
  // Marked with data-pi attribute and autofocused recovery button.
  const boundary = read(`${UI}/pi/PiVariantBoundary.tsx`)
  assert.ok(boundary.includes("data-pi-variant-error"))
  assert.match(boundary, /autoFocus/)
})
