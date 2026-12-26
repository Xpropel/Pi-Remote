import { authenticated } from "./helpers/attach-v5.cjs";
// Extension protocol v5: auth frame, relay capability negotiation, error codes on command failures, message cid tracking (echo / delivered / failed).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

process.env.PI_REMOTE_LOG = path.join(os.tmpdir(), "pi-remote-extension-v5-test.log");
process.env.PI_REMOTE_TOKEN = "";

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);
const proto = (await import("../protocol/v5.json", { with: { type: "json" } })).default;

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
  clearTimeout(bridge.sessionChange?.timer);
  bridge.sessionChange = null;
  for (const key of ["syncTimer", "probeTimer", "reconnectTimer", "coalesceTimer"]) {
    if (bridge[key]) clearTimeout(bridge[key]);
    bridge[key] = null;
  }
}

test("auth frame: includes proto/caps/client, and only the chosen credential", () => {
  const f = ext.authFrame({ PI_REMOTE_TOKEN: "lt", PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "dt" }, "darwin");
  assert.equal(f.type, "auth");
  assert.equal(f.role, "local");
  assert.equal(f.proto, proto.proto);
  assert.deepEqual(f.caps, ext.CLIENT_CAPS);
  for (const cap of f.caps) assert.ok(cap in proto.caps, "capability must be registered in protocol/v5.json: " + cap);
  assert.deepEqual(f.client, { kind: "extension", version: "5.0.0", platform: "macos" });
  assert.equal(f.deviceId, "dev-1");
  assert.equal(f.deviceToken, "dt");
  assert.equal("token" in f, false);
  const legacy = ext.authFrame({ PI_REMOTE_TOKEN: "lt", PI_REMOTE_DEVICE_ID: "dev-1" }, "win32");
  assert.equal("deviceToken" in legacy, false, "id without token omits device auth field");
  assert.equal(legacy.client.platform, "windows");
  const tokenOnly = ext.authFrame({ PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "dt" }, "darwin");
  assert.equal("token" in tokenOnly, false, "unset shared token is not sent as empty string");
});

