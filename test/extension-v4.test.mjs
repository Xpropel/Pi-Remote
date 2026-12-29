// Extension protocol v4: auth frame, relay capability negotiation, error codes on command failures, message cid tracking (echo / delivered / failed).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

process.env.PI_REMOTE_LOG = path.join(os.tmpdir(), "pi-remote-extension-v4-test.log");
process.env.PI_REMOTE_TOKEN = "";

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);
const proto = (await import("../protocol/v4.json", { with: { type: "json" } })).default;

function wired() {
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.connected = true;
  bridge.authed = true; // business sends are gated on auth_result ok; simulate an authenticated connection
  bridge.roomId = "r1";
  bridge.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} };
  const delivered = [];
  bridge.pi = { sendUserMessage: (content, opts) => delivered.push({ content, opts }) };
  bridge.ctx = { isIdle: () => true, model: { id: "m" } };
  return { bridge, sent, delivered };
}

const events = (sent, type) => sent.filter((f) => f.type === "event" && f.event.type === type).map((f) => f.event);

function quiet(bridge) {
  for (const p of bridge.pendingDeliveries || []) clearTimeout(p.timer);
  for (const key of ["syncTimer", "manifestTimer", "probeTimer", "reconnectTimer", "coalesceTimer"]) {
    if (bridge[key]) clearTimeout(bridge[key]);
    bridge[key] = null;
  }
}

test("auth frame: includes proto/caps/client, device token when set, and keeps shared token for legacy relays", () => {
  const f = ext.authFrame({ PI_REMOTE_TOKEN: "lt", PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "dt" }, "darwin");
  assert.equal(f.type, "auth");
  assert.equal(f.role, "local");
  assert.equal(f.proto, proto.proto);
  assert.deepEqual(f.caps, ext.CLIENT_CAPS);
  for (const cap of f.caps) assert.ok(cap in proto.caps, "capability must be registered in protocol/v4.json: " + cap);
  assert.deepEqual(f.client, { kind: "extension", version: "4.0.0", platform: "macos" });
  assert.equal(f.deviceId, "dev-1");
  assert.equal(f.deviceToken, "dt");
  assert.equal(f.token, "lt");
  const legacy = ext.authFrame({ PI_REMOTE_TOKEN: "lt", PI_REMOTE_DEVICE_ID: "dev-1" }, "win32");
  assert.equal("deviceToken" in legacy, false, "id without token omits device auth field");
  assert.equal(legacy.client.platform, "windows");
  const tokenOnly = ext.authFrame({ PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "dt" }, "darwin");
  assert.equal("token" in tokenOnly, false, "unset shared token is not sent as empty string");
});

test("relay capability negotiation: enables sync.v3 directly, falls back on missing room.label, preserves legacy guessing", () => {
  const { bridge } = wired();
  bridge.applyRelayCaps({ ok: true, proto: 4, caps: ["sync.v3", "room.label"], auth: "token" });
  assert.equal(bridge.relayV3, true);
  assert.equal(bridge.noRoomLabel, false);
  assert.equal(bridge.relayAuth, "token");
  bridge.applyRelayCaps({ ok: true, proto: 4, caps: ["sync.v3"] });
  assert.equal(bridge.noRoomLabel, true);
  bridge.relayV3 = false;
  bridge.noRoomLabel = false;
  bridge.applyRelayCaps({ ok: true, boot: "b" });
  assert.equal(bridge.relayCaps, null, "legacy relay sends no caps");
  assert.equal(bridge.relayV3, false, "legacy relay waits for room_registered");
  assert.equal(bridge.noRoomLabel, false);
  quiet(bridge);
});

test("revoked device token: stops reconnecting and prompts to re-pair", () => {
  const { bridge } = wired();
  bridge.handle({ type: "auth_result", ok: false, code: "device_revoked", error: "This device has been revoked" });
  assert.equal(bridge.authFailed, true);
  quiet(bridge);
});

test("retryable auth failure keeps backing off and reconnecting; non-retryable stops", () => {
  // Error table marks rate_limited retryable (even without explicit retryable field from relay).
  const a = wired();
  a.bridge.gateOpen = () => true;
  a.bridge.backoff = 4000;
  a.bridge.handle({ type: "auth_result", ok: false, code: "rate_limited", error: "Too many requests" });
  assert.equal(a.bridge.authed, false);
  assert.equal(a.bridge.authFailed, false, "retryable error must not permanently stop reconnecting");
  assert.equal(a.bridge.ws, null, "old socket detached first");
  assert.equal(a.bridge.backoff, 8000, "backoff doubles instead of resetting in onopen");
  assert.ok(a.bridge.reconnectTimer, "reconnect scheduled");
  quiet(a.bridge);

  // Explicit retryable:true overrides error table false.
  const b = wired();
  b.bridge.gateOpen = () => true;
  b.bridge.backoff = 2000;
  b.bridge.handle({ type: "auth_result", ok: false, code: "auth_failed", retryable: true, error: "Temporarily unavailable" });
  assert.equal(b.bridge.authFailed, false);
  assert.equal(b.bridge.backoff, 4000);
  assert.ok(b.bridge.reconnectTimer);
  quiet(b.bridge);

  // Explicit retryable:false overrides error table true -> still stops.
  const c = wired();
  c.bridge.gateOpen = () => true;
  c.bridge.handle({ type: "auth_result", ok: false, code: "rate_limited", retryable: false, error: "Do not retry" });
  assert.equal(c.bridge.authFailed, true);
  assert.equal(c.bridge.reconnectTimer, null);
  quiet(c.bridge);
});

test("backoff resets only after auth_result.ok; success clears prior authFailed", () => {
  const { bridge } = wired();
  bridge.backoff = 16000;
  bridge.authFailed = true;
  bridge.handle({ type: "auth_result", ok: true, proto: 4, caps: ["sync.v3"] });
  assert.equal(bridge.authFailed, false);
  assert.equal(bridge.backoff, 1000);
  quiet(bridge);
});

test("command failures always carry error codes: unknown command, missing args, switched session", async () => {
  const { bridge, sent } = wired();
  bridge.runCommand({ id: "c1", command: "no_such_command", args: {} });
  bridge.runCommand({ id: "c2", command: "set_model", args: {} });
  bridge.runCommand({ id: "c3", room: "other-room", command: "get_state", args: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const byId = Object.fromEntries(sent.filter((f) => f.type === "command_result").map((f) => [f.id, f]));
  assert.equal(byId.c1.ok, false);
  assert.equal(byId.c1.code, "unknown_command");
  assert.equal(byId.c2.code, "bad_args");
  assert.equal(byId.c3.code, "session_switched");
  for (const f of Object.values(byId)) assert.ok(f.code in proto.errors, f.code);
  assert.equal(ext.remoteErrorCode(new Error("x")), "internal");
  assert.equal(ext.remoteErrorCode(Object.assign(new Error("x"), { code: "ENOENT" })), "internal", "OS error code is not a protocol code");
  assert.equal(new ext.RemoteError("nope").code, "internal");
  assert.equal(new ext.RemoteError("busy").message, proto.errors.busy.message, "missing message uses error table default");
  quiet(bridge);
});

test("cid: echoes cid and confirms duplicate texts FIFO with remote_message_delivered", async () => {
  const { bridge, sent, delivered } = wired();
  await bridge.executeCommand("prompt", { message: "continue", cid: "a1" });
  await bridge.executeCommand("prompt", { message: "continue", cid: "a2" });
  assert.equal(delivered.length, 2);
  assert.deepEqual(events(sent, "remote_message").map((e) => e.cid), ["a1", "a2"]);
  bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "continue" } });
  assert.deepEqual(events(sent, "remote_message_delivered").map((e) => e.cid), ["a1"]);
  bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "continue" } });
  assert.deepEqual(events(sent, "remote_message_delivered").map((e) => e.cid), ["a1", "a2"]);
  assert.equal(bridge.pendingDeliveries.length, 0);
  quiet(bridge);
});

test("resource command injection: passes expandPromptTemplates only for explicitly selected commands; plain / text echoes and tracks delivery", async () => {
  const { bridge, sent, delivered } = wired();
  bridge.pi.getCommands = () => [
    { name: "review", source: "prompt" },
    { name: "deploy", source: "extension" },
  ];
  try {
    const data = await bridge.executeCommand("prompt", { message: "/review $1 $@ ${1:-default} \"a b\"", cid: "cmd-1", expandPromptTemplates: true });
    assert.deepEqual(data, { disposition: "started", expanded: true });
    assert.deepEqual(delivered[0].opts, { deliverAs: "steer", expandPromptTemplates: true }, "template/skill expansion delegated to pi");
    assert.equal(events(sent, "remote_message").length, 0, "command injection does not echo raw command text to avoid ghost bubbles");
    assert.equal(bridge.pendingDeliveries.length, 0, "expanded text differs so cannot match raw delivery");

    // Plain message starting with / does not enable expansion: normal echo + delivery tracking.
    await bridge.executeCommand("prompt", { message: "/not a command just plain text", cid: "plain-1" });
    assert.deepEqual(delivered[1].opts, { deliverAs: "steer" }, "plain message omits expandPromptTemplates");
    assert.deepEqual(events(sent, "remote_message").map((e) => e.cid), ["plain-1"]);
    assert.equal(bridge.pendingDeliveries.length, 1);

    // Explicitly requested command missing from registry: reject instead of sending raw text.
    await assert.rejects(
      bridge.executeCommand("prompt", { message: "/gone", expandPromptTemplates: true }),
      (e) => e.code === "not_found" && /No executable command/.test(e.message),
    );
    assert.equal(delivered.length, 2, "unknown command was not injected");
  } finally {
    quiet(bridge);
  }
});

test("resource command injection: extension commands bypass model check; prompt templates still fail without a model", async () => {
  const { bridge, delivered } = wired();
  bridge.pi.getCommands = () => [
    { name: "review", source: "prompt" },
    { name: "deploy", source: "extension" },
  ];
  bridge.ctx.model = null;
  try {
    await bridge.executeCommand("prompt", { message: "/deploy", expandPromptTemplates: true });
    assert.equal(delivered.length, 1, "extension command runs before model check");
    await assert.rejects(
      bridge.executeCommand("prompt", { message: "/review changes", expandPromptTemplates: true }),
      (e) => e.code === "no_model",
    );
    assert.equal(delivered.length, 1, "template is not injected without a model");
  } finally {
    quiet(bridge);
  }
});

test("invalid cid is ignored: neither echoed nor confirmed on delivery", async () => {
  const { bridge, sent } = wired();
  await bridge.executeCommand("prompt", { message: "hi", cid: "has space" });
  await bridge.executeCommand("prompt", { message: "hi2", cid: "x".repeat(65) });
  assert.deepEqual(events(sent, "remote_message").map((e) => "cid" in e), [false, false]);
  bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "hi" } });
  assert.equal(events(sent, "remote_message_delivered").length, 0);
  quiet(bridge);
});

