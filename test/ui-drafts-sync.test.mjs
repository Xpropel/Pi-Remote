// Cross-tab draft sync regression (UI low-risk: relay.md low-2 / perf-drafts.md low L4):
// With two tabs open on the same room, closing/switching a stale tab must not overwrite a newer draft;
// storage events adopt remote drafts only when the local editor has no unsaved changes.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import {
  DRAFTS_STORAGE_KEY,
  TAB_DRAFTS_KEY,
  clearTabDrafts,
  readEditorDraft,
  storedSessionDraftKeys,
  purgeSessionDrafts,
  tabDraftStore,
  DRAFT_IMAGES_STORAGE_KEY,
  createDraftActions,
  bindLegacyDraft,
  sessionDraftKey,
  dropSentDraftImages,
  withoutSentImages,
  clearDraftImages,
  onDraftPersistFailure,
  purgeDrafts,
  parseDraftTable,
  readDraftImages,
  readRoomDraft,
  reconcileRemoteDraft,
  roomDraftFromRaw,
  saveDraftImages,
  saveRoomDraft,
  sharedDraftChanged,
  shouldPersistDraft,
} from "../ui/src/relay/drafts.ts"
import { MAX_PENDING_IMAGES } from "../ui/src/chat/composerTools.ts"
import { SEND_IMAGE_MAX_CHARS } from "../ui/src/relay/transcript.ts"

test("async draft actions distinguish edits, competing settings and returning to a former selection", () => {
  const edits = createDraftActions()
  const before = edits.capture()
  assert.ok(before.unchanged())
  edits.edited()
  assert.ok(before.active())
  assert.ok(!before.unchanged())
  const first = edits.capture("model")
  const thinking = edits.capture("thinking")
  const newer = edits.capture("model")
  assert.ok(!first.active())
  assert.ok(thinking.unchanged())
  assert.ok(newer.active())
  edits.switched()
  edits.switched()
  assert.ok(!before.active())
  assert.ok(!newer.unchanged())
  assert.ok(!thinking.active())
  assert.ok(edits.capture().unchanged())
})

function fakeStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    get: (key) => (data.has(key) ? data.get(key) : null),
    set: (key, value) => {
      data.set(key, value)
      return true
    },
    remove: (key) => data.delete(key),
  }
}

test("roomDraftFromRaw: reads target room draft from storage event newValue; bad values fall back to empty", () => {
  const raw = JSON.stringify({ "room-a": { text: "written in another tab", at: 1 }, "room-b": { text: "other room", at: 2 } })
  assert.equal(roomDraftFromRaw(raw, "room-a"), "written in another tab")
  assert.equal(roomDraftFromRaw(raw, "room-missing"), "")
  assert.equal(roomDraftFromRaw(null, "room-a"), "")
  assert.equal(roomDraftFromRaw("{broken", "room-a"), "")
  assert.equal(roomDraftFromRaw(JSON.stringify({ "room-a": { text: "", at: 1 } }), "room-a"), "", "empty text entry treated as no draft")
})

test("reconcileRemoteDraft: adopts remote only when local is clean; preserves unsaved local edits", () => {
  // No local edit (current === base) -> adopt remote draft
  assert.deepEqual(reconcileRemoteDraft("old draft", "old draft", "new remote draft"), { adopt: true, draft: "new remote draft", base: "new remote draft" })
  // Local edit in progress (current !== base) -> keep local and base (last write wins later)
  assert.deepEqual(reconcileRemoteDraft("local half-typed", "old draft", "new remote draft"), { adopt: false, draft: "local half-typed", base: "old draft" })
  // Remote matches local -> align baseline only, skip re-render
  assert.deepEqual(reconcileRemoteDraft("same draft", "old draft", "same draft"), { adopt: false, draft: "same draft", base: "same draft" })
  // Remote cleared ("") while local is clean -> adopt clear
  assert.deepEqual(reconcileRemoteDraft("old draft", "old draft", ""), { adopt: true, draft: "", base: "" })
})

test("shouldPersistDraft: writes only when differing from baseline (prevents stale tab clobber)", () => {
  assert.equal(shouldPersistDraft("new draft", "old draft"), true)
  assert.equal(shouldPersistDraft("old draft", "old draft"), false)
  assert.equal(shouldPersistDraft("", "old draft"), true, "clearing deletes the draft and must persist")
})

