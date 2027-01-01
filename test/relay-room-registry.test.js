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
const { ScheduleStore, ScheduleEngine } = require("../relay/schedule.js");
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
    store: {
      armedOfRoom: roomId => armedByRoom[roomId] || [],
      listRoom: (_accountId, roomId) => armedByRoom[roomId] || [],
    },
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

test("reaping a room only retires timers for the account and device owning that shell", t => {
  const store = new ScheduleStore(null);
  const schedule = new ScheduleEngine({ store });
  const inbox = new InboxStore(null);
  const rooms = makeRooms({ schedule, inbox });
  t.after(() => rooms.dispose());
  const id = "copy";
  const task = { roomId: id, kind: "once", at: Date.now() + 60000, text: "check", segment: "steer" };
  const create = (accountId, deviceId) => {
    shell(rooms, id, { accountId, deviceId });
    return schedule.create(accountId, task).entry;
  };
  const otherOwner = create("other", "desktop");
  const otherComputer = create("admin", "laptop");
  const current = create("admin", "desktop");
  assert.equal(rooms.shellHasArmedSchedule(rooms.peek(id)), true);
  assert.equal(rooms.reapShell(id), true);
  assert.equal(current.retireReason, "session_ended");
  assert.equal(otherOwner.state, "armed");
  assert.equal(otherComputer.state, "armed");
  const empty = shell(rooms, id, { accountId: "admin", deviceId: "desktop" });
  assert.equal(rooms.shellHasArmedSchedule(empty), false);
  assert.equal(rooms.shellHasArmedSchedule({ ...empty, deviceId: "laptop" }), true);
  assert.equal(rooms.shellHasArmedSchedule({ ...empty, accountId: "other" }), true);
  const alert = { key: "sched:late", accountId: "admin", deviceId: "tablet", roomId: id, at: Date.now() };
  assert.ok(inbox.upsertScheduleError(alert));
  assert.equal(rooms.shellHasArmedSchedule(empty), false);
  assert.equal(rooms.shellHasArmedSchedule({ ...empty, deviceId: "tablet" }), true);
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
  c.send({ type: "auth", proto: 5, role: "local", token: "lt" });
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
    device: { sessionAccess: "all", id: "dev-pref", name: "Win", platform: "windows", projects: ["D:\\work"], windowExpiresAt: 1791437613000 },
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
  v.send({ type: "auth", proto: 5, role: "viewer", token: "vt" });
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

test("health room counts use the same visibility rules without reading session details", t => {
  const now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const rooms = makeRooms({ schedule: fakeSchedule({ scheduled: [{ id: "pending" }] }) });
  liveRoom(rooms, "online");
  liveRoom(rooms, "still-sealing").sealing = true;
  liveRoom(rooms, "being-removed");
  rooms.cleanup = { has: (_account, _device, id) => id === "being-removed" };
  shell(rooms, "outside").lastActivity = now - 1001;
  shell(rooms, "boundary").lastActivity = now - 1000;
  shell(rooms, "scheduled").lastActivity = 0;
  const watched = shell(rooms, "watched");
  watched.lastActivity = 0;
  watched.viewers.add({});
  const visible = rooms.list();
  assert.deepEqual(visible.map(r => r.id).sort(), ["boundary", "online", "scheduled", "watched"]);
  assert.deepEqual(rooms.list({ includeOffline: false }).map(r => r.id), ["online"]);
  let reads = 0;
  rooms.sessionLookup = rooms.deviceSnapshot = rooms.schedulesOf = () => { reads++; return []; };
  assert.deepEqual(rooms.listedCounts(), { online: 1, total: 4 });
  watched.viewers.clear();
  assert.deepEqual(rooms.listedCounts(), { online: 1, total: 3 });
  assert.equal(reads, 0);
});

test("D: list() exposes createdAt and listFor() keeps it regardless of caps", () => {
  const rooms = makeRooms();
  const r = shell(rooms, "listed-1");
  const entry = rooms.list().find((e) => e.id === "listed-1");
  assert.ok(entry, "offline new room should appear in list");
  assert.equal(entry.createdAt, r.createdAt);
  const viewedEntry = rooms.listFor({ _state: { accountId: "admin" } }).find((e) => e.id === "listed-1");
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

test("delivery records allow one unknown-to-confirmed transition and ignore duplicates and invalid entries", () => {
  const rooms = makeRooms();
  const room = rooms.get("fin-1");
  assert.deepEqual(finalFramesOf(room), []);
  const base = Date.now();
  recordFinalFrame(room, "cid-a", "unknown", base + 1000);
  recordFinalFrame(room, "cid-b", "failed", base + 2000);
  assert.deepEqual(finalFramesOf(room, base + 3000), [
    { cid: "cid-a", disposition: "unknown", at: base + 1000 },
    { cid: "cid-b", disposition: "failed", at: base + 2000 },
  ]);
  recordFinalFrame(room, "cid-a", "failed", base + 2500); // same cid updated moves to newest
  assert.deepEqual(finalFramesOf(room, base + 3000), [
    { cid: "cid-b", disposition: "failed", at: base + 2000 },
    { cid: "cid-a", disposition: "failed", at: base + 2500 },
  ]);
  recordFinalFrame(room, "", "delivered", base + 2600);
  recordFinalFrame(room, "cid-c", "wrong", base + 2600);
  for (const outcome of ["unknown", "failed", "delivered", "canceled"]) {
    assert.equal(recordFinalFrame(room, "cid-a", outcome, base + 2800), false);
    assert.deepEqual(room.finalFrames.get("cid-a"), { disposition: "failed", at: base + 2500 });
  }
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
  viewer.send({ type: "auth", proto: 5, role: "viewer", token: "vt" });
  assert.equal((await viewer.type("auth_result")).ok, true);

  // First subscribe: empty snapshot omits finalFrames
  viewer.send({ type: "subscribe", room: "e1-room" });
  await local.type("resend_snapshot");
  local.send({ type: "snapshot", room: "e1-room", messages: [] });
  const snap1 = await viewer.type("snapshot", (f) => f.room === "e1-room");
  assert.ok(!("finalFrames" in snap1), "snapshot keeps original shape when no finals exist");

  // Disk recovery targets every protocol 5 subscriber without an
  // additional capability declaration, and only the current table.
  const restored = [{ cid: "missed", disposition: "delivered", at: Date.now() }];
  relay.rooms.recoveredReceipts("e1-room", new Map(), [{ ...restored[0], cid: "obsolete" }]);
  relay.rooms.recoveredReceipts("e1-room", relay.rooms.peek("e1-room").finalFrames, restored);
  assert.deepEqual((await viewer.type("delivery_receipts")).finalFrames, restored);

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

async function subscribedViewer(t, relay) {
  const viewer = client(relay.viewerPort);
  t.after(() => viewer.close());
  await viewer.opened;
  viewer.send({ type: "auth", proto: 5, role: "viewer", token: "vt" });
  assert.equal((await viewer.type("auth_result")).ok, true);
  return viewer;
}

test("cold history: the first snapshot waits for indexing and is cached only after the full scan", async (t) => {
  const { RoomStore } = require("../relay/store");
  const dataDir = tmpDir();
  const id = "cold";
  const messages = Array.from({ length: 150 }, (_, n) => ({
    role: "assistant", timestamp: n + 1, content: "x".repeat(8100),
  }));
  const seed = new RoomStore(dataDir, { persist: true, prewarm: false });
  seed.seedOrMerge(id, messages);
  const relay = await boot({ dataDir, persistTranscripts: true });
  t.after(async () => {
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const viewer = await subscribedViewer(t, relay);
  viewer.send({ type: "subscribe", room: id });
  const first = await viewer.type("snapshot");
  assert.equal(first.messages.length, messages.length);
  assert.deepEqual(first.messages.at(-1), messages.at(-1));
  assert.equal(first.truncated, false);
  assert.ok(first.rev);
  viewer.send({ type: "subscribe", room: id });
  assert.equal((await viewer.type("snapshot")).messages.length, messages.length);
});

test("delayed index completion coalesces repeated requests and respects unsubscribe and room changes", async (t) => {
  const relay = await boot({ persistTranscripts: true });
  t.after(() => relay.close());
  const store = relay.store;
  const id = "delayed";
  store.seedOrMerge(id, [{ role: "user", content: "one" }, { role: "assistant", content: "two" }]);
  store.seedOrMerge("other", [{ role: "user", content: "other" }]);
  const info = store.info.bind(store);
  const rev = info(id).rev;
  // Control completion order independently of the speed of the test filesystem.
  let release;
  const job = new Promise((resolve) => { release = resolve; });
  store.info = (rid) => rid === id ? { ...info(rid), indexing: true } : info(rid);
  store.whenIndexed = () => job;
  const staying = await subscribedViewer(t, relay);
  const leaving = await subscribedViewer(t, relay);
  const switching = await subscribedViewer(t, relay);
  for (const v of [staying, leaving, switching]) {
    v.send({ type: "subscribe", room: id });
    await v.type("subscribed");
  }
  staying.send({ type: "subscribe", room: id, since: { rev, seq: 1 } });
  await staying.type("subscribed");
  leaving.send({ type: "unsubscribe", room: id });
  switching.send({ type: "subscribe", room: "other" });
  await switching.type("snapshot", (s) => s.room === "other");
  assert.ok(await until(() => relay.rooms.peek(id).viewers.size === 1));
  assert.equal(relay.rooms.peek(id).snap, null);
  store.info = info;
  release();
  const delta = await staying.type("snapshot");
  assert.equal(delta.delta, true);
  assert.equal(delta.messages.length, 1);
  assert.equal(delta.messages[0].content, "two");
  for (const v of [leaving, switching]) {
    // A subsequent request on the same connection puts a barrier after queued sends.
    v.send({ type: "subscribe", room: "other" });
    await v.type("snapshot", (s) => s.room === "other");
    assert.equal(v.frames.some((s) => s.type === "snapshot" && s.room === id), false);
  }
  assert.equal(staying.frames.filter((s) => s.type === "snapshot").length, 1);
});

for (const action of ["disconnect", "room_closed", "switch"]) {
  test("resend: " + action + " resolves initial subscription with delivery finals and no pending spinner", async (t) => {
    const relay = await boot({ resendSnapshotWaitMs: 5000 });
    t.after(() => relay.close());
    const local = await authedLocal(relay);
    t.after(() => local.close());
    const viewer = await subscribedViewer(t, relay);
    const id = "pending";
    local.send({ type: "room_register", room: { id, label: id, cwd: "/work" } });
    await local.type("room_registered");
    local.send({ type: "event", room: id, event: { type: "remote_message_delivered", cid: "queued-1" } });
    assert.ok(await until(() => relay.rooms.peek(id).finalFrames?.size === 1));
    viewer.send({ type: "subscribe", room: id });
    await local.type("resend_snapshot");
    if (action === "disconnect") local.close();
    else if (action === "switch") local.send({ type: "room_register", room: { id: "next" } });
    else local.send({ type: "room_closed", room: id });
    await viewer.type("room_offline", (s) => s.room === id);
    const snapshot = await viewer.type("snapshot", (s) => s.room === id);
    assert.notEqual(snapshot.snapshotPending, true);
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.finalFrames[0].cid, "queued-1");
    assert.equal(snapshot.finalFrames[0].disposition, "delivered");
    const room = relay.rooms.peek(id);
    assert.equal(room.resendTimer, null);
    assert.deepEqual(room.resendWaiters, []);
  });
}

test("short-lived receipt files isolate targets, retain only bounded metadata and respect explicit deletion", async t => {
  const {DeliveryReceipts}=require("../relay/receipts.js");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"delivery-meta-"));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  let now=Date.now();
  const make=()=>new DeliveryReceipts(dir,{now:()=>now});
  const room={accountId:"a",deviceId:"device-1",id:"reports.rev1",label:"sensitive label"};
  const store=make();
  store.attach(room);
  for(let i=0;i<215;i++) recordFinalFrame(room,"m"+i,"delivered",now);
  store.save(room);
  const f=store._file("a","device-1",room.id);
  const body=fs.readFileSync(f,"utf8");
  const raw=JSON.parse(body);
  assert.equal(raw.entries.length,200);
  assert.equal(raw.entries[0].cid,"m15");
  assert.deepEqual(Object.keys(raw.entries[0]).sort(),["at","cid","disposition"]);
  assert(!body.includes(room.id)&&!body.includes(room.label)&&!body.includes(room.deviceId));
  if(process.platform!=="win32")assert.equal(fs.statSync(f).mode&0o777,0o600);
  room.deviceId="device-2";
  store.attach(room);
  assert.deepEqual(finalFramesOf(room),[]);
  recordFinalFrame(room,"m1","canceled",now);
  store.save(room);
  const restored=make();
  restored.attach(room);
  assert.equal(room.finalFrames.get("m1").disposition,"canceled");
  room.accountId="b";
  restored.attach(room);
  assert.equal(room.finalFrames.size,0);
  room.accountId="a";
  room.deviceId="device-1";
  restored.attach(room);
  assert.equal(room.finalFrames.size,200);
  restored.remove("a","device-1",[room.id]);
  assert(!fs.existsSync(f));
  const other=restored._file("a","device-2",room.id);
  assert(fs.existsSync(other));
  now=Math.max(now,Math.ceil(fs.statSync(other).mtimeMs))+FINAL_FRAMES_TTL_MS+1;
  const expired=make();
  // Even a single account can yield if opening the directory takes over 4ms.
  await expired.sweeping;
  assert(!fs.existsSync(other));
  expired.attach({...room,deviceId:"device-2"});
});

test("receipt recovery retains the latest memory table, survives an unreadable previous file, and never revives removed records",t=>{
  const {DeliveryReceipts}=require("../relay/receipts.js");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"delivery-retry-"));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const room={accountId:"a",deviceId:"device",id:"original"};
  const first=new DeliveryReceipts(dir);
  first.attach(room);
  recordFinalFrame(room,"first","delivered");
  first.save(room);
  const f=first._file("a","device",room.id);
  const raw=fs.readFileSync(f,"utf8");
  fs.writeFileSync(f,"{damaged");
  const restored=new DeliveryReceipts(dir);
  restored.attach(room);
  assert.equal(restored.unavailable(room),true);
  recordFinalFrame(room,"new","canceled");
  restored.save(room);
  assert.equal(fs.readFileSync(f,"utf8"),"{damaged");
  fs.writeFileSync(f,raw);
  const reports=[];
  restored.retry((id,table,recovered)=>{
    assert.equal(id,room.id);
    assert.equal(table,room.finalFrames);
    reports.push(recovered.map(e=>e.cid));
  });
  assert.equal(restored.unavailable(room),false);
  assert.deepEqual(reports,[["first"]],"do not re-announce the live verdict");
  assert.deepEqual(JSON.parse(fs.readFileSync(f,"utf8")).entries.map(e=>e.cid),["first","new"]);
  const fail=t.mock.method(fs,"renameSync",()=>{throw new Error("temporary failure")});
  recordFinalFrame(room,"third","failed");
  restored.save(room);
  assert.equal(restored.pending.size,1);
  restored.remove("a","device",[room.id]);
  fail.mock.restore();
  restored.retry();
  assert.equal(restored.pending.size,0);
  assert(!fs.existsSync(f));
});


function handoffs(t) {
  const { DeliveryReceipts } = require("../relay/receipts");
  const { fileOf } = require("../relay/sendLedger");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-claim-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  let now = Date.now();
  const room = { accountId: "a", id: "one", deviceId: "first" };
  function restart() {
    const store = new DeliveryReceipts(dir, { now: () => now });
    store.attach(room);
    return store;
  }
  const store = restart();
  const file = store._file(room.accountId, room.deviceId, room.id);
  return { room, store, file, ledger: fileOf(file), advance: ms => { now += ms; }, restart };
}

test("a pending send survives a restart, outlives the old 256-id cap and never saves the unconfirmed cid", t => {
  const { room, store, advance, ledger, restart } = handoffs(t);
  const old = store.reserveSend(room, "sample");
  assert.equal(old.state, "reserved");
  assert.equal(store.attach(room), false);
  old.onResult({ ok: false, code: "result_unknown" });
  assert.equal(store.reserveSend(room, "sample").state, "duplicate");
  advance(FINAL_FRAMES_TTL_MS);
  assert.equal(store.reserveSend(room, "sample").state, "reserved");
  old.onResult({ ok: false, code: "room_offline" });
  for (let i = 0; i < 256; i++) assert.equal(store.reserveSend(room, "new-" + i).state, "reserved");
  assert.equal(store.reserveSend(room, "sample").state, "duplicate");
  const raw = fs.readFileSync(ledger, "utf8");
  assert(!raw.includes("sample") && !raw.includes("new-255"));
  if (process.platform !== "win32") assert.equal(fs.statSync(ledger).mode & 0o777, 0o600);
  const resumed = restart();
  assert.equal(resumed.reserveSend(room, "sample").state, "duplicate");
  assert.equal(resumed.reserveSend(room, "new-255").state, "duplicate");
  recordFinalFrame(room, "new-255", "delivered", Date.now() + FINAL_FRAMES_TTL_MS);
  resumed.save(room);
  assert.equal(resumed.reserveSend(room, "new-255").state, "final");
  assert.equal(resumed.reserveSend(room, "new-254").state, "duplicate");
  room.deviceId = "second";
  resumed.attach(room);
  assert.equal(resumed.reserveSend(room, "new-254").state, "reserved");
  room.accountId = "b";
  resumed.attach(room);
  assert.equal(resumed.reserveSend(room, "new-254").state, "reserved");
});

test("a negative command result permits retry but uncertainty, timeout and receipt eviction preserve a handoff", t => {
  const { room, store, restart } = handoffs(t);
  store.reserveSend(room, "declined").onResult({ ok: false, code: "bad_args" });
  store.reserveSend(room, "maybe").onResult({ ok: false, code: "result_unknown" });
  store.reserveSend(room, "late").onResult({ ok: false, code: "timeout" });
  store.reserveSend(room, "m0").onResult({ ok: true });
  for (let i = 0; i <= FINAL_FRAMES_MAX_PER_ROOM; i++) recordFinalFrame(room, "m" + i, "delivered");
  store.save(room);
  const resumed = restart();
  assert.equal(resumed.reserveSend(room, "declined").state, "reserved");
  assert.equal(resumed.reserveSend(room, "maybe").state, "duplicate");
  assert.equal(resumed.reserveSend(room, "late").state, "duplicate");
  assert.equal(room.finalFrames.has("m0"), false);
  assert.equal(resumed.reserveSend(room, "m0").state, "duplicate");
});

test("removing a room invalidates old command hooks and receipt tables, including after re-registration", t => {
  const { store, room, ledger, file } = handoffs(t);
  const alias = { ...room };
  const claim = store.reserveSend(room, "before");
  store.attach(alias);
  assert.equal(store.reserveSend(alias, "before").state, "duplicate");
  assert(store.remove(room.accountId, room.deviceId, [room.id]));
  recordFinalFrame(room, "stale", "delivered");
  store.save(room);
  assert(!fs.existsSync(ledger) && !fs.existsSync(file));
  assert.equal(store.reserveSend(alias, "other").state, "unknown");
  store.attach(alias);
  assert.equal(store.reserveSend(alias, "before").state, "reserved");
  claim.onResult({ ok: false, code: "busy" });
  assert.equal(store.reserveSend(alias, "before").state, "duplicate");
  assert.equal(alias.finalFrames.size, 0);
});

test("an incomplete last write is repaired without dropping previous sends, invalid interior rows fail closed", t => {
  const { store, room, ledger, restart } = handoffs(t);
  assert.equal(store.reserveSend(room, "a").state, "reserved");
  const good = fs.readFileSync(ledger, "utf8");
  fs.appendFileSync(ledger, good.slice(0, 12));
  const repaired = restart();
  assert.equal(repaired.reserveSend(room, "a").state, "duplicate");
  assert.equal(fs.readFileSync(ledger, "utf8"), good);
  assert.equal(repaired.reserveSend(room, "b").state, "reserved");
  const body = fs.readFileSync(ledger, "utf8");
  const bad = "corrupted\n" + body;
  fs.writeFileSync(ledger, bad);
  const unavailable = restart();
  assert.equal(unavailable.reserveSend(room, "c").state, "unknown");
  assert.equal(fs.readFileSync(ledger, "utf8"), bad);
  fs.writeFileSync(ledger, body);
  assert.equal(unavailable.reserveSend(room, "b").state, "duplicate");
  assert.equal(unavailable.reserveSend(room, "c").state, "reserved");
});

test("receipt directory sync is part of a host's durable acknowledgement", t => {
  if (process.platform === "win32") return;
  const { store, room } = handoffs(t);
  const ack = { cid: "m", eventType: "remote_message_delivered" };
  const saved = [];
  store.onSaved = (_, table, acks) => saved.push([table.get("m")?.disposition, acks.get("m")]);
  const sync = fs.fsyncSync;
  const fail = t.mock.method(fs, "fsyncSync", fd => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("fixture"), { code: "EIO" });
    return sync(fd);
  });
  recordFinalFrame(room, "m", "delivered");
  store.save(room);
  assert(!store.canAcknowledge(room, ack));
  assert.deepEqual(saved, []);
  fail.mock.restore();
  store.retry();
  assert.deepEqual(saved, [["delivered", "remote_message_delivered"]]);
  assert(store.canAcknowledge(room, ack));
});

test("bulk receipt cleanup syncs once per directory even when recovering already absent files", t => {
  const { store, room, file } = handoffs(t);
  const key = require("node:crypto").createHash("sha256").update(JSON.stringify([room.deviceId, room.id])).digest("hex");
  assert.equal(path.basename(file), key + ".json", "existing receipt filenames remain valid");
  const directory = path.dirname(file);
  const ids = Array.from({ length: 200 }, (_, i) => "room-" + i);
  for (const id of ids.slice(0, 3)) {
    const target = { ...room, id };
    store.attach(target);
    assert.equal(store.reserveSend(target, "queued").state, "reserved");
    recordFinalFrame(target, "sent", "delivered");
    store.save(target);
  }
  const sibling = { ...room, id: ids[0], deviceId: "other" };
  store.attach(sibling);
  assert.equal(store.reserveSend(sibling, "queued").state, "reserved");
  const probes = t.mock.method(fs, "lstatSync");
  const opens = t.mock.method(fs, "openSync");
  const unlinks = t.mock.method(fs, "unlinkSync");
  const attempts = () => opens.mock.calls.filter(call => call.arguments[0] === directory).length;
  assert.ok(store.remove(room.accountId, room.deviceId, ids));
  assert.equal(attempts(), 1);
  assert.equal(unlinks.mock.callCount(), 6);
  assert.ok(store.remove(room.accountId, room.deviceId, ids));
  assert.equal(attempts(), 2, "a crash may precede the first successful directory sync");
  assert.equal(unlinks.mock.callCount(), 6);
  assert.equal(probes.mock.calls.filter(call => path.dirname(call.arguments[0]) === directory).length, 6);
  assert.equal(store.reserveSend(sibling, "queued").state, "duplicate");
});

test("a sparse receipt directory is checked again after a concurrent replacement", t => {
  const { store, room, file } = handoffs(t);
  assert.equal(store.reserveSend(room, "pending").state, "reserved");
  const ids = [room.id, ...Array.from({ length: 200 }, (_, i) => "room-" + i)];
  const target = store._file(room.accountId, room.deviceId, ids.at(-1));
  const open = fs.openSync;
  const race = t.mock.method(fs, "openSync", function (entry, ...args) {
    if (entry === path.dirname(file)) fs.writeFileSync(target, '{"v":1,"entries":[]}');
    return open.call(this, entry, ...args);
  });
  assert.equal(store.remove(room.accountId, room.deviceId, ids), false);
  assert.deepEqual([...store.deleting], [target]);
  assert.ok(fs.existsSync(target));
  race.mock.restore();
  store.retry();
  assert.equal(store.deleting.size, 0);
  assert.equal(fs.existsSync(target), false);
});

test("syncing a replacement receipt directory cannot confirm the previous directory's removals", t => {
  const { store, room, file } = handoffs(t);
  const directory = path.dirname(file);
  const ids = [room.id, ...Array.from({ length: 200 }, (_, i) => "room-" + i)];
  assert.equal(store.reserveSend(room, "pending").state, "reserved");
  const open = fs.openSync;
  const replace = t.mock.method(fs, "openSync", function (entry, ...args) {
    if (entry === directory) {
      fs.renameSync(directory, directory + ".prior");
      fs.mkdirSync(directory);
    }
    return open.call(this, entry, ...args);
  });
  assert.equal(store.remove(room.accountId, room.deviceId, ids), false);
  assert.equal(store.deleting.size, ids.length);
  replace.mock.restore();
  store.retry();
  assert.equal(store.deleting.size, 0);
});

test("an interrupted or excessive directory scan still checks every selected receipt path", t => {
  const { store, room, file, ledger } = handoffs(t);
  assert.equal(store.reserveSend(room, "pending").state, "reserved");
  const ids = [room.id, ...Array.from({ length: 200 }, (_, i) => "room-" + i)];
  const open = fs.opendirSync;
  let closed = 0, entries = 0;
  t.mock.method(fs, "opendirSync", function (entry, ...args) {
    if (entry !== path.dirname(file)) return open.call(this, entry, ...args);
    return {
      readSync() {
        if (!closed || ++entries > 105) throw Object.assign(new Error("unavailable listing"), { code: "EIO" });
        return { name: "a".repeat(64) + ".json" };
      },
      closeSync() { closed++; },
    };
  });
  assert.ok(store.remove(room.accountId, room.deviceId, ids));
  assert.equal(closed, 1);
  assert.equal(fs.existsSync(ledger), false);
  store.attach(room);
  assert.equal(store.reserveSend(room, "pending").state, "reserved");
  assert.ok(store.remove(room.accountId, room.deviceId, ids));
  assert.equal(closed, 2);
  assert.ok(entries > 0 && entries <= 101);
  assert.equal(fs.existsSync(ledger), false);
});

test("a failed directory sync keeps the whole affected receipt group pending across retries", t => {
  const { store, room, file } = handoffs(t);
  const directories = [path.dirname(file), path.dirname(store._file("b", room.deviceId, "two"))];
  const ids = ["one", "two", "three"];
  for (const accountId of ["a", "b"]) for (const id of ids) {
    const target = { ...room, id, accountId };
    store.attach(target);
    assert.equal(store.reserveSend(target, "queued").state, "reserved");
  }
  const blocked = new Set(directories);
  const open = fs.openSync;
  const attempts = [];
  t.mock.method(fs, "openSync", function (target, ...args) {
    if (directories.includes(target)) attempts.push(target);
    if (blocked.has(target)) throw Object.assign(new Error("receipt sync failure"), { code: "EIO" });
    return open.call(this, target, ...args);
  });
  for (const account of ["a", "b"]) assert.equal(store.remove(account, room.deviceId, ids), false);
  assert.equal(store.deleting.size, 6);
  store.attach(room);
  assert.equal(store.reserveSend(room, "queued").state, "unknown");
  attempts.length = 0;
  blocked.delete(directories[1]);
  store.retry();
  assert.deepEqual(attempts, directories);
  assert.deepEqual([...store.deleting], ids.map(id => store._file("a", room.deviceId, id)));
  blocked.clear();
  store.retry();
  assert.equal(store.deleting.size, 0);
  assert.equal(store.reserveSend(room, "queued").state, "reserved");
});

test("receipt cleanup retries inaccessible ledger and metadata paths without losing successful removals", t => {
  const { store, room, file, ledger } = handoffs(t);
  const ids = [room.id, "stat-denied", "clean"];
  for (const id of ids) {
    const target = { ...room, id };
    store.attach(target);
    assert.equal(store.reserveSend(target, "queued").state, "reserved");
    recordFinalFrame(target, "sent", "delivered");
    store.save(target);
  }
  const other = store._file(room.accountId, room.deviceId, ids[1]);
  const deny = (method, blocked) => {
    const original = fs[method];
    return t.mock.method(fs, method, function (target, ...args) {
      if (target === blocked) throw Object.assign(new Error("fixture"), { code: "EACCES" });
      return original.call(this, target, ...args);
    });
  };
  const first = deny("unlinkSync", ledger);
  const second = deny("lstatSync", other);
  assert.equal(store.remove(room.accountId, room.deviceId, ids), false);
  assert.deepEqual([...store.deleting], [file, other]);
  first.mock.restore();
  second.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), [path.basename(ledger), path.basename(other)].sort());
  store.retry();
  assert.equal(store.deleting.size, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test("a silent short handoff write cannot authorize dispatch and a missing newline preserves a prior ID", t => {
  const { store, room, ledger, restart } = handoffs(t);
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  const original = fs.appendFileSync;
  const trackedFds = new Set();
  const openHook = t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = originalOpen(file, ...args);
    if (String(file) === ledger || String(file).startsWith(ledger + ".")) trackedFds.add(fd);
    return fd;
  });
  const closeHook = t.mock.method(fs, "closeSync", (fd) => {
    trackedFds.delete(fd);
    return originalClose(fd);
  });
  const partial = t.mock.method(fs, "appendFileSync", (file, value, ...args) => {
    const target = file === ledger || (Number.isInteger(file) && trackedFds.has(file));
    original(file, target ? value.slice(0, 10) : value, ...args);
  });
  assert.equal(store.reserveSend(room, "partial").state, "failed");
  partial.mock.restore();
  openHook.mock.restore();
  closeHook.mock.restore();
  assert.equal(store.reserveSend(room, "partial").state, "reserved");
  fs.truncateSync(ledger, fs.statSync(ledger).size - 1);
  assert.equal(restart().reserveSend(room, "partial").state, "duplicate");
  const foreign = "newer version or unrelated data";
  fs.writeFileSync(ledger, foreign);
  assert.equal(restart().reserveSend(room, "partial").state, "unknown");
  assert.equal(fs.readFileSync(ledger, "utf8"), foreign);
});

