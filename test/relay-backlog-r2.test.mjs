// Round 2 relay / extension backlog (S8): stop-signal forwarding, shared timestamp/status source,
// same-minute duplicate suffixes, pi version reporting, viewer roster refusal codes, and tool name placeholder.
// Loads extension via jiti (matching extension.test.mjs), starts real WS relay, and runs web data layer .ts directly.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { startRelay } from "../relay/server.js"
import { authFrame } from "../ui/src/relay/protocol.ts"
import { observeRoster, rosterQuery } from "./helpers/observe-roster.cjs"

const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let emptyRoomTurnTracker, roomTurnEndsOf, trackRoomEventEdge, trackRoomListEdges
let mergeDeviceSessions, parseRooms, roomActivityAt, RelayError
let emptyTranscript, reduceTranscript, sessionStatusLineOf, viewerRosterAdminOnlyOf
try {
  ;({ emptyRoomTurnTracker, roomTurnEndsOf, trackRoomEventEdge, trackRoomListEdges } = await import("../ui/src/relay/attention.ts"))
  ;({ mergeDeviceSessions, parseRooms, roomActivityAt, RelayError } = await import("../ui/src/relay/devices.ts"))
  ;({ emptyTranscript, reduceTranscript } = await import("../ui/src/relay/transcript.ts"))
  ;({ sessionStatusLineOf } = await import("../ui/src/pi/model/sidebarSource.ts"))
  ;({ viewerRosterAdminOnlyOf } = await import("../ui/src/pi/settings/pages/identityLogic.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

const LOG_PATH = path.join(os.tmpdir(), `pi-remote-backlog-r2-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-attach-backlog-r2-${process.pid}-missing.json`)
process.env.PI_REMOTE_TOKEN = ""
after(() => {
  for (const f of [LOG_PATH, LOG_PATH + ".old"]) fs.rmSync(f, { force: true })
})
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const src = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8")
const assistant = (stopReason, extra = {}) => ({ role: "assistant", content: [{ type: "text", text: "x" }], stopReason, timestamp: 1, ...extra })
const TURN_TYPES = new Set(["agent_start", "turn_start", "turn_stopped", "message_update", "message_end", "turn_end", "agent_settled"])

function bridgeWithSink() {
  const b = new ext.Bridge()
  b.roomId = "A"
  b.connected = true
  b.authed = true
  const sent = []
  b.ws = { bufferedAmount: 0, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  const events = () => sent.filter((f) => f.type === "event" && TURN_TYPES.has(f.event.type)).map((f) => f.event)
  return { b, events }
}

/* ---------------- 1. Stop signal: extension ---------------- */

test("stop signal (extension): remote stop emits turn_stopped first, closing events carry stopped:true, cleared on next agent_start", async () => {
  const { b, events } = bridgeWithSink()
  let idle = false
  b.ctx = { isIdle: () => idle, abort: () => { idle = true } }
  b.forward({ type: "agent_start" })
  b.busy = true
  await b.cmdAbort()
  // pi aftermath: stopped assistant message lands as aborted, followed by a turn ending in "Request was aborted"
  b.forward({ type: "message_end", message: assistant("aborted") })
  b.forward({ type: "turn_start" })
  b.forward({ type: "message_update", assistantMessageEvent: { type: "error", reason: "error", error: assistant("error", { errorMessage: "Request was aborted" }) } })
  b.forward({ type: "message_end", message: assistant("error", { errorMessage: "Request was aborted" }) })
  b.forward({ type: "turn_end", message: assistant("error") })
  b.forward({ type: "agent_settled" })
  const out = events()
  assert.deepEqual(out.map((e) => e.type), ["agent_start", "turn_stopped", "message_end", "turn_start", "message_update", "message_end", "turn_end", "agent_settled"])
  assert.equal(out[1].source, "remote")
  assert.equal(typeof out[1].at, "number")
  for (const e of out.slice(2)) {
    if (e.type === "turn_start") assert.equal(e.stopped, undefined, "non-closing events are not tagged")
    else assert.equal(e.stopped, true, `${e.type} must carry stopped`)
  }
  assert.equal(out.filter((e) => e.type === "turn_stopped").length, 1, "subsequent aborted does not emit duplicate turn_stopped")

  b.forward({ type: "agent_start" })
  b.forward({ type: "message_end", message: assistant("stop") })
  b.forward({ type: "agent_settled" })
  const next = events().slice(out.length)
  assert.deepEqual(next.map((e) => [e.type, e.stopped]), [["agent_start", undefined], ["message_end", undefined], ["agent_settled", undefined]], "new turn has no stop flag")
})

test("stop signal (extension): local interrupt (terminal Esc) emits turn_stopped(local) after aborted and tags aftermath", () => {
  const { b, events } = bridgeWithSink()
  b.ctx = { isIdle: () => false }
  b.forward({ type: "agent_start" })
  b.forward({ type: "message_end", message: assistant("aborted") })
  b.forward({ type: "turn_start" })
  b.forward({ type: "message_end", message: assistant("error", { errorMessage: "Request was aborted" }) })
  b.forward({ type: "agent_settled" })
  const out = events()
  assert.deepEqual(out.map((e) => e.type), ["agent_start", "message_end", "turn_stopped", "turn_start", "message_end", "agent_settled"])
  assert.equal(out[1].stopped, undefined, "aborted itself is proof of stopping")
  assert.equal(out[2].source, "local")
  assert.equal(out[4].stopped, true)
  assert.equal(out[5].stopped, true)
})

test("stop signal (extension): only an authenticated, current-room command can stop an active turn", async () => {
  const idle = bridgeWithSink()
  idle.b.ctx = { isIdle: () => true, abort: () => {} }
  await idle.b.cmdAbort()
  assert.equal(idle.events().some((e) => e.type === "turn_stopped"), false)

  const live = bridgeWithSink()
  let stopped = false
  live.b.ctx = { isIdle: () => stopped, abort: () => { stopped = true } }
  const stop = { type: "command", command: "abort", id: "stop", room: "A" }
  live.b.handle({ type: "abort", room: "A" })
  live.b.authed = false
  live.b.handle(stop)
  live.b.authed = true
  live.b.handle({ ...stop, room: "other" })
  live.b.handle({ ...stop, room: undefined })
  live.b.handle(stop)
  live.b.roomId = "B"
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped, false)
  assert.deepEqual(live.events(), [])
  live.b.roomId = "A"
  live.b.handle(stop)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(live.events().map((e) => [e.type, e.source]), [["turn_stopped", "remote"]])
  assert.equal(live.b.turnStopped, true)
})

/* ---------------- 4. pi version: extension ---------------- */

test("pi version: single-file pi reads package.json beside executable; roomPayload and get_host_diag agree", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-exe-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "7.7.7" }))
  const exe = path.join(root, "pi.exe")
  fs.writeFileSync(exe, "")
  assert.equal(ext.readPiVersion("B:/~BUN/root/pi.js", exe), "7.7.7")
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "not-pi", version: "1.0.0" }))
  assert.notEqual(ext.readPiVersion("B:/~BUN/root/pi.js", exe), "7.7.7", "ignores other packages")

  const b = new ext.Bridge()
  b.roomId = "r"
  const payload = b.roomPayload()
  const diag = await b.executeCommand("get_host_diag", {})
  if (diag.piVersion) assert.equal(payload.piVersion, diag.piVersion, "roomPayload and get_host_diag report identical version")
  else assert.equal("piVersion" in payload, false, "omits piVersion when unreadable")
})

