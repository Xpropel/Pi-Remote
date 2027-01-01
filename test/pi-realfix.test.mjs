// lane-realfix: regressions from real-model testing (lane-real: F-R4, O-R1, O-R2, O-R3, O-R5; see attach tests for F-R6)
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { isOwnSendAppended, lastKeyOf, newItemsAfter } from "../ui/src/pi/model/transcriptWindow.ts"
import { earlierPage, positionedPage } from "../ui/src/pi/model/readingPage.ts"
import { modelMenuListOf, PI_MODEL_MENU_UNCONFIGURED_MAX } from "../ui/src/pi/model/models.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

describe("O-R1 stick-to-bottom: new message count and own sends", () => {
  test("after optimistic bubble is replaced in place by pi user message (key changes), continue counting from saved index instead of staying 0", () => {
    // When leaving the bottom, the last item was this page's optimistic bubble e3 (index 2)
    const before = [{ key: "u1" }, { key: "a2" }, { key: "e3" }]
    const mark = { key: lastKeyOf(before), at: before.length - 1 }
    // pi's user message arrives: e3 becomes u4, followed by replies a5 and a6
    const after = [{ key: "u1" }, { key: "a2" }, { key: "u4" }, { key: "a5" }, { key: "a6" }]
    assert.equal(newItemsAfter(after, mark.key, mark.at), 2)
    // When the key is still present, count by key as before; fall back to 0 without index (legacy callers)
    assert.equal(newItemsAfter([...before, { key: "a4" }], "e3", 0), 1)
    assert.equal(newItemsAfter(after, "e3"), 0)
    assert.equal(newItemsAfter(after, null, 1), 0)
  })
  test("counts only messages sent from this page (from=local optimistic bubble or outbox card) appended at tail", () => {
    const base = [{ key: "a1", kind: "assistant" }]
    assert.equal(isOwnSendAppended([...base, { key: "e2", kind: "user", from: "local" }], "a1"), true)
    assert.equal(isOwnSendAppended([...base, { key: "outbox-x", kind: "user", from: "remote", outbox: true }], "a1"), true)
    assert.equal(isOwnSendAppended([...base, { key: "r2", kind: "user", from: "remote" }], "a1"), false)
    assert.equal(isOwnSendAppended([...base, { key: "u2", kind: "user" }], "a1"), false)
    assert.equal(isOwnSendAppended([{ key: "e2", kind: "user", from: "local" }], "e2"), false)
    assert.equal(isOwnSendAppended([], null), false)
  })
  test("an older reading window holds remote arrivals and includes the outgoing message when returning to the latest page", () => {
    const history = Array.from({ length: 650 }, (_, i) => ({ key: "m" + i, kind: "user", text: String(i), images: [] }))
    const older = earlierPage(history, positionedPage(history, null))
    const mark = { key: lastKeyOf(history), at: history.length - 1 }
    const remote = [...history, { key: "answer", kind: "assistant", blocks: [] }]
    assert.equal(newItemsAfter(remote, mark.key, mark.at), 1)
    assert.equal(isOwnSendAppended(remote, mark.key), false)
    assert.deepEqual(positionedPage(remote, older).visible, older.visible)
    const sent = [...remote, { key: "echo", kind: "user", from: "local" }]
    assert.equal(isOwnSendAppended(sent, lastKeyOf(remote)), true)
    const latest = positionedPage(sent, null)
    assert.equal(lastKeyOf(latest.visible), "echo")
    assert.equal(latest.newer, 0)
    assert.equal(newItemsAfter([{ key: "new" }], mark.key, mark.at, 889), 240)
    const clipped = positionedPage([{ key: "new", kind: "user", text: "last", images: [] }], older)
    assert.equal(clipped.remoteAhead, true)
    assert.equal(clipped.visible, older.visible)
  })
})

