/**
 * Area b mock: files edited in session r-s1. useMobileViewport.ts has three versions (v0 original -> v1 first edit -> v2 second edit);
 * edit details.patch, the changes pane summary diff, read output, and file pane content are all derived from these three versions so line numbers and counts stay consistent (§1.9).
 */

export const VIEWPORT_PATH = "ui/src/mobile/useMobileViewport.ts"
export const CONVERSATION_PATH = "ui/src/mobile/MobileConversation.tsx"
export const KEYBOARD_TEST_PATH = "test/mobile-keyboard.test.mjs"

/** v2: after both edits (this is the version shown in the file pane) */
export const VIEWPORT_V2: string[] = [
  `import { useEffect, useRef, useState } from "react"`,
  ``,
  `/** Keyboard detection thresholds, aligned with test/mobile.test.mjs. */`,
  `export const KEYBOARD_MIN_DELTA = 120`,
  `export const KEYBOARD_MAX_RATIO = 0.82`,
  `export const KEYBOARD_CLOSE_DELTA = 48`,
  `export const KEYBOARD_CLOSE_DEBOUNCE_MS = 120`,
  ``,
  `export type MobileViewport = {`,
  `  /** Visual viewport height (visualViewport.height, falling back to innerHeight) */`,
  `  height: number`,
  `  /** Visual viewport top offset relative to the layout viewport (changes on iOS when the keyboard opens) */`,
  `  offsetTop: number`,
  `  keyboardOpen: boolean`,
  `}`,
  ``,
  `function readViewport(): MobileViewport {`,
  `  const vv = window.visualViewport`,
  `  return {`,
  `    height: vv?.height ?? window.innerHeight,`,
  `    offsetTop: vv?.offsetTop ?? 0,`,
  `    keyboardOpen: false,`,
  `  }`,
  `}`,
  ``,
  `export function keyboardLikelyOpen(innerHeight: number, vvHeight: number): boolean {`,
  `  const delta = innerHeight - vvHeight`,
  `  return delta > KEYBOARD_MIN_DELTA && vvHeight / innerHeight < KEYBOARD_MAX_RATIO`,
  `}`,
  ``,
  `export function useMobileViewport(enabled: boolean): MobileViewport {`,
  `  const [state, setState] = useState<MobileViewport>(readViewport)`,
  `  const closeTimer = useRef<number | null>(null)`,
  `  const focused = useRef(false)`,
  ``,
  `  useEffect(() => {`,
  `    if (!enabled) return`,
  `    const vv = window.visualViewport`,
  `    if (!vv) return`,
  ``,
  `    const clearClose = () => {`,
  `      if (closeTimer.current == null) return`,
  `      window.clearTimeout(closeTimer.current)`,
  `      closeTimer.current = null`,
  `    }`,
  ``,
  `    const update = () => {`,
  `      const height = vv.height`,
  `      const offsetTop = vv.offsetTop`,
  `      const delta = window.innerHeight - height`,
  `      if (focused.current && keyboardLikelyOpen(window.innerHeight, height)) {`,
  `        clearClose()`,
  `        setState({ height, offsetTop, keyboardOpen: true })`,
  `        return`,
  `      }`,
  `      // Two-step close: after the height delta settles, wait until offsetTop returns to 0`,
  `      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {`,
  `        clearClose()`,
  `        closeTimer.current = window.setTimeout(() => {`,
  `          closeTimer.current = null`,
  `          setState({ height: vv.height, offsetTop: vv.offsetTop, keyboardOpen: false })`,
  `        }, KEYBOARD_CLOSE_DEBOUNCE_MS)`,
  `        return`,
  `      }`,
  `      // Keep the previous open state during debounce; only update height and offset`,
  `      setState((prev) => ({ ...prev, height, offsetTop }))`,
  `    }`,
  ``,
  `    const onFocusIn = (e: FocusEvent) => {`,
  `      const t = e.target as HTMLElement | null`,
  `      focused.current = !!t && (t.tagName === "TEXTAREA" || t.isContentEditable)`,
  `      update()`,
  `    }`,
  `    const onFocusOut = () => {`,
  `      focused.current = false`,
  `      update()`,
  `    }`,
  ``,
  `    vv.addEventListener("resize", update)`,
  `    vv.addEventListener("scroll", update)`,
  `    document.addEventListener("focusin", onFocusIn)`,
  `    document.addEventListener("focusout", onFocusOut)`,
  `    update()`,
  `    return () => {`,
  `      clearClose()`,
  `      vv.removeEventListener("resize", update)`,
  `      vv.removeEventListener("scroll", update)`,
  `      document.removeEventListener("focusin", onFocusIn)`,
  `      document.removeEventListener("focusout", onFocusOut)`,
  `    }`,
  `  }, [enabled])`,
  ``,
  `  return state`,
  `}`,
]