test("receipt expiration checks stored timestamps as well as file times", async t => {
  const { room, store, file, ledger, restart } = handoffs(t);
  const old = (Date.now() - FINAL_FRAMES_TTL_MS - 30000) / 1000;
  recordFinalFrame(room, "visible", "delivered", Date.now() - 1000);
  store.save(room);
  assert.equal(store.reserveSend(room, "in-flight").state, "reserved");
  for (const entry of [file, ledger]) fs.utimesSync(entry, old, old);
  const next = restart();
  await next.sweeping;
  assert.equal(next.reserveSend(room, "in-flight").state, "duplicate");
  assert.equal(next.reserveSend(room, "visible").state, "final");
  for (const entry of [file, ledger]) assert.ok(fs.existsSync(entry));
});

test("receipt expiry leaves every file that the live reader could not verify", async t => {
  const { DeliveryReceipts } = require("../relay/receipts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-receipt-verify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new DeliveryReceipts(dir, { deferSweep: true });
  const old = Date.now() - FINAL_FRAMES_TTL_MS - 5000;
  const row = { cid: "first", disposition: "delivered", at: old };
  const table = entries => Buffer.from(JSON.stringify({ v: 1, entries }));
  const malformed = table([{ ...row, note: "bad-byte" }]);
  malformed[malformed.indexOf("bad-byte")] = 0xff;
  const seed = (name, bytes) => {
    const file = store._file("a", "device", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, old / 1000, old / 1000);
    return [file, bytes];
  };
  const [expired] = seed("expired", table([row]));
  const retained = [
    seed("duplicate", table([row, { ...row, disposition: "failed" }])),
    seed("too-many", table(Array.from({ length: FINAL_FRAMES_MAX_PER_ROOM + 1 }, (_, i) => ({ ...row, cid: "msg-" + i })))),
    seed("bad-encoding", malformed),
    seed("recent", table([row, { ...row, cid: "second", at: Date.now() }])),
  ];
  if (process.platform !== "win32") {
    const linked = seed("linked", table([row]));
    fs.linkSync(linked[0], path.join(dir, "temporary-copy"));
    retained.push(linked);
  }
  await store.sweep();
  assert.equal(fs.existsSync(expired), false);
  assert.equal(retained.filter(([file]) => fs.existsSync(file)).length, retained.length);
  for (const [file, bytes] of retained) assert.ok(fs.readFileSync(file).equals(bytes));
});

test("receipt sweeping yields, stops on shutdown and leaves a concurrent replacement intact", async t => {
  const { DeliveryReceipts } = require("../relay/receipts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-receipt-sweep-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new DeliveryReceipts(dir, { deferSweep: true });
  const old = (Date.now() - FINAL_FRAMES_TTL_MS - 5000) / 1000;
  const candidate = id => store._file("a", "device", "expired-" + id);
  fs.mkdirSync(path.dirname(candidate(0)), { recursive: true });
  const seed = id => {
    const file = candidate(id);
    fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [] }));
    fs.utimesSync(file, old, old);
    return file;
  };
  const files = Array.from({ length: 140 }, (_, i) => seed(i));
  const stillPresent = () => files.filter(file => fs.existsSync(file)).length;
  const first = store.sweep();
  assert.equal(store.sweep(), first);
  assert.ok(stillPresent() > 80);
  await store.stopSweeping();
  const left = stillPresent();
  assert.ok(left > 80);
  assert.equal(store.sweep(), null);
  assert.equal(stillPresent(), left);
  const changing = seed("changing");
  const unknown = seed("unknown");
  fs.writeFileSync(unknown, '{"v":2,"entries":[]}');
  fs.utimesSync(unknown, old, old);
  const orig = fs.readFileSync;
  let swapped = false;
  const reading = t.mock.method(fs, "readFileSync", (file, ...args) => {
    const data = orig(file, ...args);
    if (file === changing && !swapped) {
      swapped = true;
      fs.writeFileSync(file + ".next", "replacement");
      fs.renameSync(file + ".next", file);
    }
    return data;
  });
  const next = new DeliveryReceipts(dir);
  await next.sweeping;
  reading.mock.restore();
  assert.ok(swapped);
  assert.equal(fs.readFileSync(changing, "utf8"), "replacement");
  assert.ok(fs.existsSync(unknown));
  assert.equal(stillPresent(), 0);
});

