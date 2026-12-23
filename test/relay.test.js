"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const WebSocket = require("ws");
const { startRelay, commandTimeoutMs } = require("../relay/server.js");
const { hashOf } = require("../relay/store.js");
const { sendCachedTools, sendCachedToolEnds, sendCachedTaskList, sendCachedAgentState, sendCachedRemoteQueue, sendCachedDialogs, DROPPABLE_LOCAL_EVENTS } = require("../relay/rooms.js");
const { MIN_TOKEN_LENGTH, DEFAULT_CONFIG, usableToken, positiveInt, sanitizeNumericConfig } = require("../relay/config.js");
const { PAIR_CODES_MAX } = require("../relay/pairing.js");
const { DEVICE_COMMANDS, READONLY_DEVICE_COMMANDS } = require("../relay/commands");
const PROTOCOL = require("../relay/protocol.json");

const ROOM = "room-test-1";
// Production requires tokens of at least 16 characters; test fixtures follow the same length so weak-token cases are distinct.
const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const ADMIN_TOKEN = "test-admin-token-4d9c2e";

/** err.v4: failure frames must use a code in the table, retryable must match the table (omitted when false), and error/message stays present. */
function assertCoded(frame, code) {
  assert.equal(frame.code, code, JSON.stringify(frame));
  const def = PROTOCOL.errors[code];
  assert.ok(def, "code missing from table: " + code);
  assert.equal(frame.retryable === true, def.retryable, code + " retryable does not match table");
  if (!def.retryable) assert.equal("retryable" in frame, false, code);
  assert.equal(typeof (frame.message ?? frame.error), "string", code + " missing message");
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-relay-"));
}

function boot(dataDir = tmpDir(), overrides = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir,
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

/** Receiving client: wait(pred) returns the first unconsumed frame matching pred (including already arrived frames).
 *  options are passed through to ws (source rate-limit tests spoof sources with X-Forwarded-For). */
function client(port, options) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, options);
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

async function local(relay, opts = {}) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: opts.epoch || 1, instance: opts.instance || "inst-a" } });
  const reg = await c.type("room_registered");
  return { c, reg };
}

async function viewer(relay, source, opts = {}) {
  const v = client(relay.viewerPort, source ? { headers: { "x-forwarded-for": source } } : undefined);
  await v.opened;
  const hello = { type: "auth", role: "viewer", token: VIEWER_TOKEN };
  // opts.caps simulates handshake capabilities of the new UI (e.g. dialog.respond); omitted = legacy client without cap gating.
  if (Array.isArray(opts.caps)) hello.caps = opts.caps;
  v.send(hello);
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  return { v, auth };
}

const user = (text, ts) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const asst = (text, ts) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ts, stopReason: "stop" });

test("register returns storage anchor; viewer auth_result includes boot", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c, reg } = await local(relay);
  t.after(() => c.close());
  assert.equal(reg.room, ROOM);
  assert.equal(reg.msgCount, 0);
  assert.equal(reg.seq, 0);
  assert.equal(reg.rev, null, "new room with no records has no storage generation yet");
  const { v, auth } = await viewer(relay);
  t.after(() => v.close());
  assert.match(auth.boot, /^[0-9a-f]{12}$/);
  assert.ok(auth.rooms.some((r) => r.id === ROOM && r.online));
});

test("persisted events carry seq/rev, streaming events do not; resubscribe with since sends delta only", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  const first = await v.type("snapshot");
  assert.equal(first.messages.length, 0);

  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("a", 1) } });
  c.send({ type: "event", room: ROOM, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: asst("b", 2) } });
  const e1 = await v.type("room_event", (f) => f.event.type === "message_end");
  const upd = await v.type("room_event", (f) => f.event.type === "message_update");
  const e2 = await v.type("room_event", (f) => f.event.type === "message_end");
  assert.equal(e1.seq, 1);
  assert.equal(e2.seq, 2);
  assert.equal(typeof e1.rev, "string");
  assert.equal(upd.seq, undefined);
  assert.equal(upd.rev, undefined);

  // Reconnect: {rev, seq:1} returns only message 2.
  const { v: v2 } = await viewer(relay);
  t.after(() => v2.close());
  v2.send({ type: "subscribe", room: ROOM, since: { rev: e1.rev, seq: 1 } });
  const delta = await v2.type("snapshot");
  assert.equal(delta.delta, true);
  assert.equal(delta.baseSeq, 1);
  assert.equal(delta.seq, 2);
  assert.deepEqual(delta.messages.map((m) => m.content[0].text), ["b"]);

  // Mismatched rev: full snapshot.
  const { v: v3 } = await viewer(relay);
  t.after(() => v3.close());
  v3.send({ type: "subscribe", room: ROOM, since: { rev: "stale", seq: 1 } });
  const full = await v3.type("snapshot");
  assert.equal(full.delta, undefined);
  assert.equal(full.messages.length, 2);
});

test("extension append snapshot: broadcasts delta when anchor matches, requests snapshot_request on mismatch", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "snapshot", room: ROOM, messages: [user("u1", 1), asst("a1", 2)] });
  const seeded = await v.type("snapshot");
  assert.equal(seeded.messages.length, 2);

  c.send({ type: "snapshot", room: ROOM, mode: "append", base: { count: 2, hash: hashOf(asst("a1", 2)) }, messages: [user("u2", 3)] });
  const delta = await v.type("snapshot");
  assert.equal(delta.delta, true);
  assert.equal(delta.baseSeq, seeded.seq);
  assert.deepEqual(delta.messages.map((m) => m.content[0].text), ["u2"]);

  c.send({ type: "snapshot", room: ROOM, mode: "append", base: { count: 3, hash: "bogus" }, messages: [user("u3", 4)] });
  const req = await c.type("snapshot_request");
  assert.equal(req.room, ROOM);
});

test("room_registered includes tailHashes of recent messages", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("a", 1) } });
  c.send({ type: "event", room: ROOM, event: { type: "remote_message", text: "echo" } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: asst("b", 2) } });
  c.send({ type: "sync", room: ROOM });
  const reg = await c.type("room_registered", (f) => f.msgCount === 2);
  assert.deepEqual(reg.tailHashes, [hashOf(user("a", 1)), hashOf(asst("b", 2))]);
});

test("dedupe eviction does not drop in-flight commands", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  const inflight = {
    wireId: "inflight",
    room: { id: ROOM },
    command: "bash",
    local: c.ws,
    waiters: [{ ws: {}, origId: "x", timer: setTimeout(() => {}, 60000) }],
    done: false,
    result: null,
    at: Date.now() - 1000,
    key: ROOM + "|inflight",
  };
  t.after(() => clearTimeout(inflight.waiters[0].timer));
  relay.rooms.dedupe.set(inflight.key, inflight);
  relay.rooms.commandWaiters.set(inflight.wireId, inflight);
  for (let i = 0; i < 2000; i++) {
    relay.rooms.dedupe.set(ROOM + "|old" + i, {
      wireId: "old" + i,
      waiters: [],
      done: true,
      at: Date.now(),
      key: ROOM + "|old" + i,
      result: { ok: true, data: null },
    });
  }
  v.send({ type: "command", id: "q-cap", room: ROOM, command: "get_state", args: {}, dedupeKey: "fresh" });
  await v.type("command_accepted", (f) => f.id === "q-cap");
  assert.equal(relay.rooms.dedupe.has(inflight.key), true);
  assert.equal(relay.rooms.commandWaiters.get("inflight"), inflight);
  assert.equal(inflight.waiters.length, 1);
  assert.ok(inflight.waiters[0].timer);
  assert.equal(relay.rooms.dedupe.has(ROOM + "|old0"), false);
});

test("command: replies command_accepted(timeoutMs) first; resending same dedupeKey executes once and replays result", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  v.send({ type: "command", id: "q1", room: ROOM, command: "get_state", args: {}, dedupeKey: "k1" });
  const accepted = await v.type("command_accepted", (f) => f.id === "q1");
  assert.equal(accepted.timeoutMs, commandTimeoutMs("get_state", {}));
  const forwarded = await c.type("command");
  assert.equal(forwarded.command, "get_state");
  assert.equal(forwarded.timeoutMs, accepted.timeoutMs);

  // Resent before completion: coalesces onto the in-flight request instead of forwarding again.
  v.send({ type: "command", id: "q2", room: ROOM, command: "get_state", args: {}, dedupeKey: "k1" });
  const merged = await v.type("command_accepted", (f) => f.id === "q2");
  assert.equal(merged.dedup, true);

  c.send({ type: "command_result", room: ROOM, id: forwarded.id, ok: true, data: { n: 1 } });
  const ack1 = await v.type("ack", (f) => f.id === "q1");
  const ack2 = await v.type("ack", (f) => f.id === "q2");
  assert.deepEqual(ack1.data, { n: 1 });
  assert.deepEqual(ack2.data, { n: 1 });

  // Resent after completion: replays directly.
  v.send({ type: "command", id: "q3", room: ROOM, command: "get_state", args: {}, dedupeKey: "k1" });
  const ack3 = await v.type("ack", (f) => f.id === "q3");
  assert.equal(ack3.dedup, true);
  assert.deepEqual(ack3.data, { n: 1 });
  assert.equal(c.frames.filter((f) => f.type === "command").length, 1, "host receives command only once");
});

test("host disconnect: fails in-flight commands immediately instead of waiting for timeout", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "command", id: "q1", room: ROOM, command: "compact", args: {} });
  await v.type("command_accepted", (f) => f.id === "q1");
  await c.type("command");
  c.close();
  const ack = await v.type("ack", (f) => f.id === "q1");
  assert.equal(ack.ok, false);
  assert.match(ack.error, /closed/);
  assertCoded(ack, "result_unknown");
});

test("get_file / get_host_diag: allowlisted device commands, forwarded by room verbatim; get_file uses slow read timeout", async (t) => {
  // Allowlist and timeout table are the only relay places registering these two commands.
  assert.ok(DEVICE_COMMANDS.has("get_file"), "get_file should allow device-level calls");
  assert.ok(DEVICE_COMMANDS.has("get_host_diag"), "get_host_diag should allow device-level calls");
  assert.equal(commandTimeoutMs("get_file", {}), 30000);
  assert.equal(commandTimeoutMs("get_host_diag", {}), 15000);

  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  // get_file: read-only, uncached, forwards args and returns result verbatim.
  v.send({ type: "command", id: "f1", room: ROOM, command: "get_file", args: { path: "docs/a.md" } });
  const accepted = await v.type("command_accepted", (f) => f.id === "f1");
  assert.equal(accepted.timeoutMs, 30000);
  const fileFwd = await c.type("command", (f) => f.command === "get_file");
  assert.equal(fileFwd.room, ROOM);
  assert.deepEqual(fileFwd.args, { path: "docs/a.md" });
  const fileData = { name: "a.md", mimeType: "text/markdown", size: 6, encoding: "utf8", data: "# hi\n", truncated: false };
  c.send({ type: "command_result", room: ROOM, id: fileFwd.id, ok: true, data: fileData });
  const fileAck = await v.type("ack", (f) => f.id === "f1");
  assert.equal(fileAck.ok, true);
  assert.deepEqual(fileAck.data, fileData);

  // get_host_diag: no args, forwarded verbatim.
  v.send({ type: "command", id: "d1", room: ROOM, command: "get_host_diag", args: {} });
  const diagAccepted = await v.type("command_accepted", (f) => f.id === "d1");
  assert.equal(diagAccepted.timeoutMs, 15000);
  const diagFwd = await c.type("command", (f) => f.command === "get_host_diag");
  assert.equal(diagFwd.room, ROOM);
  const diagData = { piVersion: "1.3.0", nodeVersion: "v22.18.0", platform: "macos", arch: "arm64", extensionVersion: "4.0.0", attach: { active: false }, recentErrors: [], logTail: [] };
  c.send({ type: "command_result", room: ROOM, id: diagFwd.id, ok: true, data: diagData });
  const diagAck = await v.type("ack", (f) => f.id === "d1");
  assert.equal(diagAck.ok, true);
  assert.deepEqual(diagAck.data, diagData);

  // Failures also preserve protocol code and message verbatim (relay does not rewrite text).
  v.send({ type: "command", id: "f2", room: ROOM, command: "get_file", args: { path: "../etc/passwd" } });
  await v.type("command_accepted", (f) => f.id === "f2");
  const deniedFwd = await c.type("command", (f) => f.command === "get_file" && f.id !== fileFwd.id);
  c.send({ type: "command_result", room: ROOM, id: deniedFwd.id, ok: false, error: "Path out of bounds: only files inside the current session directory can be read", code: "cwd_not_allowed" });
  const deniedAck = await v.type("ack", (f) => f.id === "f2");
  assert.equal(deniedAck.ok, false);
  assertCoded(deniedAck, "cwd_not_allowed");
});

test("B-4 read-only device commands: reach device directly without an active session; non-readonly still blocked by activeRoom", async (t) => {
  // Allowlist is a security boundary: read-only exemption must be a subset of DEVICE_COMMANDS.
  for (const cmd of ["get_file", "get_image", "get_host_diag"]) {
    assert.ok(READONLY_DEVICE_COMMANDS.has(cmd), cmd + " should be in read-only device commands");
    assert.ok(DEVICE_COMMANDS.has(cmd), cmd + " must remain in DEVICE_COMMANDS allowlist");
  }
  assert.equal(commandTimeoutMs("get_image", {}), 30000, "get_image uses the same slow read timeout as get_file");

  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-readonly";
  const win = client(relay.localPort);
  t.after(() => win.close());
  await win.opened;
  win.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await win.type("auth_result");
  win.send({
    type: "device_register",
    device: { id: DEV, name: "Mac", platform: "macos", projects: ["/tmp"], windowExpiresAt: Date.now() + 3600_000 },
  });
  await win.type("room_list");
  // Key precondition: device is online, with no rooms (activeRoomId = null).
  const { v } = await viewer(relay);
  t.after(() => v.close());

  // get_host_diag: reaches device directly instead of failing with device_no_active_session.
  v.send({ type: "command", id: "d1", deviceId: DEV, command: "get_host_diag", args: {} });
  const diagAccepted = await v.type("command_accepted", (f) => f.id === "d1");
  assert.equal(diagAccepted.deviceId, DEV);
  assert.equal("room" in diagAccepted, false, "sessionless device command omits room");
  const diagFwd = await win.type("command", (f) => f.command === "get_host_diag");
  assert.equal("room" in diagFwd, false, "forwarded frame omits room so extension runs at device scope");
  win.send({ type: "command_result", id: diagFwd.id, ok: true, data: { platform: "macos", recentErrors: [] } });
  const diagAck = await v.type("ack", (f) => f.id === "d1");
  assert.equal(diagAck.ok, true);
  assert.deepEqual(diagAck.data, { platform: "macos", recentErrors: [] });

  // get_file / get_image: also sessionless direct forwarding.
  v.send({ type: "command", id: "f1", deviceId: DEV, command: "get_file", args: { path: "a.md" } });
  await v.type("command_accepted", (f) => f.id === "f1");
  const fileFwd = await win.type("command", (f) => f.command === "get_file");
  assert.deepEqual(fileFwd.args, { path: "a.md" });
  win.send({ type: "command_result", id: fileFwd.id, ok: true, data: { encoding: "utf8", data: "hi" } });
  assert.equal((await v.type("ack", (f) => f.id === "f1")).ok, true);

  v.send({ type: "command", id: "i1", deviceId: DEV, command: "get_image", args: { entryId: "e1", blockIndex: 2 } });
  await v.type("command_accepted", (f) => f.id === "i1");
  const imageFwd = await win.type("command", (f) => f.command === "get_image");
  assert.equal(imageFwd.timeoutMs, 30000);
  assert.deepEqual(imageFwd.args, { entryId: "e1", blockIndex: 2 });
  win.send({ type: "command_result", id: imageFwd.id, ok: true, data: { entryId: "e1", blockIndex: 2, mimeType: "image/png", data: "AAAA", compressed: false } });
  const imageAck = await v.type("ack", (f) => f.id === "i1");
  assert.equal(imageAck.ok, true);
  assert.equal(imageAck.data.blockIndex, 2);

  // Non-readonly device commands still require an active session.
  v.send({ type: "command", id: "s1", deviceId: DEV, command: "switch_session", args: { sessionId: "x" } });
  const denied = await v.type("ack", (f) => f.id === "s1");
  assert.equal(denied.ok, false);
  assertCoded(denied, "device_no_active_session");
});

test("B-7 abrupt host disconnect: cached queue/task replay carries timestamp, disconnect synthesizes prompt close and clears caches", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "event", room: ROOM, event: { type: "queue_update", steering: [{ text: "steer" }], followUp: [] } });
  c.send({ type: "event", room: ROOM, event: { type: "remote_queue_state", rev: 4, items: [{ id: "rq_1", segment: "steer", source: "web", text: "x", images: [], status: "pending", at: 1 }] } });
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks: [{ id: "t1", content: "do", status: "pending" }], source: "todo", at: 123 } });
  c.send({ type: "event", room: ROOM, event: { type: "ui_prompt_start", reason: "select", kind: "confirm", title: "Waiting for host confirmation" } });
  await v.type("room_event", (f) => f.event.type === "queue_update");
  await v.type("room_event", (f) => f.event.type === "remote_queue_state");
  await v.type("room_event", (f) => f.event.type === "task_list_state");
  await v.type("room_event", (f) => f.event.type === "ui_prompt_start");

  // Replayed caches must carry timestamps while the room is online.
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const cachedQueue = await mid.type("room_event", (f) => f.event.type === "queue_update");
  const cachedRemote = await mid.type("room_event", (f) => f.event.type === "remote_queue_state");
  const cachedTask = await mid.type("room_event", (f) => f.event.type === "task_list_state");
  assert.equal(typeof cachedQueue.event.at, "number", "cached queue includes at");
  assert.equal(typeof cachedRemote.event.at, "number", "cached remote_queue_state includes at");
  assert.equal(cachedTask.event.at, 123);

  const seqBefore = relay.store.info(ROOM).seq;
  c.close();
  const offline = await v.type("room_offline");
  const beforeOffline = v.frames.filter((f, i) => i < v.frames.indexOf(offline) && f.type === "room_event");
  const emptyQueue = beforeOffline.find((f) => f.event.type === "queue_update" && f.event.steering.length === 0);
  const emptyRemote = beforeOffline.find((f) => f.event.type === "remote_queue_state" && f.event.items.length === 0);
  const emptyTask = beforeOffline.find((f) => f.event.type === "task_list_state" && f.event.tasks.length === 0);
  const promptEnd = beforeOffline.find((f) => f.event.type === "ui_prompt_end");
  assert.ok(emptyQueue, "empty queue_update emitted before room_offline");
  assert.ok(emptyRemote, "empty remote_queue_state emitted before room_offline");
  assert.equal(emptyRemote.event.rev, 0);
  assert.ok(emptyTask, "empty task_list_state emitted before room_offline");
  assert.ok(promptEnd, "cached uiPrompt is closed synthetically");
  assert.equal(relay.store.info(ROOM).seq, seqBefore, "synthetic frames are not stored");

  // Late viewers must not receive stale queue, task list, or prompt state.
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  await new Promise((resolve) => setTimeout(resolve, 30));
  const staleTypes = new Set(["queue_update", "remote_queue_state", "task_list_state", "ui_prompt_start"]);
  assert.equal(
    late.frames.some((f) => f.type === "room_event" && staleTypes.has(f.event && f.event.type)),
    false,
    "offline room does not replay stale state",
  );
});

