import { issuePairing, revokeRegistration } from "./helpers/device-admin.cjs";
// In-process three-way integration: real relay + real extension Bridge (over WebSocket) + simulated viewer.
// Verifies v5 contract wiring across components: handshake caps, error codes, and message cid round-trip.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const { startRelay } = require("../relay/server.js");
const WebSocket = require("ws");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-v5-int-"));
const ADMIN_TOKEN = "test-admin-token-int-5e2a";
const relay = await startRelay({
  localHost: "127.0.0.1", viewerHost: "127.0.0.1",
  localPort: 0,
  viewerPort: 0,
  dataDir: path.join(tmp, "rooms"),
  accountsDir: path.join(tmp, "accounts"),
  quiet: true,
  exitOnListenError: false,
  localToken: "lt",
  viewerToken: "vt",
  adminToken: ADMIN_TOKEN,
  flushIntervalMs: 10,
  perMessageDeflate: false,
  persistTranscripts: false,
});

const DEVICE = "dev-int";
const ROOM = "int-room-1";
const attachFile = path.join(tmp, "remote-attach.json");
fs.writeFileSync(attachFile, JSON.stringify({ pid: process.pid, deviceId: DEVICE, accountId: "admin", sessionAccess: "all", expiresAt: Date.now() + 3600e3 }));
Object.assign(process.env, {
  PI_REMOTE_RELAY: `ws://127.0.0.1:${relay.localPort}`,
  PI_REMOTE_TOKEN: "lt",
  PI_REMOTE_DEVICE_ID: DEVICE,
  PI_REMOTE_ATTACH_FILE: attachFile,
  PI_REMOTE_LOG: path.join(tmp, "ext.log"),
});
delete process.env.PI_REMOTE_DEVICE_TOKEN;
delete process.env.PI_REMOTE_ALWAYS_ONLINE;

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);

const until = async (pred, ms = 3000, what = "condition") => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("Timed out waiting for: " + what);
    await new Promise((r) => setTimeout(r, 10));
  }
};

function viewer() {
  const ws = new WebSocket(`ws://127.0.0.1:${relay.viewerPort}/`);
  const frames = [];
  ws.on("message", (d) => frames.push(JSON.parse(String(d))));
  return {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send: (o) => ws.send(JSON.stringify(o)),
    async take(pred, what) {
      await until(() => frames.some(pred), 3000, what);
      return frames.find(pred);
    },
  };
}

const sentToPi = [];
const committed = [];
const bridge = new ext.Bridge();
bridge.pi = {
  // Preserve Pi's input scope across an asynchronous turn. A user entry
  // only appears after preflight accepts the submission. No test directly
  // changes a delivery watch, assigns a cid to a Pi event or sends a receipt.
  sendUserMessage(content, opts) {
    const { promise, resolve, reject } = Promise.withResolvers();
    sentToPi.push({ content, opts, accept: resolve, reject });
    bridge.noteQueuedInput({ type: "input", source: "extension", text: content });
    return promise.then(() => {
      bridge.forward({ type: "before_agent_start", prompt: content });
      const message = { role: "user", content, timestamp: Date.now() };
      bridge.forward({ type: "message_start", message });
      bridge.forward({ type: "message_end", message });
      committed.push({ type: "message", id: "e" + committed.length, parentId: committed.at(-1)?.id ?? null, message });
    });
  },
  getThinkingLevel: () => "off",
};
const ctx = {
  cwd: tmp,
  isIdle: () => true,
  model: { id: "m", provider: "p" },
  sessionManager: { sessionId: ROOM, cwd: tmp, getBranch: () => committed.slice(), getSessionName: () => null, getSessionId: () => ROOM },
};

