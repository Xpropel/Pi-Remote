// Regressions for UI perf M-2 (Composer full-history derivation: incremental changes cache + on-demand @ candidate scan)
// and M-6 (queue edit race: invalidate edit draft, no actions on failed rows, per-id in-flight lock for Send Now).
// Pure logic + source contract; no browser, no React.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { changesOfSessionCached, createChangesCache, PI_CHANGES_CACHE_MAX } from "../ui/src/components/pi/composer/sessionChanges.ts"
import { createSendNowLock, queueEditInvalidationOf } from "../ui/src/components/pi/composer/queueGuard.ts"
import { changesOfSession } from "../ui/src/pi/model/changes.ts"
import { changesViewOf } from "../ui/src/pi/model/changesView.ts"
import { diffRowsFromEdit } from "../ui/src/pi/model/diffRows.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip /* *\/ and // comments without touching "https://" inside strings. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

/* ---------------- Entry builders (only fields actually read by changes derivation) ---------------- */
let seq = 0
const tool = (name, input, extra = {}) => ({ kind: "tool", id: `t${(seq += 1)}`, name, state: "output-available", input, ...extra })
const assistant = (key, blocks) => ({ kind: "assistant", key, blocks })
const user = (key) => ({ kind: "user", key, text: "x", images: [] })

const PATCH = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,2 +1,2 @@", " const a = 1", "-const b = 2", "+const b = 3", " context"].join("\n")

const CORPUS = [
  // patch takes priority (carries file line numbers)
  [assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH })])],
  // write: args.content lines are all additions
  [assistant("a1", [tool("write", { path: "src/new.ts", content: "a\nb\nc" })])],
  // edit: line-level diff of args oldText / newText
  [assistant("a1", [tool("edit", { file_path: "src/b.ts", oldText: "one\ntwo", newText: "one\nTWO" })])],
  // multi_edit edits[]
  [
    assistant("a1", [
      tool("multi_edit", {
        path: "src/c.ts",
        edits: [
          { oldText: "x", newText: "y" },
          { oldText: "p\nq", newText: "p" },
        ],
      }),
    ]),
  ],
  // multiple edits to the same file: rows appended in order, counts summed
  [
    user("u1"),
    assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH })]),
    assistant("a2", [tool("write", { path: "src/a.ts", content: "d" })]),
  ],
  // truncated patch: sets truncated flag
  [assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH, patchTruncated: true })])],
  // ignored: non-edit tool / error state / empty path / underivable diff
  [
    assistant("a1", [
      tool("read", { path: "src/a.ts" }),
      tool("edit", { path: "src/a.ts" }, { state: "output-error" }),
      tool("edit", { path: "" }),
      tool("edit", { nope: true }),
    ]),
  ],
]

const call = (items) => changesOfSessionCached(items, createChangesCache())

