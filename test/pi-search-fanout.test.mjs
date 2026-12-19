// P8 8.1b: concurrent per-room body search fan-out (extension of F-R6).
// Target selection (one online room per cwd; device fallback only when none online) and result merging
// (dedupe by session path, partial results) are pure functions tested directly here, plus source wiring checks.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { bodySearchTargetsOf, mergeBodySearchReplies } from "../ui/src/relay/bodySearch.ts"
import { RelayError, UNREGISTERED_DEVICE_ID } from "../ui/src/relay/devices.ts"
import { bodySearchErrorText, bodySearchPageOf, bodySearchPartialText, bodySearchTruncatedText } from "../ui/src/shell/searchModel.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")
const room = (id, cwd, lastActivity, extra = {}) => ({ id, cwd, lastActivity, online: true, deviceId: "mac", ...extra })
const hit = (session, mtime, matchCount = 1, extra = {}) => ({ session, id: session, title: session, cwd: "", mtime, matchCount, snippets: [{ text: "x" }], ...extra })
const page = (results, extra = {}) => ({ query: "STG", results, truncated: false, scannedFiles: 3, totalFiles: 3, ...extra })
const ok = (target, data) => ({ target, ok: true, data })
const bad = (target, error) => ({ target, ok: false, error })
const T1 = { kind: "room", roomId: "r1", cwd: "/tmp/proj" }
const T2 = { kind: "room", roomId: "r2", cwd: "/tmp/proj2" }
const T3 = { kind: "room", roomId: "r3", cwd: "/tmp/proj3" }

describe("target selection bodySearchTargetsOf", () => {
  test("picks one online room per distinct cwd (most recently active); ignores offline and other devices", () => {
    const rooms = [
      room("a1", "/tmp/proj", 100),
      room("a2", "/tmp/proj", 300),
      room("b1", "/tmp/proj2", 200),
      room("off", "/tmp/proj3", 900, { online: false }),
      room("other", "/tmp/proj4", 999, { deviceId: "linux" }),
    ]
    assert.deepEqual(bodySearchTargetsOf("mac", rooms), [
      { kind: "room", roomId: "a2", cwd: "/tmp/proj" },
      { kind: "room", roomId: "b1", cwd: "/tmp/proj2" },
    ])
  })
  test("open room wins within its cwd group and sorts first; others sort by lastActivity descending", () => {
    const rooms = [room("a1", "/tmp/proj", 100), room("a2", "/tmp/proj", 300), room("b1", "/tmp/proj2", 500), room("c1", "/tmp/proj3", 50)]
    assert.deepEqual(
      bodySearchTargetsOf("mac", rooms, "a1").map((t) => t.roomId),
      ["a1", "b1", "c1"],
    )
    // Offline open room is ignored; group still picks its most active online room.
    const offlineOpen = [room("a1", "/tmp/proj", 100, { online: false }), room("a2", "/tmp/proj", 300)]
    assert.deepEqual(bodySearchTargetsOf("mac", offlineOpen, "a1").map((t) => t.roomId), ["a2"])
  })
  test("equal lastActivity picks the later entry (matches pickEntryRoom)", () => {
    assert.deepEqual(bodySearchTargetsOf("mac", [room("x", "/p", 0), room("y", "/p", 0)]).map((t) => t.roomId), ["y"])
  })
  test("directory equality respects device platform via pathKeyOf", () => {
    const rooms = [room("a", "/tmp/proj", 1), room("b", "/tmp/proj/", 2), room("c", "\\tmp\\proj", 3), room("d", "/tmp/Proj", 4)]
    const targets = (platform) => bodySearchTargetsOf("mac", rooms, null, platform).map((t) => [t.roomId, t.cwd])
    assert.deepEqual(targets("macos"), [
      ["d", "/tmp/Proj"],
      ["c", "\\tmp\\proj"],
    ])
    assert.deepEqual(targets("linux"), [
      ["d", "/tmp/Proj"],
      ["c", "\\tmp\\proj"],
      ["b", "/tmp/proj/"],
    ])
    assert.deepEqual(targets("windows"), [["d", "/tmp/Proj"]])
    assert.deepEqual(targets(undefined), [["d", "/tmp/Proj"]], "unknown platform uses lenient matching")
  })
  test("rooms without cwd (legacy extension) each become their own target", () => {
    const rooms = [room("n1", null, 1), room("n2", null, 2)]
    assert.deepEqual(bodySearchTargetsOf("mac", rooms), [
      { kind: "room", roomId: "n2", cwd: "" },
      { kind: "room", roomId: "n1", cwd: "" },
    ])
  })
  test("falls back to device-addressed target when device has no online rooms", () => {
    assert.deepEqual(bodySearchTargetsOf("mac", []), [{ kind: "device", deviceId: "mac" }])
    assert.deepEqual(bodySearchTargetsOf("mac", [room("off", "/p", 1, { online: false }), room("l", "/p", 1, { deviceId: "linux" })]), [{ kind: "device", deviceId: "mac" }])
  })
  test("rooms without deviceId map to UNREGISTERED_DEVICE_ID via roomDeviceId", () => {
    const legacy = { id: "old", cwd: "/p", lastActivity: 1, online: true }
    assert.deepEqual(bodySearchTargetsOf(UNREGISTERED_DEVICE_ID, [legacy]), [{ kind: "room", roomId: "old", cwd: "/p" }])
    assert.deepEqual(bodySearchTargetsOf("mac", [legacy]), [{ kind: "device", deviceId: "mac" }])
  })
})

