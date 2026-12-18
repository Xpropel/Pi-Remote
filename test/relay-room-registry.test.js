"use strict";
// D-4: relay room-registry hygiene. Attach re-registrations mint a fresh
// room shell per restart (new room id, same device + workspace); before
// D-4 the registry grew by a handful of shells per re-registration and
// never shrank (registration renewed lastActivity, so the idle evictor
// never fired). These tests pin the fix: registration does not renew the
// idle clock, going offline stamps it, a live registration supersedes
// empty stale shells for the same device + workspace, and the shared
// teardown also clears the room's inbox turn entries -- while anything
// live, watched, stored, dialog-pending or schedule-armed is preserved.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { Rooms, recordFinalFrame, finalFramesOf, snapshotBodyWithFinalFrames, FINAL_FRAMES_TTL_MS, FINAL_FRAMES_MAX_PER_ROOM } = require("../relay/rooms.js");
const { InboxStore } = require("../relay/inbox.js");
const { startRelay } = require("../relay/server.js");

const ADMIN_TOKEN = "registry-admin-token-0123456789";

/* ---------------- unit: Rooms in isolation ---------------- */

function fakeStore(infos = {}) {
  return {
    info: (id) => infos[id] || { exists: false, msgCount: 0, indexing: false },
    exists: (id) => !!(infos[id] && infos[id].onDisk),
  };
}

function fakeSchedule(armedByRoom = {}) {
  const retired = [];
  return {
    retired,
    store: { armedOfRoom: (roomId) => armedByRoom[roomId] || [] },
    bindHost() {},
    retireRoom(id) { retired.push(id); },
  };
}

function makeRooms(extra = {}) {
  const rooms = new Rooms({ roomIdleEvictMs: 1000, snapshotCacheTtlMs: 1000 });
  if (extra.store) rooms.bindStore(extra.store);
  if (extra.inbox) rooms.bindInbox(extra.inbox);
  if (extra.schedule) rooms.bindSchedule(extra.schedule);
  return rooms;
}

function shell(rooms, id, { deviceId = "dev-1", cwd = "/work", accountId = "admin" } = {}) {
  const r = rooms.get(id);
  r.deviceId = deviceId;
  r.cwd = cwd;
  r.accountId = accountId;
  r.online = false;
  r.local = null;
  return r;
}

function liveRoom(rooms, id, opts = {}) {
  const r = shell(rooms, id, opts);
  r.online = true;
  r.local = { fake: true };
  return r;
}

test("D-4: get({activity:false}) does not renew lastActivity; normal get still renews it", () => {
  const rooms = makeRooms();
  const r = rooms.get("r1");
  r.lastActivity = 1000;
  assert.equal(rooms.get("r1", { activity: false }).lastActivity, 1000, "registration path must not refresh idle clock");
  assert.ok(rooms.get("r1").lastActivity > 1000, "normal get still refreshes idle clock");
  assert.equal(rooms.get("r1").lastRegisterAt, null, "new shell starts with lastRegisterAt null");
});

test("D-4: supersede reclaims empty shells for the same device+workspace; leaves live/other-cwd/other-device alone", () => {
  const rooms = makeRooms();
  const live = liveRoom(rooms, "live-1");
  shell(rooms, "stale-1");
  shell(rooms, "stale-2");
  shell(rooms, "stale-3");
  shell(rooms, "other-cwd", { cwd: "/elsewhere" });
  shell(rooms, "other-dev", { deviceId: "dev-2" });
  assert.equal(rooms.supersedeStaleShells(live), 3);
  assert.deepEqual([...rooms.map.keys()].sort(), ["live-1", "other-cwd", "other-dev"]);
});

test("D-4: supersede is a no-op for live rooms missing deviceId or cwd", () => {
  const rooms = makeRooms();
  shell(rooms, "stale-1");
  const bare = rooms.get("bare");
  assert.equal(rooms.supersedeStaleShells(bare), 0);
  assert.ok(rooms.peek("stale-1"));
});

