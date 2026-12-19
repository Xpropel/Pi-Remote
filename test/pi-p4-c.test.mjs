// P4 lane c (p4-lane-c): pure logic for composer input / command palette (ui/src/pi/model/composerInput.ts) + source checks for lane c interaction contracts.
// Actual interaction behavior (focus, arrows, Enter, Esc layers, tray panels, N10 full-row click) is verified on #/play via R2/tools/ui-interact.mjs.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  activeOptionIndex,
  composerTriggerOf,
  nextOptionIndex,
  paletteCommandDisabled,
  paletteKeysOf,
  paletteMatches,
  removeMentionQuery,
  slashMenuGroups,
  triggerSignature,
  turnEndAnnouncement,
  TURN_DONE_TEXT,
  TURN_ERROR_TEXT,
} from "../ui/src/pi/model/composerInput.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip block and line comments. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
const C = "ui/src/components/pi/composer"

describe("composerTriggerOf: input text -> slash / @ menu", () => {
  test("slash matches only leading / while typing command name (independent of caret)", () => {
    assert.deepEqual(composerTriggerOf("/", 1), { kind: "slash", query: "" })
    assert.deepEqual(composerTriggerOf("/co", 3), { kind: "slash", query: "co" })
    assert.deepEqual(composerTriggerOf("/co", 0), { kind: "slash", query: "co" })
    assert.equal(composerTriggerOf("/compact ", 9), null, "whitespace ends the command name")
    assert.equal(composerTriggerOf("see /tools", 10), null, "mid-line / is plain text")
    assert.equal(composerTriggerOf("/", 1, { slash: false }), null, "does not open without commands list")
  })
  test("@ follows mention.ts rules: unclosed @token before caret, blocked after ASCII letter, capped at 10 mentions", () => {
    assert.deepEqual(composerTriggerOf("check @mob", 10), { kind: "mention", start: 6, query: "mob" })
    assert.deepEqual(composerTriggerOf("@", 1), { kind: "mention", start: 0, query: "" })
    assert.deepEqual(composerTriggerOf("\u770b@ui", 4), { kind: "mention", start: 1, query: "ui" }, "@ after CJK character still triggers")
    assert.equal(composerTriggerOf("a@b.com", 7), null, "email-like text does not trigger")
    assert.equal(composerTriggerOf("@mob x", 6), null, "whitespace ends token")
    assert.equal(composerTriggerOf("@mob", 4, { mentionCount: 10 }), null)
    assert.equal(composerTriggerOf("@mob", 4, { mention: false }), null)
  })
  test("signature: same trigger and query produce the same menu key", () => {
    assert.equal(triggerSignature(null), "")
    assert.equal(triggerSignature({ kind: "slash", query: "co" }), "/co")
    assert.equal(triggerSignature({ kind: "mention", start: 4, query: "mob" }), "@4:mob")
  })
})

describe("slashMenuGroups: grouped browsing when empty; flat prefix match when querying", () => {
  const row = (key) => ({ key, name: `/${key}`, desc: "" })
  const groups = [
    { title: "Common", rows: ["compact", "model", "fork"].map(row) },
    { title: "Built-in", rows: ["thinking", "name", "copy", "clone", "commands", "compact"].map(row) },
    { title: "Local resources", rows: [] },
  ]
  test("empty query keeps groups as-is and drops empty groups", () => {
    assert.deepEqual(
      slashMenuGroups(groups, "").map((g) => [g.title, g.rows.map((r) => r.key)]),
      [
        ["Common", ["compact", "model", "fork"]],
        ["Built-in", ["thinking", "name", "copy", "clone", "commands", "compact"]],
      ],
    )
  })
  test("'co' matches command name prefix (startsWith), flat, deduplicated by key, case-insensitive", () => {
    const out = slashMenuGroups(groups, "CO")
    assert.equal(out.length, 1)
    assert.equal(out[0].title, "")
    assert.deepEqual(out[0].rows.map((r) => r.name), ["/compact", "/copy", "/commands"])
  })
  test("no matches returns [] (menu shows 'Unknown command')", () => {
    assert.deepEqual(slashMenuGroups(groups, "zz"), [])
  })
})