/* ---------------- relay: real WS ---------------- */

const LOCAL_TOKEN = "local-token-backlog-r2-0001"
const VIEWER_TOKEN = "viewer-token-backlog-r2-01"
const ADMIN_TOKEN = "admin-token-backlog-r2-0001"

function boot() {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-backlog-r2-")),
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

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
  const frames = []
  const waiters = []
  // The test authenticates with the real web capabilities. Use its
  // decoder so the same stop and timestamp checks run on merged deltas.
  const decode = observeRoster()
  ws.on("message", (data) => {
    const msg = decode(JSON.parse(data.toString()))
    if (!msg) return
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
            reject(new Error(`timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`))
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

async function local(relay, room) {
  const c = client(relay.localPort)
  await c.opened
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN })
  await c.type("auth_result")
  c.send({ type: "room_register", room: { epoch: 1, instance: "inst-a", label: "t", cwd: "/tmp", ...room } })
  await c.type("room_registered")
  return c
}

async function viewer(relay) {
  const v = client(relay.viewerPort)
  await v.opened
  v.send(authFrame(VIEWER_TOKEN))
  const auth = await v.type("auth_result")
  assert.equal(auth.ok, true)
  return v
}

const entryOf = (frame, id) => frame.rooms.find((r) => r.id === id)
/** Mark previously received frames so they don't satisfy later waits (initial roster also has busy:false). */
const skipSeen = (c) => {
  for (const f of c.frames) f.__taken = true
}

test("stop signal (relay): room_state, roster, subscribe, and snapshot report turnStopped without done/error; next turn proceeds normally", async (t) => {
  const ROOM = "room-stop-1"
  const relay = await boot()
  t.after(() => relay.close())
  const c = await local(relay, { id: ROOM })
  t.after(() => c.close())
  const v = await viewer(relay)
  t.after(() => v.close())
  const side = await viewer(relay)
  t.after(() => side.close())
  v.send({ type: "subscribe", room: ROOM })
  await v.type("snapshot")

  const ev = (event) => c.send({ type: "event", room: ROOM, event })
  ev({ type: "agent_start" })
  c.send({ type: "state", room: ROOM, busy: true })
  const rise = await side.type("roster", (f) => entryOf(f, ROOM)?.busy === true)
  assert.equal(entryOf(rise, ROOM).turnStopped, undefined)
  let tracker = trackRoomListEdges(emptyRoomTurnTracker(), parseRooms(rise.rooms), "elsewhere")

  skipSeen(side)
  ev({ type: "turn_stopped", source: "remote", at: Date.now() })
  ev({ type: "message_end", message: assistant("aborted"), stopped: true })
  ev({ type: "turn_start" })
  ev({ type: "message_end", message: assistant("error", { errorMessage: "Request was aborted" }), stopped: true })
  ev({ type: "agent_settled", stopped: true })
  c.send({ type: "state", room: ROOM, busy: false })

  assert.equal((await v.type("room_event", (f) => f.event.type === "turn_stopped")).event.source, "remote", "turn_stopped forwarded verbatim")
  const state = await v.type("room_state", (f) => f.busy === false)
  assert.equal(state.turnStopped, true)
  const fall = await side.type("roster", (f) => entryOf(f, ROOM)?.busy === false)
  assert.equal(entryOf(fall, ROOM).turnStopped, true, "busy transition broadcasts roster with turnStopped")
  assert.equal(entryOf(fall, ROOM).lastTurnEnd, null, "stopped turn records no done/error summary")
  tracker = trackRoomListEdges(tracker, parseRooms(fall.rooms), "elsewhere")
  assert.deepEqual(roomTurnEndsOf(tracker), [], "web tracker consumes same roster and emits no turn-end record")

  const late = await viewer(relay)
  t.after(() => late.close())
  late.send({ type: "subscribe", room: ROOM })
  assert.equal((await late.type("subscribed")).turnStopped, true, "late/reconnecting client learns stopped state from subscribed ack")
  assert.equal((await late.type("snapshot")).turnStopped, true)
  assert.equal(side.frames.some((f) => f.type === "room_attention" && f.room === ROOM && f.lastTurnEnd), false, "no done/error attention broadcast")

  skipSeen(side)
  ev({ type: "agent_start" })
  c.send({ type: "state", room: ROOM, busy: true })
  const again = await side.type("roster", (f) => entryOf(f, ROOM)?.busy === true)
  assert.equal(entryOf(again, ROOM).turnStopped, undefined, "new run clears turnStopped")
  ev({ type: "message_end", message: assistant("stop") })
  ev({ type: "agent_settled" })
  c.send({ type: "state", room: ROOM, busy: false })
  const done = await side.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd)
  assert.equal(done.lastTurnEnd.kind, "done")
})

