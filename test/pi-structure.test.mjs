// P3.3 structural checks (plan §4.4, §8.4): statically inspects ui/src source without loading tsx.
// 1. Dev gallery (ui/src/pi/dev/**) may only be imported from inside pi/dev; components and product dirs never mention "pi/dev/" or "MOCK_".
// 2. Literal color values in TSX may only shrink (design §9.3): P3 baseline allowlist counted per file; new files must have 0.
// 3. No --cw-ch5- references in product directories (comments excluded).
// 4. kit does not export Cursor-only components: every export in index.ts points to an existing moved file, no *.catalog.tsx.
// 5. PiSidebar search row has no kbd="⌘K" (⌘K only opens command palette, design §10, D-01).
// 6. pi-theme.css defines --cw-pi-lightbox-bg, --cw-pi-focus-ring, :focus-visible, and prefers-reduced-motion.
// 7. P5 integration: ui/src/pi/** and ui/src/components/pi/** do not import legacy .tsx, @/style/*, or external .css;
//    every .css reachable from index.html and gallery.html entrypoints belongs to the new UI (legacy composer.css disables :focus-visible globally).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SRC = path.join(ROOT, "ui/src")
const DEV = path.join(SRC, "pi/dev")
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/")

function walk(dir, pred, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, pred, out)
    else if (pred(p)) out.push(p)
  }
  return out
}
const isCode = (p) => /\.(ts|tsx)$/.test(p)
/** Strip block and line comments without disturbing strings such as "https://". */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
const inDev = (p) => p === DEV || p.startsWith(DEV + path.sep)

/** Product directories: kit, Pi components, and new entrypoints (excluding dev gallery). */
const PRODUCT_DIRS = ["components/kit", "components/pi", "pi"].map((d) => path.join(SRC, d))
const productFiles = (pred) => PRODUCT_DIRS.flatMap((d) => walk(d, pred)).filter((p) => !inDev(p))

/* ---------- 7: import graph (static + dynamic import, export ... from; skips import type) ---------- */
const NEW_UI_ROOTS = ["pi", "components/pi"].map((d) => path.join(SRC, d))
const NEW_UI_DIRS = ["pi", "components/pi", "components/kit", "lib"].map((d) => path.join(SRC, d))
const isNewUi = (p) => NEW_UI_DIRS.some((d) => p.startsWith(d + path.sep))
const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
const EXTS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
function resolveImport(from, spec) {
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null
  if (!base) return null
  for (const ext of EXTS) {
    const f = base + ext
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return f
  }
  return null
}
function importsOf(file) {
  const src = stripComments(fs.readFileSync(file, "utf8"))
  return [...src.matchAll(IMPORT_RE)].map((m) => {
    const spec = m[1] || m[2]
    return { spec, target: resolveImport(file, spec) }
  })
}
/** Reachable modules (including .css) mapped to their previous hop. */
function reachable(entry) {
  const parent = new Map([[entry, null]])
  const queue = [entry]
  while (queue.length) {
    const file = queue.shift()
    if (!isCode(file)) continue
    for (const { target } of importsOf(file)) {
      if (target && !parent.has(target)) {
        parent.set(target, file)
        queue.push(target)
      }
    }
  }
  return parent
}