test("injection failure: reports failure once with cid and error code; command_result carries the code", async () => {
  const { bridge, sent } = wired();
  bridge.pi.sendUserMessage = () => {
    throw new Error("stale extension context");
  };
  bridge.runCommand({ id: "p1", command: "prompt", args: { message: "do this", cid: "f1" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = events(sent, "remote_message_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].cid, "f1");
  assert.equal(failed[0].code, "session_switched");
  const result = sent.find((f) => f.type === "command_result" && f.id === "p1");
  assert.equal(result.ok, false);
  assert.equal(result.code, "session_switched");

  bridge.handle({ type: "message", room: "r1", text: "quick frame", cid: "q1" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = events(sent, "remote_message_failed");
  assert.equal(again.length, 2, "quick frame injection failure also reports once");
  assert.equal(again[1].cid, "q1");
  quiet(bridge);
});

test("compacting or no model: blocked before injection with compacting / no_model codes", async () => {
  const { bridge, sent } = wired();
  bridge.compacting = true;
  await assert.rejects(bridge.executeCommand("prompt", { message: "a" }), (e) => e.code === "compacting");
  bridge.compacting = false;
  bridge.ctx.model = null;
  await assert.rejects(bridge.executeCommand("prompt", { message: "a" }), (e) => e.code === "no_model");
  assert.equal(events(sent, "remote_message").length, 0, "blocked message is not echoed");
  quiet(bridge);
});

test("quick injection sent to old room after session switch emits top-level remote_message_failed with cid and code", () => {
  const { bridge, sent } = wired();
  bridge.handle({ type: "message", room: "old-room", text: "too late", cid: "s1" });
  const top = sent.find((f) => f.type === "remote_message_failed");
  assert.equal(top.room, "old-room");
  assert.equal(top.cid, "s1");
  assert.equal(top.code, "session_switched");
  quiet(bridge);
});

/** Records editor text before abort; abort updates pending flag and editor text to post-abort state. */
function armAbortEditor(bridge, { before, after, pendingBefore = true, pendingAfter = false, hasUI = true }) {
  let pending = pendingBefore;
  const editor = { text: before };
  const sets = [];
  bridge.ctx = {
    hasUI,
    model: { id: "m" },
    isIdle: () => true,
    hasPendingMessages: () => pending,
    abort() {
      pending = pendingAfter;
      editor.text = after;
    },
    ui: {
      getEditorText: () => editor.text,
      setEditorText: (text) => { sets.push(text); editor.text = text; },
    },
  };
  return { editor, sets };
}

test("queued message >8000 chars is returned in full on abort while queue_update stays capped at 8000 chars", () => {
  const { bridge, sent } = wired();
  try {
    const full = "a".repeat(8000) + "Z";
    assert.equal(full.length, 8001);
    bridge.watchDelivery(full, "long-1");
    bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    assert.equal(bridge.steeringQueue[0], full, "pending mirror keeps full text");
    const queued = events(sent, "queue_update");
    assert.equal(queued.length, 1);
    assert.equal(queued[0].steering[0].content, full.slice(0, 8000));
    assert.equal(queued[0].steering[0].content.endsWith("Z"), false);
    assert.deepEqual(queued[0].followUp, []);

    const { editor, sets } = armAbortEditor(bridge, { before: "", after: full });
    bridge.handle({ type: "abort" });
    assert.deepEqual(sets, [""], "editor restored to pre-abort empty draft");
    assert.equal(editor.text, "");
    const failed = events(sent, "remote_message_failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].text, full);
    assert.equal(failed[0].error, "Stopped; this queued message was not delivered to the session");
    assert.equal(failed[0].code, "aborted");
    assert.equal(failed[0].cid, "long-1");
    const afterQueues = events(sent, "queue_update");
    assert.equal(afterQueues.length, 2);
    assert.deepEqual(afterQueues[1], { type: "queue_update", steering: [], followUp: [] });
    assert.deepEqual(bridge.steeringQueue, []);
    assert.deepEqual(bridge.followUpQueue, []);
    assert.equal(bridge.pendingDeliveries.length, 0);
  } finally {
    quiet(bridge);
  }
});

test("queued message <=8000 chars returns unchanged on abort", () => {
  const { bridge, sent } = wired();
  try {
    const full = "b".repeat(8000);
    bridge.watchDelivery(full, "edge-8k");
    bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    assert.equal(events(sent, "queue_update")[0].steering[0].content, full);
    const { sets } = armAbortEditor(bridge, { before: "draft", after: full + "\n\ndraft" });
    bridge.handle({ type: "abort" });
    assert.deepEqual(sets, ["draft"]);
    const failed = events(sent, "remote_message_failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].text, full);
    assert.equal(failed[0].error, "Stopped; this queued message was not delivered to the session");
    assert.equal(failed[0].code, "aborted");
    assert.deepEqual(events(sent, "queue_update")[1], { type: "queue_update", steering: [], followUp: [] });
  } finally {
    quiet(bridge);
  }
});

test("abort handback leaves editor untouched and emits no extra failures on mismatch, remaining pending, no UI, or none pending", () => {
  const full = "a".repeat(8000) + "Z";

  const prefix = wired();
  try {
    prefix.bridge.watchDelivery(full, "pre-1");
    prefix.bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    const { sets } = armAbortEditor(prefix.bridge, { before: "", after: full.slice(0, 8000) });
    prefix.bridge.handle({ type: "abort" });
    assert.deepEqual(sets, [], "no handback when editor holds only first 8000 chars");
    assert.equal(events(prefix.sent, "remote_message_failed").length, 0);
    assert.equal(prefix.bridge.steeringQueue[0], full);
  } finally {
    quiet(prefix.bridge);
  }

  const still = wired();
  try {
    still.bridge.watchDelivery(full, "still-1");
    still.bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    const { sets } = armAbortEditor(still.bridge, { before: "", after: full, pendingAfter: true });
    still.bridge.handle({ type: "abort" });
    assert.deepEqual(sets, []);
    assert.equal(events(still.sent, "remote_message_failed").length, 0);
  } finally {
    quiet(still.bridge);
  }

  const noUi = wired();
  try {
    noUi.bridge.watchDelivery(full, "noui-1");
    noUi.bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    const { sets } = armAbortEditor(noUi.bridge, { before: "", after: full, hasUI: false });
    noUi.bridge.handle({ type: "abort" });
    assert.deepEqual(sets, []);
    assert.equal(events(noUi.sent, "remote_message_failed").length, 0);
  } finally {
    quiet(noUi.bridge);
  }

  const none = wired();
  try {
    none.bridge.watchDelivery("short", "none-1");
    none.bridge.noteQueuedInput({ text: "short", streamingBehavior: "steer" });
    const queues = events(none.sent, "queue_update").length;
    const failed = events(none.sent, "remote_message_failed").length;
    const { sets } = armAbortEditor(none.bridge, { before: "", after: "short", pendingBefore: false, pendingAfter: false });
    none.bridge.handle({ type: "abort" });
    assert.deepEqual(sets, []);
    assert.equal(events(none.sent, "queue_update").length, queues);
    assert.equal(events(none.sent, "remote_message_failed").length, failed);
  } finally {
    quiet(none.bridge);
  }
});

/* ---------- P1 §6: remote-managed pending queue (editable/cancellable) ---------- */

function wiredBusy() {
  const sent = [];
  const delivered = [];
  const bridge = new ext.Bridge();
  bridge.connected = true;
  bridge.authed = true;
  bridge.roomId = "r1";
  bridge.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} };
  let idle = false;
  bridge.pi = {
    sendUserMessage: (content, opts) => {
      delivered.push({ content, opts });
      return Promise.resolve();
    },
  };
  bridge.ctx = {
    isIdle: () => idle,
    model: { id: "m" },
    hasPendingMessages: () => false,
    abort: () => { idle = true; return Promise.resolve(); },
  };
  return { bridge, sent, delivered, setIdle: (value) => { idle = value; } };
}

const queueStates = (sent) => events(sent, "remote_queue_state");
const lastQueue = (sent) => {
  const all = queueStates(sent);
  return all[all.length - 1];
};

test("message retries with the same cid survive socket replacement without duplicating a queue item or injection", async () => {
  const { bridge, delivered, setIdle } = wiredBusy();
  try {
    const args = { message: "again", cid: "one" };
    const first = await bridge.cmdSendLike("steer", args);
    bridge.socketGone();
    bridge.ws = { bufferedAmount: 0, send() {}, close() {} };
    bridge.connected = bridge.authed = true;
    const retry = await bridge.cmdSendLike("follow_up", args);
    assert.equal(retry.queueId, first.queueId);
    await bridge.inject(args.message, args.cid);
    assert.equal(bridge.remoteQueue.length, 1);
    assert.equal(bridge.remoteQueueRev, 1);
    bridge.flushRemoteQueue("turn_end");
    assert.equal(delivered.length, 1);
    bridge.trackDelivery({ type: "message_start", message: { role: "user", content: args.message } });
    setIdle(true);
    await assert.rejects(bridge.cmdSendLike("prompt", args), { code: "result_unknown" });
    await bridge.cmdSendLike("prompt", { ...args, cid: "two" });
    await bridge.inject(args.message, "two");
    assert.equal(delivered.length, 2, "identical text with a distinct cid still injects");
    bridge.resetRemoteQueueForSession("switch", "session_switched");
    bridge.roomId = "r2";
    await bridge.cmdSendLike("prompt", args);
    assert.equal(delivered.length, 3, "the same cid in a different room is independent");
  } finally {
    quiet(bridge);
  }
});

test("a failed preflight can retry its cid, but a canceled queue item cannot be resurrected", async () => {
  const { bridge, delivered } = wiredBusy();
  try {
    const args = { message: "retry", cid: "same" };
    bridge.compacting = true;
    await assert.rejects(bridge.cmdSendLike("steer", args), { code: "compacting" });
    bridge.compacting = false;
    const queued = await bridge.cmdSendLike("steer", args);
    bridge.cmdQueueCancel({ id: queued.queueId });
    await assert.rejects(bridge.cmdSendLike("steer", args), { code: "result_unknown" });
    assert.equal(bridge.remoteQueue.length, 0);
    assert.equal(delivered.length, 0);
  } finally {
    quiet(bridge);
  }
});

test("remote queue: enqueues in order when busy with stable id/segment/source/status; idle sends still inject immediately", async () => {
  const { bridge, sent, delivered } = wiredBusy();
  try {
    const first = await bridge.cmdSendLike("steer", { message: "one", cid: "c1" });
    const second = await bridge.cmdSendLike("follow_up", { message: "two", cid: "c2" });
    const third = await bridge.cmdSendLike("steer", { message: "three", cid: "c3" });
    assert.equal(first.disposition, "queued");
    assert.equal(second.disposition, "queued");
    assert.equal(third.disposition, "queued");
    assert.equal(delivered.length, 0, "does not deliver directly to pi while busy");
    const items = lastQueue(sent).items;
    assert.deepEqual(items.map((item) => item.segment), ["steer", "follow_up", "steer"]);
    assert.deepEqual(items.map((item) => item.text), ["one", "two", "three"]);
    assert.equal(new Set(items.map((item) => item.id)).size, 3, "ids are stable and unique");
    for (const item of items) {
      assert.match(item.id, /^rq_[0-9a-f]{12}$/);
      assert.equal(item.source, "web");
      assert.equal(item.status, "pending");
      assert.deepEqual(item.images, []);
    }
    assert.deepEqual(items.map((item) => item.cid), ["c1", "c2", "c3"]);
    assert.deepEqual(lastQueue(sent).items.map((item) => item.id), [bridge.remoteQueue[0].id, bridge.remoteQueue[1].id, bridge.remoteQueue[2].id]);

    // Idle with no pending: immediate injection without creating a queue entry.
    bridge.ctx.isIdle = () => true;
    const direct = await bridge.cmdSendLike("steer", { message: "direct send" });
    assert.equal(direct.disposition, "started");
    // When idle, the 3 buffered items drain in order first, then the direct message; no 4th entry added.
    assert.deepEqual(delivered.map((item) => item.content), ["one", "two", "three", "direct send"]);
    assert.equal(bridge.remoteQueue.length, 3);
    assert.equal(bridge.remoteQueue.every((item) => item.status === "injected"), true);
    assert.equal(events(sent, "remote_message").at(-1).text, "direct send");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: edit preserves order, cancel removes pending only, queue_get returns latest snapshot", () => {
  const { bridge, sent } = wiredBusy();
  try {
    const ids = ["a", "b", "c"].map((text) => bridge.enqueueRemoteMessage("steer", text, [], text));
    const queueId = ids.map((item) => item.id);
    const edited = bridge.cmdQueueEdit({ id: queueId[1], text: "second edited" });
    assert.equal(edited.ok, true);
    assert.equal(edited.item.text, "second edited");
    assert.deepEqual(bridge.remoteQueue.map((item) => item.id), queueId, "edit preserves array order");
    assert.equal(bridge.remoteQueue[1].text, "second edited");
    assert.equal(bridge.cmdQueueGet().items[1].text, "second edited");
    assert.equal(lastQueue(sent).items[1].text, "second edited");

    const cancelled = bridge.cmdQueueCancel({ id: queueId[0] });
    assert.equal(cancelled.ok, true);
    assert.deepEqual(bridge.remoteQueue.map((item) => item.id), [queueId[1], queueId[2]]);
    assert.deepEqual(bridge.cmdQueueGet().items.map((item) => item.text), ["second edited", "c"]);

    assert.throws(() => bridge.cmdQueueEdit({ id: "missing", text: "x" }), (e) => e.code === "not_found");
    assert.throws(() => bridge.cmdQueueCancel({ id: "missing" }), (e) => e.code === "not_found");
    assert.throws(() => bridge.cmdQueueEdit({ id: queueId[1], text: "  " }), (e) => e.code === "bad_args");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: queue_send delivers pending immediately, including follow_up as steer", async () => {
  const { bridge, delivered } = wiredBusy();
  try {
    const { queueId } = await bridge.cmdSendLike("follow_up", { message: "now", cid: "cnow" });
    const res = await bridge.cmdQueueSend({ id: queueId });
    assert.equal(res.ok, true);
    assert.equal(res.item.status, "injected");
    assert.deepEqual(delivered.map((item) => item.content), ["now"]);
    assert.equal(bridge.remoteQueue.find((item) => item.id === queueId).status, "injected");
    await assert.rejects(() => bridge.cmdQueueSend({ id: queueId }), (e) => e.code === "queue_locked");
    await assert.rejects(() => bridge.cmdQueueSend({ id: "missing" }), (e) => e.code === "not_found");

    // interrupt:false only inserts as steer without aborting the active operation.
    const steer = bridge.enqueueRemoteMessage("steer", "wait for tool", [], "csteer");
    let aborted = false;
    bridge.ctx.abort = () => { aborted = true; return Promise.resolve(); };
    const steerRes = await bridge.cmdQueueSend({ id: steer.id, interrupt: false });
    assert.equal(steerRes.item.status, "injected");
    assert.equal(aborted, false, "wait-for-tool mode must not abort");
    assert.deepEqual(delivered.map((item) => item.content), ["now", "wait for tool"]);
  } finally {
    quiet(bridge);
  }
});

test("remote queue: turn_end injects steer only, agent_settled drains follow_up in order; injected items are locked", async () => {
  const { bridge, sent, delivered, setIdle } = wiredBusy();
  try {
    const a = await bridge.cmdSendLike("steer", { message: "A", cid: "ca" });
    const b = await bridge.cmdSendLike("follow_up", { message: "B", cid: "cb" });
    const c = await bridge.cmdSendLike("steer", { message: "C", cid: "cc" });
    bridge.forward({ type: "turn_end", message: { role: "assistant", content: [] } });
    assert.deepEqual(delivered.map((item) => item.content), ["A"], "turn_end releases steer only and stops at follow_up to preserve order");
    assert.deepEqual(bridge.remoteQueue.map((item) => item.status), ["injected", "pending", "pending"]);
    assert.equal(lastQueue(sent).items[0].status, "injected");
    assert.ok(lastQueue(sent).items[0].injectedAt);

    setIdle(true);
    bridge.forward({ type: "agent_settled" });
    assert.deepEqual(delivered.map((item) => item.content), ["A", "B", "C"], "settle injects in enqueue order");
    assert.deepEqual(bridge.remoteQueue.map((item) => item.status), ["injected", "injected", "injected"]);
    assert.deepEqual(lastQueue(sent).items.map((item) => item.status), ["injected", "injected", "injected"]);
    assert.throws(() => bridge.cmdQueueEdit({ id: a.queueId, text: "x" }), (e) => e.code === "queue_locked");
    assert.throws(() => bridge.cmdQueueCancel({ id: b.queueId }), (e) => e.code === "queue_locked");
    assert.throws(() => bridge.cmdQueueEdit({ id: c.queueId, text: "x" }), (e) => e.code === "queue_locked");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: injection failure marks item failed and broadcasts; queue_get exposes reason and terminal state is locked", async () => {
  const { bridge, sent, setIdle } = wiredBusy();
  try {
    bridge.pi.sendUserMessage = () => Promise.reject(new Error("model unavailable"));
    const { queueId } = await bridge.cmdSendLike("steer", { message: "will fail", cid: "cf" });
    setIdle(true);
    bridge.forward({ type: "agent_settled" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const item = bridge.cmdQueueGet().items.find((entry) => entry.id === queueId);
    assert.equal(item.status, "failed");
    assert.equal(item.error, "model unavailable");
    assert.equal(item.code, "internal");
    assert.equal(lastQueue(sent).items.find((entry) => entry.id === queueId).status, "failed");
    const failed = events(sent, "remote_message_failed");
    assert.ok(failed.some((event) => event.cid === "cf" && event.text === "will fail"));
    assert.throws(() => bridge.cmdQueueEdit({ id: queueId, text: "cannot edit" }), (e) => e.code === "queue_locked");
    assert.throws(() => bridge.cmdQueueCancel({ id: queueId }), (e) => e.code === "queue_locked");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: abort marks all pending items failed and agent_settled does not auto-inject them", async () => {
  const { bridge, sent, delivered, setIdle } = wiredBusy();
  try {
    const one = await bridge.cmdSendLike("steer", { message: "first", cid: "s1" });
    const two = await bridge.cmdSendLike("follow_up", { message: "second", cid: "s2" });
    bridge.ctx.abort = () => { setIdle(true); };
    await bridge.cmdAbort();
    assert.equal(delivered.length, 0, "does not inject after abort");
    assert.deepEqual(bridge.remoteQueue.map((item) => item.status), ["failed", "failed"]);
    assert.deepEqual(bridge.remoteQueue.map((item) => item.code), ["aborted", "aborted"]);
    assert.ok(events(sent, "remote_message_failed").some((event) => event.cid === "s1"));
    bridge.forward({ type: "agent_settled" });
    assert.equal(delivered.length, 0);
    assert.equal(bridge.cmdQueueGet().items.every((item) => item.status === "failed"), true);
    assert.equal(one.queueId !== two.queueId, true);
  } finally {
    quiet(bridge);
  }
});

test("remote queue: queue_get/edit/cancel work over command surface with protocol codes on bad id", async () => {
  const { bridge, sent } = wiredBusy();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "command surface", cid: "cq" });
    bridge.runCommand({ id: "q-edit", command: "queue_edit", args: { id: queueId, text: "command surface edited" }, timeoutMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    bridge.runCommand({ id: "q-get", command: "queue_get", args: {}, timeoutMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const get = sent.find((frame) => frame.type === "command_result" && frame.id === "q-get");
    const edit = sent.find((frame) => frame.type === "command_result" && frame.id === "q-edit");
    assert.equal(edit.ok, true);
    assert.equal(get.ok, true);
    assert.equal(get.data.items[0].text, "command surface edited");
    bridge.runCommand({ id: "q-bad", command: "queue_cancel", args: { id: "nope" }, timeoutMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const bad = sent.find((frame) => frame.type === "command_result" && frame.id === "q-bad");
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "not_found");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: legacy message frames also enter queue while busy", async () => {
  const { bridge, delivered } = wiredBusy();
  try {
    bridge.handle({ type: "message", room: "r1", text: "legacy client", cid: "legacy1" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(delivered.length, 0);
    assert.equal(bridge.remoteQueue.length, 1);
    assert.equal(bridge.remoteQueue[0].text, "legacy client");
    assert.equal(bridge.remoteQueue[0].segment, "steer");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: multiple images persist on entry, edit keeps images, injection sends content array", async () => {
  const { bridge, delivered, setIdle } = wiredBusy();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", {
      message: "with two images",
      cid: "img1",
      images: [
        { data: "AAAA", mimeType: "image/png" },
        { data: "BBBB", mimeType: "image/jpeg" },
      ],
    });
    const item = bridge.cmdQueueGet().items.find((entry) => entry.id === queueId);
    assert.deepEqual(item.images, [
      { mimeType: "image/png", bytes: 3 },
      { mimeType: "image/jpeg", bytes: 3 },
    ]);
    bridge.cmdQueueEdit({ id: queueId, text: "with two images (edited)" });
    assert.equal(bridge.cmdQueueGet().items[0].images.length, 2, "editing text preserves images");
    setIdle(true);
    bridge.forward({ type: "agent_settled" });
    assert.equal(delivered.length, 1);
    assert.equal(Array.isArray(delivered[0].content), true);
    assert.deepEqual(delivered[0].content[0], { type: "text", text: "with two images (edited)" });
    assert.equal(delivered[0].content.length, 3, "text + 2 images");
    assert.equal(delivered[0].content[1].type, "image");
  } finally {
    quiet(bridge);
  }
});

test("remote queue: state frame caps text at 4000 chars and pending limit at 20 while memory keeps full text", async () => {
  const { bridge, sent } = wiredBusy();
  try {
    const longText = "x".repeat(5001);
    const { queueId } = await bridge.cmdSendLike("steer", { message: longText, cid: "long" });
    const item = bridge.cmdQueueGet().items.find((entry) => entry.id === queueId);
    assert.equal(item.text.length, 4000);
    assert.equal(lastQueue(sent).items[0].text.length, 4000);
    assert.equal(bridge.remoteQueue.find((entry) => entry.id === queueId).text.length, 5001, "extension memory keeps full text");
    for (let i = 0; i < 19; i += 1) await bridge.cmdSendLike("steer", { message: "item " + i });
    await assert.rejects(
      () => bridge.cmdSendLike("steer", { message: "item 21" }),
      (e) => e.code === "busy",
    );
    assert.equal(bridge.cmdQueueGet().items.length, 20);
  } finally {
    quiet(bridge);
  }
});

test("remote queue (R3-3 truncation): truncated projection sets truncated/textLen; short items omit them", async () => {
  const { bridge, sent } = wiredBusy();
  try {
    const longText = "x".repeat(5001);
    const { queueId } = await bridge.cmdSendLike("steer", { message: longText, cid: "long2" });
    await bridge.cmdSendLike("steer", { message: "short message", cid: "short" });
    const snap = bridge.cmdQueueGet();
    const long = snap.items.find((entry) => entry.id === queueId);
    assert.equal(long.text.length, 4000);
    assert.equal(long.truncated, true, "truncation must be explicit");
    assert.equal(long.textLen, 5001);
    const frameItem = lastQueue(sent).items.find((entry) => entry.id === queueId);
    assert.equal(frameItem.truncated, true);
    assert.equal(frameItem.textLen, 5001);
    assert.equal(frameItem.text.length, 4000, "state frame does not inflate for full-fetch");
    const short = snap.items.find((entry) => entry.cid === "short");
    assert.equal("truncated" in short, false);
    assert.equal("textLen" in short, false);
  } finally {
    quiet(bridge);
  }
});

test("remote queue (R3-3 truncation): queue_get fetches full text by id and editing one spot preserves the rest", async () => {
  const { bridge } = wiredBusy();
  try {
    const longText = "H" + "b".repeat(5000) + "T";
    const { queueId } = await bridge.cmdSendLike("steer", { message: longText, cid: "fulledit" });
    // Single item without full -> still projected with truncation markers.
    const projected = bridge.cmdQueueGet({ id: queueId });
    assert.equal(projected.item.truncated, true);
    assert.equal(projected.item.text.length, 4000);
    // full -> complete text response.
    const full = bridge.cmdQueueGet({ id: queueId, full: true });
    assert.equal(full.ok, true);
    assert.equal(full.item.text, longText);
    assert.equal(full.item.truncated, false);
    assert.equal(full.item.textLen, longText.length);
    // Simulate web client: edit a middle slice of the full text and save -> rest stays byte-for-byte identical.
    const edited = full.item.text.replace("b".repeat(100), "e".repeat(100));
    bridge.cmdQueueEdit({ id: queueId, text: edited });
    assert.equal(bridge.remoteQueue.find((entry) => entry.id === queueId).text, edited);
    assert.equal(edited.length, longText.length);
    // Bad id: both single and full report not_found.
    assert.throws(() => bridge.cmdQueueGet({ id: "nope" }), (e) => e.code === "not_found");
    assert.throws(() => bridge.cmdQueueGet({ id: "nope", full: true }), (e) => e.code === "not_found");
  } finally {
    quiet(bridge);
  }
});

test("remote queue (C-8 optimistic concurrency): queue_edit validates baseHash; concurrent edit returns queue_conflict", async () => {
  const { bridge } = wiredBusy();
  try {
    const longText = "H" + "b".repeat(5000) + "T";
    const { queueId } = await bridge.cmdSendLike("steer", { message: longText, cid: "conflict" });
    // Hash is always computed on full text across state frame, single projection, and full fetch.
    const snapItem = bridge.cmdQueueGet().items.find((entry) => entry.id === queueId);
    const full = bridge.cmdQueueGet({ id: queueId, full: true });
    assert.match(snapItem.textHash, /^[0-9a-f]{8}$/);
    assert.equal(full.item.textHash, snapItem.textHash, "full response hash matches state frame");
    const base = full.item.textHash;

    // Simulate another client editing first -> saving with stale baseHash fails without overwriting.
    bridge.cmdQueueEdit({ id: queueId, text: "other client edit" });
    assert.throws(
      () => bridge.cmdQueueEdit({ id: queueId, text: "stale overwrite", baseHash: base }),
      (e) => e.code === "queue_conflict" && /has been modified by another client/.test(e.message),
    );
    assert.equal(bridge.remoteQueue.find((entry) => entry.id === queueId).text, "other client edit", "conflict must not overwrite silently");

    // Saving with current baseHash succeeds and invalidates the old hash.
    const current = bridge.cmdQueueGet({ id: queueId, full: true });
    const edited = bridge.cmdQueueEdit({ id: queueId, text: "edit on latest", baseHash: current.item.textHash });
    assert.equal(edited.ok, true);
    assert.notEqual(edited.item.textHash, current.item.textHash);
    assert.throws(
      () => bridge.cmdQueueEdit({ id: queueId, text: "overwrite again", baseHash: current.item.textHash }),
      (e) => e.code === "queue_conflict",
      "old hash must be invalidated after save",
    );

    // Without baseHash (legacy client) -> skips check and saves.
    const legacy = bridge.cmdQueueEdit({ id: queueId, text: "legacy client save" });
    assert.equal(legacy.ok, true);
    assert.equal(bridge.remoteQueue.find((entry) => entry.id === queueId).text, "legacy client save");
  } finally {
    quiet(bridge);
  }
});

test("remote queue (R3-3 truncation): full text exceeding fetch limit returns payload_too_large without altering snapshot", async () => {
  const { bridge } = wiredBusy();
  try {
    const huge = "x".repeat(1_200_000); // 1.2 MB > 1 MB limit
    const item = bridge.enqueueRemoteMessage("steer", huge, [], "huge");
    assert.throws(
      () => bridge.cmdQueueGet({ id: item.id, full: true }),
      (e) => e.code === "payload_too_large" && /View the full text on the host/.test(e.message),
      "oversized text must fail explicitly instead of silently truncating",
    );
    const projected = bridge.cmdQueueGet({ id: item.id });
    assert.equal(projected.item.truncated, true);
    assert.equal(projected.item.textLen, huge.length);
    assert.equal(bridge.remoteQueue.find((entry) => entry.id === item.id).text, huge, "extension memory keeps full text");
  } finally {
    quiet(bridge);
  }
});

test("fork lineage (R3-3): parseSessionFile reads parentSession from header and normalizes slashes; null when absent", () => {
  const { bridge } = wired();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lineage-"));
    const child = path.join(dir, "child.jsonl");
    fs.writeFileSync(
      child,
      JSON.stringify({ type: "session", id: "child1", timestamp: "2026-10-22T00:00:00.000Z", cwd: "/w", parentSession: "C:\\sessions\\parent.jsonl" }) +
        "\n" + JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-10-22T00:00:01.000Z", message: { role: "user", content: "hi" } }) + "\n",
      "utf8",
    );
    const row = bridge.parseSessionFile(child, null);
    assert.equal(row.parentSession, "C:/sessions/parent.jsonl");
    const plain = path.join(dir, "plain.jsonl");
    fs.writeFileSync(
      plain,
      JSON.stringify({ type: "session", id: "plain1", timestamp: "2026-10-22T00:00:00.000Z", cwd: "/w" }) + "\n",
      "utf8",
    );
    assert.equal(bridge.parseSessionFile(plain, null).parentSession, null);
  } finally {
    quiet(bridge);
  }
});

/* ---- B-1: onmessage ownership guard (in-flight frames ignored after window close or supersede) ---- */

function installFakeWebSocket(t) {
  const prev = globalThis.WebSocket;
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.bufferedAmount = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(payload) { this.sent.push(JSON.parse(payload)); }
    close() { this.closed = true; this.readyState = 3; }
  }
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    if (prev === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = prev;
  });
  return sockets;
}

function guardBridge(executed, injected) {
  const bridge = new ext.Bridge();
  bridge.closing = false;
  bridge.gateOpen = () => true;
  bridge.roomId = "";
  bridge.executeCommand = async (command) => { executed.push(command); return { ok: true }; };
  bridge.inject = async (text) => { injected.push(text); };
  return bridge;
}

const lateCommand = JSON.stringify({ type: "command", id: "late-1", command: "get_image", args: { entryId: "e", blockIndex: 0 } });
const lateMessage = JSON.stringify({ type: "message", text: "arrived after window closed" });

test("B-1 connection window closed: suspendConnection detaches handlers and ignores in-flight command/message", async (t) => {
  const sockets = installFakeWebSocket(t);
  const executed = [];
  const injected = [];
  const bridge = guardBridge(executed, injected);
  try {
    bridge.connect();
    const ws = sockets[0];
    assert.ok(ws, "connect creates a socket");
    ws.onopen();
    assert.equal(bridge.ws, ws);
    const stale = ws.onmessage;
    assert.equal(typeof stale, "function");

    bridge.suspendConnection();
    assert.equal(bridge.ws, null);
    assert.equal(ws.onmessage, null, "suspendConnection must clear onmessage");
    assert.equal(ws.onopen, null);
    assert.equal(ws.onclose, null);
    assert.equal(ws.onerror, null);

    // Even if a captured handler still fires, the ownership guard must drop it.
    stale({ data: lateCommand });
    stale({ data: lateMessage });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(executed, [], "command frame after close must not execute");
    assert.deepEqual(injected, [], "message frame after close must not inject");
  } finally {
    quiet(bridge);
  }
});

test("B-1 connection window closed (evaluateGate): detaches old socket callbacks and ignores late frames", async (t) => {
  const sockets = installFakeWebSocket(t);
  const executed = [];
  const injected = [];
  const bridge = guardBridge(executed, injected);
  try {
    bridge.connect();
    const ws = sockets[0];
    ws.onopen();
    const stale = ws.onmessage;
    bridge.gateOpen = () => false;
    bridge.evaluateGate("window-closed");
    assert.equal(bridge.ws, null);
    assert.equal(ws.onmessage, null);
    assert.equal(ws.onclose, null);
    stale({ data: lateCommand });
    stale({ data: lateMessage });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(executed, []);
    assert.deepEqual(injected, []);
  } finally {
    quiet(bridge);
  }
});

test("B-1 superseded by new connection: old socket in-flight frames ignored, new socket works", async (t) => {
  const sockets = installFakeWebSocket(t);
  const executed = [];
  const injected = [];
  const bridge = guardBridge(executed, injected);
  try {
    bridge.connect();
    const oldWs = sockets[0];
    oldWs.onopen();
    const stale = oldWs.onmessage;

    bridge.connect();
    const fresh = sockets[1];
    assert.ok(fresh && fresh !== oldWs);
    fresh.onopen();
    assert.equal(bridge.ws, fresh);

    stale({ data: lateCommand });
    stale({ data: lateMessage });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(executed, [], "old socket command must not run on new connection");
    assert.deepEqual(injected, [], "old socket message must not inject on new connection");

    fresh.onmessage({ data: JSON.stringify({ type: "command", id: "fresh-1", command: "get_image", args: {} }) });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(executed, ["get_image"], "new socket command executes normally");
    assert.ok(fresh.sent.some((frame) => frame.type === "command_result" && frame.id === "fresh-1"));
  } finally {
    quiet(bridge);
  }
});

/* ---- B-6: dialog bridge protocol (O1 caps/errors; O2 takeover response implemented) ---- */

test("B-6 dialog response: dialog.respond cap registered with takeover semantics; dialog_claimed/dialog_gone present", () => {
  assert.equal(typeof proto.caps["dialog.respond"], "string");
  assert.match(proto.caps["dialog.respond"], /takeover/, "O2 implemented: description states takeover semantics");
  assert.equal(ext.CLIENT_CAPS.includes("dialog.respond"), true, "declared during handshake now that responses work");
  for (const code of ["dialog_claimed", "dialog_gone"]) {
    assert.ok(proto.errors[code], code);
    assert.equal(proto.errors[code].retryable, false, code + " is a non-retryable decision failure");
  }
});

/* ---- Working pill protocol reservation: agent.state registered without a producer ---- */

test("agent.state reservation: caps synced across all three copies and extension does not advertise it", () => {
  assert.equal(typeof proto.caps["agent.state"], "string");
  assert.match(proto.caps["agent.state"], /agent_state/);
  assert.match(proto.caps["agent.state"], /reserved/, "currently capability-bit reservation only");
  const relayProto = JSON.parse(fs.readFileSync(new URL("../relay/protocol.json", import.meta.url), "utf8"));
  assert.deepEqual(relayProto.caps, proto.caps, "relay copy matches canonical source");
  assert.deepEqual(ext.PROTOCOL.caps, proto.caps, "extension PROTOCOL block matches canonical source");
  assert.equal(ext.CLIENT_CAPS.includes("agent.state"), false, "not advertised until a producer exists");
});

/* ---- Inactive session file operations + tree jump summarize ---- */

const require = createRequire(import.meta.url);
const relayCommands = require("../relay/commands.js");

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-session-file-"));
  const active = path.join(dir, "active.jsonl");
  const target = path.join(dir, "target.jsonl");
  fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "active-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/project" }) + "\n");
  const lines = [
    { type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/project" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "First question" }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "First answer" }], stopReason: "stop" } },
  ];
  fs.writeFileSync(target, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return { dir, active, target };
}

function fileBridge(dir, active) {
  const bridge = new ext.Bridge();
  bridge.ctx = { sessionManager: { getSessionDir: () => dir, getSessionFile: () => active }, isIdle: () => true };
  bridge.loadPiPackage = async () => null;
  return bridge;
}

function cleanup(dir) {
  try { fs.chmodSync(dir, 0o700); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}

test("inactive rename: appends pi session_info while preserving original id/path/parent chain", async () => {
  const { dir, active, target } = fixture();
  try {
    const bridge = fileBridge(dir, active);
    const before = fs.readFileSync(target, "utf8");
    const data = await bridge.executeCommand("rename_session_file", { sessionPath: target, name: "New name" });
    assert.equal(data.ok, true);
    assert.equal(data.id, "sess-1");
    assert.equal(data.sessionPath, target.replace(/\\/g, "/"));
    assert.equal(fs.existsSync(target), true, "does not rename file on disk");
    const after = fs.readFileSync(target, "utf8");
    assert.ok(after.startsWith(before.trim() + "\n"), "existing content preserved verbatim");
    const lines = after.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines[0].id, "sess-1", "session header id unchanged");
    const last = lines.at(-1);
    assert.equal(last.type, "session_info");
    assert.equal(last.name, "New name");
    assert.equal(last.parentId, "a1", "new entry attaches under previous leaf");
    assert.ok(lines.some((entry) => entry.id === last.id) && last.id.length > 0);
    assert.equal(data.session.name, "New name");
    assert.equal(data.session.id, "sess-1");
  } finally {
    cleanup(dir);
  }
});

test("inactive rename: rejects active session, blank name, out-of-bounds path, and missing file", async () => {
  const { dir, active, target } = fixture();
  try {
    const bridge = fileBridge(dir, active);
    await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: active, name: "x" }), (e) => e.code === "bad_args");
    await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: target, name: "   " }), (e) => e.code === "bad_args");
    await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: path.join(dir, "missing.jsonl"), name: "x" }), (e) => e.code === "not_found");

    const outside = path.join(dir, "..", "outside-" + process.pid + ".jsonl");
    fs.writeFileSync(outside, JSON.stringify({ type: "session", id: "out", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n");
    try {
      await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: outside, name: "x" }), (e) => e.code === "bad_args" && /out of bounds/.test(e.message));
    } finally {
      fs.rmSync(outside, { force: true });
    }
  } finally {
    cleanup(dir);
  }
});

test("inactive export: returns full text and JSONL; rejects oversized, corrupted, or unreadable files", async () => {
  const { dir, active, target } = fixture();
  try {
    const bridge = fileBridge(dir, active);
    const raw = fs.readFileSync(target, "utf8");
    const jsonl = await bridge.executeCommand("export_session_file", { sessionPath: target, format: "jsonl" });
    assert.equal(jsonl.text, raw, "JSONL returned verbatim");
    assert.equal(jsonl.totalBytes, Buffer.byteLength(raw));
    assert.equal(jsonl.truncated, false);
    const text = await bridge.executeCommand("export_session_file", { sessionPath: target, format: "text" });
    assert.match(text.text, /\[User\]: First question/);
    assert.match(text.text, /\[Assistant\]: First answer/);
    assert.equal(text.truncated, false);

    const big = path.join(dir, "big.jsonl");
    fs.writeFileSync(big, JSON.stringify({ type: "session", id: "big", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n" + JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "x".repeat(20 * 1024) } }) + "\n");
    await assert.rejects(bridge.executeCommand("export_session_file", { sessionPath: big, format: "jsonl", maxBytes: 16 * 1024 }), (e) => e.code === "payload_too_large" && /exceeding/.test(e.message));

    const corrupt = path.join(dir, "corrupt.jsonl");
    fs.writeFileSync(corrupt, JSON.stringify({ type: "session", id: "c", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n{not json}\n");
    for (const format of ["text", "jsonl"]) {
      await assert.rejects(bridge.executeCommand("export_session_file", { sessionPath: corrupt, format }), (e) => e.code === "internal" && /corrupted/.test(e.message));
    }

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      fs.chmodSync(target, 0o000);
      try {
        await assert.rejects(bridge.executeCommand("export_session_file", { sessionPath: target, format: "text" }), (e) => e.code === "internal" && /permission denied/.test(e.message));
        await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: target, name: "x" }), (e) => e.code === "internal" && /permission denied/.test(e.message));
      } finally {
        fs.chmodSync(target, 0o600);
      }
    }
  } finally {
    cleanup(dir);
  }
});

test("cold fork fallback: copies active branch headlessly without launching pi; rejects empty or corrupted files", async () => {
  const { dir, active, target } = fixture();
  try {
    const bridge = fileBridge(dir, active);
    const data = await bridge.executeCommand("fork_session_file", { sessionPath: target });
    assert.equal(data.ok, true);
    assert.notEqual(data.sessionPath, target);
    assert.ok(data.sessionPath.startsWith(dir.replace(/\\/g, "/") + "/"), "new file resides in session directory");
    const created = fs.readFileSync(data.sessionPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const header = created[0];
    assert.equal(header.type, "session");
    assert.notEqual(header.id, "sess-1");
    assert.equal(header.parentSession, target);
    const messages = created.filter((entry) => entry.type === "message");
    assert.deepEqual(messages.map((entry) => entry.id), ["u1", "a1"], "copies active branch only");
    assert.equal(messages[0].parentId, null);
    assert.equal(messages[1].parentId, "u1");
    assert.equal(data.session.id, header.id);

    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, JSON.stringify({ type: "session", id: "empty", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n");
    await assert.rejects(bridge.executeCommand("fork_session_file", { sessionPath: empty }), (e) => e.code === "bad_args" && /no user or assistant messages/.test(e.message));

    const corrupt = path.join(dir, "corrupt-fork.jsonl");
    fs.writeFileSync(corrupt, JSON.stringify({ type: "session", id: "c", cwd: "/tmp", timestamp: "2026-01-01T00:00:00.000Z" }) + "\nnot-json\n");
    await assert.rejects(bridge.executeCommand("fork_session_file", { sessionPath: corrupt }), (e) => e.code === "internal" && /corrupted/.test(e.message));
  } finally {
    cleanup(dir);
  }
});

test("inactive >8MB: rename and cold fork stream pure files without loading pi package; rejects corrupted tail", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-big-session-"));
  const active = path.join(dir, "active.jsonl");
  const target = path.join(dir, "big.jsonl");
  const big = "x".repeat(9 * 1024 * 1024);
  fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "active-1", cwd: "/tmp/project" }) + "\n");
  const source = [
    { type: "session", version: 3, id: "big-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/project" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "First question" }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: big }] } },
    { type: "message", id: "b1", parentId: null, timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: [{ type: "text", text: "Other branch" }] } },
    { type: "message", id: "a2", parentId: "a1", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "Wrap up" }] } },
    { type: "label", id: "l1", parentId: "a2", timestamp: "2026-01-01T00:00:05.000Z", targetId: "u1", label: "start" },
  ];
  fs.writeFileSync(target, source.map((line) => JSON.stringify(line)).join("\n") + "\n");
  assert.ok(fs.statSync(target).size > 8 * 1024 * 1024, "fixture must exceed legacy 8MB cap");
  try {
    const bridge = fileBridge(dir, active);
    // Pure-file path: any call into the pi package fails this test.
    bridge.loadPiPackage = async () => { throw new Error("inactive file ops must not depend on pi package"); };

    const before = fs.readFileSync(target, "utf8").split("\n");
    const renamed = await bridge.executeCommand("rename_session_file", { sessionPath: target, name: "Big file rename" });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.id, "big-1");
    const afterRename = fs.readFileSync(target, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(afterRename.at(-1).type, "session_info");
    assert.equal(afterRename.at(-1).name, "Big file rename");
    assert.equal(afterRename.at(-1).parentId, "l1", "parent is current leaf (label entry)");
    assert.ok(fs.readFileSync(target, "utf8").startsWith(before.slice(0, -1).join("\n")), "existing prefix preserved verbatim");
    const renamedAgain = await bridge.executeCommand("rename_session_file", { sessionPath: target, name: "Renamed again" });
    assert.equal(renamedAgain.previousName, "Big file rename", "streaming scan reads prior session_info on large files");

    const forked = await bridge.executeCommand("fork_session_file", { sessionPath: target });
    assert.equal(forked.ok, true);
    assert.ok(fs.statSync(forked.sessionPath).size > 8 * 1024 * 1024, "fork output also exceeds 8MB");
    const created = fs.readFileSync(forked.sessionPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(created[0].type, "session");
    assert.notEqual(created[0].id, "big-1");
    assert.equal(created[0].parentSession, target);
    const messages = created.filter((entry) => entry.type === "message");
    assert.deepEqual(messages.map((entry) => entry.id), ["u1", "a1", "a2"], "copies active branch only");
    assert.equal(messages[0].parentId, null);
    assert.equal(messages[1].parentId, "u1");
    assert.equal(messages[1].message.content[0].text.length, big.length, "large message body preserved intact");
    assert.equal(forked.session.messageCount, 3);
    const label = created.filter((entry) => entry.type === "label").at(-1);
    assert.equal(label.targetId, "u1", "label reattached to end of new chain");
    assert.equal(label.parentId, created.at(-2).id, "label parent is previous kept entry");

    const corrupt = path.join(dir, "corrupt-big.jsonl");
    fs.copyFileSync(target, corrupt);
    fs.appendFileSync(corrupt, "not-json\n");
    await assert.rejects(bridge.executeCommand("rename_session_file", { sessionPath: corrupt, name: "x" }), (e) => e.code === "internal" && /corrupted/.test(e.message));
    await assert.rejects(bridge.executeCommand("fork_session_file", { sessionPath: corrupt }), (e) => e.code === "internal" && /corrupted/.test(e.message));
  } finally {
    cleanup(dir);
  }
});