test("O1 dialog observation: multi-slot cache replay, close removes slot, host disconnect closes each slot synthetically, ext_status replay", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-1", kind: "select", title: "Pick one", options: ["A", "B"], startedAt: 111 } });
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-2", kind: "confirm", title: "Confirm?", message: "Body", timeout: 60000, startedAt: 222 } });
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: { branch: "main" }, widgets: [{ key: "w", lines: ["line"] }], title: null, working: null, tap: { state: "ok" }, at: 5 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-1");
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-2");
  await v.type("room_event", (f) => f.event.type === "ext_status");

  // Late subscribe: replays both open dialogs slot-by-slot (preserving startedAt) and full ext_status.
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const cached1 = await mid.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-1");
  const cached2 = await mid.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-2");
  const cachedStatus = await mid.type("room_event", (f) => f.event.type === "ext_status");
  assert.equal(cached1.event.startedAt, 111, "replay preserves original startedAt");
  assert.deepEqual(cached1.event.options, ["A", "B"]);
  assert.equal(cached2.event.startedAt, 222);
  assert.equal(cached2.event.timeout, 60000);
  assert.equal(cachedStatus.event.statuses.branch, "main");
  assert.equal(cachedStatus.event.tap.state, "ok");

  // dialog_close removes that slot: later viewers only receive remaining dialogs.
  c.send({ type: "event", room: ROOM, event: { type: "dialog_close", dialogId: "dlg-1", outcome: "resolved" } });
  await v.type("room_event", (f) => f.event.type === "dialog_close" && f.event.dialogId === "dlg-1");
  const { v: mid2 } = await viewer(relay);
  t.after(() => mid2.close());
  mid2.send({ type: "subscribe", room: ROOM });
  await mid2.type("snapshot");
  await mid2.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-2");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    mid2.frames.some((f) => f.type === "room_event" && f.event.type === "dialog_open" && f.event.dialogId === "dlg-1"),
    false,
    "closed dialog is no longer replayed",
  );

  // Host disconnect: remaining slots receive synthetic dialog_close(gone), never persisted.
  const seqBefore = relay.store.info(ROOM).seq;
  c.close();
  const offline = await v.type("room_offline");
  const beforeOffline = v.frames.filter((f, i) => i < v.frames.indexOf(offline) && f.type === "room_event");
  const gone = beforeOffline.find((f) => f.event.type === "dialog_close" && f.event.dialogId === "dlg-2");
  assert.ok(gone, "synthesizes close for dlg-2 before room_offline");
  assert.equal(gone.event.outcome, "gone");
  assert.equal(relay.store.info(ROOM).seq, seqBefore, "synthetic frames are not stored");

  // Offline room does not replay stale dialogs or ext_status.
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    late.frames.some((f) => f.type === "room_event" && (f.event.type === "dialog_open" || f.event.type === "ext_status")),
    false,
    "offline room does not replay stale dialogs or status",
  );
});

test("ext_status switches (device switch truth): forwarded live and cached verbatim, invalid values dropped", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  const switches = { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "list" }, askUserEnabled: false };
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches, at: 7 } });
  const live = await v.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(live.event.switches, switches, "live forward preserves switches");

  // Late subscribe: cached replay must include switches so viewers sync with device truth instead of pushing local defaults.
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const cached = await mid.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(cached.event.switches, switches, "cached replay includes switches");

  // Invalid switches (bad tier): dropped whole so garbage is not cached.
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches: { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "bogus" }, askUserEnabled: true }, at: 8 } });
  await v.type("room_event", (f) => f.event.type === "ext_status" && f.event.at === 8);
  const { v: late2 } = await viewer(relay);
  t.after(() => late2.close());
  late2.send({ type: "subscribe", room: ROOM });
  await late2.type("snapshot");
  const cachedBad = await late2.type("room_event", (f) => f.event.type === "ext_status");
  assert.equal("switches" in cachedBad.event, false, "invalid switches are not cached");

  // askUserEnabled is also allowlisted: valid value replays from cache.
  const switchesAsk = { dialogRemoteAnswer: false, approvalGate: { enabled: false, tier: "high-risk" }, askUserEnabled: true };
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches: switchesAsk, at: 9 } });
  await v.type("room_event", (f) => f.event.type === "ext_status" && f.event.at === 9);
  const { v: late3 } = await viewer(relay);
  t.after(() => late3.close());
  late3.send({ type: "subscribe", room: ROOM });
  await late3.type("snapshot");
  const cachedAsk = await late3.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(cachedAsk.event.switches, switchesAsk, "cached replay includes askUserEnabled");

  // Invalid switches (non-boolean askUserEnabled): also dropped whole.
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches: { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "list" }, askUserEnabled: "yes" }, at: 10 } });
  await v.type("room_event", (f) => f.event.type === "ext_status" && f.event.at === 10);
  const { v: late4 } = await viewer(relay);
  t.after(() => late4.close());
  late4.send({ type: "subscribe", room: ROOM });
  await late4.type("snapshot");
  const cachedBadAsk = await late4.type("room_event", (f) => f.event.type === "ext_status");
  assert.equal("switches" in cachedBadAsk.event, false, "invalid askUserEnabled also drops switches from cache");
});

test("cold ext_status cache triggers bridge request on subscribe; stops requesting once cache is warm", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  // Bridge registered without emitting ext_status (simulates lost startup race on an idle session).
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  const ask = await c.type("ext_status_request");
  assert.equal(ask.room, ROOM, "empty cache -> relay requests ext_status from bridge");

  // Bridge replies: live broadcast reaches waiting viewer with switches intact.
  const switches = { dialogRemoteAnswer: false, approvalGate: { enabled: true, tier: "high-risk" }, askUserEnabled: true };
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches, at: 11 } });
  const got = await v.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(got.event.switches, switches, "requested response reaches viewer live");

  // Cache is warm: subsequent subscribers get cached replay without bothering the bridge.
  const asksBefore = c.frames.filter((f) => f.type === "ext_status_request").length;
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  const cached = await mid.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(cached.event.switches, switches, "warm cache replay includes switches");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(c.frames.filter((f) => f.type === "ext_status_request").length, asksBefore, "does not re-request once cache is warm");
});

test("regression: register -> instance replacement clears cache -> late subscribe still receives ext_status truth (VERIFY2 item 3)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay, { instance: "inst-a" });
  t.after(() => c.close());
  const switches = { dialogRemoteAnswer: true, approvalGate: { enabled: false, tier: "list" }, askUserEnabled: false };
  // Warm the cache with an initial bridge report.
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches, at: 21 } });
  for (let i = 0; i < 100 && !(relay.rooms.peek(ROOM) && relay.rooms.peek(ROOM).extStatus); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(relay.rooms.peek(ROOM).extStatus, "report entered cache");

  // pi restart = instance replacement: re-registering on the same socket clears session state and cache.
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-b" } });
  await c.type("room_registered");
  assert.equal(relay.rooms.peek(ROOM).extStatus, null, "instance replacement clears ext_status cache");

  // Two viewers subscribe while cache is cold: throttled to one request, both receive the reply.
  const { v: v1 } = await viewer(relay);
  t.after(() => v1.close());
  const { v: v2 } = await viewer(relay);
  t.after(() => v2.close());
  v1.send({ type: "subscribe", room: ROOM });
  v2.send({ type: "subscribe", room: ROOM });
  const ask = await c.type("ext_status_request");
  assert.equal(ask.room, ROOM, "cold cache + subscribe -> requests from bridge");
  c.send({ type: "event", room: ROOM, event: { type: "ext_status", statuses: {}, widgets: [], title: null, working: null, tap: { state: "ok" }, switches, at: 22 } });
  const g1 = await v1.type("room_event", (f) => f.event.type === "ext_status");
  const g2 = await v2.type("room_event", (f) => f.event.type === "ext_status");
  assert.deepEqual(g1.event.switches, switches, "first subscriber receives truth");
  assert.deepEqual(g2.event.switches, switches, "second subscriber also receives truth");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(c.frames.filter((f) => f.type === "ext_status_request").length, 1, "two concurrent subscribers trigger only one request (throttled)");
});

test("relay restart: rev/seq preserved, viewer delta reconnect hits, re-registered extension gets original anchor", async (t) => {
  const dir = tmpDir();
  const r1 = await boot(dir);
  const { c } = await local(r1);
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("a", 1) } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: asst("b", 2) } });
  const { v } = await viewer(r1);
  v.send({ type: "subscribe", room: ROOM });
  const snap = await v.type("snapshot", (f) => f.messages.length === 2);
  c.close();
  v.close();
  await r1.close();

  const r2 = await boot(dir);
  t.after(() => r2.close());
  const { c: c2, reg } = await local(r2);
  t.after(() => c2.close());
  assert.equal(reg.rev, snap.rev);
  assert.equal(reg.msgCount, 2);
  assert.equal(reg.lastHash, hashOf(asst("b", 2)));
  const { v: v2, auth } = await viewer(r2);
  t.after(() => v2.close());
  assert.ok(auth.boot);
  v2.send({ type: "subscribe", room: ROOM, since: { rev: snap.rev, seq: snap.seq } });
  const delta = await v2.type("snapshot");
  assert.equal(delta.delta, true);
  assert.equal(delta.messages.length, 0);
});

test("changing epoch on same instance resets store; new instance (pi restart) preserves store and aligns by hash", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay, { epoch: 1, instance: "inst-a" });
  c.send({ type: "snapshot", room: ROOM, messages: [user("u1", 1)] });
  await new Promise((r) => setTimeout(r, 50));
  c.close();

  const { c: c2, reg } = await local(relay, { epoch: 1, instance: "inst-b" });
  assert.equal(reg.msgCount, 1, "pi restart (new instance) preserves store");
  c2.send({ type: "room_register", room: { id: ROOM, epoch: 2, instance: "inst-b" } });
  const reset = await c2.type("room_registered");
  assert.equal(reset.msgCount, 0, "epoch bump on same instance (branch switch) resets store");
  assert.notEqual(reset.rev, reg.rev);
  c2.close();
});

test("large images in command_result degrade to placeholders to stay within viewer frame limit", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  v.send({ type: "command", id: "q1", room: ROOM, command: "get_entry", args: {} });
  await v.type("command_accepted", (f) => f.id === "q1");
  const forwarded = await c.type("command");
  const big = "A".repeat(200 * 1024);
  c.send({
    type: "command_result",
    room: ROOM,
    id: forwarded.id,
    ok: true,
    data: { images: [{ type: "image", mimeType: "image/png", data: big }] },
  });
  const ack = await v.type("ack", (f) => f.id === "q1");
  const img = ack.data.images[0];
  assert.equal(img.data, "");
  assert.equal(img.omitted, true);
  assert.ok(img.omittedBytes > 100 * 1024, "placeholder records omitted byte count");
  assert.ok(JSON.stringify(ack).length < 256 * 1024, "degraded ack fits inside viewer single-frame budget");
});

test("room_list: offline rooms stay listed (viewable) with lastActivity", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  const online = await v.wait((f) => f.type === "room_list" && f.rooms.some((r) => r.id === ROOM && r.online));
  assert.equal(typeof online.rooms.find((r) => r.id === ROOM).lastActivity, "number");
  c.close();
  const gone = await v.wait((f) => f.type === "room_list" && f.rooms.some((r) => r.id === ROOM && !r.online));
  assert.equal(typeof gone.rooms.find((r) => r.id === ROOM).lastActivity, "number");
});

test("R3-1 turn summary: persisted in room_list and broadcast via room_attention; cleared on enter/activity, aborted ignored", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  // Turn summary is cap-gated (A-1): simulate new UI declaring room.attention.
  const { v, auth } = await viewer(relay, undefined, { caps: ["room.attention"] });
  t.after(() => v.close());

  const entryOf = (frame) => (frame.rooms || []).find((r) => r.id === ROOM);
  // auth snapshot room entry includes lastTurnEnd (null before first settle).
  assert.ok("lastTurnEnd" in entryOf(auth), "room_list entry includes lastTurnEnd");
  assert.equal(entryOf(auth).lastTurnEnd, null);

  const ev = (event) => c.send({ type: "event", room: ROOM, event });
  const pendingAttention = () => v.frames.filter((f) => f.type === "room_attention" && !f.__taken);
  const asstEnd = (stopReason) => ({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason },
  });

  // -- done: activity -> assistant stop -> settled => records done, broadcast uses field allowlist.
  ev({ type: "agent_start" });
  ev(asstEnd("stop"));
  ev({ type: "agent_settled" });
  const doneFrame = await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "done");
  assert.deepEqual(Object.keys(doneFrame).filter((k) => k !== "__taken").sort(), ["lastTurnEnd", "room", "type"], "room_attention carries only room + lastTurnEnd");
  assert.deepEqual(Object.keys(doneFrame.lastTurnEnd).sort(), ["at", "kind"], "summary carries only kind/at, no body or title");
  assert.equal(typeof doneFrame.lastTurnEnd.at, "number");
  // Duplicate settled in the same turn does not re-broadcast (reset only on new activity).
  ev({ type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pendingAttention().length, 0, "duplicate settled does not broadcast again");

  // -- Snapshot recovery: new viewers see summary in auth_result / list_rooms (refresh scenario).
  const { v: v2, auth: auth2 } = await viewer(relay, "10.3.1.2", { caps: ["room.attention"] });
  t.after(() => v2.close());
  assert.equal(entryOf(auth2).lastTurnEnd.kind, "done");
  v2.send({ type: "list_rooms" });
  const list2 = await v2.type("room_list");
  assert.equal(entryOf(list2).lastTurnEnd.kind, "done");

  // -- Entering the room marks read: any viewer subscribing clears summary and broadcasts null.
  v2.send({ type: "subscribe", room: ROOM });
  await v2.type("subscribed");
  await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd === null);
  v.send({ type: "list_rooms" });
  const listAfter = await v.type("room_list");
  assert.equal(entryOf(listAfter).lastTurnEnd, null, "entering clears snapshot summary so it does not revive");

  // -- error: settling with error => kind=error.
  ev({ type: "agent_start" });
  ev(asstEnd("error"));
  ev({ type: "agent_settled" });
  await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "error");

  // -- New activity clears: next turn start immediately clears stale error summary and broadcasts null.
  ev({ type: "turn_start" });
  await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd === null);

  // -- aborted ignored: no broadcast, snapshot remains null.
  ev(asstEnd("aborted"));
  ev({ type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pendingAttention().length, 0, "aborted settle does not broadcast");
  v.send({ type: "list_rooms" });
  const listFinal = await v.type("room_list");
  assert.equal(entryOf(listFinal).lastTurnEnd, null);
});

test("R3-1 turn summary error normalization: stopReason=stop with errorMessage still records error (round 3 review A-4)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["room.attention"] });
  t.after(() => v.close());

  const ev = (event) => c.send({ type: "event", room: ROOM, event });
  // Matches notify semantics: even when stopReason is not error, presence of errorMessage settles as error.
  ev({ type: "agent_start" });
  ev({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason: "stop", errorMessage: "Model call failed" },
  });
  ev({ type: "agent_settled" });
  const frame = await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "error");
  assert.equal(frame.lastTurnEnd.kind, "error");
  v.send({ type: "list_rooms" });
  const list = await v.type("room_list");
  assert.equal((list.rooms || []).find((r) => r.id === ROOM).lastTurnEnd.kind, "error", "snapshot summary is also error");
});

test("A-1 cap gate: viewers without room.attention skip room_attention frames and lastTurnEnd; declared viewers receive them", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v: capped, auth: authCap } = await viewer(relay, "10.4.0.1", { caps: ["room.attention"] });
  t.after(() => capped.close());
  const { v: plain, auth: authPlain } = await viewer(relay, "10.4.0.2");
  t.after(() => plain.close());

  const entryOf = (frame) => (frame.rooms || []).find((r) => r.id === ROOM);
  // auth_result unicast path (listFor): declared client includes field; undeclared omits it completely.
  assert.ok("lastTurnEnd" in entryOf(authCap), "declared client auth snapshot includes summary field");
  assert.equal(entryOf(authCap).lastTurnEnd, null);
  assert.ok(!("lastTurnEnd" in entryOf(authPlain)), "undeclared client auth snapshot omits summary field completely");

  const ev = (event) => c.send({ type: "event", room: ROOM, event });
  ev({ type: "agent_start" });
  ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason: "stop" } });
  ev({ type: "agent_settled" });
  await capped.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "done");
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(plain.frames.filter((f) => f.type === "room_attention").length, 0, "undeclared client receives no room_attention frames");

  // list_rooms unicast path: mark old frames taken so we match this response.
  for (const f of capped.frames) f.__taken = true;
  capped.send({ type: "list_rooms" });
  const listCap = await capped.type("room_list");
  assert.equal(entryOf(listCap).lastTurnEnd.kind, "done", "declared client list includes summary");
  for (const f of plain.frames) f.__taken = true;
  plain.send({ type: "list_rooms" });
  const listPlain = await plain.type("room_list");
  assert.ok(!("lastTurnEnd" in entryOf(listPlain)), "undeclared client list omits summary field");
  assert.equal(entryOf(listPlain).online, true, "only new field is stripped; existing fields stay intact");

  // Broadcast path (broadcastRoomList per cap): rename triggers broadcast, each client gets its own shape.
  c.send({ type: "room_label", room: ROOM, label: "Renamed" });
  await new Promise((r) => setTimeout(r, 250));
  const lastList = (api) => [...api.frames].reverse().find((f) => f.type === "room_list");
  assert.equal(entryOf(lastList(capped)).lastTurnEnd.kind, "done", "broadcast to declared client includes summary");
  assert.ok(!("lastTurnEnd" in entryOf(lastList(plain))), "broadcast to undeclared client omits summary");
});

test("A-2 generation reset clears summary: epoch bump and room_closed both clear lastTurnEnd and broadcast null", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["room.attention"] });
  t.after(() => v.close());

  const ev = (event) => c.send({ type: "event", room: ROOM, event });
  const settleDone = async () => {
    ev({ type: "agent_start" });
    ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason: "stop" } });
    ev({ type: "agent_settled" });
    await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd && f.lastTurnEnd.kind === "done");
  };
  await settleDone();

  // -- epoch bump (re-register on same connection): resets store, clears summary, broadcasts null.
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 2, instance: "inst-a" } });
  await c.type("room_registered");
  await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd === null);
  for (const f of v.frames) f.__taken = true;
  v.send({ type: "list_rooms" });
  const list1 = await v.type("room_list");
  assert.equal((list1.rooms || []).find((r) => r.id === ROOM).lastTurnEnd, null, "snapshot summary is null after epoch bump");

  // -- Settle again: room_closed also clears and broadcasts null.
  await settleDone();
  c.send({ type: "room_closed", room: ROOM });
  await v.type("room_attention", (f) => f.room === ROOM && f.lastTurnEnd === null);
  for (const f of v.frames) f.__taken = true;
  v.send({ type: "list_rooms" });
  const list2 = await v.type("room_list");
  assert.equal((list2.rooms || []).find((r) => r.id === ROOM).lastTurnEnd, null, "summary cleared after room_closed");
});

test("unsubscribed viewer no longer receives fallback snapshot; staying viewer still gets empty snapshot", async (t) => {
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    resendSnapshotWaitMs: 200,
  });
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  // Fresh relay (empty memory, no persistence): host has not pushed a snapshot yet -> resend branch falls back after 200ms.
  assert.equal(relay.store.info(ROOM).rev, null, "no generation exists before any record");

  const { v: staying } = await viewer(relay);
  t.after(() => staying.close());
  const { v: leaving } = await viewer(relay);
  t.after(() => leaving.close());

  staying.send({ type: "subscribe", room: ROOM });
  await staying.type("subscribed");
  leaving.send({ type: "subscribe", room: ROOM });
  await leaving.type("subscribed");
  await c.type("resend_snapshot");
  leaving.send({ type: "unsubscribe", room: ROOM });
  const fallback = await staying.type("snapshot", (f) => f.snapshotPending === true);
  assert.equal(fallback.snapshotPending, true);
  // Compare against store.info(ROOM) instead of hard-coding null so real rev/seq propagation is asserted.
  assert.equal(fallback.rev, relay.store.info(ROOM).rev, "fallback frame rev matches store generation");
  assert.equal(fallback.seq, relay.store.info(ROOM).seq, "fallback frame seq matches store");
  assert.equal(fallback.messages.length, 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(leaving.frames.some((f) => f.type === "snapshot"), false, "unsubscribed viewer must not receive fallback snapshot");
});

test("empty full snapshot from host counts as a real snapshot: waiting viewer resolves immediately", async (t) => {
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    // Set fallback very late so receiving within 2s proves it came from the host's empty snapshot.
    resendSnapshotWaitMs: 10000,
  });
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  // Viewer is in waiter list and relay has requested resend_snapshot from host.
  await c.type("resend_snapshot");
  c.send({ type: "snapshot", room: ROOM, busy: false, messages: [] });

  const snap = await v.type("snapshot", () => true, 2000, "host empty snapshot");
  assert.notEqual(snap.snapshotPending, true, "empty snapshot arrived so it must not remain pending");
  assert.deepEqual(snap.messages, []);
  assert.equal(snap.rev, relay.store.info(ROOM).rev);
  assert.equal(snap.seq, relay.store.info(ROOM).seq);
});

test("rate-limit frame echoes request id so queries fail fast instead of timing out after 10s", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  // Default token bucket burst is 60: sending 70 id-tagged queries guarantees rate_limited responses.
  for (let i = 0; i < 70; i++) v.send({ type: "get_sessions", id: "q-" + i, deviceId: "no-such" });
  const err = await v.type("error", (f) => f.code === "rate_limited");
  assert.match(String(err.id), /^q-/, "rate_limited must echo original request id");
});

