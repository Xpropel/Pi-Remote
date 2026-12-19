// P3-4 @mention (path reference injection): trigger parsing / candidate filtering / transcript collection /
// P7 B2e (decision 17): removed ComposerCard.tsx wiring test in favor of ComposerContainer (last test); mention.ts behavior tests stay.
// Pure-logic tests for finalized expansion format and hasContent semantics (no browser, no React;
// Node >=22.18 strips TS types when importing .ts sources directly).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  collectTranscriptFiles,
  expandMentionText,
  filterMentionFiles,
  mentionLabel,
  mergeMentionCandidates,
  MENTION_CANDIDATE_MAX,
  noteViewedFile,
  parseMentionTrigger,
  setViewedRoomKey,
  viewedMentionFiles,
} from "../ui/src/chat/composer/mention.ts"
import { deriveComposer } from "../ui/src/chat/composerMachine.ts"

const file = (path) => ({ path, label: mentionLabel(path) })

/* ---------------- parseMentionTrigger ---------------- */

test("mention trigger: leading @ and empty query", () => {
  assert.deepEqual(parseMentionTrigger("@", 1), { start: 0, query: "" })
  assert.deepEqual(parseMentionTrigger("@sr", 3), { start: 0, query: "sr" })
})

test("mention trigger: @ after whitespace or CJK triggers with path characters", () => {
  const text = "open @src/App.tsx"
  assert.deepEqual(parseMentionTrigger(text, text.length), { start: 5, query: "src/App.tsx" })
  const cjk = "\u770b@sr"
  assert.deepEqual(parseMentionTrigger(cjk, cjk.length), { start: 1, query: "sr" })
})

test("mention trigger: email-like (adjacent ASCII) does not trigger; whitespace closes token", () => {
  const mail = "mail a@b.com"
  assert.equal(parseMentionTrigger(mail, mail.length), null)
  const closed = "@a b"
  assert.equal(parseMentionTrigger(closed, closed.length), null)
  assert.equal(parseMentionTrigger("no mention", 10), null)
  assert.equal(parseMentionTrigger("", 0), null)
})

test("mention trigger: caret mid-token inspects only text before caret", () => {
  const text = "@src/App.tsx after"
  assert.deepEqual(parseMentionTrigger(text, 4), { start: 0, query: "src" })
})

/* ---------------- filterMentionFiles ---------------- */

const CANDIDATES = [file("src/App.tsx"), file("docs/apple.md"), file("src/banana.ts")]

test("candidate filtering: empty query returns first N entries in input order", () => {
  assert.deepEqual(filterMentionFiles(CANDIDATES, "").map((f) => f.path), CANDIDATES.map((f) => f.path))
  assert.equal(filterMentionFiles(CANDIDATES, "", 2).length, 2)
})

test("candidate filtering: filename prefix > filename contains > path contains, preserving order within tier", () => {
  assert.deepEqual(
    filterMentionFiles(CANDIDATES, "app").map((f) => f.path),
    ["src/App.tsx", "docs/apple.md"],
  )
  assert.deepEqual(
    filterMentionFiles(CANDIDATES, "src").map((f) => f.path),
    ["src/App.tsx", "src/banana.ts"],
  )
  assert.deepEqual(filterMentionFiles(CANDIDATES, "zzz"), [])
})

/* ---------------- collectTranscriptFiles ---------------- */

function toolBlock(input) {
  return { kind: "tool", id: Math.random().toString(36), name: "read", argsText: "", input, outputText: "", state: "output-available" }
}

test("transcript collection: most-recent-first, deduplicated, file-like path keys only", () => {
  const items = [
    {
      kind: "assistant",
      key: "a1",
      blocks: [toolBlock({ path: "src/App.tsx" }), toolBlock({ pattern: "foo", path: "src" })],
    },
    { kind: "user", key: "u1", blocks: [] },
    {
      kind: "assistant",
      key: "a2",
      blocks: [
        toolBlock({ file_path: "docs/guide.md" }),
        toolBlock({ path: "src/App.tsx" }),
        toolBlock({ path: "https://example.com/x.ts" }),
        toolBlock({ path: "src/*.ts" }),
        toolBlock({ target: "9f8be4d3a2ca" }),
      ],
    },
  ]
  assert.deepEqual(
    collectTranscriptFiles(items).map((f) => f.path),
    ["docs/guide.md", "src/App.tsx"],
  )
})

test("transcript collection: empty when no tool inputs exist", () => {
  assert.deepEqual(collectTranscriptFiles([]), [])
  assert.deepEqual(collectTranscriptFiles([{ kind: "assistant", key: "a", blocks: [{ kind: "text", text: "see src/App.tsx" }] }]), [])
})

/* ---------------- viewed history & merge ---------------- */