describe("pi structure", () => {
  test("pi/dev is imported only from within pi/dev", () => {
    const bad = []
    for (const file of walk(SRC, isCode).filter((p) => !inDev(p))) {
      const src = fs.readFileSync(file, "utf8")
      for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
        const spec = m[1]
        const target = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : null
        if (target && inDev(target)) bad.push(`${rel(file)} → ${spec}`)
      }
    }
    assert.deepEqual(bad, [])
  })

  test('components and product dirs never mention "pi/dev/" or "MOCK_"', () => {
    const bad = productFiles(isCode).filter((p) => /pi\/dev\/|MOCK_/.test(fs.readFileSync(p, "utf8")))
    assert.deepEqual(bad.map(rel), [])
  })

  test("dev gallery mocks and frames are absent from components/pi", () => {
    const pi = path.join(SRC, "components/pi")
    const left = walk(pi, (p) => /(^|\/)(mock[A-Za-z]*\.ts|[ABC]Frames\.tsx|AConversation\.tsx)$/.test(rel(p)))
    assert.deepEqual(left.map(rel), [])
  })

  test("literal colors in TSX may only shrink (P3 baseline allowlist)", () => {
    /** P3.3 (2026-10-24) baseline: file -> count. Lower the limit when removing colors. */
    const ALLOW = {
      "components/kit/stream/ChatColumn.tsx": 1, // bottom fade mask rgb(0 0 0 / 0.15) (alpha only)
      "components/pi/composer/ProviderIcon.tsx": 130, // official vendor brand SVG icon colors
      "components/pi/conversation/PiApprovalCard.tsx": 2,
      "components/pi/conversation/PiLightbox.tsx": 2, // lightbox text does not follow theme (design §2 D15)
      "components/pi/shared/PiSidebar.tsx": 1, // error badge "!" text color #161617 in dark mode (design §4.7)
    }
    const COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(/g
    const over = []
    for (const file of productFiles((p) => p.endsWith(".tsx"))) {
      const key = path.relative(SRC, file).split(path.sep).join("/")
      const n = (stripComments(fs.readFileSync(file, "utf8")).match(COLOR) ?? []).length
      const max = ALLOW[key] ?? 0
      if (n > max) over.push(`${key}: ${n} > ${max}`)
    }
    assert.deepEqual(over, [])
  })

  test("no --cw-ch5- references in product directories (comments excluded)", () => {
    const dirs = ["components/kit", "components/pi", "pi"].map((d) => path.join(SRC, d))
    const files = dirs.flatMap((d) => walk(d, (p) => /\.(ts|tsx|css)$/.test(p)))
    const bad = files.filter((p) => stripComments(fs.readFileSync(p, "utf8")).includes("--cw-ch5-"))
    assert.deepEqual(bad.map(rel), [])
    assert.equal(fs.existsSync(path.join(SRC, "components/kit/sidebar/category-nav.css")), false, "category-nav.css should be deleted (P3.1 c4)")
  })

  test("kit exports only moved components and excludes Cursor-only pieces", () => {
    const kit = path.join(SRC, "components/kit")
    const index = fs.readFileSync(path.join(kit, "index.ts"), "utf8")
    const targets = [...stripComments(index).matchAll(/from\s+"(\.\/[^"]+)"/g)].map((m) => m[1])
    assert.ok(targets.length > 0)
    const missing = targets.filter((t) => ![".ts", ".tsx"].some((ext) => fs.existsSync(path.join(kit, t + ext))))
    assert.deepEqual(missing, [], "every export in index.ts must point to an existing file")
    // Components intentionally left in replica (plan §4.1)
    const CURSOR_ONLY = /\b(SplitPaneLayout|Composer|ComposerSelectorRow|RepoPicker|ActionPillRow|SplitButton|ChangesPaneHeader|PrHeader|PrStatusPill|AccountFooter|AgentRow|RowContextMenu|TurnSummary|VideoCard)\b/
    const exported = targets.filter((t) => CURSOR_ONLY.test(path.basename(t)))
    assert.deepEqual(exported, [])
    assert.deepEqual(walk(kit, (p) => p.endsWith(".catalog.tsx")).map(rel), [])
    assert.equal(fs.existsSync(path.join(kit, "stage")), false)
  })

  test('PiSidebar search row has no kbd="⌘K"', () => {
    const src = fs.readFileSync(path.join(SRC, "components/pi/shared/PiSidebar.tsx"), "utf8")
    assert.doesNotMatch(src, /kbd=\{?["']⌘K["']\}?/)
  })

  test("pi-theme.css defines lightbox background, focus ring, :focus-visible, and reduced-motion", () => {
    const css = fs.readFileSync(path.join(SRC, "components/pi/shared/pi-theme.css"), "utf8")
    for (const needle of ["--cw-pi-lightbox-bg", "--cw-pi-focus-ring", ":focus-visible", "prefers-reduced-motion"]) {
      assert.ok(css.includes(needle), `missing ${needle}`)
    }
  })

  test("new UI directories do not import legacy .tsx, @/style/*, or external .css", () => {
    const bad = []
    for (const file of NEW_UI_ROOTS.flatMap((d) => walk(d, isCode))) {
      for (const { spec, target } of importsOf(file)) {
        if (!target) continue
        const r = rel(target)
        if (r.startsWith("ui/src/style/")) bad.push(`${rel(file)} → ${spec} (@/style/*)`)
        else if (r.endsWith(".tsx") && !isNewUi(target)) bad.push(`${rel(file)} → ${spec} (legacy .tsx)`)
        else if (r.endsWith(".css") && !isNewUi(target)) bad.push(`${rel(file)} → ${spec} (legacy .css)`)
      }
    }
    assert.deepEqual(bad, [])
  })

  test("index.html and gallery.html entrypoints reach only new UI .css files (no legacy composer.css)", () => {
    for (const entry of ["ui/src/pi/main.tsx", "ui/src/pi/dev/main.tsx"]) {
      const parent = reachable(path.join(ROOT, entry))
      const chain = (f) => {
        const out = []
        for (let cur = f; cur; cur = parent.get(cur)) out.unshift(rel(cur))
        return out.join(" → ")
      }
      const css = [...parent.keys()].filter((f) => f.endsWith(".css"))
      assert.ok(css.some((f) => rel(f) === "ui/src/components/pi/shared/pi-theme.css"), `${entry} cannot reach pi-theme.css (resolution bug)`)
      assert.deepEqual(css.filter((f) => !isNewUi(f)).map(chain), [], entry)
    }
  })
})
