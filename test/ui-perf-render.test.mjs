// UI/perf medium-1 (message-level memo + container derived caches) and 300-item render window math regression.
// Memo runtime behavior is verified in a real browser; here we pin: (1) memo prerequisites (unchanged items keep refs, Sets cached by identity);
// (2) source contracts (PiTranscript memo, TranscriptContainer derived caches).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { piItemsOf } from "../ui/src/pi/model/transcriptView.ts"
import { PI_TRANSCRIPT_WINDOW, showEarlierText, transcriptWindowOf } from "../ui/src/pi/model/transcriptWindow.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip /* *\/ and // comments without touching "https://" inside strings */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

const assistant = (key, text, live) => ({
  kind: "assistant",
  key,
  live,
  blocks: [{ kind: "text", text }],
  stopReason: live ? "pending" : "end",
})
const user = (key, text) => ({ kind: "user", key, text, images: [] })

describe("medium-1: memo prerequisites -- streaming updates only the last item", () => {
  test("piItemsOf: returns same object references for untouched items", () => {
    const base = [user("u1", "First question"), assistant("a1", "Answer one"), user("u2", "Second question"), assistant("a2", "Answer two", true)]
    const first = piItemsOf(base, null)
    assert.equal(first.length, base.length)
    first.forEach((item, i) => assert.equal(item, base[i], "items without patch / observedMs keep reference"))

    // Next streaming frame: only the last item changes reference
    const streamed = [...base.slice(0, -1), assistant("a2", "Answer two, plus one more word", true)]
    const next = piItemsOf(streamed, null)
    for (let i = 0; i < next.length - 1; i += 1) assert.equal(next[i], first[i], `item ${i} must keep reference`)
    assert.notEqual(next[next.length - 1], first[first.length - 1], "last item updates for re-render")
  })

  test("piItemsOf: only thinking blocks matched by observedMs swap reference", () => {
    const thinking = { kind: "assistant", key: "a1", blocks: [{ kind: "thinking", text: "thinking" }, { kind: "text", text: "answer" }] }
    const plain = assistant("a0", "earlier answer")
    const observed = new Map([["a1:0", 1200]])
    const items = piItemsOf([plain, thinking], observed)
    assert.equal(items[0], plain)
    assert.notEqual(items[1], thinking)
    assert.equal(items[1].blocks[0].observedMs, 1200)
    assert.equal(items[1].blocks[1], thinking.blocks[1], "unchanged block keeps reference")
  })
})

describe("medium-1: source contracts (message-level memo + container derived caches)", () => {
  const transcript = code(read("ui/src/components/pi/conversation/PiTranscript.tsx"))
  const container = code(read("ui/src/pi/containers/TranscriptContainer.tsx"))

  test("ItemView is wrapped in memo (shallow prop ref comparison)", () => {
    // Only a stable primitive should scope selection to the current chat.
    // Keep the memoization check independent of destructuring order.
    assert.match(transcript, /const ItemView = memo\(function ItemView\(\{[^}]+\}: ItemViewProps\)/)
    assert.match(transcript, /interface ItemViewProps \{[^}]*scope\?: string\b/)
    assert.match(transcript, /<ItemView\s+key=\{item\.key\}\s+item=\{item\}\s+scope=\{src\.sessionKey\}/)
    assert.match(transcript, /\}\)\n\nfunction isLiveTail/)
  })

  test("open / fold Sets are memoized by expanded / folded identity so clock ticks do not break memo", () => {
    assert.match(transcript, /const open = useMemo\(\(\) => new Set\(expanded\), \[expanded\]\)/)
    assert.match(transcript, /const fold = useMemo\(\(\) => new Set\(folded\), \[folded\]\)/)
    assert.doesNotMatch(transcript, /const open = new Set\(expanded\)/)
  })

  test("expanded / folded defaults are module-level constants (inline = [] defeats memo)", () => {
    assert.match(transcript, /const NO_BLOCK_KEYS: readonly string\[\] = \[\]/)
    assert.match(transcript, /expanded = NO_BLOCK_KEYS/)
    assert.match(transcript, /folded = NO_BLOCK_KEYS/)
    assert.doesNotMatch(transcript, /expanded = \[\]/)
    assert.doesNotMatch(transcript, /folded = \[\]/)
  })

  test("container derives piItems / items via useMemo and stabilizes openImage via useCallback", () => {
    assert.match(container, /const piItems = useMemo\(/)
    assert.match(container, /const source = liveItems\.length > 0 \? liveItems : \(archiveItems \?\? fallbackItems\)/)
    assert.match(container, /useMemo\(\(\) => piItemsOf\(source, observed\), \[source, observed\]\)/)
    assert.match(container, /\[previewId, sessionArchive\]/)
    const relay = code(read("ui/src/relay/useRelay.ts"))
    assert.match(relay, /useMemo\(\(\) => archiveView\(activeArchive\), \[activeArchive\]\)/)
    assert.match(relay, /if \(sessionId === previewSessionId\) return activeArchiveView/)
    assert.match(container, /const items = useMemo\(\(\) => \(outboxItems\.length > 0 \? \[\.\.\.piItems, \.\.\.outboxItems\] : piItems\), \[piItems, outboxItems\]\)/)
    assert.match(container, /const openImage = useCallback<PiOpenImage>\(/)
  })
})

describe("300-item render window: transcriptWindow math", () => {
  test("10,000 items -> mounts 300, hides 9,700, exact label", () => {
    const items = Array.from({ length: 10_000 }, (_, i) => ({ key: `k${i}` }))
    const win = transcriptWindowOf(items, PI_TRANSCRIPT_WINDOW)
    assert.equal(win.visible.length, 300)
    assert.equal(win.hidden, 9700)
    assert.equal(win.nextPage, 300)
    assert.equal(showEarlierText(win.nextPage), "Show 300 earlier messages")
    const page = transcriptWindowOf(items, PI_TRANSCRIPT_WINDOW * 2)
    assert.equal(page.visible.length, 600)
    assert.equal(page.hidden, 9400)
  })
})