test("D-4: shells with stored transcript are preserved (msgCount / indexing / disk-only)", () => {
  const store = fakeStore({
    "has-msgs": { exists: true, msgCount: 2, indexing: false },
    "indexing": { exists: true, msgCount: 0, indexing: true },
    "disk-only": { exists: false, msgCount: 0, indexing: false, onDisk: true },
    "empty-shell": { exists: true, msgCount: 0, indexing: false },
  });
  const rooms = makeRooms({ store });
  const live = liveRoom(rooms, "live-1");
  shell(rooms, "has-msgs");
  shell(rooms, "indexing");
  shell(rooms, "disk-only");
  shell(rooms, "empty-shell");
  assert.equal(rooms.supersedeStaleShells(live), 1, "only the truly empty shell is reclaimed");
  assert.ok(rooms.peek("has-msgs") && rooms.peek("indexing") && rooms.peek("disk-only"));
  assert.equal(rooms.peek("empty-shell"), null);
});

test("D-4: shells with unanswered dialogs (room slot or inbox waiting entry) are preserved", () => {
  const inbox = new InboxStore(null);
  const rooms = makeRooms({ inbox });
  const live = liveRoom(rooms, "live-1");
  const withDialog = shell(rooms, "dlg-room");
  withDialog.dialogs = { "dlg-1": { dialogId: "dlg-1", kind: "select", startedAt: 1 } };
  shell(rooms, "inbox-room");
  inbox.upsert({ key: "w1", accountId: "admin", roomId: "inbox-room", kind: "waiting", subkind: "dialog", at: 100 });
  shell(rooms, "plain-shell");
  assert.equal(rooms.supersedeStaleShells(live), 1);
  assert.ok(rooms.peek("dlg-room"), "shell with active dialog is preserved");
  assert.ok(rooms.peek("inbox-room"), "shell with waiting inbox entry is preserved");
  assert.equal(rooms.peek("plain-shell"), null);
});

test("D-4: reclaiming a shell also clears its inbox turn entries (P5) and retires armed schedules", () => {
  const inbox = new InboxStore(null);
  const schedule = fakeSchedule();
  const rooms = makeRooms({ inbox, schedule });
  const live = liveRoom(rooms, "live-1");
  shell(rooms, "gone-room");
  inbox.upsert({ key: "t1", accountId: "admin", roomId: "gone-room", kind: "done", subkind: "turn", at: 100 });
  assert.equal(inbox.roomEntries("admin", "gone-room").length, 1);
  assert.equal(rooms.supersedeStaleShells(live), 1);
  assert.equal(inbox.roomEntries("admin", "gone-room").length, 0, "turn entry cleared with shell");
  assert.deepEqual(schedule.retired, ["gone-room"], "armed schedule retired with shell");
});

test("D-4: sibling shells that have armed schedules, viewers, or are online are preserved", () => {
  const schedule = fakeSchedule({ "sched-room": [{ id: "s1" }] });
  const rooms = makeRooms({ schedule });
  const live = liveRoom(rooms, "live-1");
  shell(rooms, "sched-room");
  const watched = shell(rooms, "watched-room");
  watched.viewers.add({ fake: true });
  const online = shell(rooms, "online-room");
  online.online = true;
  assert.equal(rooms.supersedeStaleShells(live), 0);
  assert.ok(rooms.peek("sched-room") && rooms.peek("watched-room") && rooms.peek("online-room"));
});

test("D-4: evictIdle uses shared teardown -- expired shell clears turn entries while live room stays", () => {
  const inbox = new InboxStore(null);
  const rooms = makeRooms({ inbox });
  const old = shell(rooms, "old-room");
  old.lastActivity = 0;
  inbox.upsert({ key: "t1", accountId: "admin", roomId: "old-room", kind: "done", subkind: "turn", at: 100 });
  liveRoom(rooms, "live-1");
  assert.equal(rooms.evictIdle(), 1);
  assert.equal(rooms.peek("old-room"), null);
  assert.equal(inbox.roomEntries("admin", "old-room").length, 0);
  assert.ok(rooms.peek("live-1"));
});