test("a replaced send file cannot erase a previous handoff, restoring the intact prefix permits a never-sent request", async t => {
  const { store, room, ledger, restart } = handoffs(t);
  assert.equal(store.reserveSend(room, "first").state, "reserved");
  const stable = fs.readFileSync(ledger, "utf8");
  const fsync = fs.fsync;
  let flush;
  const stop = t.mock.method(fs, "fsync", (fd, done) => { flush = () => fsync(fd, done); });
  const pending = store.reserveSend(room, "second", true);
  assert.equal(pending.state, "reserved");
  assert.equal(store.reserveSend(room, "concurrent").state, "failed");
  fs.writeFileSync(ledger + ".copy", stable);
  fs.renameSync(ledger + ".copy", ledger);
  flush();
  assert.equal(await pending.ready, false);
  stop.mock.restore();
  assert.equal(fs.readFileSync(ledger, "utf8"), stable);
  assert.equal(store.reserveSend(room, "first").state, "duplicate");
  assert.equal(store.reserveSend(room, "second").state, "reserved");
  const next = restart();
  assert.equal(next.reserveSend(room, "first").state, "duplicate");
  assert.equal(next.reserveSend(room, "second").state, "duplicate");
});

test("a missing or truncated send ledger pauses just this session until its recent handoffs are restored", t => {
  const { store, room, ledger } = handoffs(t);
  assert.equal(store.reserveSend(room, "kept").state, "reserved");
  const previous = fs.readFileSync(ledger);
  fs.renameSync(ledger, ledger + ".saved");
  assert.equal(store.reserveSend(room, "fresh").state, "unknown");
  assert.equal(fs.existsSync(ledger), false);
  fs.writeFileSync(ledger, "");
  assert.equal(store.reserveSend(room, "kept").state, "unknown");
  assert.equal(fs.statSync(ledger).size, 0);
  fs.renameSync(ledger + ".saved", ledger);
  assert.equal(store.reserveSend(room, "kept").state, "duplicate");
  assert.equal(store.reserveSend(room, "fresh").state, "reserved");
  assert.ok(fs.readFileSync(ledger).subarray(0, previous.length).equals(previous));
});