test("navigate_tree summarize: prefers public navigateTree (fires hooks); cancel leaves leaf intact, errors map cleanly", async () => {
  const calls = [];
  const sm = {
    getSessionFile: () => "/tmp/active.jsonl",
    getLeafId: () => "old-leaf",
    getEntry: (id) => ({ id, type: "message" }),
    branch: (id) => calls.push(["branch", id]),
  };
  let navResult = {
    cancelled: false,
    summaryEntry: { summary: "branch summary", details: { readFiles: ["a"], modifiedFiles: ["b", "c"] } },
  };
  const bridge = new ext.Bridge();
  bridge.roomId = "A";
  bridge.connected = true;
  bridge.ws = { bufferedAmount: 0, send() {}, close() {} };
  bridge.ctx = {
    sessionManager: sm,
    isIdle: () => true,
    navigateTree: async (id, opts) => {
      calls.push(["nav", id, opts]);
      return navResult;
    },
  };
  bridge.loadPiPackage = async () => { throw new Error("public navigateTree path must not load summary implementation"); };
  const out = await bridge.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true });
  assert.deepEqual(calls, [["nav", "target-leaf", { summarize: true }]], "calls public navigateTree only");
  assert.equal(out.cancelled, false);
  assert.equal(out.summary, true);
  assert.equal(out.summaryChars, 14);
  assert.deepEqual([out.readFiles, out.modifiedFiles], [1, 2]);
  assert.equal(bridge.gen, 1, "session_tree event bumps generation; no manual double bump");

  // Hook cancelled: pi returns cancelled without changing leaf or generation.
  calls.length = 0;
  navResult = { cancelled: true };
  const cancelled = await bridge.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.summary, false);
  assert.equal(bridge.gen, 1);
  assert.deepEqual(calls, [["nav", "target-leaf", { summarize: true }]]);

  // Real public API errors map to protocol codes rather than unsupported or ok.
  bridge.ctx.navigateTree = async () => { throw new Error("No model available for summarization"); };
  await assert.rejects(
    bridge.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true }),
    (e) => e.code === "no_model",
  );
  assert.equal(bridge.gen, 1, "error does not move leaf or bump generation");

  // Command context (ExtensionCommandContext) can also provide public navigateTree.
  const manualCalls = [];
  const manual = new ext.Bridge();
  manual.roomId = "A";
  manual.connected = true;
  manual.ws = { bufferedAmount: 0, send() {}, close() {} };
  manual.ctx = { sessionManager: sm, isIdle: () => true };
  const result = await manual.runSessionOp("navigate_tree", { targetId: "target-leaf", summarize: true }, {
    navigateTree: async (id, opts) => { manualCalls.push([id, opts]); return { cancelled: false, summaryEntry: { summary: "x" } }; },
  });
  assert.deepEqual(manualCalls, [["target-leaf", { summarize: true }]]);
  assert.equal(result.summary, true);
});