test("stale tab scenario: tab A saves v2, tab B (still on v1) does not overwrite on close", () => {
  const tabA = fakeStore()
  const tabB = fakeStore()
  // Both tabs initially load v1 (base = v1)
  saveRoomDraft("room-x", "v1", tabA, 1000)
  saveRoomDraft("room-x", "v1", tabB, 1000)
  let baseB = "v1"
  let draftB = "v1"

  // Tab A saves v2 (sync into B's store to simulate shared localStorage)
  saveRoomDraft("room-x", "v2", tabA, 2000)
  tabB.set(DRAFTS_STORAGE_KEY, tabA.get(DRAFTS_STORAGE_KEY))
  assert.equal(readRoomDraft("room-x", tabB), "v2")

  // Tab B receives storage event: local is clean -> adopts v2
  const merged = reconcileRemoteDraft(draftB, baseB, roomDraftFromRaw(tabB.get(DRAFTS_STORAGE_KEY), "room-x"))
  baseB = merged.base
  if (merged.adopt) draftB = merged.draft
  assert.equal(draftB, "v2")

  // Close/switch: B matches base -> skips write so v2 stays intact
  if (shouldPersistDraft(draftB, baseB)) saveRoomDraft("room-x", draftB, tabB, 3000)
  assert.equal(readRoomDraft("room-x", tabB), "v2")
})

test("missed storage event still cannot clobber other tab: stale value with unchanged base skips write", () => {
  const store = fakeStore()
  saveRoomDraft("room-y", "v2", store, 2000) // written by another tab; event missed here
  let draft = "v1"
  let base = "v1"
  if (shouldPersistDraft(draft, base)) saveRoomDraft("room-y", draft, store, 3000)
  assert.equal(readRoomDraft("room-y", store), "v2", "stale tab must not overwrite newer draft")

  // Only writes once edited locally (draft !== base), last write wins
  draft = "v1 + local edit"
  assert.equal(shouldPersistDraft(draft, base), true)
  saveRoomDraft("room-y", draft, store, 3000)
  assert.equal(readRoomDraft("room-y", store), "v1 + local edit")
})

test("existing draft behavior unchanged: write/read/clear/evict", () => {
  const store = fakeStore()
  saveRoomDraft("room-a", "half written", store, 1000)
  saveRoomDraft("room-b", "other room text", store, 2000)
  assert.equal(readRoomDraft("room-a", store), "half written")
  assert.equal(readRoomDraft("room-b", store), "other room text")
  saveRoomDraft("room-a", "", store, 3000)
  assert.equal(readRoomDraft("room-a", store), "")
  assert.equal(readRoomDraft("room-b", store), "other room text")
  assert.equal(parseDraftTable(store.get(DRAFTS_STORAGE_KEY))["room-b"].text, "other room text")
})