test("changed receipt files suspend acknowledgements until both disk and memory are reconciled", t => {
  const { store, room, file, restart } = handoffs(t);
  const captured = store.now() - 1;
  const first = { cid: "first", eventType: "remote_message_delivered" };
  const other = { cid: "other", eventType: "remote_message_failed" };
  recordFinalFrame(room, first.cid, "delivered", captured);
  store.save(room);
  assert.ok(store.canAcknowledge(room, first));
  const previous = fs.readFileSync(file);
  fs.renameSync(file, file + ".previous");
  assert.equal(store.canAcknowledge(room, first), false);
  recordFinalFrame(room, other.cid, "failed", captured);
  store.save(room);
  assert.equal(store.canAcknowledge(room, other), false);
  const confirmed = [];
  store.onSaved = (_, __, acks) => confirmed.push(...acks.keys());
  const invalid = [
    { v: 2, entries: [] },
    { v: 1, entries: [{ cid: "invalid" }] },
    { v: 1, entries: [{ cid: first.cid, disposition: "canceled", at: captured }] },
  ];
  for (const value of invalid) {
    const contents = JSON.stringify(value);
    fs.writeFileSync(file, contents);
    store.retry();
    assert.ok(store.unavailable(room));
    assert.deepEqual(confirmed, []);
    assert.equal(store.reserveSend(room, "blocked").state, "unknown");
    assert.equal(fs.readFileSync(file, "utf8"), contents);
  }
  fs.writeFileSync(file, previous);
  store.retry();
  assert.equal(store.pending.size, 0);
  assert.deepEqual(confirmed, [first.cid, other.cid]);
  const resumed = restart();
  assert.equal(resumed.reserveSend(room, first.cid).state, "final");
  assert.equal(resumed.reserveSend(room, other.cid).state, "final");
});