test("navigate_tree summarize: writes branch_summary when available; leaves leaf unchanged when unsupported, missing model, or already at target", async () => {
  const calls = [];
  const sm = {
    getSessionDir: () => os.tmpdir(),
    getSessionFile: () => "/tmp/active.jsonl",
    getLeafId: () => "old-leaf",
    getEntry: (id) => (id === "target-leaf" ? { id, type: "message" } : null),
    branch: (id) => calls.push(["branch", id]),
    branchWithSummary: (...args) => calls.push(["summary", ...args]),
  };
  const bridge = new ext.Bridge();
  bridge.ctx = { sessionManager: sm, isIdle: () => true, model: { id: "m" }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }) } };
  const usage = { input: 1, output: 2 };
  bridge.loadPiPackage = async () => ({
    collectEntriesForBranchSummary: () => ({ entries: [{ id: "old-leaf" }] }),
    generateBranchSummary: async () => ({ summary: "branch summary", usage, readFiles: ["a"], modifiedFiles: [] }),
  });
  const out = await bridge.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true });
  assert.equal(out.summary, true);
  assert.equal(out.summaryChars, 14);
  assert.deepEqual(calls, [["summary", "target-leaf", "branch summary", { readFiles: ["a"], modifiedFiles: [] }, false, usage]]);

  // Missing summary API: fails with unsupported instead of silently jumping.
  const missing = new ext.Bridge();
  missing.ctx = { sessionManager: sm, isIdle: () => true, model: { id: "m" } };
  missing.loadPiPackage = async () => null;
  const before = calls.length;
  await assert.rejects(missing.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true }), (e) => e.code === "unsupported");
  assert.equal(calls.length, before, "leaf unchanged on unsupported");
  await missing.executeCommand("navigate_tree", { targetId: "target-leaf" });
  assert.deepEqual(calls.at(-1), ["branch", "target-leaf"], "plain jump still uses branch");

  const noModel = new ext.Bridge();
  noModel.ctx = { sessionManager: sm, isIdle: () => true, model: null };
  noModel.loadPiPackage = bridge.loadPiPackage;
  await assert.rejects(noModel.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true }), (e) => e.code === "no_model");

  const atLeaf = new ext.Bridge();
  atLeaf.ctx = { sessionManager: { ...sm, getLeafId: () => "target-leaf" }, isIdle: () => true, model: { id: "m" } };
  atLeaf.loadPiPackage = async () => ({ collectEntriesForBranchSummary: () => ({ entries: [] }), generateBranchSummary: async () => ({ summary: "x" }) });
  const noop = await atLeaf.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true });
  assert.equal(noop.summary, false);
  assert.equal(noop.noop, true);

  // When no entries need summarizing, still jumps directly without pretending noop=true.
  const noEntries = new ext.Bridge();
  noEntries.ctx = { sessionManager: { ...sm, branch: (id) => calls.push(["branch-empty", id]) }, isIdle: () => true, model: { id: "m" } };
  noEntries.loadPiPackage = async () => ({ collectEntriesForBranchSummary: () => ({ entries: [] }), generateBranchSummary: async () => ({ summary: "x" }) });
  const emptyJump = await noEntries.executeCommand("navigate_tree", { targetId: "target-leaf", summarize: true });
  assert.equal(emptyJump.summary, false);
  assert.equal(emptyJump.noop, false);
  assert.deepEqual(calls.at(-1), ["branch-empty", "target-leaf"]);

  assert.deepEqual(bridge.normalizeOpArgs("navigate_tree", { targetId: "t", summarize: true }), { targetId: "t", summarize: true });
  assert.deepEqual(bridge.normalizeOpArgs("navigate_tree", { targetId: "t" }), { targetId: "t" });
});

