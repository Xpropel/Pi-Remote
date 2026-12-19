import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { piBaseName } from "@/components/pi/shared/format"
import { PiCodeBlock } from "@/components/pi/conversation/PiCodeBlock"
import { PiFilePane } from "@/components/pi/conversation/PiFilePane"
import { PiPaneTabs } from "@/components/pi/conversation/PiPaneTabs"
import { PiRoot, PiStaticProvider } from "@/components/pi/shared"
import type { PiFileResult } from "@/components/pi/shared/types"

/**
 * Underscore dev screen (excluded from 32-screen count and visual diffs): shiki fallback for languages outside kit's tokenizer (PLAN 4.4, D12).
 * python / bash / go fenced code blocks + desktop right pane .py file view ("size · Python", line numbers, highlighting). Shown in both light and dark themes.
 * shiki loads on demand: blocks render as plain text first and upgrade to colored tokens ([data-highlight="shiki"]) once loaded.
 */
export const piScreen: PiScreenMeta = {
  id: "code-langs",
  area: "b",
  title: "Syntax highlighting: shiki languages (dev)",
  themes: ["light", "dark"],
  states: ["shiki loading (plain text)", "Unknown language (plain text)"],
  notes: "PLAN 4.4. All colors use --cw-syntax-* variables (PI_SYNTAX_THEME in highlight.ts), so theme switching never re-highlights. kit's ts / tsx / js / jsx / json / html still use kit's tokenizer (gallery L1 unchanged).",
}

const PY = [
  "import asyncio",
  "from dataclasses import dataclass",
  "",
  "@dataclass",
  "class Viewport:",
  "    height: float",
  "    offset_top: float = 0.0",
  "",
  "async def wait_closed(vv: Viewport, base: float, timeout: float = 0.12) -> bool:",
  '    """Keyboard closed: height returns to baseline and offsetTop returns to 0."""',
  "    delta = base - vv.height",
  "    if delta < 120 and vv.offset_top <= 1:",
  "        return True",
  "    await asyncio.sleep(timeout)  # 120ms debounce",
  "    return False",
].join("\n")

const SH = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  "",
  "# Run mobile-related tests only",
  'PATTERN="${1:-mobile}"',
  "for f in test/*.test.mjs; do",
  '  if grep -q "$PATTERN" "$f"; then',
  '    node --test "$f" || exit 1',
  "  fi",
  "done",
  'echo "done: $PATTERN"',
].join("\n")

const GO = [
  "package viewport",
  "",
  'import "math"',
  "",
  "// CloseDelta returns the height delta while closing; returns +Inf if offsetTop hasn't returned to 0.",
  "func CloseDelta(height, base, offsetTop float64) float64 {",
  "\tif offsetTop > 1 {",
  "\t\treturn math.Inf(1)",
  "\t}",
  "\treturn base - height",
  "}",
  "",
  "type Viewport struct {",
  '\tHeight    float64 `json:"height"`',
  '\tOffsetTop float64 `json:"offsetTop"`',
  "}",
].join("\n")

const PY_FILE: PiFileResult = {
  path: "scripts/mobile/viewport.py",
  size: new TextEncoder().encode(PY + "\n").length,
  // get_file often returns text/plain or text/x-python for .py: language label is inferred from extension (fileLangLabelOf)
  mime: "text/x-python",
  encoding: "utf-8",
  truncated: false,
  text: PY + "\n",
}

/** Render code blocks in interactive mode (PiStaticProvider value=false) so the copy button gets the 44px hit area expansion like production (gallery stage defaults to static) */
function Blocks() {
  return (
    <PiStaticProvider value={false}>
      <BlockList />
    </PiStaticProvider>
  )
}

function BlockList() {
  return (
    <div data-pi-part="code-langs" className="flex flex-col">
      {[
        { label: "python", code: PY },
        { label: "bash", code: SH },
        { label: "go", code: GO },
      ].map((b) => (
        <section key={b.label}>
          <div className="mt-3 text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">{b.label}</div>
          <PiCodeBlock code={b.code} lang={b.label} foldAfter={20} />
        </section>
      ))}
    </div>
  )
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhoneChat roomId="r-s1">
          <div className="px-4 pb-4">
            <Blocks />
          </div>
        </BPhoneChat>
      ) : (
        <BDesktop
          roomId="r-s1"
          pane={
            <>
              <PiPaneTabs active="file" file={{ name: piBaseName(PY_FILE.path), kind: "file" }} />
              <PiFilePane file={PY_FILE} variant="desktop" />
            </>
          }
        >
          <div className="absolute inset-0 overflow-y-auto px-6 pb-6">
            <Blocks />
          </div>
        </BDesktop>
      )}
    </PiRoot>
  )
}
