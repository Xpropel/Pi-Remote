// Chapter 4 conversation content P0: group model / time dividers / tool display states / content component source checks.
// Pure Node tests; transcript.ts has no React / DOM dependency and can be imported directly (same as streaming-markdown.test.mjs).
// P7 B2c (decisions 17, 13): legacy conversation components (chat/parts, style/faces, conversation/*.tsx, components/ui markdown/code-block, conversation.css, skin CSS) were removed,
// so tests that only read their source / CSS were removed (75% bubble, 18px radius, time divider line, ToolCard 34px, etc. are design changes); mixed tests only dropped assertions on legacy files.
// Behavioral tests for transcript / diffModel / attachmentModel / messageActionsModel / remoteImage remain unchanged. Visual checks for new components live in L1 / L2, lightbox interaction in ui-interact.
import test from "node:test"
import { readFilePreview } from "../ui/src/relay/data/filePreview.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  DIVIDER_GAP_MS,
  dividerFor,
  emptyTranscript,
  formatDivider,
  groupEndAt,
  groupItems,
  groupStartAt,
  isLiveText,
  isLiveThinking,
  reduceTranscript,
  durationOf,
  toolDisplayState,
} from "../ui/src/relay/transcript.ts"
import {
  buildHunkWordDiffs,
  diffFileFoldsByDefault,
  diffFileLabel,
  ellipsizeDiffPath,
  foldHunkLines,
  isDiffCandidate,
  isUnifiedDiff,
  parseUnifiedDiff,
  wordDiffPair,
} from "../ui/src/conversation/diffModel.ts"
import {
  attachmentEntries,
  attachmentLayout,
  attachmentsAreOnlyNotes,
  imageNote,
  isGifMime,
  lightboxImages,
} from "../ui/src/conversation/attachmentModel.ts"
import {
  assistantMarkdown,
  markdownToPlainText,
  messageActionKinds,
  messageCopyValues,
} from "../ui/src/conversation/messageActionsModel.ts"
import {
  REMOTE_IMAGE_LOAD,
  compressedImageText,
  imageLoadErrorText,
  imagePayloadState,
  loadRemoteImage,
  remoteImageCommandArgs,
  remoteImageRef,
  storeImageLoad,
} from "../ui/src/conversation/remoteImage.ts"
import {
  directorySummary,
  formatElapsed,
  formatTokenCount,
  languageForPath,
  outputLines,
  outputNeedsFold,
  outputScale,
  pathSummary,
  searchHitsOf,
  stderrLineSet,
  toolHeadline,
  toolKind,
  toolResultDigest,
  urlSummary,
} from "../ui/src/conversation/toolDisplay.ts"

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
/** Source checks inspect code only; comments mentioning "no delete/ref" do not count as violations. */
const codeOf = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
const user = (text, timestamp) => ({ kind: "user", key: `u-${text}`, text, images: [], timestamp })
const assistant = (text, timestamp, extra = {}) => ({
  kind: "assistant",
  key: `a-${text}`,
  blocks: [{ kind: "text", text }],
  timestamp,
  ...extra,
})
const tool = (overrides = {}) => ({
  kind: "tool",
  id: "t1",
  name: "bash",
  argsText: "",
  outputText: "",
  state: "input-streaming",
  ...overrides,
})

test("original image cache follows the request order and protects the displayed image", () => {
  const photo = { phase: "ready", src: "x".repeat(6 * 1024 * 1024) }
  let cache = new Map()
  for (const id of ["first", "second", "third"]) cache = storeImageLoad(cache, id, { phase: "loading" })
  cache = storeImageLoad(cache, "third", photo)
  cache = storeImageLoad(cache, "second", photo)
  const original = cache
  // The first request completes last. Keep the newer two unless the
  // first image is on screen. Never mutate the previous render's state.
  assert.deepEqual([...storeImageLoad(cache, "first", photo).keys()], ["second", "third"])
  const pinned = storeImageLoad(cache, "first", photo, "first")
  assert.deepEqual([...pinned.keys()], ["first", "third"])
  assert.equal(original.get("first").phase, "loading")
  cache = storeImageLoad(pinned, "first", { phase: "loading" })
  assert.deepEqual([...cache.keys()], ["third", "first"])
  for (let i = 0; i < 120; i++) cache = storeImageLoad(cache, "miss-" + i, { phase: "error" }, "third")
  assert.equal(cache.size, 64)
  assert.equal(cache.get("third"), photo)
  assert.equal(cache.has("miss-0"), false)
  assert.equal(cache.has("miss-119"), true)
})