/** Replace contiguous lines matching `match` in `lines` with `insert`; throw if not found (surfaces bad mock edits immediately) */
function swap(lines: readonly string[], match: readonly string[], insert: readonly string[]): string[] {
  for (let i = 0; i + match.length <= lines.length; i++) {
    if (match.every((l, k) => lines[i + k] === l)) return [...lines.slice(0, i), ...insert, ...lines.slice(i + match.length)]
  }
  throw new Error(`mockFiles: line to replace not found: ${match[0]}`)
}

/** v1: after first edit, before second edit (version read in CONVO_DONE) */
export const VIEWPORT_V1: string[] = (() => {
  let v = swap(
    VIEWPORT_V2,
    [`      // Two-step close: after the height delta settles, wait until offsetTop returns to 0`, `      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {`],
    [`      if (delta < KEYBOARD_CLOSE_DELTA) {`],
  )
  v = swap(
    v,
    [`          setState({ height: vv.height, offsetTop: vv.offsetTop, keyboardOpen: false })`],
    [`          setState({ height, offsetTop, keyboardOpen: false })`],
  )
  v = swap(
    v,
    [`      // Keep the previous open state during debounce; only update height and offset`, `      setState((prev) => ({ ...prev, height, offsetTop }))`],
    [`      setState({ height, offsetTop, keyboardOpen: state.keyboardOpen })`],
  )
  return v
})()

/** v0: before the session started */
export const VIEWPORT_V0: string[] = (() => {
  let v = swap(VIEWPORT_V1, [`  const focused = useRef(false)`], [])
  v = swap(
    v,
    [`      if (focused.current && keyboardLikelyOpen(window.innerHeight, height)) {`],
    [`      if (keyboardLikelyOpen(window.innerHeight, height)) {`],
  )
  v = swap(
    v,
    [
      `    const onFocusIn = (e: FocusEvent) => {`,
      `      const t = e.target as HTMLElement | null`,
      `      focused.current = !!t && (t.tagName === "TEXTAREA" || t.isContentEditable)`,
      `      update()`,
      `    }`,
      `    const onFocusOut = () => {`,
      `      focused.current = false`,
      `      update()`,
      `    }`,
    ],
    [`    const onFocusIn = () => update()`, `    const onFocusOut = () => update()`],
  )
  return v
})()

/** One edit to MobileConversation.tsx (hand-written unified patch; line numbers match real positions in that file) */
export const CONVERSATION_PATCH = [
  `--- a/${CONVERSATION_PATH}`,
  `+++ b/${CONVERSATION_PATH}`,
  `@@ -61,9 +61,10 @@ export function MobileConversation({ room, viewport }: Props) {`,
  `   const dockRef = useRef<HTMLDivElement>(null)`,
  `   const keyboardOpen = viewport.keyboardOpen`,
  ` `,
  "-  const dockStyle = keyboardOpen",
  "-    ? { transform: `translateY(${viewport.offsetTop}px)` }",
  "-    : undefined",
  "+  // Pin to the visual viewport bottom while the keyboard is open; clear transform on close to avoid a stale frame",
  "+  const dockStyle: CSSProperties = keyboardOpen",
  "+    ? { height: viewport.height, transform: `translateY(${viewport.offsetTop}px)` }",
  `+    : { transform: "none" }`,
  ` `,
  `   return (`,
  `     <div className="mobile-conversation" style={{ height: keyboardOpen ? viewport.height : undefined }}>`,
  ``,
].join("\n")

/** New test file created by `write` */
export const KEYBOARD_TEST_CONTENT = [
  `import assert from "node:assert/strict"`,
  `import { test } from "node:test"`,
  `import { KEYBOARD_CLOSE_DELTA, keyboardLikelyOpen } from "../ui/src/mobile/useMobileViewport.ts"`,
  ``,
  `test("keyboard open: delta > 120 and ratio < 0.82", () => {`,
  `  assert.equal(keyboardLikelyOpen(844, 508), true)`,
  `  assert.equal(keyboardLikelyOpen(844, 760), false)`,
  `})`,
  ``,
  `test("close threshold is 48", () => {`,
  `  assert.equal(KEYBOARD_CLOSE_DELTA, 48)`,
  `})`,
  ``,
].join("\n")

/** nginx config (code block in session-archived, 14 lines) */
export const NGINX_CONF = [
  `server {`,
  `    listen 443 ssl;`,
  `    http2 on;`,
  `    server_name billing.internal.example.com;`,
  ``,
  `    ssl_certificate     /etc/nginx/certs/billing.pem;`,
  `    ssl_certificate_key /etc/nginx/certs/billing.key;`,
  `    ssl_protocols TLSv1.2 TLSv1.3;`,
  ``,
  `    gzip on;`,
  `    gzip_types text/css application/json;`,
  `    client_max_body_size 20m;`,
  `    location / { proxy_pass http://127.0.0.1:8080; }`,
  `}`,
].join("\n")