describe("M-2: change counts match changesOfSession (incremental cache preserves results)", () => {
  for (const [index, items] of CORPUS.entries()) {
    test(`corpus #${index}: changesOfSessionCached === changesOfSession`, () => {
      assert.deepEqual(call(items), changesOfSession(items))
    })
  }

  test("returns null when there are no changes (tray changes pill hidden)", () => {
    assert.equal(call([user("u1")]), null)
    assert.equal(call([]), null)
    assert.equal(call(null), null)
  })

  test("recomputing identical items hits cache without re-running diff", () => {
    const items = [assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH })])]
    const cache = createChangesCache()
    const first = changesOfSessionCached(items, cache)
    const computes = cache.computes
    const hits = cache.hits
    assert.ok(computes >= 1)
    const second = changesOfSessionCached(items, cache)
    assert.deepEqual(second, first)
    assert.equal(cache.computes, computes, "diff was not recomputed")
    assert.ok(cache.hits > hits)
  })

  test("streaming: new items array and rebuilt trailing blocks do not recompute settled edits", () => {
    // Settled edit + actively growing assistant message (new object each batch)
    const settled = assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH })])
    const cache = createChangesCache()
    let computes = 0
    for (let frame = 0; frame < 20; frame += 1) {
      const live = assistant("a2", [{ kind: "text", text: "x".repeat(100 + frame) }])
      const items = [settled, live]
      changesOfSessionCached(items, cache)
      if (frame === 0) computes = cache.computes
      else assert.equal(cache.computes, computes, `frame ${frame} must not recompute settled edit diff`)
    }
    // Matches full derivation (trailing message has no edit blocks)
    assert.deepEqual(
      changesOfSessionCached([settled, assistant("a2", [{ kind: "text", text: "x" }])], cache),
      changesOfSession([settled, assistant("a2", [{ kind: "text", text: "x" }])]),
    )
  })

  test("late-arriving patch (same tool id, args first then patch) changes signature and replaces result", () => {
    const cache = createChangesCache()
    const input = { path: "src/a.ts", oldText: "a", newText: "b" }
    const before = [assistant("a1", [tool("edit", input)])]
    const argsDiff = changesOfSessionCached(before, cache)
    assert.deepEqual(argsDiff, changesOfSession(before))
    assert.equal(argsDiff.files[0].rows[0].n, null, "args-derived diff has no file line numbers")
    const after = [assistant("a1", [tool("edit", input, { patch: PATCH })])]
    const patchDiff = changesOfSessionCached(after, cache)
    assert.deepEqual(patchDiff, changesOfSession(after))
    assert.notDeepEqual(patchDiff, argsDiff, "switches to patch result once patch arrives")
  })

  test("a corrected patch with the same length and tool identity replaces prior counts", () => {
    const cache = createChangesCache()
    const input = { path: "corrected.txt" }
    const block = tool("edit", input, { patch: "@@ -1 +1 @@\n-a\n+b" })
    const corrected = { ...block, patch: "@@ -1 +1 @@\n a\n b" }
    assert.equal(block.patch.length, corrected.patch.length)
    const before = changesOfSessionCached([assistant("r", [block])], cache)
    const after = changesOfSessionCached([assistant("r", [corrected])], cache)
    assert.equal(before.added, 1)
    assert.equal(before.removed, 1)
    assert.equal(after.added, 0)
    assert.equal(after.removed, 0)
  })

  test("large writes and unidirectional edits preserve every line without argument spreading", () => {
    // A 140 kB run of empty lines already exceeds the JS call argument limit.
    const length = 140_000
    const content = "\n".repeat(length)
    const items = [assistant("w", [tool("write", { path: "rows", content })])]
    assert.equal(call(items).added, length)
    assert.equal(changesOfSession(items).files[0].rows.length, length)
    const view = changesViewOf(items)
    assert.equal(view.files[0].rows.length, length)
    assert.equal(view.files[0].rows.at(-1).n, length)
    const deletion = diffRowsFromEdit({ oldText: content, newText: "" }, null)
    assert.equal(deletion.removed, length)
    assert.equal(deletion.rows.at(-1).kind, "del")
  })

  test("cache cap: exceeding PI_CHANGES_CACHE_MAX clears cache without changing results", () => {
    assert.ok(PI_CHANGES_CACHE_MAX > 0)
    const items = [assistant("a1", [tool("edit", { path: "src/a.ts" }, { patch: PATCH })])]
    const cache = createChangesCache()
    for (let i = 0; i < PI_CHANGES_CACHE_MAX - 1; i += 1) cache.blocks.set(`filler-${i}`, { sig: "x", diff: null })
    changesOfSessionCached(items, cache)
    assert.deepEqual(changesOfSessionCached(items, cache), changesOfSession(items))
  })
})

describe("M-6: per-id in-flight lock for Send Now", () => {
  test("double click on same id allows only first call; reusable after end", () => {
    const lock = createSendNowLock()
    assert.equal(lock.begin("q1"), true)
    assert.equal(lock.begin("q1"), false)
    assert.equal(lock.has("q1"), true)
    lock.end("q1")
    assert.equal(lock.has("q1"), false)
    assert.equal(lock.begin("q1"), true)
  })

  test("different ids are independent; empty id is rejected", () => {
    const lock = createSendNowLock()
    assert.equal(lock.begin("q1"), true)
    assert.equal(lock.begin("q2"), true)
    lock.end("q1")
    assert.equal(lock.has("q2"), true)
    assert.equal(lock.begin(""), false)
  })

  test("end is idempotent so failures unlock cleanly for retry", () => {
    const lock = createSendNowLock()
    assert.equal(lock.begin("q1"), true)
    lock.end("q1")
    lock.end("q1")
    assert.equal(lock.begin("q1"), true)
  })
})