test("room_label: rename updates title and broadcasts without full room_register", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  await v.type("room_list", (f) => f.rooms.some((r) => r.id === ROOM));
  const regsBefore = c.frames.filter((f) => f.type === "room_registered").length;
  c.send({ type: "room_label", room: ROOM, label: "New name" });
  const after = await v.type("room_list", (f) => f.rooms.some((r) => r.id === ROOM && r.label === "New name"));
  assert.equal(after.rooms.find((r) => r.id === ROOM).label, "New name");
  assert.equal(c.frames.filter((f) => f.type === "room_registered").length, regsBefore, "rename must not trigger re-registration");
  // Empty label must not wipe the existing title.
  c.send({ type: "room_label", room: ROOM, label: "" });
  await new Promise((r) => setTimeout(r, 60));
  const last = v.frames.filter((f) => f.type === "room_list").pop();
  assert.equal(last.rooms.find((r) => r.id === ROOM).label, "New name");
});


test("persistTranscripts=false (production default): offline room stays listed and viewable from memory without writing transcript files", async (t) => {
  const dataDir = tmpDir();
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
  });
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("a", 1) } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: asst("b", 2) } });
  await v.type("room_event", (f) => f.event.type === "message_end" && f.seq === 2);
  c.close();
  const gone = await v.wait((f) => f.type === "room_list" && f.rooms.some((r) => r.id === ROOM && !r.online));
  assert.ok(gone.rooms.find((r) => r.id === ROOM), "offline room stays listed");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  assert.deepEqual(snap.messages.map((m) => m.content[0].text), ["a", "b"], "still viewable from memory after disconnect");
  await new Promise((r) => setTimeout(r, 50));
  const files = fs.readdirSync(dataDir).filter((n) => n.endsWith(".jsonl"));
  assert.deepEqual(files, [], "no transcript jsonl files under data/rooms when persistence is off");
});

test("after session epoch reset, fallback snapshot carries the new real rev (not null)", async (t) => {
  // snapshotCacheTtlMs=1 forces subscribe onto the resend_snapshot path.
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    snapshotCacheTtlMs: 1,
    resendSnapshotWaitMs: 200,
  });
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("a", 1) } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: asst("b", 2) } });
  await new Promise((r) => setTimeout(r, 30));
  const before = relay.store.info(ROOM);
  assert.ok(before.rev, "records produce a generation rev");

  // Same extension instance bumps epoch (e.g. after /tree jump): resets store awaiting re-seed.
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 2, instance: "inst-a" } });
  await c.type("room_registered");
  const after = relay.store.info(ROOM);
  assert.ok(after.rev && after.rev !== before.rev, "epoch bump rotates rev");

  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  const fallback = await v.type("snapshot", (f) => f.snapshotPending === true);
  assert.equal(fallback.rev, after.rev, "fallback frame carries post-reset rev so frontend avoids an extra full resubscribe");
  assert.equal(fallback.seq, after.seq);
  assert.deepEqual(fallback.messages, []);
});

test("new attach window replacing old window does not hang viewers waiting for first snapshot", async (t) => {
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    resendSnapshotWaitMs: 200,
  });
  t.after(() => relay.close());
  const DEV = "dev-rebind";
  // Production topology: attach window on one connection (device_register), extension on another (room_register with deviceId).
  const win = client(relay.localPort);
  await win.opened;
  win.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await win.type("auth_result");
  win.send({ type: "device_register", device: { id: DEV, name: "Windows", platform: "windows", projects: ["D:\\work"], windowExpiresAt: Date.now() + 3600_000 } });
  t.after(() => win.close());
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a", deviceId: DEV } });
  await c.type("room_registered");
  t.after(() => c.close());

  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  await c.type("resend_snapshot"); // viewer is now waiting for host snapshot resend

  // Second attach window registers with same deviceId, replacing the old window.
  const win2 = client(relay.localPort);
  await win2.opened;
  win2.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await win2.type("auth_result");
  t.after(() => win2.close());
  win2.send({ type: "device_register", device: { id: DEV, name: "Windows-2", platform: "windows", projects: ["D:\\work"], windowExpiresAt: Date.now() + 3600_000 } });
  // device_replaced confirms the replacement path ran (restartResend follows right after).
  await win.type("device_replaced");

  // Replacement must cancel only the old window's resend attempt without dropping waiting viewers.
  const snap = await v.type("snapshot", (f) => f.snapshotPending === true, 3000, "fallback snapshot after replacement");
  assert.equal(snap.snapshotPending, true);
});

test("v4 handshake: auth_result returns relay proto and implemented capabilities; local connection marked legacy", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps: ["err.v4", "msg.cid", "no.such.cap"], client: { kind: "extension", version: "4.0.0", platform: "macos" } });
  const la = await c.type("auth_result");
  assert.equal(la.ok, true);
  assert.equal(la.proto, PROTOCOL.proto);
  assert.equal(la.auth, "legacy", "shared localToken connections are marked legacy");
  // Protocol caps NOT implemented by the relay itself:
  // - agent.state is reserved (no producer yet);
  // - session.files / session.file_ops / fs.browse are attach-declared device caps forwarded via room_list.devices[].features.
  // - crypto.auth, crypto.content, dialog.respond, room.dialogs, and session.purge are implemented on relay.
  const notRelayCaps = new Set(["agent.state", "session.files", "session.file_ops", "fs.browse"]);
  assert.deepEqual(
    [...la.caps].sort(),
    Object.keys(PROTOCOL.caps).filter((cap) => !notRelayCaps.has(cap)).sort(),
    "all implemented relay caps are declared; reserved/device caps are excluded",
  );
  for (const cap of la.caps) assert.ok(cap in PROTOCOL.caps, cap);

  const v = client(relay.viewerPort);
  t.after(() => v.close());
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 4, caps: ["err.v4"], client: { kind: "viewer", version: "4.0.0" } });
  const va = await v.type("auth_result");
  assert.equal(va.ok, true);
  assert.equal(va.proto, PROTOCOL.proto);
  assert.deepEqual(va.caps, la.caps);
  assert.equal(va.boot, la.boot, "both channels report the same relay process instance");
  assert.equal("auth" in va, false, "auth field is local-channel only");
  assert.ok(Array.isArray(va.rooms) && Array.isArray(va.devices), "v3 fields stay intact");

  // Legacy clients omitting proto still log in and register rooms normally.
  const { c: old, reg } = await local(relay);
  t.after(() => old.close());
  assert.equal(reg.room, ROOM);
});

test("auth failure: auth_result carries code=auth_failed and closes with 4003 (both channels)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  for (const [port, role] of [[relay.localPort, "local"], [relay.viewerPort, "viewer"]]) {
    const c = client(port);
    t.after(() => c.close());
    await c.opened;
    const closed = new Promise((resolve) => c.ws.once("close", (code) => resolve(code)));
    c.send({ type: "auth", role, token: "wrong", proto: 4 });
    const r = await c.type("auth_result");
    assert.equal(r.ok, false);
    assertCoded(r, "auth_failed");
    assert.equal(await closed, 4003, role);
  }
});

/** Sending any business or invalid frame on an unauthenticated socket yields auth_failed and close 4003. */
async function preauthFrame(relay, frame) {
  const c = client(relay.viewerPort);
  await c.opened;
  const closed = new Promise((resolve) => c.ws.once("close", (code) => resolve(code)));
  c.send(frame);
  const r = await c.type("auth_result");
  assert.equal(r.ok, false);
  assertCoded(r, "auth_failed");
  assert.equal(await closed, 4003);
  assert.deepEqual(c.frames.map((f) => f.type), ["auth_result"], "unauthenticated frame must produce no business response");
  c.close();
}

/** Authenticating with a bad token yields auth_failed and close 4003. */
async function failViewerAuth(relay, source) {
  const c = client(relay.viewerPort, { headers: { "x-forwarded-for": source } });
  await c.opened;
  const closed = new Promise((resolve) => c.ws.once("close", (code) => resolve(code)));
  c.send({ type: "auth", role: "viewer", token: "wrong-token", proto: 4 });
  const r = await c.type("auth_result");
  assert.equal(r.ok, false);
  assertCoded(r, "auth_failed");
  assert.equal(await closed, 4003);
  c.close();
}

test("viewer auth failures temporarily lock by source: success resets counter, other sources unaffected", async (t) => {
  const relay = await boot(tmpDir(), {
    viewerAuthFailMax: 3,
    viewerAuthFailWindowMs: 5000,
    viewerAuthLockMs: 300,
  });
  t.after(() => relay.close());
  const A = "198.51.100.10";
  const B = "198.51.100.11";
  const C = "198.51.100.12";

  for (let i = 0; i < 3; i++) await failViewerAuth(relay, A);

  // 4th connection is rejected before auth: closes 1013 with no auth_result/error so viewer keeps local token.
  const blocked = client(relay.viewerPort, { headers: { "x-forwarded-for": A } });
  t.after(() => blocked.close());
  const blockedClose = new Promise((resolve) => blocked.ws.once("close", (code) => resolve(code)));
  await blocked.opened;
  assert.equal(await blockedClose, 1013);
  assert.deepEqual(blocked.frames, [], "emits no frames during lock; client backs off on 1013");

  // Other sources authenticate normally (per-source limit, not global).
  const { v: other } = await viewer(relay, B);
  t.after(() => other.close());

  // After lock expires, the same source can authenticate again.
  await new Promise((r) => setTimeout(r, 400));
  const { v: recovered } = await viewer(relay, A);
  t.after(() => recovered.close());

  // Successful auth resets failure counter: two rounds of 2 failures (<3) still succeed.
  await failViewerAuth(relay, C);
  await failViewerAuth(relay, C);
  const { v: cleared } = await viewer(relay, C);
  t.after(() => cleared.close());
  await failViewerAuth(relay, C);
  await failViewerAuth(relay, C);
  const { v: clearedAgain } = await viewer(relay, C);
  t.after(() => clearedAgain.close());
});

test("viewer unauthenticated connection cap: rejects excess with 1013, frees slot on auth or close", async (t) => {
  const relay = await boot(tmpDir(), { maxUnauthenticatedViewers: 1 });
  t.after(() => relay.close());

  const first = client(relay.viewerPort);
  await first.opened;
  t.after(() => first.close());
  await new Promise((r) => setTimeout(r, 100)); // allow server connection callback to register slot

  const rejected = client(relay.viewerPort);
  const rejectedClose = new Promise((resolve) => rejected.ws.once("close", (code) => resolve(code)));
  await rejected.opened;
  assert.equal(await rejectedClose, 1013, "closes excess unauthenticated socket with 1013");
  rejected.close();

  // Successful auth frees the slot immediately.
  first.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN });
  const auth = await first.type("auth_result");
  assert.equal(auth.ok, true);
  const second = client(relay.viewerPort);
  await second.opened;
  t.after(() => second.close());
  await new Promise((r) => setTimeout(r, 100));
  const rejected2 = client(relay.viewerPort);
  const rejected2Close = new Promise((resolve) => rejected2.ws.once("close", (code) => resolve(code)));
  await rejected2.opened;
  assert.equal(await rejected2Close, 1013, "slot freed by auth is taken by second socket; third is rejected");
  rejected2.close();

  // Disconnecting an unauthenticated socket also frees its slot.
  second.close();
  await new Promise((r) => setTimeout(r, 200));
  const third = client(relay.viewerPort);
  await third.opened;
  t.after(() => third.close());
  third.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN });
  assert.equal((await third.type("auth_result")).ok, true, "slot freed after unauthenticated close");
});

test("unauthenticated viewer sending business frames: rejected and closed with no subscribe/command side effects", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const room = relay.rooms.peek(ROOM);
  assert.equal(room.viewers.size, 0);

  await preauthFrame(relay, { type: "subscribe", room: ROOM });
  await preauthFrame(relay, { type: "command", id: "pre-cmd", room: ROOM, command: "get_state", args: {} });
  await preauthFrame(relay, { type: "message", id: "pre-msg", room: ROOM, text: "hi" });
  await preauthFrame(relay, { type: "abort", id: "pre-abort", room: ROOM });
  await preauthFrame(relay, { type: "pair_create", id: "pre-pair" });

  assert.equal(room.viewers.size, 0, "unauthenticated subscribe must not join viewers");
  assert.equal(room.resendWaiters ? room.resendWaiters.length : 0, 0);
  assert.equal(relay.rooms.commandWaiters.size, 0, "unauthenticated command must not forward or wait");
  assert.equal(relay.rooms.dedupe.size, 0);
  assert.equal(c.frames.some((f) => ["command", "message", "abort"].includes(f.type)), false, "host receives no business frames");
});

test("viewer auth protections have safe defaults even when missing from old config.json", () => {
  assert.equal(DEFAULT_CONFIG.maxUnauthenticatedViewers, 100);
  assert.equal(DEFAULT_CONFIG.viewerAuthFailMax, 10);
  assert.equal(DEFAULT_CONFIG.viewerAuthFailWindowMs, 60 * 1000);
  assert.equal(DEFAULT_CONFIG.viewerAuthLockMs, 30 * 1000);
});

