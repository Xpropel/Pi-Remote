"use strict";
/**
 * Regression tests for relay runtime/protocol hardening (audit mid-4/6/7/8/9/11/12/13/14/15/16,
 * low-10, and merged high-3 negative timezone offset validation).
 *
 * Uses unit tests plus minimal real startRelay WebSocket topologies (no UI/e2e).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const WebSocket = require("ws");

const { startRelay } = require("../relay/server.js");
const { DEFAULT_CONFIG, loadConfig, sanitizeTypedConfig } = require("../relay/config.js");
const { purgeSessions } = require("../relay/purge.js");
const { ARCHIVE_MAX_SESSIONS, ArchiveCache, sanitizeArchive } = require("../relay/sessionArchive.js");
const { keepaliveSweep } = require("../relay/conn.js");
const { send } = require("../relay/wire.js");
const { pruneDedupe, dedupeKeyOf } = require("../relay/commands.js");
const { validateUsageSnapshot } = require("../relay/usage.js");
const { AccountIndex } = require("../relay/index.js");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const ADMIN_TOKEN = "test-admin-token-4d9c2e";
const ROOM = "room-runtime-fixes";

function tmpDir(prefix = "pi-relay-fixes-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function boot(overrides = {}) {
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
    ...overrides,
  });
}

function wsClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const frames = [];
    const waiters = [];
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      frames.push(msg);
      for (const w of [...waiters]) {
        if (!w.pred(msg)) continue;
        w.taken = true;
        msg.__taken = true;
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(msg);
        break;
      }
    });
    ws.once("error", reject);
    ws.once("open", () => resolve({
      ws,
      frames,
      send(obj) { ws.send(JSON.stringify(obj)); },
      wait(pred, ms = 4000, what = "frame") {
        const hit = frames.find((f) => !f.__taken && pred(f));
        if (hit) { hit.__taken = true; return Promise.resolve(hit); }
        return new Promise((res, rej) => {
          const w = { pred };
          w.timer = setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            rej(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`));
          }, ms);
          w.resolve = (m) => { m.__taken = true; res(m); };
          waiters.push(w);
        });
      },
      type(t, pred = () => true, ms) { return this.wait((f) => f.type === t && pred(f), ms, t); },
      close() { try { ws.terminate(); } catch {} },
    }));
  });
}

async function authedLocal(relay) {
  const c = await wsClient(relay.localPort);
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, client: { kind: "extension", version: "4.0.0", platform: "macos" } });
  const auth = await c.type("auth_result", (f) => f.ok === true);
  assert.equal(auth.ok, true);
  return c;
}

async function commandTarget(t, relay) {
  const device = await authedLocal(relay);
  t.after(() => device.close());
  const deviceId = "test-computer";
  device.send({ type: "device_register", device: {
    sessionAccess: "all", id: deviceId, name: "Computer", platform: "linux", projects: ["/tmp"], requiresSealedContent: false,
  } });
  const list = await device.type("room_list", f => f.devices?.some(d => d.id === deviceId && d.accessRevision));
  return { deviceId, enc: false, accountId: "admin", accessRevision: list.devices.find(d => d.id === deviceId).accessRevision };
}

async function localRoom(relay, roomId = ROOM, deviceId) {
  const c = await authedLocal(relay);
  c.send({ type: "room_register", room: { id: roomId, deviceId, label: roomId, cwd: "/tmp", epoch: 1, instance: "inst-" + roomId } });
  await c.type("room_registered");
  return c;
}

async function authedViewer(relay) {
  const v = await wsClient(relay.viewerPort);
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps: ["err.v5", "session.purge"] });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  return v;
}

async function until(fn, what, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for: " + what);
}

/* ---------------- relay mid-4: false purge success ---------------- */

function purgeHarness({ roomFileExists, drop } = {}) {
  const dir = tmpDir("pi-purge-");
  const id = "sess-purge";
  const file = path.join(dir, id + ".jsonl");
  if (roomFileExists !== false) fs.writeFileSync(file, '{"k":"msg","seq":1,"m":{}}\n');
  const frames = [];
  const viewer = {
    readyState: 1,
    bufferedAmount: 0,
    _state: { accountId: "admin", caps: new Set(["session.purge"]) },
    send(data) { frames.push(JSON.parse(data)); },
  };
  const room = { id, accountId: "admin", online: false, viewers: new Set([viewer]) };
  const rooms = {
    viewers: new Set([viewer]), sessionPolicy: () => ({ revision: "a".repeat(32) }),
    map: new Map([[id, room]]),
    peek(rid) { return this.map.get(rid) || null; },
    broadcastRoomList() { this.listBroadcasts = (this.listBroadcasts || 0) + 1; },
  };
  const device = {};
  rooms.archiveCache = new ArchiveCache();
  rooms.archiveCache.put(device, { id, messages: [] }, "revision-1");
  const store = {
    _file(rid) { return path.join(dir, rid + ".jsonl"); },
    drop(rid) {
      if (typeof drop === "function") return drop(rid);
      fs.unlinkSync(path.join(dir, rid + ".jsonl"));
    },
  };
  const indexCalls = [];
  const index = { forgetSession(accountId, deviceId, sid) { indexCalls.push([accountId, deviceId, sid]); return true; } };
  const devices = new Map([["dev-1", device]]);
  return { dir, id, file, frames, viewer, room, rooms, store, index, indexCalls, devices };
}