describe("M-6: editing draft is invalidated once item leaves pending", () => {
  const items = (...states) => states.map((status, i) => ({ id: `q${i + 1}`, status }))

  test("pending: edit draft remains valid", () => {
    assert.equal(queueEditInvalidationOf(items("pending"), "q1"), null)
  })

  test("injected / failed (left pending): invalidated with reason sent", () => {
    assert.equal(queueEditInvalidationOf(items("injected"), "q1"), "sent")
    assert.equal(queueEditInvalidationOf(items("failed"), "q1"), "sent")
    assert.equal(queueEditInvalidationOf(items("pending", "injected"), "q2"), "sent")
  })

  test("item no longer in list: invalidated with reason gone", () => {
    assert.equal(queueEditInvalidationOf(items("pending"), "q9"), "gone")
    assert.equal(queueEditInvalidationOf([], "q1"), "gone")
  })
})

describe("source contract: M-2 wiring and M-6 row behavior", () => {
  const composer = code(read("ui/src/pi/containers/ComposerContainer.tsx"))

  test("only the visible change counters derive edits, never the message composer", () => {
    const pane = code(read("ui/src/pi/containers/PaneContainer.tsx"))
    const phone = code(read("ui/src/pi/containers/PhoneApp.tsx"))
    assert.doesNotMatch(composer, /changesOfSession|createChangesCache/)
    assert.match(pane, /changesOfSessionCached\(items, changesCache\)/)
    assert.match(phone, /items && changesOfSessionCached\(items, changesCache\)/)
  })

  test("@ candidates scan history only when draft contains @ (no full scan per streaming frame)", () => {
    assert.match(composer, /const poolWanted = isStatic \|\| draft\.includes\("@"\)/)
    assert.match(composer, /poolWanted\s*\?\s*mentionPathsIn\(mergeMentionCandidates\(collectTranscriptFiles\(items\), viewedMentionFiles\(draftKey\)\)\.map\(\(f\) => f\.path\), sessionCwd, sessionPlatform\)\s*:\s*EMPTY_MENTION_POOL/)
    assert.match(composer, /\[poolWanted, items, draftKey, sessionCwd, sessionPlatform\]/)
    assert.match(composer, /const EMPTY_MENTION_POOL: string\[\] = \[\]/)
  })

  test("edit draft invalidation drops obsolete text before rendering and reports the reason", () => {
    const editor = code(read("ui/src/pi/containers/useQueueEditor.ts"))
    assert.match(composer, /const editor = useQueueEditor\(relay\)/)
    assert.match(editor, /const editInvalid = editingId == null \? null : queueEditInvalidationOf\(remoteItems, editingId\)/)
    assert.match(editor, /notify\(reason === "sent" \? t\("This message has already been sent; the edited draft was not saved"\) : t\("This message is no longer in the queue; the edited draft was not saved"\), "warn"\)/)
    assert.match(editor, /if \(editInvalid\) setState\(\{ owner, draft: null, interrupted: editInvalid \}\)/)
    assert.match(editor, /sequence === editSequence.current && relay.settingsSession.current\(\)/)
  })

  test("Send Now acquires in-flight lock first and unlocks on both success and failure", () => {
    // F4 (fix wave 2026-10-30): the lock is the module-level shared one, so
    // the queue panel and the queued bubbles' send-now buttons guard each
    // other -- a per-component lock would let the two surfaces double-send.
    assert.match(composer, /const sendNowLock = sharedSendNowLock/)
    assert.match(composer, /if \(!sendNowLock\.begin\(id\)\) return/)
    assert.match(composer, /\(\) => sendNowLock\.end\(id\)/)
    assert.match(composer, /sendNowLock\.end\(id\)\s*\n\s*fail\(error\)/)
  })

  test("queue panel: failed terminal rows omit Send Now / Edit / Cancel action bar", () => {
    const panel = code(read("ui/src/components/pi/composer/PiQueuePanel.tsx"))
    assert.match(panel, /const actionable = item\.status === "pending"/)
    assert.match(panel, /\{!phone && actionable && <Actions variant=\{variant\} on=\{actionsOf\(item\.id\)\} \/>\}/)
    assert.match(panel, /\{phone && actionable && \(/)
    assert.doesNotMatch(panel, /\{!phone && <Actions variant=\{variant\} on=\{actionsOf\(item\.id\)\} \/>\}/)
  })
})