test("token strength: rejects tokens shorter than 16 chars or placeholder; startup fails without echoing token", () => {
  assert.equal(MIN_TOKEN_LENGTH, 16);
  assert.equal(usableToken(""), "");
  assert.equal(usableToken("   "), "");
  assert.equal(usableToken("change-me"), "");
  assert.equal(usableToken("x".repeat(MIN_TOKEN_LENGTH - 1)), "");
  assert.equal(usableToken("x".repeat(MIN_TOKEN_LENGTH)), "x".repeat(MIN_TOKEN_LENGTH));
  assert.equal(usableToken("  " + "y".repeat(MIN_TOKEN_LENGTH) + "  "), "y".repeat(MIN_TOKEN_LENGTH));

  const weak = "weak-token";
  const res = spawnSync(process.execPath, ["relay/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, PI_REMOTE_LOCAL_TOKEN: weak, PI_REMOTE_VIEWER_TOKEN: weak },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, new RegExp(`shorter than ${MIN_TOKEN_LENGTH} chars`));
  assert.equal(res.stderr.includes(weak), false, "startup logs must never echo token contents");
});

test("adminToken config: enforces 16-char minimum, warns 'admin features are disabled' when unset, never prints value", () => {
  assert.equal(DEFAULT_CONFIG.adminToken, "", "admin features disabled by default when unset");
  const probe = (adminToken, { local = LOCAL_TOKEN, viewer = VIEWER_TOKEN } = {}) => {
    const script = [
      'const { loadConfig } = require("./relay/config");',
      'let logs = "";',
      'const realLog = console.log, realError = console.error;',
      'console.log = (...a) => { logs += a.join(" ") + "\\n"; };',
      'console.error = (...a) => { logs += a.join(" ") + "\\n"; };',
      'const cfg = loadConfig();',
      'console.log = realLog; console.error = realError;',
      'process.stdout.write(JSON.stringify({ len: cfg.adminToken.length, logs }));',
    ].join("\n");
    const res = spawnSync(process.execPath, ["-e", script], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env,
        PI_REMOTE_LOCAL_TOKEN: local,
        PI_REMOTE_VIEWER_TOKEN: viewer,
        PI_REMOTE_ADMIN_TOKEN: adminToken,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  const unset = probe("");
  assert.equal(unset.len, 0);
  assert.match(unset.logs, /admin features are disabled/);
  assert.equal(unset.logs.includes("PI_REMOTE_ADMIN_TOKEN="), false, "log mentions env var name only, never its value");

  const weak = "weak-admin";
  const rejected = probe(weak);
  assert.equal(rejected.len, 0);
  assert.match(rejected.logs, /adminToken is shorter than 16 chars/);
  assert.match(rejected.logs, /admin features are disabled/);
  assert.equal(rejected.logs.includes(weak), false, "weak adminToken is never echoed");

  const configured = probe(ADMIN_TOKEN);
  assert.equal(configured.len, ADMIN_TOKEN.length);
  assert.doesNotMatch(configured.logs, /admin features are disabled/);
  assert.doesNotMatch(configured.logs, /privilege separation is bypassed/, "no warning when all three tokens are distinct");
  assert.equal(configured.logs.includes(ADMIN_TOKEN), false, "startup logs must not print adminToken value");

  // adminToken matching local/viewer warns clearly while allowing loadConfig to return, never printing token values.
  const sameLocal = probe(LOCAL_TOKEN);
  assert.equal(sameLocal.len, LOCAL_TOKEN.length);
  assert.match(sameLocal.logs, /adminToken matches .+; privilege separation is bypassed/);
  assert.match(sameLocal.logs, /adminToken matches localToken;/);
  assert.equal(sameLocal.logs.includes(LOCAL_TOKEN), false, "warning must not leak token value");

  const sameViewer = probe(VIEWER_TOKEN);
  assert.match(sameViewer.logs, /adminToken matches .+; privilege separation is bypassed/);
  assert.match(sameViewer.logs, /adminToken matches viewerToken;/);
  assert.equal(sameViewer.logs.includes(VIEWER_TOKEN), false, "warning must not leak token value");

  const sameBoth = probe(LOCAL_TOKEN, { viewer: LOCAL_TOKEN });
  assert.match(sameBoth.logs, /adminToken matches localToken \/ viewerToken;/);
  assert.equal(sameBoth.logs.includes(LOCAL_TOKEN), false, "mentions field names only even when both match");
});

test("startup with adminToken equal to localToken: warns about bypassed privilege separation without printing value, still starts", async (t) => {
  const errors = [];
  const realError = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  let relay;
  try {
    relay = await boot(tmpDir(), { localToken: LOCAL_TOKEN, adminToken: LOCAL_TOKEN });
  } finally {
    console.error = realError;
  }
  t.after(() => relay.close());
  const logs = errors.join("\n");
  assert.match(logs, /adminToken matches .+; privilege separation is bypassed/);
  assert.match(logs, /adminToken matches localToken;/);
  assert.equal(logs.includes(LOCAL_TOKEN), false, "warning must not leak token value");
  // Still starts and accepts viewer auth (warning only, non-blocking).
  const { v } = await viewer(relay);
  t.after(() => v.close());
});

test("config.json numeric fields: invalid type/negative/NaN/float/out-of-range fall back to defaults with warnings", () => {
  const cfg = {
    localPort: 70000,
    viewerPort: "7002",
    maxPayloadBytes: "262144",
    ratePerSec: -1,
    flushIntervalMs: 0,
    retentionDays: Number.NaN,
    viewerLagBytes: 1.5,
    maxSnapshotRecords: null,
    maxSnapshotBytes: { bytes: 1 },
    dedupeTtlMs: 1234,
    pairCodeTtlMs: 600000,
  };
  const warnings = [];
  sanitizeNumericConfig(cfg, DEFAULT_CONFIG, (msg) => warnings.push(msg));
  for (const key of ["localPort", "viewerPort", "maxPayloadBytes", "ratePerSec", "flushIntervalMs", "retentionDays", "viewerLagBytes", "maxSnapshotRecords", "maxSnapshotBytes"]) {
    assert.equal(cfg[key], DEFAULT_CONFIG[key], key + " should fall back to default");
    assert.ok(warnings.some((m) => m.includes("invalid config.json field " + key + " ")), key + " missing warning");
  }
  assert.equal(warnings.length, 9, warnings.join("\n"));
  assert.equal(cfg.dedupeTtlMs, 1234, "valid numeric value must be preserved");
  assert.equal(cfg.pairCodeTtlMs, 600000);

  assert.equal(positiveInt("-1", 20), 20);
  assert.equal(positiveInt("0", 20), 20);
  assert.equal(positiveInt("12", 20), 12);
  assert.equal(positiveInt(1.5, 20), 20);
  assert.equal(positiveInt(Number.NaN, 20), 20);
  assert.equal(positiveInt(3, 20), 3);
});

test("loadConfig: config.json numeric fields are validated (fallback, warn, keep valid values)", () => {
  const file = path.join(tmpDir(), "config.json");
  fs.writeFileSync(file, JSON.stringify({
    localPort: "8001",
    viewerPort: 7002,
    maxPayloadBytes: "big",
    ratePerSec: -5,
    flushIntervalMs: 0,
    retentionDays: 1.5,
    viewerLagBytes: null,
    maxSnapshotRecords: 12345,
    dedupeTtlMs: 1234,
  }));
  const script = [
    'const { loadConfig } = require("./relay/config");',
    'const cfg = loadConfig(process.argv[1]);',
    'process.stdout.write(JSON.stringify({',
    '  localPort: cfg.localPort, viewerPort: cfg.viewerPort,',
    '  maxPayloadBytes: cfg.maxPayloadBytes, ratePerSec: cfg.ratePerSec,',
    '  flushIntervalMs: cfg.flushIntervalMs, retentionDays: cfg.retentionDays,',
    '  viewerLagBytes: cfg.viewerLagBytes, maxSnapshotRecords: cfg.maxSnapshotRecords,',
    '  dedupeTtlMs: cfg.dedupeTtlMs,',
    '}));',
  ].join("\n");
  const res = spawnSync(process.execPath, ["-e", script, file], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PI_REMOTE_LOCAL_TOKEN: LOCAL_TOKEN,
      PI_REMOTE_VIEWER_TOKEN: VIEWER_TOKEN,
      PI_REMOTE_ADMIN_TOKEN: ADMIN_TOKEN,
      PI_REMOTE_LOCAL_PORT: "",
      PI_REMOTE_VIEWER_PORT: "",
      PI_REMOTE_LOCAL_HOST: "",
      PI_REMOTE_VIEWER_HOST: "",
      PI_REMOTE_DATA_DIR: "",
      PI_REMOTE_ACCOUNTS_DIR: "",
      PI_REMOTE_RELAY_ACCOUNT: "",
      PI_REMOTE_PERSIST_TRANSCRIPTS: "",
      PI_REMOTE_ALLOW_LEGACY_LOCAL: "",
    },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  const cfg = JSON.parse(res.stdout);
  assert.equal(cfg.localPort, DEFAULT_CONFIG.localPort, "string port falls back as invalid type");
  assert.equal(cfg.viewerPort, 7002);
  assert.equal(cfg.maxPayloadBytes, DEFAULT_CONFIG.maxPayloadBytes);
  assert.equal(cfg.ratePerSec, DEFAULT_CONFIG.ratePerSec);
  assert.equal(cfg.flushIntervalMs, DEFAULT_CONFIG.flushIntervalMs);
  assert.equal(cfg.retentionDays, DEFAULT_CONFIG.retentionDays);
  assert.equal(cfg.viewerLagBytes, DEFAULT_CONFIG.viewerLagBytes);
  assert.equal(cfg.maxSnapshotRecords, 12345, "keeps valid value");
  assert.equal(cfg.dedupeTtlMs, 1234, "keeps valid value");
  for (const key of ["localPort", "maxPayloadBytes", "ratePerSec", "flushIntervalMs", "retentionDays", "viewerLagBytes"]) {
    assert.match(res.stderr, new RegExp("invalid config\\.json field " + key + "\\b"), key);
  }
});

test("admin token: pair_create/device_revoke require valid token; failure has no side effects and normal viewer traffic works", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  const ackFor = async (frame) => {
    v.send(frame);
    return v.type("ack", (f) => f.id === frame.id);
  };
  const stripId = (ack) => {
    const { id, ...rest } = ack;
    return rest;
  };
  const expectAdminRequired = (ack) => {
    assert.equal(ack.ok, false, JSON.stringify(ack));
    assert.equal(ack.code, "admin_required", JSON.stringify(ack));
    assert.equal(ack.error, "Admin token required");
    assert.equal("data" in ack, false, "failure response must not include pairing code or revoke counts");
    assert.equal("retryable" in ack, false);
  };

  // Missing and wrong adminToken return identical payloads so relay config state is not leaked.
  const noToken = await ackFor({ type: "pair_create", id: "pc-no-token" });
  const wrongToken = await ackFor({ type: "pair_create", id: "pc-wrong-token", adminToken: "x".repeat(ADMIN_TOKEN.length) });
  expectAdminRequired(noToken);
  expectAdminRequired(wrongToken);
  assert.deepEqual(stripId(noToken), stripId(wrongToken));

  // After 21 failed calls (above unused-code cap), a valid token still succeeds (no leaked codes).
  for (let i = 0; i <= PAIR_CODES_MAX; i++) {
    const frame = i % 2
      ? { type: "pair_create", id: "pc-denied-" + i, adminToken: "wrong-admin-token" + i }
      : { type: "pair_create", id: "pc-denied-" + i };
    expectAdminRequired(await ackFor(frame));
  }
  const created = await ackFor({ type: "pair_create", id: "pc-admin-ok", adminToken: ADMIN_TOKEN });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.match(created.data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(created.data.expiresAt > Date.now());

  // Normal viewer messages are unaffected by admin token checks.
  v.send({ type: "message", id: "msg-ok", room: ROOM, text: "Normal message" });
  assert.equal((await v.type("ack", (f) => f.id === "msg-ok")).ok, true);

  // Register a device: failed revokes keep it online in roster; valid token actually revokes.
  const win = client(relay.localPort);
  t.after(() => win.close());
  await win.opened;
  win.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await win.type("auth_result");
  win.send({ type: "device_register", device: { id: "admin-dev", name: "Windows", platform: "windows", projects: ["D:\\work"], windowExpiresAt: Date.now() + 3600_000 } });
  await v.type("room_list", (f) => (f.devices || []).some((d) => d.id === "admin-dev" && d.online));
  assert.equal(relay.devices.has("admin-dev"), true);

  const revokedAck = await ackFor({ type: "device_revoke", id: "rv-no-token", deviceId: "admin-dev" });
  expectAdminRequired(revokedAck);
  const revokedWrong = await ackFor({ type: "device_revoke", id: "rv-wrong-token", deviceId: "admin-dev", adminToken: ADMIN_TOKEN + "x" });
  expectAdminRequired(revokedWrong);
  assert.equal(win.ws.readyState, WebSocket.OPEN, "unauthorized revoke must not disconnect device");
  assert.equal(relay.devices.has("admin-dev"), true, "unauthorized revoke must not remove roster entry");

  const closed = new Promise((resolve) => win.ws.once("close", (code) => resolve(code)));
  const revoked = await ackFor({ type: "device_revoke", id: "rv-admin-ok", deviceId: "admin-dev", adminToken: ADMIN_TOKEN });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.deepEqual(revoked.data, { revoked: 0, closed: 1 });
  assert.equal(await closed, 4003);
  // Wait for dropDevice to mark offline on next tick after ws close.
  for (let i = 0; i < 50 && relay.devices.get("admin-dev")?.online; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(relay.devices.get("admin-dev").online, false, "valid token disconnects device");

  // Relay without adminToken configured rejects any token with the identical error shape.
  const unconfigured = await boot(tmpDir(), { adminToken: "" });
  t.after(() => unconfigured.close());
  const { v: offViewer } = await viewer(unconfigured);
  t.after(() => offViewer.close());
  offViewer.send({ type: "pair_create", id: "pc-unconfigured", adminToken: ADMIN_TOKEN });
  const offAck = await offViewer.type("ack", (f) => f.id === "pc-unconfigured");
  expectAdminRequired(offAck);
  assert.deepEqual(stripId(offAck), stripId(noToken), "error must not leak whether adminToken is configured");
  offViewer.send({ type: "device_revoke", id: "rv-unconfigured", deviceId: "admin-dev", adminToken: ADMIN_TOKEN });
  expectAdminRequired(await offViewer.type("ack", (f) => f.id === "rv-unconfigured"));
});

test("err.v4: viewer-channel failures carry table codes and matching retryable flags", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());

  v.send({ type: "message", id: "m-none", room: "no-such-room", text: "hi" });
  assertCoded(await v.type("ack", (f) => f.id === "m-none"), "no_room");
  v.send({ type: "message", id: "m-empty", room: ROOM, text: "  " });
  assertCoded(await v.type("ack", (f) => f.id === "m-empty"), "bad_args");
  v.send({ type: "command", id: "c-none", room: "no-such-room", command: "get_state", args: {} });
  assertCoded(await v.type("ack", (f) => f.id === "c-none"), "no_room");
  v.send({ type: "abort", id: "a-none", room: "no-such-room" });
  assertCoded(await v.type("ack", (f) => f.id === "a-none"), "no_room");
  v.send({ type: "history", id: "h1", room: ROOM });
  assertCoded(await v.type("ack", (f) => f.id === "h1"), "unsupported");
  v.send({ type: "subscribe", room: "no-such-room" });
  assertCoded(await v.type("error", (f) => f.room === "no-such-room"), "no_room");
  v.send({ type: "no_such_frame", id: "u1" });
  const unknown = await v.type("error", (f) => f.code === "unknown_type");
  assertCoded(unknown, "unknown_type");
  assert.equal(unknown.id, "u1", "rejected request with id echoes id");
  v.ws.send("{not json");
  assertCoded(await v.type("error", (f) => f.code === "bad_json"), "bad_json");

  // After host disconnects, room remains viewable: message/command/abort return retryable room_offline.
  c.close();
  await v.type("room_list", (f) => f.rooms.some((r) => r.id === ROOM && !r.online));
  v.send({ type: "message", id: "m-off", room: ROOM, text: "hi" });
  assertCoded(await v.type("ack", (f) => f.id === "m-off"), "room_offline");
  v.send({ type: "command", id: "c-off", room: ROOM, command: "get_state", args: {} });
  assertCoded(await v.type("ack", (f) => f.id === "c-off"), "room_offline");
  v.send({ type: "abort", id: "a-off", room: ROOM });
  assertCoded(await v.type("ack", (f) => f.id === "a-off"), "room_offline");
});

test("message/abort: host send() failure returns retryable error ack instead of ok; succeeds after recovery", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  const room = relay.rooms.peek(ROOM);
  const realLocal = room.local;
  const fakeLocal = (overrides = {}) => ({
    readyState: 1,
    bufferedAmount: 0,
    _state: null,
    terminated: false,
    send() { return false; },
    terminate() { this.terminated = true; },
    ...overrides,
  });
  try {
    // wire.send terminates and returns false when buffer exceeds hard cap: message must not ack ok.
    const capped = fakeLocal({ bufferedAmount: DEFAULT_CONFIG.viewerMaxBufferBytes + 1 });
    room.local = capped;
    v.send({ type: "message", id: "m-drop", room: ROOM, text: "first" });
    const mack = await v.type("ack", (f) => f.id === "m-drop");
    assert.equal(mack.ok, false, "send failure must not ack ok");
    assertCoded(mack, "busy");
    assert.match(mack.error, /congested/);
    assert.equal(capped.terminated, true, "socket over hard buffer cap should terminate");
    assert.equal(c.frames.some((f) => f.type === "message" && f.text === "first"), false, "failed frame must not reach host");

    // Underlying send throws (wire.send returns false while readyState is still 1): abort must not fake ok.
    const throwing = fakeLocal({ send() { throw new Error("send failed"); } });
    room.local = throwing;
    v.send({ type: "abort", id: "a-drop", room: ROOM });
    const aack = await v.type("ack", (f) => f.id === "a-drop");
    assert.equal(aack.ok, false, "abort must not fake ok either");
    assertCoded(aack, "busy");
    assert.match(aack.error, /congested/);
    assert.equal(throwing.terminated, false);
    assert.equal(c.frames.some((f) => f.type === "abort"), false);

    // Peer already closed: reliably returns room_offline.
    room.local = fakeLocal({ readyState: 3 });
    v.send({ type: "message", id: "m-gone", room: ROOM, text: "gone" });
    assertCoded(await v.type("ack", (f) => f.id === "m-gone"), "room_offline");
  } finally {
    room.local = realLocal;
  }

  v.send({ type: "message", id: "m-ok", room: ROOM, text: "second" });
  const forwarded = await c.type("message", (f) => f.text === "second");
  assert.equal(forwarded.room, ROOM);
  const ok = await v.type("ack", (f) => f.id === "m-ok");
  assert.equal(ok.ok, true, "succeeds after recovery");
  v.send({ type: "abort", id: "a-ok", room: ROOM });
  await c.type("abort");
  assert.equal((await v.type("ack", (f) => f.id === "a-ok")).ok, true);
});

test("err.v4: host failure without code (old extension) fills internal keeping message verbatim; coded failure passes through", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  v.send({ type: "command", id: "q-old", room: ROOM, command: "get_state", args: {} });
  const f1 = await c.type("command", (f) => f.command === "get_state");
  c.send({ type: "command_result", room: ROOM, id: f1.id, ok: false, error: "Unknown command: get_state" });
  const old = await v.type("ack", (f) => f.id === "q-old");
  assertCoded(old, "internal");
  assert.equal(old.error, "Unknown command: get_state", "preserves verbatim message so frontend can recognize old extensions");

  v.send({ type: "command", id: "q-busy", room: ROOM, command: "prompt", args: { message: "x" } });
  const f2 = await c.type("command", (f) => f.command === "prompt");
  c.send({ type: "command_result", room: ROOM, id: f2.id, ok: false, error: "Still replying", code: "busy" });
  assertCoded(await v.type("ack", (f) => f.id === "q-busy"), "busy");
});

test("local channel: invalid registration returns bad_args, unknown frame preserves frame name", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4 });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: "../evil" } });
  assertCoded(await c.type("error", (f) => /Invalid room id/.test(f.message)), "bad_args");
  c.send({ type: "device_register", device: { id: "d1" } });
  assertCoded(await c.type("error", (f) => /Incomplete/.test(f.message)), "bad_args");
  c.send({ type: "room_label_v9", room: ROOM });
  const unknown = await c.type("error", (f) => f.code === "unknown_type");
  assertCoded(unknown, "unknown_type");
  assert.match(unknown.message, /room_label_v9/, "old extensions inspect the frame name in the message");
});

test("remote_message_failed: fills internal when code missing, passes code through (top-level and event paths)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  const failed = (text) => v.type("room_event", (f) => f.event.type === "remote_message_failed" && f.event.text === text);
  c.send({ type: "remote_message_failed", room: ROOM, text: "a", error: "Not delivered" });
  assert.equal((await failed("a")).event.code, "internal");
  c.send({ type: "remote_message_failed", room: ROOM, text: "b", error: "Session switched", code: "session_switched" });
  assert.equal((await failed("b")).event.code, "session_switched");
  c.send({ type: "event", room: ROOM, event: { type: "remote_message_failed", text: "c", error: "x" } });
  assert.equal((await failed("c")).event.code, "internal");
});

test("msg.cid: message cid forwards only to extensions declaring msg.cid; invalid cid returns bad_args", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());

  // Old extension without msg.cid still receives messages without cid.
  const { c: old } = await local(relay);
  v.send({ type: "message", id: "m1", room: ROOM, text: "hi", cid: "c-1" });
  assert.equal((await v.type("ack", (f) => f.id === "m1")).ok, true);
  const plain = await old.type("message");
  assert.equal(plain.text, "hi");
  assert.equal("cid" in plain, false);
  old.close();

  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps: ["msg.cid"] });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a" } });
  await c.type("room_registered");
  v.send({ type: "message", id: "m2", room: ROOM, text: "hi", cid: "c-2" });
  assert.equal((await v.type("ack", (f) => f.id === "m2")).ok, true);
  assert.equal((await c.type("message")).cid, "c-2");

  v.send({ type: "message", id: "m3", room: ROOM, text: "hi", cid: "bad cid!" });
  assertCoded(await v.type("ack", (f) => f.id === "m3"), "bad_args");
  v.send({ type: "command", id: "p1", room: ROOM, command: "prompt", args: { message: "hi", cid: "x".repeat(PROTOCOL.limits.cidMax + 1) } });
  assertCoded(await v.type("ack", (f) => f.id === "p1"), "bad_args");
  v.send({ type: "command", id: "p2", room: ROOM, command: "steer", args: { message: "hi", cid: "c-3" } });
  const fwd = await c.type("command", (f) => f.command === "steer");
  assert.equal(fwd.args.cid, "c-3", "command args forwarded verbatim");
  assert.equal(c.frames.filter((f) => f.type === "message").length, 1, "message with invalid cid is not forwarded");
  assert.equal(c.frames.some((f) => f.type === "command" && f.command === "prompt"), false, "command with invalid cid is not forwarded");
});

test("msg.cid: echo, delivered, and failed correlate by cid; failed removes matching echo and snapshot keeps cid", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "event", room: ROOM, event: { type: "remote_message", text: "Continue", at: 1, cid: "c-1" } });
  c.send({ type: "event", room: ROOM, event: { type: "remote_message", text: "Continue", at: 2, cid: "c-2" } });
  c.send({ type: "event", room: ROOM, event: { type: "remote_message_delivered", cid: "c-2", at: 3 } });
  c.send({ type: "remote_message_failed", room: ROOM, text: "Continue", error: "Session switched", code: "session_switched", cid: "c-1" });
  c.send({ type: "event", room: ROOM, event: { type: "remote_message", text: "x", at: 4, cid: "not ok!" } });

  const echo = await v.type("room_event", (f) => f.event.type === "remote_message" && f.event.cid === "c-1");
  assert.ok(echo.seq, "echo is stored with seq");
  const delivered = await v.type("room_event", (f) => f.event.type === "remote_message_delivered");
  assert.equal(delivered.event.cid, "c-2");
  const failed = await v.type("room_event", (f) => f.event.type === "remote_message_failed");
  assert.equal(failed.event.cid, "c-1");
  assert.equal(failed.event.code, "session_switched");
  const bad = await v.type("room_event", (f) => f.event.type === "remote_message" && f.event.text === "x");
  assert.equal("cid" in bad.event, false, "invalid cid treated as absent");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  assert.deepEqual(
    snap.messages.filter((m) => m.remote).map((m) => [m.content[0].text, m.cid]),
    [["Continue", "c-2"], ["x", undefined]],
    "failed c-1 removed while same-text c-2 remains",
  );
});

test("GET /healthz: unauthenticated, returns counts and version only without room names, paths, or device names", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  const win = client(relay.localPort);
  t.after(() => win.close());
  await win.opened;
  win.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await win.type("auth_result");
  win.send({ type: "device_register", device: { id: "dev-health", name: "Secret Box", platform: "macos", projects: ["/Users/secret"] } });
  await v.type("room_list", (f) => (f.devices || []).some((d) => d.id === "dev-health" && d.online));

  const res = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["devices", "ok", "proto", "relayId", "rooms", "uptimeSec", "version", "viewers"]);
  assert.match(body.relayId, /^[a-f0-9]{32}$/);
  assert.equal(body.ok, true);
  assert.equal(body.proto, PROTOCOL.proto);
  assert.equal(body.version, require("../relay/server.js").RELAY_VERSION);
  assert.match(body.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof body.uptimeSec, "number");
  assert.deepEqual(body.rooms, { online: 1, total: 1 });
  assert.deepEqual(body.devices, { online: 1, total: 1 }, "excludes unregistered device slot");
  assert.equal(body.viewers, 1);
  const text = JSON.stringify(body);
  for (const secret of [ROOM, "/tmp", "dev-health", "Secret Box", "/Users/secret"]) assert.equal(text.includes(secret), false, secret);

  const head = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("room_closed clears pending queues and in-progress bubble; online session stays open", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "state", room: ROOM, busy: true });
  await v.type("room_state", (f) => f.busy === true);
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "queue_update", steering: [{ text: "steer" }], followUp: [] },
  });
  const queued = await v.type("room_event", (f) => f.event.type === "queue_update");
  assert.equal(queued.event.steering.length, 1);
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_start", message: { role: "assistant", content: [], timestamp: 42 } },
  });
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial", contentIndex: 0 } },
  });
  await v.type("room_event", (f) => f.event.type === "message_start" && f.event.message.role === "assistant");
  await v.type("room_event", (f) => f.event.type === "message_update");
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [{ id: "a1", seq: 1, name: "A", task: "t", status: "running" }] } });
  await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 1);

  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  const live = await mid.type("snapshot");
  assert.equal(live.busy, true, "online in-progress snapshot still reports busy");
  const liveQueue = await mid.type("room_event", (f) => f.event.type === "queue_update");
  assert.deepEqual(liveQueue.event.steering, [{ text: "steer" }]);
  const liveStart = await mid.type("room_event", (f) => f.event.type === "message_start");
  assert.equal(liveStart.event.message.stopReason, "pending");
  assert.deepEqual(liveStart.event.message.content, [{ type: "text", text: "partial" }]);
  assert.equal(liveStart.seq, undefined);
  assert.equal(v.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_settled"), false);
  assert.equal(mid.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_settled"), false);

  const seqBefore = relay.store.info(ROOM).seq;
  c.send({ type: "room_closed", room: ROOM });
  const offline = await v.type("room_offline");
  const offAt = v.frames.indexOf(offline);
  const empty = v.frames.find((f, i) => i < offAt && f.type === "room_event" && f.event && f.event.type === "queue_update" && Array.isArray(f.event.steering) && f.event.steering.length === 0);
  const settled = v.frames.find((f, i) => i < offAt && f.type === "room_event" && f.event && f.event.type === "agent_settled");
  const emptyAgents = v.frames.find((f, i) => i < offAt && f.type === "room_event" && f.event && f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 0);
  assert.ok(empty, "empty queue_update emitted before room_offline");
  assert.ok(settled, "agent_settled emitted before room_offline");
  assert.ok(emptyAgents, "empty agent_state emitted before room_offline");
  assert.ok(v.frames.indexOf(empty) < v.frames.indexOf(settled));
  assert.deepEqual(empty.event, { type: "queue_update", steering: [], followUp: [] });
  assert.deepEqual(settled.event, { type: "agent_settled" });
  assert.equal(empty.seq, undefined);
  assert.equal(empty.rev, undefined);
  assert.equal(settled.seq, undefined);
  assert.equal(settled.rev, undefined);
  assert.equal(relay.store.info(ROOM).seq, seqBefore);
  assert.equal(fs.existsSync(relay.store._file(ROOM)), false, "synthetic clear frames are not written to store");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  assert.equal(snap.busy, false);
  await late.type("room_list");
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "queue_update"), false);
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "message_start"), false);
});

