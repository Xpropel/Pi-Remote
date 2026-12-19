// A-3: web search could not find body text. The root cause was missing wiring — the
// extension-side scan (cmdSearchSessionBodies) and the relay room fan-out/merge
// (relay/bodySearch.ts) always existed, but no live surface called them: the command
// palettes (desktop shells + phone sheet) filtered by title/group only, the
// sidebar search overlay and the phone search page filtered local titles only, and the
// one surface wired for body search (SearchContainer) was mounted by no live shell.
// This file pins the fix: paletteBodyHitsOf mapping/dedup, the merge layer's encrypted
// room exclusion (ciphertext is never searched and is reported, not silently dropped),
// and source-level wiring of useBodySearch into every live search surface.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { paletteBodyHitsOf } from "../ui/src/pi/model/palette.ts"
import { bodySearchErrorReasonOf, mergeBodySearchReplies } from "../ui/src/relay/bodySearch.ts"
import { RelayError } from "../ui/src/relay/devices.ts"
import { bodySearchErrorText, bodySearchPartialText } from "../ui/src/shell/searchModel.ts"
import { bodyHitOf, bodySearchNoteOf, sidebarBodyBlockOf } from "../ui/src/pi/hooks/useBodySearch.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

const rawHit = (session, extra = {}) => ({
  session,
  id: "s1",
  title: "Rehearsal session",
  cwd: "/work/demo2",
  mtime: 100,
  matchCount: 3,
  snippets: [{ text: "multiplication table full text" }],
  ...extra,
})
const rawPage = (results, extra = {}) => ({ query: "multiplication", results, truncated: false, scannedFiles: 2, totalFiles: 2, ...extra })
const DEVICE = { id: "dev-b", name: "UI Test Machine B" }

describe("paletteBodyHitsOf: reply -> palette body hit rows", () => {
  test("field mapping: group = device/dir, first snippet, deviceId stamped, reply order preserved", () => {
    const page = rawPage([
      rawHit("/work/demo2/2026-11-04_a.jsonl", { id: "a", mtime: 200 }),
      rawHit("/work/demo2/2026-11-03_b.jsonl", { id: "b", mtime: 100, snippets: [] }),
    ])
    const rows = paletteBodyHitsOf(page, DEVICE, [])
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((r) => [r.id, r.group, r.snippet, r.matchCount, r.deviceId]),
      [
        ["a", "UI Test Machine B/demo2", "multiplication table full text", 3, "dev-b"],
        ["b", "UI Test Machine B/demo2", "", 3, "dev-b"],
      ],
    )
    assert.equal(rows[0].session, "/work/demo2/2026-11-04_a.jsonl")
  })

  test("excludes sessions already listed under title matches by both id and normalized path", () => {
    const page = rawPage([
      rawHit("/work/demo2/a.jsonl", { id: "same-id" }),
      rawHit("C:\\work\\demo2\\b.jsonl", { id: "other-id" }),
      rawHit("/work/demo2/c.jsonl", { id: "fresh" }),
    ])
    const rows = paletteBodyHitsOf(page, DEVICE, [
      { id: "same-id" },
      { id: "zzz", path: "C:/work/demo2/b.jsonl" },
    ])
    assert.deepEqual(rows.map((r) => r.id), ["fresh"])
  })
})

describe("encrypted room exclusion at merge layer (never search ciphertext, report explicitly)", () => {
  const encTarget = { kind: "room", roomId: "r-enc", cwd: "/work/demo2", enc: true }
  const plainTarget = { kind: "room", roomId: "r-plain", cwd: "/work/plain" }

  test("all targets encrypted and unsupported -> error code encrypted with explicit copy", () => {
    const merged = mergeBodySearchReplies("multiplication", [
      { target: encTarget, ok: false, error: new RelayError("unsupported", "This session is encrypted; body search is not supported") },
    ])
    assert.equal(merged.ok, false)
    assert.equal(merged.error.code, "encrypted")
    assert.equal(bodySearchErrorText(merged.error.code, ""), "This room is encrypted; it can't be searched from the relay")
  })

  test("plaintext hits + encrypted refusal -> keep hits, record encrypted unanswered, show partial copy", () => {
    const merged = mergeBodySearchReplies("multiplication", [
      { target: plainTarget, ok: true, data: rawPage([rawHit("/work/plain/a.jsonl")]) },
      { target: encTarget, ok: false, error: new RelayError("unsupported", "This session is encrypted; body search is not supported") },
    ])
    assert.equal(merged.ok, true)
    assert.equal(merged.page.results.length, 1)
    assert.deepEqual(merged.page.unanswered, [{ cwd: "/work/demo2", code: "encrypted" }])
    assert.match(bodySearchPartialText(merged.page), /Encrypted; cannot search on the relay side/)
  })

  test("unsupported on non-encrypted target stays unsupported (old extension error preserved)", () => {
    const merged = mergeBodySearchReplies("multiplication", [
      { target: plainTarget, ok: false, error: new RelayError("unsupported", "unknown command") },
    ])
    assert.equal(merged.ok, false)
    assert.equal(merged.error.code, "unsupported")
  })
})

