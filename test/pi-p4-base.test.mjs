// P4 foundation (p4-base): pure logic for the layer registry + source checks for interaction-layer contracts (R2/p4-lanes.md).
// Interactive behavior itself (focus entry/exit, Tab trap, Esc layering, inert background, Cmd shortcuts) is verified on #/play by R2/tools/ui-interact.mjs.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createPiLayerStore, PI_LAYERS_EMPTY } from "../ui/src/pi/model/layers.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/")
/** Strip /* *\/ and // comments */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
function walk(dir, pred, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, pred, out)
    else if (pred(p)) out.push(p)
  }
  return out
}
/** Starting at src[at] ("<"), extract the top-level text of a JSX opening tag: replace {...} contents with {} up to the top-level ">". */
function openingTag(src, at) {
  let out = ""
  let depth = 0
  let quote = null
  for (let i = at; i < src.length; i++) {
    const ch = src[i]
    if (depth > 0) {
      if (quote) {
        if (ch === "\\") i++
        else if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch
      else if (ch === "{") depth++
      else if (ch === "}" && --depth === 0) out += "{}"
      continue
    }
    if (ch === "{") {
      depth = 1
      continue
    }
    out += ch
    if (ch === ">") break
  }
  return out
}

describe("layer registry createPiLayerStore", () => {
  test("empty store: both flags false, snapshot reference stable", () => {
    const store = createPiLayerStore()
    assert.equal(store.getSnapshot(), PI_LAYERS_EMPTY)
    assert.deepEqual({ ...store.getSnapshot() }, { menuOpen: false, overlayOpen: false, count: 0 })
    assert.equal(store.getSnapshot(), store.getSnapshot())
    assert.equal(store.closeTop("menu"), false)
  })

  test("register / dispose: separated by kind, repeated dispose is a no-op", () => {
    const store = createPiLayerStore()
    const menu = store.open("menu")
    assert.deepEqual({ ...store.getSnapshot() }, { menuOpen: true, overlayOpen: false, count: 1 })
    const sheet = store.open("overlay")
    assert.deepEqual({ ...store.getSnapshot() }, { menuOpen: true, overlayOpen: true, count: 2 })
    menu.dispose()
    menu.dispose()
    assert.deepEqual({ ...store.getSnapshot() }, { menuOpen: false, overlayOpen: true, count: 1 })
    sheet.dispose()
    assert.equal(store.getSnapshot(), PI_LAYERS_EMPTY)
  })

  test("closeTop closes the most recently opened closable layer of the kind; skips entries without close (closed by Radix)", () => {
    const store = createPiLayerStore()
    const closed = []
    store.open("overlay", () => closed.push("dialog"))
    store.open("menu", () => closed.push("menu-1"))
    store.open("menu") // Radix menu: registered only, not closed here
    store.open("overlay", () => closed.push("sheet"))
    assert.equal(store.closeTop("menu"), true)
    assert.deepEqual(closed, ["menu-1"])
    assert.equal(store.closeTop("overlay"), true)
    assert.deepEqual(closed, ["menu-1", "sheet"])
    // closeTop only invokes close; the widget disposes its entry after closing
    assert.equal(store.getSnapshot().count, 4)
  })

  test("subscribe: notifies only on change and stops after unsubscribe", () => {
    const store = createPiLayerStore()
    let n = 0
    const off = store.subscribe(() => n++)
    const a = store.open("menu")
    const b = store.open("menu") // menuOpen unchanged, count changed
    assert.equal(n, 2)
    const snap = store.getSnapshot()
    a.dispose()
    assert.equal(n, 3)
    assert.notEqual(store.getSnapshot(), snap)
    off()
    b.dispose()
    assert.equal(n, 3)
  })
})

describe("P4 interaction layer contracts (source)", () => {
  test("gallery stage wraps screen in PiStaticProvider; #/play does not (stays interactive)", () => {
    const stage = code(read("ui/src/pi/dev/PiStage.tsx"))
    assert.match(stage, /<PiStaticProvider>\s*<Screen /)
    const play = code(read("ui/src/pi/dev/play/PlayRoute.tsx"))
    assert.doesNotMatch(play, /PiStaticProvider/)
    assert.match(play, /<PiLayerProvider>/)
  })

  test("z-index uses only the five --cw-pi-z-* tiers defined in pi-theme.css (allowlist for local card/row stacking)", () => {
    const css = read("ui/src/components/pi/shared/pi-theme.css")
    const want = { raised: 10, popover: 30, sheet: 40, modal: 50, chrome: 60 }
    for (const [name, value] of Object.entries(want)) assert.match(css, new RegExp(`--cw-pi-z-${name}:\\s*${value};`), name)
    // R2/p4-lanes.md §2: local stacking inside cards / chip rows is allowed (44px expand hit target over fade; chip ring below sibling chips).
    // Register any new local stacking entry here.
    const ALLOW = [
      "ui/src/components/pi/composer/PiFollowUpComposer.tsx: after:-z-10",
      "ui/src/components/pi/conversation/PiProse.tsx: z-[1]",
    ]
    const found = []
    for (const file of walk(path.join(ROOT, "ui/src/components/pi"), (p) => /\.(tsx?|css)$/.test(p))) {
      const src = code(read(rel(file)))
      for (const m of src.matchAll(/(?<![\w-])(?:[\w-]+:)*-?z-(?:\d+|\[\d+\])(?![\w-])/g)) found.push(`${rel(file)}: ${m[0]}`)
      assert.doesNotMatch(src, /\bzIndex\b|\bz-index\s*:\s*-?\d/, `${rel(file)} contains numeric z-index`)
    }
    assert.deepEqual(found.sort(), ALLOW)
    const overlay = code(read("ui/src/components/pi/shared/PiOverlay.tsx"))
    assert.match(overlay, /z-\(--cw-pi-z-modal\)/)
    assert.match(overlay, /z-\(--cw-pi-z-sheet\)/)
  })

  test("PiOverlay = Radix Dialog (modal) + inert background + overlay registration, portal by default; PiDialog uses default, PiSheet skips portal on sheet tier", () => {
    // Slice by original section comments before stripping comments
    const raw = read("ui/src/components/pi/shared/PiOverlay.tsx")
    const part = (from, to) => {
      const i = raw.indexOf(from)
      const j = raw.indexOf(to, i)
      assert.ok(i >= 0 && j > i, `${from} ... ${to}`)
      return code(raw.slice(i, j))
    }
    const overlay = part("export function PiOverlay(", "/* ======================= Phone bottom sheet")
    const dialog = part("function PiDialogInteractive", "/* ======================= Anchored menus")
    const sheet = part("function PiSheetInteractive", "/* ======================= Dialog")
    assert.match(overlay, /portal = true/)
    assert.match(overlay, /<Dialog\.Root open=\{open\} onOpenChange=\{setOpen\}>/)
    assert.match(overlay, /portal \? <Dialog\.Portal>\{node\}<\/Dialog\.Portal> : open && node/)
    assert.match(overlay, /aria-modal="true"/)
    assert.match(overlay, /usePiLayer\(open, "overlay"/)
    assert.match(overlay, /usePiInertOthers\(layer, open\)/)
    assert.match(overlay, /usePiDialogFocus\(open, focus, returnFocus\)/)
    assert.match(dialog, /<PiOverlay\b/)
    assert.doesNotMatch(dialog, /portal=\{false\}/)
    assert.match(sheet, /<PiOverlay\b/)
    assert.match(sheet, /portal=\{false\}/)
    assert.match(sheet, /tier="sheet"/)
    assert.match(sheet, /sheetSlide && "animate-\[pi-sheet-in/)
    assert.match(read("ui/src/components/pi/shared/pi-theme.css"), /@keyframes pi-sheet-in/)
  })

  test("PiStatusLine: countdown stays out of live region (sr-only text updates only on state change; visible text is aria-hidden)", () => {
    const src = read("ui/src/components/pi/shared/PiFeedback.tsx")
    const line = code(src.slice(src.indexOf("export function PiStatusLine"), src.indexOf("/* ======================= Notice Card")))
    assert.match(line, /role="status"/)
    assert.match(line, /className="sr-only"/)
    assert.match(line, /<span aria-hidden className="min-w-0 truncate">\s*\{text\}/)
    assert.doesNotMatch(line, /aria-label=\{/)
    assert.match(line, /if \(leaving && !fadeOut\) return null/)
  })

  test("gallery screens and frames pass static to every interactive overlay widget (props extending PiOverlayControl) and PiTopBar with hoverCardOpen", () => {
    const overlays = new Set()
    for (const file of walk(path.join(ROOT, "ui/src/components/pi"), (p) => p.endsWith(".tsx"))) {
      for (const m of read(rel(file)).matchAll(/export interface (Pi\w+)Props\b([^{]*)\{/g)) if (/\bPiOverlayControl\b/.test(m[2])) overlays.add(m[1])
    }
    assert.ok(["PiSheet", "PiDialog", "PiMenu"].every((n) => overlays.has(n)), [...overlays].join(","))
    const missing = []
    for (const dir of ["ui/src/pi/dev/screens", "ui/src/pi/dev/frames"]) {
      for (const file of walk(path.join(ROOT, dir), (p) => p.endsWith(".tsx"))) {
        const src = code(read(rel(file)))
        for (const m of src.matchAll(/<(Pi\w+)\b/g)) {
          const name = m[1]
          const tag = openingTag(src, m.index)
          const needs = overlays.has(name) || (name === "PiTopBar" && /\shoverCardOpen\b/.test(tag))
          if (needs && !/\sstatic\b/.test(tag)) missing.push(`${rel(file)}: <${name}>`)
        }
      }
    }
    assert.deepEqual(missing, [])
  })

  test('index.html and gallery.html set <html lang="en">', () => {
    for (const f of ["ui/index.html", "ui/gallery.html"]) assert.match(read(f), /<html lang="en">/, f)
  })

  test("shell shortcuts: usePiShellShortcuts builds escState from the registry and Esc levels 1/2 call closeTop", () => {
    const src = code(read("ui/src/pi/hooks/usePiShellShortcuts.ts"))
    assert.match(src, /usePiLayerState\(\)/)
    assert.match(src, /menuOpen: layers\.menuOpen, overlayOpen: layers\.overlayOpen, canStop/)
    assert.match(src, /closeTop\("menu"\)/)
    assert.match(src, /closeTop\("overlay"\)/)
  })
})