test("relay command whitelist/timeouts: inactive file ops route without room; summarize uses 120s", () => {
  for (const command of ["rename_session_file", "export_session_file", "fork_session_file"]) {
    assert.ok(relayCommands.DEVICE_COMMANDS.has(command), command);
    assert.ok(relayCommands.INACTIVE_SESSION_COMMANDS.has(command), command);
    assert.equal(relayCommands.commandTimeoutMs(command, {}), 30000);
  }
  assert.equal(relayCommands.commandTimeoutMs("navigate_tree", { summarize: true }), 120000);
  assert.equal(relayCommands.commandTimeoutMs("navigate_tree", {}), 30000);
});

/* ---- Body search (R4-2): host scans sessionDir with honest budget and truncation ---- */

function bodyFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-search-"));
  const active = path.join(dir, "active.jsonl");
  const write = (name, lines) => fs.writeFileSync(path.join(dir, name), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  write("active.jsonl", [
    { type: "session", version: 3, id: "act-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/a" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Active session question" }] } },
  ]);
  // Needle appears only in message body (not title/first message/cwd); title comes from trailing session_info.
  write("body.jsonl", [
    { type: "session", version: 3, id: "body-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/b" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Ordinary opening line" }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "This amethyst has nice color and deserves a closer look." }], stopReason: "stop" } },
    { type: "session_info", id: "si1", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z", name: "Gem session" },
  ]);
  // Multiple hits: count per message, keep at most 3 snippets.
  const many = [{ type: "session", version: 3, id: "many-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/c" }];
  for (let i = 0; i < 5; i++) {
    many.push({ type: "message", id: "m" + i, parentId: null, timestamp: "2026-01-01T00:00:0" + i + ".000Z", message: { role: "assistant", content: [{ type: "text", text: "Mention #" + i + " of amethyst" }], stopReason: "stop" } });
  }
  write("many.jsonl", many);
  // Outside jail: matching file outside sessionDir must never be returned.
  const outside = path.join(dir, "..", "outside-body-" + process.pid + ".jsonl");
  fs.writeFileSync(outside, JSON.stringify({ type: "message", id: "x1", message: { role: "user", content: "amethyst outside jail" } }) + "\n");
  return { dir, active, outside };
}

test("body search: scans inside sessionDir only with accurate snippets, titles, counts, and jail", async () => {
  const { dir, active, outside } = bodyFixture();
  try {
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.query, "amethyst");
    assert.equal(out.totalFiles, 3);
    assert.equal(out.scannedFiles, 3);
    assert.equal(out.truncated, false, "full scan must not set truncated");
    const byId = Object.fromEntries(out.results.map((r) => [r.id, r]));
    assert.deepEqual(Object.keys(byId).sort(), ["body-1", "many-1"], "excludes outside files and non-matching files");
    const body = byId["body-1"];
    assert.equal(body.session, path.join(dir, "body.jsonl").replace(/\\/g, "/"));
    assert.equal(body.title, "Gem session", "title taken from trailing session_info");
    assert.equal(body.cwd, "/work/b");
    assert.equal(body.matchCount, 1);
    assert.equal(body.snippets.length, 1);
    assert.ok(body.snippets[0].text.includes("amethyst"), "snippet includes match");
    assert.ok(body.snippets[0].text.length <= 160, "snippet stays within protocol cap");
    assert.equal(body.snippets[0].entryId, "a1");
    const many = byId["many-1"];
    assert.equal(many.matchCount, 5, "matches counted per entry");
    assert.equal(many.snippets.length, 3, "at most 3 snippets per session");
    assert.equal(many.title, "many-1", "falls back to session id when unnamed with no first message");
    // Case-insensitive matching.
    const upper = await bridge.executeCommand("search_session_bodies", { query: "AMETHYST" });
    assert.equal(upper.results.length, 2);
  } finally {
    cleanup(dir);
    try { fs.rmSync(outside, { force: true }); } catch {}
  }
});

test("body search: rejects too-short/too-long queries with bad_args; missing sessionDir returns empty result", async () => {
  const { dir, active } = bodyFixture();
  try {
    const bridge = fileBridge(dir, active);
    await assert.rejects(bridge.executeCommand("search_session_bodies", { query: "a" }), (e) => e.code === "bad_args");
    await assert.rejects(bridge.executeCommand("search_session_bodies", { query: "x".repeat(101) }), (e) => e.code === "bad_args");
    await assert.rejects(bridge.executeCommand("search_session_bodies", {}), (e) => e.code === "bad_args");
    const none = await bridge.executeCommand("search_session_bodies", { query: "nonexistent phrase" });
    assert.deepEqual(none.results, []);
    assert.equal(none.truncated, false);
    assert.equal(none.scannedFiles, 3);
    const noDir = new ext.Bridge();
    noDir.ctx = { sessionManager: { getSessionDir: () => path.join(dir, "missing-dir"), getSessionFile: () => null }, isIdle: () => true };
    const empty = await noDir.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.deepEqual(empty, { query: "amethyst", results: [], truncated: false, scannedFiles: 0, totalFiles: 0 });
  } finally {
    cleanup(dir);
  }
});

test("body search: file count cap and result cap both report truncated=true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-cap-"));
  const active = path.join(dir, "active.jsonl");
  try {
    // 205 files > 200 cap: stops at 200, sets truncated, reports totalFiles accurately.
    for (let i = 0; i < 205; i++) {
      const name = "f" + String(i).padStart(3, "0") + ".jsonl";
      fs.writeFileSync(path.join(dir, name), JSON.stringify({ type: "session", version: 3, id: "f" + i, cwd: "/w" }) + "\n");
      const t = new Date(1700000000000 + i * 1000);
      fs.utimesSync(path.join(dir, name), t, t);
    }
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act", cwd: "/w" }) + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.totalFiles, 206);
    assert.equal(out.scannedFiles, 200, "file scan cap is 200 (protocol limits)");
    assert.equal(out.truncated, true, "incomplete scan must set truncated");
    assert.deepEqual(out.results, []);
  } finally {
    cleanup(dir);
  }

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-cap2-"));
  const active2 = path.join(dir2, "active.jsonl");
  try {
    // 25 matching files > global cap 20: returns 20 sessions with truncated=true.
    for (let i = 0; i < 25; i++) {
      const name = "h" + String(i).padStart(2, "0") + ".jsonl";
      const lines = [
        { type: "session", version: 3, id: "h" + i, cwd: "/w" },
        { type: "message", id: "u1", message: { role: "user", content: "amethyst" } },
      ];
      fs.writeFileSync(path.join(dir2, name), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const t = new Date(1700000000000 + i * 1000);
      fs.utimesSync(path.join(dir2, name), t, t);
    }
    fs.writeFileSync(active2, JSON.stringify({ type: "session", version: 3, id: "act2", cwd: "/w" }) + "\n");
    const bridge = fileBridge(dir2, active2);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.results.length, 20, "global result cap is 20 (protocol limits)");
    assert.equal(out.truncated, true);
    assert.equal(out.totalFiles, 26);
  } finally {
    cleanup(dir2);
  }
});

test("body search: per-session hit count caps at 50 and oversized tool outputs are truncated per entry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-count-"));
  const active = path.join(dir, "active.jsonl");
  try {
    const lines = [{ type: "session", version: 3, id: "cap-1", cwd: "/w" }];
    for (let i = 0; i < 60; i++) {
      lines.push({ type: "message", id: "m" + i, message: { role: "assistant", content: [{ type: "text", text: "amethyst " + i }] } });
    }
    // Oversized tool output: needle after 40KB falls past bodySearchEntryTextMax and is not counted.
    const big = "x".repeat(40000) + "amethyst outside truncation";
    lines.push({ type: "message", id: "big1", message: { role: "tool_result", content: [{ type: "text", text: big }] } });
    fs.writeFileSync(path.join(dir, "cap.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act3", cwd: "/w" }) + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    const hit = out.results.find((r) => r.id === "cap-1");
    assert.ok(hit, "cap session should match");
    assert.equal(hit.matchCount, 50, "hit count caps at 50 instead of 61");
    assert.equal(hit.snippets.length, 3);
  } finally {
    cleanup(dir);
  }
});

test("body search: read failure on last file sets truncated=true and excludes it from scannedFiles (B-1/B-3)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-err-"));
  const active = path.join(dir, "a-hit.jsonl");
  const victim = path.join(dir, "z-victim.jsonl");
  try {
    const write = (name, id, mtimeOffset) => {
      const lines = [
        { type: "session", version: 3, id, cwd: "/w" },
        { type: "message", id: "u1", message: { role: "user", content: "mentioning amethyst here" } },
      ];
      const p = path.join(dir, name);
      fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const t = new Date(1700000000000 + mtimeOffset);
      fs.utimesSync(p, t, t);
    };
    // Scans newest-first by mtime: a, b, then victim last.
    write("a-hit.jsonl", "a-1", 2000);
    write("b-hit.jsonl", "b-1", 1000);
    write("z-victim.jsonl", "victim-1", 0);
    const bridge = fileBridge(dir, active);
    const pending = bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    // Replace victim with a directory before async stream read reaches it to trigger a read error reliably (even as root).
    fs.rmSync(victim);
    fs.mkdirSync(victim);
    const out = await pending;
    assert.equal(out.totalFiles, 3);
    assert.equal(out.truncated, true, "incomplete last file must report truncated (B-1)");
    assert.equal(out.scannedFiles, 2, "failed file excluded from scannedFiles (B-3)");
    assert.deepEqual(out.results.map((r) => r.id).sort(), ["a-1", "b-1"], "earlier hits remain; failed file omitted");
  } finally {
    cleanup(dir);
  }
});

/* ---- Body search B-2 (R5-1): giant single-line budget enforcement ---- */

test("body search: giant line over limit is dropped without parsing; surrounding lines match and truncated=true (B-2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-giant-"));
  const active = path.join(dir, "active.jsonl");
  try {
    assert.equal(proto.limits.bodySearchLineMaxBytes, 4194304, "single-line cap registered in protocol limits (4MiB)");
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act-g", cwd: "/w" }) + "\n");
    // Giant line: 6MiB ASCII body with match placed past the 4MiB cap.
    const giant = { type: "message", id: "g1", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(6 * 1024 * 1024) + "amethyst buried after giant tail" }] } };
    const lines = [
      { type: "session", version: 3, id: "giant-1", cwd: "/w" },
      { type: "message", id: "u1", message: { role: "user", content: "before giant line amethyst" } },
      giant,
      { type: "message", id: "u2", message: { role: "user", content: "after giant line amethyst" } },
    ];
    fs.writeFileSync(path.join(dir, "giant.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.totalFiles, 2);
    assert.equal(out.truncated, true, "skipped line must set truncated");
    assert.equal(out.scannedFiles, 1, "file with skipped line does not count as fully scanned");
    assert.equal(out.results.length, 1);
    const hit = out.results[0];
    assert.equal(hit.id, "giant-1");
    assert.equal(hit.matchCount, 2, "counts only the two normal lines before/after the giant line");
    assert.ok(hit.snippets.every((s) => !s.text.includes("buried after giant tail")), "giant line snippet must not appear");
  } finally {
    cleanup(dir);
  }
});

test("body search: file containing only a giant line returns empty results with truncated=true (B-2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-giantonly-"));
  const active = path.join(dir, "active.jsonl");
  try {
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act-o", cwd: "/w" }) + "\n");
    const giant = { type: "message", id: "g1", message: { role: "user", content: [{ type: "text", text: "amethyst at giant line start will also be dropped " + "x".repeat(6 * 1024 * 1024) }] } };
    fs.writeFileSync(path.join(dir, "only.jsonl"), JSON.stringify(giant) + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.totalFiles, 2);
    assert.deepEqual(out.results, [], "hits inside giant line are dropped even near the start");
    assert.equal(out.truncated, true);
    assert.equal(out.scannedFiles, 1, "only active counts as fully scanned");
  } finally {
    cleanup(dir);
  }
});

test("body search: ~1MiB line below limit parses intact and matches without truncation (B-2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-longline-"));
  const active = path.join(dir, "active.jsonl");
  try {
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act-l", cwd: "/w" }) + "\n");
    // Padding lives outside message text to test the 4MiB line limit independently of the 32KB entry-text cap.
    const entry = {
      type: "message", id: "m1",
      pad: "x".repeat(1024 * 1024),
      message: { role: "user", content: [{ type: "text", text: "long line body filler" + "a".repeat(200) + "amethyst at body tail" }] },
    };
    const lines = [{ type: "session", version: 3, id: "long-1", cwd: "/w" }, entry];
    fs.writeFileSync(path.join(dir, "long.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: "amethyst" });
    assert.equal(out.truncated, false, "line under cap must not set truncated");
    assert.equal(out.scannedFiles, 2);
    const hit = out.results.find((r) => r.id === "long-1");
    assert.ok(hit, "long-line session should match");
    assert.equal(hit.matchCount, 1);
    assert.ok(hit.snippets[0].text.includes("amethyst"));
  } finally {
    cleanup(dir);
  }
});

