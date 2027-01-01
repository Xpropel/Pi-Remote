// Inline @ mentions inside the follow-up composer (desk-18: stop stripping words out of sentences)
// and "open queue panel and edit item N directly".
// Pure functions run directly (components/pi/composer/mentionInline.ts); wiring is checked against source.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { statusExtraOf, SETTINGS_SECTIONS } from "../ui/src/components/pi/composer/options.ts"
import { inlineMentionRanges, insertMentionAt, mentionFitsInline, mentionPathsIn } from "../ui/src/components/pi/composer/mentionInline.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
/** Caret is marked with | in the string */
const at = (marked) => ({ draft: marked.replace("|", ""), caret: marked.indexOf("|") })
const show = ({ draft, caret }) => `${draft.slice(0, caret)}|${draft.slice(caret)}`
const pick = (marked, path) => {
  const { draft, caret } = at(marked)
  return show(insertMentionAt(draft, draft.lastIndexOf("@", caret - 1), caret, path))
}

describe("insertMentionAt: inserts mention at caret while keeping the rest of the sentence", () => {
  test("mid-sentence (followed by space): does not double-space, advances caret past existing space", () => {
    assert.equal(pick("check @fo| function", "src/format.js"), "check @src/format.js |function")
  })
  test("adjacent to CJK: inserts one space while keeping every following character", () => {
    assert.equal(pick("\u770b\u770b@fo|\u91cc\u7684\u51fd\u6570", "src/format.js"), "\u770b\u770b@src/format.js |\u91cc\u7684\u51fd\u6570")
  })
  test("end of sentence: adds space and puts caret at end (no longer an @ query, menu closes)", () => {
    assert.equal(pick("update @fo|", "src/format.js"), "update @src/format.js |")
  })
  test("fresh @ (empty query) also works with surrounding text preserved", () => {
    assert.equal(pick("read @| then edit", "README.md"), "read @README.md |then edit")
  })
  test("caret mid-word: replaces contiguous path characters after caret, leaving punctuation and CJK intact", () => {
    assert.equal(pick("@fo|rmat.js\uff0c\u7136\u540e", "src/format.js"), "@src/format.js |\uff0c\u7136\u540e")
    assert.equal(pick("see @fo|.ts here", "src/foo.ts"), "see @src/foo.ts |here")
  })
  test("followed by newline: appends space without jumping to next line", () => {
    assert.equal(pick("@fo|\nline two", "a.ts"), "@a.ts |\nline two")
  })
  test("out-of-range start / caret clamp into draft bounds", () => {
    assert.deepEqual(insertMentionAt("ab", 5, 9, "x.ts"), { draft: "ab@x.ts ", caret: 8 })
  })
})

describe("mentionFitsInline: paths with whitespace stay out of inline text", () => {
  test("accepts regular paths; rejects whitespace and empty strings", () => {
    assert.equal(mentionFitsInline("src/a.ts"), true)
    assert.equal(mentionFitsInline("D:\\pi-e2e\\s4\\format.js"), true)
    assert.equal(mentionFitsInline("my notes.md"), false)
    assert.equal(mentionFitsInline(""), false)
  })
})

describe("inlineMentionRanges: which @ tokens inside text are mentions (for pill highlight layer)", () => {
  const pool = ["src/a.ts", "b.md", "my notes.md"]
  const words = (draft, p = pool) => inlineMentionRanges(draft, p).map((r) => draft.slice(r.start, r.end))
  test("recognizes pooled paths; CJK punctuation counts as a word boundary", () => {
    assert.deepEqual(words("see @src/a.ts and @b.md\u3002"), ["@src/a.ts", "@b.md"])
    assert.deepEqual(words("\u770b\u770b@src/a.ts\u91cc\u7684"), ["@src/a.ts"])
  })
  test("ignores email-like (@ after ASCII letter), prefixes (@src/a.tsx), and paths outside pool", () => {
    assert.deepEqual(words("me@src/a.ts"), [])
    assert.deepEqual(words("@src/a.tsx"), [])
    assert.deepEqual(words("@other.ts"), [])
  })
  test("picks longest matching path at same start; ignores paths containing whitespace", () => {
    assert.deepEqual(words("@src/a.ts ok", ["src/a", "src/a.ts"]), ["@src/a.ts"])
    assert.deepEqual(words("@my notes.md"), [])
  })
  test("no @ or empty pool yields empty array", () => {
    assert.deepEqual(inlineMentionRanges("no mentions here", pool), [])
    assert.deepEqual(inlineMentionRanges("@src/a.ts", []), [])
  })
})