test.after(async () => {
  try { bridge.stop(); } catch {}
  await new Promise((r) => setTimeout(r, 200));
  await relay.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("handshake: extension reads relay caps from auth_result; viewer receives proto and caps", async () => {
  bridge.start();
  await until(() => bridge.authed, 3000, "extension auth");
  assert.ok(bridge.relayCaps instanceof Set, "v5 relay must return caps");
  for (const cap of ["err.v5", "sync.v3", "room.label"]) assert.ok(bridge.relayCaps.has(cap), cap);
  assert.equal(bridge.authFailed, false);
  assert.equal(bridge.relayAuth, "shared", "shared token login");

  bridge.bindSession(ctx);
  await until(() => relay.rooms.peek(ROOM) && relay.rooms.peek(ROOM).online, 3000, "room online");

  const v = viewer();
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"], client: { kind: "viewer", version: "test" } });
  const auth = await v.take((f) => f.type === "auth_result", "viewer auth");
  assert.equal(auth.ok, true);
  assert.equal(auth.proto, 5);
  assert.ok(Array.isArray(auth.caps) && auth.caps.includes("err.v5"));
  v.ws.close();
});

test("command failure codes propagate verbatim from extension to viewer: bad_args, unknown_command", async () => {
  const v = viewer();
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  await v.take((f) => f.type === "auth_result" && f.ok, "auth");
  v.send({ type: "command", id: "e1", room: ROOM, command: "set_model", args: {}, dedupeKey: "e1" });
  v.send({ type: "command", id: "e2", room: ROOM, command: "no_such_command", args: {}, dedupeKey: "e2" });
  const a = await v.take((f) => f.type === "ack" && f.id === "e1", "set_model ack");
  const b = await v.take((f) => f.type === "ack" && f.id === "e2", "unknown command ack");
  assert.deepEqual([a.ok, a.code], [false, "bad_args"]);
  assert.deepEqual([b.ok, b.code], [false, "unknown_command"]);
  assert.match(a.error, /provider/, "human-readable message preserves extension detail");
  v.ws.close();
});

test("message cid: viewer -> pi -> echo with cid -> remote_message_delivered once pi starts", async () => {
  const v = viewer();
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  await v.take((f) => f.type === "auth_result" && f.ok, "auth");
  v.send({ type: "subscribe", room: ROOM });
  await v.take((f) => f.type === "subscribed", "subscribed");

  v.send({ type: "command", id: "p1", room: ROOM, command: "prompt", args: { message: "Continue", cid: "k1" }, dedupeKey: "p1" });
  const ack = await v.take((f) => f.type === "ack" && f.id === "p1", "prompt ack");
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(sentToPi.at(-1).content, "Continue");
  const echo = await v.take((f) => f.type === "room_event" && f.event.type === "remote_message", "echo");
  assert.equal(echo.event.cid, "k1");

  assert.equal(v.frames.some(f => f.event?.type === "remote_message_delivered"), false);
  sentToPi.at(-1).accept();
  const delivered = await v.take((f) => f.type === "room_event" && f.event.type === "remote_message_delivered", "delivered");
  assert.equal(delivered.event.cid, "k1");
  const end = await v.take(f => f.event?.type === "message_end", "confirmed user message");
  assert.equal(end.event.cid, "k1");
  assert.equal(end.event.message.cid, undefined);
  assert.equal(end.event.delivery, undefined);
  assert.equal(v.frames.filter(f => f.event?.type === "remote_message_delivered").length, 1);
  v.ws.close();
});

test("two identical texts: one fails by cid, the other is replaced by pi user message; resubscribe shows only real message", async () => {
  const v = viewer();
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  const auth = await v.take((f) => f.type === "auth_result" && f.ok, "auth");
  assert.equal(auth.caps.includes("msg.cid"), false, "message IDs are intrinsic to protocol 5");
  v.send({ type: "subscribe", room: ROOM });
  await v.take((f) => f.type === "subscribed", "subscribed");

  v.send({ type: "command", id: "bad", room: ROOM, command: "prompt", args: { message: "x", cid: "has space" }, dedupeKey: "bad" });
  const bad = await v.take((f) => f.type === "ack" && f.id === "bad", "bad cid");
  assert.deepEqual([bad.ok, bad.code], [false, "bad_args"], "relay rejects invalid cid");

  v.send({ type: "command", id: "x1", room: ROOM, command: "prompt", args: { message: "OK", cid: "x1" }, dedupeKey: "x1" });
  v.send({ type: "command", id: "x2", room: ROOM, command: "prompt", args: { message: "OK", cid: "x2" }, dedupeKey: "x2" });
  await v.take((f) => f.type === "ack" && f.id === "x2", "second ack");
  await v.take((f) => f.type === "room_event" && f.event.type === "remote_message" && f.event.cid === "x2", "second echo");

  const [first, second] = sentToPi.slice(-2);
  assert.deepEqual([first.content, second.content], ["OK", "OK"]);
  first.reject(new ext.RemoteError("busy", "Pi declined this prompt"));
  const failed = await v.take((f) => f.type === "room_event" && f.event.type === "remote_message_failed", "failed event");
  assert.deepEqual([failed.event.cid, failed.event.code], ["x1", "busy"]);

  second.accept();
  await v.take(f => f.event?.type === "remote_message_delivered" && f.event.cid === "x2", "second delivered");
  const end = await v.take(f => f.event?.type === "message_end", "user message_end");
  assert.equal(end.event.cid, "x2");
  assert.deepEqual(v.frames.filter(f => f.event?.type === "remote_message_delivered").map(f => f.event.cid), ["x2"]);
  v.ws.close();

  const fresh = viewer();
  await fresh.opened;
  fresh.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  await fresh.take((f) => f.type === "auth_result" && f.ok, "auth");
  fresh.send({ type: "subscribe", room: ROOM });
  const snap = await fresh.take((f) => f.type === "snapshot", "snapshot");
  const goods = snap.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes("OK"));
  assert.equal(goods.length, 1, "history holds only the real pi user message: " + JSON.stringify(goods));
  assert.equal(goods[0].remote, undefined, "not an echo");
  fresh.ws.close();
});

test("queue receipts stay small and only a list read may shorten text under a 32 KiB viewer cap", async t => {
  const wasIdle = ctx.isIdle, before = relay.cfg.viewerMaxBufferBytes;
  relay.cfg.viewerMaxBufferBytes = 32 * 1024;
  ctx.isIdle = () => false;
  const v = viewer();
  t.after(() => {
    v.ws.terminate();
    for (const entry of [...bridge.remoteQueue]) bridge.cmdQueueCancel({ id: entry.id });
    ctx.isIdle = wasIdle;
    relay.cfg.viewerMaxBufferBytes = before;
  });
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  await v.take(frame => frame.type === "auth_result" && frame.ok, "auth");
  v.send({ type: "subscribe", room: ROOM });
  await v.take(frame => frame.type === "subscribed", "subscription");
  const request = (id, command, args) => {
    v.send({ type: "command", id, room: ROOM, command, args, dedupeKey: id });
    return v.take(frame => frame.type === "ack" && frame.id === id, id);
  };
  const prompts = Array.from({ length: 6 }, (_, i) => i + "提🧭醒".repeat(1001));
  const ids = [];
  for (const [i, message] of prompts.entries()) {
    const ack = await request("append-" + i, "steer", { message, cid: "long-" + i });
    assert.ok(ack.ok, ack.code);
    assert.deepEqual(ack.data, { disposition: "queued", queueId: ack.data.queueId });
    assert.ok(Buffer.byteLength(JSON.stringify(ack)) < 1024);
    ids.push(ack.data.queueId);
  }
  const live = await v.take(frame => frame.event?.type === "remote_queue_state" && frame.event.items.length === 6, "complete queue");
  const list = await request("refresh", "queue_get", {});
  assert.ok(list.ok, list.code);
  assert.deepEqual(list.data.items.map(item => item.id), ids);
  assert.deepEqual(list.data.items.map(item => item.textHash), live.event.items.map(item => item.textHash));
  assert.ok(list.data.items.every((item, i) => item.truncated && item.textLen === prompts[i].length && item.text.isWellFormed()));
  const first = await request("edit-first", "queue_get", { id: ids[0], full: true });
  assert.equal(first.data.item.text, prompts[0]);
  assert.equal(first.data.item.truncated, false);
  // An existing host entry can predate this viewer's smaller limit.
  const extra = "提🧭醒".repeat(5000);
  const item = bridge.enqueueRemoteMessage("follow_up", extra, [], "existing");
  const last = await request("edit-last", "queue_get", { id: item.id, full: true });
  assert.deepEqual([last.ok, last.code, last.data], [false, "payload_too_large", undefined]);
  assert.deepEqual(bridge.remoteQueue.map(item => item.text), [...prompts, extra]);
});

test("a Stop that supersedes Send now reports an explicit abort instead of an internal failure", async t => {
  const v = viewer();
  const before = { idle: ctx.isIdle, abort: ctx.abort };
  const gate = Promise.withResolvers();
  const count = sentToPi.length;
  let pending = false;
  t.after(() => {
    v.ws.terminate();
    ctx.isIdle = before.idle;
    ctx.abort = before.abort;
    gate.resolve();
  });
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5"] });
  await v.take(f => f.type === "auth_result" && f.ok, "auth");
  v.send({ type: "subscribe", room: ROOM });
  await v.take(f => f.type === "subscribed", "subscribe");
  const request = (id, command, args) => v.send({ type: "command", id, room: ROOM, command, args, dedupeKey: id });
  const outcome = id => v.take(f => f.type === "ack" && f.id === id, id);
  ctx.isIdle = () => false;
  ctx.abort = () => { pending = true; return gate.promise; };
  request("to-stop", "steer", { message: "Leave this queued", cid: "to-stop" });
  const queued = await outcome("to-stop");
  assert.ok(queued.ok, queued.code);
  request("rush", "queue_send", { id: queued.data.queueId });
  await until(() => pending, 3000, "host interrupt");
  ctx.isIdle = () => true;
  bridge.forward({ type: "agent_settled", aborted: true });
  ctx.abort = () => {};
  request("stop-now", "abort", {});
  const stopped = await outcome("stop-now");
  assert.ok(stopped.ok, stopped.code);
  gate.reject(new Error("Pi already stopped"));
  const reply = await outcome("rush");
  assert.deepEqual([reply.ok, reply.code, !!reply.retryable], [false, "aborted", false]);
  const failed = await v.take(f => f.event?.type === "remote_message_failed" && f.event.cid === "to-stop", "stopped entry");
  assert.equal(failed.event.code, "aborted");
  assert.equal(sentToPi.length, count);
});

test("pairing flow: a real computer enrolls once, verifies its device binding and stops on revocation", async t => {
  const attach = require("../deploy/attach.cjs");
  const v = viewer();
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5", "device.token"] });
  const auth = await v.take((f) => f.type === "auth_result" && f.ok, "auth");
  assert.ok(auth.caps.includes("device.token"));

  v.send(issuePairing(relay, "pc1", ADMIN_TOKEN, { name: "Study Mac" }));
  const created = await v.take((f) => f.type === "result" && f.id === "pc1", "pair code");
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.match(created.data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const relayUrl = `ws://127.0.0.1:${relay.localPort}`;
  const paired = await attach.requestPairing({ relay: relayUrl, code: attach.normalizePairCode(created.data.code), deviceName: "Study Mac", platform: "darwin" });
  assert.equal(paired.ok, true, JSON.stringify(paired));
  assert.ok(paired.deviceId && paired.deviceToken.length >= 40);
  const reuse = await attach.requestPairing({ relay: relayUrl, code: attach.normalizePairCode(created.data.code), platform: "darwin" });
  assert.deepEqual([reuse.ok, reuse.code], [false, "pair_invalid"], "pair code is single-use");

  const exits = [];
  const ctl = new attach.AttachController({
    platform: "darwin",
    relay: relayUrl,
    deviceId: paired.deviceId,
    deviceToken: paired.deviceToken,
    deviceName: "Study Mac",
    projects: [tmp],
    attachFile: path.join(tmp, "pair-attach.json"),
    exit: (code) => exits.push(code),
    writeOut: () => {},
    status: false,
    spawnImpl: () => ({ unref() {}, on() {} }),
  });
  t.after(() => { ctl.shutdown(); v.ws.terminate(); });
  ctl.start();
  await until(() => ctl.authed, 3000, "attach token auth");
  assert.equal(ctl.authMode, "token");
  await until(() => relay.devices.get(paired.deviceId)?.online, 3000, "device registration");
  v.send({ type: "query", id: "registered", op: "roster.get", params: {} });
  const listed = (await v.take(f => f.type === "result" && f.id === "registered" && f.ok, "device roster")).data;
  assert.ok(listed.rosterRev > auth.rosterRev);
  const dev = listed.devices.find((d) => d.id === paired.deviceId);
  assert.deepEqual([dev.auth, dev.paired, dev.platform], ["token", true, "macos"]);

  // Try impersonating another device with this token
  const imp = new WebSocket(relayUrl);
  const impFrames = [];
  imp.on("message", (d) => impFrames.push(JSON.parse(String(d))));
  await new Promise((r) => imp.once("open", r));
  imp.send(JSON.stringify(attach.attachAuthFrame({ deviceId: "dev-int", deviceToken: paired.deviceToken, platform: "darwin" })));
  await until(() => impFrames.some((f) => f.type === "auth_result"), 3000, "impersonation result");
  const impAuth = impFrames.find((f) => f.type === "auth_result");
  assert.deepEqual([impAuth.ok, impAuth.code], [false, "device_mismatch"]);
  imp.terminate();

  v.send(revokeRegistration(relay, "rv1", ADMIN_TOKEN, paired.deviceId));
  const revoked = await v.take((f) => f.type === "result" && f.id === "rv1", "revoke ack");
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  await until(() => !ctl.authed, 3000, "disconnect after revoke");
  await until(() => exits.length > 0, 5000, "attach exits after reconnect rejection");
  assert.deepEqual(exits, [1], "revoked token makes attach exit 1 and prompt re-pairing");
  ctl.shutdown();
  v.ws.close();
});