test("time column (relay): eventAt tracks pi events only while subscribe updates lastActivity; roster broadcasts only when busy changes", async (t) => {
  const ROOM = "room-time-1"
  const relay = await boot()
  t.after(() => relay.close())
  const c = await local(relay, { id: ROOM })
  t.after(() => c.close())
  const v = await viewer(relay)
  t.after(() => v.close())

  v.send(rosterQuery())
  const first = entryOf(await v.type("roster"), ROOM)
  assert.equal(first.eventAt, 0, "registration is not a meaningful event")

  await new Promise((resolve) => setTimeout(resolve, 15))
  v.send({ type: "subscribe", room: ROOM })
  await v.type("snapshot")
  v.send(rosterQuery())
  const viewed = entryOf(await v.type("roster", (f) => entryOf(f, ROOM)?.lastActivity > first.lastActivity), ROOM)
  assert.equal(viewed.eventAt, 0, "subscribe refreshes lastActivity without changing eventAt")

  const before = Date.now()
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: { role: "user", content: "hi", timestamp: 1 } } })
  c.send({ type: "state", room: ROOM, busy: true })
  const busy = entryOf(await v.type("roster", (f) => entryOf(f, ROOM)?.busy === true), ROOM)
  assert.ok(busy.eventAt >= before, "pi event refreshes eventAt; busy change pushes roster")

  const count = () => v.frames.filter((f) => f.type === "roster").length
  const seen = count()
  c.send({ type: "state", room: ROOM, busy: true })
  c.send({ type: "event", room: ROOM, event: { type: "queue_update", steering: [], followUp: [] } })
  await v.type("room_event", (f) => f.event.type === "queue_update")
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(count(), seen, "unchanged busy state does not re-broadcast")
})

