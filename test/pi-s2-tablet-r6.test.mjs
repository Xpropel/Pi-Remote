// S2 round 6 - tablet right panel: floating overlay covers at most half the main content (--cw-pi-pane-float-max-w);
// clicking empty content closes it (buttons / links / notice cards excluded; touch waits for click so scrolling doesn't close it);
// Esc closes it (menus / overlays close first; does not register an overlay layer so Cmd shortcuts still work);
// if focus falls to body on close, return focus to the top-bar "Right panel" button. Wiring checked via source.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"

const read = (p) => fs.readFileSync(new URL(`../ui/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")

describe("PiDesktopShell", () => {
  const shell = code(read("src/components/pi/shared/PiShell.tsx"))

  test("width: tablet uses min(pane width, half main content) and notice card right edge follows; desktop unchanged", () => {
    assert.match(
      shell,
      /const paneFloatW = `min\(\$\{paneWidth != null \? `\$\{paneWidth\}px` : "var\(--cw-pi-pane-w\)"\}, var\(--cw-pi-pane-float-max-w\)\)`/,
    )
    assert.match(shell, /style=\{\{ width: tablet \? paneFloatW : \(paneWidth \?\? "var\(--cw-pi-pane-w\)"\) \}\}/)
    assert.match(shell, /style=\{paneOpen && tablet \? \{ right: paneFloatW \} : undefined\}/)
    assert.match(
      read("src/components/pi/shared/pi-theme.css"),
      /--cw-pi-pane-float-max-w: calc\(\(100vw - var\(--cw-pi-tablet-rail-w\)\) \/ 2\);/,
    )
  })

  test("outside click: active only on tablet with pane open and sidebar overlay closed; only main / rail count, excluding controls and notice cards", () => {
    assert.match(shell, /const paneDismissable = paneOpen && tablet && !drawerOpen && onPaneDismiss != null/)
    assert.match(shell, /root\.addEventListener\("pointerdown", onPointerDown, true\)/)
    assert.match(
      shell,
      /if \(!target\?\.closest\("\[data-pi-main\], \[data-pi-sidebar-slot\]"\) \|\| target\.closest\(PANE_DISMISS_SKIP\)\) return/,
    )
    const skip = /const PANE_DISMISS_SKIP =\s*"([^"]+)"/.exec(shell)
    assert.ok(skip, "PANE_DISMISS_SKIP")
    for (const selector of ["[data-pi-notice-slot]", "button", "a[href]", "[role='button']", "[role='link']", "[role='tab']"]) {
      assert.ok(skip[1].split(", ").includes(selector), selector)
    }
  })

  test("touch / pen: wait for click before closing (so scrolling doesn't close); next pointerdown cancels pending tap", () => {
    assert.match(shell, /if \(event\.pointerType === "mouse"\) \{\s*dismissPane\.current\?\.\(\)\s*return\s*\}/)
    assert.match(shell, /root\.addEventListener\("click", pendingTap, \{ capture: true, once: true \}\)/)
    assert.match(shell, /const onPointerDown = \(event: PointerEvent\) => \{\s*dropPendingTap\(\)/)
    assert.match(shell, /return \(\) => \{\s*dropPendingTap\(\)\s*root\.removeEventListener\("pointerdown", onPointerDown, true\)/)
  })
})

describe("DesktopApp", () => {
  const app = code(read("src/pi/containers/DesktopApp.tsx"))

  test("outside click dismiss calls act.setPane(null)", () => {
    assert.match(app, /const closePane = useCallback\(\(\) => act\.setPane\(null\), \[act\]\)/)
    assert.match(app, /onSidebarOverlayClose=\{closeDrawer\}\s+onPaneDismiss=\{closePane\}/)
  })

  test("Esc: closes only while pane floats with no menu / overlay open; does not register overlay layer; runs before shell shortcuts (window)", () => {
    assert.match(app, /const paneFloating = tablet && session && ready && !!ui\.pane/)
    assert.match(app, /const layerOpen = layers\.menuOpen \|\| layers\.overlayOpen/)
    assert.match(app, /if \(!paneFloating \|\| layerOpen\) return/)
    assert.match(
      app,
      /if \(event\.key !== "Escape" \|\| event\.defaultPrevented \|\| event\.isComposing\) return\s*event\.preventDefault\(\)\s*closePane\(\)/,
    )
    assert.match(app, /document\.addEventListener\("keydown", onKeyDown\)/)
    assert.doesNotMatch(app, /usePiLayer\(paneFloating/)
    const shortcuts = code(read("src/pi/hooks/usePiShortcuts.ts"))
    assert.match(shortcuts, /window\.addEventListener\("keydown", onKeyDown\)/)
    assert.match(shortcuts, /if \(event\.defaultPrevented\) return/)
  })

  test("focus fallback to body on close returns focus to the top-bar Right panel button (both product and default top bars carry the attribute)", () => {
    assert.match(
      app,
      /if \(!was \|\| paneFloating \|\| \(document\.activeElement \?\? document\.body\) !== document\.body\) return\s*document\.querySelector<HTMLElement>\("\[data-pi-pane-toggle\]"\)\?\.focus\(\)/,
    )
    assert.match(read("src/pi/containers/SessionInfoContainer.tsx"), /<GhostIconButton\s+data-pi-pane-toggle=""\s+label=\{t\("Right panel"\)\}/)
    assert.match(read("src/components/pi/shared/PiTopBar.tsx"), /<GhostIconButton\s+data-pi-pane-toggle=""\s+label=\{t\("Right panel"\)\}/)
  })
})

test("README: tablet right panel covers at most half the content area and closes on clicking empty space or pressing Esc", () => {
  assert.match(read("README.md"), /the right panel \(changes \/ terminal \/ files\) also floats over the main content without squeezing the conversation column, covering at most half the content area, and closes on clicking empty content area or pressing Esc/)
})
