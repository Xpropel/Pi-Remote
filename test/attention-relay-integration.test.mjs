import { inboxMutation } from "./helpers/inbox.cjs"
// R3-1 attention recovery channel cross-half integration (round 3 review A-4):
// Previously the relay half and UI half never met in the same test. This test starts a
// real relay, feeds its emitted room_attention frames and room_list snapshots verbatim
// into the UI seed/merge helpers (same order as useRelay), and asserts attentionItemsOf:
// live-frame recovery, snapshot recovery, dual-path dedup, and no resurrection after clear.
import { observeRoster, rosterQuery } from "./helpers/observe-roster.cjs"
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { startRelay } from "../relay/server.js"
import {
  attentionItemsOf,
  emptyRoomTurnTracker,
  forgetRoomTurnEnd,
  roomAttentionSeedOf,
  roomTurnEndsOf,
  roomTurnSeedsOf,
  seedRoomTurnEnds,
  trackRoomListEdges,
} from "../ui/src/relay/attention.ts"
import { parseRooms } from "../ui/src/relay/devices.ts"
import { authFrame } from "../ui/src/relay/protocol.ts"

const ROOM = "room-attn-1"
const CURRENT = "room-current" // user is currently viewing another room so settled turns become items
const LOCAL_TOKEN = "local-token-attn-integ-0001"
const VIEWER_TOKEN = "viewer-token-attn-integ-01"
const ADMIN_TOKEN = "admin-token-attn-integ-001"

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-attn-integ-"))
}

function boot() {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: true,
  })
}