test("relay mid-4: skips session_removed and index/archive deletion when transcript unlink fails", () => {
  const h = purgeHarness({ drop() { /* simulate store.drop swallowing unlink failure */ } });
  try {
    const done = purgeSessions({
      accountId: "admin", deviceId: "dev-1", ids: [h.id],
      rooms: h.rooms, store: h.store, devices: h.devices, index: h.index, config: {},
    });
    assert.deepEqual(done, [], "ids whose transcript failed to delete must not be in done");
    assert.equal(fs.existsSync(h.file), true, "transcript file remains");
    assert.equal(h.frames.length, 0, "must not broadcast session_removed/room_offline");
    assert.equal(h.indexCalls.length, 0, "index tombstone waits until transcript is deleted");
    assert.equal(h.devices.get("dev-1").archives.has(h.id), true, "archive retained");
    assert.equal(h.rooms.map.has(h.id), true, "room retained for retry");
    assert.equal(h.rooms.listBroadcasts || 0, 0);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("relay mid-4: broadcasts and removes index/archive/room only once transcript is deleted", () => {
  const h = purgeHarness();
  try {
    const done = purgeSessions({
      accountId: "admin", deviceId: "dev-1", ids: [h.id],
      rooms: h.rooms, store: h.store, devices: h.devices, index: h.index, config: {},
    });
    assert.deepEqual(done, [h.id]);
    assert.equal(fs.existsSync(h.file), false);
    assert.equal(h.devices.get("dev-1").archives.has(h.id), false);
    assert.deepEqual(h.indexCalls, [["admin", "dev-1", h.id]]);
    assert.equal(h.rooms.map.has(h.id), false);
    assert.ok(h.frames.some((f) => f.type === "update" && f.op === "sessions.check" && f.data.removed.includes(h.id)), "broadcasts session_removed");
    assert.ok(h.frames.some((f) => f.type === "room_offline"), "marks room offline for viewers first");
    assert.equal(h.rooms.listBroadcasts, 1);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test("an accepted delete still commits after its viewer disconnects and cannot run again", async t => {
  const relay = await boot();
  const target = "sess-deleted-while-offline";
  const deviceId = "desktop";
  const host = await authedLocal(relay);
  const viewer = await authedViewer(relay);
  t.after(async () => {
    host.close();
    viewer.close();
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const { page } = require("./helpers/catalog.cjs");
  const auth = host.frames.find(frame => frame.type === "auth_result");
  const { generation } = auth.manifestBatch;
  host.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId, name: "Private", platform: "linux" } });
  const fileRevision = "v1";
  host.send(page(generation, 1, [{ id: target, fileRevision }], { deviceId }));
  assert.ok((await host.type("session_manifest_applied")).ok);
  relay.store.seedOrMerge(target, [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }]);
  relay.store.flushAll();
  const file = relay.store._file(target);
  assert.ok(fs.existsSync(file));
  const intent = {
    type: "mutation", id: "del", op: "sessions.delete", idempotencyKey: "unique-delete-key",
    params: { deviceId, sessionId: target, fileRevision, clearedAt: 0, requireTrash: false,
      accessRevision: relay.index.sessionPolicy("admin", deviceId).revision },
  };
  viewer.send(intent);
  const request = await host.type("session_file");
  assert.equal(request.op, intent.op);
  assert.equal(request.sessionId, target);
  assert.equal(Object.hasOwn(request, "path"), false);
  viewer.close();
  await until(() => relay.rooms.viewers.size === 0, "viewer removed");
  host.send(page(generation, 2, [], { deviceId, removed: [target] }));
  assert.ok((await host.type("session_manifest_applied")).ok);
  host.send({ type: "session_file_result", requestId: request.requestId, deviceId, ok: true,
    data: { deviceId, sessionId: target, fileRevision, method: "unlink" } });
  await until(() => !fs.existsSync(file), "server copy cleaned up after delete");
  assert.equal(relay.store.exists(target), false);
  assert.equal(relay.index.getSession("admin", deviceId, target).deleted, true);
  const reopened = await authedViewer(relay);
  t.after(() => reopened.close());
  reopened.send(intent);
  assert.ok((await reopened.type("result", f => f.id === intent.id)).ok);
  assert.equal(host.frames.filter(f => f.type === "session_file").length, 1);
});

test("a lost viewer before dispatch can verify its exact unsent message, without a lookup ever sending it", async (t) => {
  const relay = await boot();
  let release;
  t.after(async () => {
    release?.();
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const host = await localRoom(relay);
  const first = await authedViewer(relay);
  const ask = {
    type: "command", room: ROOM, command: "prompt", id: "qid-1", dedupeKey: "once",
    args: { cid: "queued-1", message: "First in queue" },
  };
  const receipts = relay.rooms.receipts;
  const original = receipts.reserveSend;
  receipts.reserveSend = function (...args) {
    const claim = original.apply(this, args);
    receipts.reserveSend = original;
    const confirmed = claim.ready;
    const gate = new Promise(done => { release = done; });
    claim.ready = Promise.all([confirmed, gate]).then(([ok]) => ok);
    return claim;
  };
  first.send(ask);
  await until(() => release, "durability wait");
  first.close();
  await until(() => !relay.rooms.viewers.size, "original viewer left");
  const next = await authedViewer(relay);
  const lookup = async (override = {}) => {
    const frame = { ...ask, lookupOnly: true, checkUnsent: true, ...override };
    next.send(frame);
    return next.type("ack", f => f.id === frame.id);
  };
  release();
  for (const other of [
    { id: "different" }, { command: "steer" }, { dedupeKey: "another" },
    { args: { ...ask.args, message: "Something else" } }, { checkUnsent: false },
  ]) {
    const result = await lookup(other);
    assert.equal(result.code, "result_unknown");
    assert.equal(result.notForwarded, undefined);
  }
  const verified = await lookup();
  assert.equal(verified.code, "offline");
  assert.equal(verified.dedup, true);
  assert.equal(verified.notForwarded, true);
  assert.equal(host.frames.filter(f => f.type === "command").length, 0);

  // Re-enter through the regular send path. A later lookup must see the
  // real request and its result, never the earlier negative observation.
  next.send({ ...ask, id: "qid-2" });
  const copy = await host.type("command");
  assert.deepEqual(copy.args, ask.args);
  await next.type("command_accepted", f => f.id === "qid-2");
  host.send({ type: "command_result", id: copy.id, room: ROOM, ok: true, data: { disposition: "started" } });
  await next.type("ack", f => f.id === "qid-2");
  const done = await lookup();
  assert.equal(done.ok, true);
  assert.equal(done.notForwarded, undefined);
  relay.rooms.dedupe.clear();
  const miss = await lookup();
  assert.equal(miss.code, "result_unknown");
  assert.equal(miss.notForwarded, undefined, "eviction must not reveal the earlier aborted attempt");
  assert.equal(host.frames.filter(f => f.type === "command").length, 1);
});

test("a parked write stays result_unknown across host reconnect, while interrupted reads can retry", async (t) => {
  const { CommandChannel } = await import("../ui/src/relay/commands.ts");
  const relay = await boot();
  const channel = new CommandChannel();
  t.after(async () => {
    channel.dispose();
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const target = await commandTarget(t, relay);
  const host = await localRoom(relay, ROOM, target.deviceId);
  const viewer = await authedViewer(relay);
  const bootId = viewer.frames.find((f) => f.type === "auth_result").boot;
  channel.attach(viewer.ws, () => target);
  channel.connected(bootId, viewer.frames.find(f => f.type === "auth_result").caps.includes("command.lookup"));
  const pending = channel.command(ROOM, "compact", {}, "lost", "once");
  const outcome = pending.catch((e) => e.code);
  const accepted = await viewer.type("command_accepted");
  channel.accepted(accepted.id, accepted.timeoutMs);
  await host.type("command", (f) => f.command === "compact");
  const read = { type: "command", command: "get_state", room: ROOM, id: "read", dedupeKey: "read" };
  viewer.send(read);
  await host.type("command", (f) => f.command === "get_state");
  viewer.close();
  channel.disconnected();
  await until(() => !relay.rooms.viewers.size, "viewer detached before host disconnect");
  host.close();
  await until(() => !relay.rooms.commandWaiters.size, "host disconnect cleared all wire IDs");

  const host2 = await localRoom(relay, ROOM, target.deviceId);
  const viewer2 = await authedViewer(relay);
  const nextBoot = viewer2.frames.find((f) => f.type === "auth_result").boot;
  assert.equal(nextBoot, bootId);
  channel.attach(viewer2.ws, () => target);
  channel.connected(nextBoot, viewer2.frames.find(f => f.type === "auth_result").caps.includes("command.lookup"));
  const retry = await viewer2.wait((f) => f.id === accepted.id);
  assert.equal(retry.type, "ack");
  assert.equal(retry.dedup, true);
  assert.equal(retry.ok, false);
  channel.ack(retry);
  assert.equal(await outcome, "result_unknown");

  viewer2.send(read);
  const fresh = await host2.type("command");
  assert.equal(fresh.command, "get_state", "the first command on the replacement host must be the read");
  host2.send({ type: "command_result", id: fresh.id, ok: true, data: { fresh: true } });
  assert.equal((await viewer2.type("ack", (f) => f.id === read.id)).data.fresh, true);
  viewer2.send({ type: "command", id: "explicit", command: "compact", room: ROOM, dedupeKey: "new" });
  const explicit = await host2.type("command");
  assert.equal(explicit.command, "compact", "a fresh request key still works");
  host2.send({ type: "command_result", id: explicit.id, ok: true });
  assert.equal((await viewer2.type("ack", (f) => f.id === "explicit")).ok, true);
  viewer2.close();
  host2.close();
});

/* ---------------- relay mid-8: dedupe eviction preserves in-flight entries ---------------- */

test("relay mid-8: dedupe eviction drops completed entries only and retains waiterless in-flight entries", () => {
  const rooms = { dedupe: new Map(), commandWaiters: new Map() };
  const inflight = {
    wireId: "w-inflight", key: ROOM + "|get_state|abc|k", done: false, waiters: [], result: null,
    at: Date.now(), command: "get_state", room: { id: ROOM },
  };
  rooms.dedupe.set(inflight.key, inflight);
  rooms.commandWaiters.set(inflight.wireId, inflight);
  for (let i = 0; i < 2000; i++) {
    const entry = {
      wireId: "w-done-" + i, key: ROOM + "|get_state|abc|old" + i, done: true, waiters: [],
      result: { ok: true, data: null }, at: Date.now(), command: "get_state", room: { id: ROOM },
    };
    rooms.dedupe.set(entry.key, entry);
    rooms.commandWaiters.set(entry.wireId, entry);
  }
  pruneDedupe(rooms, { dedupeTtlMs: 600000 });
  assert.equal(rooms.dedupe.has(inflight.key), true, "in-flight entry must not be evicted");
  assert.equal(rooms.commandWaiters.get(inflight.wireId), inflight, "must remain in commandWaiters");
  assert.equal(rooms.dedupe.size, 2000, "evicts exactly one completed entry");
  assert.equal(rooms.dedupe.has(ROOM + "|get_state|abc|old0"), false);
});

test("a burst of completed commands is evicted in a bounded pass past pending work on other hosts", () => {
  let visited = 0;
  class CountedMap extends Map {
    *[Symbol.iterator]() {
      for (const pair of super[Symbol.iterator]()) {
        visited++;
        yield pair;
      }
    }
  }
  const rooms = { dedupe: new CountedMap(), commandWaiters: new Map() };
  const now = Date.now();
  for (let i = 0; i < 2200; i++) {
    const entry = { wireId: "request-" + i, at: now, done: i >= 2050, waiters: i === 2050 ? [{}] : [] };
    rooms.dedupe.set(i, entry);
    rooms.commandWaiters.set(entry.wireId, entry);
  }
  pruneDedupe(rooms, { dedupeTtlMs: 600000 });
  assert.equal(rooms.dedupe.size, 2051);
  assert.equal(rooms.commandWaiters.size, 2051);
  assert.ok(rooms.dedupe.has(0) && rooms.dedupe.has(2050) && !rooms.dedupe.has(2199));
  assert.ok(visited <= 3 * 2200, "avoid rescanning in-flight requests for every eviction, visited " + visited);
});

/* ---------------- relay low-10: dedupe key binds command and args ---------------- */

test("relay low-10: reusing dedupeKey with different command or args does not replay previous result", async (t) => {
  const relay = await boot();
  t.after(async () => {
    try { await relay.close(); } catch {}
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const c = await localRoom(relay);
  const v = await authedViewer(relay);
  t.after(() => { try { c.close(); v.close(); } catch {} });

  // First call: get_state
  v.send({ type: "command", id: "q1", room: ROOM, command: "get_state", args: {}, dedupeKey: "same" });
  const f1 = await c.type("command", (f) => f.command === "get_state");
  c.send({ type: "command_result", id: f1.id, ok: true, data: { n: 1 } });
  assert.deepEqual((await v.type("ack", (f) => f.id === "q1")).data, { n: 1 });

  // Same key, different command: must forward as new command
  v.send({ type: "command", id: "q2", room: ROOM, command: "get_session_stats", args: {}, dedupeKey: "same" });
  const f2 = await c.type("command", (f) => f.command === "get_session_stats");
  c.send({ type: "command_result", id: f2.id, ok: true, data: { n: 2 } });
  const ack2 = await v.type("ack", (f) => f.id === "q2");
  assert.equal(ack2.dedup, undefined, "new command is not a dedupe replay");
  assert.deepEqual(ack2.data, { n: 2 });

  // Same key and command, different args: must forward as new command
  v.send({ type: "command", id: "q3", room: ROOM, command: "get_state", args: { include: "all" }, dedupeKey: "same" });
  const f3 = await c.type("command", (f) => f.command === "get_state" && f.id !== f1.id);
  c.send({ type: "command_result", id: f3.id, ok: true, data: { n: 3 } });
  const ack3 = await v.type("ack", (f) => f.id === "q3");
  assert.equal(ack3.dedup, undefined);
  assert.deepEqual(ack3.data, { n: 3 });

  // Key order in args does not affect fingerprint
  assert.equal(
    dedupeKeyOf(ROOM, "prompt", { text: "hi", cid: "c1" }, "k"),
    dedupeKeyOf(ROOM, "prompt", { cid: "c1", text: "hi" }, "k"),
  );
});

/* ---------------- relay mid-6: sessionArchive cap + sanitized broadcast ---------------- */

test("relay mid-6: session archive enforces LRU cap and refreshes recency on re-push", () => {
  const dev = {};
  const cache = new ArchiveCache();
  for (let i = 0; i <= ARCHIVE_MAX_SESSIONS; i++) {
    cache.put(dev, { id: "s" + i, messages: [] });
  }
  assert.equal(dev.archives.size, ARCHIVE_MAX_SESSIONS);
  assert.equal(dev.archives.has("s0"), false, "oldest entry evicted");
  assert.equal(dev.archives.has("s" + ARCHIVE_MAX_SESSIONS), true);
  // Re-push s1 -> becomes most recent; next insert evicts s2 instead
  cache.put(dev, { id: "s1", messages: [] });
  cache.put(dev, { id: "s-new", messages: [] });
  assert.equal(dev.archives.has("s1"), true, "refreshed entry is not evicted first");
  assert.equal(dev.archives.has("s2"), false);
});

test("relay mid-6: archive admission rejects private extras and payloads over 200 KiB before caching", () => {
  const cache = new ArchiveCache();
  const device = {};
  const record = { id: "s1", messages: [{ id: "m1", role: "user", text: "hi" }] };
  assert.ok(cache.put(device, record, "v1"));
  assert.deepEqual(cache.get(device, "s1", "v1"), record);
  for (const raw of [
    { ...record, internalSecret: "do not transmit" },
    { ...record, messages: [{ ...record.messages[0], secret: "x" }] },
    { ...record, messages: Array.from({ length: 30 }, (_, i) => ({ id: "m" + i, role: "user", text: "x".repeat(8000) })) },
  ]) {
    assert.equal(sanitizeArchive(raw), null);
    assert.equal(cache.put(device, raw, "v2"), false);
    assert.equal(cache.get(device, record.id, "v1"), null);
    assert.equal(cache.bytes, 0);
  }
});

/* ---------------- relay mid-7: keepalive guards missing _state ---------------- */

test("relay mid-7: connections without _state do not interrupt keepalive; per-socket errors are isolated", () => {
  const pings = [];
  const terminated = [];
  const wss = {
    clients: [
      { ping() { throw new Error("socket without _state"); } },
      { _state: { alive: true }, ping() { pings.push("a"); } },
      { _state: { alive: false, misses: 0 }, ping() { pings.push("b"); } },
      { _state: { alive: false, misses: 1 }, ping() {}, terminate() { terminated.push("dead"); } },
      { _state: { alive: true }, ping() { throw new Error("single socket ping failure"); } },
      { _state: { alive: true }, ping() { pings.push("c"); } },
    ],
  };
  const checked = keepaliveSweep(wss);
  assert.equal(checked, 3);
  assert.deepEqual(pings, ["a", "b", "c"], "healthy sockets after failing sockets still receive ping");
  assert.deepEqual(terminated, ["dead"]);
});

/* ---------------- relay mid-9: wire.send byte limit ---------------- */

test("relay mid-9: refuses frame when buffered + frame bytes exceed hard cap", () => {
  const frames = [];
  const ws = {
    readyState: 1,
    bufferedAmount: 0,
    terminated: false,
    send(data) { frames.push(data); },
    terminate() { this.terminated = true; },
  };
  const cfg = { viewerLagBytes: 10, viewerMaxBufferBytes: 100 };

  assert.equal(send(ws, "small", cfg), true);
  assert.equal(frames.length, 1);

  // buffered 90 + frame 20 > 100: reject without sending
  ws.bufferedAmount = 90;
  assert.equal(send(ws, "x".repeat(20), cfg), false);
  assert.equal(frames.length, 1, "oversized frame must not queue");
  assert.equal(ws.terminated, false, "below hard cap: do not disconnect");

  // Single frame alone exceeds hard cap: reject
  ws.bufferedAmount = 0;
  assert.equal(send(ws, "y".repeat(200), cfg), false);
  assert.equal(frames.length, 1);

  // Existing backlog already exceeds hard cap: disconnect
  ws.bufferedAmount = 101;
  assert.equal(send(ws, "z", cfg), false);
  assert.equal(ws.terminated, true);
});

/* ---------------- relay mid-11: startup failure rejects ---------------- */

test("relay mid-11: startRelay rejects when port is in use instead of hanging or exiting", async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", resolve);
  });
  const port = blocker.address().port;
  const dir = tmpDir("pi-relay-startfail-");
  try {
    await assert.rejects(
      startRelay({
        localPort: port,
        viewerPort: 0,
        dataDir: dir,
        quiet: true,
        exitOnListenError: false,
        localToken: LOCAL_TOKEN,
        viewerToken: VIEWER_TOKEN,
      }),
      /EADDRINUSE|address already in use/i,
    );
  } finally {
    await new Promise((r) => blocker.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- relay mid-12/13/15: config type validation, parse error, example parity ---------------- */

test("relay mid-12: invalid string/boolean config fields revert to defaults with individual warnings", () => {
  const warnings = [];
  const fileCfg = {
    localHost: 5,
    viewerHost: null,
    dataDir: {},
    accountsDir: [],
    accountId: 7,
    serverName: true,
    localToken: 123,
    viewerToken: ["x"],
    adminToken: {},
    notifyWebhookUrl: 9,
    quiet: "false",
    persistTranscripts: "true",
    allowLegacyLocal: 0,
    perMessageDeflate: "false",
    notifyEvents: { turn_done: "true", turn_error: 1, dialog_waiting: false },
  };
  sanitizeTypedConfig(fileCfg, DEFAULT_CONFIG, (msg) => warnings.push(msg));
  for (const key of ["localHost", "viewerHost", "dataDir", "accountsDir", "accountId", "serverName", "localToken", "viewerToken", "adminToken", "notifyWebhookUrl"]) {
    assert.equal(fileCfg[key], DEFAULT_CONFIG[key], key + " should revert to default");
  }
  for (const key of ["quiet", "persistTranscripts", "allowLegacyLocal", "perMessageDeflate"]) {
    assert.equal(fileCfg[key], DEFAULT_CONFIG[key], key + " should revert to default");
  }
  assert.equal(fileCfg.notifyEvents.turn_done, false, 'string "true" must not be treated as boolean true');
  assert.equal(fileCfg.notifyEvents.turn_error, false);
  assert.equal(fileCfg.notifyEvents.dialog_waiting, false);
  assert.equal(warnings.length, 16, warnings.join("\n"));
  for (const key of ["localHost", "quiet", "notifyEvents.turn_done"]) {
    assert.ok(warnings.some((m) => m.includes(key)), key + " missing warning");
  }
});

test("relay mid-12: loadConfig applies type validation (string 'false' is not truthy)", () => {
  const dir = tmpDir("pi-config-types-");
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    quiet: "false",
    persistTranscripts: "true",
    allowLegacyLocal: 0,
    perMessageDeflate: "false",
  }));
  const prevPersist = process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
  const prevLegacy = process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
  const realError = console.error;
  const errors = [];
  console.error = (...a) => errors.push(a.join(" "));
  try {
    delete process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
    delete process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
    const cfg = loadConfig(file);
    assert.equal(cfg.quiet, false);
    assert.equal(cfg.persistTranscripts, false);
    assert.equal(cfg.allowLegacyLocal, true);
    assert.equal(cfg.perMessageDeflate, true);
    assert.ok(errors.join("\n").includes("invalid config.json field quiet"));
  } finally {
    console.error = realError;
    if (prevPersist == null) delete process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
    else process.env.PI_REMOTE_PERSIST_TRANSCRIPTS = prevPersist;
    if (prevLegacy == null) delete process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
    else process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL = prevLegacy;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relay mid-13: loadConfig throws with file path and reason on invalid JSON or non-object config", () => {
  const dir = tmpDir("pi-config-broken-");
  const file = path.join(dir, "config.json");
  try {
    fs.writeFileSync(file, "{localToken: nope");
    assert.throws(
      () => loadConfig(file),
      (e) => /failed to parse config\.json/.test(e.message) && e.message.includes(file),
      "corrupted config.json must throw naming the file",
    );
    fs.writeFileSync(file, "[]");
    assert.throws(() => loadConfig(file), /must be a JSON object/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relay mid-15: config.example.json covers all DEFAULT_CONFIG keys", () => {
  const file = path.join(__dirname, "..", "relay", "config.example.json");
  const example = JSON.parse(fs.readFileSync(file, "utf8"));
  const missing = Object.keys(DEFAULT_CONFIG).filter((k) => !Object.prototype.hasOwnProperty.call(example, k));
  assert.deepEqual(missing, [], "example missing keys: " + missing.join(","));
  assert.equal(typeof example.notifyEvents, "object");
  assert.equal(example.notifyEvents.turn_done, false);
});

/* ---------------- relay mid-14: compaction failure must not report write failure ---------------- */

test("relay mid-14: roster compaction failure preserves the append and cleans up only its own temporary file", async t => {
  const dir = tmpDir("pi-index-compact-");
  const realWarn = console.warn;
  const warnings = [];
  try {
    const index = new AccountIndex(dir);
    const file = index._devicesFile("admin");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [];
    for (let i = 0; i < 300; i++) {
      rows.push(JSON.stringify({ kind: "device", id: "s" + i, name: "x".repeat(900), updatedAt: 1 }));
    }
    fs.writeFileSync(file, rows.join("\n") + "\n");
    assert.ok(fs.statSync(file).size >= 256 * 1024, "file exceeds compaction threshold");

    const other = file + ".tmp";
    fs.writeFileSync(other, "unrelated");
    let tmp;
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (to !== file) return rename(from, to);
      tmp = from;
      throw Object.assign(new Error("simulated read-only filesystem"), { code: "EROFS" });
    });
    console.warn = (...a) => warnings.push(a.join(" "));
    const res = index.upsertDevice("admin", { id: "new", name: "New device" });
    assert.equal(res.ok, true, "row is already appended; must not return write_failed");
    assert.equal(res.reason, undefined);
    // Rewrite is deferred past the write path: yield one event loop tick before asserting
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(warnings.join("\n"), /index compaction failed/);
    assert.ok(tmp && tmp !== other);
    assert.equal(fs.existsSync(tmp), false, "temp file cleaned up");
    assert.equal(fs.readFileSync(other, "utf8"), "unrelated");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /"id":"new"/, "appended row remains in file");
    assert.ok(text.split("\n").filter(Boolean).length >= 300, "existing rows preserved");
  } finally {
    console.warn = realWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- merged high: negative usage timezone offsets ---------------- */

function usageSnapshot(offsetMinutes = -300) {
  const day = "2026-10-20";
  return {
    v: "usage.activity.v1",
    generatedAt: Date.parse(day + "T12:00:00Z") - offsetMinutes * 60000,
    deviceId: "dev-usage",
    timezone: { id: offsetMinutes < 0 ? "America/New_York" : "Asia/Shanghai", offsetMinutes },
    range: { firstDay: day, lastDay: day, days: 1 },
    days: [{
      date: day,
      tokens: { total: 10, input: 8, output: 2, cacheRead: 0, cacheWrite: 0 },
      messages: { user: 1, assistant: 1 },
      sessions: 1,
    }],
    summary: {
      totals: { tokens: 10, messagesUser: 1, messagesAssistant: 1, sessions: 1, activeDays: 1 },
      streaks: { current: 1, longest: 1 },
      peaks: { tokens: { date: day, value: 10 }, messages: { date: day, value: 1 } },
      models: [],
      modelsWindowDays: 30,
    },
    coverage: { files: 1, parsedFiles: 1, cacheHitFiles: 0, skippedFiles: 0, truncated: false, errors: 0, scanMs: 1, source: "pi-sessions" },
    cache: { hit: false, generatedFrom: "full" },
  };
}

test("merged high · negative timezone: usage offset accepts signed integers in [-840, 840]", () => {
  for (const offset of [-720, -300, -60, 0, 480, 840]) {
    assert.equal(validateUsageSnapshot(usageSnapshot(offset)).ok, true, "offset " + offset + " should be valid");
  }
  for (const offset of [-841, 841, 300.5, -300.5, NaN, Infinity, "-300", null]) {
    const checked = validateUsageSnapshot(usageSnapshot(offset));
    assert.equal(checked.ok, false, "offset " + String(offset) + " should be invalid");
    assert.ok(checked.errors.some((e) => e.includes("timezone")), "should report invalid timezone");
  }
});

test("purge removes offline session timers, scheduled text and inbox metadata across restarts", async (t) => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const accountId = "admin";
  const deviceId = "purge-host";
  const relay = await boot({ dataDir });
  relay.index.upsertDevice(accountId, { id: deviceId, sessionAccess: "all", platform: "linux" });
  const id = "to-delete";
  const other = "to-keep";
  const ids = [];
  const dir = path.join(relay.cfg.accountsDir, require("../relay/index").safeKey(accountId));
  const before = new Map();
  try {
    for (const roomId of [id, other]) {
      const room = relay.rooms.get(roomId);
      room.deviceId = deviceId;
      const created = relay.rooms.createSchedule(accountId, {
        roomId, kind: "once", segment: "steer", at: Date.now() + 3600000, text: "schedule " + roomId,
      });
      ids.push(created.entry.id);
      relay.inbox.upsertScheduleError({ accountId, deviceId, roomId, key: "sched:" + roomId, at: Date.now() });
    }
    for (const file of ["inbox.json", "schedules.json"]) {
      before.set(file, fs.readFileSync(path.join(dir, file)));
    }
    const watcher = await authedViewer(relay);
    const room = relay.rooms.peek(id);
    watcher.send({ type: "subscribe", room: id });
    await watcher.type("subscribed");
    assert.equal(room.viewers.size, 1);
    const done = purgeSessions({ ...relay, config: relay.cfg, accountId, deviceId, ids: [id] });
    assert.deepEqual(done, [id]);
    await watcher.type("update", f => f.op === "sessions.check");
    assert.equal(relay.rooms.scheduleText(accountId, ids[0]), null);
    assert.equal(relay.inbox.snapshot().some(x => x.roomId === id), false);
    for (const file of before.keys()) {
      assert.equal(fs.readFileSync(path.join(dir, file), "utf8").includes(id), false);
    }
    assert.equal(room.viewers.size, 0);
    watcher.close();
  } finally { await relay.close(); }
  // Simulate interruption after the durable tombstone but before both ledgers are replaced.
  for (const [file, bytes] of before) fs.writeFileSync(path.join(dir, file), bytes);
  const fresh = await boot({ dataDir });
  try {
    assert.equal(fresh.rooms.scheduleText(accountId, ids[0]), null);
    assert.equal(fresh.rooms.scheduleText(accountId, ids[1]).text, "schedule " + other);
    assert.deepEqual(fresh.inbox.snapshot().map(entry => entry.roomId), [other]);
    assert.equal(fresh.schedule.store.armedCount(accountId), 1);
  } finally { await fresh.close(); }
  for (const file of before.keys()) {
    assert.equal(fs.readFileSync(path.join(dir, file), "utf8").includes(id), false);
  }
});

test("purge never drops an offline room owned by a different device", () => {
  const h = purgeHarness();
  h.room.deviceId = "other-device";
  try {
    const args = { accountId: "admin", deviceId: "dev-1", ids: [h.id], ...h, config: {} };
    assert.deepEqual(purgeSessions(args), []);
    assert.equal(fs.existsSync(h.file), true);
    assert.equal(h.rooms.peek(h.id), h.room);
    assert.equal(h.frames.length, 0);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test("bulk session removal splits notifications at the viewer parser limit", async () => {
  const { parseSessionUpdate, SESSION_REMOVED_MAX_IDS } = await import("../ui/src/relay/sessionRemoved.ts");
  const ids = Array.from({ length: 403 }, (_, i) => "old-" + i);
  const h = purgeHarness({ drop() { return true; } });
  try {
    const purged = purgeSessions({ ...h, accountId: "admin", deviceId: "dev-1", ids, config: {} });
    assert.deepEqual(purged, ids);
    const frames = h.frames.filter(f => f.type === "update" && f.op === "sessions.check");
    assert.ok(frames.every(f => f.data.removed.length <= SESSION_REMOVED_MAX_IDS));
    assert.deepEqual(frames.flatMap(f => parseSessionUpdate(f).removed), ids);
  } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test("an in-flight write survives its viewer disconnecting past the completed-result TTL", async (t) => {
  const relay = await boot({ dedupeTtlMs: 10 });
  const host = await localRoom(relay);
  const first = await authedViewer(relay);
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const command = { type: "command", room: ROOM, command: "compact", dedupeKey: "still-processing" };
  first.send({ ...command, id: "first" });
  const original = await host.type("command");
  await first.type("command_accepted");
  first.close();
  await until(() => !relay.rooms.viewers.size, "first viewer left");
  const orphan = relay.rooms.commandWaiters.get(original.id);
  assert.ok(orphan._orphanTimer, "a lost viewer leaves bounded cleanup");
  await new Promise(resolve => setTimeout(resolve, 35));
  const second = await authedViewer(relay);
  second.send({ ...command, id: "retry" });
  const receipt = await second.type("command_accepted");
  assert.equal(receipt.dedup, true);
  assert.equal(relay.rooms.commandWaiters.size, 1);
  const entry = relay.rooms.commandWaiters.get(original.id);
  assert.equal(entry._orphanTimer, null, "a new waiter takes ownership of the deadline");
  assert.equal(entry.waiters.length, 1);
  host.send({ type: "command_result", id: original.id, ok: true, data: { count: 1 } });
  assert.equal((await second.type("ack", f => f.id === "retry")).data.count, 1);
  assert.equal(host.frames.filter(f => f.type === "command").length, 1);
  assert.equal(relay.rooms.commandWaiters.size, 0);
  await new Promise(resolve => setTimeout(resolve, 35));
  pruneDedupe(relay.rooms, relay.cfg);
  assert.equal(relay.rooms.dedupe.size, 0, "completed results do expire normally");
  second.close();
  host.close();
});

test("large completed writes retain a lightweight receipt while large reads remain refreshable", async (t) => {
  const relay = await boot();
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const host = await localRoom(relay);
  const v = await authedViewer(relay);
  const send = (command, id) => v.send({ type: "command", room: ROOM, command, id, dedupeKey: "same-" + command });
  for (const [command, text] of [["compact", "x".repeat(280000)], ["get_state", "中".repeat(96000)]]) {
    send(command, "first-" + command);
    const frame = await host.type("command", f => f.command === command);
    host.send({ type: "command_result", id: frame.id, ok: true, data: { text } });
    const result = await v.type("ack", f => f.id === "first-" + command);
    assert.equal(result.data.text.length, text.length, "the original viewer gets the whole result");
    send(command, "again-" + command);
    const retry = await v.wait(f => f.id === "again-" + command);
    if (command === "compact") {
      assert.equal(retry.type, "ack", "a write with a large result must not execute again");
      assert.equal(retry.code, "result_unknown");
      assert.equal(retry.dedup, true);
      assert.equal(host.frames.filter(f => f.command === command).length, 1);
    } else {
      assert.equal(retry.type, "command_accepted", "read result size must use UTF-8 bytes");
      const refresh = await host.type("command", f => f.command === command);
      host.send({ type: "command_result", id: refresh.id, ok: true, data: { text: "refreshed" } });
      assert.equal((await v.type("ack", f => f.id === "again-" + command)).data.text, "refreshed");
    }
  }
  for (const entry of relay.rooms.dedupe.values()) {
    assert.equal(entry.local, undefined);
    assert.equal(entry.room, undefined);
    assert.equal(entry.onResult, undefined);
  }
  v.close();
  host.close();
});

test("a burst of medium command results fits the byte budget without discarding write receipts", () => {
  const { rememberCommandResult, DEDUPE_CACHE_MAX_BYTES } = require("../relay/commands.js");
  const rooms = { dedupe: new Map(), commandWaiters: new Map() };
  const config = { dedupeTtlMs: 600000 };
  for (let i = 0; i < 130; i++) {
    const entry = { key: "k" + i, wireId: "w" + i, command: i % 2 ? "get_state" : "compact" };
    rooms.dedupe.set(entry.key, entry);
    rememberCommandResult(rooms, entry, { ok: true, data: "中".repeat(60000) }, config);
  }
  const kept = [...rooms.dedupe.values()].filter(e => e.result.ok);
  const bytes = kept.reduce((sum, e) => sum + Buffer.byteLength(JSON.stringify(e.result)), 0);
  assert.ok(bytes <= DEDUPE_CACHE_MAX_BYTES);
  assert.equal(rooms.dedupe.get("k0").result.code, "result_unknown");
  assert.equal(rooms.dedupe.has("k1"), false);
  assert.equal(rooms.dedupe.get("k129").result.ok, true);
  for (let i = 0; i < 130; i += 2) assert.ok(rooms.dedupe.has("k" + i));
});

test("lost ack after result eviction never repeats a viewer write, including on same-boot reconnect", async (t) => {
  const { CommandChannel } = await import("../ui/src/relay/commands.ts");
  const relay = await boot({ dedupeTtlMs: 15 });
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const target = await commandTarget(t, relay);
  const host = await localRoom(relay, ROOM, target.deviceId);
  const v = await authedViewer(relay);
  const ch = new CommandChannel({ acceptTimeoutMs: 500, graceMs: 1000 });
  t.after(() => ch.dispose());
  ch.attach(v.ws, () => target);
  ch.connected(relay.rooms.boot, true);
  const outcome = ch.command(ROOM, "prompt", { message: "one test", cid: "once" })
    .then(() => "success", e => e.code);
  const accepted = await v.type("command_accepted");
  ch.accepted(accepted.id, accepted.timeoutMs);
  const original = await host.type("command");
  host.send({ type: "command_result", id: original.id, ok: true, data: { disposition: "started" } });
  await v.type("ack"); // Lost in transit to the real command channel.
  v.close();
  ch.disconnected();
  await new Promise(resolve => setTimeout(resolve, 45));
  pruneDedupe(relay.rooms, relay.cfg);
  assert.equal(relay.rooms.dedupe.size, 0);
  const again = await authedViewer(relay);
  ch.attach(again.ws, () => target);
  ch.connected(relay.rooms.boot, true);
  const reply = await again.wait(f => f.id === accepted.id);
  assert.equal(reply.type, "ack", "a lookup cannot start a new model call after eviction");
  assert.equal(reply.code, "result_unknown");
  ch.ack(reply);
  assert.equal(await outcome, "result_unknown");
  assert.equal(relay.rooms.commandWaiters.size, 0);
  assert.equal(host.frames.filter(f => f.type === "command").length, 1);
  again.close();
  host.close();
});

test("repeated in-flight requests from one socket do not multiply waiters, timers or final acks", async (t) => {
  const relay = await boot();
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const host = await localRoom(relay);
  const v = await authedViewer(relay);
  const frame = { type: "command", id: "same", room: ROOM, command: "prompt", args: {message:"once", cid:"one-pending"}, dedupeKey:"one" };
  v.send(frame);
  const original = await host.type("command");
  await v.type("command_accepted");
  for (let i = 0; i < 6; i++) {
    v.send({ ...frame, lookupOnly: true });
    assert.equal((await v.type("command_accepted")).dedup, true);
  }
  const entry = relay.rooms.commandWaiters.get(original.id);
  assert.equal(entry.waiters.length, 1);
  v.send({ ...frame, id: "other", lookupOnly: true });
  assert.equal((await v.type("command_accepted")).dedup, true);
  assert.equal(entry.waiters.length, 2, "separate requests still get separate results");
  host.send({ type: "command_result", id: original.id, ok: true, data: { n: 1 } });
  await v.type("ack", f => f.id === "other");
  assert.equal(v.frames.filter(f => f.type === "ack" && f.id === "same").length, 1);
  v.send({ ...frame, id: "late", lookupOnly: true });
  const cached = await v.type("ack", f => f.id === "late");
  assert.equal(cached.dedup, true);
  assert.equal(cached.data.n, 1);
  for (const replace of [{ dedupeKey: null }, { dedupeKey: "missing" }, { args: {message:"other", cid:"one-pending"} }]) {
    v.send({ ...frame, ...replace, id: "no-match", lookupOnly: true });
    const r = await v.wait(f => f.id === "no-match");
    assert.equal(r.type, "ack");
    assert.equal(r.code, "result_unknown");
  }
  assert.equal(host.frames.filter(f => f.type === "command").length, 1);
  v.close();
  host.close();
});


test("pending cid blocks a second send from another tab before and after queue acceptance, independent of delivery mode", async (t) => {
  const relay = await boot();
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const host = await localRoom(relay);
  const first = await authedViewer(relay);
  const second = await authedViewer(relay);
  const frame = { type: "command", room: ROOM, command: "prompt", args: { message: "same sample", cid: "one-send" }, dedupeKey: "same-key" };
  first.send({ ...frame, id: "first" });
  const original = await host.type("command");
  await first.type("command_accepted");
  async function refused(request) {
    second.send(request);
    const ack = await second.wait(f => f.id === request.id);
    assert.equal(ack.type, "ack", "a different command with a reserved cid cannot reach the host");
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "result_unknown");
  }
  await refused({ ...frame, id: "other-mode", command: "follow_up" });
  await refused({ ...frame, id: "different-body", args: { ...frame.args, message: "different" } });
  second.send({ ...frame, id: "same-command" });
  assert.equal((await second.type("command_accepted")).dedup, true);
  host.send({ type: "command_result", room: ROOM, id: original.id, ok: true, data: { disposition: "queued" } });
  assert.equal((await first.type("ack")).ok, true);
  assert.equal((await second.type("ack")).data.disposition, "queued");
  await refused({ ...frame, id: "different-key", command: "steer", dedupeKey: "other-key" });
  for (const cid of [frame.args.cid, "next"]) {
    second.send({ type: "message", id: "retired", room: ROOM, cid, text: frame.args.message });
    assert.equal((await second.type("error", f => f.id === "retired")).code, "unknown_type");
  }
  second.send({ ...frame, id: "fresh", command: "steer", args: { ...frame.args, cid: "next" } });
  const fresh = await host.type("command", f => f.args.cid === "next");
  host.send({ type: "command_result", id: fresh.id, room: ROOM, ok: true });
  assert.equal((await second.type("ack", f => f.id === "fresh")).ok, true);
  await refused({ ...frame, id: "cross-mode", args: { ...frame.args, cid: "next" } });
  second.send({ ...frame, id: "new", args: { ...frame.args, cid: "another" } });
  const next = await host.type("command");
  assert.equal(next.args.cid, "another");
  host.send({ type: "command_result", id: next.id, room: ROOM, ok: true });
  await second.type("ack");
  assert.equal(host.frames.filter(f => f.type === "command" || f.type === "message").length, 3);
});

for (const [problem, result] of [
  ["a missing status", { room: ROOM }],
  ["a non-boolean status", { room: ROOM, ok: "false" }],
  ["a different room", { room: "other-room", ok: false, code: "room_offline" }],
]) {
  test("a host reply with " + problem + " cannot confirm or release a message ID", async t => {
    const relay = await boot();
    t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
    const host = await localRoom(relay);
    const first = await authedViewer(relay);
    const second = await authedViewer(relay);
    const request = { type: "command", room: ROOM, command: "prompt", args: { message: "once", cid: "uncertain" } };
    first.send({ ...request, id: "first" });
    const original = await host.type("command");
    host.send({ type: "command_result", id: original.id, ...result });
    const ack = await first.type("ack");
    second.send({ ...request, command: "steer", id: "again" });
    const retry = await second.wait(frame => frame.id === "again");
    assert.equal(retry.type, "ack", "another tab cannot forward a possibly executed request");
    assert.equal(retry.code, "result_unknown");
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "result_unknown");
    assert.equal(host.frames.filter(frame => frame.type === "command").length, 1);
    await relay.close();
    const restarted = await boot({ dataDir: relay.cfg.dataDir });
    try {
      const reconnected = await localRoom(restarted);
      const client = await authedViewer(restarted);
      client.send({ ...request, id: "restored" });
      assert.equal((await client.wait(frame => frame.id === "restored")).code, "result_unknown");
      assert.equal(reconnected.frames.some(frame => frame.type === "command"), false);
    } finally { await restarted.close(); }
  });
}

test("a failed handoff leaves its cid usable by a later successful attempt", async (t) => {
  const relay = await boot();
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const host = await localRoom(relay);
  const client = await authedViewer(relay);
  const frame = { type: "command", room: ROOM, command: "prompt", args: { message: "work", cid: "never-handed" } };
  client.send({ ...frame, id: "one" });
  const first = await host.type("command");
  host.send({ type: "command_result", id: first.id, room: ROOM, ok: false, code: "room_offline", error: "Offline" });
  assert.equal((await client.type("ack")).ok, false);
  client.send({ ...frame, id: "two" });
  const next = await host.type("command");
  assert.equal(next.args.cid, frame.args.cid);
  host.send({ type: "command_result", room: ROOM, id: next.id, ok: true });
  assert.equal((await client.type("ack")).ok, true);
});

test("handover: two close calls share shutdown and neither listener waits on an incomplete request", { timeout: 10000 }, async t => {
  const relay = await boot();
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  for (const port of [relay.localPort, relay.viewerPort]) {
    const socket = net.connect(port, "127.0.0.1");
    sockets.push(socket);
    socket.on("error", () => {});
    await require("node:events").once(socket, "connect");
    socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
  }
  const a = relay.close(), b = relay.close();
  let guard;
  const timely = await Promise.race([
    Promise.all([a, b]).then(() => true),
    new Promise(resolve => { guard = setTimeout(() => resolve(false), 2200); }),
  ]);
  clearTimeout(guard);
  assert.equal(timely, true, "unfinished HTTP requests on either listener cannot stall shutdown");
  assert.equal(a, b, "there must only be one finalization pass");
  assert.equal(fs.existsSync(path.join(relay.cfg.dataDir, ".relay.lock")), false);
});

test("handover: a failed final append is reported and cannot reappear in the next generation", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = await boot({ dataDir: dir, flushIntervalMs: 125 });
  const { store } = original;
  const append = store._appendBatch;
  store._appendBatch = () => ({ ok: false, writtenLines: 0, error: new Error("temporary read-only disk") });
  store.record(ROOM, { type: "remote_message", text: "first generation" });
  const failure = await original.close().then(() => null, error => error.code);
  store._appendBatch = append;
  const next = await boot({ dataDir: dir });
  try {
    next.store.record(ROOM, { type: "remote_message", text: "second generation" });
    next.store.flushAll();
    const file = next.store._file(ROOM);
    const data = fs.readFileSync(file, "utf8");
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(fs.readFileSync(file, "utf8"), data, "an old retry wrote across lock handover");
    assert.equal(store.rooms.get(ROOM).timer, null);
    assert.equal(failure, "STORE_UNFLUSHED");
  } finally { await next.close(); }
});

test("handover: finish live index journal before unlocking and cancel speculative prewarm", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const initial = await boot({ dataDir: dir });
  initial.store.record(ROOM, { type: "remote_message", text: "earlier" });
  const file = initial.store._file(ROOM);
  await initial.close();
  const relay = await boot({ dataDir: dir, flushIntervalMs: 2000 });
  const { store } = relay;
  store.syncScanMaxBytes = 0;
  const scan = store._scanRangeAsync.bind(store);
  store._scanRangeAsync = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 80));
    return scan(...args);
  };
  store.record(ROOM, { type: "remote_message", text: "last in journal" });
  assert.ok(store.indexing(ROOM));
  const placeholder = store.rooms.get(ROOM);
  const closed = relay.close();
  const atClose = closed.then(() => ({ jobs: store._indexJobs.size, body: fs.readFileSync(file, "utf8") }));
  await new Promise(resolve => setTimeout(resolve, 20));
  const held = fs.existsSync(path.join(dir, ".relay.lock"));
  const result = await atClose;
  await store.whenIndexed(ROOM);
  assert.equal(held, true, "the lock covers the entire journal replay");
  assert.equal(result.jobs, 0);
  assert.equal(result.body.split("last in journal").length, 2);
  assert.equal(placeholder.timer, null);
  assert.equal(store.rooms.size, 0);
  assert.equal(store._prewarmed.size, 0);
});

test("handover: shutdown cancels outstanding room, dialog, inbox and command timers", async t => {
  const relay = await boot({ inboxResyncGraceMs: 150 });
  t.after(() => fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }));
  const { rooms } = relay;
  let late = 0;
  const arm = () => setTimeout(() => { late++; }, 150);
  const room = rooms.get(ROOM);
  room.snap = { body: "retained", timer: arm() };
  rooms._sweepInboxRoom = () => { late++; };
  rooms._armInboxGrace(room);
  rooms.dialogAnswerWaiters.set("dialog", { timer: arm() });
  rooms.commandWaiters.set("cmd", {
    waiters: [{ timer: arm() }], _reconcileTimer: arm(), _orphanTimer: arm(),
  });
  await relay.close();
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(late, 0);
  assert.equal(rooms._inboxGrace.size + rooms.dialogAnswerWaiters.size + rooms.commandWaiters.size, 0);
  assert.equal(room.snap, null);
});

test("retention: protect armed targets and pending writes, then release each after its own condition clears", async t => {
  const relay = await boot({ scheduleTickMs: 60000, flushIntervalMs: 60000 });
  const { rooms, store } = relay;
  const dir = relay.cfg.dataDir;
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ids = ["scheduled", "writing", "finished"];
  const old = Date.now() - 31 * 86400000;
  const files = new Map();
  for (const id of ids) {
    const r = rooms.get(id);
    r.deviceId = "this-pc";
    r.lastActivity = old;
    store.record(id, { type: "remote_message", text: "old" });
  }
  store.flushAll();
  const job = relay.schedule.create("admin", { roomId: "scheduled", text: "later", kind: "once", at: Date.now() + 60000, segment: "steer" }).entry;
  assert.ok(job);
  store.record("writing", { type: "remote_message", text: "unsaved" });
  for (const id of ids) {
    const before = store.rooms.get(id);
    before.lastActivity = old;
    files.set(id, before.file);
    fs.utimesSync(before.file, old / 1000, old / 1000);
  }
  const sweep = () => require("../relay/server").sweepExpiredRooms({ dataDir: dir, retentionDays: 30, rooms, store });
  assert.equal(sweep(), 1);
  assert.equal(fs.existsSync(files.get("finished")), false);
  assert.equal(fs.existsSync(files.get("scheduled")), true);
  assert.equal(fs.existsSync(files.get("writing")), true);
  store.flushAll();
  assert.ok(fs.readFileSync(files.get("writing"), "utf8").includes("unsaved"));
  relay.schedule.cancel("admin", job.id);
  assert.equal(sweep(), 1);
  assert.equal(fs.existsSync(files.get("scheduled")), false);
  assert.equal(fs.existsSync(files.get("writing")), true);
});

test("clock change: unsupported native timer durations do not silently collapse to one millisecond", () => {
  const { sanitizeNumericConfig } = require("../relay/config");
  const upper = 0x7fffffff;
  const limits = {
    pairCodeTtlMs: upper - 30000, harnessStartTimeoutMs: Math.floor(upper / 2),
    resendSnapshotWaitMs: upper, flushIntervalMs: upper, snapshotCacheTtlMs: upper,
  };
  const valid = { ...limits, roomIdleEvictMs: 40 * 86400000 };
  sanitizeNumericConfig(valid, DEFAULT_CONFIG, () => {});
  assert.deepEqual(valid, { ...limits, roomIdleEvictMs: 40 * 86400000 });
  const invalid = Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, v + 1]));
  const issues = [];
  sanitizeNumericConfig(invalid, DEFAULT_CONFIG, warning => issues.push(warning));
  assert.equal(issues.length, Object.keys(limits).length);
  for (const key of Object.keys(limits)) assert.equal(invalid[key], DEFAULT_CONFIG[key]);
});

test("configuration faults and device key errors do not quote the offending data", t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bad-file-"));
  t.after(() => fs.rmSync(temp, { force: true, recursive: true }));
  // A legitimate temp folder can itself be named "private". Inspect
  // messages independently of the exact path the user needs to repair.
  const file = path.join(temp, "private input.json");
  const { loadDeviceKeys } = require("../deploy/lib/attach-keys.cjs");
  for (const raw of ["distinctive-user-value[invalid", '{"viewerToken":"never-echo-this", "payload": distinctive-user-value}']) {
    fs.writeFileSync(file, raw);
    for (const parse of [loadConfig, loadDeviceKeys]) {
      assert.throws(() => parse(file), error => {
        const message = error.message.replaceAll(file, "");
        assert.match(message, /parse|corrupted/);
        assert.doesNotMatch(message, /distinctive-user|never-echo|viewerToken|payload/);
        return true;
      });
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
  }
  const messages = [];
  sanitizeTypedConfig({ viewerToken: 84395711, localToken: 84395711 }, DEFAULT_CONFIG, msg => messages.push(msg));
  assert.equal(messages.length, 2);
  assert.doesNotMatch(messages.join(" "), /84395711/);
  const warn = t.mock.method(console, "warn", msg => messages.push(msg));
  fs.writeFileSync(file, JSON.stringify({ cryptoPlaintextRooms: "sensitive-unexpected-string" }));
  try { loadConfig(file); } finally { warn.mock.restore(); }
  assert.doesNotMatch(messages.join(" "), /sensitive-unexpected-string/);
});

test("serialized snapshot budget respects UTF-8, LRU, oversize replies, expiry and all removal paths", async () => {
  const { Rooms } = require("../relay/rooms.js");
  const rooms = new Rooms({ ...DEFAULT_CONFIG, snapshotCacheMaxBytes: 12, snapshotCacheTtlMs: 60 });
  const get = id => rooms.snapshotBody(id, () => "字字");
  get("a");
  get("b");
  get("a");
  get("c");
  assert.equal(rooms.snapshotCache.bytes, 12);
  assert.equal(rooms.peek("b").snap, null);
  assert.ok(rooms.peek("a").snap);
  assert.equal(rooms.snapshotBody("large", () => "x".repeat(20)).length, 20);
  assert.equal(rooms.snapshotCache.entries.size, 2);
  rooms.map.delete("a");
  assert.equal(rooms.snapshotCache.bytes, 6);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(rooms.snapshotCache.bytes, 0);
  get("b");
  rooms.map.clear();
  assert.equal(rooms.snapshotCache.entries.size, 0);
  assert.equal(rooms.snapshotCache.bytes, 0);
  rooms.dispose();
});

test("receipt removal failures remain in the backlog until retried, including during shutdown", async t => {
  const { inspectRelay } = require("../relay/readiness.js");
  const relay = await boot({ localHost: "127.0.0.1", viewerHost: "127.0.0.1" });
  const { receipts } = relay.rooms;
  const file = receipts._file("admin", "pc", ROOM);
  const cfg = { ...relay.cfg, localPort: relay.localPort, viewerPort: relay.viewerPort };
  const inspect = () => inspectRelay(cfg, { web: false });
  const unlink = fs.unlinkSync;
  let blocked = true;
  t.after(async () => {
    blocked = false;
    await relay.close().catch(error => assert.equal(error.code, "METADATA_UNFLUSHED"));
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  t.mock.method(fs, "unlinkSync", name => {
    if (blocked && name === file) throw Object.assign(new Error("private-marker"), { code: "EROFS" });
    return unlink(name);
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}");
  assert.equal(receipts.remove("admin", "pc", [ROOM]), false);
  assert.equal(receipts.writePending, true);
  assert.equal((await inspect()).storage?.writes, 1);
  blocked = false;
  receipts.retry();
  assert.equal(receipts.writePending, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await inspect()).storage?.state, "cleared");
  blocked = true;
  fs.writeFileSync(file, "{}");
  assert.equal(receipts.remove("admin", "pc", [ROOM]), false);
  await assert.rejects(relay.close(), { code: "METADATA_UNFLUSHED", stores: ["receipts"] });
  assert.equal(fs.existsSync(file), true);
});

test("storage reports count real retries, exclude ordinary buffers and clear when the disk recovers", async t => {
  const { inspectRelay } = require("../relay/readiness.js");
  const relay = await boot({ localHost: "127.0.0.1", viewerHost: "127.0.0.1", flushIntervalMs: 60000 });
  const cfg = { ...relay.cfg, localPort: relay.localPort, viewerPort: relay.viewerPort };
  const inspect = () => inspectRelay(cfg, { web: false });
  const { store, inbox } = relay;
  const append = store._appendBatch;
  const rename = fs.renameSync;
  let blocked = false;
  t.after(async () => {
    blocked = false;
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  t.mock.method(store, "_appendBatch", function (...args) {
    return blocked ? { ok: false, writtenLines: 0, error: new Error("private-marker") } : append.apply(this, args);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (blocked && to === inbox._file("admin")) throw Object.assign(new Error("private-marker"), { code: "EROFS" });
    return rename(from, to);
  });
  for (const id of ["first", "second"]) store.record(id, { type: "remote_message", text: "private-marker" });
  assert.equal((await inspect()).storage, undefined);
  blocked = true;
  store.flushAll();
  store.flushAll();
  inbox.upsertScheduleError({ accountId: "admin", roomId: "first", deviceId: "pc", key: "sched:offline", at: Date.now() });
  assert.equal(inbox.writePending, true);
  const failed = await inspect();
  assert.equal(failed.state, "ready");
  assert.equal(failed.metadataPending, true);
  assert.equal(failed.storage?.state, "pending");
  assert.equal(failed.storage.writes, 1);
  assert.equal(failed.storage.reads, 0);
  assert.equal(failed.storage.transcripts, 2);
  assert.ok(Number.isSafeInteger(failed.storage.observedSeconds));
  assert.ok(!JSON.stringify(failed).includes("private-marker"));
  assert.equal((await inspectRelay({ ...cfg, dataDir: cfg.dataDir + "-other" })).storage, undefined);
  const publicBody = await (await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`)).json();
  assert.ok(!("storage" in publicBody) && !("metadataPending" in publicBody));
  blocked = false;
  inbox.retryWrites();
  const writing = await inspect();
  assert.equal(writing.metadataPending, undefined);
  assert.equal(writing.storage.writes, 0);
  assert.equal(writing.storage.transcripts, 2);
  store.flushAll();
  const cleared = await inspect();
  assert.equal(cleared.storage.state, "cleared");
  for (const id of ["first", "second"]) {
    assert.equal(fs.readFileSync(store._file(id), "utf8").split("private-marker").length - 1, 1);
  }
});

test("storage reports use elapsed time, keep no history of files and forget an old recovery", () => {
  const { StorageMonitor } = require("../relay/storageStatus.js");
  let now = 0, reads = 0, writes = 0, transcripts = 0;
  const monitor = new StorageMonitor(() => ({ reads, writes, transcripts }), () => now);
  assert.equal(monitor.sample(), undefined);
  reads = 2;
  assert.deepEqual(monitor.sample(), { state: "pending", reads: 2, writes: 0, transcripts: 0, observedSeconds: 0 });
  now = 12500;
  writes = 1;
  reads = 0;
  assert.deepEqual(monitor.sample(), { state: "pending", reads: 0, writes: 1, transcripts: 0, observedSeconds: 12 });
  now = 21600;
  writes = 0;
  assert.deepEqual(monitor.sample(), { state: "cleared", observedSeconds: 21 });
  now += 299999;
  assert.deepEqual(monitor.sample(), { state: "cleared", observedSeconds: 21 });
  now++;
  assert.equal(monitor.sample(), undefined);
  transcripts = 1;
  assert.deepEqual(monitor.sample(), { state: "pending", reads: 0, writes: 0, transcripts: 1, observedSeconds: 0 });
});

test("local diagnostics distinguish an empty computer list from a read failure and recovery", async t => {
  const { inspectRelay } = require("../relay/readiness.js");
  const relay = await boot({ localHost: "127.0.0.1", viewerHost: "127.0.0.1", persistTranscripts: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const cfg = { ...relay.cfg, localPort: relay.localPort, viewerPort: relay.viewerPort };
  const inspect = () => inspectRelay(cfg, { web: false });
  const read = async () => {
    const res = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(!("deviceListUnavailable" in body));
    assert.ok(!JSON.stringify(body).includes("private-marker"));
    return body.devices;
  };
  assert.equal((await inspect()).deviceListUnavailable, undefined);
  assert.deepEqual(await read(), { online: 0, total: 0 });
  relay.index.upsertDevice("admin", { id: "old", name: "private-marker", platform: "linux" });
  assert.deepEqual(await read(), { online: 0, total: 1 });
  const file = relay.index._devicesFile("admin");
  fs.renameSync(file, file + ".saved");
  const affected = await inspect();
  assert.equal(affected.state, "ready");
  assert.equal(affected.deviceListUnavailable, true);
  assert.ok(!JSON.stringify(affected).includes("private-marker"));
  assert.deepEqual(await read(), { online: 0, total: 0 });
  fs.renameSync(file + ".saved", file);
  assert.equal((await inspect()).deviceListUnavailable, undefined);
  assert.deepEqual(await read(), { online: 0, total: 1 });
});

test("local diagnostics report retained pressure only for a verified listener pair and clear after release", async t => {
  const { inspectRelay } = require("../relay/readiness.js");
  const relay = await boot({ localHost: "127.0.0.1", viewerHost: "127.0.0.1", persistTranscripts: false, cacheTotalMaxBytes: 1 });
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const cfg = { ...relay.cfg, localPort: relay.localPort, viewerPort: relay.viewerPort };
  const inspect = config => inspectRelay(config, { web: false });
  assert.equal((await inspect(cfg)).cachePressure, undefined);
  relay.store.seedOrMerge(ROOM, [{ role: "user", content: "short pinned text" }]);
  await relay.store.settleCache();
  assert.equal((await inspect(cfg)).cachePressure, true);
  assert.equal((await inspect({ ...cfg, viewerToken: "other" })).cachePressure, undefined);
  relay.store.drop(ROOM);
  assert.equal((await inspect(cfg)).cachePressure, undefined);
});

test("slow viewers recover only live content, preserve command order and honor capability negotiation", async t => {
  const relay = await boot({ viewerMaxBufferBytes: 65536, viewerLagBytes: 4096, persistTranscripts: false });
  const host = await localRoom(relay);
  const legacy = await authedViewer(relay);
  const current = await wsClient(relay.viewerPort);
  t.after(async () => {
    host.close(); legacy.close(); current.close();
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { force: true, recursive: true });
  });
  current.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps: ["viewer.live-replay"] });
  assert.ok((await current.type("auth_result")).caps.includes("viewer.live-replay"));
  host.send({ type: "snapshot", room: ROOM, messages: [{ role: "user", content: "hello", timestamp: 1 }] });
  await until(() => relay.store.info(ROOM).seq === 1, "history");
  for (const v of [legacy, current]) {
    v.send({ type: "subscribe", room: ROOM });
    await v.type("snapshot");
  }
  const emit = event => host.send({ type: "event", room: ROOM, event });
  host.send({ type: "state", room: ROOM, busy: true });
  emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: 2 } });
  emit({ type: "tool_execution_start", toolCallId: "a", toolName: "read", args: { path: "file" } });
  await current.type("room_event", m => m.event?.type === "tool_execution_start");
  let slow = true;
  for (const socket of relay.rooms.peek(ROOM).viewers) {
    Object.defineProperty(socket, "bufferedAmount", { configurable: true, get: () => slow ? 5000 : 0 });
  }
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "complete" } });
  emit({ type: "tool_execution_update", toolName: "read", toolCallId: "a", partialResult: { text: "preview" } });
  await until(() => relay.rooms.viewerBudget.skipped === 4, "both viewers slowed down");
  slow = false;
  const catchup = await current.type("room_event", m => m.event?.type === "live_preview");
  assert.equal(catchup.event.message.content[0].text, "complete");
  assert.equal((await current.type("room_event", m => m.event?.type === "tool_execution_update")).event.partialResult.text, "preview");
  emit({ type: "message_end", message: { role: "assistant", timestamp: 2, content: "done" } });
  for (const v of [current, legacy]) {
    await v.type("room_event", m => m.event?.type === "message_end");
    assert.equal(v.frames.filter(m => m.type === "snapshot").length, 1);
    assert.equal(v.frames.filter(m => m.event?.type === "tool_execution_start").length, 1);
  }
  assert.equal(legacy.frames.some(m => m.event?.type === "live_preview"), false);
  assert.equal(legacy.frames.some(m => m.event?.type === "tool_execution_update"), false);
});

test("running tool cache retains start metadata and discards superseded partial output at its shared cap", async t => {
  const relay = await boot();
  const host = await localRoom(relay);
  t.after(async () => { host.close(); await relay.close(); fs.rmSync(relay.cfg.dataDir, { force: true, recursive: true }); });
  const sendEvent = event => host.send({ type: "event", room: ROOM, event });
  const room = relay.rooms.peek(ROOM);
  const block = "x".repeat(90000);
  for (let i = 0; i < 14; i++) {
    const common = { toolCallId: "call" + i, toolName: "example" };
    sendEvent({ type: "tool_execution_start", ...common, args: { text: block } });
    sendEvent({ type: "tool_execution_update", ...common, partialResult: block + i });
  }
  await until(() => room.runningTools?.[13]?.partialResult, "tool states");
  assert.ok(Buffer.byteLength(JSON.stringify(room.runningTools)) <= 1024 * 1024);
  assert.ok(room.runningTools.every(entry => entry.toolName === "example" && entry.startedAt > 0));
  assert.ok(room.runningTools[0].partial);
  assert.equal(room.runningTools[13].partialResult, block + 13);
  sendEvent({ type: "tool_execution_update", toolCallId: "call13", partialResult: block.repeat(4) });
  await until(() => room.runningTools[13].partial, "oversized replacement");
  assert.equal(room.runningTools[13].partialResult, undefined);
  sendEvent({ type: "tool_execution_update", toolCallId: "call13", partialResult: "new" });
  await until(() => room.runningTools[13].partialResult === "new", "valid update");
  assert.ok(!room.runningTools[13].partial);
  sendEvent({ type: "agent_settled" });
  await until(() => !room.runningTools, "settled");
});

test("background retention rechecks opened, modified and partially unreadable room generations", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { RoomStore } = require("../relay/store");
  const store = new RoomStore(dir, { persist: true, prewarm: false });
  t.after(() => store.close());
  const old = new Date(Date.now() - 45 * 86400000);
  const file = id => path.join(dir, id + ".jsonl");
  const ids = ["a-changed", "a-busy", "a-unreadable", "a-unreadable.0001",
    ...Array.from({length: 400}, (_, i) => "z-" + i)];
  for (const id of ids) {
    fs.writeFileSync(file(id), "obsolete\n");
    fs.utimesSync(file(id), old, old);
  }
  const rooms = { map: new Map(), peek(id) { return this.map.get(id); } };
  const opts = { rooms, store, dataDir: dir, retentionDays: 30 };
  const stat = fs.statSync;
  const blocked = t.mock.method(fs, "statSync", (f, ...args) => {
    if (f === file("a-unreadable")) throw Object.assign(Error("fixture"), { code: "EIO" });
    return stat(f, ...args);
  });
  const task = sweepInBackground(opts);
  rooms.map.set("a-busy", { online: true, viewers: new Set() });
  fs.writeFileSync(file("a-changed"), "recent\n");
  assert.equal(await task, 400);
  blocked.mock.restore();
  assert.equal(fs.readFileSync(file("a-changed"), "utf8"), "recent\n");
  for (const id of ids.slice(1, 4)) assert(fs.existsSync(file(id)));
  assert.equal(await sweepInBackground(opts), 1);
  assert(!fs.existsSync(file("a-unreadable")));
  assert(!fs.existsSync(file("a-unreadable.0001")));
  assert(fs.existsSync(file("a-busy")));
});

test("personal relay retains the old profile, ignores its timers and copies, and restores it on switch back", async t => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const initial = await boot({ dataDir, accountId: "home" });
  initial.index.touchAccount("home");
  initial.index.upsertDevice("home", { id: "tested" });
  const room = initial.rooms.get(ROOM);
  room.accountId = "home";
  room.deviceId = "tested";
  initial.store.record(ROOM, { type: "remote_message", text: "first entry" });
  const file = initial.store._file(ROOM);
  assert(initial.rooms.createSchedule("home", {
    roomId: ROOM, kind: "once", at: Date.now() + 90000, text: "first",
    creationKey: "personal", segment: "steer",
  }).entry);
  const table = initial.schedule.store._file("home");
  await initial.close();
  const body = fs.readFileSync(file);
  const previous = fs.readFileSync(table);
  // Also upgrade an old installation with no profile marker.
  fs.unlinkSync(path.join(dataDir, ".pi-remote-profile.json"));
  const other = await boot({ dataDir, accountId: "other" });
  try {
    assert.notEqual(other.store.dir, dataDir);
    // Multi-account mode loads all accounts' schedule tables via scheduleStore.primeAll(),
    // while keeping transcript directories separated and each account's rooms isolated.
    assert(other.schedule.store._knownAccounts().includes("home"));
    assert.equal(other.store.info(ROOM).msgCount, 0);
    other.store.record(ROOM, { type: "remote_message", text: "second entry" });
    other.schedule.tick(Date.now() + 180000);
    await assert.rejects(boot({ dataDir: other.store.dir, accountsDir: tmpDir() }), /already|locked/);
  } finally { await other.close(); }
  assert.deepEqual(fs.readFileSync(file), body);
  assert.deepEqual(fs.readFileSync(table), previous);
  const back = await boot({ dataDir, accountId: "home" });
  try {
    assert.equal(back.store.dir, dataDir);
    assert.equal(back.store._file(ROOM), file);
    assert.equal(back.schedule.store.listRoom("home", ROOM).length, 1);
  } finally { await back.close(); }
});

test("a damaged profile marker cannot silently reassign a transcript root or leave a lock behind", async t => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const marker = path.join(dataDir, ".pi-remote-profile.json");
  const raw = '{"owner":"unreadable metadata';
  fs.writeFileSync(marker, raw);
  await assert.rejects(boot({ dataDir }), /transcript directory owner/);
  assert.equal(fs.readFileSync(marker, "utf8"), raw);
  assert(!fs.existsSync(path.join(dataDir, ".relay.lock")));
  assert(!fs.existsSync(path.join(dataDir, "accounts", ".relay.lock")));
});

test("an unavailable session index cannot resurrect an erased timer or silently erase a live one", async t => {
  const dataDir = tmpDir();
  let activeRelay = null;
  t.after(async () => {
    await activeRelay?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const initial = await boot({ dataDir });
  activeRelay = initial;
  const deviceId = "device";
  const ids = ["deleted", "kept"];
  const accountId = "admin";
  const table = initial.schedule.store._file(accountId);
  const indexFile = initial.index._sessionsFile(accountId, deviceId);
  const addSession = id => ({ id, path: "/tmp/" + id + ".jsonl" });
  initial.index.applyManifest(accountId, deviceId, { sessions: ids.map(addSession), updatedAt: Date.now() });
  for (const id of ids) {
    const room = initial.rooms.get(id);
    Object.assign(room, { deviceId, accountId });
    assert(initial.rooms.createSchedule(accountId, {
      roomId: id, kind: "once", at: Date.now() + 120000, text: "test", segment: "follow_up",
    }).entry);
    initial.inbox.upsertScheduleError({ accountId, roomId: id, deviceId, key: "sched:" + id, at: Date.now() });
  }
  assert(initial.index.forgetSession(accountId, deviceId, "deleted"));
  await initial.close();
  activeRelay = null;
  const raw = fs.readFileSync(table);
  const read = fs.lstatSync;
  const blocked = t.mock.method(fs, "lstatSync", (name, ...args) => {
    if (name === indexFile) throw Object.assign(Error("volume not ready"), { code: "EIO" });
    return read(name, ...args);
  });
  const relay = await boot({ dataDir });
  activeRelay = relay;
  assert(relay.schedule.store.readPending);
  assert(relay.inbox.readPending);
  relay.schedule.tick();
  assert.deepEqual(fs.readFileSync(table), raw);
  assert.deepEqual(relay.schedule.store.listRoom(accountId, "deleted"), []);
  assert.deepEqual(relay.inbox.roomEntries(accountId, "deleted"), []);
  blocked.mock.restore();
  relay.schedule.tick();
  relay.inbox.retryWrites();
  for (const id of ids) {
    const expected = id === "kept" ? 1 : 0;
    assert.equal(relay.schedule.store.listRoom(accountId, id).length, expected);
    assert.equal(relay.inbox.roomEntries(accountId, id).length, expected);
  }
});

test("activation errors after binding both channels release the data lease and allow a new relay", async t => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { ScheduleEngine } = require("../relay/schedule");
  const failed = t.mock.method(ScheduleEngine.prototype, "start", () => { throw Error("startup reconciliation failed"); });
  await assert.rejects(boot({ dataDir }), /startup reconciliation failed/);
  failed.mock.restore();
  assert(!fs.existsSync(path.join(dataDir, ".relay.lock")));
  assert(!fs.existsSync(path.join(dataDir, "accounts", ".relay.lock")));
  const next = await boot({ dataDir });
  await next.close();
});

// Hold just one outbound journal flush. No artificial delay on unrelated I/O.
for (const scenario of ["order", "switch", "reopened", "switch-back", "readonly", "stop", "write-error"]) {
  test("delivery during a slow journal flush preserves scope and order: " + scenario, async t => {
    const relay = await boot();
    const host = await localRoom(relay);
    const other = await localRoom(relay, "another");
    const v = await authedViewer(relay);
    const original = fs.fsync;
    let release, locked = false;
    const patch = t.mock.method(fs, "fsync", (fd, done) => {
      if (locked) return original(fd, done);
      locked = true;
      release = () => {
        release = null;
        if (scenario === "write-error") done(Object.assign(new Error("fixture"), { code: "EIO" }));
        else original(fd, done);
      };
    });
    t.after(async () => {
      patch.mock.restore();
      release?.();
      v.close();
      host.close();
      other.close();
      await relay.close();
      fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
    });
    v.send({ id: "first", room: ROOM, type: "command", command: "prompt", args: { cid: "first", message: "one" } });
    await until(() => release, "first flush");
    v.send({ id: "side", type: "command", command: "prompt", room: "another", args: { cid: "side", message: "two" } });
    const side = await other.type("command", f => f.args.cid === "side");
    other.send({ type: "command_result", room: "another", id: side.id, ok: true });
    await v.type("ack", f => f.ok && f.id === "side");
    assert.ok(!host.frames.some(f => f.type === "command"));
    assert.ok(!v.frames.some(f => f.id === "first"));
    if (scenario === "stop") {
      const closing = relay.close();
      await until(() => relay.rooms.shuttingDown, "stop requested");
      await assert.rejects(startRelay(relay.cfg), /already in use/);
      release();
      await closing;
    } else if (scenario === "order") {
      v.send({ id: "abort", type: "command", command: "abort", room: ROOM });
      v.send({ id: "ordered", type: "command", command: "follow_up", room: ROOM, args: { cid: "next", message: "three" } });
      release();
      const f = await host.type("command");
      const tail = await host.type("command", frame => frame.command === "follow_up");
      assert.deepEqual(host.frames.filter(f => f.type === "command").map(f => f.command), ["prompt", "abort", "follow_up"]);
      host.send({ type: "command_result", room: ROOM, id: tail.id, ok: true });
      await v.type("ack", x => x.id === "ordered" && x.ok);
      const abort = await host.type("command", event => event.command === "abort");
      host.send({ type: "command_result", room: ROOM, id: abort.id, ok: true });
      await v.type("ack", x => x.id === "abort" && x.ok);
      host.send({ type: "command_result", room: ROOM, id: f.id, ok: true });
      await v.type("ack", f => f.id === "first" && f.ok);
    } else {
      if (scenario === "readonly") relay.cfg.cryptoPlaintextRooms = "readonly";
      if (scenario === "switch") {
        host.send({ type: "room_register", room: { id: ROOM, epoch: 2, instance: "inst-" + ROOM } });
        await host.type("room_registered");
      }
      if (scenario === "reopened" || scenario === "switch-back") {
        if (scenario === "reopened") host.send({ type: "room_closed", room: ROOM });
        else {
          host.send({ type: "room_register", room: { id: "elsewhere", epoch: 1, instance: "elsewhere" } });
          await host.type("room_registered");
        }
        host.send({ type: "room_register", room: { id: ROOM, epoch: 1, instance: "inst-" + ROOM } });
        await host.type("room_registered");
      }
      release();
      const failure = await v.wait(f => f.id === "first");
      assert.equal(failure.type, "ack");
      assert.equal(failure.ok, false);
      assert.equal(failure.code, scenario === "write-error" ? "busy" : "session_switched");
    }
    if (scenario !== "order") assert.ok(!host.frames.some(f => f.type === "command"));
    assert.equal(relay.rooms.commandWaiters.size, 0);
  });
}

for (const saved of [false, true]) {
  test("waiting for a receipt journal cannot run an expired command after the viewer gives up, flush " + saved, async t => {
    const { MessageDispatch } = require("../relay/messageDispatch");
    const room = { id: ROOM, local: {} };
    const dispatcher = new MessageDispatch({ peek: () => room }, DEFAULT_CONFIG, { encInfo: () => null });
    const replies = [];
    const socket = () => ({ readyState: 1, _state: { authed: true }, send: raw => replies.push(JSON.parse(raw)) });
    const first = socket(), gone = socket();
    let finish, starts = 0, released = 0;
    const ready = new Promise(resolve => { finish = resolve; });
    const route = t.mock.fn(() => ({
      handoff: { ready, current: () => true, onResult: () => { released++; } },
      dispatch: () => { starts++; },
    }));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const command = (peer, id, command, args = {}, lookupOnly = false) => {
      dispatcher.handle(peer, { type: "command", id, room: ROOM, command, args, lookupOnly }, 100, route);
    };
    command(first, "slow", "prompt", { cid: "slow" });
    command(first, "compact", "compact");
    command(first, "lookup", "regenerate", {}, true);
    command(gone, "next", "prompt", { cid: "next" });
    assert.equal(dispatcher.count, 4);
    gone.readyState = 3;
    dispatcher.disconnect(gone);
    assert.equal(dispatcher.count, 3);
    t.mock.timers.tick(9999);
    assert.deepEqual(replies.map(row => [row.id, row.code]), [
      ["slow", "queue_timeout"], ["compact", "queue_timeout"], ["lookup", "result_unknown"],
    ]);
    assert.equal(dispatcher.count, 1);
    assert.equal(dispatcher.bytes, 100);
    finish(saved);
    await dispatcher.drain();
    assert.deepEqual([dispatcher.count, dispatcher.bytes, dispatcher.active.size], [0, 0, 0]);
    assert.deepEqual([starts, released, route.mock.callCount(), replies.length], [0, saved ? 1 : 0, 1, 3]);
  });
}

for (const phase of ["reserve", "release"]) {
  test("a caller can retry a known rejection after send journal directory sync fails on " + phase, async t => {
    const relay = await boot();
    t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
    const host = await localRoom(relay);
    const client = await authedViewer(relay);
    const record = relay.rooms.receipts.bound.get(relay.rooms.peek(ROOM));
    const ledger = require("../relay/sendLedger").fileOf(record.file);
    const request = { type: "command", room: ROOM, command: "prompt", args: { message: "check", cid: "try-this" } };
    const original = fs.openSync;
    const blockParent = () => t.mock.method(fs, "openSync", (target, flags, ...options) => {
      if (target === path.dirname(ledger) && flags === "r" && fs.existsSync(ledger)) {
        throw Object.assign(new Error("directory unavailable"), { code: "EIO" });
      }
      return original(target, flags, ...options);
    });
    let fault = phase === "reserve" ? blockParent() : null;
    client.send({ ...request, id: "first" });
    if (phase === "release") {
      const sent = await host.type("command");
      fault = blockParent();
      host.send({ type: "command_result", room: ROOM, id: sent.id, ok: false, code: "room_offline" });
    }
    const rejected = await client.type("ack", f => f.id === "first");
    assert.equal(rejected.code, phase === "reserve" ? "busy" : "room_offline");
    assert.equal(host.frames.filter(f => f.type === "command").length, phase === "reserve" ? 0 : 1);
    fault.mock.restore();
    client.send({ ...request, id: "again" });
    assert.equal((await client.wait(f => f.id === "again")).type, "command_accepted");
    const accepted = await host.type("command");
    host.send({ type: "command_result", room: ROOM, id: accepted.id, ok: true, data: { disposition: "queued" } });
    assert.equal((await client.type("ack", f => f.id === "again")).ok, true);
    client.send({ ...request, id: "repeat" });
    assert.equal((await client.wait(f => f.id === "repeat")).code, "result_unknown");
  });
}

for (const fault of ["late rejection", "release", "sync claim", "async claim"]) {
  test("SendLedger recovers only a proven unsent ID after a storage fault: " + fault, async t => {
    const { SendLedger } = require("../relay/sendLedger");
    const dir = tmpDir("pi-ledger-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "room.jsonl");
    const open = () => new SendLedger(file, 600000);
    const ledger = open();
    const now = Date.now();
    const fail = () => Object.assign(new Error("storage fault"), { code: "EIO" });
    const rejected = { ok: false, code: "room_offline" };
    assert.equal(ledger.claim("other", now).state, "reserved");
    const prior = fault.endsWith("claim") ? null : ledger.claim("retry", now + 1);
    if (fault === "late rejection") {
      const flush = t.mock.method(fs, "fsync", (fd, callback) => callback(fail()));
      assert.equal(await ledger.claim("unsaved", now + 2, true).ready, false);
      flush.mock.restore();
      prior.onResult(rejected);
    } else {
      // The replacement is already visible but its directory entry
      // has not been flushed. A subsequent read must verify all IDs.
      const original = fs.openSync;
      const parent = t.mock.method(fs, "openSync", (target, flags, ...options) => {
        if (target === dir && flags === "r") throw fail();
        return original(target, flags, ...options);
      });
      if (fault === "release") prior.onResult(rejected);
      if (fault === "sync claim") assert.equal(ledger.claim("retry", now + 1).state, "failed");
      if (fault === "async claim") assert.equal(await ledger.claim("retry", now + 1, true).ready, false);
      parent.mock.restore();
    }
    const saved = fs.readFileSync(ledger.file);
    fs.writeFileSync(ledger.file, "");
    assert.equal(ledger.claim("fresh", now + 3).state, "unknown", "an unrelated handoff is missing");
    assert.equal(fs.statSync(ledger.file).size, 0);
    fs.writeFileSync(ledger.file, saved);
    assert.equal(ledger.claim("fresh", now + 4).state, "reserved");
    const retry = ledger.claim("retry", now + 5, true);
    assert.equal(retry.state, "reserved");
    assert.equal(await retry.ready, true);
    prior?.onResult(rejected);
    const restored = open();
    for (const cid of ["other", "fresh", "retry"]) assert.equal(restored.claim(cid, now + 6).state, "duplicate");
  });
}

test("SendLedger retains deferred releases across failed async flush and syncs parent dir on every rename", async t => {
  const { SendLedger } = require("../relay/sendLedger");
  const dir = tmpDir("pi-ledger-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roomFile = path.join(dir, "room.jsonl");
  const ledger = new SendLedger(roomFile, 60 * 60 * 1000);
  const now = Date.now();

  // Track parent directory opens performed by syncParent().
  const origOpenSync = fs.openSync;
  const origFsync = fs.fsync;
  const origFsyncSync = fs.fsyncSync;
  let parentSyncs = 0;
  t.mock.method(fs, "openSync", (target, flags, mode) => {
    if (target === dir && flags === "r") parentSyncs++;
    return origOpenSync(target, flags, mode);
  });

  // 1. First sync claim creates the ledger and calls syncParent.
  const first = ledger.claim("cid-1", now, false);
  assert.equal(first.state, "reserved");
  assert.equal(parentSyncs, 1, "first rename must sync parent directory");

  // 2. Second sync claim replaces an existing ledger and must ALSO call syncParent.
  const second = ledger.claim("cid-2", now + 1, false);
  assert.equal(second.state, "reserved");
  assert.equal(parentSyncs, 2, "subsequent rename must also sync parent directory");

  // 3. Failed sync release retains claim in memory until recovery.
  const failSync = t.mock.method(fs, "fsyncSync", () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); });
  second.onResult({ ok: false, code: "bad_args" });
  assert.equal(ledger.current.has(ledger._digest("cid-2")), true, "sync release failure must not delete uncommitted claim from memory");
  failSync.mock.restore();
  // Recovery reloads ledger and compacts out the retained release for cid-2.
  const retrySecond = ledger.claim("cid-2", now + 2, false);
  assert.equal(retrySecond.state, "reserved", "retained release should apply on recovery so cid-2 can be reclaimed");

  // 4. Async flush failure must not drop a deferred release for an already-committed claim (cid-1).
  let releaseFsync;
  const asyncMock = t.mock.method(fs, "fsync", (fd, cb) => {
    releaseFsync = () => cb(Object.assign(new Error("EIO"), { code: "EIO" }));
  });
  const third = ledger.claim("cid-3", now + 3, true);
  assert.equal(third.state, "reserved");
  // While cid-3's async flush is in flight, cid-1 is explicitly rejected.
  first.onResult({ ok: false, code: "bad_args" });
  assert.equal(ledger.current.has(ledger._digest("cid-1")), true, "deferred release must keep claim in current until committed");
  assert.equal(typeof releaseFsync, "function");
  releaseFsync();
  assert.equal(await third.ready, false);
  asyncMock.mock.restore();
  // Restore real fsync for recovery compaction; cid-1's deferred release must still take effect.
  assert.equal(ledger.claim("cid-1", now + 4, false).state, "reserved", "deferred release must survive failed async flush");
  assert.equal(fs.existsSync(ledger.file), true);
  assert.equal(origFsyncSync !== undefined && origFsync !== undefined, true);
});

test("an unwatched reply needs no viewer encoding but its first viewer catches up to the complete draft", async t => {
  const relay = await boot({ persistTranscripts: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
  const host = await localRoom(relay);
  const viewer = await authedViewer(relay);
  t.after(() => { host.close(); viewer.close(); });
  const write = event => host.send({ type: "event", room: ROOM, event });
  const stringify = JSON.stringify;
  let encodes = 0;
  t.mock.method(JSON, "stringify", (value, ...args) => {
    if (value?.type === "message_update" && value.assistantMessageEvent?.delta === "fragment ") encodes++;
    return stringify(value, ...args);
  });
  host.send({ type: "state", room: ROOM, busy: true });
  write({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
  const fragment = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "fragment " } };
  for (let i = 0; i < 128; i++) write(fragment);
  const ready = new Promise(resolve => host.ws.once("pong", resolve));
  host.ws.ping("caught-up");
  await ready;
  assert.equal(encodes, 0);
  viewer.send({ type: "subscribe", room: ROOM });
  await viewer.type("snapshot");
  const start = await viewer.type("room_event", f => f.event?.type === "message_start");
  assert.equal(start.event.message.content[0].text, "fragment ".repeat(128));
  write(fragment);
  const update = await viewer.type("room_event", f => f.event?.type === "message_update");
  assert.equal(update.event.assistantMessageEvent.delta, "fragment ");
  assert.equal(encodes, 1);
});

test("metadata retries sync all newly created parent directories before publishing the first file", {
  skip: process.platform === "win32",
}, t => {
  const { writeMetadata } = require("../relay/metadata");
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "account", "settings", "profile.json");
  const parent = path.join(root, "account");
  const originalOpen = fs.openSync, originalSync = fs.fsyncSync, originalRename = fs.renameSync;
  const names = new Map();
  const events = [];
  let fault = parent;
  t.mock.method(fs, "openSync", (name, ...args) => {
    const fd = originalOpen(name, ...args);
    names.set(fd, name);
    return fd;
  });
  t.mock.method(fs, "fsyncSync", fd => {
    if (fs.fstatSync(fd).isDirectory()) {
      const dir = names.get(fd);
      events.push(dir);
      if (dir === fault) throw Object.assign(new Error("temporary failure"), { code: "EIO" });
    }
    return originalSync(fd);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) events.push("published");
    originalRename(from, to);
  });
  const save = () => writeMetadata(file, { v: 1, ready: true });
  assert.throws(save, { code: "EIO" });
  assert.equal(fs.existsSync(file), false);
  fault = root;
  assert.throws(save, { code: "EIO" });
  assert.equal(fs.existsSync(file), false);
  fault = null;
  save();
  assert.deepEqual(events, [parent, parent, root, root, "published", path.dirname(file)]);
  events.length = 0;
  save();
  assert.deepEqual(events, ["published", path.dirname(file)], "a healthy existing tree only needs its normal rename sync");
});

test("metadata decoding rejects invalid bytes before validation and preserves genuine replacement characters", t => {
  const { readMetadata } = require("../relay/metadata");
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "metadata.json");
  const doc = { v: 1, description: "� – 好" };
  const good = Buffer.from(JSON.stringify(doc));
  let checks = 0;
  const validate = () => { checks++; return true; };
  for (const sequence of [[0xff], [0xe2, 0x82], [0xed, 0xa0, 0x80]]) {
    const start = good.indexOf("�");
    const bytes = Buffer.concat([good.subarray(0, start), Buffer.from(sequence), good.subarray(start + 3)]);
    fs.writeFileSync(file, bytes);
    assert.equal(readMetadata(file, validate, true), undefined);
    assert.ok(fs.readFileSync(file).equals(bytes));
  }
  assert.equal(checks, 0);
  fs.writeFileSync(file, good);
  assert.deepEqual(readMetadata(file, validate), doc);
  assert.equal(checks, 1);
});

test("a missing dependency during validation cannot turn an existing metadata file into an absent one", t => {
  const { readMetadata, writeMetadata } = require("../relay/metadata");
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "saved.json");
  assert.equal(readMetadata(file, () => true), null);
  writeMetadata(file, { v: 1, saved: true });
  const original = fs.readFileSync(file);
  assert.throws(() => writeMetadata(file, { toJSON: () => undefined }), /serialize metadata/);
  assert.equal(readMetadata(file, () => { throw Object.assign(new Error("lookup"), { code: "ENOENT" }); }, true), undefined);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(readMetadata(file, () => true), { v: 1, saved: true });
});

test("a conflicting metadata replacement cleans up its own staging file and leaves the old table intact", t => {
  const { writeMetadata } = require("../relay/metadata");
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "saved.json");
  writeMetadata(file, { v: 1, old: true });
  const fail = () => { throw Object.assign(new Error("changed"), { code: "EEXIST" }); };
  assert.throws(() => writeMetadata(file, { v: 1, next: true }, { verifyCurrent: fail }), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(root), ["saved.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { v: 1, old: true });
  // A collision during exclusive creation belongs to another writer.
  const write = fs.writeFileSync;
  let other;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    other = path;
    write(path, "unrelated");
    return write(path, ...args);
  });
  assert.throws(() => writeMetadata(file, { v: 1, next: true }), { code: "EEXIST" });
  mock.mock.restore();
  assert.equal(fs.readFileSync(other, "utf8"), "unrelated");
});

for (const change of ["moved", "replaced"]) {
  test("profile ownership is not rebound when the marker is " + change + " during startup", t => {
    const { personalDataDir } = require("../relay/personalData");
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, ".pi-remote-profile.json"), saved = path.join(dir, "saved");
    const original = JSON.stringify({ v: 1, owner: "a".repeat(64) });
    const incoming = JSON.stringify({ v: 1, owner: "b".repeat(64) });
    fs.writeFileSync(source, original);
    const read = fs.readFileSync;
    let moved = false;
    const hook = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (source === file && !moved) {
        moved = true;
        fs.renameSync(source, saved);
        if (change === "replaced") fs.writeFileSync(source, incoming);
      }
      return read(file, ...args);
    });
    const result = () => personalDataDir({ dataDir: dir, accountId: "home" }, { accountIds: () => ["home"] });
    assert.throws(result, /transcript directory owner/);
    hook.mock.restore();
    assert.equal(fs.readFileSync(saved, "utf8"), original);
    if (change === "moved") assert.equal(fs.existsSync(source), false);
    else assert.equal(fs.readFileSync(source, "utf8"), incoming);
    assert.equal(fs.existsSync(path.join(dir, ".profiles")), false);
  });
}

test("a profile marker arriving during the first write is preserved and can be read on retry", t => {
  const { personalDataDir } = require("../relay/personalData");
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".pi-remote-profile.json");
  const earlier = JSON.stringify({ v: 1, owner: "a".repeat(64) });
  const write = fs.writeFileSync;
  const arriving = t.mock.method(fs, "writeFileSync", (target, ...args) => {
    write(target, ...args);
    if (typeof target === "string" && target.startsWith(file + ".")) write(file, earlier);
  });
  const open = () => personalDataDir({ dataDir: dir, accountId: "my-profile" }, { accountIds: () => [] });
  assert.throws(open, /owner|changed/);
  arriving.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), [".pi-remote-profile.json"]);
  assert.equal(fs.readFileSync(file, "utf8"), earlier);
  assert.notEqual(open(), dir);
  assert.equal(fs.readFileSync(file, "utf8"), earlier);
});

for (const mode of ["synchronous", "asynchronous", "compaction"]) {
  test("SendLedger checks the installed snapshot after replacement during " + mode + " writes", async t => {
    const { SendLedger } = require("../relay/sendLedger");
    const dir = tmpDir("pi-ledger-install-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const open = () => new SendLedger(path.join(dir, "room.json"), 600000);
    const active = open();
    const now = Date.now();
    assert.equal(active.claim("original", now).state, "reserved");
    const stable = fs.readFileSync(active.file);
    if (mode === "compaction") fs.appendFileSync(active.file, "[");
    const rename = fs.renameSync;
    const conflict = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to !== active.file) return;
      // A sync client publishes its own complete copy in the same directory.
      const saved = path.join(dir, "restored");
      fs.writeFileSync(saved, stable);
      rename(saved, active.file);
    });
    const claim = active.claim("never-forwarded", now + 1, mode === "asynchronous");
    if (mode === "asynchronous") assert.equal(await claim.ready, false);
    else assert.equal(claim.state, mode === "compaction" ? "unknown" : "failed");
    conflict.mock.restore();
    assert.deepEqual(fs.readFileSync(active.file), stable);
    assert.equal(active.claim("original", now + 2).state, "duplicate");
    assert.equal(active.claim("never-forwarded", now + 3).state, "reserved");
    assert.equal(open().claim("never-forwarded", now + 4).state, "duplicate");
    assert.equal(fs.readdirSync(dir).length, 1);
  });
}

test("SendLedger appends a burst without re-encoding settled rows and rechecks them after replacement", async t => {
  const { SendLedger } = require("../relay/sendLedger");
  const dir = tmpDir("pi-ledger-append-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => new SendLedger(path.join(dir, "room.json"), 600000);
  const ledger = open();
  const now = Date.now();
  const known = Array.from({ length: 200 }, (_, i) => [ledger._digest("prior-" + i), now - i]);
  fs.writeFileSync(ledger.file, known.map(row => JSON.stringify(row) + "\n").join(""));
  const first = ledger.claim("queued", now);
  assert.equal(first.state, "reserved");
  let encodedAgain = 0;
  const native = JSON.stringify;
  const track = t.mock.method(JSON, "stringify", (value, ...rest) => {
    if (Array.isArray(value) && value.length === 2 && value[0] === known[0][0]) encodedAgain++;
    return native(value, ...rest);
  });
  for (let i = 1; i <= 20; i++) {
    const next = ledger.claim("next-" + i, now + i, i % 2 === 0);
    assert.equal(next.state, "reserved");
    if (next.ready) assert.ok(await next.ready);
  }
  track.mock.restore();
  assert.equal(encodedAgain, 0);
  const outside = open();
  assert.equal(outside.claim("also-saved", now + 30).state, "reserved");
  assert.equal(ledger.claim("after-restore", now + 40).state, "reserved");
  first.onResult({ ok: false, code: "rejected" });
  assert.equal(ledger.claim("after-release", now + 50).state, "reserved");
  const resumed = open();
  for (const cid of ["prior-0", "prior-199", "next-1", "next-20", "also-saved", "after-restore", "after-release"]) {
    assert.equal(resumed.claim(cid, now + 60).state, "duplicate", cid);
  }
  assert.equal(resumed.claim("queued", now + 60).state, "reserved");
});

test("SendLedger writes a single row on ID reuse and drops expired rows after a sweep", async t => {
  const { SendLedger } = require("../relay/sendLedger");
  const dir = tmpDir("pi-ledger-reuse-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = new SendLedger(path.join(dir, "room.json"), 600000);
  const now = Date.now();
  const old = ledger.claim("repeat", now);
  for (let i = 0; i < 120; i++) assert.equal(ledger.claim("old-" + i, now + 1).state, "reserved");
  const fresh = ledger.claim("repeat", now + 600000, true);
  assert.equal(await fresh.ready, true);
  old.onResult({ ok: false, code: "offline" });
  const rows = () => fs.readFileSync(ledger.file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(rows().length, 121);
  assert.equal(rows().filter(([id]) => id === ledger._digest("repeat")).length, 1);
  ledger.sweep(now + 600001);
  assert.equal(ledger.claim("next", now + 600002).state, "reserved");
  assert.deepEqual(rows(), [[ledger._digest("repeat"), now + 600000], [ledger._digest("next"), now + 600002]]);
});