describe("mentionPathsIn: files inside session cwd become relative paths", () => {
  test("Windows: absolute paths under cwd become relative with forward slashes; case, separator, and trailing slash ignored", () => {
    assert.deepEqual(mentionPathsIn(["D:\\pi-e2e\\s4\\src\\format.js"], "D:\\pi-e2e\\s4", "windows"), ["src/format.js"])
    assert.deepEqual(mentionPathsIn(["d:/PI-E2E/s4/README.md"], "D:\\pi-e2e\\s4\\", "windows"), ["README.md"])
  })
  test("outside cwd, relative, cwd itself, and same-prefix sibling dirs stay untouched", () => {
    const cwd = "D:\\pi-e2e\\s4"
    assert.deepEqual(
      mentionPathsIn(["D:\\other\\a.ts", "src\\b.ts", "D:\\pi-e2e\\s4", "D:\\pi-e2e\\s40\\c.ts"], cwd, "windows"),
      ["D:\\other\\a.ts", "src\\b.ts", "D:\\pi-e2e\\s4", "D:\\pi-e2e\\s40\\c.ts"],
    )
  })
  test("keeps first occurrence when normalization produces duplicates", () => {
    assert.deepEqual(mentionPathsIn(["src/a.ts", "D:\\proj\\src\\a.ts", "D:\\proj\\b.ts"], "D:\\proj", "windows"), ["src/a.ts", "b.ts"])
  })
  test("Linux is case-sensitive and treats backslash literally; macOS is case-insensitive", () => {
    assert.deepEqual(mentionPathsIn(["/home/u/proj/src/a.ts", "/home/u/Proj/b.ts"], "/home/u/proj", "linux"), ["src/a.ts", "/home/u/Proj/b.ts"])
    assert.deepEqual(mentionPathsIn(["/Users/u/Proj/a.ts"], "/Users/u/proj/", "macos"), ["a.ts"])
  })
  test("no session cwd returns input as-is", () => {
    assert.deepEqual(mentionPathsIn(["D:\\proj\\a.ts"], "", "windows"), ["D:\\proj\\a.ts"])
    assert.deepEqual(mentionPathsIn(["/a.ts"], null), ["/a.ts"])
  })
  test("wiring: ComposerContainer normalizes candidate pool using active session cwd and device platform", () => {
    const src = code(read("pi/containers/ComposerContainer.tsx"))
    assert.match(src, /const sessionCwd = sessionLazy\?\.cwd \?\? sessionRoom\?\.cwd \?\? ""/)
    assert.match(src, /mentionPathsIn\(mergeMentionCandidates\(collectTranscriptFiles\(items\), viewedMentionFiles\(draftKey\)\)\.map\(\(f\) => f\.path\), sessionCwd, sessionPlatform\)/)
    assert.match(src, /mentionPool=\{mentionPool\}/)
  })
})