/* ---------------- integration: real relay, real sockets ---------------- */

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-registry-"));
}

function boot(extra = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: "lt",
    allowLegacyLocal: true,
    viewerToken: "vt",
    adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    ...extra,
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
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
  ws.on("error", () => {});
  const api = {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) { ws.send(JSON.stringify(obj)); },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) {
        hit.__taken = true;
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`));
          }, ms),
        };
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() { ws.terminate(); },
  };
  return api;
}

async function authedLocal(relay) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: "lt" });
  const auth = await c.type("auth_result");
  assert.equal(auth.ok, true);
  return c;
}

async function until(fn, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}

test("D-4: re-registration storm keeps only the newest room for the same device+workspace", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const N = 8;
  for (let i = 1; i <= N; i++) {
    const c = await authedLocal(relay);
    c.send({
      type: "room_register",
      room: { id: "storm-" + i, label: "S" + i, cwd: "/work", deviceId: "dev-storm", deviceName: "Storm", platform: "linux" },
    });
    await c.type("room_registered");
    assert.equal(relay.rooms.map.size, 1, `registry should hold only 1 room after registration ${i} (got ${[...relay.rooms.map.keys()]})`);
    assert.ok(relay.rooms.peek("storm-" + i), "newest room is registered");
    if (i < N) {
      c.close();
      assert.ok(await until(() => {
        const r = relay.rooms.peek("storm-" + i);
        return !r || r.online === false;
      }), "previous room goes offline after disconnect");
    } else {
      t.after(() => c.close());
    }
  }
});

test("D-4: disconnect path stamps lastActivity so idle timer starts when session ends", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await authedLocal(relay);
  t.after(() => c.close());
  c.send({
    type: "room_register",
    room: { id: "stamp-room", label: "S", cwd: "/work", deviceId: "dev-stamp", platform: "linux" },
  });
  await c.type("room_registered");
  const room = relay.rooms.peek("stamp-room");
  assert.ok(room);
  room.lastActivity = 1; // pretend room was idle long ago
  c.close();
  assert.ok(await until(() => room.online === false), "room goes offline on disconnect");
  assert.ok(room.lastActivity > 1, "disconnect path must stamp lastActivity");
});

test("D-4: harness_start prefers the device's active room over an older room with higher lastActivity", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  win.send({
    type: "device_register",
    device: { id: "dev-pref", name: "Win", platform: "windows", projects: ["D:\\work"], windowExpiresAt: 1791437613000 },
  });
  const extOld = await authedLocal(relay);
  t.after(() => extOld.close());
  extOld.send({
    type: "room_register",
    room: { id: "room-old", label: "old", cwd: "D:\\work", deviceId: "dev-pref", deviceName: "Win", platform: "windows" },
  });
  await extOld.type("room_registered");
  const extNew = await authedLocal(relay);
  t.after(() => extNew.close());
  extNew.send({
    type: "room_register",
    room: { id: "room-new", label: "new", cwd: "D:\\work", deviceId: "dev-pref", deviceName: "Win", platform: "windows" },
  });
  await extNew.type("room_registered");
  // Active room is room-new (recorded on register); invert lastActivity to verify D-4 precedence.
  relay.rooms.peek("room-old").lastActivity = Date.now() + 100000;
  relay.rooms.peek("room-new").lastActivity = 1;

  const v = client(relay.viewerPort);
  t.after(() => v.close());
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt" });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  v.send({ type: "command", id: "h1", deviceId: "dev-pref", command: "harness_start", args: { cwd: "D:\\work" } });
  const ack = await v.type("ack", (f) => f.id === "h1");
  assert.equal(ack.ok, true);
  assert.equal(ack.data.status, "already_running");
  assert.equal(ack.data.roomId, "room-new", "should pick active room instead of stale room with larger lastActivity");
});

/* ---------------- D (U1): createdAt on room shells ---------------- */

test("D: createdAt is stamped at creation and stays immutable across activity/register refreshes", () => {
  const rooms = makeRooms();
  const before = Date.now();
  const r = rooms.get("stamp-1");
  const after = Date.now();
  assert.ok(Number.isFinite(r.createdAt) && r.createdAt >= before && r.createdAt <= after, "stamped on creation");
  const stamp = r.createdAt;
  r.lastActivity = 1;
  rooms.get("stamp-1"); // normal get refreshes lastActivity
  rooms.get("stamp-1", { activity: false }); // registration path
  rooms.touch(r);
  assert.equal(r.createdAt, stamp, "createdAt never changes");
  assert.ok(r.lastActivity > 1, "lastActivity still refreshes");
});

test("D: list() exposes createdAt and listFor() keeps it regardless of caps", () => {
  const rooms = makeRooms();
  const r = shell(rooms, "listed-1");
  const entry = rooms.list().find((e) => e.id === "listed-1");
  assert.ok(entry, "offline new room should appear in list");
  assert.equal(entry.createdAt, r.createdAt);
  const viewedEntry = rooms.listFor({}).find((e) => e.id === "listed-1");
  assert.ok(viewedEntry);
  assert.equal(viewedEntry.createdAt, r.createdAt, "createdAt is not gated by cap");
});

test("D: evictIdle checks only lastActivity (new createdAt cannot save idle; old createdAt cannot evict active)", () => {
  const rooms = makeRooms({ store: fakeStore() });
  const fresh = shell(rooms, "fresh-created");
  fresh.createdAt = Date.now(); // just created
  fresh.lastActivity = 0; // long idle
  const ancient = shell(rooms, "ancient-created");
  ancient.createdAt = 1; // created long ago
  ancient.lastActivity = Date.now(); // active just now
  assert.equal(rooms.evictIdle(), 1);
  assert.equal(rooms.peek("fresh-created"), null, "new createdAt does not prevent idle eviction");
  assert.ok(rooms.peek("ancient-created"), "old createdAt does not cause active eviction");
});

/* ---------------- E1: per-room delivery finals ---------------- */

test("E1: recordFinalFrame records, replaces, and ignores invalid entries", () => {
  const rooms = makeRooms();
  const room = rooms.get("fin-1");
  assert.deepEqual(finalFramesOf(room), []);
  const base = Date.now();
  recordFinalFrame(room, "cid-a", "delivered", base + 1000);
  recordFinalFrame(room, "cid-b", "failed", base + 2000);
  assert.deepEqual(finalFramesOf(room, base + 3000), [
    { cid: "cid-a", disposition: "delivered", at: base + 1000 },
    { cid: "cid-b", disposition: "failed", at: base + 2000 },
  ]);
  recordFinalFrame(room, "cid-a", "failed", base + 2500); // same cid updated moves to newest
  assert.deepEqual(finalFramesOf(room, base + 3000), [
    { cid: "cid-b", disposition: "failed", at: base + 2000 },
    { cid: "cid-a", disposition: "failed", at: base + 2500 },
  ]);
  recordFinalFrame(room, "", "delivered", base + 2600);
  recordFinalFrame(room, "cid-c", "unknown", base + 2600);
  recordFinalFrame(null, "cid-d", "delivered", base + 2600);
  assert.equal(finalFramesOf(room, base + 3000).length, 2, "empty cid / invalid disposition ignored");
});

test("E1: finalFrames TTL expires after 10 minutes", () => {
  const rooms = makeRooms();
  const room = rooms.get("fin-ttl");
  const now = Date.now();
  recordFinalFrame(room, "cid-old", "delivered", now - FINAL_FRAMES_TTL_MS - 1);
  recordFinalFrame(room, "cid-new", "failed", now);
  assert.deepEqual(finalFramesOf(room, now), [{ cid: "cid-new", disposition: "failed", at: now }]);
  assert.equal(room.finalFrames.size, 1, "expired entry removed from map");
});

test("E1: finalFrames cap evicts oldest entries (200 max)", () => {
  const rooms = makeRooms();
  const room = rooms.get("fin-cap");
  const base = Date.now();
  for (let i = 0; i < FINAL_FRAMES_MAX_PER_ROOM + 5; i++) {
    recordFinalFrame(room, "cid-" + i, i % 2 ? "failed" : "delivered", base + i);
  }
  const out = finalFramesOf(room, base + FINAL_FRAMES_MAX_PER_ROOM + 5);
  assert.equal(out.length, FINAL_FRAMES_MAX_PER_ROOM);
  assert.equal(out[0].cid, "cid-5", "oldest 5 evicted");
  assert.equal(out[out.length - 1].cid, "cid-" + (FINAL_FRAMES_MAX_PER_ROOM + 4));
});

test("E1: snapshotBodyWithFinalFrames leaves body unchanged when empty and appends finalFrames when present", () => {
  const rooms = makeRooms();
  const room = rooms.get("fin-body");
  const body = `"rev":"r1","seq":3,"truncated":false,"messages":[]`;
  assert.equal(snapshotBodyWithFinalFrames(body, room), body, "body unchanged when no final frames");
  const at = Date.now();
  recordFinalFrame(room, "cid-x", "delivered", at);
  const wrapped = snapshotBodyWithFinalFrames(body, room);
  const frame = JSON.parse(`{"type":"snapshot","room":"fin-body","busy":false,${wrapped}}`);
  assert.deepEqual(frame.finalFrames, [{ cid: "cid-x", disposition: "delivered", at }]);
  assert.deepEqual(frame.messages, []);
});

test("E1: final outcomes produced while away are replayed in snapshot finalFrames on resubscribe (delivered + failed)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const local = await authedLocal(relay);
  t.after(() => local.close());
  local.send({
    type: "room_register",
    room: { id: "e1-room", label: "E1", cwd: "/work", deviceId: "dev-e1", deviceName: "E1", platform: "linux" },
  });
  await local.type("room_registered");

  const viewer = client(relay.viewerPort);
  t.after(() => viewer.close());
  await viewer.opened;
  viewer.send({ type: "auth", role: "viewer", token: "vt" });
  assert.equal((await viewer.type("auth_result")).ok, true);

  // First subscribe: empty snapshot omits finalFrames
  viewer.send({ type: "subscribe", room: "e1-room" });
  await local.type("resend_snapshot");
  local.send({ type: "snapshot", room: "e1-room", messages: [] });
  const snap1 = await viewer.type("snapshot", (f) => f.room === "e1-room");
  assert.ok(!("finalFrames" in snap1), "snapshot keeps original shape when no finals exist");

  // Away: local settles delivered (event) and failed (dedicated frame)
  viewer.send({ type: "unsubscribe", room: "e1-room" });
  local.send({ type: "event", room: "e1-room", event: { type: "remote_message_delivered", cid: "e1-cid-ok", at: Date.now() } });
  local.send({ type: "remote_message_failed", room: "e1-room", cid: "e1-cid-bad", text: "hello", error: "Injection failed" });
  assert.ok(await until(() => {
    const room = relay.rooms.peek("e1-room");
    return !!(room && room.finalFrames && room.finalFrames.size === 2);
  }), "both finals recorded on room");

  // Resubscribe: snapshot must include both final entries
  viewer.send({ type: "subscribe", room: "e1-room" });
  await local.type("resend_snapshot");
  local.send({ type: "snapshot", room: "e1-room", messages: [] });
  const snap2 = await viewer.type("snapshot", (f) => f.room === "e1-room" && Array.isArray(f.finalFrames));
  assert.equal(snap2.finalFrames.length, 2);
  const byCid = new Map(snap2.finalFrames.map((f) => [f.cid, f]));
  assert.equal(byCid.get("e1-cid-ok").disposition, "delivered");
  assert.equal(byCid.get("e1-cid-bad").disposition, "failed");
  assert.ok(Number.isFinite(byCid.get("e1-cid-ok").at) && Number.isFinite(byCid.get("e1-cid-bad").at));
});