test("wiring: useRelay listens to storage and guards writes with shouldPersistDraft", () => {
  const relay = fs.readFileSync(new URL("../ui/src/relay/useRelayDrafts.ts", import.meta.url), "utf8")
  assert.match(relay, /window\.addEventListener\("storage", onStorage\)/)
  assert.match(relay, /event\.key === DRAFTS_STORAGE_KEY/, "storage listener must handle draft key")
  assert.match(relay, /roomDraftFromRaw\(event\.newValue, key\)/)
  assert.match(relay, /reconcileRemoteDraft\(draftRef\.current, draftBaseRef\.current, remote\)/)
  assert.match(relay, /draftBaseRef\.current = merged\.base/)
  assert.match(relay, /if \(merged\.adopt\) \{\s*mode\.current = "shared"\s*setDraft\(merged\.draft\)/)
  // Both save paths check baseline first: persistDraftNow and 300ms debounce
  assert.match(relay, /if \(!shouldPersistDraft\(text, draftBaseRef\.current\)\) return/)
  assert.match(relay, /if \(!shouldPersistDraft\(draft, draftBaseRef\.current\)\) return/)
  // Re-reconcile after owner switch
  assert.match(relay, /owner === draftBaseOwnerRef\.current/)
  assert.match(relay, /draftBaseRef\.current = owner \? readEditorDraft\(owner\) : ""/)
})

/* ── UI low-risk 16: draft persistence failures are no longer silent ────── */

test("low-risk 16: persist failure returns false and reports once per room until a write succeeds", () => {
  const failing = fakeStore()
  failing.set = () => false
  const seen = []
  const off = onDraftPersistFailure((failure) => seen.push(failure.roomKey))
  try {
    assert.equal(saveRoomDraft("room-a", "half written", failing, 1), false)
    assert.equal(saveRoomDraft("room-a", "still typing", failing, 2), false)
    assert.deepEqual(seen, ["room-a"], "repeated failures for same room do not spam")
    assert.equal(saveRoomDraft("room-b", "other room", failing, 3), false)
    assert.deepEqual(seen, ["room-a", "room-b"], "distinct rooms each notify once")
  } finally {
    off()
  }
  assert.equal(saveRoomDraft("room-c", "after unsub", failing, 4), false)
  assert.deepEqual(seen, ["room-a", "room-b"], "no callbacks after unsubscribe")

  // A successful write clears the failure latch so future failures notify again
  const healthy = fakeStore()
  const seen2 = []
  const off2 = onDraftPersistFailure((failure) => seen2.push(failure.roomKey))
  try {
    assert.equal(saveRoomDraft("room-d", "ok first", healthy, 5), true)
    const failingAgain = fakeStore()
    failingAgain.set = () => false
    assert.equal(saveRoomDraft("room-d", "fails later", failingAgain, 6), false)
    assert.deepEqual(seen2, ["room-d"])
  } finally {
    off2()
  }
  // Existing read/write contract unchanged
  const store = fakeStore()
  assert.equal(saveRoomDraft("room-e", "normal", store, 7), true)
  assert.equal(readRoomDraft("room-e", store), "normal")
})

test("low-risk 16/17 wiring: ComposerContainer subscribes to persist failure and handles pending image restore/backup/cleanup", () => {
  const src = fs.readFileSync(new URL("../ui/src/pi/containers/ComposerContainer.tsx", import.meta.url), "utf8")
  assert.match(src, /onDraftPersistFailure\(/, "failure notice wired in composer")
  assert.match(src, /readDraftImages\(draftKey\)/, "restores pending images on mount/room switch")
  assert.match(src, /addPendingImages\(saved\)/, "restore goes through existing relay image entrypoint")
  assert.match(src, /saveDraftImages\(draftKey, pendingImages\)/, "saves session copy when images change")
  assert.doesNotMatch(src, /clearDraftImages\(\)/, "an empty composer must never clear all other rooms")
})

/* ── UI low-risk 17: persist pending images alongside text drafts ───────── */

test("low-risk 17: pending images saved per room in session storage; wrong room / bad data / unknown mime dropped", () => {
  const s = fakeStore()
  const png = { mimeType: "image/png", data: "QUJD" }
  const jpg = { mimeType: "image/jpg", data: "REVG" }
  assert.equal(saveDraftImages("room-a", [png, jpg], s, 10), true)
  // image/jpg normalized to image/jpeg matching send path
  assert.deepEqual(readDraftImages("room-a", s), [
    { mimeType: "image/png", data: "QUJD" },
    { mimeType: "image/jpeg", data: "REVG" },
  ])
  assert.deepEqual(readDraftImages("room-b", s), [], "other rooms cannot pick up this room's images")
  assert.equal(s.get(DRAFT_IMAGES_STORAGE_KEY) !== null, true)

  // Malformed records degrade to empty without throwing
  s.set(DRAFT_IMAGES_STORAGE_KEY, "{broken")
  assert.deepEqual(readDraftImages("room-a", s), [])
  s.set(DRAFT_IMAGES_STORAGE_KEY, JSON.stringify({ room: "room-a", images: [{ mimeType: "text/plain", data: "x" }, { mimeType: "image/png", data: "" }, "junk", null] }))
  assert.deepEqual(readDraftImages("room-a", s), [], "unknown mime / empty data / non-objects dropped")

  saveDraftImages("room-a", [png], s)
  clearDraftImages(s)
  assert.deepEqual(readDraftImages("room-a", s), [])
})

test("low-risk 17: image backup enforces count and total budget caps; write failure returns false", () => {
  const s = fakeStore()
  const many = Array.from({ length: MAX_PENDING_IMAGES + 3 }, (_, index) => ({ mimeType: "image/png", data: `img-${index}` }))
  assert.equal(saveDraftImages("room-a", many, s), true)
  assert.equal(readDraftImages("room-a", s).length, MAX_PENDING_IMAGES, "restores at most composer image limit")

  // Single image exceeding send limit is excluded (same contract as prepareSendImage)
  saveDraftImages("room-a", [{ mimeType: "image/png", data: "x".repeat(SEND_IMAGE_MAX_CHARS + 1) }], s)
  assert.deepEqual(readDraftImages("room-a", s), [])

  const failing = fakeStore()
  failing.set = () => false
  assert.equal(saveDraftImages("room-a", [{ mimeType: "image/png", data: "QUJD" }], failing), false)
})

test("an unreadable draft table cannot be overwritten and a failed delete stays unsaved", () => {
  const store = fakeStore()
  saveRoomDraft("keep", "first", store, 1)
  const failures = []
  const stop = onDraftPersistFailure(({ roomKey }) => failures.push(roomKey))
  try {
    assert.equal(saveRoomDraft("other", "text", { ...store, get: () => undefined }), false)
    assert.equal(saveRoomDraft("keep", "", { ...store, remove: () => false }), false)
    assert.equal(readRoomDraft("keep", store), "first")
    assert.deepEqual(failures, ["other", "keep"])
    assert.equal(saveRoomDraft("keep", "", store), true)
    assert.equal(saveRoomDraft("other", "text", store), true)
    assert.equal(readRoomDraft("keep", store), "")
    assert.equal(readRoomDraft("other", store), "text")
  } finally { stop() }
})

test("purging a batch preserves unrelated drafts and only clears matching pending images", () => {
  const text = fakeStore()
  const images = fakeStore()
  for (const id of ["x", "y", "keep"]) saveRoomDraft(id, id, text)
  saveDraftImages("keep", [{ type: "image", mimeType: "image/png", data: "YWJj" }], images)
  assert.equal(readDraftImages("keep", images).length, 1)
  assert.equal(purgeDrafts(new Set(["x", "y"]), text, images), true)
  assert.equal(readRoomDraft("x", text), "")
  assert.equal(readRoomDraft("y", text), "")
  assert.equal(readRoomDraft("keep", text), "keep")
  assert.equal(readDraftImages("keep", images).length, 1)
  assert.equal(purgeDrafts(new Set(["keep"]), text, images), true)
  assert.equal(images.data.size + text.data.size, 0)
})

test("a legacy draft is claimed exactly once and copied sessions then own independent text", () => {
  const store = fakeStore()
  const target = {deviceId:"A", accountId:"dev", relayId:"wss://host/"}
  const a = sessionDraftKey("id",target)
  const b = sessionDraftKey("id",{...target,deviceId:"B"})
  assert.equal(sessionDraftKey("id",null),"")
  saveRoomDraft("id","old",store,1)
  assert.equal(readRoomDraft(a,store),"old")
  assert.equal(bindLegacyDraft(a,store),true)
  assert.equal(readRoomDraft(b,store),"")
  assert.equal(readRoomDraft("id",store),"")
  saveRoomDraft(b,"new",store,2)
  assert.equal(roomDraftFromRaw(store.get(DRAFTS_STORAGE_KEY),a),"old")
  assert.equal(roomDraftFromRaw(store.get(DRAFTS_STORAGE_KEY),b),"new")
  assert.equal(readRoomDraft(sessionDraftKey("id",{...target,accountId:"other"}),store),"")
  assert.equal(readRoomDraft(sessionDraftKey("id",{...target,relayId:"wss://other/"}),store),"")
  assert(purgeDrafts(new Set([a]),store,fakeStore()))
  assert.equal(readRoomDraft(b,store),"new")
  assert.equal(readRoomDraft(a,store),"")
})

test("image drafts retain per-session copies and an old acknowledgement removes only the sent selection", () => {
  const store = fakeStore()
  const a = {mimeType:"image/png", data:"QUJD"}
  const repeat = {...a}
  assert.ok(saveDraftImages("a",[a,repeat],store,10))
  assert.ok(saveDraftImages("b",[a],store,20))
  assert.ok(saveDraftImages("c",[],store,30))
  const restored = readDraftImages("a",store)
  assert.deepEqual(restored,[a,repeat])
  assert.deepEqual(withoutSentImages(restored,[a]),[repeat])
  assert.ok(dropSentDraftImages("a",[a],store))
  assert.deepEqual(readDraftImages("a",store),[repeat])
  assert.deepEqual(readDraftImages("b",store),[a])
  assert.ok(purgeDrafts(new Set(["b"]),fakeStore(),store))
  assert.deepEqual(readDraftImages("b",store),[])
  assert.deepEqual(readDraftImages("a",store),[repeat])
  assert.ok(saveDraftImages("a",[],store))
  assert.equal(store.get(DRAFT_IMAGES_STORAGE_KEY),null)
})

test("failed image storage reads cannot overwrite an unrelated draft and a full tab preserves every earlier batch", () => {
  const store = fakeStore()
  const png = {mimeType:"image/png", data:"QUJD"}
  for (let i=0; i<10; i++) assert.equal(saveDraftImages("slot"+i,[png],store),true)
  assert.equal(saveDraftImages("extra",[png],store),false)
  assert.deepEqual(readDraftImages("slot0",store),[png])
  const inaccessible = {...store, get:()=>undefined}
  assert.equal(saveDraftImages("slot0",[],inaccessible),false)
  assert.equal(dropSentDraftImages("slot0",[png],inaccessible),false)
  assert.deepEqual(readDraftImages("slot0",store),[png])
})

test("separate tab edits follow their own project and login cleanup without discarding a sibling project", t => {
  const browser = () => {
    const data = new Map()
    return {
      getItem: key => data.get(key) ?? null,
      setItem: (key, value) => data.set(key, value),
      removeItem: key => data.delete(key),
    }
  }
  const original = globalThis.window
  const shared = browser(), tab = browser()
  globalThis.window = { localStorage: shared, sessionStorage: tab }
  t.after(() => {
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  })
  const home = { relayId: "one", accountId: "admin", deviceId: "host" }
  const other = sessionDraftKey("same", { ...home, deviceId: "other" })
  const mine = sessionDraftKey("same", home)
  const recent = sessionDraftKey("same", { ...home, clearedAt: 90 })
  assert(saveRoomDraft(mine, "common"))
  assert(saveRoomDraft(other, "different project", tabDraftStore()))
  assert(saveRoomDraft(mine, "edited here", tabDraftStore()))
  assert(saveRoomDraft(recent, "restored version", tabDraftStore()))
  assert.equal(readRoomDraft(mine), "common")
  assert.equal(readEditorDraft(mine), "edited here")
  assert.equal(readEditorDraft(other), "different project")
  assert.ok(storedSessionDraftKeys().includes(other))
  assert.deepEqual(Object.keys(JSON.parse(shared.getItem(DRAFTS_STORAGE_KEY))), [mine])
  assert.equal(shared.getItem(TAB_DRAFTS_KEY), null)
  assert(purgeSessionDrafts(["same"], home, new Set(), new Map([["same", 90]])))
  assert.equal(readRoomDraft(mine), "")
  assert.equal(readEditorDraft(mine), "")
  assert.equal(readEditorDraft(other), "different project")
  assert.equal(readEditorDraft(recent), "restored version")
  clearTabDrafts()
  assert.equal(tab.getItem(TAB_DRAFTS_KEY), null)
  assert.equal(readEditorDraft(other), "")
})

test("separate tab edits report unavailable storage and keep the existing pruning rules", () => {
  const store = fakeStore()
  const tab = tabDraftStore(store)
  for (let i = 1; i <= 45; i++) assert(saveRoomDraft("edit" + i, String(i), tab, i))
  assert.equal(readRoomDraft("edit1", tab), "")
  assert.equal(readRoomDraft("edit45", tab), "45")
  const prior = store.get(TAB_DRAFTS_KEY)
  const notices = []
  const off = onDraftPersistFailure(({ roomKey }) => notices.push(roomKey))
  try {
    const unavailable = tabDraftStore({ ...store, get: () => undefined })
    assert.equal(saveRoomDraft("late", "edited", unavailable), false)
    assert.equal(saveRoomDraft("late", "edited twice", unavailable), false)
    assert.deepEqual(notices, ["late"])
    assert.equal(store.get(TAB_DRAFTS_KEY), prior)
    assert(saveRoomDraft("late", "retained", tab))
    assert.equal(readRoomDraft("late", tab), "retained")
  } finally { off() }
})

test("only successful reads establish whether another tab has changed a draft", () => {
  const shared = fakeStore()
  assert(saveRoomDraft("before", "saved", shared))
  assert.equal(sharedDraftChanged("before", "saved", "edited", shared), false)
  assert.equal(sharedDraftChanged("before", "", "saved", shared), false)
  assert.equal(sharedDraftChanged("before", "", "local", shared), true)
  assert.equal(sharedDraftChanged("before", "saved", "edited", { ...shared, get: () => undefined }), false)
  assert.equal(sharedDraftChanged("absent", "prior", "edited", shared), true)
})