describe("merge layer: ack data.reason=room_encrypted also counts as encrypted refusal", () => {
  // Live verification (VERIFY-2115 item 6) captured the relay's real
  // refusal frame: { ok:false, code:"unsupported", error:"This session is
  // encrypted; body search is not supported", data:{ unsupported:true,
  // reason:"room_encrypted" } }
  // for rooms the roster had NOT flagged enc (installB registers its
  // rooms enc without the viewer's roster copy carrying the flag). The
  // merge only recognized target.enc, so the panel reported an old
  // extension. The command channel now carries ack data on the rejection
  // error and the merge reads the reason as a second signal.
  const encAckError = () =>
    Object.assign(new Error("This session is encrypted; body search is not supported"), { code: "unsupported", data: { unsupported: true, reason: "room_encrypted" } })
  const unflaggedRoom = (roomId, cwd) => ({ kind: "room", roomId, cwd })

  test("all targets carry only reason signal -> encrypted error, not old-extension error", () => {
    const merged = mergeBodySearchReplies("multiplication", [
      { target: unflaggedRoom("r1", "/work/demo2"), ok: false, error: encAckError() },
      { target: unflaggedRoom("r2", "/work/plain"), ok: false, error: encAckError() },
    ])
    assert.equal(merged.ok, false)
    assert.equal(merged.error.code, "encrypted")
    assert.equal(bodySearchErrorText(merged.error.code, ""), "This room is encrypted; it can't be searched from the relay")
  })

  test("mixed targets with only reason signal -> keep plaintext hits, mark encrypted unanswered", () => {
    const merged = mergeBodySearchReplies("multiplication", [
      { target: unflaggedRoom("r1", "/work/plain"), ok: true, data: rawPage([rawHit("/work/plain/a.jsonl")]) },
      { target: unflaggedRoom("r2", "/work/demo2"), ok: false, error: encAckError() },
    ])
    assert.equal(merged.ok, true)
    assert.equal(merged.page.results.length, 1)
    assert.deepEqual(merged.page.unanswered, [{ cwd: "/work/demo2", code: "encrypted" }])
    assert.match(bodySearchPartialText(merged.page), /Encrypted; cannot search on the relay side/)
  })

  test("unsupported with other reason on unflagged target stays unsupported", () => {
    const other = Object.assign(new Error("unknown command"), { code: "unsupported", data: { reason: "unknown_command" } })
    const merged = mergeBodySearchReplies("multiplication", [{ target: unflaggedRoom("r1", "/work/plain"), ok: false, error: other }])
    assert.equal(merged.ok, false)
    assert.equal(merged.error.code, "unsupported")
    assert.equal(bodySearchErrorText(merged.error.code, ""), "This device's extension version does not support content search")
  })

  test("bodySearchErrorReasonOf returns string data.reason only", () => {
    assert.equal(bodySearchErrorReasonOf(encAckError()), "room_encrypted")
    assert.equal(bodySearchErrorReasonOf(new RelayError("unsupported", "x")), "")
    assert.equal(bodySearchErrorReasonOf(Object.assign(new Error("x"), { data: { reason: 7 } })), "")
    assert.equal(bodySearchErrorReasonOf(null), "")
    assert.equal(bodySearchErrorReasonOf("room_encrypted"), "")
  })
})

describe("bodySearchNoteOf: finished status line", () => {
  const done = (page) => ({ phase: "done", query: "multiplication", page })

  test("handles truncated count, all-deduped hits, no matches, and clean hits", () => {
    assert.equal(bodySearchNoteOf(done(rawPage([rawHit("/x/a.jsonl")], { truncated: true, scannedFiles: 1, totalFiles: 4 })), 1), "Scanned 1/4 session files; results may be incomplete")
    assert.equal(bodySearchNoteOf(done(rawPage([rawHit("/x/a.jsonl")])), 0), "Sessions with body matches are listed above")
    assert.equal(bodySearchNoteOf(done(rawPage([])), 0), "No “multiplication” found in the message body")
    assert.equal(bodySearchNoteOf(done(rawPage([rawHit("/x/a.jsonl")])), 1), null)
    assert.equal(bodySearchNoteOf({ phase: "searching", query: "multiplication" }, 0), null)
  })
})

