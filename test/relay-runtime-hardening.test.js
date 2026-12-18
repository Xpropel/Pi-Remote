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
const { ARCHIVE_MAX_SESSIONS, storeSessionArchive, broadcastSessionArchive } = require("../relay/sessionArchive.js");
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
    allowLegacyLocal: true,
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
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, client: { kind: "extension", version: "4.0.0", platform: "macos" } });
  const auth = await c.type("auth_result", (f) => f.ok === true);
  assert.equal(auth.ok, true);
  return c;
}

async function localRoom(relay, roomId = ROOM) {
  const c = await authedLocal(relay);
  c.send({ type: "room_register", room: { id: roomId, label: roomId, cwd: "/tmp", epoch: 1, instance: "inst-" + roomId } });
  await c.type("room_registered");
  return c;
}

async function authedViewer(relay) {
  const v = await wsClient(relay.viewerPort);
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 4, caps: ["err.v4", "session.purge"] });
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
    _state: { caps: new Set(["session.purge"]) },
    send(data) { frames.push(JSON.parse(data)); },
  };
  const room = { id, online: false, viewers: new Set([viewer]) };
  const rooms = {
    viewers: new Set([viewer]),
    map: new Map([[id, room]]),
    peek(rid) { return this.map.get(rid) || null; },
    broadcastRoomList() { this.listBroadcasts = (this.listBroadcasts || 0) + 1; },
  };
  const archive = new Map([[id, { id }]]);
  const store = {
    _file(rid) { return path.join(dir, rid + ".jsonl"); },
    drop(rid) {
      if (typeof drop === "function") return drop(rid);
      fs.unlinkSync(path.join(dir, rid + ".jsonl"));
    },
  };
  const indexCalls = [];
  const index = { forgetSession(accountId, deviceId, sid) { indexCalls.push([accountId, deviceId, sid]); return true; } };
  const devices = new Map([["dev-1", { archives: archive }]]);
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
    assert.ok(h.frames.some((f) => f.type === "session_removed" && f.ids.includes(h.id)), "broadcasts session_removed");
    assert.ok(h.frames.some((f) => f.type === "room_offline"), "marks room offline for viewers first");
    assert.equal(h.rooms.listBroadcasts, 1);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

/* ---------------- relay mid-16: viewer disconnect keeps keyless in-flight onResult ---------------- */

test("relay mid-16: keyless in-flight command still invokes onResult after viewer disconnects", async (t) => {
  const relay = await boot();
  const dir = relay.cfg.dataDir;
  t.after(async () => {
    try { await relay.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const c = await localRoom(relay);
  const v = await authedViewer(relay);
  t.after(() => { try { c.close(); } catch {} });
  const target = "sess-deleted-while-offline";
  relay.store.seedOrMerge(target, [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }]);
  relay.store.flushAll();
  const file = relay.store._file(target);
  assert.equal(fs.existsSync(file), true, "transcript written to disk");

  v.send({
    type: "command", id: "del-offline", room: ROOM, command: "delete_session",
    args: { sessionPath: `/tmp/1700000000000_${target}.jsonl` },
  });
  const fwd = await c.type("command", (f) => f.command === "delete_session");
  assert.deepEqual(fwd.args, { sessionPath: `/tmp/1700000000000_${target}.jsonl` });

  // Viewer disconnects before result returns (intentionally no dedupeKey)
  v.close();
  await until(() => relay.rooms.viewers.size === 0, "viewer removed from room");
  c.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "deleted" } });
  await until(() => !fs.existsSync(file), "server copy cleaned up after delete", 4000);
  assert.equal(relay.store.exists(target), false, "session removed from store");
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
  v.send({ type: "command", id: "q2", room: ROOM, command: "get_sessions", args: {}, dedupeKey: "same" });
  const f2 = await c.type("command", (f) => f.command === "get_sessions");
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
  for (let i = 0; i <= ARCHIVE_MAX_SESSIONS; i++) {
    storeSessionArchive(dev, { id: "s" + i, messages: [] });
  }
  assert.equal(dev.archives.size, ARCHIVE_MAX_SESSIONS);
  assert.equal(dev.archives.has("s0"), false, "oldest entry evicted");
  assert.equal(dev.archives.has("s" + ARCHIVE_MAX_SESSIONS), true);
  // Re-push s1 -> becomes most recent; next insert evicts s2 instead
  storeSessionArchive(dev, { id: "s1", messages: [] });
  storeSessionArchive(dev, { id: "s-new", messages: [] });
  assert.equal(dev.archives.has("s1"), true, "refreshed entry is not evicted first");
  assert.equal(dev.archives.has("s2"), false);
});

test("relay mid-6: live archive broadcast sanitizes extra fields and drops payloads over 200KB", () => {
  const frames = [];
  const viewer = { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)); } };
  const rooms = { viewers: new Set([viewer]) };
  const raw = {
    id: "s1",
    internalSecret: "do not broadcast",
    messages: [{ id: "m1", role: "user", text: "hi", secret: "x" }],
  };
  assert.equal(broadcastSessionArchive(rooms, "dev-1", raw, {}), true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].session.id, "s1");
  assert.equal(frames[0].session.internalSecret, undefined, "extra fields stripped");
  assert.deepEqual(frames[0].session.messages, [{ id: "m1", role: "user", text: "hi" }]);

  const huge = {
    id: "s2",
    messages: Array.from({ length: 30 }, (_, i) => ({ id: "m" + i, role: "user", text: "x".repeat(8000) })),
  };
  assert.equal(broadcastSessionArchive(rooms, "dev-1", huge, {}), false, "archives over 200KB are not broadcast");
  assert.equal(frames.length, 1);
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
        allowLegacyLocal: true,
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
    assert.equal(cfg.allowLegacyLocal, false);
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

test("relay mid-14: index compaction failure only warns; append succeeds and temp file is cleaned up", async () => {
  const dir = tmpDir("pi-index-compact-");
  const realWarn = console.warn;
  const warnings = [];
  try {
    const index = new AccountIndex(dir);
    const file = index._sessionsFile("admin", "dev");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [];
    for (let i = 0; i < 300; i++) {
      rows.push(JSON.stringify({ kind: "session", id: "s" + i, name: "x".repeat(900), updatedAt: 1 }));
    }
    fs.writeFileSync(file, rows.join("\n") + "\n");
    assert.ok(fs.statSync(file).size >= 256 * 1024, "file exceeds compaction threshold");

    // Force temp file write failure via dangling symlink (fails even as root)
    const tmp = file + ".tmp";
    fs.symlinkSync(path.join(dir, "no-such-dir", "target"), tmp);
    console.warn = (...a) => warnings.push(a.join(" "));

    const res = index.applyManifest("admin", "dev", {
      sessions: [{ id: "new", name: "New session", updatedAt: Date.now() }],
      updatedAt: Date.now(),
    });
    assert.equal(res.ok, true, "row is already appended; must not return write_failed");
    assert.equal(res.reason, undefined);
    // Rewrite is deferred past the write path: yield one event loop tick before asserting
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(warnings.join("\n"), /index compaction failed/);
    assert.equal(fs.existsSync(tmp), false, "temp file cleaned up");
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
    generatedAt: Date.now(),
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
      peaks: { tokens: { date: day, value: 10 }, messages: { date: day, value: 2 } },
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