test("group model: merges consecutive same-role items; role changes and summary form standalone groups", () => {
  const groups = groupItems([
    user("one", 1),
    user("two", 2),
    assistant("answer", 3),
    { kind: "summary", key: "s1", title: "Reconnected", text: "" },
    { kind: "bash", key: "b1", command: "ls", output: "a", label: "Done" },
    assistant("follow-up", 4),
  ])
  assert.deepEqual(groups.map((group) => group.role), ["user", "assistant", "system", "assistant"])
  assert.deepEqual(groups.map((group) => group.items.length), [2, 1, 1, 2])
  assert.deepEqual(groups[0].items.map((item) => item.text), ["one", "two"])
  assert.equal(groups[3].items[0].kind, "bash", "bash shares a group with adjacent assistant")
})

test("group model: assistant group time span uses first/last timestamp; missing stays undefined", () => {
  const groups = groupItems([user("ask", 1000), assistant("answer", 2000), assistant("extra", 5000)])
  assert.equal(groupStartAt(groups[0]), 1000)
  assert.equal(groupEndAt(groups[0]), 1000)
  assert.equal(groupStartAt(groups[1]), 2000)
  assert.equal(groupEndAt(groups[1]), 5000)
  const bare = groupItems([{ kind: "user", key: "u", text: "no timestamp", images: [] }])
  assert.equal(groupStartAt(bare[0]), undefined)
  assert.equal(groupEndAt(bare[0]), undefined)
})

test("time divider: omits without next; first group is resume; 30-minute / cross-day checks", () => {
  const base = new Date(2026, 9, 22, 9, 0, 0).getTime()
  assert.equal(dividerFor(undefined, undefined), null)
  assert.equal(dividerFor(base, undefined), null)
  assert.equal(dividerFor(undefined, base), "resume")
  assert.equal(dividerFor(base, base + DIVIDER_GAP_MS - 1), null)
  assert.equal(dividerFor(base, base + DIVIDER_GAP_MS), "time")
  assert.equal(dividerFor(base, new Date(2026, 9, 23, 9, 0, 0).getTime()), "day", "cross-day takes priority")
  assert.equal(dividerFor(new Date(2026, 9, 22, 23, 50, 0).getTime(), new Date(2026, 9, 23, 0, 5, 0).getTime()), "day")
})

test("time divider copy: Today / Yesterday / same-year / cross-year, showing only timestamps", () => {
  const now = new Date(2026, 9, 22, 15, 30, 0).getTime()
  assert.equal(formatDivider(new Date(2026, 9, 22, 9, 5, 0).getTime(), now), "Today 09:05")
  assert.equal(formatDivider(new Date(2026, 9, 21, 18, 0, 0).getTime(), now), "Yesterday 18:00")
  assert.equal(formatDivider(new Date(2026, 2, 3, 8, 7, 0).getTime(), now), "3/3 08:07")
  assert.equal(formatDivider(new Date(2025, 11, 31, 23, 59, 0).getTime(), now), "2025-12-31 23:59")
  assert.doesNotMatch(formatDivider(new Date(2026, 9, 22, 9, 5, 0).getTime(), now), /minutes?|hours?|ago/)
})

test("snapshot preserves message timestamp after finalization; TimeDivider has real data", () => {
  const stamp = new Date(2026, 9, 22, 9, 0, 0).getTime()
  const state = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [
      { role: "user", content: "hello", timestamp: stamp },
      { role: "assistant", content: [{ type: "text", text: "here" }], timestamp: stamp + 1000 },
    ],
  })
  assert.equal(state.items[0].timestamp, stamp)
  assert.equal(state.items[1].timestamp, stamp + 1000)
  const groups = groupItems(state.items)
  assert.equal(dividerFor(undefined, groupStartAt(groups[0])), "resume")
})