describe("result merging mergeBodySearchReplies", () => {
  test("merges hits sorted by mtime desc, sums scanned/total, marks truncated if any page truncated", () => {
    const merged = mergeBodySearchReplies("STG", [
      ok(T1, page([hit("/s/proj/a.jsonl", 10), hit("/s/proj/b.jsonl", 30)], { scannedFiles: 2, totalFiles: 2 })),
      ok(T2, page([hit("/s/proj2/c.jsonl", 20)], { truncated: true, scannedFiles: 5, totalFiles: 9 })),
    ])
    assert.equal(merged.ok, true)
    assert.deepEqual(merged.page.results.map((h) => h.session), ["/s/proj/b.jsonl", "/s/proj2/c.jsonl", "/s/proj/a.jsonl"])
    assert.equal(merged.page.scannedFiles, 7)
    assert.equal(merged.page.totalFiles, 11)
    assert.equal(merged.page.truncated, true)
    assert.equal(merged.page.query, "STG")
    assert.equal(merged.page.unanswered, undefined, "no unanswered when every target replied")
    assert.equal(bodySearchTruncatedText(merged.page), "Scanned 7/11 session files; results may be incomplete")
  })
  test("dedupes identical session paths across targets by matchCount, mtime, then arrival order", () => {
    const merged = mergeBodySearchReplies("STG", [
      ok(T1, page([hit("/s/x.jsonl", 10, 1, { title: "Fewer" }), hit("/s/y.jsonl", 10, 2, { title: "First" }), hit("/s/z.jsonl", 5, 1, { title: "Old" })])),
      ok(T2, page([hit("\\s\\x.jsonl", 10, 3, { title: "More" }), hit("/s/y.jsonl", 10, 2, { title: "Later" }), hit("/s/z.jsonl", 8, 1, { title: "New" })])),
    ])
    assert.equal(merged.page.results.length, 3)
    const title = (path) => merged.page.results.find((h) => h.session.replace(/\\/g, "/") === path).title
    assert.equal(title("/s/x.jsonl"), "More")
    assert.equal(title("/s/y.jsonl"), "First")
    assert.equal(title("/s/z.jsonl"), "New")
  })
  test("timed-out rooms produce partial results with unanswered metadata", () => {
    const merged = mergeBodySearchReplies("STG", [
      ok(T1, page([hit("/s/a.jsonl", 1)])),
      bad(T2, new RelayError("timeout", "Command timed out")),
      bad(T3, new RelayError("result_unknown", "No response from command")),
    ])
    assert.equal(merged.ok, true)
    assert.equal(merged.page.results.length, 1)
    assert.deepEqual(merged.page.unanswered, [
      { cwd: "/tmp/proj2", code: "timeout" },
      { cwd: "/tmp/proj3", code: "result_unknown" },
    ])
    assert.equal(bodySearchPartialText(merged.page), "Partial results: proj2,proj3 No response in time")
  })
  test("malformed target reply counts as bad_reply failure", () => {
    const merged = mergeBodySearchReplies("STG", [ok(T1, page([hit("/s/a.jsonl", 1)])), ok(T2, { nope: true })])
    assert.deepEqual(merged.page.unanswered, [{ cwd: "/tmp/proj2", code: "bad_reply" }])
    assert.equal(bodySearchPartialText(merged.page), "Partial results: proj2 Search failed")
  })
  test("all failed returns the first error preserving protocol code", () => {
    const first = new RelayError("timeout", "Command timed out")
    const merged = mergeBodySearchReplies("STG", [bad(T1, first), bad(T2, new RelayError("no_room", "Session not found"))])
    assert.equal(merged.ok, false)
    assert.equal(merged.error, first)
    assert.equal(bodySearchErrorText(merged.error.code, merged.error.message), "Search timed out. The host did not respond in time. Please try again.")
    const shapes = mergeBodySearchReplies("STG", [ok(T1, null)])
    assert.equal(shapes.ok, false)
    assert.equal(shapes.error.code, "bad_reply")
    assert.equal(bodySearchErrorText(shapes.error.code, shapes.error.message), "Unexpected response format for message search. Please try again")
  })
  test("bodySearchPageOf preserves unanswered on merged pages and omits it on single replies", () => {
    const merged = mergeBodySearchReplies("STG", [ok(T1, page([hit("/s/a.jsonl", 1)])), bad(T2, new RelayError("unsupported", "Unsupported"))])
    const again = bodySearchPageOf(JSON.parse(JSON.stringify(merged.page)))
    assert.deepEqual(again.unanswered, [{ cwd: "/tmp/proj2", code: "unsupported" }])
    assert.equal(bodySearchPartialText(again), "Partial results: proj2 does not support content search")
    const single = bodySearchPageOf(page([hit("/s/a.jsonl", 1)]))
    assert.equal("unanswered" in single, false)
    assert.equal(bodySearchPartialText(single), null)
  })
  test("mixed reasons format separately; missing cwd labels as 'One project'", () => {
    const text = bodySearchPartialText(
      page([], {
        unanswered: [
          { cwd: "/w/api", code: "timeout" },
          { cwd: "", code: "no_room" },
          { cwd: "C:\\w\\web", code: "timeout" },
        ],
      }),
    )
    assert.equal(text, "Partial results: api,web No response in time; One project Search failed")
  })
})

