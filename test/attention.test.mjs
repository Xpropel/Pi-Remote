// P3-6 / R2-4 attention aggregation: pure derivations (multiple signals coexisting /
// auto-removal on clear / active room never produces unread / uiPrompt fallback dedup /
// navigation target / per-device aggregation) + presence dot semantic table.
// Pure Node test (neither attention.ts nor presence.ts depends on DOM).
import test from "node:test"
import assert from "node:assert/strict"
const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let attentionCountByDevice, attentionCountOf, attentionForRoom, indexRoomAttention, attentionItemsOf, attentionRoomTitle, emptyRoomTurnTracker, forgetRoomTurnEnd, forgetRoomTurnEnds, roomAttentionSeedOf, roomTurnEndsOf, roomTurnSeedsOf, seedRoomTurnEnds, trackRoomEventEdge, trackRoomListEdges, trackRoomOfflineEdge
let attentionDotOf, parseRooms, dialogStatusPhrase, roomEventPhrase, roomStatusLine, cleanSessionTitleText, truncateCodePoints, SESSION_TITLE_MAX
try {
  ;({
    attentionCountByDevice,
    attentionCountOf,
    attentionForRoom,
    indexRoomAttention,
    attentionItemsOf,
    attentionRoomTitle,
    emptyRoomTurnTracker,
    forgetRoomTurnEnd,
    forgetRoomTurnEnds,
    roomAttentionSeedOf,
    roomTurnEndsOf,
    roomTurnSeedsOf,
    seedRoomTurnEnds,
    trackRoomEventEdge,
    trackRoomListEdges,
    trackRoomOfflineEdge,
  } = await import("../ui/src/relay/attention.ts"))
  ;({ attentionDotOf } = await import("../ui/src/relay/presence.ts"))
  ;({ parseRooms } = await import("../ui/src/relay/devices.ts"))
  ;({ dialogStatusPhrase, roomEventPhrase, roomStatusLine } = await import("../ui/src/relay/roomStatus.ts"))
  ;({ cleanSessionTitleText, truncateCodePoints, SESSION_TITLE_MAX } = await import("../ui/src/relay/titleText.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

function room(id, extra = {}) {
  return {
    id,
    label: null,
    name: null,
    firstMessage: null,
    cwd: `/work/${id}`,
    online: true,
    busy: false,
    viewers: 1,
    lastActivity: 0,
    deviceId: "dev-1",
    ...extra,
  }
}

function snapshot(extra = {}) {
  return {
    currentRoomId: "room-a",
    rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta" })],
    dialogs: [],
    uiPrompt: null,
    turnEnd: null,
    selectedDevice: { id: "dev-1", name: "My PC", online: true },
    ...extra,
  }
}

const DIALOGS = [
  { dialogId: "d-2", kind: "input", startedAt: 200 },
  { dialogId: "d-1", kind: "confirm", title: "Delete this file?", startedAt: 100 },
]

test("an empty authoritative inbox skips room scans without hiding non-ledger signals", () => {
  let reads = 0
  const rooms = [{ ...room("room-a"), get previewOnly() { reads++; return false } }]
  const clean = snapshot({ rooms, inbox: [] })
  assert.deepEqual(attentionItemsOf(clean), [])
  assert.equal(reads, 0)
  const prompt = { kind: "confirm", title: "Answer", startedAt: 1 }
  assert.equal(attentionItemsOf({ ...clean, uiPrompt: prompt })[0].kind, "waiting")
  assert.equal(attentionItemsOf({ ...clean, dialogs: [{ ...prompt, dialogId: "one" }] })[0].kind, "waiting")
  const end = { roomId: "room-b", seq: 3, at: 42, error: true }
  assert.equal(attentionItemsOf({ ...clean, turnEnd: end })[0].kind, "error")
  assert.equal(attentionItemsOf({ ...clean, roomTurnEnds: [end] })[0].kind, "error")
  assert.equal(attentionItemsOf({ ...clean, selectedDevice: { ...clean.selectedDevice, online: false } })[0].kind, "device-offline")
  assert.equal(attentionItemsOf(snapshot({ rooms: [room("room-b", { waitingPrompt: prompt })] }))[0].kind, "waiting")
})

test("multiple signals coexist: dialog + other-room error + device offline ordered stably by priority", () => {
  const items = attentionItemsOf(
    snapshot({
      dialogs: DIALOGS,
      turnEnd: { seq: 7, at: 300, roomId: "room-b", error: true },
      selectedDevice: { id: "dev-1", name: "My PC", online: false },
    }),
  )
  assert.equal(attentionCountOf(items), 4)
  assert.deepEqual(
    items.map((item) => item.kind),
    ["waiting", "waiting", "error", "device-offline"],
  )
  // waiting items tie-break chronologically (earliest first)
  assert.deepEqual(
    items.slice(0, 2).map((item) => item.dialogId),
    ["d-1", "d-2"],
  )
  // Dialogs with a title use the title; untitled ones fall back to copy by kind
  assert.equal(items[0].detail, "Waiting for your response: Delete this file?")
  assert.equal(items[1].detail, "Waiting for your input")
  assert.equal(items[2].title, "Session Beta")
  assert.equal(items[3].title, "My PC")
})

test("items auto-remove when signals clear: closing dialog / reconnecting device / clearing turn end", () => {
  const full = snapshot({
    dialogs: DIALOGS,
    turnEnd: { seq: 7, at: 300, roomId: "room-b", error: true },
    selectedDevice: { id: "dev-1", name: "My PC", online: false },
  })
  assert.equal(attentionItemsOf(full).length, 4)
  assert.deepEqual(attentionItemsOf(snapshot()), [])
  // Closing one dialog keeps the other
  const oneClosed = attentionItemsOf(snapshot({ dialogs: [DIALOGS[0]] }))
  assert.deepEqual(oneClosed.map((item) => item.dialogId), ["d-2"])
  // Device back online removes only the device item
  const backOnline = attentionItemsOf(snapshot({ dialogs: DIALOGS, selectedDevice: { id: "dev-1", name: "My PC", online: true } }))
  assert.equal(backOnline.some((item) => item.kind === "device-offline"), false)
  assert.equal(backOnline.length, 2)
})

test("current-room turn end creates no unread; other-room done/error emit entries", () => {
  const ownDone = attentionItemsOf(snapshot({ turnEnd: { seq: 1, at: 10, roomId: "room-a", error: false } }))
  assert.equal(ownDone.some((item) => item.key.startsWith("turn:")), false)
  const ownError = attentionItemsOf(snapshot({ turnEnd: { seq: 1, at: 10, roomId: "room-a", error: true } }))
  assert.equal(ownError.some((item) => item.key.startsWith("turn:")), false)

  const otherDone = attentionItemsOf(snapshot({ turnEnd: { seq: 2, at: 20, roomId: "room-b", error: false } }))
  assert.equal(otherDone.length, 1)
  assert.equal(otherDone[0].kind, "done")
  assert.equal(otherDone[0].detail, "Turn completed, not yet viewed")
  const otherError = attentionItemsOf(snapshot({ turnEnd: { seq: 3, at: 30, roomId: "room-b", error: true } }))
  assert.equal(otherError[0].kind, "error")
  assert.equal(otherError[0].detail, "Turn errored, not yet viewed")
})

test("navigation targets: dialog targets current room + dialogId, other-room turn targets its room, device item carries deviceId", () => {
  const items = attentionItemsOf(
    snapshot({
      dialogs: DIALOGS,
      turnEnd: { seq: 7, at: 300, roomId: "room-b", error: false },
      selectedDevice: { id: "dev-1", name: "My PC", online: false },
    }),
  )
  const dialog = items.find((item) => item.dialogId === "d-1")
  assert.equal(dialog.roomId, "room-a")
  assert.equal(dialog.deviceId, "dev-1")
  const turn = items.find((item) => item.kind === "done")
  assert.equal(turn.roomId, "room-b")
  assert.equal(turn.deviceId, "dev-1")
  assert.equal(turn.key, "turn:room-b:7")
  const device = items.find((item) => item.kind === "device-offline")
  assert.equal(device.deviceId, "dev-1")
  assert.equal(device.dialogId, null)
})

test("uiPrompt only falls back when dialogs is empty (never double-counted)", () => {
  const fallback = attentionItemsOf(snapshot({ uiPrompt: { kind: "confirm", title: "Continue?", startedAt: 50 } }))
  assert.equal(fallback.length, 1)
  assert.equal(fallback[0].kind, "waiting")
  assert.equal(fallback[0].key, "prompt:room-a")
  assert.equal(fallback[0].detail, "Continue?")

  const withDialogs = attentionItemsOf(
    snapshot({ dialogs: DIALOGS, uiPrompt: { kind: "confirm", title: "Continue?", startedAt: 50 } }),
  )
  assert.equal(withDialogs.some((item) => item.key.startsWith("prompt:")), false)
  assert.equal(withDialogs.length, 2)
})

test("attentionForRoom picks highest-priority item; device items do not attach to rows; unknown room returns null", () => {
  const items = attentionItemsOf(
    snapshot({
      dialogs: DIALOGS,
      turnEnd: { seq: 7, at: 300, roomId: "room-b", error: false },
      selectedDevice: { id: "dev-1", name: "My PC", online: false },
    }),
  )
  assert.equal(attentionForRoom(items, "room-a")?.kind, "waiting")
  assert.equal(attentionForRoom(items, "room-b")?.kind, "done")
  assert.equal(attentionForRoom(items, "room-zzz"), null)
  assert.equal(attentionForRoom(items, ""), null)
  // Device-offline alone does not attach a dot to the active room (device status renders in group headers)
  const deviceOnly = attentionItemsOf(snapshot({ selectedDevice: { id: "dev-1", name: "My PC", online: false } }))
  assert.equal(attentionForRoom(deviceOnly, "room-a"), null)
})

test("attentionCountByDevice aggregates by owning device, including device-offline items", () => {
  const items = attentionItemsOf(
    snapshot({
      dialogs: DIALOGS,
      turnEnd: { seq: 7, at: 300, roomId: "room-b", error: true },
      selectedDevice: { id: "dev-1", name: "My PC", online: false },
    }),
  )
  const counts = attentionCountByDevice(items)
  assert.equal(counts.get("dev-1"), 4)
  assert.equal(counts.size, 1)
})

test("attentionRoomTitle follows the same priority as roomTitle", () => {
  assert.equal(attentionRoomTitle(room("r1", { label: "My PC", name: "Session Name" })), "Session Name", "room label is not title input")
  assert.equal(attentionRoomTitle(room("r1b", { label: "My PC", firstMessage: "First msg" })), "First msg")
  assert.equal(attentionRoomTitle(room("r2", { name: "Session Name", firstMessage: "First msg" })), "Session Name")
  assert.equal(attentionRoomTitle(room("r3", { firstMessage: "First msg" })), "First msg")
  assert.equal(attentionRoomTitle(room("r4", { cwd: "/work/project-x" })), "project-x")
  assert.equal(attentionRoomTitle(null), "Sessions")
})

/* ── B-1 integration chain: frames -> tracker -> snapshot -> list ───────────
 * Previously other-room done/error only had pure unit tests with hand-crafted turnEnd.
 * Below simulates useRelay's real feeding order: room_list roster (with busy flags) and
 * other-room room_event frames (fed to tracker before room filtering drops them). */

const roomsWith = (bBusy, aBusy = false) => [room("room-a", { busy: aBusy }), room("room-b", { busy: bBusy })]
const itemsFromTracker = (tracker, extra = {}) => attentionItemsOf(snapshot({ roomTurnEnds: roomTurnEndsOf(tracker), ...extra }))

test("integration B-1: other-room busy edge (room_list sequence) -> emits other-room done", () => {
  let tracker = emptyRoomTurnTracker()
  // First roster only sets baseline: B starts idle so no synthetic "just finished" entry
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1000)
  assert.deepEqual(itemsFromTracker(tracker), [])
  // B starts (rising edge) -> B finishes (falling edge): settled entry appears
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1100)
  assert.deepEqual(itemsFromTracker(tracker), [])
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1200)
  const items = itemsFromTracker(tracker)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, "done")
  assert.equal(items[0].roomId, "room-b")
  assert.equal(items[0].title, "Session Beta")
  assert.equal(items[0].at, 1200)
  // Duplicate roster produces no duplicate entry
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1300)
  assert.equal(roomTurnEndsOf(tracker).length, 1)
})