describe("nextOptionIndex / activeOptionIndex: arrow key row selection", () => {
  const en = [true, false, true, true]
  test("skips disabled rows and wraps around", () => {
    assert.equal(nextOptionIndex(en, 0, "ArrowDown"), 2)
    assert.equal(nextOptionIndex(en, 3, "ArrowDown"), 0)
    assert.equal(nextOptionIndex(en, 0, "ArrowUp"), 3)
    assert.equal(nextOptionIndex(en, 2, "ArrowUp"), 0)
  })
  test("Home / End; down from disabled lands on first, up from -1 lands on last; none selectable returns -1", () => {
    assert.equal(nextOptionIndex(en, 2, "Home"), 0)
    assert.equal(nextOptionIndex(en, 0, "End"), 3)
    assert.equal(nextOptionIndex(en, 1, "ArrowDown"), 0)
    assert.equal(nextOptionIndex(en, -1, "ArrowUp"), 3)
    assert.equal(nextOptionIndex([false, false], 0, "ArrowDown"), -1)
    assert.equal(nextOptionIndex([], 0, "ArrowDown"), -1)
  })
  test("activeOptionIndex keeps preferred row if enabled, else picks first enabled row", () => {
    assert.equal(activeOptionIndex(en, 3), 3)
    assert.equal(activeOptionIndex(en, 1), 0)
    assert.equal(activeOptionIndex(en, 9), 0)
    assert.equal(activeOptionIndex([false, true], 0), 1)
    assert.equal(activeOptionIndex([false], 0), -1)
  })
})

test("removeMentionQuery removes '@query' on selection and places caret at @ position", () => {
  assert.deepEqual(removeMentionQuery("check @mob", 6, 10), { draft: "check ", caret: 6 })
  assert.deepEqual(removeMentionQuery("@ui after", 0, 3), { draft: " after", caret: 0 })
  assert.deepEqual(removeMentionQuery("abc", 5, 9), { draft: "abc", caret: 3 }, "clamps out-of-range offsets to text length")
})

describe("command palette", () => {
  test("keycaps come only from PI_SHORTCUT_KEYS: mac splits single glyphs, other splits by +; omitted when unbound", () => {
    assert.deepEqual(paletteKeysOf("new", "mac"), ["⇧", "⌘", "O"])
    assert.deepEqual(paletteKeysOf("sidebar", "mac"), ["⌘", "B"])
    assert.deepEqual(paletteKeysOf("pane", "mac"), ["⌘", "."])
    assert.deepEqual(paletteKeysOf("settings", "mac"), ["⌘", ","])
    assert.deepEqual(paletteKeysOf("new", "other"), ["Ctrl", "Shift", "O"])
    assert.deepEqual(paletteKeysOf("settings", "other"), ["Ctrl", ","])
    assert.equal(paletteKeysOf("compact", "mac"), undefined)
    // Frozen gallery mock keycaps match mac formatting.
    const fixture = read("ui/src/pi/dev/fixtures/gallery/c.ts")
    for (const [key, keys] of [
      ["new", '["⇧", "⌘", "O"]'],
      ["sidebar", '["⌘", "B"]'],
      ["pane", '["⌘", "."]'],
      ["settings", '["⌘", ","]'],
    ]) {
      assert.ok(fixture.includes(`key: "${key}"`) && fixture.includes(`keys: ${keys}`), key)
    }
  })
  test("disables command actions offline while keeping settings / sidebar / right pane enabled", () => {
    for (const k of ["settings", "sidebar", "pane"]) assert.equal(paletteCommandDisabled(k, true), false, k)
    for (const k of ["new", "compact", "usage"]) assert.equal(paletteCommandDisabled(k, true), true, k)
    assert.equal(paletteCommandDisabled("new", false), false)
  })
  test("filtering: empty query keeps all; otherwise case-insensitive substring match on any field", () => {
    assert.equal(paletteMatches("", "New session"), true)
    assert.equal(paletteMatches("  ", "x"), true)
    assert.equal(paletteMatches("settings", "Settings"), true)
    assert.equal(paletteMatches("mac", "refund", "MacBook Pro/pi-remote"), true)
    assert.equal(paletteMatches("gpt", "Claude"), false)
  })
})