test("a valid restored receipt blocks an asynchronous send even when the handoff itself was saved", async t => {
  const { store, room, file } = handoffs(t);
  const claim = store.reserveSend(room, "already-applied", true);
  assert.equal(claim.state, "reserved");
  const receipt = { cid: "already-applied", disposition: "failed", at: store.now() - 1 };
  fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [receipt] }));
  assert.equal(await claim.ready, true);
  assert.equal(claim.current(), false);
  const recovered = [];
  store.retry((_, __, entries) => recovered.push(...entries));
  assert.deepEqual(recovered, [receipt]);
  assert.equal(store.reserveSend(room, receipt.cid).state, "final");
  assert.equal(store.reserveSend(room, "independent").state, "reserved");
});

test("a wall-clock rollback on restart preserves all dispositions without changing their original expiry", t => {
  const { store, room, advance, restart } = handoffs(t);
  const captured = store.now();
  const kinds = ["delivered", "failed", "canceled"];
  for (const kind of kinds) recordFinalFrame(room, kind, kind, captured);
  store.save(room);
  advance(-3600000);
  const resumed = restart();
  for (const kind of kinds) {
    assert.equal(resumed.reserveSend(room, kind).state, "final");
    assert.equal(room.finalFrames.get(kind).at, captured);
  }
  advance(3600000 + FINAL_FRAMES_TTL_MS - 1);
  assert.equal(resumed.reserveSend(room, "failed").state, "final");
  advance(1);
  for (const kind of kinds) assert.equal(resumed.reserveSend(room, kind).state, "reserved");
});