test("closing local without room_closed clears queues/lists but preserves assistant draft; reconnect skips stale queue", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "queue_update", steering: [{ text: "steer" }], followUp: [] },
  });
  await v.type("room_event", (f) => f.event.type === "queue_update");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_start", message: { role: "assistant", content: [], timestamp: 42 } },
  });
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial", contentIndex: 0 } },
  });
  await v.type("room_event", (f) => f.event.type === "message_start");
  await v.type("room_event", (f) => f.event.type === "message_update");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "agent_state", agents: [{ id: "a1", seq: 1, name: "Agent 1", task: "run tests", status: "running" }], at: 7 },
  });
  await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 1);

  const mark = v.frames.length;
  c.close();
  await v.type("room_offline");
  const after = v.frames.slice(mark);
  const emptyQueue = after.find((f) => f.type === "room_event" && f.event && f.event.type === "queue_update");
  assert.ok(emptyQueue, "abrupt disconnect clears stale queue");
  assert.deepEqual(emptyQueue.event, { type: "queue_update", steering: [], followUp: [] });
  assert.equal(emptyQueue.seq, undefined);
  assert.ok(
    after.some((f) => f.type === "room_event" && f.event && f.event.type === "task_list_state" && f.event.tasks.length === 0),
    "abrupt disconnect clears stale task list",
  );
  assert.ok(
    after.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 0),
    "abrupt disconnect clears stale subagent state",
  );
  assert.equal(after.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_settled"), false);

  const { c: again } = await local(relay);
  t.after(() => again.close());
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  const replay = await late.type("room_event", (f) => f.event.type === "message_start");
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);
  assert.equal(replay.event.message.role, "assistant");
  assert.equal(replay.event.message.stopReason, "pending");
  assert.equal(replay.event.message.timestamp, 42);
  assert.deepEqual(replay.event.message.content, [{ type: "text", text: "partial" }]);
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "queue_update"), false, "disconnect cleared cache so new subscribers skip stale queue");
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_state"), false, "disconnect cleared cache so new subscribers skip stale agent_state");
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_settled"), false);
});

function toolEvents(frames) {
  return frames.filter((f) => f.type === "room_event" && f.event && typeof f.event.type === "string" && f.event.type.startsWith("tool_execution_"));
}

test("tools whose result is already in snapshot are not replayed as running", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", partialResult: "part-1" },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_update" && f.event.toolCallId === "call_1");
  c.send({
    type: "snapshot",
    room: ROOM,
    messages: [{ role: "toolResult", toolCallId: "call_1" }],
  });
  await v.type("snapshot", (f) => Array.isArray(f.messages) && f.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"));
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_start", toolCallId: "call_2", toolName: "read", args: { path: "a" } },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_2");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_update", toolCallId: "call_2", toolName: "read", partialResult: "part-2" },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_update" && f.event.toolCallId === "call_2");

  const running = relay.rooms.peek(ROOM).runningTools;
  assert.deepEqual(running.map((e) => e.toolCallId), ["call_1", "call_2"]);

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  assert.equal(snap.delta, undefined);
  assert.ok(snap.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"));
  const start2 = await late.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_2");
  assert.equal(start2.event.toolName, "read");
  assert.deepEqual(start2.event.args, { path: "a" });
  assert.equal(start2.seq, undefined);
  const update2 = await late.type("room_event", (f) => f.event.type === "tool_execution_update" && f.event.toolCallId === "call_2");
  assert.equal(update2.event.partialResult, "part-2");
  assert.equal(toolEvents(late.frames).some((f) => f.event.toolCallId === "call_1"), false);
  assert.equal(toolEvents(late.frames).some((f) => f.event.type === "tool_execution_end"), false);

  const snapAt = v.frames.findIndex((f) => f.type === "snapshot" && Array.isArray(f.messages) && f.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"));
  assert.ok(snapAt >= 0);
  assert.equal(toolEvents(v.frames.slice(snapAt + 1)).some((f) => f.event.toolCallId === "call_1"), false);
  assert.equal(relay.rooms.peek(ROOM).runningTools, running);
  assert.deepEqual(running.map((e) => e.toolCallId), ["call_1", "call_2"]);
});

test("still replays call_1 while online with no result yet", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  c.send({ type: "snapshot", room: ROOM, messages: [user("u1", 1)] });
  await v.type("snapshot", (f) => Array.isArray(f.messages) && f.messages.some((m) => m.role === "user"));

  const running = relay.rooms.peek(ROOM).runningTools;
  for (const name of ["late", "later"]) {
    const opened = await viewer(relay);
    t.after(() => opened.v.close());
    opened.v.send({ type: "subscribe", room: ROOM });
    const snap = await opened.v.type("snapshot");
    assert.equal(snap.messages.some((m) => m.role === "toolResult"), false, name);
    const start = await opened.v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
    assert.equal(start.event.toolName, "bash");
    assert.deepEqual(start.event.args, { command: "ls" });
    assert.equal(toolEvents(opened.v.frames).some((f) => f.event.type === "tool_execution_end"), false, name);
  }
  assert.equal(relay.rooms.peek(ROOM).runningTools, running);
  assert.deepEqual(running.map((e) => e.toolCallId), ["call_1"]);
});

test("still replays call_1 when snapshot read fails or room has no store", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  c.send({ type: "snapshot", room: ROOM, messages: [{ role: "toolResult", toolCallId: "call_1" }] });
  await v.type("snapshot", (f) => Array.isArray(f.messages) && f.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"));

  const room = relay.rooms.get(ROOM);
  const running = room.runningTools;
  room.store = { snapshot() { throw new Error("read failed"); } };
  const { v: thrown } = await viewer(relay);
  t.after(() => thrown.close());
  thrown.send({ type: "subscribe", room: ROOM });
  const thrownSnap = await thrown.type("snapshot");
  assert.ok(thrownSnap.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"));
  await thrown.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  assert.equal(toolEvents(thrown.frames).some((f) => f.event.type === "tool_execution_end"), false);

  room.store = { snapshot() { return null; } };
  const { v: empty } = await viewer(relay);
  t.after(() => empty.close());
  empty.send({ type: "subscribe", room: ROOM });
  await empty.type("snapshot");
  await empty.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  assert.equal(toolEvents(empty.frames).some((f) => f.event.type === "tool_execution_end"), false);
  assert.equal(room.runningTools, running);
});

test("sendCachedTools skips only by toolResult in snapshot; signature remains (ws, room, cfg)", () => {
  assert.equal(sendCachedTools.length, 3);
  const cfg = { maxSnapshotRecords: 20, maxPayloadBytes: 256 * 1024 };
  const tools = [
    { toolCallId: "call_1", fromStart: true, toolName: "bash", args: { command: "ls" }, partialResult: "part-1" },
    { toolCallId: "call_2", fromStart: true, toolName: "read", args: { path: "a" }, partialResult: "part-2" },
  ];
  const capture = () => {
    const frames = [];
    return {
      readyState: 1,
      bufferedAmount: 0,
      frames,
      send(data) { frames.push(JSON.parse(data)); },
    };
  };
  const room = { id: ROOM, online: true, runningTools: tools };
  const bare = capture();
  sendCachedTools(bare, room, cfg);
  assert.deepEqual(toolEvents(bare.frames).map((f) => [f.event.type, f.event.toolCallId]), [
    ["tool_execution_start", "call_1"],
    ["tool_execution_update", "call_1"],
    ["tool_execution_start", "call_2"],
    ["tool_execution_update", "call_2"],
  ]);

  room.store = { snapshot() { throw new Error("read failed"); } };
  const failed = capture();
  sendCachedTools(failed, room, cfg);
  assert.equal(toolEvents(failed.frames).some((f) => f.event.toolCallId === "call_1" && f.event.type === "tool_execution_start"), true);
  assert.equal(toolEvents(failed.frames).some((f) => f.event.type === "tool_execution_end"), false);

  room.store = { snapshot() { return null; } };
  const missing = capture();
  sendCachedTools(missing, room, cfg);
  assert.equal(toolEvents(missing.frames).filter((f) => f.event.toolCallId === "call_1").length, 2);

  room.store = { snapshot() { return { items: [] }; } };
  const none = capture();
  sendCachedTools(none, room, cfg);
  assert.equal(toolEvents(none.frames).some((f) => f.event.toolCallId === "call_1"), true);
  assert.equal(toolEvents(none.frames).some((f) => f.event.toolCallId === "call_2"), true);

  room.store = {
    snapshot() {
      return { items: [JSON.stringify({ role: "toolResult", toolCallId: "call_1" }), JSON.stringify({ role: "user" })] };
    },
  };
  const settled = capture();
  sendCachedTools(settled, room, cfg);
  assert.deepEqual(toolEvents(settled.frames).map((f) => [f.event.type, f.event.toolCallId]), [
    ["tool_execution_start", "call_2"],
    ["tool_execution_update", "call_2"],
  ]);
  assert.equal(room.runningTools, tools);
  assert.deepEqual(tools.map((e) => e.toolCallId), ["call_1", "call_2"]);
});

test("running tool startedAt: relay stamps on start and replays same anchor to late viewers", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  const before = Date.now();
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "sleep 30" } },
  });
  await v.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  const after = Date.now();

  const room = relay.rooms.peek(ROOM);
  assert.equal(room.runningTools.length, 1);
  const startedAt = room.runningTools[0].startedAt;
  assert.equal(typeof startedAt, "number");
  assert.ok(startedAt >= before && startedAt <= after, `startedAt=${startedAt} should fall in relay start receive window`);

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  const replay = await late.type("room_event", (f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  assert.equal(replay.event.startedAt, startedAt, "late viewer resumes from same anchor instead of zero");
  assert.deepEqual(replay.event.args, { command: "sleep 30" });
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);
});

test("sendCachedTools: replays startedAt only when recorded, never fabricates one", () => {
  const cfg = { maxSnapshotRecords: 20, maxPayloadBytes: 256 * 1024 };
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)); } };
  const room = {
    id: ROOM,
    online: true,
    runningTools: [
      { toolCallId: "call_1", fromStart: true, toolName: "bash", args: { command: "sleep 30" }, startedAt: 1700000000000 },
      { toolCallId: "call_2", fromStart: true, toolName: "read", args: { path: "a" } },
    ],
    store: { snapshot() { return { items: [] }; } },
  };
  sendCachedTools(ws, room, cfg);
  const start1 = frames.find((f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_1");
  const start2 = frames.find((f) => f.event.type === "tool_execution_start" && f.event.toolCallId === "call_2");
  assert.equal(start1.event.startedAt, 1700000000000);
  assert.equal("startedAt" in start2.event, false, "must not fabricate anchor when start time is absent");
});

test("sendCachedToolEnds: single frame with full entries, camelCase, no seq/rev or full output", () => {
  const cfg = { maxSnapshotRecords: 20, maxPayloadBytes: 256 * 1024 };
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)); } };
  const room = {
    id: ROOM,
    online: false, // offline room history stays viewable
    store: {
      toolEnds() {
        return [
          { toolCallId: "call_1", isError: true, exit_code: 124, wall_time_seconds: 30, termStatus: "timeout", endedAt: 1700000000000 },
          { toolCallId: "call_2", isError: false, exit_code: 0 },
        ];
      },
    },
  };
  sendCachedToolEnds(ws, room, cfg);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "room_event");
  assert.equal(frames[0].room, ROOM);
  assert.equal(frames[0].seq, undefined);
  assert.equal(frames[0].rev, undefined);
  assert.deepEqual(frames[0].event, {
    type: "tool_end_meta",
    entries: [
      { toolCallId: "call_1", exitCode: 124, wallTimeSeconds: 30, termStatus: "timeout", endedAt: 1700000000000, isError: true },
      { toolCallId: "call_2", exitCode: 0, isError: false },
    ],
    at: frames[0].event.at,
  });
  assert.equal(typeof frames[0].event.at, "number", "frame-level at helps UI adjust relay clock");
  assert.equal(JSON.stringify(frames[0]).includes("result"), false);
  assert.equal(JSON.stringify(frames[0]).includes("secret-output"), false);

  const empty = [];
  sendCachedToolEnds({ readyState: 1, bufferedAmount: 0, send(data) { empty.push(JSON.parse(data)); } }, { id: ROOM, store: { toolEnds() { return []; } } }, cfg);
  assert.deepEqual(empty, [], "no metadata emits no empty frame");
});

test("sendCachedToolEnds: chunks by maxPayloadBytes instead of dropping all 1200 entries", () => {
  const cfg = { maxPayloadBytes: 32 * 1024 };
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)); } };
  const metas = Array.from({ length: 1200 }, (_, i) => ({
    toolCallId: `call_${i}`,
    isError: i % 2 === 0,
    exit_code: i % 256,
    wall_time_seconds: i % 10,
    termStatus: i % 3 === 0 ? "timeout" : undefined,
    endedAt: 1700000000000 + i,
  }));
  const room = { id: ROOM, online: false, store: { toolEnds() { return metas; } } };
  sendCachedToolEnds(ws, room, cfg);
  assert.ok(frames.length > 1, "must split into multiple frames instead of dropping the batch");
  for (const frame of frames) {
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= cfg.maxPayloadBytes, "every frame fits within maxPayloadBytes");
    assert.equal(frame.event.type, "tool_end_meta");
  }
  const ids = frames.flatMap((frame) => frame.event.entries.map((entry) => entry.toolCallId));
  assert.equal(ids.length, metas.length, "all entries are sent");
  assert.equal(new Set(ids).size, metas.length);
  assert.equal(ids[0], "call_0");
  assert.equal(ids.at(-1), "call_1199");
  assert.equal(frames.every((frame) => frame.seq === undefined && frame.rev === undefined), true, "still omits seq/rev");
});

test("tool_end_meta: single entry after live end; full replay on late subscribe, duplicate end suppressed", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_end", message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", isError: true, content: [{ type: "text", text: "secret-output" }], timestamp: 1 } },
  });
  await v.type("room_event", (f) => f.event.type === "message_end");
  const endEvent = {
    type: "tool_execution_end",
    toolCallId: "call_1",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: "secret-output" }] },
    exit_code: 124,
    wall_time_seconds: 30,
    termStatus: "timeout",
  };
  c.send({ type: "event", room: ROOM, event: endEvent });
  const liveEnd = await v.type("room_event", (f) => f.event.type === "tool_execution_end");
  assert.equal(liveEnd.seq, undefined);
  assert.equal(liveEnd.event.result.content[0].text, "secret-output", "original live end frame stays intact");
  const liveMeta = await v.type("room_event", (f) => f.event.type === "tool_end_meta");
  assert.equal(liveMeta.seq, undefined);
  assert.equal(liveMeta.rev, undefined);
  assert.equal(liveMeta.event.entries.length, 1);
  const liveEntry = liveMeta.event.entries[0];
  assert.equal(liveEntry.toolCallId, "call_1");
  assert.equal(liveEntry.exitCode, 124);
  assert.equal(liveEntry.wallTimeSeconds, 30);
  assert.equal(liveEntry.termStatus, "timeout");
  assert.equal(liveEntry.isError, true);
  assert.equal(typeof liveEntry.endedAt, "number");
  assert.equal(typeof liveMeta.event.at, "number", "live frame carries relay timestamp for clock skew");

  // Duplicate end: original event broadcasts, metadata is not written or emitted twice.
  const metaCount = () => v.frames.filter((f) => f.type === "room_event" && f.event && f.event.type === "tool_end_meta").length;
  const before = metaCount();
  c.send({ type: "event", room: ROOM, event: endEvent });
  c.send({ type: "state", room: ROOM, busy: false });
  await v.type("room_state");
  assert.equal(metaCount(), before, "duplicate end does not write or emit twice");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  assert.ok(snap.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_1"), "message history follows transcript semantics");
  assert.equal(snap.messages.some((m) => m.type === "tool_end_meta"), false);
  const replay = await late.type("room_event", (f) => f.event.type === "tool_end_meta");
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);
  assert.equal(replay.event.entries.length, 1);
  assert.equal(replay.event.entries[0].toolCallId, "call_1");
  assert.equal(replay.event.entries[0].exitCode, 124);
  assert.equal(replay.event.entries[0].wallTimeSeconds, 30);
  assert.equal(replay.event.entries[0].termStatus, "timeout");
  assert.equal(replay.event.entries[0].isError, true);
  assert.equal("result" in replay.event.entries[0], false, "replay omits full output");
  assert.equal(JSON.stringify(replay).includes("secret-output"), false);

  // Delta reconnect via since must still replay metadata so old tool cards keep exit codes.
  const { v: reconnect } = await viewer(relay);
  t.after(() => reconnect.close());
  reconnect.send({ type: "subscribe", room: ROOM, since: { rev: snap.rev, seq: snap.seq } });
  const delta = await reconnect.type("snapshot");
  assert.equal(delta.delta, true, "should return delta snapshot");
  const deltaMeta = await reconnect.type("room_event", (f) => f.event.type === "tool_end_meta");
  assert.equal(deltaMeta.event.entries[0].toolCallId, "call_1");
  assert.equal(deltaMeta.event.entries[0].exitCode, 124);
  assert.equal(deltaMeta.seq, undefined);
});

test("tool_end_meta: still replays exit code/timeout from history after relay restart", async (t) => {
  const dir = tmpDir();
  const r1 = await boot(dir);
  const { c } = await local(r1);
  const { v } = await viewer(r1);
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "message_end", message: { role: "toolResult", toolCallId: "call_9", toolName: "bash", isError: true, content: [{ type: "text", text: "full-output" }], timestamp: 2 } },
  });
  c.send({
    type: "event",
    room: ROOM,
    event: { type: "tool_execution_end", toolCallId: "call_9", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "full-output" }] }, exit_code: 143, wall_time_seconds: 61.5, termStatus: "aborted" },
  });
  await v.type("room_event", (f) => f.event.type === "tool_end_meta");
  c.close();
  v.close();
  await r1.close();

  const r2 = await boot(dir);
  t.after(() => r2.close());
  const { c: c2 } = await local(r2);
  t.after(() => c2.close());
  const { v: v2 } = await viewer(r2);
  t.after(() => v2.close());
  v2.send({ type: "subscribe", room: ROOM });
  const snap = await v2.type("snapshot");
  assert.ok(snap.messages.some((m) => m.role === "toolResult" && m.toolCallId === "call_9"));
  const replay = await v2.type("room_event", (f) => f.event.type === "tool_end_meta");
  assert.deepEqual(replay.event.entries.map((e) => [e.toolCallId, e.exitCode, e.wallTimeSeconds, e.termStatus, e.isError]), [
    ["call_9", 143, 61.5, "aborted", true],
  ]);
  assert.equal(replay.seq, undefined, "replayed frame consumes no seq");
  assert.equal(JSON.stringify(replay).includes("full-output"), false);
});

const agentSnapshot = () => ({
  type: "agent_state",
  agents: [
    {
      id: "tc1:0",
      seq: 1,
      name: "Explore",
      description: "Inspect code",
      task: "Find data entry for terminal pill",
      status: "running",
      startedAt: 1700000000000,
      currentActivity: "$ rg terminal",
      recentItems: ["$ rg terminal", "read src/relay/useRelay.ts"],
      usage: { input: 10, output: 2 },
      model: "deepseek-chat",
      mode: "parallel",
      step: 1,
      depth: 1,
      parentAgentId: null,
    },
    { id: "tc1:1", seq: 2, name: "Reviewer", task: "Review interface", status: "succeeded", startedAt: 1700000000100, endedAt: 1700000000900, finalOutput: "ok" },
  ],
  at: 123,
});