test("body search: multibyte UTF-8 split across 64KB chunk boundary decodes cleanly without replacement chars (B-2)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-body-cjk-"));
  const active = path.join(dir, "active.jsonl");
  const CJK_NEEDLE = "\u7d2b\u6c34\u6676";
  try {
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "act-c", cwd: "/w" }) + "\n");
    const header = JSON.stringify({ type: "session", version: 3, id: "cjk-1", cwd: "/w" });
    // Pad positions the first byte of the 3-byte UTF-8 lead character at file offset 65535 so fs.createReadStream's
    // default 64KB chunk splits it across reads; StringDecoder must keep the code point intact.
    const mk = (pad) => JSON.stringify({ type: "message", id: "m1", pad, message: { role: "user", content: [{ type: "text", text: CJK_NEEDLE + " across chunk boundary" }] } });
    const probe = mk("");
    const base = Buffer.byteLength(header + "\n", "utf8") + Buffer.byteLength(probe.slice(0, probe.indexOf(CJK_NEEDLE)), "utf8");
    const line = mk("x".repeat(65535 - base));
    assert.equal(Buffer.byteLength(header + "\n" + line.slice(0, line.indexOf(CJK_NEEDLE)), "utf8"), 65535, "fixture self-check: needle starts at offset 65535");
    fs.writeFileSync(path.join(dir, "cjk.jsonl"), header + "\n" + line + "\n");
    const bridge = fileBridge(dir, active);
    const out = await bridge.executeCommand("search_session_bodies", { query: CJK_NEEDLE });
    assert.equal(out.truncated, false);
    const hit = out.results.find((r) => r.id === "cjk-1");
    assert.ok(hit, "split multibyte needle must still match");
    assert.equal(hit.matchCount, 1);
    assert.ok(hit.snippets[0].text.includes(CJK_NEEDLE), "snippet contains intact needle");
    assert.ok(!hit.snippets[0].text.includes("\uFFFD"), "snippet contains no replacement character");
  } finally {
    cleanup(dir);
  }
});

test("relay command classification: search_session_bodies is a device command with 30s slow-read timeout (R4-2)", () => {
  assert.ok(relayCommands.DEVICE_COMMANDS.has("search_session_bodies"), "registered in device command whitelist");
  assert.equal(relayCommands.commandTimeoutMs("search_session_bodies", {}), 30000, "30s slow-read tier");
  assert.equal(relayCommands.READONLY_DEVICE_COMMANDS.has("search_session_bodies"), false, "requires extension sessionDir, not sessionless direct routing");
});

/* ---------------- P9 §4.6: delete session prefers trash and reports method ---------------- */

/** Places a fake trash on PATH (/bin/mv on POSIX; trash.cmd + move on Windows). */
function fakeTrashEnv(bin, movedDir) {
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(movedDir, { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(
      path.join(bin, "trash.cmd"),
      '@echo off\r\nif "%~1"=="--" shift\r\nmove /Y %* "' + movedDir + '\\" >nul\r\nexit /b 0\r\n',
    );
    return { PATH: bin };
  }
  fs.writeFileSync(
    path.join(bin, "trash"),
    "#!/bin/sh\n/bin/mkdir -p " + JSON.stringify(movedDir) + "\n/bin/mv -- \"$@\" " + JSON.stringify(movedDir + "/") + " 2>/dev/null\nexit 0\n",
  );
  fs.chmodSync(path.join(bin, "trash"), 0o755);
  return { PATH: bin };
}

test("P9: deleteLikePi uses trash when available and falls back to unlink (env injection)", (t) => {
  const host = process.platform;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-del-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const moved = path.join(dir, "moved");
  const env = fakeTrashEnv(bin, moved);
  assert.equal(ext.hasTrashCommand(host, env), true);
  assert.equal(ext.hasTrashCommand(host, { PATH: path.join(dir, "empty") }), false);

  const f1 = path.join(dir, "1700_s1.jsonl");
  fs.writeFileSync(f1, "{}\n");
  assert.deepEqual(ext.deleteLikePi(f1, host, env), { ok: true, method: "trash" });
  assert.equal(fs.existsSync(f1), false);
  assert.ok(fs.readdirSync(moved).includes("1700_s1.jsonl"), "file moved to fake trash");

  const f2 = path.join(dir, "1700_s2.jsonl");
  fs.writeFileSync(f2, "{}\n");
  assert.deepEqual(ext.deleteLikePi(f2, host, { PATH: path.join(dir, "empty") }), { ok: true, method: "unlink" });
  assert.equal(fs.existsSync(f2), false);
});

test("P9: cmdDeleteSession returns method and blocks deleting the current session", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-sessions-"));
  const savedPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const emptyBin = path.join(dir, "bin");
  fs.mkdirSync(emptyBin);
  process.env.PATH = emptyBin; // ensure no trash -> falls back to unlink
  const file = path.join(dir, "1700_s1.jsonl");
  fs.writeFileSync(file, "{}\n");

  const makeBridge = (currentFile) => {
    const bridge = new ext.Bridge();
    bridge.ctx = { sessionManager: { getSessionDir: () => dir, getSessionFile: () => currentFile } };
    return bridge;
  };

  // Current session cannot be deleted.
  const current = makeBridge(file);
  assert.throws(() => current.cmdDeleteSession({ sessionPath: file }), (e) => e.code === "bad_args" && /Cannot delete the current session/.test(e.message));
  assert.equal(fs.existsSync(file), true, "file untouched when rejected");

  // Normal deletion returns method=unlink.
  const other = makeBridge("");
  assert.throws(() => other.cmdDeleteSession({ sessionPath: file }), /header/i);
  assert.ok(fs.existsSync(file), "a failed header read never authorizes a deletion");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "s1" }) + "\n");
  assert.throws(() => other.cmdDeleteSession({ sessionPath: file, sessionId: "other" }), e => e.code === "session_switched");
  assert.ok(fs.existsSync(file));
  const out = other.cmdDeleteSession({ sessionPath: file });
  assert.equal(out.ok, true);
  assert.equal(out.method, "unlink");
  assert.equal(out.deleted, file.replace(/\\/g, "/"));
  assert.equal(fs.existsSync(file), false);

  // With trash available returns method=trash.
  const bin = path.join(dir, "trash-bin");
  const moved = path.join(dir, "moved");
  process.env.PATH = fakeTrashEnv(bin, moved).PATH;
  const file2 = path.join(dir, "1700_s2.jsonl");
  fs.writeFileSync(file2, JSON.stringify({ type: "session", id: "s2" }) + "\n");
  const out2 = makeBridge("").cmdDeleteSession({ sessionPath: file2 });
  assert.equal(out2.method, "trash");
  assert.equal(fs.existsSync(file2), false);
  assert.ok(fs.readdirSync(moved).includes("1700_s2.jsonl"));
});

test("Track1A: runSessionOp dirty flag, refreshContext/clearQueue, and pi.on(context) isolation (including tool loop and Turn2)", async (t) => {
  const prevRelay = process.env.PI_REMOTE_RELAY;
  const prevToken = process.env.PI_REMOTE_TOKEN;
  process.env.PI_REMOTE_RELAY = "ws://127.0.0.1:1";
  process.env.PI_REMOTE_TOKEN = "track1a-token";
  t.after(() => {
    if (prevRelay === undefined) delete process.env.PI_REMOTE_RELAY;
    else process.env.PI_REMOTE_RELAY = prevRelay;
    if (prevToken === undefined) delete process.env.PI_REMOTE_TOKEN;
    else process.env.PI_REMOTE_TOKEN = prevToken;
  });

  const freshJiti = createJiti(import.meta.url, { moduleCache: false, interopDefault: false });
  const freshExt = await freshJiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);

  const handlers = new Map();
  const commands = new Map();
  const mockPi = {
    registerCommand(name, def) { commands.set(name, def); },
    registerTool() {},
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
  };
  freshExt.default(mockPi);

  const contextHandler = handlers.get("context")?.[0];
  const sessionStartHandler = handlers.get("session_start")?.[0];
  const shutdownHandler = handlers.get("session_shutdown")?.[0];
  assert.equal(typeof contextHandler, "function", "must register context hook");
  assert.equal(typeof sessionStartHandler, "function");
  t.after(() => { try { shutdownHandler?.(); } catch {} });

  const oldU = { role: "user", content: [{ type: "text", text: "Old session question" }], timestamp: 100 };
  const oldA = { role: "assistant", content: [{ type: "text", text: "Old session answer" }], timestamp: 101 };
  let activeMessages = [oldU, oldA];
  let currentId = "sess-old";
  let currentFile = "/tmp/sess-old.jsonl";
  let refreshCount = 0;
  let clearQueueCount = 0;

  const sm = {
    sessionId: currentId,
    cwd: "/tmp/proj",
    getSessionId: () => currentId,
    getSessionFile: () => currentFile,
    getEntries: () => [],
    buildSessionContext: () => ({ messages: activeMessages }),
    newSession() {
      currentId = "sess-new";
      currentFile = "/tmp/sess-new.jsonl";
      this.sessionId = currentId;
      activeMessages = [];
      return currentFile;
    },
  };
  const ownerSession = {
    refreshContext() { refreshCount += 1; },
    clearQueue() { clearQueueCount += 1; },
  };
  const cmdCtx = {
    sessionManager: sm,
    isIdle: () => true,
    owner: { session: ownerSession },
  };

  sessionStartHandler({}, cmdCtx);
  assert.equal(contextHandler({ messages: [oldU, oldA] }, cmdCtx), undefined, "context hook stays out when clean");

  const manual = commands.get("pi-remote");
  assert.ok(manual);
  await manual.handler("new", cmdCtx);
  assert.ok(refreshCount >= 1, "runSessionOp triggers refreshContext");
  assert.ok(clearQueueCount >= 1, "runSessionOp triggers clearQueue");

  // Case 1: Turn1 just submitted; agent still carries old prefix [oldU, oldA, newU] before newU lands in sm.
  const tNow = Date.now() + 10;
  const newU = { role: "user", content: [{ type: "text", text: "New session first question" }], timestamp: tNow };
  const res1 = contextHandler({ messages: [oldU, oldA, newU] }, cmdCtx);
  assert.deepEqual(res1.messages, [newU], "strips old prefix while keeping pending newU");

  // Case 2: mid tool loop; newU is in sm while Agent.state.messages still holds [oldU, oldA] plus toolCall/toolResult.
  activeMessages = [newU];
  const toolCallMsg = { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }], timestamp: tNow + 1 };
  const toolResMsg = { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "ok" }], timestamp: tNow + 2 };
  const res2 = contextHandler({ messages: [oldU, oldA, newU, toolCallMsg, toolResMsg] }, cmdCtx);
  assert.deepEqual(res2.messages, [newU, toolCallMsg, toolResMsg], "preserves current turn without duplicates during tool loop");

  // Case 3: session_start rebinding a fresh runtime session clears dirty flag.
  sessionStartHandler({}, { sessionManager: { ...sm, sessionId: "sess-fresh", getSessionId: () => "sess-fresh" }, isIdle: () => true });
  assert.equal(contextHandler({ messages: [newU] }, cmdCtx), undefined, "stops rewriting after session_start");
});

test("Track1A: fork position (before/at), turn-1 before uses newSession, get_fork_messages uses getBranch, runSessionOp returns sessionId", async () => {
  const { bridge } = wired();
  let branchCalls = [];
  let newSessionCalls = [];
  let activeId = "s-orig";
  let activeFile = "/tmp/s-orig.jsonl";
  const allEntries = [
    { id: "u1", parentId: null, type: "message", message: { role: "user", content: [{ type: "text", text: "First question" }] } },
    { id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "First answer" }] } },
    { id: "u-dead", parentId: "a1", type: "message", message: { role: "user", content: [{ type: "text", text: "Discarded branch" }] } },
    { id: "u2", parentId: "a1", type: "message", message: { role: "user", content: [{ type: "text", text: "Second question" }] } },
    { id: "a2", parentId: "u2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Second answer" }] } },
  ];
  const branchEntries = [allEntries[0], allEntries[1], allEntries[3], allEntries[4]];
  bridge.ctx = {
    isIdle: () => true,
    sessionManager: {
      sessionId: activeId,
      cwd: "/tmp/proj",
      getSessionId: () => activeId,
      getSessionFile: () => activeFile,
      getEntries: () => allEntries,
      getBranch: () => branchEntries,
      buildSessionContext: () => ({ messages: branchEntries.map((e) => e.message) }),
      createBranchedSession(id) {
        branchCalls.push(id);
        activeId = "s-branched-" + id;
        activeFile = "/tmp/" + activeId + ".jsonl";
        return activeFile;
      },
      newSession(opts) {
        newSessionCalls.push(opts);
        activeId = "s-new-from-turn1";
        activeFile = "/tmp/" + activeId + ".jsonl";
        return activeFile;
      },
    },
  };

  // get_fork_messages excludes discarded branch u-dead.
  const forkList = bridge.cmdGetForkMessages();
  assert.deepEqual(forkList.messages.map((m) => m.entryId), ["u1", "u2"]);

  // u2 defaults to before -> stops at parentId(a1) and returns text.
  const beforeU2 = await bridge.runSessionOp("fork", { entryId: "u2" });
  assert.equal(branchCalls.at(-1), "a1");
  assert.equal(beforeU2.text, "Second question");
  assert.equal(beforeU2.sessionId, "s-branched-a1");
  assert.equal(bridge.sessionContextDirty, true, "bindSession inside runSessionOp does not clear sessionContextDirty");

  // u2 explicit at -> stops at u2 without returning text.
  const atU2 = await bridge.runSessionOp("fork", { entryId: "u2", position: "at" });
  assert.equal(branchCalls.at(-1), "u2");
  assert.equal("text" in atU2, false);

  // a1 defaults to at -> stops at a1 without returning text.
  const atA1 = await bridge.runSessionOp("fork", { entryId: "a1" });
  assert.equal(branchCalls.at(-1), "a1");
  assert.equal("text" in atA1, false);

  // u1 (no parentId) before -> calls sm.newSession({ parentSession }) and returns text.
  const beforeU1 = await bridge.runSessionOp("fork", { entryId: "u1", position: "before" });
  assert.equal(newSessionCalls.length, 1);
  assert.ok(newSessionCalls[0].parentSession);
  assert.equal(beforeU1.text, "First question");
  assert.equal(beforeU1.sessionId, "s-new-from-turn1");

  // Direct bindSession with a fresh sessionId resets sessionContextDirty.
  bridge.bindSession({ isIdle: () => true, sessionManager: { ...bridge.ctx.sessionManager, sessionId: "s-fresh", getSessionId: () => "s-fresh" } });
  assert.equal(bridge.sessionContextDirty, false);
});