describe("wiring: @ menu selection inserts inline; chips are reserved for non-inline paths", () => {
  test("useComposerAssist.select: uses insertMentionAt when mentionFitsInline, otherwise strips query + addMention", () => {
    const src = code(read("components/pi/composer/useComposerAssist.ts"))
    const sel = src.slice(src.indexOf("const select = (index: number) => {"), src.indexOf("const onKeyDown ="))
    assert.match(sel, /if \(mentionFitsInline\(path\)\) \{\s*const next = insertMentionAt\(o\.draft, trigger\.start, o\.caret, path\)\s*o\.setDraft\(next\.draft, next\.caret\)\s*return\s*\}/)
    assert.match(sel, /removeMentionQuery\(o\.draft, trigger\.start, o\.caret\)[\s\S]*o\.addMention\(path\)/)
  })
  test("PiFollowUpComposer: renders aria-hidden pointer-events-none pill layer beneath relative textarea with scroll sync", () => {
    const src = code(read("components/pi/composer/PiFollowUpComposer.tsx"))
    assert.match(src, /inlineMentionRanges\(value, mentionPool \?\? \[\]\)/)
    const layer = src.slice(src.indexOf('data-slot="pi-composer-field"'), src.indexOf("<textarea", src.indexOf('data-slot="pi-composer-field"')))
    assert.match(layer, /aria-hidden/)
    assert.match(layer, /data-slot="pi-composer-mention-pills"/)
    assert.match(layer, /pointer-events-none absolute inset-0 overflow-hidden text-transparent/)
    assert.match(layer, /twoLayer \? "break-words whitespace-pre-wrap" : "py-\[11px\] whitespace-pre"/, "wrap and padding match textarea")
    assert.match(layer, /<mark className=\{MENTION_PILL\}>/)
    assert.match(src, /"relative block w-full min-w-0 resize-none/)
    assert.match(src, /onScroll=\{syncPills\}/)
    assert.match(src, /const MENTION_PILL = "[^"]*bg-\(--cw-link-chip-bg\)[^"]*"/, "pill uses link-chip background token")
  })
})

describe("open queue panel and edit item N directly", () => {
  test("cShared.openQueueEdit: opens queue sheet on phone and queue menu on desktop with arg = item id", () => {
    const src = code(read("pi/containers/cShared.ts"))
    const start = src.indexOf("export function openQueueEdit(")
    const fn = src.slice(start, src.indexOf("\n}\n", start))
    assert.match(fn, /if \(variant === "phone"\) act\.openSheet\(\{ id: C_IDS\.queue, arg: queueId \}\)/)
    assert.match(fn, /else act\.openMenu\(\{ id: C_IDS\.queue, arg: queueId \}\)/)
  })
  test("desktop dock reads ui.menu.arg and phone sheet reads ui.sheet.arg, clearing arg after entering edit", () => {
    const src = code(read("pi/containers/ComposerContainer.tsx"))
    assert.match(src, /useQueueEditRequest\(!phone && menuId === C_IDS\.queue \? ui\.menu\?\.arg : undefined, queue, \(\) => act\.openMenu\(\{ id: C_IDS\.queue \}\)\)/)
    assert.match(src, /useQueueEditRequest\(sheetId === C_IDS\.queue \? ui\.sheet\?\.arg : undefined, queue, \(\) => act\.openSheet\(\{ id: C_IDS\.queue \}\)\)/)
    const hook = src.slice(src.indexOf("function useQueueEditRequest("), src.indexOf("const EMPTY_MENTION_POOL"))
    assert.match(hook, /if \(!arg\) return/)
    assert.match(hook, /if \(q\.editing\?\.id !== arg\) q\.beginEdit\(arg\)\s*drop\(\)/)
    assert.match(hook, /\}, \[arg\]\)/)
    assert.match(src, /const editor = useQueueEditor\(relay\)/)
    assert.match(src, /^\s*\.\.\.editor,$/m, "useQueue exposes editor actions")
    assert.match(code(read("pi/containers/useQueueEditor.ts")), /^\s*beginEdit,$/m, "editor exposes beginEdit")
  })
  test("PiQueuePanel: editor receives focus with caret at end when editing becomes ready", () => {
    const src = code(read("components/pi/composer/PiQueuePanel.tsx"))
    assert.match(src, /const editReadyId = !isStatic && editing\?\.phase === "ready" \? editing\.id : null/)
    assert.match(src, /el\.focus\(\)\s*el\.setSelectionRange\(el\.value\.length, el\.value\.length\)\s*\}, \[editReadyId\]\)/)
    assert.match(src, /<textarea\s+ref=\{editRef\}\s+data-cw-id="pi-queue-edit"/)
  })
})

test("status labels stop after two nonempty entries and preserve supplementary characters", () => {
  const values = [" ", "  ok  ", "🧭".repeat(25)]
  Object.defineProperty(values, 3, { get() { throw new Error("read past visible labels") } })
  assert.deepEqual(statusExtraOf(values), ["ok", "🧭".repeat(23) + "…"])
  assert.deepEqual(statusExtraOf(["🧭".repeat(24)]), ["🧭".repeat(24)])
  assert.deepEqual(statusExtraOf(undefined), [])
})

test("settings navigation retains the full ordered set of localizable sections", () => {
  assert.deepEqual(SETTINGS_SECTIONS.map(row => row.id), [
    "appearance", "conversation", "notify", "devices", "mobile", "usage", "connection", "about",
  ])
  assert.ok(SETTINGS_SECTIONS.every(row => row.label.trim()))
})