test("agent_state: caches latest snapshot per room, replays on subscribe/delta; empty array clears without persisting", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  // Persist one message first so rev/seq exist for delta reconnect.
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("hi", 1) } });
  const stored = await v.type("room_event", (f) => f.event.type === "message_end");
  assert.ok(stored.seq > 0);

  const state = agentSnapshot();
  c.send({ type: "event", room: ROOM, event: state });
  const live = await v.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(live.event, state);
  assert.equal(live.seq, undefined);
  assert.equal(live.rev, undefined);
  assert.equal(relay.store.info(ROOM).seq, stored.seq, "agent_state does not enter store or consume seq");

  // Late viewer full subscribe: receives latest cached snapshot after snapshot.
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  const replay = await late.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(replay.event, state);
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);

  // Delta reconnect via since also replays cached snapshot.
  const { v: reconnect } = await viewer(relay);
  t.after(() => reconnect.close());
  reconnect.send({ type: "subscribe", room: ROOM, since: { rev: snap.rev, seq: snap.seq } });
  const delta = await reconnect.type("snapshot");
  assert.equal(delta.delta, true, "should return delta snapshot");
  const replayed = await reconnect.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(replayed.event, state);

  // Empty array clears cache; subsequent viewers receive empty snapshot.
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [], at: 124 } });
  const cleared = await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 0);
  assert.deepEqual(cleared.event, { type: "agent_state", agents: [], at: 124 });
  const { v: afterClear } = await viewer(relay);
  t.after(() => afterClear.close());
  afterClear.send({ type: "subscribe", room: ROOM });
  await afterClear.type("snapshot");
  const clearReplay = await afterClear.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(clearReplay.event, { type: "agent_state", agents: [], at: 124 });

  const file = relay.store._file(ROOM);
  assert.equal(fs.readFileSync(file, "utf8").includes("agent_state"), false, "agent_state is not persisted to disk");
});

test("agent_state: malformed frames keep previous snapshot; only empty array clears", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  const state = agentSnapshot();
  c.send({ type: "event", room: ROOM, event: state });
  await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 2);

  // Unrecognized entries are skipped individually; valid entry survives.
  const partial = [
    { id: "a3", seq: 3, name: "C", task: "partial frame", status: "running" },
    { name: "missing id" },
    { id: "bad2", status: "doing" },
  ];
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: partial } });

  // Malformed frames: missing agents / non-array / all entries invalid. Use message_end as ordering barrier.
  c.send({ type: "event", room: ROOM, event: { type: "agent_state" } });
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: "bad" } });
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [{ name: "missing id" }, { id: "x", status: "doing" }] } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("mark", 2) } });
  await v.type("room_event", (f) => f.event.type === "message_end");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  const replay = await late.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(replay.event, { type: "agent_state", agents: [partial[0]] }, "keeps prior valid snapshot and drops invalid entries");

  // After explicit clear, malformed frames must keep it empty rather than reviving stale state.
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [] } });
  await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 0);
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: {} } });
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [{ id: "x", status: "doing" }] } });
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("mark2", 3) } });
  await v.type("room_event", (f) => f.event.type === "message_end");
  const { v: afterBad } = await viewer(relay);
  t.after(() => afterBad.close());
  afterBad.send({ type: "subscribe", room: ROOM });
  await afterBad.type("snapshot");
  const badReplay = await afterBad.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(badReplay.event, { type: "agent_state", agents: [] });
});

test("agent_state: room_closed and extension instance replacement clear cache", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  const state = agentSnapshot();
  c.send({ type: "event", room: ROOM, event: state });
  await v.type("room_event", (f) => f.event.type === "agent_state" && Array.isArray(f.event.agents) && f.event.agents.length === 2);

  c.send({ type: "room_closed", room: ROOM });
  await v.type("room_offline");
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  await late.type("room_list");
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_state"), false);

  // Re-register (instance replacement), seed again, verify replay, then replace again to verify clear.
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-b" } });
  await c.type("room_registered");
  c.send({ type: "event", room: ROOM, event: state });
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const replay = await mid.type("room_event", (f) => f.event.type === "agent_state");
  assert.deepEqual(replay.event, state);

  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-c" } });
  await c.type("room_registered");
  const { v: after } = await viewer(relay);
  t.after(() => after.close());
  after.send({ type: "subscribe", room: ROOM });
  await after.type("snapshot");
  await after.type("room_list");
  assert.equal(after.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "agent_state"), false);
});

test("sendCachedAgentState: replays only when online, sends empty snapshots, omits seq/rev, skips oversized; non-droppable", () => {
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(s) { frames.push(JSON.parse(s)); } };
  const cfg = { maxPayloadBytes: 256 * 1024 };
  const agents = [{ id: "a1", seq: 1, name: "A", task: "t", status: "running" }];
  sendCachedAgentState(ws, { id: "r", online: true, agentState: { agents, at: 7 } }, cfg);
  assert.deepEqual(frames, [
    { type: "room_event", room: "r", event: { type: "agent_state", agents, at: 7 } },
  ]);
  frames.length = 0;
  sendCachedAgentState(ws, { id: "r", online: false, agentState: { agents } }, cfg);
  assert.equal(frames.length, 0, "offline room does not replay stale snapshot");
  sendCachedAgentState(ws, { id: "r", online: true }, cfg);
  assert.equal(frames.length, 0, "no cache fabricates nothing");
  sendCachedAgentState(ws, { id: "r", online: true, agentState: { agents: [] } }, cfg);
  assert.deepEqual(frames, [{ type: "room_event", room: "r", event: { type: "agent_state", agents: [] } }], "replays empty snapshot to clear");
  frames.length = 0;
  sendCachedAgentState(ws, { id: "r", online: true, agentState: { agents } }, { maxPayloadBytes: 10 });
  assert.equal(frames.length, 0, "skips oversized snapshot without disconnecting");
  assert.equal(DROPPABLE_LOCAL_EVENTS.has("agent_state"), false, "agent_state is a keyframe and must not be dropped as streaming delta");
});

test("conn.js: internal exception returns stable code and generic message; details only go to logs", () => {
  const { attachCommon } = require("../relay/conn.js");
  const { setQuiet } = require("../relay/util.js");
  const handlers = {};
  const sent = [];
  const fake = {
    readyState: 1,
    bufferedAmount: 0,
    _state: null,
    on(ev, fn) { handlers[ev] = fn; },
    send(data) { sent.push(JSON.parse(data)); },
    close() {},
  };
  attachCommon(fake, { rateBurst: 100, ratePerSec: 100 }, {
    onMessage() {
      throw new Error("ECONNREFUSED /secret/internal/path");
    },
  });
  const logs = [];
  const realLog = console.log;
  setQuiet(false);
  console.log = (...a) => logs.push(a.join(" "));
  try {
    handlers.message(Buffer.from(JSON.stringify({ type: "probe", id: "c1" })), false);
  } finally {
    console.log = realLog;
    setQuiet(true);
  }
  const err = sent.find((f) => f.type === "error");
  assert.ok(err, "must emit error frame");
  assert.equal(err.code, "server_error");
  assert.equal(err.id, "c1");
  assert.equal(err.message, "Server error while processing message", "must not expose raw internal exception");
  assert.equal(JSON.stringify(err).includes("secret"), false);
  assert.equal(JSON.stringify(err).includes("ECONNREFUSED"), false);
  assert.match(logs.join("\n"), /ECONNREFUSED \/secret\/internal\/path/, "detailed error still logged");
});

test("retention sweep cancels resend timers and clears waiters before deleting in-memory rooms", async t => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const relay = await boot(dataDir, { persistTranscripts: true });
  const { store, rooms } = relay;
  t.after(() => relay.close());
  const old = Date.now() - 45 * 86400000;
  const file = path.join(dataDir, ROOM + ".jsonl");
  fs.writeFileSync(file, "old\u005cn");
  fs.utimesSync(file, old / 1000, old / 1000);
  const room = rooms.get(ROOM);
  room.lastActivity = old;
  room.resendWaiters = [{}];
  room.resendTimer = setTimeout(() => assert.fail("orphan timer"), 60000);
  room.resendTimer.unref();
  const original = rooms.map.delete.bind(rooms.map);
  let checked = false;
  t.mock.method(rooms.map, "delete", id => {
    assert.equal(room.resendTimer, null);
    assert.deepEqual(room.resendWaiters, []);
    checked = true;
    return original(id);
  });
  const removed = await require("../relay/retention").sweepInBackground({ dataDir, rooms, store, retentionDays: 30 });
  assert(checked);
  assert.equal(removed, 1);
  assert(!rooms.peek(ROOM));
  assert(!fs.existsSync(file));
});

test("hardcoded error codes in relay source exist in protocol table", () => {
  const dir = path.join(__dirname, "..", "relay");
  const src = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  const used = new Set([...src.matchAll(/(?:errorFrame\(\s*|[cC]ode: )"([a-z][a-z0-9_]*)"/g)].map((m) => m[1]));
  assert.ok(used.size >= 15, "scan rule broke; only found: " + [...used].join(","));
  for (const code of used) assert.ok(code in PROTOCOL.errors, "missing from code table: " + code);
});

test("task_list_state: caches latest state per room, replays on subscribe/delta; empty list clears without persisting", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  // Persist one message first so rev/seq exist for delta reconnect.
  c.send({ type: "event", room: ROOM, event: { type: "message_end", message: user("hi", 1) } });
  const stored = await v.type("room_event", (f) => f.event.type === "message_end");
  assert.ok(stored.seq > 0);

  const tasks = [
    { id: "1", content: "Edit backend", status: "in_progress", activeForm: "Editing backend" },
    { id: "2", content: "Run tests", status: "pending" },
  ];
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks, source: "todo", at: 123 } });
  const live = await v.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(live.event, { type: "task_list_state", tasks, source: "todo", at: 123 });
  assert.equal(live.seq, undefined);
  assert.equal(live.rev, undefined);
  assert.equal(relay.store.info(ROOM).seq, stored.seq, "task_list_state does not enter store or consume seq");

  // Late viewer full subscribe: receives latest cached list after snapshot.
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  const snap = await late.type("snapshot");
  const replay = await late.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(replay.event, { type: "task_list_state", tasks, source: "todo", at: 123 });
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);

  // Delta reconnect via since also replays list.
  const { v: reconnect } = await viewer(relay);
  t.after(() => reconnect.close());
  reconnect.send({ type: "subscribe", room: ROOM, since: { rev: snap.rev, seq: snap.seq } });
  const delta = await reconnect.type("snapshot");
  assert.equal(delta.delta, true, "should return delta snapshot");
  const replayed = await reconnect.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(replayed.event.tasks, tasks);

  // Empty array clears cache; subsequent viewers see empty list.
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks: [] } });
  const cleared = await v.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(cleared.event, { type: "task_list_state", tasks: [] });
  const { v: afterClear } = await viewer(relay);
  t.after(() => afterClear.close());
  afterClear.send({ type: "subscribe", room: ROOM });
  await afterClear.type("snapshot");
  const clearReplay = await afterClear.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(clearReplay.event, { type: "task_list_state", tasks: [] });

  const file = relay.store._file(ROOM);
  const large = Array.from({ length: 160 }, (_, i) => ({ id: String(i), content: String(i), status: i === 159 ? "in_progress" : "completed" }));
  const taskEvent = (f) => f.event?.type === "task_list_state";
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks: large } });
  const window = (await v.type("room_event", taskEvent)).event;
  assert.deepEqual(window.progress, { total: 160, completed: 159 });
  assert.equal(window.tasks.length, 120);
  assert.equal(window.tasks.at(-1).id, "159");
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks: [null] } });
  c.send({ type: "event", room: ROOM, event: { type: "agent_state", agents: [] } });
  await v.type("room_event", f => f.event?.type === "agent_state");
  const { v: fresh } = await viewer(relay);
  t.after(() => fresh.close());
  fresh.send({ type: "subscribe", room: ROOM });
  await fresh.type("snapshot");
  assert.deepEqual((await fresh.type("room_event", taskEvent)).event, window);
  assert.equal(fs.readFileSync(file, "utf8").includes("task_list_state"), false, "task_list_state is not persisted to disk");
});

test("task_list_state: room_closed and extension instance replacement clear cache", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  const tasks = [{ id: "1", content: "Edit backend", status: "pending" }];
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks, source: "todo" } });
  await v.type("room_event", (f) => f.event.type === "task_list_state");

  c.send({ type: "room_closed", room: ROOM });
  await v.type("room_offline");
  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  await late.type("room_list");
  assert.equal(late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "task_list_state"), false);

  // Re-register (instance replacement), seed again, verify replay, then replace again to verify clear.
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-b" } });
  await c.type("room_registered");
  c.send({ type: "event", room: ROOM, event: { type: "task_list_state", tasks, source: "todo" } });
  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const replay = await mid.type("room_event", (f) => f.event.type === "task_list_state");
  assert.deepEqual(replay.event.tasks, tasks);

  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-c" } });
  await c.type("room_registered");
  const { v: after } = await viewer(relay);
  t.after(() => after.close());
  after.send({ type: "subscribe", room: ROOM });
  await after.type("snapshot");
  await after.type("room_list");
  assert.equal(after.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "task_list_state"), false);
});

test("sendCachedTaskList: replays only online rooms, sends empty list, omits seq/rev, skips oversized", () => {
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(s) { frames.push(JSON.parse(s)); } };
  const cfg = { maxPayloadBytes: 256 * 1024 };
  sendCachedTaskList(ws, { id: "r", online: true, taskList: { tasks: [], source: "plan", at: 7 } }, cfg);
  assert.deepEqual(frames, [
    { type: "room_event", room: "r", event: { type: "task_list_state", tasks: [], source: "plan", at: 7 } },
  ]);
  frames.length = 0;
  sendCachedTaskList(ws, { id: "r", online: false, taskList: { tasks: [{ id: "1", content: "x", status: "pending" }] } }, cfg);
  assert.equal(frames.length, 0, "offline room does not replay stale list");
  sendCachedTaskList(ws, { id: "r", online: true }, cfg);
  assert.equal(frames.length, 0, "no cache fabricates nothing");
  sendCachedTaskList(ws, { id: "r", online: true, taskList: { tasks: [{ id: "1", content: "x", status: "pending" }] } }, { maxPayloadBytes: 10 });
  assert.equal(frames.length, 0, "skips oversized list without disconnecting");
  const previous = { id: "secret name", content: "private", activeForm: "private activity", status: "in_progress" };
  sendCachedTaskList(ws, { id: "r", online: true, taskList: { tasks: [previous] }, store: { encInfo: () => ({}) } }, cfg);
  assert.deepEqual(frames[0].event, {
    type: "task_list_state", redacted: true, tasks: [{ id: "1", content: "Task 1", status: "in_progress" }],
  });
  assert.equal(previous.id, "secret name");
});

test("sendCachedRemoteQueue: skips offline rooms, replays online with cached timestamp", () => {
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(s) { frames.push(JSON.parse(s)); } };
  const cfg = { maxPayloadBytes: 256 * 1024 };
  const cached = { rev: 2, items: [{ id: "rq_1", segment: "steer", source: "web", text: "x", images: [], status: "pending", at: 5 }], at: 99 };
  sendCachedRemoteQueue(ws, { id: "r", online: false, remoteQueue: cached }, cfg);
  assert.equal(frames.length, 0, "offline room does not replay stale queue");
  sendCachedRemoteQueue(ws, { id: "r", online: true, remoteQueue: cached }, cfg);
  assert.deepEqual(frames, [{
    type: "room_event",
    room: "r",
    event: { type: "remote_queue_state", rev: 2, items: cached.items, at: 99 },
  }]);
});


test("remote_queue_state: caches full state per room, replays to new viewers, clears on room_closed without persisting", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  const longText = "r".repeat(9000);
  c.send({
    type: "event",
    room: ROOM,
    event: {
      type: "remote_queue_state",
      rev: 3,
      items: [
        {
          id: "rq_111111111111",
          segment: "steer",
          source: "web",
          text: longText,
          images: [{ mimeType: "image/png", bytes: 2048 }],
          status: "pending",
          at: 100,
          cid: "cid-1",
          junk: "must not enter cache",
        },
        { id: "bad", segment: "wrong", status: "pending" },
        { id: "rq_222222222222", segment: "follow_up", source: "web", text: "second item", images: [], status: "injected", at: 101, injectedAt: 102 },
      ],
    },
  });
  const live = await v.type("room_event", (f) => f.event.type === "remote_queue_state");
  assert.equal(live.seq, undefined, "state frame does not enter store");
  assert.equal(live.rev, undefined);
  assert.equal(live.event.rev, 3);
  assert.equal(live.event.items.length, 2, "invalid items are filtered out");
  assert.equal(live.event.items[0].text.length, 8000, "body truncated to cache cap");
  assert.equal("junk" in live.event.items[0], false);
  assert.deepEqual(live.event.items[0].images, [{ mimeType: "image/png", bytes: 2048 }]);

  const { v: mid } = await viewer(relay);
  t.after(() => mid.close());
  mid.send({ type: "subscribe", room: ROOM });
  await mid.type("snapshot");
  const replay = await mid.type("room_event", (f) => f.event.type === "remote_queue_state");
  assert.equal(replay.seq, undefined);
  assert.equal(replay.rev, undefined);
  assert.deepEqual(replay.event.items.map((item) => item.id), ["rq_111111111111", "rq_222222222222"]);
  assert.equal(replay.event.items[0].cid, "cid-1");

  const seqBefore = relay.store.info(ROOM).seq;
  c.send({ type: "room_closed", room: ROOM });
  const offline = await v.type("room_offline");
  const offAt = v.frames.indexOf(offline);
  const empty = v.frames.find(
    (f, i) => i < offAt && f.type === "room_event" && f.event && f.event.type === "remote_queue_state" && f.event.items.length === 0,
  );
  assert.ok(empty, "empty remote_queue_state emitted before room_offline");
  assert.equal(empty.event.rev, 0);
  assert.equal(empty.seq, undefined);
  assert.equal(relay.store.info(ROOM).seq, seqBefore, "state frame does not write store");

  const { v: late } = await viewer(relay);
  t.after(() => late.close());
  late.send({ type: "subscribe", room: ROOM });
  await late.type("snapshot");
  assert.equal(
    late.frames.some((f) => f.type === "room_event" && f.event && f.event.type === "remote_queue_state"),
    false,
    "cache cleared after room close; stale state is not replayed",
  );
});

/* ---------------- O2 dialog response (round 2 R2-1) ---------------- */

test("O2 gate: pushes dialog_gate on subscriber count 0 <-> >0; replays current value on register", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  // Replayed on register: no viewers yet -> hasViewers:false.
  const gate0 = await c.type("dialog_gate");
  assert.equal(gate0.hasViewers, false);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  const gate1 = await c.type("dialog_gate", (f) => f.hasViewers === true);
  assert.equal(gate1.room, ROOM);
  v.send({ type: "unsubscribe", room: ROOM });
  const gate2 = await c.type("dialog_gate", (f) => f.hasViewers === false);
  assert.equal(gate2.hasViewers, false, "last viewer unsubscribe closes gate");
});

test("O2 answer flow: forwards viewer answer to bridge, correlates receipt to ack; denied close broadcast preserves reason/note", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-a", kind: "confirm", title: "Drop database?", answerable: true, timeout: 120000, startedAt: 1000 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-a");

  v.send({ type: "dialog_answer", id: "ans-q1", room: ROOM, dialogId: "dlg-a", action: "deny", note: "Back up first" });
  const fwd = await c.type("dialog_answer");
  assert.equal(fwd.dialogId, "dlg-a");
  assert.equal(fwd.action, "deny");
  assert.equal(fwd.note, "Back up first");
  assert.equal(typeof fwd.aid, "string");
  c.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-a", ok: true });
  const ack = await v.type("ack", (f) => f.id === "ans-q1");
  assert.equal(ack.ok, true);

  // Post-decision close broadcast preserves reason/note for denied UI state.
  c.send({ type: "event", room: ROOM, event: { type: "dialog_close", dialogId: "dlg-a", outcome: "resolved", reason: "denied", note: "Back up first" } });
  const close = await v.type("room_event", (f) => f.event.type === "dialog_close" && f.event.dialogId === "dlg-a");
  assert.equal(close.event.reason, "denied");
  assert.equal(close.event.note, "Back up first");
});