test("Track1A: jailInactiveSessionPath cross-project security check and exact node fork in cmdForkSessionFile", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cross-proj-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsRoot = path.join(root, "sessions");
  const dirA = path.join(sessionsRoot, "--work-projA--");
  const dirB = path.join(sessionsRoot, "--work-projB--");
  const badSibling = path.join(sessionsRoot, "not-encoded");
  const outsideFile = path.join(root, "outside.jsonl");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(badSibling, { recursive: true });
  fs.writeFileSync(outsideFile, JSON.stringify({ type: "session", id: "out", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }) + "\n");
  fs.writeFileSync(path.join(badSibling, "s.jsonl"), JSON.stringify({ type: "session", id: "bad", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }) + "\n");

  const activeA = path.join(dirA, "active.jsonl");
  fs.writeFileSync(activeA, JSON.stringify({ type: "session", version: 3, id: "act-a", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/projA" }) + "\n");

  const targetB = path.join(dirB, "targetB.jsonl");
  const lines = [
    { type: "session", version: 3, id: "sess-b", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work/projB" },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "B first question" }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "B first answer" }] } },
    { type: "message", id: "u2", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "user", content: [{ type: "text", text: "B second question" }] } },
    { type: "message", id: "a2", parentId: "u2", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "B second answer" }] } },
  ];
  fs.writeFileSync(targetB, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const bridge = fileBridge(dirA, activeA);
  // switch_session keeps strict jailSessionPath, disallowing sibling project dirs.
  assert.throws(() => bridge.jailSessionPath(targetB), (e) => e.code === "bad_args" && /out of bounds/.test(e.message));
  // jailInactiveSessionPath allows encoded --*-- sibling dirs, rejects outside and non-encoded siblings.
  assert.equal(bridge.jailInactiveSessionPath(targetB), path.resolve(targetB));
  assert.throws(() => bridge.jailInactiveSessionPath(outsideFile), (e) => e.code === "bad_args" && /out of bounds/.test(e.message));
  assert.throws(() => bridge.jailInactiveSessionPath(path.join(badSibling, "s.jsonl")), (e) => e.code === "bad_args" && /out of bounds/.test(e.message));

  // Cross-project fork (position=before u2): outputs into dirB with [u1, a1].
  const forked = await bridge.executeCommand("fork_session_file", { sessionPath: targetB, entryId: "u2", position: "before" });
  assert.equal(forked.ok, true);
  assert.equal(path.dirname(forked.sessionPath), dirB.replace(/\\/g, "/"));
  assert.equal(forked.firstMessage, "B first question");
  assert.equal(forked.name, null);
  assert.equal(forked.session.messageCount, 2);

  // Missing node -> not_found.
  await assert.rejects(
    bridge.executeCommand("fork_session_file", { sessionPath: targetB, entryId: "missing-node", position: "at" }),
    (e) => e.code === "not_found",
  );

  // First entry u1 before -> empty branch (header only).
  const emptyFork = await bridge.executeCommand("fork_session_file", { sessionPath: targetB, entryId: "u1", position: "before" });
  assert.equal(emptyFork.ok, true);
  assert.equal(emptyFork.session.messageCount, 0);
});

test("Track1A: session-library active branch rebuild and attach.cjs device-level file_ops end-to-end", async (t) => {
  const lib = require("../deploy/session-library.cjs");
  const { AttachController } = require("../deploy/attach.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-fileops-"));
  const origSessionDirEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  t.after(() => {
    if (origSessionDirEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = origSessionDirEnv;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const projB = path.join(root, "--work-projB--");
  fs.mkdirSync(projB, { recursive: true });
  const file = path.join(projB, "2026-01-01T00-00-00-000Z_sess-tree.jsonl");
  const treeLines = [
    { type: "session", version: 3, id: "sess-tree", timestamp: 1000, cwd: "/work/projB" },
    { type: "message", id: "u1", parentId: null, timestamp: 1001, message: { role: "user", content: [{ type: "text", text: "Trunk Q1" }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: 1002, message: { role: "assistant", content: [{ type: "text", text: "Trunk A1" }] } },
    { type: "message", id: "u-dead", parentId: "a1", timestamp: 1003, message: { role: "user", content: [{ type: "text", text: "Discarded Q from tree jump" }] } },
    { type: "message", id: "u2", parentId: "a1", timestamp: 1004, message: { role: "user", content: [{ type: "text", text: "Active branch Q2" }] } },
  ];
  fs.writeFileSync(file, treeLines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  // 1) readArchive recognizes active branch [u1, a1, u2] only, excluding u-dead.
  const arch = lib.readArchive(file);
  assert.equal(arch.messageCount, 3);
  assert.deepEqual(arch.messages.map((m) => m.id), ["u1", "a1", "u2"]);

  // 2) AttachController runs rename / export / fork with zero online rooms and pushes manifest + archive.
  const sentFrames = [];
  const ctrl = new AttachController({
    deviceId: "dev-1",
    accountId: "acc-1",
    attachFile: path.join(root, "attach.json"),
    writeOut: () => {},
  });
  t.after(() => { if (ctrl.libraryTimer) clearTimeout(ctrl.libraryTimer); });
  ctrl.send = (frame) => { sentFrames.push(frame); return true; };

  await ctrl.onRenameSessionFile({ id: "cmd-rn", args: { sessionPath: file, name: "Tree branch new name" } });
  const rnReply = sentFrames.find((f) => f.type === "command_result" && f.id === "cmd-rn");
  assert.equal(rnReply.ok, true);
  assert.equal(rnReply.data.name, "Tree branch new name");
  assert.ok(sentFrames.some((f) => f.type === "session_manifest" && f.sessions[0]?.name === "Tree branch new name"));
  assert.ok(sentFrames.some((f) => f.type === "session_archive" && f.session?.name === "Tree branch new name"));

  await ctrl.onExportSessionFile({ id: "cmd-ex", args: { sessionPath: file, format: "text" } });
  const exReply = sentFrames.find((f) => f.type === "command_result" && f.id === "cmd-ex");
  assert.equal(exReply.ok, true);
  assert.match(exReply.data.text, /Active branch Q2/);
  assert.doesNotMatch(exReply.data.text, /Discarded Q from tree jump/);

  await ctrl.onForkSessionFile({ id: "cmd-fk", args: { sessionPath: file, entryId: "u2", position: "before" } });
  const fkReply = sentFrames.find((f) => f.type === "command_result" && f.id === "cmd-fk");
  assert.equal(fkReply.ok, true);
  assert.equal(fkReply.data.session.messageCount, 2);
  assert.equal(fkReply.data.text, "Active branch Q2");

  // Running session rejects rename_session_file.
  ctrl.onlineRooms = [{ id: "sess-tree", cwd: "/work/projB" }];
  await ctrl.onRenameSessionFile({ id: "cmd-rn-busy", args: { sessionPath: file, name: "Forbidden rename" } });
  const busyReply = sentFrames.find((f) => f.type === "command_result" && f.id === "cmd-rn-busy");
  assert.equal(busyReply.ok, false);
  assert.equal(busyReply.code, "session_running");
});

test("Track1A: relay/viewer.js session.file_ops routes directly without rooms or across projects and indexes forks", async (t) => {
  const { startRelay } = require("../relay/server.js");
  const WebSocket = require("ws");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-relay-fileops-"));
  const sockets = [];
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir,
    quiet: true,
    exitOnListenError: false,
    localToken: "test-local-token-fileops",
    viewerToken: "test-viewer-token-fileops",
    adminToken: "test-admin-token-fileops",
    perMessageDeflate: false,
  });
  t.after(async () => {
    for (const s of sockets) {
      try { s.terminate(); } catch {}
    }
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const connectWs = (url, authFrameObj) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const inbox = [];
    const waiters = [];
    const timer = setTimeout(() => reject(new Error(`timed out connecting or waiting for auth_result: ${authFrameObj.role}`)), 4000);
    ws.on("message", (buf) => {
      const f = JSON.parse(String(buf));
      inbox.push(f);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(f)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(f);
        }
      }
    });
    const waitFor = (pred, label = "frame", ms = 4000) => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const w = {
          pred,
          resolve: res,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(w);
            if (idx >= 0) waiters.splice(idx, 1);
            rej(new Error(`timed out waiting for ${label}; received: ${inbox.map((x) => x.type).join(",")}`));
          }, ms),
        };
        waiters.push(w);
      });
    };
    ws.on("open", async () => {
      try {
        ws.send(JSON.stringify(authFrameObj));
        const auth = await waitFor((f) => f.type === "auth_result", "auth_result");
        clearTimeout(timer);
        resolve({ ws, auth, inbox, waitFor });
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const DEV = "dev-fileops";
  const attach = await connectWs(`ws://127.0.0.1:${relay.localPort}`, {
    type: "auth",
    role: "local",
    proto: 4,
    token: "test-local-token-fileops",
    caps: ["err.v4", "session.files", "fs.browse", "device.ops", "session.file_ops"],
    client: { kind: "attach", version: "4.0.0", platform: "macos" },
  });
  attach.ws.send(JSON.stringify({
    type: "device_register",
    device: {
      id: DEV,
      accountId: "admin",
      name: "Mac",
      platform: "macos",
      projects: ["/work/projA"],
    },
  }));
  await attach.waitFor((f) => f.type === "room_list", "device room_list");

  // Seed session under /work/projB.
  attach.ws.send(JSON.stringify({
    type: "session_manifest",
    deviceId: DEV,
    full: false,
    updatedAt: Date.now(),
    sessions: [{ id: "sess-b", path: "/sessions/--work-projB--/sess-b.jsonl", cwd: "/work/projB", name: "Session B", messageCount: 2, updatedAt: Date.now() }],
  }));
  for (let i = 0; i < 40 && !relay.index.getSession("admin", DEV, "sess-b"); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  const viewer = await connectWs(`ws://127.0.0.1:${relay.viewerPort}`, {
    type: "auth",
    role: "viewer",
    proto: 4,
    token: "test-viewer-token-fileops",
    caps: ["err.v4"],
  });
  const devEntry = (viewer.auth.devices || []).find((d) => d.id === DEV);
  assert.ok(devEntry && devEntry.features.includes("session.file_ops"), "devices[].features must include session.file_ops");

  // 1) Zero-room direct routing to attach; fork writes result.data.session into relay.index immediately.
  viewer.ws.send(JSON.stringify({
    type: "command",
    id: "v-fk-1",
    deviceId: DEV,
    command: "fork_session_file",
    args: { sessionPath: "/sessions/--work-projB--/sess-b.jsonl" },
  }));
  const attachFk = await attach.waitFor((f) => f.type === "command" && f.command === "fork_session_file", "attach fork_session_file");
  const forkedRow = { id: "sess-b-fork", path: "/sessions/--work-projB--/sess-b-fork.jsonl", cwd: "/work/projB", name: null, firstMessage: "hi", messageCount: 2, updatedAt: Date.now(), parentSession: "/sessions/--work-projB--/sess-b.jsonl", active: false };
  attach.ws.send(JSON.stringify({
    type: "command_result",
    id: attachFk.id,
    deviceId: DEV,
    ok: true,
    data: { id: "sess-b-fork", sessionPath: forkedRow.path, parentSession: forkedRow.parentSession, cwd: "/work/projB", session: forkedRow },
  }));
  const ackFk = await viewer.waitFor((f) => f.type === "ack" && f.id === "v-fk-1", "ack v-fk-1");
  assert.equal(ackFk.ok, true);
  assert.equal(relay.index.getSession("admin", DEV, "sess-b-fork").path, forkedRow.path, "fork result indexed immediately");

  // 2) With an active /work/projA room, renaming /work/projB still routes directly to attach.
  const extA = await connectWs(`ws://127.0.0.1:${relay.localPort}`, {
    type: "auth",
    role: "local",
    proto: 4,
    token: "test-local-token-fileops",
    caps: ["err.v4", "sync.v3"],
  });
  extA.ws.send(JSON.stringify({
    type: "room_register",
    room: { id: "room-projA", deviceId: DEV, cwd: "/work/projA", name: "Room A" },
  }));
  await extA.waitFor((f) => f.type === "room_registered", "room_registered");

  viewer.ws.send(JSON.stringify({
    type: "command",
    id: "v-rn-1",
    deviceId: DEV,
    command: "rename_session_file",
    args: { sessionPath: "/sessions/--work-projB--/sess-b.jsonl", name: "Cross-project new name" },
  }));
  const attachRn = await attach.waitFor((f) => f.type === "command" && f.command === "rename_session_file", "attach rename_session_file");
  assert.equal(extA.inbox.some((f) => f.type === "command" && f.command === "rename_session_file"), false, "must not route to /work/projA room");
  attach.ws.send(JSON.stringify({
    type: "command_result",
    id: attachRn.id,
    deviceId: DEV,
    ok: true,
    data: { id: "sess-b", name: "Cross-project new name", session: { id: "sess-b", path: "/sessions/--work-projB--/sess-b.jsonl", cwd: "/work/projB", name: "Cross-project new name", updatedAt: Date.now() } },
  }));
  const ackRn = await viewer.waitFor((f) => f.type === "ack" && f.id === "v-rn-1", "ack v-rn-1");
  assert.equal(ackRn.ok, true);
  assert.equal(relay.index.getSession("admin", DEV, "sess-b").name, "Cross-project new name");
});

test("queue_cancel emits one content-free cancellation receipt with the right cid", async () => {
  const { bridge, sent, delivered, setIdle } = wiredBusy();
  try {
    const q = await bridge.cmdSendLike("follow_up", {message: "never send", cid:"test-cancel"});
    bridge.cmdQueueCancel({ id: q.queueId });
    const result = events(sent, "remote_message_canceled");
    assert.equal(result.length, 1);
    assert.equal(result[0].cid, "test-cancel");
    assert.equal(result[0].text, undefined);
    setIdle(true);
    bridge.flushRemoteQueue("idle");
    assert.equal(delivered.length, 0);
    assert.equal(events(sent, "remote_message_failed").length, 0);
  } finally {
    quiet(bridge);
  }
});

test("host receipt replay only retains bounded terminal metadata until a matching acknowledgement", () => {
  const { bridge, sent } = wired();
  try {
    bridge.relayCaps = new Set(["msg.receipts"]);
    bridge.authed = false;
    bridge.sendEvent({ type: "remote_message", cid: "never", text: "private body" }, true);
    bridge.sendEvent({ type: "remote_message_failed", cid: "fail", text: "private body", error: "private details" }, true);
    bridge.sendEvent({ type: "remote_message_delivered", cid: "ok" }, true);
    bridge.sendEvent({ type: "remote_message_canceled", cid: "cancel" }, true);
    assert.equal(sent.length, 0);
    assert.equal(bridge.pendingMessageReceipts.size, 3);
    assert.ok(!JSON.stringify([...bridge.pendingMessageReceipts]).includes("private"));
    bridge.authed = true;
    bridge.syncSnapshot = () => {};
    bridge.handle({ type: "room_registered", room: "other" });
    assert.equal(sent.length, 0);
    bridge.handle({ type: "room_registered", room: "r1" });
    const replayed = sent.filter(f => f.receiptReplay);
    assert.deepEqual(replayed.map(f => f.event.cid), ["fail", "ok", "cancel"]);
    assert.ok(!JSON.stringify(replayed).includes("private"));
    assert.equal(events(sent, "remote_message").length, 0);
    const ack = { type: "message_receipt", room: "r1", cid: "ok", eventType: "remote_message_delivered" };
    bridge.handle({ ...ack, room: "other" });
    bridge.handle({ ...ack, eventType: "remote_message_failed" });
    assert.equal(bridge.pendingMessageReceipts.size, 3);
    bridge.handle(ack);
    assert.equal(bridge.pendingMessageReceipts.size, 2);
    bridge.handle({ type: "room_registered", room: "r1" });
    assert.equal(events(sent, "remote_message_delivered").length, 1);
    bridge.authed = false;
    for (let n = 0; n < 215; n++) bridge.sendEvent({ type: "remote_message_delivered", cid: "test-" + n }, true);
    assert.equal(bridge.pendingMessageReceipts.size, 200);
    for (const pending of bridge.pendingMessageReceipts.values()) pending.observed -= 600001;
    bridge.authed = true;
    bridge.handle({ type: "room_registered", room: "r1" });
    assert.equal(bridge.pendingMessageReceipts.size, 0);
    assert.equal(events(sent, "remote_message_delivered").length, 1);
  } finally { quiet(bridge); }
});

test("host receipt replay never crosses rooms and legacy relays do not wait for an acknowledgement", () => {
  const { bridge, sent } = wired();
  try {
    bridge.syncSnapshot = () => {};
    bridge.sendEvent({ type: "remote_message_delivered", cid: "live" }, true);
    assert.equal(bridge.pendingMessageReceipts.size, 0);
    bridge.authed = false;
    bridge.sendEvent({ type: "remote_message_delivered", cid: "lost" }, true);
    bridge.roomId = "other";
    bridge.authed = true;
    bridge.handle({ type: "room_registered", room: "other" });
    assert.equal(bridge.pendingMessageReceipts.size, 0);
    assert.equal(events(sent, "remote_message_delivered").length, 1);
    bridge.authed = false;
    bridge.sendEvent({ type: "remote_message_canceled", cid: "canceled" }, true);
    bridge.authed = true;
    bridge.handle({ type: "room_registered", room: "other" });
    bridge.handle({ type: "room_registered", room: "other" });
    assert.equal(events(sent, "remote_message_canceled").length, 1);
    assert.equal(bridge.pendingMessageReceipts.size, 0);
  } finally { quiet(bridge); }
});

test("delivery identity: preflight and both lifecycle frames for one message cannot acknowledge two identical requests", async () => {
  const { bridge, sent } = wired();
  try {
    for (const cid of ["a", "b", "c"]) await bridge.executeCommand("prompt", { message: "same", cid });
    const confirmed = () => events(sent, "remote_message_delivered").map(e => e.cid);
    bridge.trackDelivery({ type: "before_agent_start", prompt: "same" });
    assert.deepEqual(confirmed(), [], "preflight can still be aborted");
    const message = { role: "user", content: "same", timestamp: 15 };
    bridge.trackDelivery({ type: "message_start", message });
    bridge.trackDelivery({ type: "message_end", message: { ...message } });
    assert.deepEqual(confirmed(), ["a"]);
    bridge.trackDelivery({ type: "message_start", message: { ...message, timestamp: 16 } });
    bridge.trackDelivery({ type: "message_end", message: { ...message, timestamp: 16 } });
    assert.deepEqual(confirmed(), ["a", "b"]);
    bridge.trackDelivery({ type: "message_end", message: { ...message, timestamp: 17 } });
    assert.deepEqual(confirmed(), ["a", "b", "c"], "end-only hosts still settle");
  } finally { quiet(bridge); }
});

test("delivery identity: a late end matching a previously started user message cannot consume the next request", async () => {
  const { bridge, sent } = wired();
  try {
    const message = { role: "user", content: "test" };
    await bridge.executeCommand("prompt", { message: "test", cid: "first" });
    bridge.trackDelivery({ type: "message_start", message });
    await bridge.executeCommand("prompt", { message: "test", cid: "next" });
    bridge.trackDelivery({ type: "message_end", message });
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["first"]);
    assert.equal(bridge.pendingDeliveries.length, 1);
  } finally { quiet(bridge); }
});

test("delivery identity: delayed end (>15s) leaves the second identical request pending", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { bridge, sent } = wired();
  try {
    for (const cid of ["a", "b"]) {
      await bridge.executeCommand("prompt", { message: "same", cid });
    }
    const message = { role: "user", content: "same", timestamp: 15 };
    bridge.trackDelivery({ type: "message_start", message });
    t.mock.timers.tick(15001);
    bridge.trackDelivery({ type: "message_end", message: { ...message } });
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["a"]);
    assert.equal(bridge.pendingDeliveries.length, 1);
    assert.equal(bridge.pendingDeliveries[0].cid, "b");
  } finally { quiet(bridge); }
});