test("integration B-1: other-room error event + roster falling edge -> emits other-room error", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1000)
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1100)
  // Other-room room_event passes through tracker before room filtering drops it
  tracker = trackRoomEventEdge(
    tracker,
    "room-b",
    { type: "message_end", message: { role: "assistant", stopReason: "error" } },
    "room-a",
    1150,
  )
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1200)
  const items = itemsFromTracker(tracker)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, "error")
  assert.equal(items[0].detail, "Turn errored, not yet viewed")
})

test("integration B-1: other-room agent_settled falling edge (without roster) + stream error -> error entry", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1000)
  tracker = trackRoomEventEdge(tracker, "room-b", { type: "message_update", assistantMessageEvent: { type: "error" } }, "room-a", 1100)
  tracker = trackRoomEventEdge(tracker, "room-b", { type: "agent_settled" }, "room-a", 1200)
  const items = itemsFromTracker(tracker)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, "error")
  // Duplicate settled does not emit a second entry (busy baseline is already false)
  tracker = trackRoomEventEdge(tracker, "room-b", { type: "agent_settled" }, "room-a", 1300)
  assert.equal(roomTurnEndsOf(tracker).length, 1)
})

test("integration B-1: active-room edges emit nothing; aborted other-room turn does not count as done", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(false, false), "room-a", 1000)
  // Active room A finishing emits nothing in tracker (handled by turnEnd / badge)
  tracker = trackRoomListEdges(tracker, roomsWith(false, true), "room-a", 1100)
  tracker = trackRoomListEdges(tracker, roomsWith(false, false), "room-a", 1200)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  // B aborted locally: stopReason=aborted + falling edge produces no "done" entry
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1300)
  tracker = trackRoomEventEdge(
    tracker,
    "room-b",
    { type: "message_end", message: { role: "assistant", stopReason: "aborted" } },
    "room-a",
    1400,
  )
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1500)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
})