/** Frame-receiving client matching relay.test.js semantics (wait returns first untaken matching frame). */
function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const frames = []
  const waiters = []
  const observe = observeRoster()
  ws.on("message", (data) => {
    const msg = observe(JSON.parse(data.toString()))
    frames.push(msg)
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue
      msg.__taken = true
      waiters.splice(waiters.indexOf(w), 1)
      clearTimeout(w.timer)
      w.resolve(msg)
      break
    }
  })
  const api = {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve)
      ws.once("error", reject)
    }),
    send(obj) {
      ws.send(JSON.stringify(obj))
    },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f))
      if (hit) {
        hit.__taken = true
        return Promise.resolve(hit)
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1)
            reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`))
          }, ms),
        }
        waiters.push(w)
      })
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type)
    },
    close() {
      ws.terminate()
    },
  }
  return api
}

async function local(relay) {
  const c = client(relay.localPort)
  await c.opened
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN })
  await c.type("auth_result")
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a" } })
  await c.type("room_registered")
  return c
}

/** Viewer connects using the web client's real authFrame (includes room.attention cap). */
async function viewer(relay) {
  const v = client(relay.viewerPort)
  await v.opened
  v.send(authFrame(VIEWER_TOKEN))
  const auth = await v.type("auth_result")
  assert.equal(auth.ok, true)
  return { v, auth }
}

/** Same order as useRelay roster reducer: track edges first, then seed summaries from raw roster. */
function applyRoster(tracker, rawRooms, currentRoomId) {
  return seedRoomTurnEnds(
    trackRoomListEdges(tracker, parseRooms(rawRooms), currentRoomId, Date.now(), true),
    roomTurnSeedsOf(rawRooms),
    currentRoomId,
  )
}

/** Same path as Sidebar consuming roomTurnEnds exposed by useRelay: derived from snapshot only. */
function turnItems(tracker, rooms) {
  return attentionItemsOf({
    currentRoomId: CURRENT,
    rooms,
    dialogs: [],
    uiPrompt: null,
    turnEnd: null,
    roomTurnEnds: roomTurnEndsOf(tracker),
    selectedDevice: null,
  }).filter((item) => item.kind === "done" || item.kind === "error")
}

test("real relay frames -> UI seed merge chain: live frame / snapshot / dual-path dedup / no resurrection", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const c = await local(relay)
  t.after(() => c.close())
  const { v } = await viewer(relay)
  t.after(() => v.close())

  const ev = (event) => c.send({ type: "event", room: ROOM, event })

  // Other room settles (done): active -> assistant stop -> settled; relay broadcasts room_attention
  ev({ type: "agent_start" })
  ev({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason: "stop" },
  })
  ev({ type: "agent_settled" })
  const liveFrame = await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "done")

  // Path A (live frame): fresh tracker receives only this frame's seed (same as useRelay room_attention)
  let trackerA = emptyRoomTurnTracker()
  const parsed = roomAttentionSeedOf(liveFrame.room, liveFrame.lastTurnEnd)
  assert.ok(parsed && parsed.seed, "real frame converts into a UI seed")
  trackerA = seedRoomTurnEnds(trackerA, [parsed.seed], CURRENT)

  // Roster snapshot from real relay parsed into UI rooms, asserting resulting attention item
  v.send(rosterQuery())
  const list1 = await v.type("roster")
  const rooms = parseRooms(list1.rooms)
  const itemsA = turnItems(trackerA, rooms)
  assert.equal(itemsA.length, 1, "live frame seed restores one other-room turn end")
  assert.equal(itemsA[0].roomId, ROOM)
  assert.equal(itemsA[0].kind, "done")
  assert.equal(itemsA[0].at, liveFrame.lastTurnEnd.at, "item timestamp matches relay summary")

  // Dedup: same settled turn arriving again via roster snapshot keeps one entry unchanged
  const before = roomTurnEndsOf(trackerA)[0]
  trackerA = applyRoster(trackerA, list1.rooms, CURRENT)
  const after = roomTurnEndsOf(trackerA)
  assert.equal(after.length, 1, "dual-path delivery keeps a single entry")
  assert.deepEqual(after[0], before, "first arrival wins: key/at/seq are not overwritten")
  assert.equal(turnItems(trackerA, rooms).length, 1)

  // Path B (reload recovery): fresh tracker with no prior live frame restores from snapshot alone
  let trackerB = applyRoster(emptyRoomTurnTracker(), list1.rooms, CURRENT)
  const itemsB = turnItems(trackerB, rooms)
  assert.equal(itemsB.length, 1, "restores from room_list snapshot after reload")
  assert.equal(itemsB[0].kind, "done")
  assert.equal(itemsB[0].at, liveFrame.lastTurnEnd.at)

  // Modern clients can subscribe on a background page. Reading the
  // exact turn in the foreground clears it for both trackers.
  const { v: v2, auth: fresh } = await viewer(relay)
  t.after(() => v2.close())
  v2.send({ type: "subscribe", room: ROOM })
  await v2.type("subscribed")
  assert.ok(fresh.caps.includes("room.inbox"))
  const unread = fresh.inbox.find(entry => entry.roomId === ROOM && entry.subkind === "turn")
  assert.equal(unread.at, liveFrame.lastTurnEnd.at)
  assert.equal(relay.rooms.peek(ROOM).lastTurnEnd.at, unread.at, "subscribe alone must preserve the unread summary")
  v2.send(inboxMutation(unread, "inbox.read", "visible"))
  assert.equal((await v2.type("result", f => f.id === "visible")).ok, true)
  const clearFrame = await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd === null)
  const parsedClear = roomAttentionSeedOf(clearFrame.room, clearFrame.lastTurnEnd)
  assert.ok(parsedClear && parsedClear.seed === null, "null frame signals cleared state")
  trackerA = forgetRoomTurnEnd(trackerA, parsedClear.roomId)
  trackerB = forgetRoomTurnEnd(trackerB, parsedClear.roomId)
  assert.equal(turnItems(trackerA, rooms).length, 0, "item removed after clear (path A)")
  assert.equal(turnItems(trackerB, rooms).length, 0, "item removed after clear (path B)")

  // No resurrection: subsequent roster snapshot has null summary and empty seeds
  v.send(rosterQuery())
  const list2 = await v.type("roster", f => f.rooms.some(r => r.id === ROOM && r.lastTurnEnd === null))
  assert.equal(roomTurnSeedsOf(list2.rooms).length, 0, "cleared snapshot yields no seeds")
  trackerA = applyRoster(trackerA, list2.rooms, CURRENT)
  trackerB = applyRoster(trackerB, list2.rooms, CURRENT)
  assert.equal(turnItems(trackerA, parseRooms(list2.rooms)).length, 0)
  assert.equal(turnItems(trackerB, parseRooms(list2.rooms)).length, 0)
})

test("P9 A: web handshake declares room.dialogs; room_waiting reduces into waiting-for-answer items", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const { v } = await viewer(relay)
  t.after(() => v.close())

  // Capability declarations (matching protocol §3.2)
  const caps = authFrame(VIEWER_TOKEN).caps
  assert.ok(caps.includes("room.dialogs"), "web client declares room.dialogs")
  assert.equal(authFrame(VIEWER_TOKEN).proto, 5, "deletion updates belong to the v5 protocol")

  // Same order as useRelay's room_waiting branch: parseRooms and full-replace room waiting fields
  const applyWaiting = (rooms, frame) => {
    const [patched] = parseRooms([{ id: frame.room, online: true, waiting: frame.waiting, waitingPrompt: frame.waitingPrompt }])
    return rooms.map((room) =>
      room.id === frame.room ? { ...room, waiting: patched?.waiting ?? [], waitingPrompt: patched?.waitingPrompt ?? null } : room,
    )
  }
  const items = (rooms) =>
    attentionItemsOf({
      currentRoomId: CURRENT,
      rooms,
      dialogs: [],
      uiPrompt: null,
      turnEnd: null,
      roomTurnEnds: [],
      selectedDevice: null,
    })

  const base = parseRooms([
    { id: CURRENT, online: true, name: "Current session" },
    { id: ROOM, online: true, name: "Refund reconciliation" },
  ])
  assert.deepEqual(items(base), [], "empty when no other room is waiting")

  // Frame 1: another room opens a confirm dialog (full snapshot)
  const rooms1 = applyWaiting(base, {
    type: "room_waiting",
    room: ROOM,
    waiting: [{ dialogId: "dlg-9", kind: "confirm", title: "Allow npm test?", startedAt: 1234, answerable: true }],
    waitingPrompt: null,
  })
  const found = items(rooms1)
  assert.equal(found.length, 1)
  assert.deepEqual(
    [found[0].key, found[0].kind, found[0].roomId, found[0].title, found[0].detail, found[0].at, found[0].answerable],
    ["dialog:room-attn-1:dlg-9", "waiting", ROOM, "Refund reconciliation", "Allow npm test?", 1234, true],
  )

  // Frame 2: empty waiting clears the item (full replacement)
  assert.deepEqual(items(applyWaiting(rooms1, { type: "room_waiting", room: ROOM, waiting: [], waitingPrompt: null })), [])

  // Frame 3: fallback ui_prompt surfaces when waiting is empty (answerable=false -> computer only)
  const rooms3 = applyWaiting(rooms1, {
    type: "room_waiting",
    room: ROOM,
    waiting: [],
    waitingPrompt: { kind: "confirm", title: "A confirmation prompt is waiting on the computer", at: 2000 },
  })
  const fallback = items(rooms3)
  assert.equal(fallback.length, 1)
  assert.deepEqual([fallback[0].key, fallback[0].at, fallback[0].answerable], [`prompt:${ROOM}`, 2000, false])

  // Offline rooms never emit waiting items even if payload carries waiting entries
  const offline = parseRooms([{ id: CURRENT, online: true, name: "Current" }, { id: ROOM, online: false, name: "Other room", waiting: [{ dialogId: "x" }] }])
  assert.deepEqual(items(offline), [])
})