test("v5 always uses live labels and sync independently of optional encryption support", () => {
  const { bridge, sent } = wired();
  bridge.applyRelayCaps(authenticated({ caps: [], auth: "token" }));
  assert.equal(bridge.relayAuth, "token");
  assert.equal(bridge.relayCaps.has("crypto.content"), false);
  bridge.requestSync("probe");
  assert.equal(sent.at(-1).type, "sync");
  bridge.forward({ type: "session_info_changed", name: "Local" });
  assert.equal(sent.find(f => f.type === "room_label").sessionName, "Local");
  bridge.applyRelayCaps(authenticated({ caps: ["crypto.content"], auth: "key" }));
  assert.equal(bridge.relayCaps.has("crypto.content"), true);
  assert.equal(bridge.relayAuth, "key");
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
  bridge.handle(authenticated({ proto: 5, caps: ["sync.v3"] }));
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

test("queued message >8000 chars is returned in full on abort while queue_update stays capped at 8000 chars", async () => {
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
    await bridge.executeCommand("abort", {});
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

test("queued message <=8000 chars returns unchanged on abort", async () => {
  const { bridge, sent } = wired();
  try {
    const full = "b".repeat(8000);
    bridge.watchDelivery(full, "edge-8k");
    bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    assert.equal(events(sent, "queue_update")[0].steering[0].content, full);
    const { sets } = armAbortEditor(bridge, { before: "draft", after: full + "\n\ndraft" });
    await bridge.executeCommand("abort", {});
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

test("abort handback leaves editor untouched and emits no extra failures on mismatch, remaining pending, no UI, or none pending", async () => {
  const full = "a".repeat(8000) + "Z";

  const prefix = wired();
  try {
    prefix.bridge.watchDelivery(full, "pre-1");
    prefix.bridge.noteQueuedInput({ text: full, streamingBehavior: "steer" });
    const { sets } = armAbortEditor(prefix.bridge, { before: "", after: full.slice(0, 8000) });
    await prefix.bridge.executeCommand("abort", {});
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
    await still.bridge.executeCommand("abort", {});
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
    await noUi.bridge.executeCommand("abort", {});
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
    await none.bridge.executeCommand("abort", {});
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

    fresh.onmessage({ data: lateCommand });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(executed, [], "the replacement connection must authenticate first");
    fresh.onmessage({ data: JSON.stringify(authenticated()) });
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

/* ---- Live Pi navigation and command boundaries ---- */

const require = createRequire(import.meta.url);
const relayCommands = require("../relay/commands.js");

function fileBridge(dir, active) {
  const bridge = new ext.Bridge();
  bridge.ctx = { cwd: dir, sessionManager: { getSessionDir: () => dir, getSessionFile: () => active }, isIdle: () => true };
  bridge.loadPiPackage = async () => null;
  return bridge;
}

function cleanup(dir) {
  try { fs.chmodSync(dir, 0o700); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}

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

test("rooms reject all direct offline file operations, including path-based requests", async () => {
  const bridge = new ext.Bridge();
  for (const command of ["rename_session_file", "export_session_file", "fork_session_file", "delete_session"]) {
    await assert.rejects(bridge.executeCommand(command, { sessionPath: "a.jsonl" }), { code: "unknown_command" });
  }
  assert.equal("jailInactiveSessionPath" in bridge, false);
  assert.equal("forkSessionFileReadOnly" in bridge, false);
  assert.equal(relayCommands.commandTimeoutMs("navigate_tree", { summarize: true }), 120000);
  assert.equal(relayCommands.commandTimeoutMs("navigate_tree", {}), 30000);
});

test("a room cannot scan a project or run a device content query", async () => {
  const bridge = new ext.Bridge();
  for (const command of ["search_session_bodies", "sessions.searchContent"]) {
    await assert.rejects(bridge.executeCommand(command, { query: "test" }), { code: "unknown_command" });
  }
  assert.equal("cmdSearchSessionBodies" in bridge, false);
  assert.equal("scanSessionBody" in bridge, false);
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

test("host receipt replay never crosses rooms and always waits for a matching confirmation", () => {
  const { bridge, sent } = wired();
  try {
    bridge.syncSnapshot = () => {};
    bridge.sendEvent({ type: "remote_message_delivered", cid: "live" }, true);
    assert.equal(bridge.pendingMessageReceipts.size, 1);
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
    assert.equal(bridge.pendingMessageReceipts.size, 1);
    bridge.handle({ type: "message_receipt", room: "other", cid: "canceled", eventType: "remote_message_canceled" });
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

test("stop commands guard synchronous and asynchronous settle events, including the direct session switch path", async () => {
  for (const remote of [false,true]) for (const asynchronous of [false,true]) {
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
      if(remote) bridge.handle({type:"command", id:"stop", command:"abort", room:bridge.roomId});
      else await bridge.cmdAbort();
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(delivered.length,0,JSON.stringify({remote,asynchronous}));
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

test("a running extension cannot publish a catalog when asked to rescan a device", () => {
  const { bridge, sent } = wired();
  bridge.applyRelayCaps(authenticated());
  bridge.handle({ type: "session_resync", deviceId: "desktop", resyncId: "6f".repeat(16) });
  assert.deepEqual(sent, []);
  assert.equal(bridge.flushManifest, undefined);
  assert.ok(!ext.CLIENT_CAPS.includes("session.batch"));
  assert.ok(!ext.CLIENT_CAPS.includes("session.resync"));
  quiet(bridge);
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

function scopedBridge(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-room-access-")));
  const listed = path.join(root, "work");
  const other = path.join(root, "elsewhere");
  const child = path.join(listed, "child");
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(other);
  const file = path.join(root, "window.json");
  const values = {
    PI_REMOTE_ALWAYS_ONLINE: "1", PI_REMOTE_DEVICE_ID: "computer", PI_REMOTE_ACCOUNT: "admin",
    PI_REMOTE_SESSION_ACCESS: "all", PI_REMOTE_RELAY: "ws://127.0.0.1:7001", PI_REMOTE_ATTACH_FILE: file,
  };
  const previous = Object.fromEntries([...Object.keys(values), "PI_REMOTE_PROJECTS"].map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const { bridge, sent, delivered } = wired();
  bridge.platform = process.platform;
  bridge.cwd = listed;
  bridge.ctx.cwd = listed;
  const state = (projects, sessionAccess = "projects") => fs.writeFileSync(file, JSON.stringify({
    pid: process.pid, deviceId: "computer", accountId: "admin", relay: values.PI_REMOTE_RELAY,
    sessionAccess, projects,
  }));
  t.after(() => {
    quiet(bridge);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { root, listed, child, other, state, file, bridge, sent, delivered };
}

test("always-online cannot bypass the window's project policy or reopen on an unreadable replacement", t => {
  const c = scopedBridge(t);
  const { bridge, listed, child, other } = c;
  c.state([listed]);
  assert.equal(bridge.gateOpen(), true);
  bridge.ctx.cwd = child;
  assert.equal(bridge.gateOpen(), false);
  assert.equal(bridge.connected, false);
  assert.equal(bridge.ws, null);
  bridge.ctx.cwd = listed;
  assert.equal(bridge.gateOpen(), true);
  bridge.ctx.sessionManager = { getHeader: () => ({ id: "r1", cwd: other }) };
  assert.equal(bridge.gateOpen(), false, "the session header and local execution directory must both be shared");
  bridge.ctx.sessionManager = null;
  c.state([]);
  assert.equal(bridge.gateOpen(), false);
  fs.unlinkSync(c.file);
  assert.equal(bridge.gateOpen(), false, "losing a window does not widen the last received grant");
  c.state([], "all");
  assert.equal(bridge.gateOpen(), true);
  fs.writeFileSync(c.file, "{");
  assert.equal(bridge.gateOpen(), false);
  c.state([listed], "unexpected");
  assert.equal(bridge.gateOpen(), false);
  assert.equal(c.sent.length, 0);
});

test("a standalone restricted extension refuses to register a hidden session or forward a command", async t => {
  const { bridge, sent, delivered, listed, other } = scopedBridge(t);
  process.env.PI_REMOTE_SESSION_ACCESS = "projects";
  process.env.PI_REMOTE_PROJECTS = listed;
  assert.equal(bridge.gateOpen(), true);
  bridge.bindSession({ cwd: other, sessionManager: { cwd: other, sessionId: "other" } });
  assert.equal(bridge.shareBlocked, true);
  assert.equal(bridge.authed, false);
  assert.equal(bridge.connected, false);
  await bridge.handle({ type: "message", room: "other", text: "do not deliver" });
  await bridge.handle({ type: "command", id: "denied", room: "other", command: "get_state" });
  assert.equal(delivered.length, 0);
  assert.equal(sent.some(frame => frame.type === "room_register" || frame.type === "command_result"), false);
});

test("a blocked command from before a scope change cannot run after returning to the same project", async t => {
  const { bridge, sent, listed, other, state } = scopedBridge(t);
  state([listed]);
  assert.equal(bridge.gateOpen(), true);
  let release;
  bridge.cmdQueue = new Promise(resolve => { release = resolve; });
  let calls = 0;
  bridge.executeCommand = () => { calls++; return {}; };
  bridge.runCommand({ id: "waiting", room: bridge.roomId, command: "set_model", args: { provider: "saved", modelId: "one" } });
  state([other]);
  assert.equal(bridge.gateOpen(), false);
  state([listed]);
  assert.equal(bridge.gateOpen(), true);
  bridge.ws = { bufferedAmount: 0, send: value => sent.push(JSON.parse(value)), close() {} };
  bridge.connected = true;
  bridge.authed = true;
  release();
  await bridge.cmdQueue;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(sent.some(message => message.id === "waiting"), false);
});

test("switching by id or title cannot escape into another project sharing this flat Pi session directory", async t => {
  const { bridge, root, listed, other, state } = scopedBridge(t);
  const dir = path.join(root, "flat");
  fs.mkdirSync(dir);
  const save = (id, cwd) => {
    const file = path.join(dir, "123_" + id + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n");
    return file;
  };
  const keep = save("visible", listed);
  const hidden = save("hidden", other);
  bridge.ctx.sessionManager = { getSessionDir: () => dir };
  state([listed]);
  assert.equal(bridge.jailSessionPath(keep), keep);
  assert.throws(() => bridge.jailSessionPath(hidden), { code: "not_found" });
  assert.throws(() => bridge.resolveSession("hidden"), { code: "not_found" });
  bridge.parseSessionFile = file => {
    assert.notEqual(file, hidden);
    return { name: "listed" };
  };
  assert.equal(bridge.resolveSession("unlisted title"), null);
  await assert.rejects(bridge.executeCommand("list_sessions", {}), { code: "unknown_command" });
});

test("live file and image reads agree with every supplied selector, current Pi session ID and physical workspace", async t => {
  const { bridge, listed, other, state } = scopedBridge(t);
  state([listed, other]);
  fs.writeFileSync(path.join(listed, "note.txt"), "public note");
  fs.writeFileSync(path.join(other, "note.txt"), "other project");
  let current = bridge.roomId;
  let fromPi = listed;
  const sm = bridge.ctx.sessionManager = {
    getCwd: () => fromPi,
    getSessionId: () => current,
    getHeader: () => ({ type: "session", id: current, cwd: listed }),
    getEntry: () => ({ type: "message", message: { content: [{ type: "image", data: "QUJD" }] } }),
  };
  const target = { cwd: listed, sessionId: bridge.roomId };
  const cases = [
    ["get_file", { ...target, path: "note.txt" }, "public note"],
    ["get_image", { ...target, entryId: "entry", blockIndex: 0 }, "QUJD"],
  ];
  for (const [command, args, expected] of cases) {
    const read = extra => bridge.executeCommand(command, { ...args, ...extra });
    assert.equal((await read({})).data, expected);
    await assert.rejects(read({ sessionId: "another" }), { code: "session_switched" });
    await assert.rejects(read({ sessionId: null }), { code: "session_switched" });
    await assert.rejects(read({ cwd: other }), { code: "cwd_not_allowed" });
    current = "another";
    await assert.rejects(read({}), { code: "session_switched" });
    current = bridge.roomId;
    fromPi = other;
    await assert.rejects(read({}), { code: "cwd_not_allowed" });
    fromPi = listed;
  }
  state([listed]);
  sm.getCwd = () => other;
  assert.equal(bridge.gateOpen(), false, "the runtime getter cannot bypass the allowlist");
});

test("live file and image previews use the current ACK and exact request binding even for rooms with plain history", async t => {
  const { bridge, listed, state } = scopedBridge(t);
  state([listed]);
  const require = createRequire(import.meta.url);
  const { randomBytes, randomUUID } = require("node:crypto");
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const sessionId = bridge.roomId;
  const key = randomBytes(32);
  const marker = randomUUID();
  const deviceId = "computer";
  const image = randomBytes(40).toString("base64");
  fs.writeFileSync(path.join(listed, "note.txt"), marker);
  bridge.ctx.sessionManager = {
    getSessionId: () => sessionId, getCwd: () => listed,
    getEntry: () => ({ type: "message", message: { content: [{ type: "image", data: image }] } }),
  };
  bridge.applyRelayCaps(authenticated({ caps: ["crypto.content"], auth: "key" }));
  bridge.plainHistoryRooms.add(sessionId);
  bridge.deviceKey = { deviceId, contentKeys: { admin: key.toString("base64") } };
  for (const [command, args, expected] of [
    ["get_file", { sessionId, cwd: listed, path: "note.txt" }, marker],
    ["get_file", { cwd: listed, path: "note.txt" }, marker],
    ["get_image", { sessionId, cwd: listed, entryId: "img-1", blockIndex: 0 }, image],
  ]) {
    await assert.rejects(bridge.executeCommand(command, args), { code: "crypto_required" });
    const binding = randomBytes(16).toString("hex");
    const sealed = await bridge.executeCommand(command, { ...args, binding });
    assert.deepEqual(Object.keys(sealed).sort(), ["ct", "enc"]);
    assert.equal(JSON.stringify(sealed).includes(expected), false);
    const { data, ...request } = openAckJson(key, sealed.ct);
    assert.deepEqual(request, { type: "file.preview", command, deviceId, sessionId: null, ...args, binding });
    assert.equal(data.data === expected, true);
    const fresh = await bridge.executeCommand(command, { ...args, binding });
    assert.equal(fresh.ct === sealed.ct, false);
  }
  delete bridge.deviceKey.contentKeys.admin;
  await assert.rejects(bridge.executeCommand("get_file", {
    sessionId, cwd: listed, path: "note.txt", binding: randomBytes(16).toString("hex"),
  }), { code: "crypto_required" });
});

test("flat folder switches preserve workspace and published revision through asynchronous settlement", async t => {
  const { bridge, root, listed, other, state, sent } = scopedBridge(t);
  state([listed, other]);
  const dir = path.join(root, "mixed");
  fs.mkdirSync(dir);
  const save = (id, cwd) => {
    const file = path.join(dir, "123_" + id + ".jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "session", id, cwd }) + "\n");
    return file;
  };
  const sessionPath = save("target", listed);
  const sibling = save("sibling", other);
  const require = createRequire(import.meta.url);
  const { sessionFileStamp, sessionFileRevision } = require("../deploy/lib/read-file.cjs");
  const revision = () => sessionFileRevision(sessionPath, sessionFileStamp(fs.statSync(sessionPath, { bigint: true })), "plain");
  const target = { sessionId: "target", sessionPath, fileRevision: revision() };
  let calls = 0;
  bridge.ctx.sessionManager = {
    getCwd: () => listed, getSessionDir: () => dir, getSessionId: () => bridge.roomId,
    setSessionFile: () => calls++,
  };
  const rejected = (args, code) => assert.throws(() => bridge.normalizeOpArgs("switch_session", args), { code });
  rejected({ sessionId: "sibling" }, "not_found");
  rejected({ sessionPath: sibling }, "not_found");
  rejected({ ...target, path: sibling }, "bad_args");
  rejected({ ...target, id: "sibling" }, "bad_args");
  rejected({ sessionPath, sessionId: "sibling" }, "session_switched");
  assert.throws(() => bridge.normalizeOpArgs("new_session", { parentSession: sibling }), { code: "not_found" });
  for (const args of [{ sessionId: "target" }, { sessionPath }, { ...target, path: sessionPath }]) {
    bridge.handle({ type: "command", id: "invalid", room: bridge.roomId, command: "switch_session", args });
    assert.equal(sent.at(-1).code, "bad_args");
  }
  fs.appendFileSync(sessionPath, "\n");
  await assert.rejects(bridge.runSessionOp("switch_session", target), { code: "revision_conflict" });
  bridge.settleBeforeSessionOp = async () => {
    await new Promise(resolve => setImmediate(resolve));
    fs.appendFileSync(sessionPath, "\n");
  };
  await assert.rejects(bridge.runSessionOp("switch_session", { ...target, fileRevision: revision() }), { code: "session_switched" });
  assert.equal(calls, 0);
});

test("MCP runtime keeps registration metadata separate from available tool namespaces and never returns configuration or tool details", async t => {
  const { bridge, listed, state } = scopedBridge(t);
  state([listed]);
  const { isMcpRuntime } = createRequire(import.meta.url)("../deploy/lib/contract.generated.mjs");
  const privateText = "private runtime details";
  bridge.ctx.isProjectTrusted = () => false;
  bridge.pi.getMcpServers = () => [
    { name: "extension-only", extensionPath: privateText, config: { command: privateText }, error: privateText },
    { name: "extension-only" }, { name: "bad/name" }, { name: "__proto__" },
  ];
  bridge.pi.getAllTools = () => [
    { name: "mcp__project__one", description: privateText },
    { name: "mcp__project__two" },
    { name: "mcp__extension_only__one" },
    { name: "mcp__invalid.name__tool" },
    { name: "mcp__empty__" },
    { name: "read" },
  ];
  const read = () => bridge.executeCommand("get_mcp_runtime", {});
  const first = await read();
  assert.equal(isMcpRuntime(first), true);
  assert.equal(JSON.stringify(first).includes(privateText), false);
  assert.deepEqual(first, {
    sessionId: bridge.roomId, projectTrusted: false, available: true, truncated: false,
    registrations: ["extension-only"],
    namespaces: [{ name: "extension_only", toolCount: 1 }, { name: "project", toolCount: 2 }],
  });
  bridge.pi.getMcpServers = () => Array.from({ length: 120 }, (_, n) => ({ name: "server" + n }));
  bridge.pi.getAllTools = () => Array.from({ length: 112 }, (_, n) => ({ name: "mcp__s" + n + "__demo" }));
  const many = await read();
  assert.equal(isMcpRuntime(many), true);
  assert.equal(many.truncated, true);
  assert.equal(many.registrations.length, 100);
  assert.equal(many.namespaces.length, 100);
  bridge.pi.getMcpServers = bridge.pi.getAllTools = bridge.ctx.isProjectTrusted = () => { throw new Error(privateText); };
  assert.deepEqual(await read(), {
    sessionId: bridge.roomId, projectTrusted: null, available: false, truncated: false,
    registrations: [], namespaces: [],
  });
});

test("missing and stale branch selections cannot stop an active reply or create an unrelated session", async () => {
  const bridge = new ext.Bridge()
  const calls = []
  const entries = [{ id: "u1", type: "message", parentId: null, message: { role: "user", content: "One" } }]
  const manager = {
    getEntry: id => entries.find(e => e.id === id),
    getEntries: () => { throw Error("indexed lookup should not enumerate the raw log") },
    getLeafId: () => "u1",
    branch: () => calls.push("jump"),
    newSession: () => calls.push("empty"),
    createBranchedSession: () => calls.push("fork"),
  }
  bridge.ctx = { isIdle: () => false, sessionManager: manager }
  bridge.settleBeforeSessionOp = async () => { calls.push("settle") }
  for (const args of [{ entryId: null }, { entryId: "" }, { entryId: [] }, { entryId: "x", position: "wrong" }]) {
    await assert.rejects(bridge.runSessionOp("fork", args), e => e.code === "bad_args")
  }
  for (const position of ["before", "at"]) {
    await assert.rejects(bridge.runSessionOp("fork", { entryId: "missing", position }), e => e.code === "not_found")
  }
  await assert.rejects(bridge.runSessionOp("navigate_tree", { targetId: "missing" }), e => e.code === "not_found")
  assert.deepEqual(calls, [])
  assert.equal(bridge.normalizeOpArgs("navigate_tree", {}).targetId, "u1")
  entries[0].message.content = "z".repeat(8 * 1024 * 1024)
  await assert.rejects(bridge.runSessionOp("fork", { entryId: "u1" }), e => e.code === "payload_too_large")
  assert.deepEqual(calls, [])
  entries[0].message.content = "Text"
  bridge.settleBeforeSessionOp = async () => { entries[0].parentId = "changed" }
  await assert.rejects(bridge.runSessionOp("fork", { entryId: "u1" }), e => e.code === "session_switched")
  bridge.settleBeforeSessionOp = async () => { bridge.gen++ }
  await assert.rejects(bridge.runSessionOp("fork", { entryId: "u1" }), e => e.code === "session_switched")
  bridge.settleBeforeSessionOp = async () => { bridge.ctx.sessionManager = { ...manager } }
  await assert.rejects(bridge.runSessionOp("fork", { entryId: "u1" }), e => e.code === "session_switched")
  assert.deepEqual(calls, [])
  bridge.clearTimers()
})
