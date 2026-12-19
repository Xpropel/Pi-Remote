/** b/file-pane: opens ui/src/mobile/useMobileViewport.ts from a FileChip click in the stream (get_file result). */
import { BASE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const TEXT = [
  `import { useEffect, useRef, useState } from "react"`,
  ``,
  `export const KEYBOARD_OPEN_DELTA = 120`,
  `export const KEYBOARD_CLOSE_DELTA = 48`,
  ``,
  `export function keyboardLikelyOpen(full: number, visible: number): boolean {`,
  `  return full - visible > KEYBOARD_OPEN_DELTA && visible / full < 0.82`,
  `}`,
  ``,
  `export function useMobileViewport() {`,
  `  const focused = useRef(false)`,
  `  const [state, setState] = useState({ height: 0, offsetTop: 0, keyboardOpen: false })`,
  `  useEffect(() => {`,
  `    const vv = window.visualViewport`,
  `    if (!vv) return`,
  `    const update = () => {`,
  `      const height = vv.height`,
  `      const offsetTop = vv.offsetTop`,
  `      const delta = window.innerHeight - height`,
  `      // Two-step close: after the height delta settles, wait until offsetTop returns to 0`,
  `      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {`,
  `        setState({ height: vv.height, offsetTop: vv.offsetTop, keyboardOpen: false })`,
  `        return`,
  `      }`,
  `      // Keep the previous open state during debounce; only update height and offset`,
  `      setState((prev) => ({ ...prev, height, offsetTop }))`,
  `    }`,
  `    vv.addEventListener("resize", update)`,
  `    return () => vv.removeEventListener("resize", update)`,
  `  }, [])`,
  `  return state`,
  `}`,
  ``,
].join("\n")

/**
 * get_file response matching the extension's real contract (G10, verified in P5.4 against readFileInRoot in extension/pi-remote-sync.ts):
 * { name, mimeType, size, encoding: "utf8" | "base64", data, truncated }; the extension returns text/plain for .ts files (UI infers language from extension).
 * The path / text fields are not part of the contract and only exist for the existing b/file-pane assertion in test/pi-fixtures.test.mjs (R2/lane-requests/p5-b.md asks p5-code to update and remove them).
 */
export const FILE_RESULT = {
  name: "useMobileViewport.ts",
  mimeType: "text/plain",
  size: new TextEncoder().encode(TEXT).length,
  encoding: "utf8",
  data: TEXT,
  truncated: false,
}

const fixture: PiLiveFixture = {
  id: "file-pane",
  now: MOCK_NOW,
  note: "File body is shorter than replica's VIEWPORT_V2 (key excerpt only); size matches the actual byte length of this text. Response fields match the extension's get_file contract (G10).",
  relay: {
    ...BASE,
    getFile: async () => FILE_RESULT,
  },
}
export default fixture