describe("sidebar body block assembly (sidebarBodyBlockOf / bodyHitOf)", () => {
  const searchOf = (state, extra = {}) => ({ state, deviceId: "dev-b", deviceName: "UI Test Machine B", ...extra })
  const done = (page) => ({ phase: "done", query: "multiplication", page })

  test("idle or no selected device -> undefined", () => {
    assert.equal(sidebarBodyBlockOf(searchOf({ phase: "idle" }), []), undefined)
    assert.equal(sidebarBodyBlockOf(searchOf(done(rawPage([])), { deviceId: null }), []), undefined)
  })

  test("searching -> searching copy with device name", () => {
    assert.deepEqual(sidebarBodyBlockOf(searchOf({ phase: "searching", query: "multiplication" }), []), {
      deviceName: "UI Test Machine B",
      phase: "searching",
      hits: [],
      note: "Searching the body on UI Test Machine B…",
    })
  })

  test("error -> passes through status message verbatim", () => {
    const block = sidebarBodyBlockOf(searchOf({ phase: "error", query: "multiplication", text: "This device's extension version does not support content search" }), [])
    assert.equal(block.phase, "error")
    assert.equal(block.note, "This device's extension version does not support content search")
    assert.deepEqual(block.hits, [])
  })

  test("done -> maps hits to display rows and excludes title matches by id", () => {
    const page = rawPage([
      rawHit("/work/demo2/a.jsonl", { id: "listed", title: "Title-listed session" }),
      rawHit("/work/demo2/b.jsonl", { id: "body-only", title: "Body-only hit", matchCount: 5, snippets: [{ text: "Only appears in body" }] }),
    ])
    const search = searchOf(done(page))
    const titleMatched = [{ id: "listed", path: "/work/demo2/a.jsonl" }]
    const block = sidebarBodyBlockOf(search, titleMatched)
    assert.equal(block.phase, "done")
    assert.equal(block.deviceName, "UI Test Machine B")
    assert.deepEqual(block.hits, [{ id: "body-only", label: "Body-only hit", snippet: "Only appears in body", matchCount: 5 }])
    assert.equal(block.note, undefined)
  })

  test("done where all hits were already in title matches -> explains they are listed above", () => {
    const page = rawPage([rawHit("/work/demo2/a.jsonl", { id: "listed" })])
    const block = sidebarBodyBlockOf(searchOf(done(page)), [{ id: "listed", path: "/work/demo2/a.jsonl" }])
    assert.deepEqual(block.hits, [])
    assert.equal(block.note, "Sessions with body matches are listed above")
  })

  test("bodyHitOf resolves retained hits and returns null for excluded or non-done states", () => {
    const page = rawPage([
      rawHit("/work/demo2/a.jsonl", { id: "listed" }),
      rawHit("/work/demo2/b.jsonl", { id: "body-only" }),
    ])
    const search = searchOf(done(page))
    const titleMatched = [{ id: "listed", path: "/work/demo2/a.jsonl" }]
    const opened = bodyHitOf(search, titleMatched, "body-only")
    assert.equal(opened.deviceId, "dev-b")
    assert.equal(opened.session, "/work/demo2/b.jsonl")
    assert.equal(opened.cwd, "/work/demo2")
    assert.equal(bodyHitOf(search, titleMatched, "listed"), null)
    assert.equal(bodyHitOf(searchOf({ phase: "searching", query: "multiplication" }), [], "body-only"), null)
  })
})

describe("source wiring: all live search surfaces mount body search (A-3)", () => {
  test("command palette and container wire useBodySearch and body section", () => {
    assert.match(read("pi/containers/CommandPaletteContainer.tsx"), /useBodySearch/)
    assert.match(read("pi/containers/CommandPaletteContainer.tsx"), /paletteBodyHitsOf/)
    assert.match(read("components/pi/composer/PiCommandPalette.tsx"), /PiPaletteBodySection/)
    assert.match(read("components/pi/composer/PiCommandPalette.tsx"), /bodyHit/)
  })

  test("sidebar search overlay and phone search page render body hits via selectBodyHit", () => {
    assert.match(read("pi/sidebar/components/SidebarSearchOverlay.tsx"), /search\.body/)
    assert.match(read("pi/sidebar/components/SidebarSearchOverlay.tsx"), /selectBodyHit/)
    assert.match(read("pi/mobile/MobileSearchPage.tsx"), /search\.body/)
    assert.match(read("pi/mobile/MobileSearchPage.tsx"), /selectBodyHit/)
    assert.match(read("pi/containers/CursorUnifiedSidebar.tsx"), /useBodySearch/)
    assert.match(read("pi/containers/PhoneApp.tsx"), /useBodySearch/)
  })
})