test("integration B-1: entering room clears entry, new turn drops stale entry, going offline does not fabricate done", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1000)
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1100)
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1200)
  assert.equal(itemsFromTracker(tracker).length, 1)
  // Even before forget, derivation excludes the active room
  assert.equal(itemsFromTracker(tracker, { currentRoomId: "room-b" }).length, 0)
  tracker = forgetRoomTurnEnd(tracker, "room-b")
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  // B finishes another turn -> entry returns; rising edge clears stale entry
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1300)
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1400)
  assert.equal(roomTurnEndsOf(tracker).length, 1)
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1500)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  // Disconnecting mid-turn emits no done entry, and later idle rosters do not backfill one
  tracker = trackRoomOfflineEdge(tracker, "room-b")
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1600)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
})

test("integration B-1: when turnEnd and roomTurnEnds both target the same room, only one entry emits (turnEnd wins)", () => {
  const items = attentionItemsOf(
    snapshot({
      turnEnd: { seq: 9, at: 500, roomId: "room-b", error: true },
      roomTurnEnds: [{ seq: 3, at: 400, roomId: "room-b", error: false }],
    }),
  )
  const turns = items.filter((item) => item.key.startsWith("turn:"))
  assert.equal(turns.length, 1)
  assert.equal(turns[0].kind, "error")
  assert.equal(turns[0].key, "turn:room-b:9")
})