test("pi version (relay): valid piVersion reaches roster; invalid values and legacy extensions omit it", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const good = await local(relay, { id: "room-ver-1", piVersion: " 1.4.0 " })
  t.after(() => good.close())
  const bad = await local(relay, { id: "room-ver-2", piVersion: "1.4.0 <script>" })
  t.after(() => bad.close())
  const old = await local(relay, { id: "room-ver-3" })
  t.after(() => old.close())
  const v = await viewer(relay)
  t.after(() => v.close())
  v.send(rosterQuery())
  const list = await v.type("roster", (f) => ["room-ver-1", "room-ver-2", "room-ver-3"].every((id) => entryOf(f, id)))
  assert.equal(entryOf(list, "room-ver-1").piVersion, "1.4.0")
  assert.equal("piVersion" in entryOf(list, "room-ver-2"), false)
  assert.equal("piVersion" in entryOf(list, "room-ver-3"), false)
  assert.equal(parseRooms(list.rooms).find((r) => r.id === "room-ver-1").piVersion, "1.4.0", "parsed by web client")
})

test("roster refusal (relay): regular viewer receives ok:false with code admin_required", async (t) => {
  const relay = await boot()
  t.after(() => relay.close())
  const v = await viewer(relay)
  t.after(() => v.close())
  v.send({ type: "query", op: "viewers.list", id: "vl_r2", params: { ifAccountId: "admin", ifBoot: relay.rooms.boot } })
  const ack = await v.type("result", (f) => f.id === "vl_r2")
  assert.equal(ack.ok, false)
  assert.equal(ack.error.code, "admin_required")
})