test("delivery identity: messages with a shared long prefix, image hints and abort matching retain distinct identities", async () => {
  const { bridge, sent } = wired();
  try {
    const prefix = "weekly report. ".repeat(150);
    const a = prefix + "one", b = prefix + "two";
    await bridge.executeCommand("prompt", { message: a, cid: "one" });
    await bridge.executeCommand("prompt", { message: b, cid: "two" });
    assert.equal(bridge.matchQueueDeliveries([b])[0].cid, "two");
    bridge.trackDelivery({ type: "message_start", message: { role: "user", content: b + "\n\n[Image: original 100x100]" } });
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["two"]);
    assert.equal(bridge.pendingDeliveries[0].cid, "one");
    bridge.steeringQueue = [a];
    bridge.consumeQueuedUser({ role: "user", content: b });
    assert.deepEqual(bridge.steeringQueue, [a]);
    assert.equal(bridge.dropDelivery(b), false);
    assert.equal(bridge.pendingDeliveries.length, 1);
  } finally { quiet(bridge); }
});

test("abort barrier covers synchronous and asynchronous settle events for commands and legacy aborts", async () => {
  for (const legacy of [false,true]) for (const asynchronous of [false,true]) {
    const {bridge,setIdle,delivered,sent}=wiredBusy();
    try {
      await bridge.cmdSendLike("steer",{message:"stop this too",cid:"steer"});
      await bridge.cmdSendLike("follow_up",{message:"never inject",cid:"follow"});
      const settle = () => {
        setIdle(true);
        bridge.forward({type:"turn_end"});
        bridge.forward({type:"agent_settled"});
      };
      bridge.ctx.abort = () => asynchronous ? Promise.resolve().then(settle) : settle();
      if(legacy) bridge.handle({type:"abort",room:bridge.roomId});
      else await bridge.cmdAbort();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(delivered.length,0,JSON.stringify({legacy,asynchronous}));
      assert.deepEqual(events(sent,"remote_message_failed").map(event=>event.cid),["steer","follow"]);
      assert.ok(bridge.remoteQueue.every(item=>item.status==="failed"&&item.code==="aborted"));
    } finally { quiet(bridge); }
  }
});

test("abort barrier belongs to its original session and never clears a later room's queue", async () => {
  const {bridge,delivered,sent}=wiredBusy();
  try {
    await bridge.cmdSendLike("follow_up",{message:"old",cid:"old"});
    let release;
    bridge.ctx.abort=()=>new Promise(resolve=>{release=resolve;});
    const stopped=bridge.cmdAbort();
    bridge.resetRemoteQueueForSession("switch","session_switched","r1");
    bridge.roomId="different";
    bridge.ctx={model:{id:"m"},isIdle:()=>false};
    await bridge.cmdSendLike("follow_up",{message:"new message",cid:"new"});
    release();
    await assert.rejects(stopped,error=>error.code==="session_switched");
    assert.equal(bridge.remoteQueue[0].status,"pending");
    assert.equal(events(sent,"remote_message_failed").some(event=>event.cid==="new"),false);
    assert.equal(delivered.length,0);
  } finally { quiet(bridge); }
});

test("abort barrier prevents concurrent injection and reports a host that never became idle", async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  const {bridge,delivered}=wiredBusy();
  try {
    const queued=await bridge.cmdSendLike("follow_up",{message:"queued",cid:"queued"});
    bridge.ctx.abort=()=>{};
    const stopped=bridge.cmdAbort();
    await assert.rejects(bridge.cmdQueueSend({id:queued.queueId,interrupt:false}),error=>["busy","queue_locked"].includes(error.code));
    const timeout=assert.rejects(stopped,error=>error.code==="timeout"||error.code==="busy");
    for(let i=0;i<75;i++) {t.mock.timers.tick(155);await Promise.resolve();}
    await timeout;
    assert.equal(delivered.length,0);
  } finally { quiet(bridge); }
});

test("conditional prompts require confirmed model, provider, reasoning and tools before injection and after waiting", async () => {
  const { bridge, sent, delivered } = wired();
  try {
    const model = { provider: "fixture", id: "example", reasoning: true, thinkingLevelMap: { low: null } };
    bridge.ctx.model = model;
    let changes = 0;
    bridge.pi.setThinkingLevel = () => { changes++ };
    bridge.pi.getThinkingLevel = () => "high";
    bridge.pi.getActiveTools = () => ["read", "ls"];
    await assert.rejects(bridge.executeCommand("set_thinking_level", { level: "low" }), { code: "bad_args" });
    assert.equal(changes, 0);
    const choice = { model: { provider: model.provider, modelId: model.id }, thinkingLevel: "high", askOnly: true };
    for (const other of [
      { model: { ...choice.model, provider: "unrelated" } },
      { model: { ...choice.model, modelId: "something-else" } },
      { thinkingLevel: "off" },
    ]) {
      await assert.rejects(bridge.cmdSendLike("prompt", { message: "not approved", expectedSelection: other }), { code: "not_ready" });
    }
    bridge.ctx.isIdle = () => false;
    const queued = await bridge.cmdSendLike("follow_up", { message: "waiting", expectedSelection: choice, cid: "expected" });
    assert.equal(queued.disposition, "queued");
    assert.ok(!JSON.stringify(queued.queue).includes("expectedSelection"));
    bridge.pi.getActiveTools = () => ["read", "write"];
    let aborted = false;
    bridge.ctx.abort = () => { aborted = true };
    await assert.rejects(bridge.cmdQueueSend({ id: queued.queueId, interrupt: true }), { code: "not_ready" });
    assert.equal(aborted, false, "a blocked queued item must not stop the current request");
    bridge.ctx.isIdle = () => true;
    bridge.flushRemoteQueue("idle");
    assert.equal(delivered.length, 0);
    assert.equal(bridge.remoteQueue[0].status, "failed");
    assert.deepEqual(events(sent, "remote_message_failed").map(e => e.cid), ["expected"]);
    bridge.pi.getActiveTools = () => ["read"];
    await bridge.cmdSendLike("prompt", { message: "approved", expectedSelection: choice });
    assert.equal(delivered.length, 1);
  } finally { quiet(bridge); }
});

test("image restrictions are enforced before queueing and once again before consuming a queued image", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-image-restrictions-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => {
    if (original == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = path.join(home, "settings.json");
  const args = { message: "image", images: [{ data: "c2FtcGxl", mimeType: "image/png" }], cid: "photo" };
  const { bridge, sent, delivered } = wired();
  try {
    bridge.ctx.isIdle = () => false;
    bridge.ctx.model.input = ["text"];
    await assert.rejects(bridge.cmdSendLike("steer", args), { code: "unsupported" });
    bridge.ctx.model.input = ["text", "image"];
    fs.writeFileSync(file, "{");
    await assert.rejects(bridge.cmdSendLike("follow_up", args), { code: "not_ready" });
    fs.writeFileSync(file, '{"images":{"blockImages":true}}');
    await assert.rejects(bridge.cmdSendLike("follow_up", args), { code: "bad_args" });
    assert.equal(bridge.remoteQueue.length, 0);
    fs.writeFileSync(file, "{}");
    await bridge.cmdSendLike("follow_up", args);
    fs.writeFileSync(file, '{"images":{"blockImages":true}}');
    bridge.ctx.isIdle = () => true;
    bridge.flushRemoteQueue();
    assert.equal(bridge.remoteQueue[0].status, "failed");
    assert.equal(delivered.length, 0);
    assert.deepEqual(events(sent, "remote_message_failed").map(e => e.cid), ["photo"]);
  } finally { quiet(bridge); }
});

test("session.resync requires a current device and never publishes an earlier room generation", async t => {
  const prior = process.env.PI_REMOTE_DEVICE_ID;
  process.env.PI_REMOTE_DEVICE_ID = "desktop";
  const { bridge, sent } = wired();
  t.after(() => {
    quiet(bridge);
    if (prior === undefined) delete process.env.PI_REMOTE_DEVICE_ID;
    else process.env.PI_REMOTE_DEVICE_ID = prior;
  });
  const request = { type: "session_resync", deviceId: "desktop", resyncId: "6f".repeat(16) };
  bridge.handle(request);
  assert(!bridge.pendingManifest);
  bridge.applyRelayCaps({ ok: true, proto: 4, caps: ["session.resync"] });
  bridge.handle({ ...request, resyncId: "bad" });
  bridge.handle({ ...request, deviceId: "foreign" });
  assert(!bridge.pendingManifest);
  bridge.handle(request);
  quiet(bridge);
  const row = { id: bridge.roomId, cwd: "/notes", path: "/notes/log.jsonl", name: "Archive", updatedAt: 123 };
  bridge.collectSessions = async () => [row];
  await bridge.flushManifest();
  const response = sent.find(f => f.type === "session_manifest");
  assert(response.full);
  assert.equal(response.deviceId, request.deviceId);
  assert.equal(response.resyncId, request.resyncId);
  bridge.collectSessions = async () => {
    bridge.gen++;
    return [row];
  };
  bridge.handle({ ...request, resyncId: "f0".repeat(16) });
  quiet(bridge);
  await bridge.flushManifest();
  assert.equal(sent.filter(f => f.type === "session_manifest").length, 1);
});

test("reconnecting after a clock correction replays receipts without exposing the local timer", () => {
  const { bridge, sent } = wired();
  try {
    bridge.relayCaps = new Set(["msg.receipts"]);
    bridge.authed = false;
    for (const [cid, skew] of [["late", 3600000], ["early", -3600000]]) {
      bridge.sendEvent({ type: "remote_message_delivered", cid }, true);
      bridge.pendingMessageReceipts.get(cid).at += skew;
    }
    bridge.authed = true;
    bridge.syncSnapshot = () => {};
    bridge.handle({ type: "room_registered", room: "r1" });
    const recovered = sent.filter(f => f.receiptReplay).map(f => f.event);
    assert.deepEqual(recovered.map(f => f.cid), ["late", "early"]);
    for (const event of recovered) {
      assert.deepEqual(Object.keys(event).sort(), ["at", "cid", "type"]);
      assert.equal(bridge.pendingMessageReceipts.get(event.cid).at, event.at);
    }
  } finally { quiet(bridge); }
});

test("search ignores unrelated JSONL with message-like records in a shared directory", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-directory-"));
  try {
    const active = path.join(dir, "work.jsonl");
    const line = JSON.stringify({ type: "message", id: "entry", message: { role: "user", content: "visible note" } }) + "\n";
    fs.writeFileSync(active, JSON.stringify({ type: "session", version: 3, id: "work", cwd: dir }) + "\n" + line);
    fs.writeFileSync(path.join(dir, "log.jsonl"), '{"type":"diagnosis"}\n' + line);
    fs.writeFileSync(path.join(dir, "raw.jsonl"), line);
    const bridge = fileBridge(dir, active);
    const result = await bridge.executeCommand("search_session_bodies", { query: "visible note" });
    assert.deepEqual(result.results.map(s => s.id), ["work"]);
  } finally { cleanup(dir); }
});

test("switching by id refuses a duplicate and a renamed file with another header", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-switch-id-"));
  try {
    const file = path.join(dir, "123_my_session.jsonl");
    const copy = path.join(dir, "456_my_session.jsonl");
    const bridge = fileBridge(dir, path.join(dir, "active.jsonl"));
    const row = id => JSON.stringify({ type: "session", id, version: 3, cwd: dir }) + "\n";
    const resolve = () => bridge.normalizeOpArgs("switch_session", { sessionId: "my_session" });
    const refused = error => error.code === "session_switched";
    fs.writeFileSync(file, row("my_session"));
    fs.copyFileSync(file, copy);
    assert.throws(resolve, refused);
    fs.unlinkSync(copy);
    const selected = resolve();
    assert.equal(fs.realpathSync(selected.sessionPath), fs.realpathSync(file));
    fs.writeFileSync(file, row("another"));
    assert.throws(resolve, refused);
    assert.throws(() => bridge.normalizeOpArgs("switch_session", { sessionPath: file, sessionId: "my_session" }), refused);
  } finally { cleanup(dir); }
});