/* ── R3-1 recovery channel: relay turn-summary seeds ───────────────────────
 * Simulates a page reload following useRelay's feeding order: fresh tracker sees
 * roster edges first (baseline only), then consumes roomTurnSeedsOf from raw roster
 * entries. Also checks dual-arrival dedup and room_attention clear semantics. */

test("integration R3-1: reload simulation — empty tracker restores other-room done/error from roster seeds", () => {
  const rawRoster = [
    { id: "room-a", busy: false, lastTurnEnd: null },
    { id: "room-b", busy: false, lastTurnEnd: { kind: "done", at: 2000 } },
    { id: "room-c", busy: false, lastTurnEnd: { kind: "error", at: 2100 } },
  ]
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, [room("room-a"), room("room-b"), room("room-c")], "room-a", 3000)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  tracker = seedRoomTurnEnds(tracker, roomTurnSeedsOf(rawRoster), "room-a")
  const items = attentionItemsOf(
    snapshot({
      rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta" }), room("room-c", { name: "Session Gamma" })],
      roomTurnEnds: roomTurnEndsOf(tracker),
    }),
  )
  assert.equal(items.length, 2)
  const done = items.find((i) => i.roomId === "room-b")
  const err = items.find((i) => i.roomId === "room-c")
  assert.equal(done.kind, "done")
  assert.equal(done.at, 2000)
  assert.equal(err.kind, "error")
  assert.equal(err.detail, "Turn errored, not yet viewed")
})

test("integration R3-1: dual arrival emits once — first arrival wins over older seed, newer seed keeps record", () => {
  // Live edge recorded at 1200; older relay summary at 1150 arrives later via seed
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1000)
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 1100)
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1200)
  tracker = seedRoomTurnEnds(tracker, [{ roomId: "room-b", kind: "done", at: 1150 }], "room-a")
  const ends = roomTurnEndsOf(tracker)
  assert.equal(ends.length, 1)
  assert.equal(ends[0].at, 1200, "first arrival wins: live edge record is not overwritten by older seed")
  assert.equal(itemsFromTracker(tracker).length, 1)
  // Reverse: seed arrives first, subsequent idle roster produces no edge and does not overwrite
  let t2 = seedRoomTurnEnds(emptyRoomTurnTracker(), [{ roomId: "room-b", kind: "error", at: 2000 }], "room-a")
  t2 = trackRoomListEdges(t2, roomsWith(false), "room-a", 2100)
  assert.equal(roomTurnEndsOf(t2).length, 1)
  assert.equal(roomTurnEndsOf(t2)[0].error, true)
  assert.equal(roomTurnEndsOf(t2)[0].at, 2000)
})

test("integration R3-1: room_attention semantics — null clears, cleared does not resurrect, skips active room & bad frames", () => {
  let tracker = seedRoomTurnEnds(emptyRoomTurnTracker(), [{ roomId: "room-b", kind: "done", at: 2000 }], "room-a")
  assert.equal(roomTurnEndsOf(tracker).length, 1)
  // Another viewer entered the room -> relay broadcasts null -> local forget clears it
  const cleared = roomAttentionSeedOf("room-b", null)
  assert.deepEqual(cleared, { roomId: "room-b", seed: null })
  tracker = forgetRoomTurnEnd(tracker, cleared.roomId)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  // Subsequent roster with null summary does not resurrect the cleared entry
  tracker = seedRoomTurnEnds(tracker, roomTurnSeedsOf([{ id: "room-b", busy: false, lastTurnEnd: null }]), "room-a")
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  // Active room summary is never seeded
  const t2 = seedRoomTurnEnds(emptyRoomTurnTracker(), [{ roomId: "room-a", kind: "done", at: 2000 }], "room-a")
  assert.deepEqual(roomTurnEndsOf(t2), [])
  // Invalid frames/entries are ignored
  assert.equal(roomAttentionSeedOf("room-b", { kind: "weird", at: 1 }), null)
  assert.equal(roomAttentionSeedOf("", { kind: "done", at: 1 }), null)
  assert.deepEqual(roomTurnSeedsOf([{ id: "room-b", lastTurnEnd: { kind: "weird", at: 1 } }, null, { id: "room-c" }]), [])
  // Valid frame extracted by roomAttentionSeedOf seeds via the same path
  const withRec = roomAttentionSeedOf("room-b", { kind: "error", at: 2200 })
  const t3 = seedRoomTurnEnds(emptyRoomTurnTracker(), [withRec.seed], "room-a")
  assert.equal(roomTurnEndsOf(t3)[0].error, true)
})

test("integration R3-1: rising edge of a new turn clears seeded record (stale 'done' does not resurrect)", () => {
  let tracker = emptyRoomTurnTracker()
  tracker = trackRoomListEdges(tracker, roomsWith(false), "room-a", 1900)
  tracker = seedRoomTurnEnds(tracker, [{ roomId: "room-b", kind: "done", at: 2000 }], "room-a")
  assert.equal(roomTurnEndsOf(tracker).length, 1)
  // B starts a new turn: busy rising edge clears old entry; relay clears summary in the same frame
  tracker = trackRoomListEdges(tracker, roomsWith(true), "room-a", 2100)
  assert.deepEqual(roomTurnEndsOf(tracker), [])
  tracker = seedRoomTurnEnds(tracker, roomTurnSeedsOf([{ id: "room-b", busy: true, lastTurnEnd: null }]), "room-a")
  assert.deepEqual(roomTurnEndsOf(tracker), [])
})

