// P9 A: room waiting summary room.dialogs (9 cases from spec §3.5).
// Boots a real relay on port 0 and verifies room_list fields, room_waiting broadcast and cap gating,
// same-tick coalescing, offline clearing, ui_prompt fallback, auth_result.rooms, and stripped device-window views.
"use strict";
const { observeRoster, rosterQuery } = require("./helpers/observe-roster.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const { broadcastRoomWaiting } = require("../relay/rooms.js");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const R1 = "room-wait-1";
const R2 = "room-wait-2";
// Modern web viewer handshake caps: room.dialogs, dialog.respond, plus existing err.v5
const NEW_CAPS = ["err.v5", "msg.cid", "dialog.respond", "room.dialogs"];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-waiting-"));
}

function boot(overrides = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: true, // matches relay.test.js boot so subscribe immediately returns snapshot
    ...overrides,
  });
}

/** Frame-capturing client (same style as relay.test.js): wait/type consumes first matching frame. */
function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  const observe = observeRoster()
  ws.on("message", (data) => {
    const msg = observe(JSON.parse(data.toString()));
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      msg.__taken = true;
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(msg);
      break;
    }
  });
  const api = {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) {
        hit.__taken = true;
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve, timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`));
        }, ms) };
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() {
      ws.terminate();
    },
  };
  return api;
}

/** Extension side: one socket registers one room with optional deviceId. */
async function extensionRoom(relay, roomId, { deviceId, label = roomId, cwd = "/tmp" } = {}) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  const room = { id: roomId, label, cwd, epoch: 1, instance: "inst-" + roomId };
  if (deviceId) room.deviceId = deviceId;
  c.send({ type: "room_register", room });
  await c.type("room_registered");
  return c;
}

/** Viewer side: sends opts.caps in auth frame (omit for legacy client). */
async function viewer(relay, caps) {
  const v = client(relay.viewerPort);
  await v.opened;
  const hello = { type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN };
  if (Array.isArray(caps)) hello.caps = caps;
  v.send(hello);
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  return { v, auth };
}

/** Device window (attach): registers on local channel via device_register to handle harness_start. */
async function deviceWindow(relay, device) {
  const w = client(relay.localPort);
  await w.opened;
  w.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  await w.type("auth_result");
  w.send({ type: "device_register", device: { sessionAccess: "all", ...device } });
  return w;
}

const dialogOpen = (dialogId, extra = {}) => ({
  type: "dialog_open",
  dialogId,
  kind: "confirm",
  title: "Allow " + dialogId + "?",
  startedAt: 1000 + dialogId.length,
  timeout: 120000,
  ...extra,
});

/** Match next unconsumed room_waiting frame for a room */
const waitingOfRoom = (v, room, extra = () => true) => (f) => f.type === "room_waiting" && f.room === room && extra(f);

test("after dialog_open, viewer subscribed to another room still receives room_waiting (1 entry), cleared on dialog_close", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  const r2 = await extensionRoom(relay, R2);
  t.after(() => r2.close());
  const { v } = await viewer(relay, NEW_CAPS);
  t.after(() => v.close());
  // Viewer only watches R2: room_waiting is not filtered by subscription (same audience as room_attention)
  v.send({ type: "subscribe", room: R2 });
  await v.type("snapshot");

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-1", { answerable: true }) });
  const w = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.equal(w.waiting.length, 1);
  assert.deepEqual(w.waiting[0], {
    dialogId: "dlg-1",
    kind: "confirm",
    title: "Allow dlg-1?",
    startedAt: "dlg-1".length + 1000,
    timeout: 120000,
    answerable: true,
  });
  assert.equal(w.waitingPrompt, null);
  assert.equal("options" in w.waiting[0], false, "summary excludes options payload");

  r1.send({ type: "event", room: R1, event: { type: "dialog_close", dialogId: "dlg-1", outcome: "answered" } });
  const cleared = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.deepEqual(cleared.waiting, []);
  assert.equal(cleared.waitingPrompt, null);
});

test("two broadcastRoomWaiting calls in same tick emit a single frame with both entries (setImmediate coalescing)", async () => {
  const frames = [];
  const fakeViewer = {
    readyState: 1,
    _state: { accountId: "admin", caps: new Set(["room.dialogs", "dialog.respond"]) },
    send(data) { frames.push(JSON.parse(String(data))); },
  };
  const room = {
    id: "unit-room",
    accountId: "admin",
    online: true,
    uiPrompt: null,
    dialogs: {
      a: { dialogId: "a", kind: "confirm", title: "A", startedAt: 1, answerable: true },
      b: { dialogId: "b", kind: "confirm", title: "B", startedAt: 2, answerable: true },
    },
  };
  const rooms = { viewers: new Set([fakeViewer]) };
  const cfg = {};
  // Synchronous double call = same tick; second call must be coalesced by _waitingScheduled
  broadcastRoomWaiting(rooms, room, cfg);
  broadcastRoomWaiting(rooms, room, cfg);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frames.length, 1, "multiple triggers in one tick emit a single frame");
  assert.deepEqual(frames[0].waiting.map((w) => w.dialogId), ["a", "b"]);
  assert.equal(room._waitingScheduled, false, "coalesce flag clears so future updates broadcast again");
});

test("two back-to-back dialog_open events end with both entries (coalesced into 1 or 2 frames)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  const { v } = await viewer(relay, NEW_CAPS);
  t.after(() => v.close());

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-a", { answerable: true }) });
  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-b", { answerable: true }) });
  const w = await v.wait((f) => f.type === "room_waiting" && f.room === R1 && Array.isArray(f.waiting) && f.waiting.length === 2, 2000, "two waiting entries");
  assert.deepEqual(w.waiting.map((x) => x.dialogId), ["dlg-a", "dlg-b"]);
  // Must not emit a 3rd frame: two dialog_open events trigger at most two coalesced broadcasts
  await new Promise((resolve) => setTimeout(resolve, 120));
  const frames = v.frames.filter((f) => f.type === "room_waiting" && f.room === R1);
  assert.ok(frames.length <= 2, "two triggers emit at most two frames");
  assert.equal(frames[frames.length - 1].waiting.length, 2, "final frame contains both entries");
});

test("extension disconnect (room offline) broadcasts empty waiting summary", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, NEW_CAPS);
  t.after(() => v.close());

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-x", { answerable: true }) });
  const before = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.equal(before.waiting.length, 1);

  r1.close();
  const after = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.deepEqual(after.waiting, [], "offline room summary is empty");
  assert.equal(after.waitingPrompt, null);
});

test("online room in auth_result.rooms includes waiting for modern clients", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  // Emit dialog before viewer connects so auth_result snapshot includes it
  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-auth", { answerable: true }) });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const { auth } = await viewer(relay, NEW_CAPS);
  const entry = auth.rooms.find((r) => r.id === R1);
  assert.ok(entry, "R1 present in auth_result.rooms");
  assert.equal(entry.waiting.length, 1);
  assert.equal(entry.waiting[0].dialogId, "dlg-auth");
  assert.equal(entry.waiting[0].answerable, true);
  assert.equal(entry.waitingPrompt, null);
});

test("legacy viewer without room.dialogs receives no room_waiting and no new roster fields", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  const { v, auth } = await viewer(relay, ["err.v5"]); // legacy viewer
  t.after(() => v.close());

  const authed = auth.rooms.find((r) => r.id === R1);
  assert.ok(authed);
  assert.equal(Object.prototype.hasOwnProperty.call(authed, "waiting"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(authed, "waitingPrompt"), false);

  v.send(rosterQuery());
  const list = await v.type("roster");
  const listed = list.rooms.find((r) => r.id === R1);
  assert.ok(listed);
  assert.equal(Object.prototype.hasOwnProperty.call(listed, "waiting"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(listed, "waitingPrompt"), false);

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-old", { answerable: true }) });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(v.frames.some((f) => f.type === "room_waiting"), false, "legacy viewer must not receive room_waiting");
});

test("viewer without dialog.respond has waiting[].answerable stripped in both lists and broadcasts", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  const { v, auth } = await viewer(relay, ["err.v5", "room.dialogs"]); // summaries only, no respond cap
  t.after(() => v.close());

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-ro", { answerable: true }) });
  const w = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.equal(w.waiting.length, 1);
  assert.equal("answerable" in w.waiting[0], false, "omit answerable without dialog.respond");

  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-ro2", { answerable: false }) });
  await v.type("room_waiting", f => f.waiting?.length === 2);
  v.send(rosterQuery("both"));
  const list = await v.type("roster", f => f.id === "both");
  const listed = list.rooms.find((r) => r.id === R1);
  assert.equal(listed.waiting.length, 2);
  for (const item of listed.waiting) assert.equal("answerable" in item, false);
  assert.ok(auth.rooms.find((r) => r.id === R1), "room is also present in auth_result");
});

test("ui_prompt_start without dialog sets waitingPrompt with at and keeps waiting empty", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const r1 = await extensionRoom(relay, R1);
  t.after(() => r1.close());
  const { v } = await viewer(relay, NEW_CAPS);
  t.after(() => v.close());

  const startedAt = Date.now();
  r1.send({ type: "event", room: R1, event: { type: "ui_prompt_start", kind: "confirm", title: "Confirm switch?" } });
  const w = await v.type("room_waiting", waitingOfRoom(v, R1));
  assert.deepEqual(w.waiting, []);
  assert.equal(w.waitingPrompt.kind, "confirm");
  assert.equal(w.waitingPrompt.title, "Confirm switch?");
  assert.equal(typeof w.waitingPrompt.at, "number");
  assert.ok(w.waitingPrompt.at >= startedAt - 5, "at is when relay received the signal");
  assert.equal(w.waitingPrompt.reason, undefined, "waitingPrompt includes only kind/title/at");
});

test("device window room_list omits new viewer-only fields (zero declared caps)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "mac-wait-1";
  const r1 = await extensionRoom(relay, R1, { deviceId: DEV });
  t.after(() => r1.close());
  r1.send({ type: "event", room: R1, event: dialogOpen("dlg-dev", { answerable: true }) });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const win = await deviceWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: ["/tmp"] });
  t.after(() => win.close());
  const list = await win.type("room_list", (f) => Array.isArray(f.rooms) && f.rooms.some((r) => r.id === R1));
  const entry = list.rooms.find((r) => r.id === R1);
  assert.ok(entry);
  assert.equal(Object.prototype.hasOwnProperty.call(entry, "waiting"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(entry, "waitingPrompt"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(entry, "lastTurnEnd"), false, "device window gets the cleanest view");
  assert.deepEqual(list.devices.map((d) => d.id), [DEV], "device window sees only its own device");
});

/* ---------- Design D §2.3: recent room activity summary lastEvent (cap room.activity) ---------- */

const { observeRoomTurnEvent, roomsViewFor, clearSessionState } = require("../relay/rooms.js");

test("lastEvent: allowlisted events update summary with toolName metadata only (no args/body)", () => {
  const room = { lastTurnEnd: null, turnOutcome: null, turnSettled: false, lastEvent: null };
  observeRoomTurnEvent(room, { type: "turn_start" }, 1000);
  assert.deepEqual(room.lastEvent, { type: "turn_start", at: 1000 });
  observeRoomTurnEvent(room, { type: "tool_execution_start", toolName: "bash", args: { command: "rm -rf /" }, partialResult: "body" }, 2000);
  assert.deepEqual(room.lastEvent, { type: "tool_execution_start", toolName: "bash", at: 2000 }, "only type/toolName/at enter summary; never args or body");
  observeRoomTurnEvent(room, { type: "message_update", delta: "body delta" }, 3000);
  assert.deepEqual(room.lastEvent, { type: "message_update", at: 3000 });
  observeRoomTurnEvent(room, { type: "tool_execution_update", toolName: "bash" }, 4000);
  assert.deepEqual(room.lastEvent, { type: "message_update", at: 3000 }, "non-allowlisted events are ignored");
  observeRoomTurnEvent(room, { type: "compaction_start" }, 5000);
  assert.deepEqual(room.lastEvent, { type: "compaction_start", at: 5000 });
});

test("lastEvent: cleared on agent_settled and clearSessionState", () => {
  const room = { lastTurnEnd: null, turnOutcome: null, turnSettled: false, lastEvent: null };
  observeRoomTurnEvent(room, { type: "message_update" }, 1000);
  assert.ok(room.lastEvent);
  observeRoomTurnEvent(room, { type: "message_end", message: { role: "assistant", stopReason: "stop" } }, 1500);
  observeRoomTurnEvent(room, { type: "agent_settled" }, 2000);
  assert.equal(room.lastEvent, null, "cleared on settle so status falls back to lastTurnEnd");
  assert.deepEqual(room.lastTurnEnd, { kind: "done", at: 2000 }, "settlement summary remains updated");
  observeRoomTurnEvent(room, { type: "message_update" }, 3000);
  assert.ok(room.lastEvent);
  clearSessionState(room);
  assert.equal(room.lastEvent, null, "clearSessionState also clears lastEvent");
});

test("roomsViewFor: strips lastEvent without room.activity and keeps it when declared", () => {
  const entry = { id: "r1", lastEvent: { type: "message_update", at: 9 }, lastTurnEnd: { kind: "done", at: 8 }, waiting: [], waitingPrompt: null };
  const legacy = { _state: { caps: new Set(["room.attention", "room.dialogs", "dialog.respond"]) } };
  const [stripped] = roomsViewFor(legacy, [entry]);
  assert.ok(!("lastEvent" in stripped), "legacy client without room.activity omits lastEvent");
  assert.deepEqual(stripped.lastTurnEnd, { kind: "done", at: 8 });
  assert.ok("lastEvent" in entry, "filtering does not mutate source entry");
  const modern = { _state: { caps: new Set(["room.attention", "room.dialogs", "dialog.respond", "room.activity"]) } };
  const [kept] = roomsViewFor(modern, [entry]);
  assert.deepEqual(kept.lastEvent, { type: "message_update", at: 9 });
  const bare = { _state: { caps: new Set() } };
  const [cleanest] = roomsViewFor(bare, [entry]);
  assert.ok(!("lastEvent" in cleanest) && !("lastTurnEnd" in cleanest) && !("waiting" in cleanest), "zero-cap connection gets the cleanest entry");
});

test("room.storage: retry status follows the viewer capability without sharing inbox payloads", async t => {
  const relay = await boot();
  const { store } = relay;
  const original = store._appendBatch;
  t.after(async () => {
    store._appendBatch = original;
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  await extensionRoom(relay, R1);
  store._appendBatch = () => ({ ok: false, writtenLines: 0, error: new Error("outage") });
  store.record(R1, { type: "remote_message", text: "retry this write" });
  store.flushAll();
  const compat = await viewer(relay, ["room.inbox"]);
  const next = await viewer(relay, ["room.storage"]);
  const target = msg => msg.rooms.find(r => r.id === R1);
  assert.equal(target(compat.auth).writePending, undefined);
  assert.equal(target(next.auth).writePending, true);
  compat.v.send(rosterQuery());
  next.v.send(rosterQuery());
  const compatList = await compat.v.type("roster");
  const nextList = await next.v.type("roster");
  assert.equal(target(compatList).writePending, undefined);
  assert.ok(Array.isArray(compatList.inbox));
  assert.equal(target(nextList).writePending, true);
  assert.deepEqual(nextList.inbox, []);
  store._appendBatch = original;
  store.flushAll();
  await next.v.type("roster", msg => !target(msg)?.writePending);
});

test("receipt warnings follow the affected room and clear on retry even with transcripts disabled", async t => {
  const dir = tmpDir();
  const relay = await boot({ dataDir: dir, persistTranscripts: false });
  const rename = fs.renameSync;
  let file;
  const close = [];
  t.after(async () => {
    fs.renameSync = rename;
    if (file && relay.rooms.receipts.readPending) fs.rmSync(file, { force: true });
    close.forEach(c => c.close());
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const host = await extensionRoom(relay, R1);
  close.push(host, await extensionRoom(relay, R2));
  const room = relay.rooms.peek(R1);
  const receipts = relay.rooms.receipts;
  file = receipts._file(room.accountId, room.deviceId, room.id);
  const report = id => host.send({ type: "event", room: R1, event: { type: "remote_message_delivered", cid: id } });
  const { v, auth } = await viewer(relay, ["room.storage"]);
  close.push(v);
  const row = (message, id = R1) => message.rooms.find(item => item.id === id);
  assert.equal(row(auth).receiptState, undefined);
  fs.renameSync = (from, to) => {
    if (to === file) throw Object.assign(new Error("outage"), { code: "ENOSPC" });
    return rename(from, to);
  };
  report("unsaved");
  const pending = await v.type("roster", f => row(f)?.receiptState === "pending");
  assert.equal(row(pending, R2).receiptState, undefined);
  assert.equal(row(pending).writePending, undefined);
  const compat = await viewer(relay, ["room.inbox"]);
  const modern = await viewer(relay, ["room.storage"]);
  close.push(compat.v, modern.v);
  assert.equal(row(compat.auth).receiptState, undefined);
  assert.equal(row(modern.auth).receiptState, "pending");
  fs.renameSync = rename;
  receipts.retry();
  await v.type("roster", f => row(f) && !row(f).receiptState);
  const saved = fs.readFileSync(file);
  fs.writeFileSync(file, "{incomplete");
  report("unreadable");
  await v.type("roster", f => row(f)?.receiptState === "unavailable");
  assert.equal(fs.readFileSync(file, "utf8"), "{incomplete");
  fs.writeFileSync(file, saved);
  receipts.retry();
  await v.type("roster", f => row(f) && !row(f).receiptState);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries.length, 2);
  assert.ok(compat.v.frames.filter(f => f.rooms).every(f => !row(f)?.receiptState));
});