describe("wiring (source checks)", () => {
  test("useRelay.searchSessionBodies selects targets, fans out by room, merges, and throws first error when all fail", () => {
    const src = read("relay/useRelay.ts")
    const at = src.indexOf("const searchSessionBodies = useCallback(")
    const fn = src.slice(at, src.indexOf("const sessionNameForPath", at))
    assert.match(fn, /const platform = devicePlatformOf\(devicesRef\.current, deviceId\)/, "uses device platform for path matching")
    assert.match(fn, /bodySearchTargetsOf\(deviceId, authedRef\.current \? roomsRef\.current : \[\], roomRef\.current, platform\)/, "skips room targets when unauthenticated")
    assert.match(fn, /Promise\.allSettled\(\s*roomTargets\.map\(\(target\) => channel\.command\(target\.roomId, "search_session_bodies", \{ query \}/)
    assert.match(fn, /mergeBodySearchReplies\(\s*query,/)
    assert.match(fn, /if \(!merged\.ok\) throw merged\.error\s*return merged\.page/)
  })
  test("SearchContainer renders partial result summary with role=status", () => {
    const src = read("pi/containers/SearchContainer.tsx")
    assert.match(src, /const partial = bodySearchPartialText\(body\.page\)/)
    assert.match(src, /truncated \|\| partial \|\| bodyRows\.length === 0/)
    assert.match(src, /\{partial \? <span role="status">\{partial\}<\/span> : null\}/)
  })
})
