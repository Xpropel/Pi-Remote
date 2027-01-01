// P4 lane b (R2/p4-lanes.md §6 b): pure functions for render window / new-message count, approval card announcements,
// and syntax highlight language labels, plus source contract checks.
// Interactive behavior (stick-to-bottom, lightbox focus, pane switching) is tested on #/play by ui-interact.mjs.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { lastKeyOf, newItemsAfter, PI_TRANSCRIPT_WINDOW, showEarlierText, transcriptWindowOf } from "../ui/src/pi/model/transcriptWindow.ts"
import {
  APPROVAL_ANNOUNCE_IDLE,
  APPROVAL_WARN_MS,
  approvalAnnounceStep,
  approvalQuestionOf,
} from "../ui/src/pi/model/approvalAnnounce.ts"
import { fileLangLabelOf, highlightLabelOf } from "../ui/src/pi/model/highlight.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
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
const items = (n, prefix = "k") => Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}` }))

describe("render window and new-message counter (D01 / D21)", () => {
  // P7 B2h: legacy chat/parts.tsx was removed; pin the value directly instead of comparing against TRANSCRIPT_PAGE
  test("render window page size is 300 (matching former chat/parts.tsx TRANSCRIPT_PAGE)", () => {
    assert.equal(PI_TRANSCRIPT_WINDOW, 300)
  })

  test("fewer than 300 items: mounts all with no hidden tail", () => {
    const list = items(120)
    const w = transcriptWindowOf(list, PI_TRANSCRIPT_WINDOW)
    assert.equal(w.visible, list, "returns the original array reference when unsliced")
    assert.equal(w.hidden, 0)
    assert.equal(w.nextPage, 0)
  })

  test("10,000 items: mounts last 300, 9700 hidden, nextPage 300; short final page uses remainder", () => {
    const list = items(10_000)
    const w = transcriptWindowOf(list, 300)
    assert.equal(w.visible.length, 300)
    assert.equal(w.visible[0].key, "k9700")
    assert.equal(w.visible.at(-1).key, "k9999")
    assert.deepEqual([w.hidden, w.nextPage], [9700, 300])
    const tail = transcriptWindowOf(items(420), 300)
    assert.deepEqual([tail.hidden, tail.nextPage], [120, 120])
    assert.equal(showEarlierText(tail.nextPage), "Show 120 earlier messages")
    const more = transcriptWindowOf(items(420), 600)
    assert.deepEqual([more.visible.length, more.hidden, more.nextPage], [420, 0, 0])
  })

  test("non-positive / fractional limit clamps to 0 / floor", () => {
    assert.equal(transcriptWindowOf(items(5), -3).visible.length, 0)
    assert.equal(transcriptWindowOf(items(5), 2.9).visible.length, 2)
  })

  test("new-message count: counts after saved scroll-up key; ignores streaming updates; 0 if key vanished", () => {
    const before = items(5)
    const mark = lastKeyOf(before)
    assert.equal(mark, "k4")
    assert.equal(newItemsAfter(before, mark), 0)
    assert.equal(newItemsAfter([...before, { key: "n1" }, { key: "n2" }, { key: "n3" }], mark), 3)
    assert.equal(newItemsAfter([...before], mark), 0, "still-growing last item (same key) is not new")
    assert.equal(newItemsAfter(items(3, "other"), mark), 0, "switched session")
    assert.equal(newItemsAfter(before, null), 0, "at bottom")
    assert.equal(lastKeyOf([]), null)
  })
})

describe("approval card announcements (design §4.7)", () => {
  const dialog = { title: "Allow pi to run this command?", message: "npm test -- history-backfill" }
  const q = approvalQuestionOf(dialog)
  const input = (over) => ({ dialogId: "d1", active: true, question: q, remainingMs: 82_000, ...over })

  test("question joins title and message with ', ', skipping blanks", () => {
    assert.equal(q, "Allow pi to run this command?, npm test -- history-backfill")
    assert.equal(approvalQuestionOf({ title: "Continue?" }), "Continue?")
    assert.equal(approvalQuestionOf({ title: " ", message: "" }), "")
  })

  test("announces once on appear; stays referentially identical per tick; warns once at 10s", () => {
    let s = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({}))
    assert.deepEqual(s, { dialogId: "d1", text: `pi is waiting for your answer: ${q}`, warned: false })
    const texts = [s.text]
    for (let ms = 81_000; ms > 0; ms -= 1000) {
      const next = approvalAnnounceStep(s, input({ remainingMs: ms }))
      if (next !== s) texts.push(next.text)
      s = next
    }
    assert.deepEqual(texts, [`pi is waiting for your answer: ${q}`, "10 seconds remaining"])
    assert.equal(s.warned, true)
  })

  test("clock jump into <=10s rounds seconds up (9.6s -> 10s, 7.2s -> 8s)", () => {
    const s0 = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({}))
    assert.equal(approvalAnnounceStep(s0, input({ remainingMs: 9_600 })).text, "10 seconds remaining")
    assert.equal(approvalAnnounceStep(s0, input({ remainingMs: 7_200 })).text, "8 seconds remaining")
    assert.equal(approvalAnnounceStep(s0, input({ remainingMs: APPROVAL_WARN_MS })).text, "10 seconds remaining")
    assert.equal(approvalAnnounceStep(s0, input({ remainingMs: APPROVAL_WARN_MS + 1 })), s0, "10.001s does not warn yet")
  })

  test("card appearing with <10s left combines both sentences into a single announcement", () => {
    const s = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({ remainingMs: 6_500 }))
    assert.deepEqual(s, { dialogId: "d1", text: `pi is waiting for your answer: ${q}. 7 seconds remaining`, warned: true })
    assert.equal(approvalAnnounceStep(s, input({ remainingMs: 5_500 })), s)
  })

  test("no timeout (elapsed wait only): announces appearance once", () => {
    const s = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({ remainingMs: null }))
    assert.equal(s.text, `pi is waiting for your answer: ${q}`)
    assert.equal(approvalAnnounceStep(s, input({ remainingMs: null })), s)
  })

  test("new card resets announcement and 10s warning; inactive receipt stays unchanged", () => {
    let s = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({}))
    s = approvalAnnounceStep(s, input({ remainingMs: 9_000 }))
    assert.equal(s.warned, true)
    const other = approvalAnnounceStep(s, input({ dialogId: "d2", question: "Pick one", remainingMs: 60_000 }))
    assert.deepEqual(other, { dialogId: "d2", text: "pi is waiting for your answer: Pick one", warned: false })
    assert.equal(approvalAnnounceStep(other, input({ dialogId: "d2", active: false, remainingMs: 5_000 })), other)
    assert.equal(approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, input({ active: false })), APPROVAL_ANNOUNCE_IDLE)
  })

  test("PiApprovalCard: role=group + aria-labelledby header, polite sr-only live region, aria-hidden timer, async announcement", () => {
    const src = code(read("ui/src/components/pi/conversation/PiApprovalCard.tsx"))
    assert.match(src, /role="group"\s+aria-labelledby=\{headId\}/)
    assert.match(src, /data-pi-part="approval-live" role="status" aria-live="polite" aria-atomic="true" className="sr-only"/)
    assert.match(src, /<span aria-hidden className=\{cn\("shrink-0 tabular-nums"/)
    assert.match(src, /approvalAnnounceStep\(/)
    assert.match(src, /window\.setTimeout\(\(\) => setSaid\(/)
  })
})

describe("syntax highlight language labels (PLAN 4.4)", () => {
  test("shiki and kit languages have labels; plain maps to Plain text; unknown returns null", () => {
    assert.equal(highlightLabelOf("py"), "Python")
    assert.equal(highlightLabelOf("python"), "Python")
    assert.equal(highlightLabelOf("sh"), "Shell")
    assert.equal(highlightLabelOf("go"), "Go")
    assert.equal(highlightLabelOf("ts"), "TypeScript")
    assert.equal(highlightLabelOf("tsx"), "TypeScript JSX")
    assert.equal(highlightLabelOf("text"), "Plain text")
    assert.equal(highlightLabelOf(""), "Plain text")
    assert.equal(highlightLabelOf("cobol-85"), null)
  })

  test("file view: prefers specific mime, falls back to extension for generic mime, otherwise preserves mime", () => {
    assert.equal(fileLangLabelOf("text/typescript", "ui/src/mobile/useMobileViewport.ts"), "TypeScript")
    assert.equal(fileLangLabelOf("text/x-python", "scripts/viewport.py"), "Python")
    assert.equal(fileLangLabelOf("text/plain", "main.go"), "Go")
    assert.equal(fileLangLabelOf("text/plain", "deploy/push.sh"), "Shell")
    assert.equal(fileLangLabelOf("text/plain", "notes.txt"), "Plain text")
    assert.equal(fileLangLabelOf("text/plain", "Makefile"), "Makefile")
    assert.equal(fileLangLabelOf("application/x-cobol", "a.cbl"), "application/x-cobol")
  })
})

describe("P4 lane b source contracts", () => {
  test("PiLightbox: interactive mode uses PiOverlay (focus=content, no backdrop, no portal) without global listeners; static z uses --cw-pi-z-modal", () => {
    const src = code(read("ui/src/components/pi/conversation/PiLightbox.tsx"))
    assert.doesNotMatch(src, /(document|window)\.addEventListener/)
    assert.match(src, /<PiOverlay\b[\s\S]*?focus="content"[\s\S]*?portal=\{false\}[\s\S]*?backdrop=\{false\}/)
    assert.match(src, /returnFocus=\{returnFocus\}/)
    assert.match(src, /z-\(--cw-pi-z-modal\)/)
    assert.doesNotMatch(src, /\bz-50\b/)
    assert.match(src, /export interface PiLightboxProps extends PiOverlayControl/)
  })

  test("PiTranscript has one observer for content and viewport changes, with no nested phone scroller", () => {
    const hook = code(read("ui/src/pi/hooks/usePiStickToBottom.ts"))
    assert.equal((hook.match(/new ResizeObserver\(/g) ?? []).length, 1)
    assert.match(hook, /\.observe\(content\)/)
    assert.match(hook, /usePiMotion\(\)/)
    assert.match(hook, /scrollBehavior === "auto"/)
    const src = code(read("ui/src/components/pi/conversation/PiTranscript.tsx"))
    assert.match(src, /usePiStickToBottom\(follow\)/)
    assert.match(src, /usePiStatic\(props\.static\)/)
    assert.match(src, /closest<HTMLElement>\(phone \? "\[data-pi-scroller\]" : "\[data-cw-scroller\]"\)/)
    assert.match(src, /const PHONE_ROOT = "flow-root px-4 pt-1 pb-3"/)
    assert.doesNotMatch(src, /overflow-y-(auto|scroll)/)
  })

  test("PiCodeBlock / PiFilePane route via highlightRouteOf with no static shiki import", () => {
    for (const f of ["ui/src/components/pi/conversation/PiCodeBlock.tsx", "ui/src/components/pi/conversation/PiFilePane.tsx", "ui/src/pi/hooks/useHighlightLines.ts"]) {
      const src = code(read(f))
      assert.doesNotMatch(src, /from\s+["']shiki["']/, f)
    }
    assert.match(code(read("ui/src/components/pi/conversation/PiCodeBlock.tsx")), /highlightRouteOf\(lang\)/)
    // 44px copy-button hit area applies only in interactive mode (static matches frozen snapshots pixel-for-pixel)
    assert.match(code(read("ui/src/components/pi/conversation/PiCodeBlock.tsx")), /!isStatic && COPY_HIT_44/)
    assert.match(code(read("ui/src/components/pi/conversation/PiFilePane.tsx")), /highlightLangOfPath\(file\.path\)/)
    assert.match(code(read("ui/src/pi/model/highlight.ts")), /import\("shiki"\)/)
  })

  test("lane b gallery screens: every PiTranscript and PiLightbox explicitly passes static", () => {
    const missing = []
    for (const file of walk(path.join(ROOT, "ui/src/pi/dev/screens/b"), (p) => p.endsWith(".tsx"))) {
      const src = code(fs.readFileSync(file, "utf8"))
      for (const m of src.matchAll(/<(PiTranscript|PiLightbox)\b([^>]*)>/g)) if (!/\sstatic\b/.test(m[2])) missing.push(`${path.relative(ROOT, file)}: <${m[1]}>`)
    }
    assert.deepEqual(missing, [])
  })

  test("stress screens: 10,000 items matches relay/transcript.ts TRANSCRIPT_MAX_ITEMS; dev screens live under underscore dir, area b", () => {
    assert.match(read("ui/src/relay/transcript.ts"), /export const TRANSCRIPT_MAX_ITEMS = 10_000\b/)
    assert.match(read("ui/src/pi/dev/screens/_stress/stressData.ts"), /export const STRESS_ITEMS = 10_000\b/)
    for (const id of ["long-transcript", "code-langs", "approval-countdown"]) {
      const src = read("ui/src/pi/dev/screens/_stress/_catalog.ts")
      const component = read(`ui/src/pi/dev/screens/_stress/${id}.tsx`)
      assert.match(component, /export default function Screen\(/)
      assert.doesNotMatch(component, /export const piScreen/)
      assert.match(src, new RegExp(`id: "${id}",\\s*area: "b"`), id)
    }
  })
})