/* ---------------- Web data layer ---------------- */

test("stop signal (web tracker): other-room turn_stopped / stopped:true / roster turnStopped produce no done or error record", () => {
  const cur = "room-current"
  let tr = trackRoomListEdges(emptyRoomTurnTracker(), [{ id: "r1", busy: false }], cur, 1)
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_start" }, cur, 2)
  tr = trackRoomEventEdge(tr, "r1", { type: "turn_stopped" }, cur, 3)
  tr = trackRoomEventEdge(tr, "r1", { type: "turn_start" }, cur, 4)
  tr = trackRoomEventEdge(tr, "r1", { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Request was aborted" }, stopped: true }, cur, 5)
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_settled", stopped: true }, cur, 6)
  assert.deepEqual(roomTurnEndsOf(tr), [])

  // Tagged closing event alone (when turn_stopped frame was dropped) behaves the same
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_start" }, cur, 7)
  tr = trackRoomEventEdge(tr, "r1", { type: "message_update", assistantMessageEvent: { type: "error" }, stopped: true }, cur, 8)
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_settled", stopped: true }, cur, 9)
  assert.deepEqual(roomTurnEndsOf(tr), [])

  // Next unstopped turn records error normally
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_start" }, cur, 10)
  tr = trackRoomEventEdge(tr, "r1", { type: "message_end", message: { role: "assistant", stopReason: "error" } }, cur, 11)
  tr = trackRoomEventEdge(tr, "r1", { type: "agent_settled" }, cur, 12)
  assert.deepEqual(roomTurnEndsOf(tr).map((e) => [e.roomId, e.error]), [["r1", true]])

  // Roster edge: turnStopped suppresses record; legacy relay records completion
  let roster = trackRoomListEdges(emptyRoomTurnTracker(), [{ id: "r2", busy: true }, { id: "r3", busy: true }], cur, 1)
  roster = trackRoomListEdges(roster, [{ id: "r2", busy: false, turnStopped: true }, { id: "r3", busy: false }], cur, 2)
  assert.deepEqual(roomTurnEndsOf(roster).map((e) => [e.roomId, e.error]), [["r3", false]])
})

test("stop signal (useRelay wiring): turn_stopped / stopped:true match local stop; subscribed, snapshot, room_state, roster suppress reports", () => {
  const relay = src("../ui/src/relay/useRelay.ts")
  const handleAt = relay.indexOf("const handleEvent = useCallback(")
  const head = relay.slice(handleAt, relay.indexOf('case "message_start": {', handleAt))
  assert.match(head, /event\.type === "turn_stopped" \|\| event\.stopped === true \|\| \(event\.type === "agent_settled" && event\.aborted === true\)\) \{\s+setTaskSnapshot\(pauseTaskSnapshot\)\s+stopRequestedRef\.current = true/)
  for (const anchor of ['if (type === "subscribed") {', 'if (type === "room_state") {']) {
    const at = relay.indexOf(anchor)
    const body = relay.slice(at, relay.indexOf("finishTurn()", at))
    assert.match(body, /msg\.turnStopped === true\) \{\s+stopRequestedRef\.current = true/, anchor)
  }
  assert.match(relay, /if \(msg\.turnStopped === true \|\| \(!msg\.busy && owesSignal && lastAssistantMessageStopped\(messages\)\)\) \{\s+stopRequestedRef\.current = true/, "snapshot: relay flag or legacy aborted last message")
  assert.match(relay, /if \(!current\.busy\) \{\s+if \(current\.turnStopped === true\) \{\s+stopRequestedRef\.current = true/, "current-room roster falling edge")
  assert.match(relay, /export function lastAssistantMessageStopped\(messages: readonly AgentMessage\[\]\): boolean \{[\s\S]{0,220}return message\.stopReason === "aborted"/)
})

test("time column and status line share source: new relay uses eventAt; fallback to session file before first event; legacy keeps max", () => {
  const M = 60_000
  const NOW = Date.UTC(2026, 10, 13, 8, 0, 0)
  const dev = { id: "d1", accountId: "a", name: "PC", platform: "linux", online: true, projects: ["/w"], browseRoots: [], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
  const room = { id: "s1", label: null, cwd: "/w", online: true, busy: false, viewers: 1, lastActivity: NOW - 4 * M, eventAt: NOW - 31 * M, deviceId: "d1" }
  const sess = { id: "s1", name: "Session", firstMessage: "", path: "/s/s1.jsonl", cwd: "/w", messageCount: 7, sizeBytes: 1, updatedAt: NOW - 35 * M, active: true, online: true }

  const [row] = mergeDeviceSessions(dev, [room], [sess])
  assert.equal(row.updatedAt, NOW - 31 * M, "lastActivity refreshed by viewing (4m ago) stays out of time column")
  assert.equal(mergeDeviceSessions(dev, [room], [{ ...sess, updatedAt: NOW - 2 * M }])[0].updatedAt, NOW - 31 * M, "file mtime bumped by rename/restart does not override")
  assert.equal(sessionStatusLineOf({ room, session: row, turnEnd: null, now: NOW }).text, "Idle · 31 minutes ago")
  assert.equal(sessionStatusLineOf({ room, session: row, turnEnd: { seq: 1, at: NOW - 31 * M, roomId: "s1", error: false }, now: NOW }).text, "Completed · 31 minutes ago")
  assert.equal(sessionStatusLineOf({ room, session: null, turnEnd: null, now: NOW }).text, "Idle · 31 minutes ago", "uses room timestamp directly when list row is absent")

  assert.equal(mergeDeviceSessions(dev, [{ ...room, eventAt: 0 }], [sess])[0].updatedAt, NOW - 35 * M, "fresh relay with no events yet uses file mtime, not lastActivity")
  const { eventAt: _eventAt, ...legacyRoom } = room
  assert.equal(roomActivityAt(legacyRoom), NOW - 4 * M)
  assert.equal(mergeDeviceSessions(dev, [legacyRoom], [sess])[0].updatedAt, NOW - 4 * M, "legacy relay keeps max(fileTime, lastActivity)")

  const [parsed] = parseRooms([{ id: "s1", eventAt: 123, lastActivity: 456 }])
  assert.equal(parsed.eventAt, 123)
  assert.equal("eventAt" in parseRooms([{ id: "s2", lastActivity: 456 }])[0], false, "omitted when legacy relay lacks eventAt")
})

test("same-minute duplicate suffix: · HH:MM:SS for same minute, short id suffix for same second; no 8-char id prefix", () => {
  const dev = { id: "d1", accountId: "a", name: "PC", platform: "linux", online: true, projects: ["/w"], browseRoots: [], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
  const at = (m, s) => new Date(2026, 0, 5, 9, m, s).getTime()
  const room = (id, createdAt) => ({ id, label: null, name: null, firstMessage: null, cwd: "/w/proj", online: true, busy: false, viewers: 1, lastActivity: 500, deviceId: "d1", createdAt })
  const ids = ["01a1d0d8-4d8c-7462-b7cc-c3f610473d17", "01a1d0d8-4d8c-7462-b7cc-c3f61047ab02", "01a1d0d8-4d8c-7463-8000-000000000001", "01a1d0d9-0000-7000-8000-000000000002"]
  const titles = new Map(mergeDeviceSessions(dev, [room(ids[0], at(30, 15)), room(ids[1], at(30, 15) + 400), room(ids[2], at(30, 40)), room(ids[3], at(31, 2))], []).map((x) => [x.id, x.title]))
  assert.equal(titles.get(ids[0]), "proj · 09:30:15 · 3d17")
  assert.equal(titles.get(ids[1]), "proj · 09:30:15 · ab02")
  assert.equal(titles.get(ids[2]), "proj · 09:30:40")
  assert.equal(titles.get(ids[3]), "proj · 09:31")
  assert.ok([...titles.values()].every((title) => !title.includes("01a1d0d8")), "8-char id prefix never appears")

  // Trailing 4 chars collide too: extend until distinct
  const twins = ["x-aaaa1234", "x-bbbb1234"]
  const wide = new Map(mergeDeviceSessions(dev, twins.map((id) => room(id, at(30, 15))), []).map((x) => [x.id, x.title]))
  assert.equal(wide.get(twins[0]), "proj · 09:30:15 · a1234")
  assert.equal(wide.get(twins[1]), "proj · 09:30:15 · b1234")
})

test("pi version (web): parses trimmed bounded piVersion from roster entries and omits when absent", () => {
  const [withVersion, without] = parseRooms([{ id: "r1", piVersion: " 1.4.0 " }, { id: "r2" }])
  assert.equal(withVersion.piVersion, "1.4.0")
  assert.equal("piVersion" in without, false)
})

test("roster refusal (web): preserves error code as RelayError so settings checks admin_required first", () => {
  const coded = new RelayError("admin_required", "Admin credentials required")
  assert.equal(coded.code, "admin_required")
  assert.equal(coded.message, "Admin credentials required")
  assert.equal(viewerRosterAdminOnlyOf(coded), true, "matches error code regardless of message text")
  const plain = new Error("Connection disconnected")
  assert.equal("code" in plain, false)
  assert.equal(viewerRosterAdminOnlyOf(plain), false)
})

test("tool name placeholder: stays empty until reported (never \"tool\") and empty updates never overwrite a known name", () => {
  const toolBlocks = (s) => s.items.flatMap((item) => (item.kind === "assistant" ? item.blocks : [])).filter((b) => b.kind === "tool")
  let s = reduceTranscript(emptyTranscript(), { type: "message-start", message: { role: "assistant", content: [] } })
  s = reduceTranscript(s, { type: "message-update", event: { type: "toolcall_start", contentIndex: 0 } })
  assert.equal(toolBlocks(s)[0].name, "", "no placeholder before name arrives")
  s = reduceTranscript(s, { type: "message-update", event: { type: "toolcall_delta", contentIndex: 0, delta: '{"command":"ls"}' } })
  s = reduceTranscript(s, { type: "message-update", event: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "t1", name: "bash", arguments: { command: "ls" } } } })
  assert.equal(toolBlocks(s)[0].name, "bash", "updates once name arrives")

  // Execution event arrives first without a name: stays empty, fills in when reported, ignores later empty name
  let r = reduceTranscript(emptyTranscript(), { type: "tool", id: "t2", patch: { name: "", state: "input-streaming" } })
  assert.equal(toolBlocks(r)[0].name, "")
  r = reduceTranscript(r, { type: "tool", id: "t2", patch: { name: "read", outputText: "a" } })
  r = reduceTranscript(r, { type: "tool", id: "t2", patch: { name: "", outputText: "ab" } })
  assert.equal(toolBlocks(r)[0].name, "read")
  r = reduceTranscript(r, { type: "message-end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "t2", name: "", arguments: { path: "a" } }] } })
  assert.equal(toolBlocks(r).at(-1).name, "read", "final message without name preserves known name instead of placeholder")

  assert.doesNotMatch(src("../ui/src/relay/transcript.ts"), /\|\| "tool"/, "data layer emits no placeholder name")
  assert.doesNotMatch(src("../ui/src/relay/useRelay.ts"), /toolName \|\| "tool"/)
  assert.match(src("../ui/src/components/pi/conversation/tools.ts"), /return !b\.name \|\| \(b\.name === "tool" && b\.input == null\) \? null : b\.name/, "UI treats empty name as unreported")
})