test("sync and async fsync failures leave no un-fsynced send record on disk so retries reserve cleanly", async t => {
  const { store, room, ledger, restart } = handoffs(t);
  // First commit succeeds so we verify both append-over-existing and first-write cases.
  assert.equal(store.reserveSend(room, "committed").state, "reserved");
  const stable = fs.readFileSync(ledger, "utf8");

  const syncFail = t.mock.method(fs, "fsyncSync", () => { throw Object.assign(new Error("sync io"), { code: "EIO" }); });
  assert.equal(store.reserveSend(room, "sync-failed").state, "failed");
  syncFail.mock.restore();
  assert.equal(fs.readFileSync(ledger, "utf8"), stable);
  assert.equal(restart().reserveSend(room, "sync-failed").state, "reserved");
  const beforeAsync = fs.readFileSync(ledger, "utf8");

  const asyncFail = t.mock.method(fs, "fsync", (_fd, done) => {
    setImmediate(() => done(Object.assign(new Error("async sync io"), { code: "EIO" })));
  });
  const pending = store.reserveSend(room, "async-failed", true);
  assert.equal(pending.state, "reserved");
  assert.equal(await pending.ready, false);
  asyncFail.mock.restore();
  assert.equal(fs.readFileSync(ledger, "utf8"), beforeAsync);
  assert.equal(store.reserveSend(room, "async-failed").state, "reserved");
  assert.equal(store.reserveSend(room, "committed").state, "duplicate");
  // No leftover temp files.
  assert.deepEqual(fs.readdirSync(path.dirname(ledger)).filter(name => name.endsWith(".tmp")), []);
});

test("restarting after durable receipts but before transcript flush retires only confirmed echoes", async t => {
  const { spawnSync } = require("node:child_process");
  const dataDir = tmpDir();
  const room = { id: "interrupted", deviceId: "desk", cwd: "/work", platform: "linux", epoch: 1 };
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath,
    [require.resolve("./helpers/receipt-exit.cjs"), dataDir, JSON.stringify(room)],
    { encoding: "utf8", timeout: 15000 });
  assert.equal(child.status, 76, child.stderr || child.error?.message || child.stdout);
  for (const asyncIndex of [true, false]) {
    const relay = await boot({ dataDir, persistTranscripts: true });
    try {
      relay.store.syncScanMaxBytes = asyncIndex ? 0 : 1024 * 1024;
      const host = await authedLocal(relay);
      host.send({ type: "room_register", room });
      await host.type("room_registered");
      await relay.store.whenIndexed(room.id);
      const active = relay.rooms.peek(room.id);
      assert.deepEqual(finalFramesOf(active).map(frame => frame.disposition).sort(), ["canceled", "delivered", "failed", "unknown"]);
      const viewer = client(relay.viewerPort);
      await viewer.opened;
      viewer.send({ type: "auth", proto: 5, role: "viewer", token: "vt" });
      assert.ok((await viewer.type("auth_result")).ok);
      viewer.send({ type: "subscribe", room: room.id });
      const snapshot = await viewer.type("snapshot");
      assert.equal(snapshot.seq, 5);
      assert.deepEqual(snapshot.messages.map(row => row.cid), ["unknown", "waiting"]);
      assert.deepEqual(snapshot.finalFrames.map(frame => frame.cid).sort(), ["canceled", "delivered", "failed", "unknown"]);
      viewer.close();
      host.close();
    } finally { await relay.close(); }
  }
});