describe("F-R4 model menu: collapse unconfigured, max height, explainer outside scroll container", () => {
  const rows = (configured, unconfigured) => [
    ...Array.from({ length: configured }, (_, i) => ({ key: `s/c${i}`, name: `Step ${i}` })),
    ...Array.from({ length: unconfigured }, (_, i) => ({ key: `x/u${i}`, name: i === 7 ? "Gemini Flash" : `Other ${i}`, unconfigured: true })),
  ]
  const by = (q) => (r) => r.name.toLowerCase().includes(q.trim().toLowerCase())
  test("lists all rows when unconfigured count is at most 5 (gallery c/model-menu unchanged)", () => {
    const r = rows(5, PI_MODEL_MENU_UNCONFIGURED_MAX)
    assert.deepEqual(modelMenuListOf(r, "", by("")), { list: r, hiddenUnconfigured: 0 })
  })
  test("above 5 unconfigured: lists configured only and folds unconfigured (count returned, not rendered as a row)", () => {
    const r = rows(5, 1614)
    const out = modelMenuListOf(r, "", by(""))
    assert.equal(out.list.length, 5)
    assert.ok(out.list.every((m) => !m.unconfigured))
    assert.equal(out.hiddenUnconfigured, 1614)
  })
  test("matching unconfigured models expand during search after configured models", () => {
    const r = [...rows(2, 10)].reverse()
    const out = modelMenuListOf(r, " gemini ", by("gemini"))
    assert.deepEqual(out.list.map((m) => m.key), ["x/u7"])
    assert.equal(out.hiddenUnconfigured, 0)
    const all = modelMenuListOf(r, "e", by("e"))
    const firstUn = all.list.findIndex((m) => m.unconfigured)
    assert.ok(firstUn > 0 && all.list.slice(0, firstUn).every((m) => !m.unconfigured) && all.list.slice(firstUn).every((m) => m.unconfigured))
  })
  test("interactive menu: caps height to Radix available height, scrolls list at max 360px, mounts explainer outside scroll container", () => {
    const src = read("components/pi/composer/PiModelMenu.tsx")
    assert.match(src, /const MENU_MAX_H = "max-h-\(--radix-dropdown-menu-content-available-height\)"/)
    assert.match(src, /const LIST_SCROLL = "relative min-h-0 max-h-\[360px\] overflow-y-auto/)
    const inter = src.slice(src.indexOf("function ModelMenuInteractive("), src.indexOf("const HIDDEN_STYLE"))
    const scroll = inter.indexOf("data-slot=\"pi-model-list-scroll\"")
    const anchor = inter.indexOf("data-slot=\"pi-model-explainer-anchor\"")
    const scrollEnd = inter.indexOf("{activeCard != null && (")
    assert.ok(scroll > 0 && scrollEnd > scroll && anchor > scrollEnd, "explainer must sit after scroll area closes (not clipped by overflow)")
    assert.match(inter, /onScroll=\{explainer\.place\}/)
    assert.match(src, /Math\.min\(Math\.max\(y\(r, 0\.5\), y\(box, 0\)\), y\(box, 1\)\)/, "card vertical position = selected row midpoint clamped to visible scroll box")
  })
})

describe("O-R2 / O-R3 / O-R5 prose layer and changes pane", () => {
  test("O-R2: Pi prose table cells wrap with a min column width inside a horizontal scroll wrapper", () => {
    const src = read("components/pi/conversation/PiProse.tsx")
    const cells = src.slice(src.indexOf("const TABLE ="), src.indexOf("const QUOTE"))
    assert.doesNotMatch(cells, /whitespace-nowrap/)
    assert.match(cells, /const TABLE_CELL_MIN = "min-w-\[7em\]"/)
    assert.match(src, /const TABLE_WRAP = "my-\(--cw-space-2-5\) overflow-x-auto"/)
  })
  test("O-R3: code block copy button sits in header instead of floating over code; horizontal scroll padding is symmetric", () => {
    const src = read("components/pi/conversation/PiCodeBlock.tsx")
    assert.match(src, /const CODE_SCROLL = "overflow-x-auto py-2 px-3/)
    assert.match(src, /className=\{CODE_SCROLL\}/)
    assert.match(src, /data-pi-part="code-head"/)
    assert.doesNotMatch(src, /absolute top-1\.5 right-1\.5/)
  })
  test("O-R5: changes pane 'N unchanged lines' fold bar hides handle and hover darkening; 'Edit N' divider unchanged", () => {
    const src = read("pi/containers/PaneContainer.tsx")
    assert.match(src, /\[&>\[data-slot=unmodified-lines-handle\]\]:hidden/)
    assert.match(src, /\{ kind: "fold", count: row\.count, label: row\.label, className: PANE_FOLD_STATIC \}/)
    assert.match(src, /row\.variant \? \{ kind: "fold", count: row\.count, label: row\.label, variant: row\.variant \}/)
  })
})

test("searching a computer never fans out to rooms or guesses a project from the active one", () => {
  const source = read("relay/useRelay.ts")
  const section = source.slice(source.indexOf("const searchSessionBodies = useCallback("), source.indexOf("const sessionNameForPath"))
  assert.match(section, /library\.searchContent\(request,/)
  assert.doesNotMatch(section, /runDeviceCommand|channel\.command|roomsRef|roomRef/)
  assert.match(read("relay/data/contentSearch.ts"), /query\("sessions\.searchContent"/)
})