test("O2 answer validation: missing/observe-only dialog returns dialog_gone without forwarding; bad action returns bad_args; bridge gone passes through", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  // Observe-only dialog (no answerable): not answerable.
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-obs", kind: "confirm", title: "Observe", startedAt: 5 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-obs");
  v.send({ type: "dialog_answer", id: "g1", room: ROOM, dialogId: "dlg-obs", action: "allow" });
  const e1 = await v.type("error", (f) => f.id === "g1");
  assert.equal(e1.code, "dialog_gone");

  // Nonexistent dialogId.
  v.send({ type: "dialog_answer", id: "g2", room: ROOM, dialogId: "dlg-nope", action: "allow" });
  const e2 = await v.type("error", (f) => f.id === "g2");
  assert.equal(e2.code, "dialog_gone");

  // Answerable dialog + invalid action -> bad_args (not forwarded).
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-b", kind: "confirm", title: "Prompt", answerable: true, startedAt: 6 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-b");
  v.send({ type: "dialog_answer", id: "g3", room: ROOM, dialogId: "dlg-b", action: "remember" });
  const e3 = await v.type("error", (f) => f.id === "g3");
  assert.equal(e3.code, "bad_args", "Allow & remember not supported in phase 1");

  // Bridge replies gone (already answered elsewhere) -> viewer receives dialog_gone.
  v.send({ type: "dialog_answer", id: "g4", room: ROOM, dialogId: "dlg-b", action: "allow" });
  const fwd = await c.type("dialog_answer", (f) => f.dialogId === "dlg-b");
  c.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-b", ok: false, code: "dialog_gone" });
  const e4 = await v.type("error", (f) => f.id === "g4");
  assert.equal(e4.code, "dialog_gone");
});

test("O2 acceptance: unanswered dialog replays on viewer reconnect with answerable and startedAt intact and stays answerable", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-r", kind: "select", title: "Pick", options: ["A", "B"], answerable: true, timeout: 120000, startedAt: 4242 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-r");
  v.close(); // simulate refresh

  const { v: v2 } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => v2.close());
  v2.send({ type: "subscribe", room: ROOM });
  await v2.type("snapshot");
  const cached = await v2.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-r");
  assert.equal(cached.event.answerable, true, "replay preserves answerable");
  assert.equal(cached.event.startedAt, 4242, "startedAt does not reset so remaining timeout stays accurate");
  assert.equal(cached.event.timeout, 120000);

  // Answering after replay completes the round trip.
  v2.send({ type: "dialog_answer", id: "r1", room: ROOM, dialogId: "dlg-r", action: "submit", value: "B" });
  const fwd = await c.type("dialog_answer", (f) => f.dialogId === "dlg-r");
  assert.equal(fwd.action, "submit");
  assert.equal(fwd.value, "B");
  c.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-r", ok: true });
  const ack = await v2.type("ack", (f) => f.id === "r1");
  assert.equal(ack.ok, true);
});

test("O2 switch delivery: relay caches switch value and re-sends it with gate state on bridge reconnect", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const first = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  v.send({ type: "dialog_answer_switch", id: "sw1", room: ROOM, enabled: true });
  const ack = await v.type("ack", (f) => f.id === "sw1");
  assert.equal(ack.ok, true);
  const fwd = await first.c.type("dialog_answer_switch");
  assert.equal(fwd.enabled, true, "online bridge receives switch immediately");

  // Bridge reconnects: relay re-sends saved switch and current gate (viewer still subscribed -> true).
  first.c.close();
  await v.type("room_offline");
  const second = await local(relay);
  t.after(() => second.c.close());
  const reGate = await second.c.type("dialog_gate");
  assert.equal(reGate.hasViewers, true);
  const reSwitch = await second.c.type("dialog_answer_switch");
  assert.equal(reSwitch.enabled, true, "bridge reconnect receives saved switch automatically");
});

test("G1/G2 switch delivery: relay saves current values (full approval gate config) and re-sends on bridge reconnect", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const first = await local(relay);
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");

  v.send({ type: "ask_user_switch", id: "ask1", room: ROOM, enabled: true });
  const ack1 = await v.type("ack", (f) => f.id === "ask1");
  assert.equal(ack1.ok, true);
  const fwdAsk = await first.c.type("ask_user_switch");
  assert.equal(fwdAsk.enabled, true, "online bridge receives G1 switch immediately");

  v.send({ type: "approval_gate_switch", id: "gate1", room: ROOM, enabled: true, tier: "list", tools: ["bash", 42, ""] });
  const ack2 = await v.type("ack", (f) => f.id === "gate1");
  assert.equal(ack2.ok, true);
  const fwdGate = await first.c.type("approval_gate_switch");
  assert.equal(fwdGate.enabled, true);
  assert.equal(fwdGate.tier, "list");
  assert.deepEqual(fwdGate.tools, ["bash"], "keeps only valid non-empty strings in tools");

  // Invalid tier is stripped before forwarding; saved value updates accordingly.
  v.send({ type: "approval_gate_switch", id: "gate2", room: ROOM, enabled: false, tier: "bogus" });
  await v.type("ack", (f) => f.id === "gate2");
  const fwdGate2 = await first.c.type("approval_gate_switch");
  assert.equal(fwdGate2.enabled, false);
  assert.equal(fwdGate2.tier, undefined, "invalid tier stripped by relay");

  // Missing room returns no_room just like dialog_answer_switch.
  v.send({ type: "ask_user_switch", id: "askX", room: "no-such-room", enabled: true });
  const ackX = await v.type("ack", (f) => f.id === "askX");
  assert.equal(ackX.ok, false);
  assert.equal(ackX.code, "no_room");

  // Bridge reconnects: relay re-sends both saved frames.
  first.c.close();
  await v.type("room_offline");
  const second = await local(relay);
  t.after(() => second.c.close());
  const reAsk = await second.c.type("ask_user_switch");
  assert.equal(reAsk.enabled, true, "G1 re-sent on reconnect");
  const reGate = await second.c.type("approval_gate_switch");
  assert.equal(reGate.enabled, false, "G2 re-sent with latest saved value");
  assert.equal(reGate.tier, undefined);
});

test("O2 receipt fallback: bridge disconnects after answer forward -> waiting viewer receives dialog_gone immediately", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  const { v } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-x", kind: "confirm", title: "Prompt", answerable: true, startedAt: 7 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-x");
  v.send({ type: "dialog_answer", id: "x1", room: ROOM, dialogId: "dlg-x", action: "allow" });
  await c.type("dialog_answer");
  c.close(); // bridge disconnects without replying
  const err = await v.type("error", (f) => f.id === "x1");
  assert.equal(err.code, "dialog_gone");
});

test("sendCachedDialogs: strips answerable per connection cap (A-6 unit) without mutating cached slot", () => {
  const cfg = { maxPayloadBytes: 256 * 1024 };
  const room = { id: "r", online: true, dialogs: { d1: { type: "dialog_open", dialogId: "d1", kind: "confirm", title: "Prompt", answerable: true, startedAt: 3 } } };
  const framesOld = [];
  const oldWs = { readyState: 1, bufferedAmount: 0, send(s) { framesOld.push(JSON.parse(s)); } };
  sendCachedDialogs(oldWs, room, cfg);
  assert.equal(framesOld.length, 1);
  assert.equal("answerable" in framesOld[0].event, false, "without cap: replay strips answerable");
  assert.equal(framesOld[0].event.title, "Prompt", "observe-only card still sent");
  const framesCap = [];
  const capWs = { readyState: 1, bufferedAmount: 0, _state: { caps: new Set(["dialog.respond"]) }, send(s) { framesCap.push(JSON.parse(s)); } };
  sendCachedDialogs(capWs, room, cfg);
  assert.equal(framesCap[0].event.answerable, true, "with cap: replay preserves answerable");
  assert.equal(room.dialogs.d1.answerable, true, "strips a copy, never mutates cached slot");
});

test("A-6 cap gate: old client gets observe-only dialog live/replayed; answers return dialog_gone without forwarding", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v: vCap } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => vCap.close());
  const { v: vOld } = await viewer(relay);
  t.after(() => vOld.close());
  vCap.send({ type: "subscribe", room: ROOM });
  vOld.send({ type: "subscribe", room: ROOM });
  await vCap.type("snapshot");
  await vOld.type("snapshot");

  // Live: same dialog_open keeps answerable for cap client, strips it for old client.
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-cap", kind: "confirm", title: "Answerable prompt", answerable: true, startedAt: 42 } });
  const liveCap = await vCap.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-cap");
  assert.equal(liveCap.event.answerable, true);
  const liveOld = await vOld.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-cap");
  assert.equal("answerable" in liveOld.event, false, "old client live frame must omit answerable");
  assert.equal(liveOld.event.title, "Answerable prompt", "card body preserved");
  assert.equal(liveOld.event.kind, "confirm");

  // Old client answer: returns dialog_gone immediately without forwarding or waiter.
  vOld.send({ type: "dialog_answer", id: "cap1", room: ROOM, dialogId: "dlg-cap", action: "allow" });
  const e = await vOld.type("error", (f) => f.id === "cap1");
  assert.equal(e.code, "dialog_gone");
  assert.equal(c.frames.some((f) => f.type === "dialog_answer"), false, "uncapped answer must not forward to bridge");

  // Replay: late old client receives stripped slot; late cap client receives full slot.
  const { v: lateOld } = await viewer(relay);
  t.after(() => lateOld.close());
  lateOld.send({ type: "subscribe", room: ROOM });
  await lateOld.type("snapshot");
  const reOld = await lateOld.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-cap");
  assert.equal("answerable" in reOld.event, false, "replay also strips answerable");
  assert.equal(reOld.event.startedAt, 42);
  const { v: lateCap } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => lateCap.close());
  lateCap.send({ type: "subscribe", room: ROOM });
  await lateCap.type("snapshot");
  const reCap = await lateCap.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-cap");
  assert.equal(reCap.event.answerable, true, "replay preserves answerable with cap");
});

test("G3 multiselect: sendCachedDialogs replay gating -- respond+multiselect keeps answerable, min/max stay", () => {
  const cfg = { maxPayloadBytes: 256 * 1024 };
  const room = { id: "r", online: true, dialogs: { m1: { type: "dialog_open", dialogId: "m1", kind: "multiselect", title: "Multi-select", options: ["A", "B"], minSelect: 1, maxSelect: 2, answerable: true, startedAt: 7 } } };
  const mk = (caps) => {
    const frames = [];
    const ws = { readyState: 1, bufferedAmount: 0, _state: { caps: new Set(caps) }, send(s) { frames.push(JSON.parse(s)); } };
    sendCachedDialogs(ws, room, cfg);
    return frames;
  };
  const respondOnly = mk(["dialog.respond"]);
  assert.equal("answerable" in respondOnly[0].event, false, "respond only: strips answerable on multiselect replay");
  assert.equal(respondOnly[0].event.minSelect, 1, "observe-only card retains min/max");
  assert.equal(respondOnly[0].event.maxSelect, 2);
  const both = mk(["dialog.respond", "dialog.multiselect"]);
  assert.equal(both[0].event.answerable, true, "both caps: keeps answerable on replay");
  assert.equal(room.dialogs.m1.answerable, true, "cached slot untouched");
});

test("G3 multiselect flow: live gating split, values clamped on forward, missing multiselect cap returns dialog_gone", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v: vFull } = await viewer(relay, undefined, { caps: ["dialog.respond", "dialog.multiselect"] });
  t.after(() => vFull.close());
  const { v: vHalf } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => vHalf.close());
  vFull.send({ type: "subscribe", room: ROOM });
  vHalf.send({ type: "subscribe", room: ROOM });
  await vFull.type("snapshot");
  await vHalf.type("snapshot");

  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-m", kind: "multiselect", title: "Choose", options: ["A", "B", "C"], minSelect: 1, maxSelect: 2, answerable: true, timeout: 120000, startedAt: 1000 } });
  const liveFull = await vFull.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-m");
  assert.equal(liveFull.event.answerable, true, "dual-cap client receives answerable multiselect card");
  assert.equal(liveFull.event.minSelect, 1);
  assert.equal(liveFull.event.maxSelect, 2);
  const liveHalf = await vHalf.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-m");
  assert.equal("answerable" in liveHalf.event, false, "respond-only client receives observe-only card");
  assert.deepEqual(liveHalf.event.options, ["A", "B", "C"], "observe-only card retains options and bounds");

  // Half-cap client answer: dialog_gone without forwarding.
  vHalf.send({ type: "dialog_answer", id: "h1", room: ROOM, dialogId: "dlg-m", action: "submit", values: ["A"] });
  const eHalf = await vHalf.type("error", (f) => f.id === "h1");
  assert.equal(eHalf.code, "dialog_gone");
  assert.equal(c.frames.some((f) => f.type === "dialog_answer"), false, "half-cap multiselect answer must not forward");

  // Full-cap client answer: values clamped by limits (<=80 chars each, <=20 items).
  const long = "L".repeat(100);
  const many = Array.from({ length: 25 }, (_, i) => "item" + i);
  vFull.send({ type: "dialog_answer", id: "f1", room: ROOM, dialogId: "dlg-m", action: "submit", values: [long, ...many] });
  const fwd = await c.type("dialog_answer", (f) => f.dialogId === "dlg-m");
  assert.equal(fwd.values.length, 20, "values count clamped by dialogOptionsMax");
  assert.equal(fwd.values[0].length, 80, "each item truncated by dialogOptionChars");
  assert.equal("value" in fwd, false, "multiselect answer omits single value");
  c.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-m", ok: true });
  const ack = await vFull.type("ack", (f) => f.id === "f1");
  assert.equal(ack.ok, true);
});

test("A-3 defense-in-depth sanitization: dialog_close note from bridge is stripped of control chars and truncated at relay egress", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  const dirty = "x".repeat(400) + String.fromCharCode(7) + "z".repeat(150);
  c.send({ type: "event", room: ROOM, event: { type: "dialog_close", dialogId: "dlg-n", outcome: "resolved", reason: "denied", note: dirty } });
  const close = await v.type("room_event", (f) => f.event.type === "dialog_close" && f.event.dialogId === "dlg-n");
  assert.equal(typeof close.event.note, "string");
  assert.ok(close.event.note.length <= 500, "note truncated by dialogNoteMax at egress");
  const hasCtrl = [...close.event.note].some((ch) => { const cp = ch.codePointAt(0); return cp < 0x20 || cp === 0x7f; });
  assert.equal(hasCtrl, false, "control characters stripped");
  assert.ok(close.event.note.startsWith("xxx"), "normal text preserved");
  assert.ok(close.event.note.endsWith("z"), "truncation runs after stripping so trailing normal text survives");
});

test("A-2 mismatched receipt source: ignored and immediately resolves viewer with dialog_gone instead of 15s timeout", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { c } = await local(relay);
  t.after(() => c.close());
  const { v } = await viewer(relay, undefined, { caps: ["dialog.respond"] });
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("snapshot");
  c.send({ type: "event", room: ROOM, event: { type: "dialog_open", dialogId: "dlg-m", kind: "confirm", title: "Prompt", answerable: true, startedAt: 9 } });
  await v.type("room_event", (f) => f.event.type === "dialog_open" && f.event.dialogId === "dlg-m");
  v.send({ type: "dialog_answer", id: "m1", room: ROOM, dialogId: "dlg-m", action: "allow" });
  const fwd = await c.type("dialog_answer", (f) => f.dialogId === "dlg-m");

  // Another bridge connection (different room) replies with the same aid: source mismatches waiter's bridge.
  const other = client(relay.localPort);
  t.after(() => other.close());
  await other.opened;
  other.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await other.type("auth_result");
  other.send({ type: "room_register", room: { id: "room-other", label: "o", cwd: "/tmp", epoch: 1, instance: "inst-b" } });
  await other.type("room_registered");
  other.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-m", ok: true });

  // Viewer immediately receives dialog_gone instead of waiting 15s for timeout.
  const err = await v.type("error", (f) => f.id === "m1", 2500);
  assert.equal(err.code, "dialog_gone");

  // Waiter is gone: subsequent valid reply from real bridge produces no ack.
  c.send({ type: "dialog_answer_result", aid: fwd.aid, dialogId: "dlg-m", ok: true });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(v.frames.some((f) => f.type === "ack" && f.id === "m1"), false);
});

/* ======================================================================
 * P9 B: consistent deletion across clients (relay side: routeDeleteSession / purgeSessions / session_removed)
 * P9 C: list_dirs routing / routeHarness browse root allowlist / new devices[] fields
 * ==================================================================== */

/** Capable device window (attach): caps declare device-side capabilities (session.files / fs.browse). */
async function attachWindow(relay, device, caps = []) {
  const w = client(relay.localPort);
  await w.opened;
  w.send({
    type: "auth", role: "local", token: LOCAL_TOKEN, proto: 4, caps,
    client: { kind: "attach", version: "4.0.0", platform: device.platform || "macos" },
  });
  await w.type("auth_result");
  w.send({ type: "device_register", device });
  // Successful device_register emits a room_list to the attach socket used as a sync barrier.
  await w.wait((f) => f.type === "room_list", 3000, "device window room_list");
  return w;
}

/** Extension side: one socket registering a room (optionally with deviceId). */
async function extensionRoom(relay, roomId, { deviceId, cwd = "/tmp", label = roomId } = {}) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  const room = { id: roomId, label, cwd, epoch: 1, instance: "inst-" + roomId };
  if (deviceId) room.deviceId = deviceId;
  c.send({ type: "room_register", room });
  const reg = await c.type("room_registered");
  return { c, reg };
}

/** Poll until an in-memory condition holds (used in B/C cases to inspect server state). */
async function until(fn, what, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for: " + what);
}

/** Seed an index row via full attach manifest (scope:"device" + root uses P9 B reconcile path). */
async function seedIndexSession(win, deviceId, session, root = "/sessions") {
  win.send({
    type: "session_manifest",
    deviceId,
    full: true,
    scope: "device",
    root,
    updatedAt: Date.now(),
    sessions: [session],
  });
  await win.wait((f) => f.type === "room_list", 3000, "room_list after manifest");
}

/** Seed server copies for a session: offline room + transcript file (plus optional archive). Returns file path. */
async function seedCopies(relay, { sessionId, deviceId, messages = [user("hi", 1)] }) {
  const room = relay.rooms.get(sessionId); // offline room entry
  room.label = "S-" + sessionId;
  room.deviceId = deviceId || null;
  relay.store.seedOrMerge(sessionId, messages);
  relay.store.flushAll();
  const file = relay.store._file(sessionId);
  assert.equal(fs.existsSync(file), true, "transcript file persisted");
  return file;
}

const sessionPathOf = (sessionId, dir = "--proj--") => `/sessions/${dir}/1700000000000_${sessionId}.jsonl`;

test("delete route 1 (attach): with session.files, routes by sessionId, clears all server copies, and broadcasts session_removed", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-attach";
  const SID = "session-del-attach";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, ["session.files", "fs.browse"]);
  t.after(() => win.close());
  await seedIndexSession(win, DEV, {
    id: SID, path: sessionPathOf(SID), cwd: "/w/proj", name: "S1", firstMessage: "hi", messageCount: 3, updatedAt: Date.now(),
  });
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  win.send({ type: "session_archive", deviceId: DEV, session: { id: SID, messages: [{ role: "user", text: "hi" }] } });
  await until(() => relay.devices.get(DEV).archives && relay.devices.get(DEV).archives.has(SID), "session archive");

  const { v: v1 } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  const { v: v2 } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => { v1.close(); v2.close(); });
  v1.send({ type: "command", id: "del-a1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const fwd = await win.type("command", (f) => f.command === "delete_session");
  assert.deepEqual(fwd.args, { sessionId: SID, pathHint: sessionPathOf(SID) }, "attach route sends sessionId with index path as pathHint (P1-3)");
  assert.equal(fwd.timeoutMs, 30000, "SESSION_OP_COMMANDS uses 30s timeout");
  win.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "deleted", method: "trash" } });

  const ack = await v1.type("ack", (f) => f.id === "del-a1");
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.data, { status: "deleted", method: "trash" });

  // Verify cleanup: room / in-memory & on-disk transcript / archive / index tombstone.
  assert.equal(relay.rooms.peek(SID), null, "offline room removed from roster");
  assert.equal(relay.store.exists(SID), false, "session removed from store");
  assert.equal(fs.existsSync(roomFile), false, "transcript file deleted from data/rooms");
  assert.equal(relay.devices.get(DEV).archives.has(SID), false, "session archive removed");
  const row = relay.index.getSession("admin", DEV, SID);
  assert.ok(row, "tombstone row kept in index");
  assert.equal(row.deleted, true);
  assert.equal(row.name, undefined, "tombstone drops name");
  assert.equal(row.firstMessage, undefined);
  assert.equal(row.path, undefined, "tombstone drops path");
  assert.equal(row.cwd, undefined);

  // Both viewers declaring session.purge receive broadcast; room_list drops the room.
  for (const v of [v1, v2]) {
    const removed = await v.type("session_removed", (f) => Array.isArray(f.ids) && f.ids.includes(SID));
    assert.equal(removed.deviceId, DEV);
  }
  const list = await v1.wait((f) => f.type === "room_list" && Array.isArray(f.rooms) && !f.rooms.some((r) => r.id === SID), 3000, "room_list after purge");
  assert.ok(list);
});

