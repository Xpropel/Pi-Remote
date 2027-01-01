import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { paletteBodyHitsOf, paletteSessionsOf } from "../ui/src/pi/model/palette.ts"
import { bodyResults, openBodySearchHit } from "../ui/src/pi/hooks/useBodySearch.ts"

const read = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

const rawHit = (session, extra = {}) => ({
  session,
  id: "s1",
  title: "Rehearsal session",
  cwd: "/work/demo2",
  mtime: 100,
  fileRevision: "fixture", clearedAt: 0,
  matchCount: 3,
  snippets: [{ text: "multiplication table full text" }],
  ...extra,
})
const rawPage = (results, extra = {}) => ({ deviceId: "dev-b", revision: "a".repeat(16), results, truncated: false,
  scannedFiles: 2, totalFiles: 2, skippedFiles: 0, partialFiles: 0, nextCursor: null, ...extra })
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

const search = (phase, extra = {}) => ({
  deviceId: DEVICE.id, deviceName: DEVICE.name, platform: "linux", state: { phase, ...extra }, run: () => {},
})

test("message controls represent deliberate start, cancellation, continuation and explicit restart", () => {
  const page = rawPage([rawHit("/sample/one.jsonl")], { nextCursor: "a".repeat(16) + ".2", totalFiles: 3, truncated: true })
  const model = state => bodyResults(state, []).body
  assert.equal(model(search("idle")), undefined)
  assert.equal(model(search("ready")).action, "Search messages")
  assert.equal(model(search("searching")).action, "Cancel search")
  assert.equal(model(search("done", { page })).action, "Search more files")
  const pending = model(search("searching", { page }))
  assert.match(pending.note, /Searching messages/)
  assert.equal(pending.hits.length, 1)
  const stale = model(search("error", { page, restart: true, text: "Changed" }))
  assert.equal(stale.hits.length, 1)
  assert.equal(stale.action, "Search again")
  assert.match(stale.note, /Changed/)
  const offline = model(search("unavailable", { text: "Offline" }))
  assert.equal(offline.action, undefined)
  assert.equal(offline.note, "Offline")
})

test("empty, filtered, incomplete and already listed results do not imply the same outcome", () => {
  const page = rawPage([rawHit("/example/a.jsonl")])
  const complete = search("done", { page })
  assert.match(bodyResults(complete, [{ id: "s1" }]).body.note, /listed above/)
  assert.match(bodyResults(complete, [], () => false).body.note, /hidden by your session filters/)
  assert.equal(bodyResults(complete, [{ id: "s1", deviceId: "different" }]).hits.length, 1)
  const empty = rawPage([])
  assert.match(bodyResults(search("done", { page: empty }), []).body.note, /No messages matched/)
  for (const partial of [{ partialFiles: 1 }, { skippedFiles: 1 }, { nextCursor: "a".repeat(16) + ".2" }]) {
    const state = search("done", { page: { ...empty, ...partial, truncated: true } })
    assert.doesNotMatch(bodyResults(state, []).body.note, /No messages matched/)
  }
})

test("an index hit outside the visible list retains the correct revision and never opens a copied room", () => {
  const choices = []
  const relay = {
    roomId: "", selectedDeviceId: "desk", devices: [{ id: "desk", name: "desk", online: true, platform: "linux" }],
    rooms: [{ id: "same", deviceId: "other", online: true }], sessionsByDevice: {},
    selectRoom: () => assert.fail("wrong owner"), selectDevice: () => assert.fail("automatic change"),
    selectListedSession: item => choices.push(item), notify: text => choices.push(text),
  }
  const hit = { ...rawHit("/sample/one.jsonl"), deviceId: "desk", id: "same", clearedAt: 8, fileRevision: "rev8" }
  openBodySearchHit(relay, hit, () => choices.push("opened"))
  assert.equal(choices[0].id, "same")
  assert.equal(choices[0].deviceId, "desk")
  assert.equal(choices[0].clearedAt, 8)
  assert.equal(choices[0].fileRevision, "rev8")
  assert.equal(choices[1], "opened")
  const row = {
    id: "same", fileRevision: "rev9", name: "New", path: hit.session, cwd: hit.cwd,
    updatedAt: 1, firstMessage: "", active: false, online: false, clearedAt: 9,
  }
  openBodySearchHit({ ...relay, sessionsByDevice: { desk: [row] } }, hit, assert.fail)
  assert.match(choices[2], /list changed/)
  openBodySearchHit({ ...relay, selectedDeviceId: "elsewhere" }, hit, assert.fail)
  assert.equal(choices.length, 3)
})

test("palette matching considers every loaded row before applying a view limit, including first-message previews", () => {
  const input = {
    devices: [{ id: "desk", name: "desk", online: true, platform: "linux" }], rooms: [], attention: [],
    sessionsByDevice: { desk: Array.from({ length: 400 }, (_, i) => ({
      id: "s" + i, name: "Note " + i, path: "/f/" + i + ".jsonl", cwd: "/work", updatedAt: 500 - i,
      firstMessage: i === 399 ? "deep preview" : "", active: false, online: false,
    })) },
  }
  assert.equal(paletteSessionsOf(input).length, 50)
  assert.deepEqual(paletteSessionsOf({ ...input, query: "deep preview" }).map(row => row.id), ["s399"])
  assert.deepEqual(paletteSessionsOf({ ...input, query: "note 390" }).map(row => row.id), ["s390"])
})

test("the shared sidebar and palette expose the same message actions without starting automatic scans", () => {
  for (const file of ["pi/containers/CommandPaletteContainer.tsx", "pi/hooks/useSessionSidebar.ts"]) {
    const src = read(file)
    assert.match(src, /useBodySearch/)
    assert.match(src, /bodyResults/)
    assert.match(src, /useOlderSessionSearch/)
  }
  for (const file of ["pi/sidebar/components/SidebarSearchOverlay.tsx", "pi/mobile/MobileSearchPage.tsx"]) {
    const src = read(file)
    assert.match(src, /selectBodyHit/)
    assert.match(src, /SearchOlderSessions/)
    assert.match(src, /useSearchInput/)
  }
  assert.match(read("pi/containers/CursorUnifiedSidebar.tsx"), /useSessionSidebar/)
  assert.match(read("pi/mobile/useMobileSidebarData.ts"), /useSessionSidebar/)
  assert.doesNotMatch(read("pi/hooks/useBodySearch.ts"), /setTimeout|setInterval/)
})