test("assistant start/end and duration: reads message.timestamp + durationMs only, omits missing, formats as m:ss", () => {
  const stamp = new Date(2026, 9, 22, 9, 0, 0).getTime()
  const state = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [
      { role: "user", content: "hello", timestamp: stamp },
      { role: "assistant", content: [{ type: "text", text: "here" }], timestamp: stamp + 250, durationMs: 5_300 },
    ],
  })
  const item = state.items[1]
  assert.equal(item.kind, "assistant")
  assert.equal(item.startedAt, stamp + 250)
  assert.equal(item.endedAt, stamp + 250 + 5_300)
  assert.equal(item.durationMs, 5_300)
  assert.equal(item.timestamp, stamp + 250)
  assert.equal(formatElapsed(item.durationMs), "0:05", "usage and tool elapsed times share m:ss format")
  assert.equal(formatElapsed(1_000), "0:01")
  assert.equal(formatElapsed(999), "0:01", "sub-second durations round up to 0:01 instead of 0:00")
  assert.equal(formatElapsed(65_000), "1:05")
  assert.equal(formatElapsed(0), "0:00")
  assert.equal(formatElapsed(-1), "0:00")
  assert.equal(formatElapsed(Number.NaN), "0:00")
  assert.equal(durationOf("5300"), undefined, "string duration is not a real numeric field")

  // Historical messages / older relays without durationMs keep start while leaving end and durationMs undefined.
  const legacy = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [{ role: "assistant", content: [{ type: "text", text: "legacy message" }], timestamp: stamp }],
  })
  const oldItem = legacy.items[0]
  assert.equal(oldItem.startedAt, stamp)
  assert.equal(oldItem.endedAt, undefined)
  assert.equal(oldItem.durationMs, undefined)

})

test("tool display states (8 states): existing 4 unchanged; queued/waiting_approval/denied/cancelled map only when present", () => {
  // Existing 4 states must match pre-consolidation behavior exactly.
  assert.equal(toolDisplayState(tool()), "preparing")
  assert.equal(toolDisplayState(tool({ argsText: '{"command":' })), "preparing", "args still streaming: preparing")
  assert.equal(toolDisplayState(tool({ state: "input-available", input: { command: "ls" } })), "running")
  assert.equal(toolDisplayState(tool({ state: "output-available", outputText: "ok" })), "succeeded")
  assert.equal(toolDisplayState(tool({ state: "output-error", errorText: "bad" })), "failed")
  assert.equal(toolDisplayState(tool({ state: "input-available" })), "running", "input-available without input is still running")

  // Future data states map 1:1 to display states without inferring from empty fields.
  assert.equal(toolDisplayState(tool({ state: "queued" })), "queued")
  assert.equal(toolDisplayState(tool({ state: "waiting_approval", input: { command: "rm -rf" } })), "waiting_approval")
  assert.equal(toolDisplayState(tool({ state: "denied", errorText: "User denied" })), "denied")
  assert.equal(toolDisplayState(tool({ state: "cancelled" })), "cancelled")
  assert.equal(toolDisplayState(tool({ state: "unknown-future" })), "preparing", "unknown state falls back to preparing")


})

test("thinking/text live flag only applies to active tail; earlier thinking does not stay lit during later streaming", () => {
  const thinking = { kind: "thinking", text: "think" }
  const text = { kind: "text", text: "answer" }
  const toolBlock = tool({ id: "t", state: "output-available", outputText: "ok" })
  assert.equal(isLiveThinking([thinking], 0, true), true)
  assert.equal(isLiveThinking([thinking, text], 0, true), false, "followed by text: thinking finished")
  assert.equal(isLiveThinking([thinking, toolBlock], 0, true), false, "followed by tool: thinking finished")
  assert.equal(isLiveThinking([text, thinking], 1, false), false)
  assert.equal(isLiveText([text], 0, true), true)
  assert.equal(isLiveText([text, toolBlock], 0, true), false)
  assert.equal(isLiveText([text, { kind: "text", text: "  " }], 0, true), true, "trailing whitespace text does not steal live")
})










// ---------------------------------------------------------------------------
// Chapter 4 P2: DiffView / AttachmentGrid / MessageActions
// ---------------------------------------------------------------------------

const MULTI_FILE_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,4 @@
 import x