test("presence dot semantic table: attention overrides running / online", () => {
  assert.deepEqual(attentionDotOf({ item: { kind: "waiting" }, busy: true, online: true }), {
    tone: "warning",
    pulse: true,
    label: "Waiting for your response",
  })
  assert.deepEqual(attentionDotOf({ item: { kind: "error" }, busy: false, online: true }), {
    tone: "danger",
    pulse: false,
    label: "Turn failed",
  })
  assert.deepEqual(attentionDotOf({ item: { kind: "done" }, busy: false, online: true }), {
    tone: "success",
    pulse: false,
    label: "Completed, unread",
  })
  assert.deepEqual(attentionDotOf({ item: { kind: "device-offline" }, busy: false, online: false }), {
    tone: "danger",
    pulse: false,
    label: "Device not connected",
  })
  assert.deepEqual(attentionDotOf({ item: null, busy: true, online: true }), { tone: "success", pulse: true, label: "Running" })
  assert.deepEqual(attentionDotOf({ item: null, busy: false, online: false }), { tone: "muted", pulse: false, label: "Ended" })
  assert.deepEqual(attentionDotOf({ item: null, busy: false, online: true }), { tone: "success", pulse: false, label: "Online" })
})

/* ── P9 A: room.dialogs waiting summary (spec §3.5) ────────────────────────
 * Verifies attentionItemsOf step 1b: emission, no active-room duplication, offline
 * suppression, waitingPrompt fallback only when waiting is empty, legacy compatibility,
 * and parseRooms validation (max 8 entries, non-empty string dialogId, drop invalid). */

const WAITING = [
  { dialogId: "dlg-1", kind: "confirm", title: "Allow npm test?", startedAt: 900, answerable: true },
  { dialogId: "dlg-2", kind: "input", startedAt: 950 },
]

test("P9 A: other-room waiting entries emit (session title, answerable forwarded, ordered before turn results)", () => {
  const items = attentionItemsOf(
    snapshot({
      rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta", waiting: WAITING })],
      roomTurnEnds: [{ seq: 1, at: 800, roomId: "room-b", error: false }],
    }),
  )
  const waiting = items.filter((i) => i.kind === "waiting")
  assert.deepEqual(
    waiting.map((i) => [i.key, i.roomId, i.deviceId, i.title]),
    [
      ["dialog:room-b:dlg-1", "room-b", "dev-1", "Session Beta"],
      ["dialog:room-b:dlg-2", "room-b", "dev-1", "Session Beta"],
    ],
  )
  assert.equal(waiting[0].detail, "Allow npm test?", "waiting title is used as detail")
  assert.equal(waiting[1].detail, "A popup is waiting for your response", "untitled falls back to generic copy")
  assert.equal(waiting[0].answerable, true)
  assert.equal(waiting[1].answerable, false)
  assert.equal(waiting[0].at, 900)
  assert.deepEqual(items.map((i) => i.kind), ["waiting", "waiting", "done"], "waiting has top priority while keeping other-room done")
})

test("P9 A: active room is not double-counted (live dialogs only; room waiting summary ignored)", () => {
  const items = attentionItemsOf(
    snapshot({
      dialogs: DIALOGS,
      rooms: [room("room-a", { name: "Session Alpha", waiting: WAITING }), room("room-b", { name: "Session Beta" })],
    }),
  )
  assert.equal(items.filter((i) => i.kind === "waiting").length, 2, "counts only the 2 live dialogs")
  assert.ok(items.every((i) => i.roomId === "room-a"))
})

test("P9 A: offline rooms emit no waiting entries (even with stale waiting data)", () => {
  const items = attentionItemsOf(
    snapshot({
      rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta", online: false, waiting: WAITING })],
    }),
  )
  assert.deepEqual(items, [])
})

test("P9 A: waitingPrompt fallback only fires when waiting is empty (no double counting)", () => {
  const prompt = { kind: "confirm", title: "A confirm dialog is waiting on the computer", at: 700 }
  const withWaiting = attentionItemsOf(
    snapshot({
      rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta", waiting: WAITING, waitingPrompt: prompt })],
    }),
  )
  assert.equal(withWaiting.filter((i) => i.kind === "waiting").length, 2, "non-empty waiting suppresses waitingPrompt")
  const fallback = attentionItemsOf(
    snapshot({
      rooms: [room("room-a", { name: "Session Alpha" }), room("room-b", { name: "Session Beta", waiting: [], waitingPrompt: prompt })],
    }),
  )
  assert.equal(fallback.length, 1)
  assert.deepEqual([fallback[0].key, fallback[0].detail, fallback[0].at, fallback[0].answerable], [
    "prompt:room-b",
    "A confirm dialog is waiting on the computer",
    700,
    false,
  ])
})