test("late receipt recovery repairs an active transcript and skips a re-bound device during indexing", async t => {
  const { RoomStore } = require("../relay/store.js");
  const { DeliveryReceipts } = require("../relay/receipts.js");
  const base = tmpDir();
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const library = path.join(base, "library");
  const journal = path.join(base, "journal");
  const original = new DeliveryReceipts(journal, { deferSweep: true });
  const create = opts => new RoomStore(library, { persist: true, prewarm: false, ...opts });
  const from = create();
  const target = { id: "same_id", accountId: "admin", deviceId: "desktop" };
  original.attach(target);
  for (const cid of ["verified", "open"]) from.record(target.id, { type: "remote_message", text: "same", cid });
  from.flushAll();
  recordFinalFrame(target, "verified", "failed");
  original.save(target);
  const file = original._file(target.accountId, target.deviceId, target.id);
  const raw = fs.readFileSync(file);
  const current = store => store.snapshot(target.id, { limit: 4, maxBytes: 8192 }).items.map(row => JSON.parse(row).cid);

  const store = create({ syncScanMaxBytes: 0 });
  const rooms = makeRooms({ store });
  const room = shell(rooms, target.id, target);
  rooms.receipts = new DeliveryReceipts(journal, { deferSweep: true });
  rooms.attachReceipts(room);
  assert.ok(store.indexing(room.id));
  room.deviceId = "laptop";
  rooms.attachReceipts(room);
  await store.whenIndexed(room.id);
  assert.deepEqual(current(store), ["verified", "open"], "old installation has no authority on the new target");

  fs.writeFileSync(file, "{");
  rooms.receipts = new DeliveryReceipts(journal, { deferSweep: true });
  room.deviceId = target.deviceId;
  rooms.attachReceipts(room);
  assert.ok(rooms.receipts.unavailable(room));
  assert.deepEqual(current(store), ["verified", "open"]);
  fs.writeFileSync(file, raw);
  rooms.receipts.retry((id, table, frames) => rooms.recoveredReceipts(id, table, frames));
  assert.ok(!rooms.receipts.unavailable(room));
  assert.deepEqual(current(store), ["open"]);
  store.flushAll();
  assert.deepEqual(current(create()), ["open"]);
});

for (const [saved, live] of [["delivered", "unknown"], ["unknown", "delivered"]]) {
  test(`restoring ${saved} over ${live} keeps and publishes the stronger receipt only`, t => {
    const { DeliveryReceipts } = require("../relay/receipts.js");
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const room = { id: "recovered", deviceId: "desk", accountId: "admin" };
    const make = () => new DeliveryReceipts(dir, { deferSweep: true });
    const first = make();
    first.attach(room);
    recordFinalFrame(room, "item", saved);
    first.save(room);
    const file = first._file(room.accountId, room.deviceId, room.id);
    const raw = fs.readFileSync(file);
    fs.writeFileSync(file, "{");
    const second = make();
    second.attach(room);
    assert.ok(second.unavailable(room));
    recordFinalFrame(room, "item", live);
    second.save(room);
    fs.writeFileSync(file, raw);
    const recovered = [];
    second.retry((_id, _table, entries) => recovered.push(...entries));
    assert.deepEqual(recovered.map(entry => entry.disposition), live === "unknown" ? ["delivered"] : []);
    assert.ok(!second.unavailable(room));
    assert.equal(room.finalFrames.get("item").disposition, "delivered");
    assert.equal(JSON.parse(fs.readFileSync(file)).entries[0].disposition, "delivered");
  });
}

test("selective roster reads match full projection for every combination of viewer capabilities", t => {
  const { roomsViewFor, devicesViewFor } = require("../relay/rooms.js");
  const capabilities = ["room.attention", "room.dialogs", "dialog.respond", "room.activity", "room.schedule",
    "dialog.multiselect", "room.storage", "crypto.auth", "crypto.content", "crypto.dialog"];
  const rooms = makeRooms();
  t.after(() => rooms.dispose());
  const devices = [{ id: "dev-1", keyFp: "example", keyAddedAt: 7, online: true }];
  rooms.deviceSnapshot = () => devices;
  const active = liveRoom(rooms, "first");
  liveRoom(rooms, "second");
  liveRoom(rooms, "elsewhere", { accountId: "other" });
  active.lastEvent = { type: "message_update", at: 17 };
  active.lastTurnEnd = { kind: "done", at: 9 };
  active.dialogs = {
    plain: { kind: "multiselect", dialogId: "a", startedAt: 45, answerable: true, title: "Question" },
    sealed: { kind: "confirm", dialogId: "b", startedAt: 78, answerable: true, sealed: true, titleEnc: { ct: "example title" } },
  };
  rooms.schedulesOf = room => [{ id: "reminder-" + room.id }];
  rooms.receipts = { stateFor: () => "pending" };
  rooms._transcriptStore = {
    encInfo: id => id === "second" ? { ackFp: "example" } : null,
    capInfo: () => ({ capped: true, warned: true, writeConflict: true, writePending: true, historyIncomplete: true, dropped: 2 }),
  };
  const source = rooms.list().filter(row => row.accountId === "admin");
  assert.equal(source[0].encReason, "awaiting_key");
  assert.equal(source[1].encReason, "sealed");
  assert.equal(source[0].waiting.length, 2);
  for (let mask = 0; mask < 1 << capabilities.length; mask++) {
    const caps = new Set(capabilities.filter((_, i) => (mask & (1 << i)) !== 0));
    const socket = { _state: { accountId: "admin", caps } };
    const view = rooms.rosterFor(socket);
    assert.deepEqual(view.devices, devicesViewFor(socket, devices), "device mask " + mask);
    assert.deepEqual(view.rooms, roomsViewFor(socket, source), "room mask " + mask);
  }
  assert.deepEqual(rooms.rosterFor({}), { rooms: [], devices: [] });
});

test("confirmation of a delivery waits for the exact saved outcome and stops after expiration", t => {
  const { store, room, restart, advance } = handoffs(t);
  const at = store.now();
  const tentative = { cid: "outcome", eventType: "remote_message_unknown" };
  const complete = { cid: "outcome", eventType: "remote_message_delivered" };
  recordFinalFrame(room, tentative.cid, "unknown", at);
  assert.equal(store.canAcknowledge(room, tentative, { defer: false }), false);
  store.save(room);
  assert.equal(store.canAcknowledge(room, tentative), true);
  recordFinalFrame(room, complete.cid, "delivered", at);
  assert.equal(store.canAcknowledge(room, complete, { defer: false }), false);
  assert.equal(store.canAcknowledge(room, tentative), false);
  store.save(room);
  assert.equal(store.canAcknowledge(room, complete), true);
  const restored = restart();
  assert.equal(restored.canAcknowledge(room, complete), true);
  advance(FINAL_FRAMES_TTL_MS);
  assert.equal(restored.canAcknowledge(room, complete), false);
});