-const a = 1
+const a = 2
+const b = 3
 export default a
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-bye
-gone
diff --git a/src/before.ts b/src/after.ts
similarity index 100%
rename from src/before.ts
rename to src/after.ts
diff --git a/assets/logo.png b/assets/logo.png
index 5555555..6666666 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
`

test("Diff parsing: multi-file, added/deleted/renamed/binary, dual line numbers, and add/delete counts", () => {
  const diff = parseUnifiedDiff(MULTI_FILE_DIFF)
  assert.ok(diff, "complete unified diff should parse")
  assert.equal(diff.files.length, 5)
  assert.deepEqual(diff.files.map((file) => file.status), ["modified", "added", "deleted", "renamed", "binary"])
  assert.equal(diff.files[0].oldPath, "src/app.ts")
  assert.equal(diff.files[0].newPath, "src/app.ts")
  assert.equal(diff.files[1].oldPath, null, "added file has /dev/null old path")
  assert.equal(diff.files[2].newPath, null, "deleted file has /dev/null new path")
  assert.equal(diff.files[3].oldPath, "src/before.ts")
  assert.equal(diff.files[3].newPath, "src/after.ts")
  assert.equal(diff.files[3].hunks.length, 0)
  assert.equal(diff.files[4].binary, true)
  assert.equal(diff.additions, 4)
  assert.equal(diff.deletions, 3)
  assert.equal(diff.hunkCount, 3)
  assert.equal(diff.binaryFiles, 1)

  const lines = diff.files[0].hunks[0].lines
  const removed = lines.find((line) => line.kind === "remove")
  const added = lines.filter((line) => line.kind === "add")
  assert.deepEqual({ old: removed.oldLine, next: removed.newLine }, { old: 2, next: null })
  assert.deepEqual(added.map((line) => ({ old: line.oldLine, next: line.newLine })), [
    { old: null, next: 2 },
    { old: null, next: 3 },
  ])
  assert.equal(lines[0].oldLine, 1)
  assert.equal(lines[0].newLine, 1)
  assert.equal(lines.at(-1).oldLine, 3)
  assert.equal(lines.at(-1).newLine, 4)
  assert.equal(diffFileLabel(diff.files[2]), "src/old.ts")
  assert.equal(diffFileLabel(diff.files[3]), "src/after.ts")
})

test("Diff parse failures: plain code, prose, mismatched line counts, and empty diff all return null without guessing", () => {
  assert.equal(parseUnifiedDiff("const value = 1\nconsole.log(value)\n"), null)
  assert.equal(parseUnifiedDiff("Applied changes:\ndiff --git a/a.ts b/a.ts\n"), null, "leading prose is not swallowed as a diff")
  assert.equal(
    parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n only one\n"),
    null,
    "degrades when hunk line count does not match header",
  )
  assert.equal(parseUnifiedDiff("diff --git a/a.ts b/a.ts\nindex 1..2\n"), null, "no actual change facts")
  assert.equal(parseUnifiedDiff("@@ -1 +1 @@\n-x\n+y\n"), null, "missing file header")
  assert.equal(parseUnifiedDiff(""), null)
  assert.equal(isUnifiedDiff("plain code"), false)
  assert.equal(isUnifiedDiff(MULTI_FILE_DIFF), true)
  assert.equal(isDiffCandidate("const value = 1"), false)
  assert.equal(isDiffCandidate("\n\ndiff --git a/a b/a"), true)
  assert.equal(isDiffCandidate("--- a/a"), true)
  assert.ok(parseUnifiedDiff(MULTI_FILE_DIFF.replace(/\n/g, "\r\n")), "CRLF diff parses too")

  const noNewline = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
  ].join("\n")
  const parsed = parseUnifiedDiff(noNewline)
  assert.ok(parsed)
  assert.equal(parsed.files[0].hunks[0].lines.length, 2)
})

test("Diff context folding: runs longer than 2x context become expandable gaps", () => {
  const lines = []
  for (let index = 1; index <= 12; index += 1) {
    lines.push({ kind: "context", text: `ctx-${index}`, oldLine: index, newLine: index })
  }
  lines.push({ kind: "add", text: "new", oldLine: null, newLine: 13 })
  for (let index = 13; index <= 24; index += 1) {
    lines.push({ kind: "context", text: `ctx-${index}`, oldLine: index, newLine: index + 1 })
  }
  const rows = foldHunkLines(lines, 3)
  const gaps = rows.filter((row) => row.kind === "gap")
  assert.equal(gaps.length, 2)
  assert.deepEqual(gaps.map((gap) => gap.count), [6, 6])
  assert.equal(gaps.reduce((total, gap) => total + gap.hidden.length, 0), 12, "hidden context can expand in place")
  assert.equal(rows.filter((row) => row.kind === "line").length, 13)
  assert.equal(foldHunkLines(lines, 7).filter((row) => row.kind === "gap").length, 0, "larger context shows everything")
})

test("Diff file header: middle path ellipsis, default fold threshold, and deleted files collapsed by default", () => {
  assert.equal(ellipsizeDiffPath("src/app.ts"), "src/app.ts")
  assert.equal(ellipsizeDiffPath("src/features/chat/components/App.tsx"), "src/…/components/App.tsx")
  const deleted = { oldPath: "src/old.ts", newPath: null, binary: false, hunks: [], additions: 0, deletions: 3 }
  assert.equal(diffFileFoldsByDefault(deleted, 0, 1), true)
  const huge = { oldPath: "src/a.ts", newPath: "src/a.ts", binary: false, hunks: [], additions: 150, deletions: 51 }
  assert.equal(diffFileFoldsByDefault(huge, 0, 1), true)
  const small = { oldPath: "src/a.ts", newPath: "src/a.ts", binary: false, hunks: [], additions: 3, deletions: 1 }
  assert.equal(diffFileFoldsByDefault(small, 0, 1), false)
  assert.equal(diffFileFoldsByDefault(small, 5, 6), true, "6th file onward folds by default")
  assert.equal(diffFileFoldsByDefault({ ...small, binary: true }, 0, 1), false, "binary file header does not fold")
})

test("attachment layout: 1 single / 2-4 two-column / 5+ hero span; placeholder copy and GIF detection", () => {
  assert.equal(attachmentLayout(1), "single")
  assert.equal(attachmentLayout(2), "grid")
  assert.equal(attachmentLayout(4), "grid")
  assert.equal(attachmentLayout(5), "hero")
  assert.equal(attachmentLayout(9), "hero")

  const image = { data: "QUJD", mimeType: "image/png" }
  const gif = { data: "R0lGOD", mimeType: "image/gif" }
  const huge = { data: "", mimeType: "image/jpeg", omitted: true, bytes: 1_258_291 }
  const missing = { data: "", mimeType: "image/png" }
  const entries = attachmentEntries([image, gif, huge, missing])
  assert.equal(entries[0].kind, "image")
  assert.match(entries[0].src, /^data:image\/png;base64,/)
  assert.equal(entries[1].gif, true)
  assert.equal(isGifMime("IMAGE/GIF"), true)
  assert.equal(entries[2].kind, "omitted")
  assert.match(entries[2].note, /Image too large; not transferred \(1\.2 MB\), please check on the local device/)
  assert.equal(entries[3].kind, "omitted")
  assert.equal(entries[3].note, "Image not transferred")
  assert.equal(imageNote(huge), "Image too large; not transferred (1.2 MB), please check on the local device")
  assert.equal(attachmentsAreOnlyNotes(entries), false)
  assert.equal(attachmentsAreOnlyNotes([{ kind: "omitted", key: "a", note: "Image not transferred", mimeType: "image/png" }]), true)
  assert.equal(lightboxImages(entries).length, 2, "placeholder entries cannot enter Lightbox paging")
})

test("on-demand fetch: forwards entryId+blockIndex to get_image; replaces data URL on success, explains failure/compression", async () => {
  const ref = { entryId: "e1", blockIndex: 2 }
  assert.deepEqual(remoteImageCommandArgs(ref), { entryId: "e1", blockIndex: 2 })
  assert.deepEqual(remoteImageRef({ entryId: " e1 ", blockIndex: "2" }), ref, "trims entryId and coerces numeric string")

  const seen = []
  const ready = await loadRemoteImage(ref, async (lookup) => {
    seen.push(remoteImageCommandArgs(lookup))
    return { entryId: "e1", blockIndex: 2, mimeType: "image/png", bytes: 3, data: "QUJD", compressed: false }
  })
  assert.deepEqual(seen, [{ entryId: "e1", blockIndex: 2 }], "sends only entryId/blockIndex with no extra fields")
  assert.equal(ready.phase, "ready")
  assert.equal(ready.src, "data:image/png;base64,QUJD", "replaces with real original image data URL on success")
  assert.equal(ready.mimeType, "image/png")

  const tooLarge = Object.assign(new Error("Result too large"), { code: "payload_too_large" })
  const failed = await loadRemoteImage(ref, async () => {
    throw tooLarge
  })
  assert.equal(failed.phase, "error")
  assert.match(failed.error, /single-frame limit/)
  assert.equal(failed.src, undefined, "does not synthesize a fake image on failure")

  const missing = await loadRemoteImage(ref, async () => {
    throw Object.assign(new Error("not found"), { code: "not_found" })
  })
  assert.equal(missing.phase, "error")
  assert.match(missing.error, /original image can't be found/)

  const compressed = await loadRemoteImage(ref, async () => ({
    entryId: "e1",
    blockIndex: 2,
    mimeType: "image/jpeg",
    bytes: 9_000_000,
    data: "",
    omitted: true,
    omittedBytes: 9_000_000,
    compressed: true,
  }))
  assert.equal(compressed.phase, "compressed")
  assert.equal(compressed.src, undefined, "compressed placeholder never builds a data URL")
  assert.match(compressed.error, /exceeds the web client's single-frame limit/)
  assert.match(compressed.error, /8\.6 MB/)
  assert.equal(imagePayloadState({ compressed: true, mimeType: "image/png", data: "QUJD" }).src, undefined, "never fakes original when marked compressed")
  assert.equal(imagePayloadState({ omitted: true, mimeType: "image/png", data: "" }).phase, "error")
  assert.match(imageLoadErrorText(Object.assign(new Error("x"), { code: "unknown_command" })), /update the extension/)
  const offline = await loadRemoteImage(ref, null)
  assert.match(offline.error, /Not connected to a session yet/)
})

test("on-demand fetch offers actions only when locator is complete; missing entryId/bad blockIndex stay static placeholders", () => {
  const omitted = { data: "", mimeType: "image/png", omitted: true, bytes: 1_258_291 }
  assert.equal(remoteImageRef(omitted), null)
  assert.equal(remoteImageRef({ ...omitted, entryId: "e1" }), null)
  assert.equal(remoteImageRef({ ...omitted, blockIndex: 0 }), null)
  assert.equal(remoteImageRef({ ...omitted, entryId: "e1", blockIndex: 1.5 }), null)
  assert.equal(remoteImageRef({ ...omitted, entryId: "e1", blockIndex: -1 }), null)

  const staticEntry = attachmentEntries([omitted])[0]
  assert.equal(staticEntry.kind, "omitted")
  assert.equal(staticEntry.remote, undefined)
  assert.equal(staticEntry.shotIndex, undefined)
  assert.equal(staticEntry.note, "Image too large; not transferred (1.2 MB), please check on the local device")
  assert.equal(attachmentsAreOnlyNotes([staticEntry]), true, "group stays readonly placeholder without locator")

  const loadable = attachmentEntries([{ ...omitted, entryId: "e1", blockIndex: 2 }])
  assert.equal(loadable[0].kind, "omitted")
  assert.deepEqual(loadable[0].remote, { entryId: "e1", blockIndex: 2 })
  assert.equal(loadable[0].shotIndex, 0, "fetchable placeholder joins Lightbox paging")
  assert.equal(loadable[0].note, "Image too large; not transferred (1.2 MB)", "omits 'check on local device' when fetch action is available")
  assert.equal(attachmentsAreOnlyNotes(loadable), false)
  assert.equal(lightboxImages(loadable).length, 1)
  assert.deepEqual(lightboxImages(loadable)[0].remote, { entryId: "e1", blockIndex: 2 })
  assert.equal(lightboxImages(loadable)[0].src, "", "no original data before Lightbox opens")
  assert.match(compressedImageText(1_258_291), /1\.2 MB/)

  const mixed = attachmentEntries([
    { data: "QUJD", mimeType: "image/png" },
    { ...omitted, entryId: "e1", blockIndex: 2 },
    omitted,
  ])
  assert.equal(mixed[0].shotIndex, 0)
  assert.equal(mixed[1].shotIndex, 1)
  assert.equal(mixed[2].shotIndex, undefined)
  assert.equal(lightboxImages(mixed).length, 2, "only real images and fetchable placeholders enter viewer")
})

test("the lightbox requests an image from the selected session and rejects a late result after a switch", async () => {
  const relay = source("../ui/src/relay/useRelay.ts")
  const preview = source("../ui/src/relay/useRelayFilePreview.ts")
  const remote = source("../ui/src/conversation/remoteImage.ts")
  assert.match(relay, /useRelayFilePreview/)
  assert.match(preview, /setRemoteImageLoader/)
  assert.match(preview, /Number\.isInteger\(blockIndex\)/)
  const scope = { sessionId: "session", deviceId: "pc", cwd: "/project", sealed: false, key: null }
  let selected = true
  const context = { ...scope, current: () => selected }
  const locator = { entryId: "first", blockIndex: 3 }
  const query = { command: "get_image", ...locator }
  const data = { ...locator, mimeType: "image/png", data: "AAA=" }
  assert.deepEqual(await readFilePreview(context, query, async args => {
    assert.deepEqual(args, { sessionId: scope.sessionId, cwd: scope.cwd, ...locator })
    return data
  }), data)
  await assert.rejects(readFilePreview(context, query, async () => {
    selected = false
    return data
  }), { code: "session_switched" })
  assert.match(remote, /export function remoteImageRef/)
  assert.match(remote, /export async function loadRemoteImage/)
  assert.match(remote, /export function compressedImageText/)
})

test("action bar copy: assistant copies Markdown/plain text, user copies raw text; action allowlist never fakes commands", () => {
  const blocks = [
    { kind: "thinking", text: "internal reasoning" },
    { kind: "text", text: "## Heading" },
    { kind: "tool", text: "tool output" },
    { kind: "text", text: "Body **bold** and [Docs](https://example.com)" },
  ]
  assert.equal(assistantMarkdown(blocks), "## Heading\n\nBody **bold** and [Docs](https://example.com)")
  assert.equal(markdownToPlainText("## Heading\n\nBody **bold** and [Docs](https://example.com)"), "Heading\n\nBody bold and Docs (https://example.com)")
  assert.deepEqual(messageCopyValues("user", "  raw text  "), { markdown: "  raw text  ", plain: "  raw text  " })
  assert.deepEqual(messageCopyValues("assistant", blocks), {
    markdown: "## Heading\n\nBody **bold** and [Docs](https://example.com)",
    plain: "Heading\n\nBody bold and Docs (https://example.com)",
  })

  assert.deepEqual(messageActionKinds({ kind: "assistant", live: true }), [], "no action bar while streaming")
  assert.deepEqual(messageActionKinds({ kind: "assistant", hasPlainDifference: true }), ["copy", "copy-plain"])
  assert.deepEqual(messageActionKinds({ kind: "user" }), ["copy"])
  assert.deepEqual(messageActionKinds({ kind: "user", failed: true, canRetry: true }), ["copy", "retry"])
  assert.deepEqual(messageActionKinds({ kind: "user", failed: true, canRetry: false }), ["copy"], "no disabled fake retry button")
  assert.deepEqual(messageActionKinds({ kind: "assistant", hasImages: true }), ["copy", "open-image"])
  assert.deepEqual(messageActionKinds({ kind: "assistant", hasContent: false }), [], "no copy button on empty reply")
  assert.deepEqual(messageActionKinds({ kind: "user", hasContent: false }), [], "image-only user message has no copyable text")
  assert.deepEqual(
    messageActionKinds({ kind: "user", failed: true, canRetry: true, hasContent: false }),
    ["retry"],
    "failed empty-body message still allows retry",
  )
  for (const action of messageActionKinds({ kind: "assistant", hasPlainDifference: true, failed: true, canRetry: true, hasImages: true })) {
    assert.equal(["copy", "copy-plain", "retry", "open-image"].includes(action), true, `${action} must be a real capability`)
  }
})





// ---------------------------------------------------------------------------
// Chapter 2/3 V2: tool display model, output folding, word-level diff
// ---------------------------------------------------------------------------

test("tool grammar: verb + object, path/command/search/URL summaries, unknown tool falls back to raw name", () => {
  assert.equal(toolKind("read_file"), "read")
  assert.equal(toolKind("write_file"), "write")
  assert.equal(toolKind("apply_patch"), "edit")
  assert.equal(toolKind("ripgrep"), "search")
  assert.equal(toolKind("list_dir"), "list")
  assert.equal(toolKind("fetch_url"), "fetch")
  assert.equal(toolKind("mcp__calendar__list"), "other")

  assert.deepEqual(
    toolHeadline({ name: "bash", input: { command: "npm  run\n  test" } }, "running"),
    { verb: "Run", object: "npm run", fallback: false, muted: false },
    "command uses first line with collapsed whitespace",
  )
  assert.deepEqual(
    toolHeadline({ name: "read", input: { path: "ui/src/components/ui/faces.tsx" } }, "succeeded"),
    { verb: "Read", object: "ui/src/…/faces.tsx", fallback: false, muted: false },
  )
  assert.equal(pathSummary("src/relay/store.ts"), "src/relay/store.ts", "up to three segments stay untruncated")
  assert.equal(directorySummary("deploy"), "deploy/")
  assert.equal(urlSummary("https://example.com/docs/start"), "example.com/docs")
  assert.deepEqual(
    toolHeadline({ name: "bash", argsText: '{"command":' }, "preparing"),
    { verb: null, object: "Preparing parameters…", fallback: false, muted: true },
    "partial JSON is never used as summary",
  )
  assert.deepEqual(
    toolHeadline({ name: "mcp__calendar__list" }, "running"),
    { verb: null, object: "mcp__calendar__list", fallback: true, muted: false },
  )
})

test("result digest: exit code/stderr only when present; empty output/search/read use real fields", () => {
  const base = { name: "bash", outputText: "a\nb\nc" }
  assert.equal(toolResultDigest({ ...base, exitCode: 0 }, "succeeded"), "3 lines · 5 B")
  assert.equal(toolResultDigest({ ...base, exitCode: 1 }, "succeeded"), "Exited 1 · 3 lines · 5 B")
  assert.equal(toolResultDigest({ ...base, exitCode: 0, stderr: "warn" }, "succeeded"), "Exited 0 · 3 lines · 5 B")
  assert.equal(toolResultDigest({ name: "bash", outputText: "" }, "succeeded"), "No output")
  assert.equal(toolResultDigest({ name: "bash", outputText: "" }, "running"), null)
  assert.equal(toolResultDigest({ name: "bash", outputText: "bad", exitCode: 2 }, "failed"), "Exited 2 · 1 lines")
  assert.equal(toolResultDigest({ name: "read", outputText: "x\ny" }, "succeeded"), "2 lines")
  assert.equal(toolResultDigest({ name: "edit", outputText: "" }, "succeeded", { additions: 12, deletions: 3 }), "+12 −3")
  assert.equal(
    toolResultDigest(
      { name: "grep", outputText: "src/a.ts:3: hit\nsrc/a.ts:8: hit\nsrc/b.ts:1: x" },
      "succeeded",
    ),
    "3 locations · 2 files",
  )
  assert.deepEqual(searchHitsOf("src/a.ts:3: hit\nsrc/b.ts:1: x"), { hits: 2, files: 2 })
  assert.equal(searchHitsOf("no structured matches"), null)
})

test("output area: folds at >10 lines / >6000 chars, line-level stderr marks, language inferred from path", () => {
  assert.deepEqual(outputLines("a\n\nb\n"), ["a", "", "b"])
  assert.equal(outputNeedsFold(Array.from({ length: 10 }, (_, i) => `L${i}`).join("\n")), false)
  assert.equal(outputNeedsFold(Array.from({ length: 11 }, (_, i) => `L${i}`).join("\n")), true)
  assert.equal(outputNeedsFold("x".repeat(6001)), true)
  assert.deepEqual([...stderrLineSet("warn\nbad")], ["warn", "bad"])
  assert.equal(stderrLineSet(undefined).size, 0)
  assert.equal(outputScale("a\nb\n").lines, 2)
  assert.equal(outputScale("a\nb\n").size, "4 B")
  assert.equal(languageForPath("src/App.tsx"), "tsx")
  assert.equal(languageForPath("README.md"), "markdown")
  assert.equal(languageForPath("unknown"), "plaintext")
  assert.equal(formatElapsed(320), "0:01")
  assert.equal(formatElapsed(3200), "0:03")
  assert.equal(formatElapsed(65000), "1:05")
  assert.equal(formatTokenCount(999), "999")
  assert.equal(formatTokenCount(1000), "1k")
  assert.equal(formatTokenCount(3200), "3.2k")
  assert.equal(formatTokenCount(12345), "12.3k")
  assert.equal(formatTokenCount(123456), "123k")
  assert.equal(formatTokenCount(0), "")
})

test("word-level diff: keeps shared prefix/suffix, skips pairs below 0.5 similarity", () => {
  const pair = wordDiffPair("const total = 1", "const total = 2")
  assert.ok(pair)
  assert.equal(pair.old.map((segment) => segment.text).join(""), "const total = 1")
  assert.equal(pair.new.map((segment) => segment.text).join(""), "const total = 2")
  assert.deepEqual(
    pair.old.filter((segment) => segment.changed).map((segment) => segment.text),
    ["1"],
  )
  assert.deepEqual(
    pair.new.filter((segment) => segment.changed).map((segment) => segment.text),
    ["2"],
  )
  assert.equal(wordDiffPair("aaaa", "bbbb"), null, "full-line rewrite skips dangling word highlights")

  const diff = parseUnifiedDiff(MULTI_FILE_DIFF)
  assert.ok(diff)
  const map = buildHunkWordDiffs(diff.files[0].hunks[0].lines)
  assert.ok(map.size >= 2)
  const added = diff.files[0].hunks[0].lines.find((line) => line.kind === "add")
  assert.ok(map.get(added)?.some((segment) => segment.changed))
  for (const contextLine of diff.files[0].hunks[0].lines.filter((line) => line.kind === "context")) {
    assert.equal(map.has(contextLine), false, "context lines have no word highlights")
  }

})




test("tool result display fields: surfaces only real exitCode/stderr without guessing", () => {
  const state = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }] },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        content: [{ type: "text", text: "oops" }],
        details: { exit_code: 2, stderr: "oops" },
        isError: true,
      },
    ],
  })
  const toolBlock = state.items.flatMap((item) => (item.kind === "assistant" ? item.blocks : [])).find((block) => block.kind === "tool")
  assert.equal(toolBlock.exitCode, 2)
  assert.equal(toolBlock.stderr, "oops")

  const bare = reduceTranscript(emptyTranscript(), {
    type: "snapshot",
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "ls" } }] },
      { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false },
    ],
  })
  const bareBlock = bare.items.flatMap((item) => (item.kind === "assistant" ? item.blocks : [])).find((block) => block.kind === "tool")
  assert.equal(bareBlock.exitCode, undefined)
  assert.equal(bareBlock.stderr, undefined)
})