test("P9 A: omitting new fields preserves legacy output", () => {
  const base = snapshot({ turnEnd: { seq: 3, at: 300, roomId: "room-b", error: true } })
  const cloned = { ...base, rooms: base.rooms.map((r) => ({ ...r })) }
  assert.deepEqual(attentionItemsOf(base), attentionItemsOf(cloned))
})

test("P9 A: room_list waiting/waitingPrompt validation (max 8, non-empty dialogId, drop invalid)", () => {
  const [parsed] = parseRooms([
    {
      id: "room-b",
      online: true,
      waiting: [
        ...Array.from({ length: 10 }, (_, k) => ({ dialogId: `d${k}`, kind: "confirm", startedAt: k })),
        { dialogId: "", kind: "confirm" },
        { kind: "input" },
        "not-a-record",
      ],
      waitingPrompt: { kind: "", title: "Legacy signal", at: 5 },
    },
  ])
  assert.equal(parsed.waiting.length, 8, "capped at 8 (protocol limits.dialogSlotsMax)")
  assert.deepEqual(parsed.waiting.map((w) => w.dialogId), ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"])
  assert.deepEqual(parsed.waitingPrompt, { kind: "", title: "Legacy signal", at: 5 })
  const [empty] = parseRooms([{ id: "room-c", online: true, waiting: [], waitingPrompt: null }])
  assert.deepEqual(empty.waiting, [])
  assert.equal(empty.waitingPrompt, null)
  const [legacy] = parseRooms([{ id: "room-d", online: true }])
  assert.equal(legacy.waiting, undefined, "legacy relay without field stays undefined (distinct from empty)")
  assert.equal(legacy.waitingPrompt, undefined)
  const [badPrompt] = parseRooms([{ id: "room-e", waitingPrompt: "oops" }])
  assert.equal(badPrompt.waitingPrompt, null)
})

/* ---------- Design D §2.2: single-line roomStatusLine ---------- */

const SL_NOW = 1_700_000_000_000
const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

test("status line · offline: appends relative time when present; bare Ended otherwise; overrides stale waiting", () => {
  assert.deepEqual(roomStatusLine({ online: false, busy: false, lastActivity: SL_NOW - 5 * MIN }, SL_NOW), { text: "Ended · 5 minutes ago", tone: "offline" })
  assert.deepEqual(roomStatusLine({ online: false, busy: false, lastActivity: 0 }, SL_NOW), { text: "Ended", tone: "offline" })
  assert.deepEqual(
    roomStatusLine({ online: false, busy: false, lastActivity: SL_NOW - MIN, waiting: [{ kind: "confirm", startedAt: SL_NOW - MIN }] }, SL_NOW),
    { text: "Ended · 1 minute ago", tone: "offline" },
  )
})

test("status line · waiting: picks earliest entry, copy mapped by kind", () => {
  assert.deepEqual(
    roomStatusLine({ online: true, busy: true, waiting: [{ kind: "input", startedAt: SL_NOW - MIN }, { kind: "confirm", startedAt: SL_NOW - 5 * MIN }] }, SL_NOW),
    { text: "Waiting for your confirmation · 5 minutes ago", tone: "waiting" },
    "waiting overrides busy; earliest is confirm",
  )
  assert.equal(roomStatusLine({ online: true, busy: false, waiting: [{ kind: "select", startedAt: SL_NOW - 2 * MIN }] }, SL_NOW).text, "Waiting for your selection · 2 minutes ago")
  assert.equal(roomStatusLine({ online: true, busy: false, waiting: [{ kind: "input", startedAt: SL_NOW - 45_000 }] }, SL_NOW).text, "Waiting for your input · Just now")
  assert.equal(roomStatusLine({ online: true, busy: false, waiting: [{ kind: "editor", startedAt: SL_NOW - 45_000 }] }, SL_NOW).text, "Waiting for your input · Just now")
  assert.equal(roomStatusLine({ online: true, busy: false, waiting: [{ kind: "mystery", startedAt: SL_NOW - 45_000 }] }, SL_NOW).text, "Waiting for your response · Just now")
  assert.equal(dialogStatusPhrase("confirm"), "Waiting for your confirmation")
})

test("status line · waitingPrompt fallback: legacy single-slot signal uses generic waiting phrase", () => {
  assert.deepEqual(
    roomStatusLine({ online: true, busy: false, waiting: [], waitingPrompt: { kind: "confirm", title: "Title not shown here", at: SL_NOW - MIN } }, SL_NOW),
    { text: "Waiting for your response · 1 minute ago", tone: "waiting" },
  )
})

test("status line · busy event phrase mapping: uses event type and tool name metadata only", () => {
  const busy = (lastEvent) => roomStatusLine({ online: true, busy: true, lastEvent }, SL_NOW)
  assert.deepEqual(busy({ type: "tool_execution_start", toolName: "bash", at: SL_NOW }), { text: "Running · Running command", tone: "running" })
  assert.equal(busy({ type: "tool_execution_start", toolName: "read", at: SL_NOW }).text, "Running · Reading/writing files")
  assert.equal(busy({ type: "tool_execution_start", toolName: "edit", at: SL_NOW }).text, "Running · Reading/writing files")
  assert.equal(busy({ type: "tool_execution_start", toolName: "write", at: SL_NOW }).text, "Running · Reading/writing files")
  assert.equal(busy({ type: "tool_execution_start", toolName: "grep", at: SL_NOW }).text, "Running · Using grep")
  assert.equal(busy({ type: "message_update", at: SL_NOW }).text, "Running · Replying")
  assert.equal(busy({ type: "turn_start", at: SL_NOW }).text, "Running · Thinking")
  assert.equal(busy({ type: "agent_start", at: SL_NOW }).text, "Running · Thinking")
  assert.equal(busy({ type: "compaction_start", at: SL_NOW }).text, "Running · Compacting context")
  assert.equal(roomEventPhrase(null), null)
  assert.equal(roomEventPhrase({ type: "message_end", at: SL_NOW }), null, "unknown type produces no phrase")
  assert.equal(roomEventPhrase({ type: "tool_execution_start", at: SL_NOW }), null, "missing toolName produces no phrase")
})

test("status line · busy without lastEvent (legacy relay): appends turnStartedAt if present; busy overrides unread turn end", () => {
  assert.deepEqual(roomStatusLine({ online: true, busy: true, lastEvent: null, turnStartedAt: SL_NOW - 2 * MIN }, SL_NOW), { text: "Running · 2 minutes ago", tone: "running" })
  assert.deepEqual(roomStatusLine({ online: true, busy: true, lastEvent: null }, SL_NOW), { text: "Running", tone: "running" })
  assert.deepEqual(
    roomStatusLine({ online: true, busy: true, lastEvent: { type: "message_update", at: SL_NOW }, lastTurnEnd: { kind: "error", at: SL_NOW - MIN } }, SL_NOW),
    { text: "Running · Replying", tone: "running" },
  )
})

test("status line · unread turn end and idle: error before done; all relative-time buckets", () => {
  assert.deepEqual(roomStatusLine({ online: true, busy: false, lastTurnEnd: { kind: "error", at: SL_NOW - 3 * HOUR } }, SL_NOW), { text: "Something went wrong · 3 hours ago", tone: "error" })
  assert.deepEqual(roomStatusLine({ online: true, busy: false, lastTurnEnd: { kind: "done", at: SL_NOW - 2 * DAY } }, SL_NOW), { text: "Completed · 2 days ago", tone: "done" })
  const old = SL_NOW - 30 * DAY
  const d = new Date(old)
  // Older absolute dates follow relativeTime's M/D format across the UI.
  assert.equal(roomStatusLine({ online: true, busy: false, lastTurnEnd: { kind: "done", at: old } }, SL_NOW).text, `Completed · ${d.getMonth() + 1}/${d.getDate()}`)
  assert.deepEqual(roomStatusLine({ online: true, busy: false, lastActivity: SL_NOW - 45_000 }, SL_NOW), { text: "Idle · Just now", tone: "idle" })
  assert.deepEqual(roomStatusLine({ online: true, busy: false, lastActivity: 0 }, SL_NOW), { text: "Idle", tone: "idle" })
})

test("parseRooms · lastEvent: shape validation and legacy absent-field semantics (room.activity)", () => {
  const [withEv] = parseRooms([{ id: "r1", online: true, lastEvent: { type: "tool_execution_start", toolName: "bash", at: 123 } }])
  assert.deepEqual(withEv.lastEvent, { type: "tool_execution_start", toolName: "bash", at: 123 })
  const [legacyRoom] = parseRooms([{ id: "r2", online: true }])
  assert.equal(legacyRoom.lastEvent, undefined, "legacy relay without field stays undefined")
  const [bad] = parseRooms([{ id: "r3", online: true, lastEvent: "oops" }])
  assert.equal(bad.lastEvent, null, "invalid shape becomes null")
  const [noTool] = parseRooms([{ id: "r4", online: true, lastEvent: { type: "message_update", toolName: 42, at: 7 } }])
  assert.deepEqual(noTool.lastEvent, { type: "message_update", at: 7 }, "non-string toolName is dropped")
})

/* ---------- Design D §2.1: title sanitization rules ---------- */

test("title sanitization: folds newlines, normalizes whitespace, strips control chars, preserves slash commands", () => {
  assert.equal(cleanSessionTitleText("first line\nsecond line\r\n  third line"), "first line second line third line")
  assert.equal(cleanSessionTitleText("a\u0007b"), "ab")
  assert.equal(cleanSessionTitleText("\u0007title\u007f"), "title")
  assert.equal(cleanSessionTitleText("/review this code\nand tests"), "/review this code and tests")
  assert.equal(cleanSessionTitleText("  trim me  "), "trim me")
  assert.equal(cleanSessionTitleText(""), "")
  assert.equal(cleanSessionTitleText(null), "")
  assert.equal(cleanSessionTitleText("  \n\t "), "", "whitespace-only (image-only text slot) cleans to empty so caller falls back")
})

test("title truncation: 80 Unicode code points without splitting surrogate pairs", () => {
  assert.equal(SESSION_TITLE_MAX, 80)
  const long = "x".repeat(100)
  const cut = cleanSessionTitleText(long)
  assert.equal([...cut].length, 80)
  const withEmoji = "a".repeat(79) + "\u{1F600}\u{1F600}"
  const cut2 = truncateCodePoints(withEmoji, 80)
  assert.equal([...cut2].length, 80, "79 ASCII + 1 emoji = 80 code points")
  assert.ok(cut2.endsWith("\u{1F600}"), "emoji stays intact without half surrogate pair")
  assert.equal(cut2.length, 81, "UTF-16 length 79 + 2 = 81 confirms code-point truncation")
  assert.equal(truncateCodePoints("ok", 80), "ok")
})

test("title derivation: attentionRoomTitle cleans firstMessage and falls back to dir name when blank", () => {
  const base = { id: "room-t", label: null, name: null, cwd: "/work/proj", online: true, busy: false, viewers: 0, lastActivity: 0, deviceId: "dev-1" }
  assert.equal(attentionRoomTitle({ ...base, firstMessage: "Please check\nthis error" }), "Please check this error")
  assert.equal(attentionRoomTitle({ ...base, firstMessage: "  \n " }), "proj", "blank firstMessage falls back to directory name")
  assert.equal(attentionRoomTitle({ ...base, name: "Session Name", firstMessage: "First msg" }), "Session Name", "pi session name still beats firstMessage")
})

test("a ledger-aware roster never announces completion based on a falling busy flag alone", () => {
  const busy = trackRoomListEdges(emptyRoomTurnTracker(), [room("other", { busy: true })], "active", 100, true)
  const idle = trackRoomListEdges(busy, [room("other", { busy: false })], "active", 200, true)
  assert.equal(idle.ends.size, 0)
  const seeded = seedRoomTurnEnds(idle, [{ roomId: "other", kind: "error", at: 170 }], "active")
  assert.equal(seeded.ends.get("other").error, true)
  assert.equal(seeded.ends.get("other").at, 170)
  const legacy = trackRoomListEdges(busy, [room("other", { busy: false })], "active", 200)
  assert.equal(legacy.ends.size, 1)
})

test("a repeated or reordered busy roster preserves the tracker until an actual edge or removal", () => {
  const before = trackRoomListEdges(emptyRoomTurnTracker(), roomsWith(false), "room-a", 1, true)
  const same = trackRoomListEdges(before, roomsWith(false).reverse(), "room-a", 2, true)
  assert.equal(same, before)
  const fewer = trackRoomListEdges(before, [room("room-a", { busy: false })], "room-a", 3, true)
  assert.notEqual(fewer, before)
  assert.equal(fewer.busy.has("room-b"), false)
  assert.equal(before.busy.has("room-b"), true)
  const replaced = trackRoomListEdges(before, [room("other", { busy: true }), room("room-a", { busy: false })], "room-a", 4, true)
  assert.deepEqual([...replaced.busy].sort(), [["other", true], ["room-a", false]])
  assert.deepEqual([...before.busy], [["room-a", false], ["room-b", false]])
})

test("bulk retirement preserves newer receipts and other rooms without copying unrelated turn state", () => {
  const initial = trackRoomListEdges(emptyRoomTurnTracker(), roomsWith(true), "", 1, true)
  const seeded = seedRoomTurnEnds(initial, [
    { roomId: "room-a", kind: "done", at: 20 },
    { roomId: "room-b", kind: "error", at: 10 },
    { roomId: "other", kind: "done", at: 30 },
  ], "")
  assert.equal(seeded.busy, initial.busy)
  assert.equal(initial.ends.size, 0)
  const older = { roomId: "room-a", at: 19 }
  assert.equal(forgetRoomTurnEnds(seeded, [older, "missing"]), seeded)
  const next = forgetRoomTurnEnds(seeded, [older, { roomId: "room-b", at: 10 }, "room-b"])
  assert.deepEqual([...next.ends.keys()], ["room-a", "other"])
  assert.equal(next.ends.get("other"), seeded.ends.get("other"))
  assert.equal(next.seq, seeded.seq)
  for (const k of ["busy", "aborted", "errored"]) assert.equal(next[k], seeded[k])
  const cleared = forgetRoomTurnEnds(next, new Set(["room-a", "other"]))
  assert.equal(cleared.ends.size, 0)
  assert.equal(next.ends.size, 2)
  assert.equal(seeded.ends.size, 3)
  assert.equal(forgetRoomTurnEnd(next, "room-a").busy, seeded.busy)
})

test("indexed attention preserves first-match urgency across device copies, missing device IDs and offline notices", () => {
  const items = [
    { kind: "device-offline", roomId: "work", deviceId: "desk" },
    { kind: "waiting", roomId: "work", deviceId: "laptop" },
    { kind: "error", roomId: "work", deviceId: "desk" },
    { kind: "done", roomId: "work", deviceId: null },
    { kind: "done", roomId: "work", deviceId: "phone" },
    { kind: "error", roomId: "work", deviceId: "desk" },
    { kind: "error", roomId: "other", deviceId: "phone" },
    { kind: "done", roomId: "", deviceId: null },
  ]
  for (let i = 0; i <= items.length; i++) {
    for (const sample of [items.slice(i), items.slice(0, i).reverse(), [...items.slice(i), ...items.slice(0, i)]]) {
      const lookup = indexRoomAttention(sample)
      for (const id of ["work", "other", "", "absent"]) {
        for (const device of [undefined, "", "desk", "laptop", "phone", "unseen"]) {
          assert.equal(lookup(id, device), attentionForRoom(sample, id, device))
        }
      }
    }
  }
})