test("delete route 2 (same-cwd room): without session.files, routes to online room in same cwd (legacy R25 path)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-room";
  const SID = "session-del-room";
  const RUN = "room-running-del";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  t.after(() => win.close());
  const { c: ext } = await extensionRoom(relay, RUN, { deviceId: DEV, cwd: "/w/proj" });
  t.after(() => ext.close());
  const pathOf = sessionPathOf(SID, "--w-proj--");
  await seedIndexSession(win, DEV, { id: SID, path: pathOf, cwd: "/w/proj", name: "S2", updatedAt: Date.now() });
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });

  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());
  v.send({ type: "command", id: "del-b1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const fwd = await ext.type("command", (f) => f.command === "delete_session");
  assert.equal(fwd.args.sessionPath, pathOf, "extension route sends sessionPath");
  assert.equal(fwd.room, RUN, "routed to online room in same cwd");
  ext.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "deleted", method: "unlink" } });
  const ack = await v.type("ack", (f) => f.id === "del-b1");
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.data, { status: "deleted", method: "unlink" });
  assert.equal(relay.store.exists(SID), false);
  assert.equal(fs.existsSync(roomFile), false);
  assert.equal(relay.index.getSession("admin", DEV, SID).deleted, true);
  await v.type("session_removed", (f) => f.ids.includes(SID));
});

test("delete route 3 (offline): returns device_offline; route 4 (old attach): returns device_update_required", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-offline";
  const SID = "session-del-offline";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  await seedIndexSession(win, DEV, { id: SID, path: sessionPathOf(SID), cwd: "/w/proj", updatedAt: Date.now() });
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  // 4: device online without session.files and with no same-cwd online room.
  v.send({ type: "command", id: "del-c1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const needUpdate = await v.type("ack", (f) => f.id === "del-c1");
  assert.equal(needUpdate.ok, false);
  assertCoded(needUpdate, "device_update_required");

  // 3: device offline.
  win.close();
  await until(() => !relay.devices.get(DEV).online, "window offline");
  v.send({ type: "command", id: "del-c2", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const offline = await v.type("ack", (f) => f.id === "del-c2");
  assert.equal(offline.ok, false);
  assertCoded(offline, "device_offline");
  assert.equal(relay.store.exists(SID), false, "rejected delete has no side effects");
  assert.equal(relay.index.getSession("admin", DEV, SID).deleted, false, "index row untouched (no tombstone)");
});

test("delete: running session (matching online room id) returns session_running without cleanup", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-running";
  const SID = "session-running";
  const { c: ext } = await extensionRoom(relay, SID, { deviceId: DEV, cwd: "/w/proj" });
  t.after(() => ext.close());
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "del-run", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const ack = await v.type("ack", (f) => f.id === "del-run");
  assert.equal(ack.ok, false);
  assertCoded(ack, "session_running");
  assert.deepEqual(ack.error, PROTOCOL.errors.session_running.message);
  assert.ok(relay.rooms.peek(SID) && relay.rooms.peek(SID).online, "online room stays untouched");
});

test("delete (P1-2): missing index row delegates to attach by id first; purges only after already_deleted reply", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-gone";
  const SID = "session-gone";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, ["session.files"]);
  t.after(() => win.close());
  // Copies exist without an index row (manifest pending or different account): must not assume deleted.
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  win.send({ type: "session_archive", deviceId: DEV, session: { id: SID, messages: [{ role: "user", text: "hi" }] } });
  await until(() => { const a = relay.devices.get(DEV).archives; return !!(a && a.has(SID)); }, "session archive");
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "del-g1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const fwd = await win.type("command", (f) => f.command === "delete_session");
  assert.deepEqual(fwd.args, { sessionId: SID }, "omits pathHint when row missing, still delegates by id");
  // Before device replies, server copies must stay intact (core of P1-2 review).
  assert.equal(relay.store.exists(SID), true, "transcript untouched until deletion confirmed");
  assert.ok(relay.rooms.peek(SID), "offline room remains");
  assert.equal(relay.devices.get(DEV).archives.has(SID), true);

  win.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "already_deleted", method: null } });
  const ack = await v.type("ack", (f) => f.id === "del-g1");
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.data, { status: "already_deleted", method: null });
  // Only after device confirms absence are copies purged and a tombstone written.
  assert.equal(relay.rooms.peek(SID), null);
  assert.equal(fs.existsSync(roomFile), false);
  assert.equal(relay.devices.get(DEV).archives.has(SID), false);
  assert.equal(relay.index.getSession("admin", DEV, SID).deleted, true, "tombstone added");
  await v.type("session_removed", (f) => f.ids.includes(SID));
});

test("delete (P1-2): existing tombstone returns already_deleted and cleans idempotently without contacting device", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-tomb";
  const SID = "session-tomb";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, ["session.files"]);
  t.after(() => win.close());
  await seedIndexSession(win, DEV, { id: SID, path: sessionPathOf(SID), cwd: "/w/proj", name: "S", updatedAt: Date.now() });
  // Mark tombstone manually (simulating session removed on device and manifest removal received).
  assert.equal(relay.index.forgetSession("admin", DEV, SID, Date.now()), true);
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "del-t1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const ack = await v.type("ack", (f) => f.id === "del-t1");
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.data, { status: "already_deleted", method: null });
  assert.equal(win.frames.some((f) => f.type === "command"), false, "does not bother device when tombstone exists");
  assert.equal(relay.rooms.peek(SID), null);
  assert.equal(fs.existsSync(roomFile), false);
  await v.type("session_removed", (f) => f.ids.includes(SID));
});

test("delete: legacy room-addressed delete_session also clears server copies (id derived from sessionPath)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-legacy";
  const SID = "session-legacy";
  const RUN = "room-legacy-run";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, ["session.files"]);
  t.after(() => win.close());
  const { c: ext } = await extensionRoom(relay, RUN, { deviceId: DEV, cwd: "/w/proj" });
  t.after(() => ext.close());
  const pathOf = sessionPathOf(SID, "--w-proj--");
  await seedIndexSession(win, DEV, { id: SID, path: pathOf, cwd: "/w/proj", name: "Old", updatedAt: Date.now() });
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  // Legacy web UI: omits deviceId and addresses same-cwd online room.
  v.send({ type: "command", id: "del-l1", room: RUN, command: "delete_session", args: { sessionPath: pathOf } });
  const fwd = await ext.type("command", (f) => f.command === "delete_session");
  assert.equal(fwd.args.sessionPath, pathOf);
  ext.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "deleted", method: "trash" } });
  const ack = await v.type("ack", (f) => f.id === "del-l1");
  assert.equal(ack.ok, true);
  assert.equal(relay.store.exists(SID), false, "legacy path also purges transcript");
  assert.equal(fs.existsSync(roomFile), false);
  assert.equal(relay.index.getSession("admin", DEV, SID).deleted, true);
  await v.type("session_removed", (f) => f.ids.includes(SID));
});

/* ---------------- P9 C: list_dirs / routeHarness / devices[] ---------------- */

test("list_dirs: forwards only to attach declaring fs.browse (8s timeout), else returns device_update_required", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-browse";
  const win = await attachWindow(relay, {
    id: DEV, name: "Mac", platform: "macos", projects: [], trash: true, browse: { roots: ["/Users/me"] },
  }, ["fs.browse"]);
  t.after(() => win.close());
  const { v, auth } = await viewer(relay, null, { caps: ["err.v4"] });
  t.after(() => v.close());

  // room_list.devices[] exposes device-side capabilities and facts.
  const d = auth.devices.find((x) => x.id === DEV);
  assert.ok(d);
  assert.deepEqual(d.features, ["fs.browse"], "features keeps only relay-recognized subset");
  assert.deepEqual(d.browseRoots, ["/Users/me"]);
  assert.equal(d.trash, true);

  const listing = { root: "/Users/me", path: "/Users/me/proj", parent: "/Users/me", entries: [{ name: "a", path: "/Users/me/proj/a" }], truncated: false };
  v.send({ type: "command", id: "ls-1", deviceId: DEV, command: "list_dirs", args: { path: "/Users/me/proj", showHidden: true } });
  const fwd = await win.type("command", (f) => f.command === "list_dirs");
  assert.equal(fwd.timeoutMs, 8000, "list_dirs timeout is 8s");
  assert.deepEqual(fwd.args, { path: "/Users/me/proj", showHidden: true });
  win.send({ type: "command_result", id: fwd.id, ok: true, data: listing });
  const ack = await v.type("ack", (f) => f.id === "ls-1");
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.data, listing);

  // Old attach without fs.browse explicitly returns device_update_required.
  const OLD = "dev-browse-old";
  const winOld = await attachWindow(relay, { id: OLD, name: "Old", platform: "macos", projects: [] }, []);
  t.after(() => winOld.close());
  v.send({ type: "command", id: "ls-2", deviceId: OLD, command: "list_dirs", args: {} });
  const oldAck = await v.type("ack", (f) => f.id === "ls-2");
  assert.equal(oldAck.ok, false);
  assertCoded(oldAck, "device_update_required");

  // Once offline, devices[] clears features and browseRoots.
  win.close();
  await until(() => !relay.devices.get(DEV).online, "window offline");
  v.send({ type: "list_rooms" });
  const list = await v.wait((f) => f.type === "room_list" && Array.isArray(f.devices) && f.devices.some((x) => x.id === DEV && x.online === false), 3000, "room_list after offline");
  const offlineDev = list.devices.find((x) => x.id === DEV);
  assert.deepEqual(offlineDev.features, [], "offline device has empty features");
  assert.deepEqual(offlineDev.browseRoots, [], "offline device omits browseRoots");
});

test("devices[].latencyMs: auth_result and room_list include smoothed RTT after real ping/pong", async (t) => {
  const { keepaliveSweep } = require("../relay/conn.js");
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-latency";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  t.after(() => win.close());

  // Newly registered device before first pong: field present as null (never fake 0ms).
  const first = await viewer(relay);
  t.after(() => first.v.close());
  const before = first.auth.devices.find((d) => d.id === DEV);
  assert.ok(before, "device present in auth_result.devices");
  assert.equal(before.online, true);
  assert.equal(before.latencyMs, null, "null when no RTT sample exists yet");

  // Real heartbeat round: ws.ping -> automatic pong -> relay stores RTT in _state.
  const serverWs = relay.devices.get(DEV).conn;
  keepaliveSweep({ clients: new Set([serverWs]) });
  await until(() => Number.isFinite(serverWs._state.latencyMs), "first RTT sample");
  assert.ok(serverWs._state._lastPongAt > 0, "_lastPongAt recorded");

  // room_list reuses buildDeviceList and exposes integer milliseconds.
  first.v.send({ type: "list_rooms" });
  const list = await first.v.wait((f) => f.type === "room_list" && Array.isArray(f.devices) && f.devices.some((d) => d.id === DEV), 3000, "list_rooms reply");
  const d = list.devices.find((x) => x.id === DEV);
  assert.equal(Number.isInteger(d.latencyMs), true, "integer ms: " + d.latencyMs);
  assert.ok(d.latencyMs >= 0 && d.latencyMs < 5000, "loopback RTT should be reasonable: " + d.latencyMs);
  assert.equal(d.online, true);

  // Subsequent viewer auth_result uses the same deviceSnapshot and includes latencyMs.
  const second = await viewer(relay);
  t.after(() => second.v.close());
  const authDev = second.auth.devices.find((x) => x.id === DEV);
  assert.equal(Number.isInteger(authDev.latencyMs), true, "auth_result inherits latencyMs");
});

test("routeHarness: allows cwd under browse roots when device has fs.browse; otherwise returns cwd_not_allowed", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-harness-browse";
  const win = await attachWindow(relay, {
    id: DEV, name: "Mac", platform: "macos", projects: [], browse: { roots: ["/Users/me"] },
  }, ["fs.browse"]);
  t.after(() => win.close());
  const { v } = await viewer(relay, null, { caps: ["err.v4"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "h-1", deviceId: DEV, command: "harness_start", args: { cwd: "/Users/me/proj" } });
  const fwd = await win.type("command", (f) => f.command === "harness_start");
  assert.equal(fwd.args.cwd, "/Users/me/proj", "cwd under browse root forwarded to attach");
  win.send({ type: "command_result", id: fwd.id, ok: true, data: { status: "started" } });
  const ack = await v.type("ack", (f) => f.id === "h-1");
  assert.equal(ack.ok, true);

  // Without fs.browse, cwd outside allowlist is still rejected.
  const OLD = "dev-harness-old";
  const winOld = await attachWindow(relay, {
    id: OLD, name: "Old", platform: "macos", projects: [], browse: { roots: ["/Users/me"] },
  }, []);
  t.after(() => winOld.close());
  v.send({ type: "command", id: "h-2", deviceId: OLD, command: "harness_start", args: { cwd: "/Users/me/proj" } });
  const denied = await v.type("ack", (f) => f.id === "h-2");
  assert.equal(denied.ok, false);
  assertCoded(denied, "cwd_not_allowed");
  assert.equal(winOld.frames.some((f) => f.type === "command" && f.command === "harness_start"), false, "rejected cwd is not forwarded");
});

/* ---------------- P9 round 1 review fixes: P1-2 / P1-3 / P2-1 (D8) ---------------- */

test("delete (P1-2): missing index row and attach without session.files -> session_not_found, server copies untouched", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-norow";
  const SID = "session-norow";
  // Online old attach without session.files.
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  t.after(() => win.close());
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "del-n1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const ack = await v.type("ack", (f) => f.id === "del-n1");
  assert.equal(ack.ok, false, "cannot report success without proof of deletion");
  assertCoded(ack, "session_not_found");
  assert.equal(win.frames.some((f) => f.type === "command"), false, "does not forward without attach capability");
  assert.equal(relay.store.exists(SID), true, "server copy stays intact");
  assert.equal(fs.existsSync(roomFile), true);
  assert.ok(relay.rooms.peek(SID), "offline room remains");
  assert.equal(v.frames.some((f) => f.type === "session_removed"), false, "no session_removed broadcast");
});

test("delete (P1-3): attach route passes pathHint from index; session_outside_root preserves server copies", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-del-hint";
  const SID = "session-hint";
  const pathOf = sessionPathOf(SID, "--p--");
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, ["session.files"]);
  t.after(() => win.close());
  await seedIndexSession(win, DEV, { id: SID, path: pathOf, cwd: "/w/proj", name: "S", updatedAt: Date.now() });
  const roomFile = await seedCopies(relay, { sessionId: SID, deviceId: DEV });
  const { v } = await viewer(relay, null, { caps: ["err.v4", "session.purge"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "del-h1", deviceId: DEV, command: "delete_session", args: { sessionId: SID } });
  const fwd = await win.type("command", (f) => f.command === "delete_session");
  assert.deepEqual(fwd.args, { sessionId: SID, pathHint: pathOf }, "relay forwards index path as pathHint (P1-3)");
  // Device reports file outside sessions root: returns session_outside_root without purging copies.
  win.send({ type: "command_result", id: fwd.id, ok: false, error: PROTOCOL.errors.session_outside_root.message, code: "session_outside_root" });
  const ack = await v.type("ack", (f) => f.id === "del-h1");
  assert.equal(ack.ok, false);
  assertCoded(ack, "session_outside_root");
  assert.equal(ack.error, PROTOCOL.errors.session_outside_root.message);
  assert.equal(relay.store.exists(SID), true, "failure does not purge transcript");
  assert.equal(fs.existsSync(roomFile), true);
  assert.ok(relay.rooms.peek(SID), "room stays intact");
  assert.equal(relay.index.getSession("admin", DEV, SID).deleted, false, "no tombstone on failure");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(v.frames.some((f) => f.type === "session_removed"), false, "no session_removed broadcast on failure");
});

test("D8 routing (P2-1): file-path commands route to same-cwd room (not active room); rename updates dev.archives name", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-d8";
  const SID = "session-d8";
  const pathOf = sessionPathOf(SID, "--w-proj--");
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  t.after(() => win.close());
  await seedIndexSession(win, DEV, { id: SID, path: pathOf, cwd: "/w/proj", name: "Old name", updatedAt: Date.now() });
  // Archive already holds old name (e.g. unloaded session opened earlier).
  win.send({ type: "session_archive", deviceId: DEV, session: { id: SID, name: "Old name", messageCount: 1, messages: [{ role: "user", text: "hi" }] } });
  await until(() => { const a = relay.devices.get(DEV).archives; return !!(a && a.get(SID) && a.get(SID).name === "Old name"); }, "session archive");

  // Active room is in a different cwd; target session lives in /w/proj.
  const { c: extSame } = await extensionRoom(relay, "room-d8-same", { deviceId: DEV, cwd: "/w/proj" });
  t.after(() => extSame.close());
  const { c: extOther } = await extensionRoom(relay, "room-d8-other", { deviceId: DEV, cwd: "/w/other" });
  t.after(() => extOther.close());
  assert.equal(relay.devices.get(DEV).activeRoomId, "room-d8-other", "active room is not target session cwd");

  const { v } = await viewer(relay, null, { caps: ["err.v4"] });
  t.after(() => v.close());
  v.send({ type: "command", id: "rn-1", deviceId: DEV, command: "rename_session_file", args: { sessionPath: pathOf, name: "New name" } });
  const fwd = await extSame.type("command", (f) => f.command === "rename_session_file");
  assert.equal(fwd.room, "room-d8-same", "routes to same-cwd room from index row.cwd");
  assert.deepEqual(fwd.args, { sessionPath: pathOf, name: "New name" }, "args forwarded verbatim");
  assert.equal(extOther.frames.some((f) => f.type === "command"), false, "must not route to active room");
  extSame.send({ type: "command_result", id: fwd.id, ok: true, data: { name: "New name" } });
  const ack = await v.type("ack", (f) => f.id === "rn-1");
  assert.equal(ack.ok, true);
  assert.equal(relay.devices.get(DEV).archives.get(SID).name, "New name", "updates archive name after rename succeeds");
});

test("D8 routing (P2-1): falls back to active room when index has no matching row", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const DEV = "dev-d8-fb";
  const win = await attachWindow(relay, { id: DEV, name: "Mac", platform: "macos", projects: [] }, []);
  t.after(() => win.close());
  const { c: ext } = await extensionRoom(relay, "room-d8-fb", { deviceId: DEV, cwd: "/w/anything" });
  t.after(() => ext.close());
  const { v } = await viewer(relay, null, { caps: ["err.v4"] });
  t.after(() => v.close());

  v.send({ type: "command", id: "rn-fb", deviceId: DEV, command: "rename_session_file", args: { sessionPath: "/sessions/--x--/1700000000000_no-such-session.jsonl", name: "n" } });
  const fwd = await ext.type("command", (f) => f.command === "rename_session_file");
  assert.equal(fwd.room, "room-d8-fb", "falls back to active room when row missing");
  ext.send({ type: "command_result", id: fwd.id, ok: true, data: { name: "n" } });
  const ack = await v.type("ack", (f) => f.id === "rn-fb");
  assert.equal(ack.ok, true);
});

test("queue replay shrinks UTF-8 previews, keeps all pending IDs, marks truncation and preserves the version", () => {
  const frames=[];
  const socket={readyState:1,bufferedAmount:0,send(data){frames.push(data)}};
  const text="提醒🌱".repeat(1000);
  const items=Array.from({length:30},(_,i)=>({
    id:"rq_"+i,text,segment:"steer",status:i<20?"pending":"injected",textHash:"11aaff32",at:100,images:[]
  }));
  sendCachedRemoteQueue(socket,{id:"r5",online:true,remoteQueue:{items,rev:25,at:100}},{maxPayloadBytes:256*1024});
  assert.equal(frames.length,1);
  assert(Buffer.byteLength(frames[0])<=256*1024);
  const replay=JSON.parse(frames[0]).event.items;
  assert.deepEqual(replay.map(i=>i.id),items.map(i=>i.id));
  assert(replay.every(i=>i.truncated===true&&i.textLen===text.length&&i.textHash==="11aaff32"&&i.text.isWellFormed()));
  assert(items.every(i=>i.text===text&&!i.truncated));
});