test("FileViewer history: most-recent-first, duplicate refreshes order", () => {
  noteViewedFile("x/one.ts")
  noteViewedFile("y/two.ts")
  noteViewedFile("x/one.ts")
  const viewed = viewedMentionFiles()
  assert.deepEqual(viewed.slice(0, 2).map((f) => f.path), ["x/one.ts", "y/two.ts"])
  assert.equal(viewed[0].label, "one.ts")
})

test("candidate merge: first-seen wins, deduplicated by path", () => {
  const merged = mergeMentionCandidates([file("a/x.ts")], [file("a/x.ts"), file("b/y.ts")])
  assert.deepEqual(merged.map((f) => f.path), ["a/x.ts", "b/y.ts"])
})

test("viewed history isolated per session (B-4): files viewed in room A do not leak into room B", () => {
  noteViewedFile("proj-a/only-a.ts", "room-a")
  noteViewedFile("proj-b/only-b.ts", "room-b")
  assert.deepEqual(viewedMentionFiles("room-a").map((f) => f.path), ["proj-a/only-a.ts"])
  assert.deepEqual(viewedMentionFiles("room-b").map((f) => f.path), ["proj-b/only-b.ts"])
  // Unscoped registration uses the ambient room slot (setViewedRoomKey) without spilling into other rooms
  setViewedRoomKey("room-b")
  noteViewedFile("proj-b/second.ts")
  assert.deepEqual(viewedMentionFiles("room-b").map((f) => f.path), ["proj-b/second.ts", "proj-b/only-b.ts"])
  assert.deepEqual(viewedMentionFiles("room-a").map((f) => f.path), ["proj-a/only-a.ts"])
  setViewedRoomKey("")
})

test("candidate pool global cap (B-5): merged sources cap at 20, first-seen wins", () => {
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => file(`${prefix}/${i}.ts`))
  const merged = mergeMentionCandidates(many("va", 15), many("vb", 15))
  assert.equal(merged.length, MENTION_CANDIDATE_MAX)
  assert.equal(MENTION_CANDIDATE_MAX, 20)
  assert.deepEqual(merged.slice(0, 15).map((f) => f.path), many("va", 15).map((f) => f.path))
  assert.deepEqual(merged.slice(15).map((f) => f.path), many("vb", 15).slice(0, 5).map((f) => f.path))
})

/* ---------------- expandMentionText (finalized format) ---------------- */

test("expansion format: blank line after body followed by one @path line per reference", () => {
  assert.equal(expandMentionText("Body", [file("src/App.tsx")]), "Body\n\n@src/App.tsx")
  assert.equal(
    expandMentionText("Body", [file("a/x.ts"), file("b/y.ts")]),
    "Body\n\n@a/x.ts\n@b/y.ts",
  )
})

test("expansion format: empty body outputs only reference lines; no refs returns body as-is", () => {
  assert.equal(expandMentionText("", [file("a/x.ts")]), "@a/x.ts")
  assert.equal(expandMentionText("Body", []), "Body")
  assert.equal(expandMentionText("", []), "")
})

/* ---------------- hasContent semantics (composerMachine) ---------------- */

test("hasContent: mention chip alone with empty body can still be sent", () => {
  const only = deriveComposer({ draft: "", pendingFiles: 1 })
  assert.equal(only.state, "S1")
  assert.equal(only.canSend, true)
})

test("hasContent: clearing mentions falls back to existing behavior", () => {
  const none = deriveComposer({ draft: "", pendingFiles: 0 })
  assert.equal(none.state, "S0")
  assert.equal(none.canSend, false)
  assert.equal(none.blockReason, "empty")
})

test("hasContent: mentions count toward generating/offline routing (S4/S5)", () => {
  assert.equal(deriveComposer({ draft: "", pendingFiles: 2, generating: true }).state, "S4")
  assert.equal(deriveComposer({ draft: "", pendingFiles: 1, online: false }).state, "S5")
})

/* ---------------- wiring checks (source assertions, same style as ui-sync) ---------------- */

test("wiring: useRelay send path expands finalized format and facts include pendingFiles", () => {
  const source = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.ok(source.includes("expandMentionText(text, attachedFiles)"), "sendText should expand mention lines")
  assert.ok(source.includes("pendingFiles: pendingFiles.length"), "composerFacts should include pendingFiles count")
  assert.ok(source.includes("pendingFilesRef.current.length > 0"), "mention-only send should bypass empty-body guard")
})
test("wiring (P7 B2e): ComposerContainer uses mention.ts candidate and label helpers", () => {
  const container = readFileSync(new URL("../ui/src/pi/containers/ComposerContainer.tsx", import.meta.url), "utf8")
  assert.match(container, /import \{ collectTranscriptFiles, mentionLabel, mergeMentionCandidates, viewedMentionFiles \} from "@\/chat\/composer\/mention"/)
})