test("fractional host timestamps are stored as valid milliseconds and remain readable after a restart", t => {
  const { room, store, restart, file } = handoffs(t);
  const at = store.now();
  recordFinalFrame(room, "first", "delivered", at);
  recordFinalFrame(room, "next", "failed", at + 0.625);
  store.save(room);
  const rows = JSON.parse(fs.readFileSync(file, "utf8")).entries;
  assert.deepEqual(rows.map(row => row.at), [at, at]);
  const recovered = restart();
  assert.equal(recovered.unavailable(room), false);
  assert.deepEqual(finalFramesOf(room, at), rows);
});

test("a transient miss between two matching file checks preserves prior delivery history on retry", t => {
  const { store, room, file, restart } = handoffs(t);
  recordFinalFrame(room, "early", "delivered", store.now());
  store.save(room);
  const original = fs.readFileSync(file);
  const read = fs.readFileSync;
  const missing = t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === file) throw Object.assign(Error("temporarily absent"), { code: "ENOENT" });
    return read(name, ...args);
  });
  const current = restart();
  missing.mock.restore();
  assert.ok(current.unavailable(room));
  recordFinalFrame(room, "later", "failed", current.now());
  current.save(room);
  assert.deepEqual(fs.readFileSync(file), original);
  current.retry();
  assert.equal(current.unavailable(room), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries.map(row => row.cid), ["early", "later"]);
});

test("a scheduled delivery cannot settle on a disputed receipt while a table is unavailable", t => {
  const { store, room, file } = handoffs(t);
  const at = store.now();
  const target = { accountId: room.accountId, roomId: room.id, deviceId: room.deviceId };
  recordFinalFrame(room, "scheduled", "delivered", at);
  store.save(room);
  const pending = fs.readFileSync(file);
  fs.writeFileSync(file, JSON.stringify({ v: 1, entries: [{ cid: "scheduled", disposition: "canceled", at }] }));
  store.save(room);
  store.retry();
  assert.ok(store.unavailable(room));
  assert.equal(store.lookup(target, "scheduled"), undefined);
  fs.writeFileSync(file, pending);
  store.retry();
  assert.equal(store.lookup(target, "scheduled").disposition, "delivered");
});

test("a deferred host confirmation belongs only to the result that requested it", t => {
  const { store, room, advance } = handoffs(t);
  const confirmed = [];
  store.onSaved = (_, __, acks) => confirmed.push(...acks);
  const ack = { cid: "reused", eventType: "remote_message_delivered" };
  recordFinalFrame(room, ack.cid, "delivered", store.now());
  assert.equal(store.canAcknowledge(room, ack), false);
  advance(FINAL_FRAMES_TTL_MS);
  assert.deepEqual(finalFramesOf(room, store.now()), []);
  recordFinalFrame(room, ack.cid, "delivered", store.now());
  store.save(room);
  assert.deepEqual(confirmed, []);
  assert.equal(store.canAcknowledge(room, ack), true);
});

test("a changed verdict drops its deferred confirmation without losing an unrelated one", t => {
  const { store, room } = handoffs(t);
  const confirmed = [];
  store.onSaved = (_, __, acks) => confirmed.push(...acks);
  for (const cid of ["first", "second"]) {
    recordFinalFrame(room, cid, "unknown", store.now());
    assert.equal(store.canAcknowledge(room, { cid, eventType: "remote_message_unknown" }), false);
  }
  recordFinalFrame(room, "first", "failed", store.now());
  store.save(room);
  assert.deepEqual(confirmed, [["second", "remote_message_unknown"]]);
  assert.equal(store.canAcknowledge(room, { cid: "first", eventType: "remote_message_failed" }), true);
});

test("busy rooms share one bounded send cache and eviction leaves every durable handoff intact", async t => {
  const { store, room } = handoffs(t);
  const { fileOf, SendLedger } = require("../relay/sendLedger");
  await store.sweeping;
  const now = store.now();
  const entries = [];
  for (let i = 0; i < 24; i++) {
    const target = { ...room, id: "busy-" + i };
    store.attach(target);
    const name = store._file(target.accountId, target.deviceId, target.id);
    const source = new SendLedger(name, FINAL_FRAMES_TTL_MS);
    const body = Array.from({ length: 600 }, (_, j) => JSON.stringify([source._digest("old-" + i + "-" + j), now]) + "\n").join("");
    fs.mkdirSync(path.dirname(name), { recursive: true });
    const file = fileOf(name);
    fs.writeFileSync(file, body);
    const claim = store.reserveSend(target, "first", true);
    assert.equal(await claim.ready, true);
    entries.push({ target, name, file, before: fs.readFileSync(file, "utf8") });
  }
  assert.ok(store.sendSnapshots.bytes > 0);
  assert.ok(store.sendSnapshots.bytes <= 512 * 1024);
  assert.ok(store.sendSnapshots.entries.size < entries.length);
  for (const [i, { target, name, file, before }] of entries.entries()) {
    assert.equal(store.reserveSend(target, "second").state, "reserved");
    assert.ok(fs.readFileSync(file, "utf8").startsWith(before));
    const resumed = new SendLedger(name, FINAL_FRAMES_TTL_MS);
    for (const cid of ["first", "second", "old-" + i + "-599"]) {
      assert.equal(resumed.claim(cid, now + 1).state, "duplicate");
    }
    assert.equal(resumed.claim("old-" + ((i + 1) % entries.length) + "-599", now + 2).state, "reserved");
  }
  await store.sweep();
  assert.equal(store.sendSnapshots.bytes, 0);
  assert.equal(store.sendSnapshots.entries.size, 0);
});

test("a schedule flush groups interested viewers once and skips idle ticks", async () => {
  const store = new ScheduleStore(null);
  const schedule = new ScheduleEngine({ store });
  const rooms = makeRooms({ schedule });
  const received = [[], [], [], []];
  let checks = 0;
  for (let i = 0; i < received.length; i++) {
    rooms.viewers.add({
      readyState: 1, bufferedAmount: 0, send: frame => received[i].push(frame),
      _state: { accountId: i === 2 ? "secondary" : "admin", caps: {
        has(cap) { checks++; return cap === "room.schedule" && i !== 3; },
      } },
    });
  }
  for (let i = 0; i < 90; i++) {
    const accountId = i % 3 === 0 ? "secondary" : "admin";
    const roomId = "changed-" + i;
    shell(rooms, roomId, { accountId });
    store._noteDirty({ accountId, roomId });
  }
  rooms._flushSchedule();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received.map(items => items.length), [60, 60, 30, 0]);
  assert.deepEqual(received[0], received[1]);
  assert.ok(received[2].every(text => JSON.parse(text).data.accountId === "secondary"));
  assert.equal(checks, received.length);
  schedule.tick();
  assert.equal(rooms._scheduleFlushScheduled, false);
});