test("turnEndAnnouncement announces once at turn end (error / done), clears on start, else null", () => {
  assert.equal(turnEndAnnouncement(null, true), null, "does not announce on initial render")
  assert.equal(turnEndAnnouncement(true, false), TURN_DONE_TEXT)
  assert.equal(turnEndAnnouncement(true, false, true), TURN_ERROR_TEXT)
  assert.equal(TURN_DONE_TEXT, "Turn completed")
  assert.equal(TURN_ERROR_TEXT, "This turn encountered an error")
  assert.equal(turnEndAnnouncement(false, true), "")
  assert.equal(turnEndAnnouncement(true, true), null)
  assert.equal(turnEndAnnouncement(false, false), null)
})

describe("lane c interaction layer contracts (source)", () => {
  test("lane c gallery screens explicitly pass static to every interactive component", () => {
    const dir = path.join(ROOT, "ui/src/pi/dev/screens/c")
    const NEED = /<(PiComposerDock|PiEmptyComposer|PiCommandPalette|PiUsageDialog|PiModelMenu|PiFolderPicker|PiQueuePanel|PiDisplayOptions|PiSettingsPage|PiSheet|PiDialog)\b([^>]*)/g
    const missing = []
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".tsx"))) {
      const src = code(fs.readFileSync(path.join(dir, f), "utf8"))
      for (const m of src.matchAll(NEED)) if (!/(^|\s)static(\s|$|\/)/.test(m[2] + " ")) missing.push(`${f}: <${m[1]}>`)
    }
    assert.deepEqual(missing, [])
  })

  test("z-index: lane c components use --cw-pi-z-* tokens only, never numeric z utilities", () => {
    const bad = []
    for (const f of fs.readdirSync(path.join(ROOT, C)).filter((x) => x.endsWith(".tsx"))) {
      const src = code(read(`${C}/${f}`))
      for (const m of src.matchAll(/(?<![\w-])z-(?:\d+|\[\d+\])(?![\w-])/g)) bad.push(`${f}: ${m[0]}`)
    }
    assert.deepEqual(bad, [])
    assert.match(code(read(`${C}/PiCommandPalette.tsx`)), /z-\(--cw-pi-z-modal\)/)
    assert.match(code(read(`${C}/PiComposerDock.tsx`)), /z-\(--cw-pi-z-popover\)/)
  })

  test("live composer inputs live inside data-slot containers (used by shell Esc layer 3)", () => {
    const follow = code(read(`${C}/PiFollowUpComposer.tsx`))
    assert.match(follow, /<textarea[\s\S]*?data-cw-id="pi-composer-input"/)
    assert.match(follow, /data-slot="pi-follow-up-composer"/)
    assert.match(follow, /enterKeyHint=\{phone \? "enter" : "send"\}/, "phone Enter inserts newline")
    assert.match(follow, /useComposerEnter\(\{/, "desktop Enter / Ctrl+Enter uses shared hook")
    assert.doesNotMatch(follow, /event\.key === "Enter" && plain && !phone/, "no hardcoded desktop Enter send")
    const empty = code(read(`${C}/PiEmptyComposer.tsx`))
    assert.match(empty, /<textarea[\s\S]*?data-cw-id="pi-new-input"/)
    assert.match(empty, /data-slot="pi-empty-composer"/)
    assert.match(read(`${C}/styles.ts`), /text-\[16px\]/, "phone textarea uses 16px to prevent iOS zoom")
  })

  test("round dark button state and label come from composerBlockOf (pi/model/composerButton.ts)", () => {
    const follow = code(read(`${C}/PiFollowUpComposer.tsx`))
    assert.match(follow, /import \{ composerBlockOf, composerButtonLabel \} from "@\/pi\/model\/composerButton"/)
    assert.match(follow, /composerBlockOf\(state, blockedBy \?\? null, hasContent\)/)
    assert.match(follow, /aria-label=\{composerButtonLabel\(btn\)\}/)
    assert.doesNotMatch(follow, /function composerButtonOf|function blockedButtonOf|function composerButtonLabel/)
  })

  test("slash / @ menu wires aria-activedescendant, registers menu layer, and calls preventDefault on handled keys", () => {
    const assist = code(read(`${C}/useComposerAssist.ts`))
    assert.match(assist, /usePiLayer\(open, "menu", dismiss\)/)
    assert.match(assist, /"aria-activedescendant": activeId/)
    assert.match(assist, /event\.key === "Escape" && plain\) \{\s*event\.preventDefault\(\)/)
    const follow = code(read(`${C}/PiFollowUpComposer.tsx`))
    assert.match(follow, /\{\.\.\.assist\.inputAria\}/)
  })

  test("live regions: status reason uses status.live; turn-end announcer is mounted politely when interactive", () => {
    const row = code(read(`${C}/PiComposerStatusRow.tsx`))
    assert.match(row, /role=\{live \? "status" : undefined\}/)
    assert.match(row, /role="status" aria-live="polite" data-slot="pi-composer-turn-live" className="sr-only"/)
    assert.match(code(read(`${C}/PiComposerDock.tsx`)), /\{!isStatic && <PiTurnAnnouncer running=\{!!status\?\.running\} error=\{!!status\?\.turnError\} \/>\}/)
  })

  test("command palette: desktop PiOverlay, phone PiSheet; search input is combobox + aria-activedescendant", () => {
    const pal = code(read(`${C}/PiCommandPalette.tsx`))
    assert.match(pal, /<PiOverlay\b[\s\S]*?label=\{t\("Command palette"\)\}/)
    assert.match(pal, /<PiSheet open=\{open\}/)
    assert.match(pal, /role="combobox"[\s\S]*?aria-activedescendant=\{activeRow\?\.id\}/)
    assert.match(pal, /export interface PiCommandPaletteProps extends PiOverlayControl/)
    // Shell no longer registers the overlay for the palette; PiOverlay manages itself.
    assert.doesNotMatch(code(read("ui/src/pi/dev/play/c.tsx")), /usePiLayer\(/)
  })

  test("model menu keeps explainer card outside option (linked via aria-describedby)", () => {
    const menu = code(read(`${C}/PiModelMenu.tsx`))
    for (const m of menu.matchAll(/<MenuItem\b[\s\S]*?<\/MenuItem>/g)) assert.doesNotMatch(m[0], /pi-model-explainer-anchor/)
    assert.match(menu, /aria-describedby=\{card \? explainerId : undefined\}/)
    assert.match(menu, /aria-describedby=\{card != null \? explainerId : undefined\}/)
  })

  test("N10: settings switch hit target spans the full row without adding relative to the row itself", () => {
    const page = code(read(`${C}/PiSettingsPage.tsx`))
    assert.match(page, /after:absolute after:top-1\/2 after:-right-4 after:-left-\[600px\]/)
    assert.equal((page.match(/className=\{switchFillRow\(variant\)\}/g) ?? []).length, 4)
    assert.match(page, /toggle && "cursor-pointer select-none"/)
    assert.doesNotMatch(page, /toggle && "relative/)
  })
})
