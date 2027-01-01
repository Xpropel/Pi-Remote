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

function acceptedInput(bridge, content) {
  const text = typeof content === "string" ? content : content.filter(item => item.type === "text").map(item => item.text).join("\n");
  const images = Array.isArray(content) ? content.filter(item => item.type === "image") : [];
  bridge.noteQueuedInput({ type: "input", source: "extension", text, images });
  bridge.trackDelivery({ type: "before_agent_start", prompt: text, images });
}

function wired() {
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.connected = true;
  bridge.authed = true; // business sends are gated on auth_result ok; simulate an authenticated connection
  bridge.roomId = "r1";
  bridge.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} };
  const delivered = [];
  bridge.pi = { sendUserMessage(content, opts) {
    delivered.push({ content, opts });
    acceptedInput(bridge, content);
  } };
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
    assert.equal(bridge.pendingDeliveries.length, 1, "an expansion needs a real user message to prove delivery");
    assert.equal(bridge.pendingDeliveries[0].text, "", "no raw template arguments are retained in the watch");

    // Plain message starting with / does not enable expansion: normal echo + delivery tracking.
    await bridge.executeCommand("prompt", { message: "/not a command just plain text", cid: "plain-1" });
    assert.deepEqual(delivered[1].opts, { deliverAs: "steer" }, "plain message omits expandPromptTemplates");
    assert.deepEqual(events(sent, "remote_message").map((e) => e.cid), ["plain-1"]);
    assert.equal(bridge.pendingDeliveries.length, 2);

    // Explicitly requested command missing from registry: reject instead of sending raw text.
    await assert.rejects(
      bridge.executeCommand("prompt", { message: "/gone", cid: "absent", expandPromptTemplates: true }),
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
    const sent = await bridge.executeCommand("prompt", { message: "/deploy", cid: "deploy", expandPromptTemplates: true });
    assert.deepEqual(sent, { disposition: "dispatched", expanded: true });
    assert.equal(bridge.pendingDeliveries.length, 0);
    assert.equal(delivered.length, 1, "extension command runs before model check");
    await assert.rejects(
      bridge.executeCommand("prompt", { message: "/review changes", cid: "review", expandPromptTemplates: true }),
      (e) => e.code === "no_model",
    );
    assert.equal(delivered.length, 1, "template is not injected without a model");
  } finally {
    quiet(bridge);
  }
});

test("every message command needs a valid cid before it can be echoed, queued or delivered", async () => {
  for (const { bridge, sent, delivered } of [wired(), wiredBusy()]) {
    try {
      for (const kind of ["prompt", "steer", "follow_up"]) {
        for (const cid of [undefined, null, "has space", "x".repeat(65)]) {
          await assert.rejects(bridge.executeCommand(kind, { message: "hi", cid }), { code: "bad_args" });
        }
      }
      assert.equal(delivered.length, 0);
      assert.equal(bridge.remoteQueue.length, 0);
      assert.equal(sent.length, 0);
    } finally { quiet(bridge); }
  }
});

test("injection failure: reports failure once with cid and error code; command_result carries the code", async () => {
  const { bridge, sent } = wired();
  bridge.pi.sendUserMessage = () => {
    throw new Error("stale extension context");
  };
  bridge.handle({ type: "command", id: "p1", room: "r1", command: "prompt", args: { message: "do this", cid: "f1" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failed = events(sent, "remote_message_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].cid, "f1");
  assert.equal(failed[0].code, "session_switched");
  const result = sent.find((f) => f.type === "command_result" && f.id === "p1");
  assert.equal(result.ok, false);
  assert.equal(result.code, "session_switched");

  bridge.handle({ type: "command", room: "r1", id: "p2", command: "steer", args: { message: "another", cid: "q1" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = events(sent, "remote_message_failed");
  assert.equal(again.length, 2, "steer injection failure also reports once");
  assert.equal(again[1].cid, "q1");
  assert.equal(sent.find(f => f.type === "command_result" && f.id === "p2").code, "session_switched");
  quiet(bridge);
});

test("compacting or no model: blocked before injection with compacting / no_model codes", async () => {
  const { bridge, sent } = wired();
  bridge.compacting = true;
  await assert.rejects(bridge.executeCommand("prompt", { message: "a", cid: "blocked" }), (e) => e.code === "compacting");
  bridge.compacting = false;
  bridge.ctx.model = null;
  await assert.rejects(bridge.executeCommand("prompt", { message: "a", cid: "blocked" }), (e) => e.code === "no_model");
  assert.equal(events(sent, "remote_message").length, 0, "blocked message is not echoed");
  quiet(bridge);
});

test("misdirected and uncorrelated message commands never reach another session", async () => {
  const { bridge, sent, delivered } = wired();
  try {
    for (const command of ["prompt", "steer", "follow_up"]) {
      const args = { message: "late input", cid: "s1" };
      for (const room of ["old-room", undefined, "", ["r1"]]) {
        const id = "stale-" + sent.length;
        bridge.handle({ type: "command", command, room, id, args });
        assert.equal(sent.at(-1)?.type, "command_result");
        assert.equal(sent.at(-1).id, id);
        assert.equal(sent.at(-1).code, "session_switched");
      }
      bridge.handle({ type: "command", command, room: "r1", args });
    }
    await bridge.cmdQueue;
    assert.equal(delivered.length, 0);
    assert.equal(bridge.pendingDeliveries.length, 0);
    assert.equal(sent.some(f => f.type === "event"), false);
  } finally { quiet(bridge); }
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

function queueInPi(bridge, text, cid, behavior = "steer") {
  bridge.pi.sendUserMessage = (content, options) => bridge.noteQueuedInput({
    type: "input", source: "extension", text: content, streamingBehavior: options.deliverAs,
  });
  bridge.deliverText(text, behavior, undefined, cid);
}

test("stopping Pi keeps local queue text even if a direct remote watch has the identical body", async () => {
  const { bridge, sent } = wired();
  try {
    await bridge.executeCommand("prompt", { message: "same", cid: "remote" });
    bridge.noteQueuedInput({ type: "input", source: "interactive", text: "same", streamingBehavior: "steer" });
    const { editor, sets } = armAbortEditor(bridge, { before: "draft", after: "same\n\ndraft" });
    await bridge.executeCommand("abort", {});
    assert.deepEqual(sets, []);
    assert.equal(editor.text, "same\n\ndraft");
    assert.deepEqual(events(sent, "remote_message_failed"), []);
    assert.deepEqual(bridge.pendingDeliveries.map(p => p.cid), ["remote"]);
  } finally { quiet(bridge); }
});

test("stopping Pi returns only the queued submission when a direct watch has the same text", async () => {
  const { bridge, sent } = wired();
  try {
    await bridge.executeCommand("prompt", { message: "same", cid: "direct" });
    queueInPi(bridge, "same", "queued", "followUp");
    const { editor } = armAbortEditor(bridge, { before: "draft", after: "same\n\ndraft" });
    await bridge.executeCommand("abort", {});
    assert.equal(editor.text, "draft");
    assert.deepEqual(events(sent, "remote_message_failed").map(e => e.cid), ["queued"]);
    assert.deepEqual(bridge.pendingDeliveries.map(p => p.cid), ["direct"]);
  } finally { quiet(bridge); }
});

test("a stop cannot transfer ownership if the captured queue entry settles during abort", async () => {
  const { bridge, sent } = wired();
  try {
    queueInPi(bridge, "same", "queued");
    bridge.pi.sendUserMessage = content => acceptedInput(bridge, content);
    await bridge.executeCommand("prompt", { message: "same", cid: "next" });
    const { editor, sets } = armAbortEditor(bridge, { before: "draft", after: "same\n\ndraft" });
    const abort = bridge.ctx.abort;
    bridge.ctx.abort = async () => {
      abort();
      bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "same" } });
    };
    await bridge.executeCommand("abort", {});
    assert.equal(editor.text, "same\n\ndraft");
    assert.deepEqual(sets, []);
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["queued"]);
    assert.deepEqual(events(sent, "remote_message_failed"), []);
    assert.deepEqual(bridge.pendingDeliveries.map(p => p.cid), ["next"]);
  } finally { quiet(bridge); }
});

for (const mode of ["sync", "async", "stop"]) {
  test(`a stale queued origin cannot absorb the next prompt after ${mode} rejection`, async () => {
    const { bridge, sent } = wired();
    try {
      if (mode === "stop") {
        queueInPi(bridge, "same", "first");
        armAbortEditor(bridge, { before: "draft", after: "same\n\ndraft" });
        await bridge.executeCommand("abort", {});
      } else {
        bridge.pi.sendUserMessage = content => {
          bridge.noteQueuedInput({ source: "extension", text: content, streamingBehavior: "steer" });
          if (mode === "sync") throw new Error("not queued");
          return Promise.reject(new Error("not queued"));
        };
        const send = () => bridge.deliverText("same", "steer", undefined, "first");
        if (mode === "sync") assert.throws(send, /not queued/);
        else { send(); await Promise.resolve(); }
      }
      assert.deepEqual(bridge.steeringQueue, [], "the rejected input must leave the mirror");
      bridge.pi.sendUserMessage = content => acceptedInput(bridge, content);
      await bridge.executeCommand("prompt", { message: "same", cid: "second" });
      bridge.trackDelivery({ type: "message_start", message: { role: "user", content: "same", timestamp: Date.now() } });
      assert.deepEqual(events(sent, "remote_message_failed").map(e => e.cid), ["first"]);
      assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["second"]);
      assert.equal(bridge.pendingDeliveries.length, 0);
    } finally { quiet(bridge); }
  });
}

for (const returned of [true, false]) {
  test(`an immediate settle during stop reconciles both Pi lanes when the editor ${returned ? "matches" : "changed"}`, async () => {
    const { bridge, sent } = wired();
    try {
      queueInPi(bridge, "next", "follow", "followUp");
      queueInPi(bridge, "same", "steer1");
      queueInPi(bridge, "same", "steer2");
      const after = returned ? "same\n\nsame\n\nnext\n\ndraft" : "still editing";
      const { editor } = armAbortEditor(bridge, { before: "draft", after });
      const abort = bridge.ctx.abort;
      bridge.ctx.abort = () => { abort(); bridge.forward({ type: "agent_settled", aborted: true }); };
      await bridge.cmdAbort();
      assert.equal(editor.text, returned ? "draft" : after);
      const ids = type => events(sent, type).map(e => e.cid).sort();
      const all = ["follow", "steer1", "steer2"];
      assert.deepEqual(ids("remote_message_failed"), returned ? all : []);
      assert.deepEqual(ids("remote_message_unknown"), returned ? [] : all);
      assert.equal(bridge.pendingDeliveries.length, 0);
    } finally { quiet(bridge); }
  });
}

test("queued message >8000 chars is returned in full on abort while queue_update stays capped at 8000 chars", async () => {
  const { bridge, sent } = wired();
  try {
    const full = "a".repeat(8000) + "Z";
    assert.equal(full.length, 8001);
    queueInPi(bridge, full, "long-1");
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
    queueInPi(bridge, full, "edge-8k");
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
    queueInPi(prefix.bridge, full, "pre-1");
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
    queueInPi(still.bridge, full, "still-1");
    const { sets } = armAbortEditor(still.bridge, { before: "", after: full, pendingAfter: true });
    await still.bridge.executeCommand("abort", {});
    assert.deepEqual(sets, []);
    assert.equal(events(still.sent, "remote_message_failed").length, 0);
  } finally {
    quiet(still.bridge);
  }

  const noUi = wired();
  try {
    queueInPi(noUi.bridge, full, "noui-1");
    const { sets } = armAbortEditor(noUi.bridge, { before: "", after: full, hasUI: false });
    await noUi.bridge.executeCommand("abort", {});
    assert.deepEqual(sets, []);
    assert.equal(events(noUi.sent, "remote_message_failed").length, 0);
  } finally {
    quiet(noUi.bridge);
  }

  const none = wired();
  try {
    queueInPi(none.bridge, "short", "none-1");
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
      acceptedInput(bridge, content);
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

for (const transition of ["turn end", "interrupt wait", "return before flush"]) {
  test("a pending remote turn cannot cross a Pi manager handoff during " + transition, async () => {
    const { bridge, delivered, sent, setIdle } = wiredBusy();
    let active = bridge.roomId;
    bridge.ctx.sessionManager = { getSessionId: () => active };
    try {
      const { queueId } = await bridge.cmdSendLike("steer", { message: "first session", cid: "waiting" });
      assert.equal(Object.hasOwn(lastQueue(sent).items[0], "sessionRevision"), false);
      if (transition === "interrupt wait") {
        const gate = Promise.withResolvers();
        bridge.ctx.abort = () => gate.promise;
        const attempt = bridge.cmdQueueSend({ id: queueId });
        active = "next-session";
        setIdle(true);
        gate.resolve();
        await assert.rejects(attempt, { code: "session_switched" });
      } else {
        active = "next-session";
        if (transition === "return before flush") {
          bridge.forward({ type: "turn_start" });
          active = bridge.roomId;
        }
        bridge.flushRemoteQueue("turn_end");
      }
      assert.equal(delivered.length, 0);
      assert.equal(bridge.pendingDeliveries.length, 0);
      assert.equal(bridge.remoteQueue[0].status, "failed");
      assert.equal(bridge.remoteQueue[0].code, "session_switched");
      const failed = events(sent, "remote_message_failed").filter(event => event.cid === "waiting");
      assert.equal(failed.length, 1);
      assert.equal(failed[0].code, "session_switched");
    } finally { quiet(bridge); }
  });
}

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
    assert.deepEqual(retry, { disposition: "queued", queueId: first.queueId });
    assert.equal((await bridge.cmdSendLike("prompt", args)).queueId, first.queueId);
    assert.equal(bridge.remoteQueue.length, 1);
    assert.equal(bridge.remoteQueueRev, 1);
    bridge.flushRemoteQueue("turn_end");
    assert.equal(delivered.length, 1);
    bridge.trackDelivery({ type: "message_start", message: { role: "user", content: args.message } });
    setIdle(true);
    await assert.rejects(bridge.cmdSendLike("prompt", args), { code: "result_unknown" });
    await bridge.cmdSendLike("prompt", { ...args, cid: "two" });
    await assert.rejects(bridge.cmdSendLike("steer", { ...args, cid: "two" }), { code: "result_unknown" });
    assert.equal(delivered.length, 2, "identical text with a distinct cid still injects");
    bridge.resetRemoteQueueForSession("switch", "session_switched");
    bridge.roomId = "r2";
    await bridge.cmdSendLike("prompt", args);
    assert.equal(delivered.length, 3, "the same cid in a different room is independent");
  } finally {
    quiet(bridge);
  }
});

for (const terminal of ["delivered", "canceled", "failed", "unknown"]) {
  test(`a long wait followed by ${terminal} renews the retry window even after receipt acknowledgement`, async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { bridge, sent, setIdle } = wiredBusy();
    try {
      const args = { message: "once only", cid: "long-run" };
      const { queueId } = await bridge.cmdSendLike("steer", args);
      const response = Promise.withResolvers();
      bridge.pi.sendUserMessage = content => { acceptedInput(bridge, content); return response.promise; };
      if (terminal !== "canceled") {
        setIdle(true);
        bridge.flushRemoteQueue("idle");
      }
      now = 660_000;
      if (terminal === "canceled") bridge.cmdQueueCancel({ id: queueId });
      if (terminal === "delivered") bridge.trackDelivery({ type: "message_start", message: { role: "user", content: args.message } });
      if (terminal === "unknown") t.mock.timers.tick(now);
      if (terminal === "failed") response.reject(new Error("declined"));
      else response.resolve();
      await Promise.resolve();
      const eventType = "remote_message_" + terminal;
      assert.equal(events(sent, eventType).length, 1);
      bridge.handle({ type: "message_receipt", room: "r1", cid: args.cid, eventType });
      assert.equal(bridge.pendingMessageReceipts.size, 0);
      now += 599_999;
      await assert.rejects(bridge.cmdSendLike("steer", args), { code: "result_unknown" });
      now += 1;
      setIdle(true);
      bridge.pi.sendUserMessage = () => {};
      assert.equal((await bridge.cmdSendLike("prompt", args)).disposition, "started");
    } finally { quiet(bridge); }
  });
}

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
    const direct = await bridge.cmdSendLike("steer", { message: "direct send", cid: "direct" });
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

for (const mode of ["sync", "async"]) {
  test(`remote queue: a later ${mode} error cannot undo accepted Pi input`, async () => {
    const { bridge, sent, setIdle } = wiredBusy();
    let injections = 0;
    try {
      const args = { message: "already visible", cid: "accepted" };
      bridge.pi.sendUserMessage = content => {
        injections++;
        acceptedInput(bridge, content);
        bridge.trackDelivery({ type: "message_start", message: { role: "user", content, timestamp: 123 } });
        const error = new Error("later failure in the model turn");
        if (mode === "sync") throw error;
        return Promise.reject(error);
      };
      const { queueId } = await bridge.cmdSendLike("steer", args);
      setIdle(true);
      bridge.flushRemoteQueue("idle");
      await Promise.resolve();
      assert.equal(bridge.cmdQueueGet().items.find(item => item.id === queueId).status, "injected");
      assert.equal(lastQueue(sent).items.find(item => item.id === queueId).status, "injected");
      assert.deepEqual(events(sent, "remote_message_delivered").map(event => event.cid), [args.cid]);
      assert.equal(events(sent, "remote_message_failed").length, 0);
      assert.equal(bridge.pendingMessageReceipts.get(args.cid)?.type, "remote_message_delivered");
      await assert.rejects(bridge.cmdSendLike("prompt", args), { code: "result_unknown" });
      assert.equal(injections, 1);
    } finally { quiet(bridge); }
  });
}

test("direct delivery wins over a subsequent throw even after the receipt has been acknowledged", async () => {
  const { bridge, sent } = wired();
  try {
    let injections = 0;
    bridge.pi.sendUserMessage = content => {
      injections++;
      acceptedInput(bridge, content);
      bridge.trackDelivery({ type: "message_end", message: { role: "user", content, timestamp: 42 } });
      bridge.handle({ type: "message_receipt", room: "r1", cid: "direct", eventType: "remote_message_delivered" });
      throw new Error("post-delivery hook");
    };
    const args = { message: "direct input", cid: "direct" };
    assert.equal((await bridge.cmdSendLike("prompt", args)).disposition, "started");
    assert.equal(events(sent, "remote_message_failed").length, 0);
    assert.equal(bridge.pendingMessageReceipts.size, 0);
    await assert.rejects(bridge.cmdSendLike("prompt", args), { code: "result_unknown" });
    assert.equal(injections, 1);
  } finally { quiet(bridge); }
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

test("an unprotected room ignores raw messages even during a turn, then accepts the bound command once", async () => {
  for (const { bridge, sent, delivered } of [wired(), wiredBusy()]) {
    try {
      const args = { message: "use the command", cid: "permitted" };
      for (const payload of [{ text: args.message }, { enc: 1, ct: "ignored" }, { command: "prompt", args }]) {
        bridge.handle({ type: "message", room: "r1", id: "raw", cid: args.cid, ...payload });
      }
      await bridge.cmdQueue;
      assert.equal(sent.length, 0);
      assert.equal(delivered.length, 0);
      assert.equal(bridge.remoteQueue.length, 0);
      assert.equal(bridge.pendingDeliveries.length, 0);
      bridge.handle({ type: "command", id: "real", command: "steer", room: "r1", args });
      await bridge.cmdQueue;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(delivered.length + bridge.remoteQueue.length, 1);
      assert.equal(events(sent, "remote_message").length, delivered.length, "queued messages echo only after injection");
      assert.equal(sent.find(f => f.type === "command_result" && f.id === "real")?.ok, true);
    } finally { quiet(bridge); }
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
    for (let i = 0; i < 19; i += 1) await bridge.cmdSendLike("steer", { message: "item " + i, cid: "item_" + i });
    await assert.rejects(
      () => bridge.cmdSendLike("steer", { message: "item 21", cid: "overflow" }),
      (e) => e.code === "busy",
    );
    assert.equal(bridge.cmdQueueGet().items.length, 20);
  } finally {
    quiet(bridge);
  }
});

test("queue previews preserve code points and only compare the text visible on the wire", () => {
  const { bridge, sent } = wired();
  try {
    const prefix = "a".repeat(7999);
    const body = prefix + "🧭" + "hidden tail".repeat(10000);
    bridge.noteQueuedInput({ text: body, source: "interactive", streamingBehavior: "steer" });
    assert.equal(events(sent, "queue_update")[0].steering[0].content, prefix);
    assert.equal(bridge.steeringQueue[0], body);
    assert.ok(!bridge.queueSig.includes("hidden tail"));
    bridge.steeringQueue[0] = prefix + "📝changed";
    bridge.publishQueue();
    assert.equal(events(sent, "queue_update").length, 1, "an identical preview needs no new frame");
    bridge.steeringQueue[0] = "visible";
    bridge.publishQueue();
    assert.equal(events(sent, "queue_update").at(-1).steering[0].content, "visible");
  } finally { quiet(bridge); }
});

test("queue snapshots keep exact image byte counts and refresh the full edit version on hidden changes", async () => {
  const { bridge } = wiredBusy();
  try {
    const prefix = "a".repeat(3999) + "🧭";
    const { queueId } = await bridge.cmdSendLike("steer", {
      message: prefix + "one", cid: "image-bytes",
      images: ["YQ==", "YWI=", "YWJj"].map(data => ({ data, mimeType: "image/png" })),
    });
    const read = () => bridge.remoteQueueSnapshot().items[0];
    const first = read();
    assert.deepEqual(first.images.map(image => image.bytes), [1, 2, 3]);
    assert.equal(first.text, "a".repeat(3999));
    const update = bridge.cmdQueueEdit({ id: queueId, baseHash: first.textHash, text: prefix + "two" });
    assert.equal(first.text, update.item.text);
    assert.notEqual(first.textHash, update.item.textHash);
    assert.deepEqual(read(), update.item);
    assert.equal(bridge.cmdQueueGet({ id: queueId, full: true }).item.text, prefix + "two");
    assert.throws(() => bridge.cmdQueueEdit({ id: queueId, baseHash: first.textHash, text: "lost" }), { code: "queue_conflict" });
  } finally { quiet(bridge); }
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
  bridge.roomId = "r1";
  bridge.executeCommand = async (command, args) => {
    if (command === "prompt") injected.push(args.message);
    else executed.push(command);
    return { ok: true };
  };
  return bridge;
}

const lateCommand = JSON.stringify({ type: "command", id: "late-1", command: "get_image", args: { entryId: "e", blockIndex: 0 } });
const lateMessage = JSON.stringify({ type: "command", id: "late-2", room: "r1", command: "prompt",
  args: { message: "arrived after window closed", cid: "late-send" } });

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
  bridge.roomId = activeId;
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
      get sessionId() { return activeId; },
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
  assert.equal(bridge.roomId, beforeU2.sessionId);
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

test("delivery identity: a slow user end keeps its original cid and leaves an identical request pending", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  // MockTimers advances Date but does not advance the monotonic clock.
  t.mock.method(performance, "now", () => Date.now());
  const { bridge, sent } = wired();
  try {
    for (const cid of ["a", "b"]) await bridge.executeCommand("prompt", { message: "same", cid });
    const message = { role: "user", content: "same", timestamp: 15 };
    const confirmed = () => events(sent, "remote_message_delivered").map(e => e.cid);
    bridge.forward({ type: "message_start", message });
    t.mock.timers.tick(15_001);
    bridge.forward({ type: "message_end", message: { ...message } });
    assert.deepEqual(confirmed(), ["a"]);
    assert.deepEqual(bridge.pendingDeliveries.map(item => item.cid), ["b"]);
    assert.deepEqual(events(sent, "message_end").map(e => e.cid), ["a"]);
    t.mock.timers.tick(15_001);
    bridge.forward({ type: "message_end", message: { ...message } });
    assert.deepEqual(confirmed(), ["a"], "a repeated end cannot confirm b");
    bridge.forward({ type: "message_end", message: { ...message, timestamp: 16 } });
    assert.deepEqual(confirmed(), ["a", "b"], "a distinct end without a start still settles");
    assert.deepEqual(events(sent, "message_end").map(e => e.cid), ["a", undefined, "b"]);
    assert.equal(bridge.pendingDeliveries.length, 0);
  } finally { quiet(bridge); }
});

test("delivery identity: exact timestamps outrank recent text-only starts and never extend their grace period", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { bridge, sent } = wired();
  try {
    for (const cid of ["no-stamp", "stamped", "next"]) await bridge.executeCommand("prompt", { message: "same", cid });
    const message = { role: "user", content: "same" };
    const stamped = { ...message, timestamp: 42 };
    bridge.trackDelivery({ type: "message_start", message });
    bridge.trackDelivery({ type: "message_start", message: stamped });
    assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...stamped } }), "stamped");
    assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...stamped } }), undefined);
    now += 15_001;
    assert.equal(bridge.trackDelivery({ type: "message_end", message }), "next");
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["no-stamp", "stamped", "next"]);
  } finally { quiet(bridge); }
});

test("delivery identity: an unfinished stamped message survives completed traffic but not a session change", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { bridge, sent } = wired();
  try {
    await bridge.executeCommand("prompt", { message: "same", cid: "old" });
    const message = { role: "user", content: "same", timestamp: 12 };
    bridge.trackDelivery({ type: "message_start", message });
    for (let i = 0; i < 60; i++) {
      bridge.trackDelivery({ type: "message_end", message: { ...message, content: "other", timestamp: 20 + i } });
    }
    now += 610_000;
    await bridge.executeCommand("prompt", { message: "same", cid: "pending" });
    assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...message } }), "old");
    assert.deepEqual(bridge.pendingDeliveries.map(item => item.cid), ["pending"]);
    bridge.abandonDeliveries("switch");
    bridge.roomId = "another";
    await bridge.executeCommand("prompt", { message: "same", cid: "new" });
    assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...message } }), "new");
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["old", "new"]);
  } finally { quiet(bridge); }
});

test("delivery identity: a delayed local end and two remote pairs in one millisecond keep their owners", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { bridge, sent } = wired();
  try {
    const message = { role: "user", content: "same", timestamp: 15 };
    bridge.noteQueuedInput({ type: "input", source: "rpc", text: message.content });
    bridge.trackDelivery({ type: "message_start", message });
    for (const cid of ["first", "second"]) await bridge.executeCommand("prompt", { message: message.content, cid });
    now += 15_001;
    assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...message } }), undefined);
    assert.equal(events(sent, "remote_message_delivered").length, 0);
    for (const cid of ["first", "second"]) {
      bridge.trackDelivery({ type: "message_start", message: { ...message } });
      assert.equal(bridge.trackDelivery({ type: "message_end", message: { ...message } }), cid);
    }
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["first", "second"]);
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
    queueInPi(bridge, b, "two");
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

test("a stop response during a manager handoff cannot replace the new editor's draft", async () => {
  const { bridge, sent } = wired();
  try {
    queueInPi(bridge, "waiting", "stop-handoff");
    const { editor, sets } = armAbortEditor(bridge, { before: "draft", after: "waiting\n\ndraft" });
    let active = bridge.roomId;
    bridge.ctx.sessionManager = { getSessionId: () => active };
    const abort = bridge.ctx.abort;
    const gate = Promise.withResolvers();
    bridge.ctx.abort = () => { abort(); return gate.promise; };
    const stopped = bridge.cmdAbort();
    active = "other";
    gate.resolve();
    await assert.rejects(stopped, { code: "session_switched" });
    assert.deepEqual(sets, []);
    assert.equal(editor.text, "waiting\n\ndraft");
    assert.equal(events(sent, "remote_message_failed").length, 0);
  } finally { quiet(bridge); }
});

test("an old interrupt wait is retired by a room switch and cannot unlock the next room's interrupt", async () => {
  const { bridge, delivered, setIdle } = wiredBusy();
  const old = Promise.withResolvers(), current = Promise.withResolvers();
  try {
    const first = await bridge.cmdSendLike("steer", { message: "first", cid: "first" });
    bridge.ctx.abort = () => old.promise;
    let verdict;
    const firstSend = bridge.cmdQueueSend({ id: first.queueId }).catch(e => { verdict = e.code; });
    assert.equal(bridge.remoteQueueInterrupting, true);
    bridge.bindSession({ ...bridge.ctx, sessionManager: { sessionId: "other" }, abort: () => current.promise });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.remoteQueueInterrupting, false);
    assert.equal(verdict, "session_switched");
    const next = await bridge.cmdSendLike("steer", { message: "next", cid: "next" });
    const nextSend = bridge.cmdQueueSend({ id: next.queueId });
    old.resolve();
    await firstSend;
    assert.equal(bridge.remoteQueueInterrupting, true);
    assert.equal(delivered.length, 0);
    setIdle(true);
    current.resolve();
    assert.equal((await nextSend).ok, true);
    assert.equal(bridge.remoteQueueInterrupting, false);
    assert.deepEqual(delivered.map(item => item.content), ["next"]);
  } finally { old.resolve(); current.resolve(); quiet(bridge); }
});

for (const cancel of [false, true]) {
  test(`a stalled Send now interrupt releases the normal queue${cancel ? " after cancellation" : ""}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let elapsed = 0;
    t.mock.method(performance, "now", () => elapsed);
    const { bridge, delivered, setIdle } = wiredBusy();
    const abort = Promise.withResolvers();
    try {
      const first = await bridge.cmdSendLike("steer", { message: "first", cid: "one" });
      await bridge.cmdSendLike("follow_up", { message: "next", cid: "two" });
      bridge.ctx.abort = () => abort.promise;
      const result = bridge.cmdQueueSend({ id: first.queueId }).catch(e => e);
      if (cancel) bridge.cmdQueueCancel({ id: first.queueId });
      elapsed = 10_000;
      t.mock.timers.tick(elapsed);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(bridge.remoteQueueInterrupting, false, "a lost host response cannot freeze all future prompts");
      const reply = await result;
      if (cancel) assert.equal(reply.canceled, true);
      else {
        assert.equal(reply.code, "busy");
        assert.equal(bridge.findRemoteQueueItem(first.queueId).status, "pending");
      }
      assert.equal(delivered.length, 0);
      setIdle(true);
      bridge.forward({ type: "agent_settled" });
      abort.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(delivered.map(row => row.content), cancel ? ["next"] : ["first", "next"]);
    } finally { abort.resolve(); quiet(bridge); }
  });
}

test("an idle delivery watch expires after elapsed time even when the computer clock moves back", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wall = 2_000_000_000_000;
  t.mock.method(Date, "now", () => wall);
  const { bridge, sent } = wired();
  try {
    bridge.watchDelivery("pending", "clock");
    wall -= 3600_000;
    t.mock.timers.tick(599_999);
    assert.equal(bridge.pendingDeliveries.length, 1);
    t.mock.timers.tick(1);
    assert.equal(bridge.pendingDeliveries.length, 0);
    assert.deepEqual(events(sent, "remote_message_unknown").map(e => e.cid), ["clock"]);
    assert.deepEqual(events(sent, "remote_message_failed"), []);
  } finally { quiet(bridge); }
});

for (const expired of [false, true]) {
  test(`a wall clock correction cannot ${expired ? "revive an expired" : "expire a fresh"} queued command`, async t => {
    const { bridge, sent } = wired();
    const gate = Promise.withResolvers();
    let wall = 2_000_000_000_000, elapsed = 0;
    t.mock.method(Date, "now", () => wall);
    t.mock.method(performance, "now", () => elapsed);
    const calls = [];
    try {
      bridge.cmdQueue = gate.promise;
      bridge.executeCommand = async command => { calls.push(command); return { ok: true }; };
      bridge.runCommand({ id: "clock", room: bridge.roomId, command: "set_session_name", args: { name: "Later" }, timeoutMs: 2500 });
      elapsed = expired ? 1001 : 100;
      wall += expired ? -3600_000 : 3600_000;
      gate.resolve();
      await bridge.cmdQueue;
      await new Promise(resolve => setImmediate(resolve));
      const reply = sent.find(frame => frame.type === "command_result" && frame.id === "clock");
      assert.deepEqual(calls, expired ? [] : ["set_session_name"]);
      assert.equal(reply.ok, !expired);
      if (expired) assert.equal(reply.code, "queue_timeout");
    } finally { gate.resolve(); quiet(bridge); }
  });
}

test("Send now never treats an unreadable initial Pi state as idle", async () => {
  const { bridge, delivered } = wiredBusy();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "ask once", cid: "unknown-idle" });
    let stops = 0;
    bridge.ctx.abort = () => { stops++ };
    bridge.ctx.isIdle = () => { throw new Error("not ready") };
    await assert.rejects(bridge.cmdQueueSend({ id: queueId }), { code: "busy" });
    assert.equal(stops, 0);
    assert.equal(delivered.length, 0);
    assert.equal(bridge.findRemoteQueueItem(queueId).status, "pending");
    bridge.ctx.isIdle = () => true;
    await bridge.cmdQueueSend({ id: queueId });
    assert.equal(delivered.length, 1);
  } finally { quiet(bridge); }
});

for (const action of ["Send now", "Stop"]) {
  test(`${action} waits for a positive idle signal after Pi temporarily loses status`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { bridge, delivered } = wiredBusy();
    try {
      const { queueId } = await bridge.cmdSendLike("follow_up", { message: "next", cid: "next" });
      let finished = false;
      bridge.ctx.abort = () => { bridge.ctx.isIdle = () => { throw new Error("unavailable") } };
      const stop = action === "Stop";
      const result = (stop ? bridge.cmdAbort() : bridge.cmdQueueSend({ id: queueId }))
        .finally(() => { finished = true });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(finished, false);
      assert.equal(delivered.length, 0);
      bridge.ctx.isIdle = () => false;
      t.mock.timers.tick(150);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(finished, false);
      bridge.ctx.isIdle = () => true;
      t.mock.timers.tick(150);
      assert.ok((await result).ok);
      assert.equal(delivered.length, stop ? 0 : 1);
      assert.equal(bridge.pendingStop, null);
      assert.equal(bridge.remoteQueueInterrupting, false);
    } finally { quiet(bridge); }
  });
}

test("losing status throughout an interrupt keeps the selected item for the next real boundary", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { bridge, delivered } = wiredBusy();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "next", cid: "queued" });
    bridge.ctx.abort = () => { bridge.ctx.isIdle = () => undefined; };
    const result = assert.rejects(bridge.cmdQueueSend({ id: queueId }), { code: "busy" });
    elapsed = 10_000;
    t.mock.timers.tick(elapsed);
    await result;
    assert.equal(bridge.remoteQueueInterrupting, false);
    assert.equal(bridge.findRemoteQueueItem(queueId).status, "pending");
    assert.equal(delivered.length, 0);
    bridge.ctx.isIdle = () => true;
    bridge.forward({ type: "agent_settled" });
    assert.equal(delivered.length, 1);
  } finally { quiet(bridge); }
});

for (const failure of ["model changed", "throw", "reject"]) {
  test(`Send now releases later prompts when Pi settled but the selected prompt failed (${failure})`, async () => {
    const { bridge, delivered, sent, setIdle } = wiredBusy();
    const gate = Promise.withResolvers();
    const rejected = Promise.withResolvers();
    try {
      const choice = { model: { provider: "fixture", modelId: "m" } };
      bridge.ctx.model.provider = "fixture";
      await bridge.cmdSendLike("follow_up", { message: "first", cid: "first" });
      const { queueId } = await bridge.cmdSendLike("steer", { message: "selected", cid: "selected", expectedSelection: choice });
      await bridge.cmdSendLike("steer", { message: "last", cid: "last" });
      const send = bridge.pi.sendUserMessage;
      let attempts = 0;
      bridge.pi.sendUserMessage = (content, options) => {
        if (content !== "selected") return send(content, options);
        attempts++;
        if (failure === "reject") return rejected.promise;
        throw new Error("Pi declined this prompt");
      };
      bridge.ctx.abort = () => gate.promise;
      const sending = bridge.cmdQueueSend({ id: queueId });
      setIdle(true);
      bridge.forward({ type: "agent_settled", aborted: true });
      if (failure === "model changed") bridge.ctx.model.id = "other";
      assert.equal(delivered.length, 0);
      gate.resolve();
      if (failure === "reject") {
        assert.equal((await sending).item.status, "injected");
        assert.equal(delivered.length, 0, "wait until Pi actually rejects the prompt");
        rejected.reject(new Error("Pi declined this prompt"));
        await new Promise(resolve => setImmediate(resolve));
      } else {
        await assert.rejects(sending, { code: failure === "throw" ? "internal" : "not_ready" });
      }
      assert.deepEqual(events(sent, "remote_message_failed").map(row => row.cid), ["selected"]);
      assert.deepEqual(delivered.map(row => row.content), ["first", "last"]);
      assert.deepEqual(lastQueue(sent).items.map(row => row.status), ["injected", "failed", "injected"]);
      bridge.forward({ type: "agent_settled" });
      assert.equal(delivered.length, 2);
      assert.equal(attempts, failure === "model changed" ? 0 : 1);
    } finally { gate.resolve(); rejected.resolve(); quiet(bridge); }
  });
}

for (const state of ["no settlement", "busy again", "settled and idle"]) {
  test(`a rejected Send now interrupt preserves edit versions and queue order (${state})`, async () => {
    const { bridge, delivered, sent, setIdle } = wiredBusy();
    const gate = Promise.withResolvers();
    try {
      await bridge.cmdSendLike("follow_up", { message: "first", cid: "first" });
      const { queueId } = await bridge.cmdSendLike("follow_up", { message: "second", cid: "second" });
      await bridge.cmdSendLike("steer", { message: "last", cid: "last" });
      bridge.ctx.abort = () => gate.promise;
      const sending = bridge.cmdQueueSend({ id: queueId });
      const baseHash = bridge.cmdQueueGet({ id: queueId }).item.textHash;
      bridge.cmdQueueEdit({ id: queueId, baseHash, text: "edited" });
      assert.throws(() => bridge.cmdQueueEdit({ id: queueId, baseHash, text: "stale" }), { code: "queue_conflict" });
      setIdle(true);
      if (state !== "no settlement") bridge.forward({ type: "agent_settled" });
      if (state === "busy again") setIdle(false);
      assert.equal(delivered.length, 0);
      gate.reject(new Error("Pi already stopped"));
      if (state === "settled and idle") {
        const reply = await sending;
        assert.equal(reply.item.text, "edited");
        assert.equal(reply.item.status, "injected");
      } else {
        await assert.rejects(sending, /Pi already stopped/);
        assert.equal(delivered.length, 0);
      }
      setIdle(true);
      bridge.forward({ type: "agent_settled" });
      assert.deepEqual(delivered.map(row => row.content), ["first", "edited", "last"]);
      assert.deepEqual(delivered.map(row => row.opts.deliverAs), ["followUp", "followUp", "steer"]);
      assert.equal(events(sent, "remote_message_delivered").length, 0);
      assert.equal(events(sent, "remote_message_failed").length, 0);
    } finally { gate.resolve(); quiet(bridge); }
  });
}

test("a new steer cannot pass the pending queue while Send now holds an idle settlement", async () => {
  const { bridge, delivered, setIdle } = wiredBusy();
  const gate = Promise.withResolvers();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "withdraw", cid: "withdraw" });
    await bridge.cmdSendLike("follow_up", { message: "first", cid: "first" });
    bridge.ctx.abort = () => gate.promise;
    const sending = bridge.cmdQueueSend({ id: queueId });
    setIdle(true);
    bridge.forward({ type: "agent_settled", aborted: true });
    bridge.cmdQueueCancel({ id: queueId });
    const fresh = await bridge.cmdSendLike("steer", { message: "second", cid: "second" });
    assert.equal(fresh.disposition, "queued");
    assert.equal(delivered.length, 0);
    gate.reject(new Error("Pi already stopped"));
    assert.equal((await sending).canceled, true);
    assert.deepEqual(delivered.map(row => row.content), ["first", "second"]);
  } finally { gate.resolve(); quiet(bridge); }
});

test("Stop supersedes Send now even when Pi settled before the interrupt failed", async () => {
  const { bridge, delivered, sent, setIdle } = wiredBusy();
  const gate = Promise.withResolvers();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "selected", cid: "selected" });
    await bridge.cmdSendLike("follow_up", { message: "later", cid: "later" });
    bridge.ctx.abort = () => gate.promise;
    const sending = bridge.cmdQueueSend({ id: queueId });
    setIdle(true);
    bridge.forward({ type: "agent_settled", aborted: true });
    bridge.ctx.abort = () => {};
    await bridge.cmdAbort();
    gate.reject(new Error("Pi already stopped"));
    await assert.rejects(sending, { code: "aborted", message: /Stopped; pending message was not delivered/ });
    bridge.forward({ type: "agent_settled" });
    assert.equal(delivered.length, 0);
    assert.deepEqual(events(sent, "remote_message_failed").map(row => [row.cid, row.code]),
      [["selected", "aborted"], ["later", "aborted"]]);
  } finally { gate.resolve(); quiet(bridge); }
});

test("a held settlement cannot revive a timed-out Send now on late abort completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, delivered, setIdle } = wiredBusy();
  const gate = Promise.withResolvers();
  try {
    const { queueId } = await bridge.cmdSendLike("steer", { message: "pending", cid: "pending" });
    bridge.ctx.abort = () => gate.promise;
    const sending = assert.rejects(bridge.cmdQueueSend({ id: queueId }), { code: "busy" });
    setIdle(true);
    bridge.forward({ type: "agent_settled", aborted: true });
    t.mock.timers.tick(10_000);
    await sending;
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delivered.length, 0);
    assert.equal(bridge.findRemoteQueueItem(queueId).status, "pending");
    bridge.forward({ type: "agent_settled" });
    assert.deepEqual(delivered.map(row => row.content), ["pending"]);
  } finally { gate.resolve(); quiet(bridge); }
});

test("canceling send-now does not strand a same-room follow-up when Pi settles before abort returns", async () => {
  const { bridge, delivered, sent, setIdle } = wiredBusy();
  const gate = Promise.withResolvers();
  try {
    const first = await bridge.cmdSendLike("steer", { message: "withdraw", cid: "withdraw" });
    const second = await bridge.cmdSendLike("follow_up", { message: "still wanted", cid: "next" });
    bridge.ctx.abort = () => gate.promise;
    const sending = bridge.cmdQueueSend({ id: first.queueId });
    bridge.cmdQueueCancel({ id: first.queueId });
    setIdle(true);
    bridge.forward({ type: "agent_settled", aborted: true });
    assert.equal(delivered.length, 0, "do not overlap the unfinished host interrupt");
    gate.resolve();
    assert.equal((await sending).canceled, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(delivered.map(item => item.content), ["still wanted"]);
    assert.equal(bridge.findRemoteQueueItem(second.queueId).status, "injected");
    assert.equal(events(sent, "remote_message_canceled").filter(item => item.cid === "withdraw").length, 1);
    bridge.forward({ type: "agent_settled" });
    assert.equal(delivered.length, 1);
  } finally { gate.resolve(); quiet(bridge); }
});

test("canceling send-now while Pi remains busy preserves the next normal delivery boundary", async () => {
  const { bridge, delivered, setIdle } = wiredBusy();
  const gate = Promise.withResolvers();
  try {
    const first = await bridge.cmdSendLike("steer", { message: "withdraw", cid: "withdraw" });
    await bridge.cmdSendLike("follow_up", { message: "later", cid: "later" });
    bridge.ctx.abort = () => gate.promise;
    const sending = bridge.cmdQueueSend({ id: first.queueId });
    bridge.cmdQueueCancel({ id: first.queueId });
    gate.resolve();
    assert.equal((await sending).canceled, true);
    assert.equal(delivered.length, 0);
    bridge.forward({ type: "turn_end" });
    assert.equal(delivered.length, 0);
    setIdle(true);
    bridge.forward({ type: "agent_settled" });
    assert.deepEqual(delivered.map(item => item.content), ["later"]);
  } finally { gate.resolve(); quiet(bridge); }
});

test("abort barrier prevents concurrent injection and reports a host that never became idle", async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  t.mock.method(performance, "now", () => Date.now());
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
      await assert.rejects(bridge.cmdSendLike("prompt", { message: "not approved", cid: "not-approved", expectedSelection: other }), { code: "not_ready" });
    }
    bridge.ctx.isIdle = () => false;
    const queued = await bridge.cmdSendLike("follow_up", { message: "waiting", expectedSelection: choice, cid: "expected" });
    assert.equal(queued.disposition, "queued");
    assert.deepEqual(Object.keys(queued).sort(), ["disposition", "queueId"]);
    assert.ok(!JSON.stringify(bridge.remoteQueueSnapshot()).includes("expectedSelection"));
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
    await bridge.cmdSendLike("prompt", { message: "approved", cid: "approved", expectedSelection: choice });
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
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-switch-id-")));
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
  await bridge.handle({ type: "command", id: "not-shared", command: "prompt", room: "other",
    args: { message: "do not deliver", cid: "blocked" } });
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

/* Current session tree and selection lifetime. */
const treeEntry = (id, parentId, role, text, timestamp = 1) => ({
  id, parentId, timestamp, type: "message", message: { role, timestamp, content: [{ type: "text", text }] },
});

function treeSession(t, entries = [], initial = entries.at(-1)?.id) {
  const { bridge, sent } = wired();
  const byId = new Map(entries.map(e => [e.id, e]));
  const state = { leaf: initial, counts: 0, nodes: 0, writes: [], labels: new Map() };
  const sm = {
    getSessionId: () => "r1",
    getSessionFile: () => path.join(os.tmpdir(), "room.jsonl"),
    getLeafEntry: () => byId.get(state.leaf),
    getLeafId: () => state.leaf,
    getEntryCount: () => byId.size,
    getEntry(id) { state.nodes++; return byId.get(id) },
    getEntries() { state.counts++; return [...byId.values()] },
    getLabel: id => state.labels.get(id),
    getTree: () => { throw Error("must not allocate the nested Pi tree") },
    branch: id => state.writes.push(["navigate_tree", id]),
    branchWithSummary: id => state.writes.push(["summary", id]),
    createBranchedSession: id => state.writes.push(["fork", id]),
    newSession: () => state.writes.push(["empty"]),
  };
  bridge.ctx.sessionManager = sm;
  bridge.ctx.cwd = os.tmpdir();
  bridge.cwd = os.tmpdir();
  bridge.ctx.model = { id: "fixture", provider: "local" };
  const query = opts => bridge.cmdGetTree({ view: "page", sessionId: "r1", ...opts });
  const turn = head => bridge.cmdGetTree({ view: "turn", sessionId: "r1", head });
  const check = (page, max = 60) => {
    assert.match(page.revision, /^[0-9a-f]{32}$/);
    assert.equal(page.sessionId, "r1");
    assert.equal(page.view, "page");
    assert.equal(page.rows.length, Math.min(max, page.total - page.offset));
    assert.ok(page.total <= page.treeSize);
    assert.equal(new Set(page.rows.map(n => n.id)).size, page.rows.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 300 * 1024);
  };
  t.after(() => bridge.clearTimers());
  return { bridge, sent, byId, sm, state, query, turn, check };
}

test("get_tree returns a bounded flat page at the active leaf, including on deep histories without recursion", t => {
  const entries = Array.from({ length: 24000 }, (_, n) => treeEntry("r" + n, n ? "r" + (n - 1) : null,
    n % 2 ? "assistant" : "user", "Answer " + n, n));
  const { query, check, state } = treeSession(t, entries, "r1234");
  const page = query();
  check(page);
  assert.equal(page.total, 24000);
  assert.equal(page.leafId, "r1234");
  assert.ok(page.rows.some(n => n.id === page.leafId && n.onPath));
  assert.ok(page.rows.every(n => n.depth === 0));
  assert.ok(page.rows.some(n => !n.onPath));
  assert.equal(state.counts, 1);
  const top = query({ offset: 0, ifRevision: page.revision, limit: 50 });
  check(top, 50);
  assert.equal(top.rows[0].id, "r0");
  assert.equal(top.rows.at(-1).id, "r49");
  assert.equal(state.counts, 1);
  assert.ok(state.nodes < 120, "only project visible rows for an unfiltered page");
  const search = query({ mode: "user-only", activeOnly: true, query: "ANSWER 1200" });
  assert.deepEqual(search.rows.map(x => x.id), ["r1200"]);
  assert.equal(search.revision, page.revision);
});

test("tree rows keep timestamp ordering at fork points and never disclose hidden content", t => {
  const hidden = "private-implementation-detail";
  const data = [
    treeEntry("root", null, "user", "Start"),
    treeEntry("right", "root", "assistant", "Right", 9),
    treeEntry("left", "root", "assistant", "Left", 5),
    treeEntry("tool", "left", "toolResult", "Done", 6),
    { type: "usage", id: "cost", parentId: "tool", note: hidden },
    { type: "custom_message", id: "private", parentId: "cost", display: false, content: hidden },
    { type: "custom", id: "data", parentId: "private", data: hidden },
    treeEntry("next", "data", "user", "🙂".repeat(200), 10),
    treeEntry("side", "right", "user", "Another branch", 12),
    treeEntry("picture", "next", "user", "   ", 12),
  ];
  const { query, check, state } = treeSession(t, data, "picture");
  state.labels.set("tool", "Keep");
  state.labels.set("left", "");
  const first = query();
  check(first);
  assert.deepEqual(first.rows.map(n => n.id), ["root", "left", "tool", "next", "picture", "right", "side"]);
  assert.deepEqual(first.rows.map(n => n.depth), [0, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(first.rows.filter(n => n.onPath).map(n => n.id), ["root", "left", "tool", "next", "picture"]);
  assert.ok(first.rows.find(n => n.id === "next").preview.isWellFormed());
  assert.ok(first.rows.find(n => n.id === "next").preview.length <= 120);
  assert.deepEqual(query({ mode: "labeled-only" }).rows.map(n => n.label), ["", "Keep"]);
  assert.deepEqual(query({ mode: "user-only" }).rows.map(n => n.id), ["root", "next", "picture", "side"]);
  assert.deepEqual(query({ mode: "user-only", activeOnly: true }).rows.map(n => n.id), ["root", "next"]);
  assert.equal(query({ mode: "no-tools" }).rows.some(n => n.id === "tool"), false);
  assert.equal(query({ query: "keep DONE" }).rows[0].id, "tool");
  const all = query({ mode: "all" });
  assert.equal(all.total, 8);
  assert.ok(!JSON.stringify(all).includes(hidden));
  assert.deepEqual(query({ query: "no matches" }).rows, []);
  assert.equal(state.counts, 1);
});

test("empty, invalid, ambiguous and stale tree selections never turn into operations on newer data", async t => {
  const empty = treeSession(t);
  const page = empty.query();
  empty.check(page);
  assert.equal(page.leafId, null);
  assert.deepEqual(page.rows, []);
  const { query, turn, bridge, state, byId } = treeSession(t, [
    treeEntry("one", null, "user", "repeat", 1), treeEntry("two", "one", "user", "repeat", 2),
  ]);
  const bad = e => e.code === "bad_args";
  const stale = e => e.code === "stale_cursor";
  for (const fields of [{ mode: "raw" }, { activeOnly: true }, { query: "a".repeat(241) }, { offset: 1 },
    { offset: -1 }, { offset: 8, ifRevision: 1 }, { limit: 0 }, { limit: 101 }, { full: true }, { view: "unknown" }]) {
    assert.throws(() => query(fields), bad);
  }
  assert.throws(() => query({ sessionId: "other" }), e => e.code === "session_switched");
  assert.throws(() => turn([]), bad);
  assert.throws(() => turn([{ kind: "user", text: "repeat" }]), stale);
  const initial = turn([{ kind: "user", text: "repeat", timestamp: 1 }]);
  assert.equal(initial.entryId, "one");
  assert.equal(initial.isLatest, false);
  const ref = { sessionId: "r1", ifRevision: initial.revision };
  let aborted = false;
  bridge.cmdAbort = () => { aborted = true };
  bridge.ctx.isIdle = () => false;
  await assert.rejects(bridge.executeCommand("fork", { ...ref, entryId: "one" }), e => e.code === "busy");
  assert.equal(aborted, false);
  bridge.ctx.isIdle = () => true;
  byId.set("more", treeEntry("more", "two", "assistant", "new", 3));
  state.leaf = "more";
  assert.throws(() => query({ offset: 0, ifRevision: ref.ifRevision }), stale);
  await assert.rejects(bridge.executeCommand("fork", { ...ref, entryId: "one" }), stale);
  await assert.rejects(bridge.executeCommand("clone", ref), stale);
  await assert.rejects(bridge.executeCommand("navigate_tree", { ...ref, targetId: "one" }), stale);
  assert.deepEqual(state.writes, []);
});

test("reply selection resolves the end of its real turn including later tool results and the final response", async t => {
  const { query, turn, bridge, state } = treeSession(t, [
    treeEntry("u", null, "user", "question", 1),
    treeEntry("a", "u", "assistant", "response", 2),
    treeEntry("r", "a", "toolResult", "result", 3),
    treeEntry("b", "r", "assistant", "final", 4),
    treeEntry("u2", "b", "user", "question", 5),
    treeEntry("a2", "u2", "assistant", "response", 6),
    treeEntry("r2", "a2", "toolResult", "result", 7),
  ]);
  const revision = query().revision;
  const first = turn([{ kind: "assistant", timestamp: 2, text: "response\u0001" }]);
  assert.equal(first.entryId, "b");
  assert.equal(first.isLatest, false);
  assert.equal(first.revision, revision);
  const last = turn([{ kind: "assistant", timestamp: 6, text: "response\u0001" }]);
  assert.equal(last.entryId, "r2");
  assert.equal(last.isLatest, true);
  await bridge.executeCommand("fork", { entryId: first.entryId, position: "at", sessionId: "r1", ifRevision: revision });
  assert.deepEqual(state.writes, [["fork", "b"]]);
});

test("selecting a user preview restores the entire original text verbatim, including whitespace", async t => {
  const original = "   a complete draft\n" + "z".repeat(4000) + "  \n";
  const { query, bridge, state } = treeSession(t, [treeEntry("u", null, "user", original)]);
  const list = query({ mode: "user-only", activeOnly: true });
  assert.ok(list.rows[0].preview.length <= 120 && list.rows[0].preview !== original);
  const answer = await bridge.executeCommand("fork", {
    entryId: "u", position: "before", sessionId: "r1", ifRevision: list.revision,
  });
  assert.ok(answer.text === original);
  assert.deepEqual(state.writes, [["empty"]]);
});

test("selecting the current assistant leaf is a no-op and does not reset the stored history", async t => {
  const { query, bridge, state } = treeSession(t, [treeEntry("a", null, "assistant", "last")]);
  const prior = bridge.gen;
  const result = await bridge.executeCommand("navigate_tree", { targetId: "a", sessionId: "r1", ifRevision: query().revision });
  assert.equal(result.noop, true);
  assert.equal(bridge.gen, prior);
  assert.deepEqual(state.writes, []);
});

test("a pending summary rechecks the selected branch and uses only successfully resolved request settings", async t => {
  const { bridge, query, state, byId } = treeSession(t, [
    treeEntry("a", null, "assistant", "first"), treeEntry("b", "a", "assistant", "last"),
  ]);
  const action = () => bridge.executeCommand("navigate_tree", {
    targetId: "a", sessionId: "r1", ifRevision: query().revision, summarize: true,
  });
  let generated = 0;
  let resolvedUrl;
  const baseUrl = "http://127.0.0.1:10001";
  bridge.loadPiPackage = async () => ({
    collectEntriesForBranchSummary: () => ({ entries: [byId.get("b")] }),
    generateBranchSummary: async (_, options) => {
      generated++;
      resolvedUrl = options.model.baseUrl;
      state.leaf = "a";
      return { summary: "summary for an outdated branch" };
    },
  });
  bridge.ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: false }) };
  await assert.rejects(action(), e => e.code === "no_model");
  assert.equal(generated, 0);
  bridge.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, baseUrl });
  await assert.rejects(action(), e => e.code === "stale_cursor");
  assert.equal(generated, 1);
  assert.equal(resolvedUrl, baseUrl);
  assert.deepEqual(state.writes, []);
});

test("the viewer, relay and extension validate one complete message including every attachment", async () => {
  const relay = createRequire(import.meta.url)("../relay/promptArgs.js");
  const viewer = await jiti.import(new URL("../ui/src/relay/promptArgs.generated.ts", import.meta.url).pathname);
  const send = { message: "hello", cid: "c_ok-1" };
  const image = { data: "YQ==", mimeType: "image/jpeg" };
  const max = { data: "A".repeat(131072), mimeType: "image/webp" };
  const maxPair = [max, { data: "A".repeat(65536), mimeType: "image/gif" }];
  const check = (kind, args, expected) => {
    for (const { validPromptArgs } of [viewer, relay, ext]) assert.equal(validPromptArgs(kind, args), expected, kind);
  };
  for (const kind of ["prompt", "steer", "follow_up"]) {
    for (const args of [
      send, { ...send, cid: "Z".repeat(proto.limits.cidMax) }, { ...send, expectedSelection: {} },
      { ...send, message: "", images: [image] }, { ...send, images: maxPair },
      { ...send, images: Array(5).fill(image) },
      { ...send, expectedSelection: { askOnly: true, thinkingLevel: "max", model: { provider: "local", modelId: "a/b" } } },
    ]) check(kind, args, true);
    for (const args of [
      undefined, null, "", [], {}, Object.create(send), { ...send, extra: 1 }, { ...send, cid: "" },
      { ...send, cid: "x".repeat(proto.limits.cidMax + 1) }, { ...send, cid: "not a cid" }, { ...send, cid: 1 },
      { text: "ignored", cid: "c" }, { ...send, message: 42 }, { ...send, message: "    " }, { ...send, message: "" },
      { ...send, images: null }, { ...send, images: [] }, { ...send, images: Array(6).fill(image) },
      { ...send, images: [image, null] }, { ...send, images: [image, { ...image, type: "image" }] },
      { ...send, images: [image, { ...image, mimeType: "image/svg+xml" }] },
      { ...send, images: [image, { ...image, mimeType: "image/jpg" }] },
      { ...send, images: [image, { ...image, data: "A".repeat(131076) }] },
      { ...send, images: [...maxPair, image] },
      ...["", "a", "AA=A", "AB==", "AAA===", "BBB=", "A##A", "A A=", "data:image/png;base64,AAAA"].map(data =>
        ({ ...send, images: [image, { ...image, data }] })),
      { ...send, expectedSelection: null }, { ...send, expectedSelection: { id: "x" } },
      { ...send, expectedSelection: { askOnly: 1 } }, { ...send, expectedSelection: { thinkingLevel: "other" } },
      ...[{}, { provider: "", modelId: "a" }, { provider: "p", modelId: "a\nb" }, { provider: "a", modelId: "b", key: "x" }]
        .map(model => ({ ...send, expectedSelection: { model } })),
    ]) check(kind, args, false);
    const labels = [
      ...Array.from({ length: 32 }, (_, n) => ["a" + String.fromCharCode(n) + "b", false]),
      ...["a\x7fb", "a\u2028b", "a\u2029b", "constructor", "prototype", "__proto__", " a", "a "].map(v => [v, false]),
      ["中 文 🧭", true], ["a\u0080b", true], ["a\u009fb", true],
    ];
    for (const [field, bound] of [["provider", 120], ["modelId", 160]]) {
      for (const [value, valid] of [...labels, ["p".repeat(bound), true], ["p".repeat(bound + 1), false]]) {
        const model = { provider: "local", modelId: "one", [field]: value };
        check(kind, { ...send, expectedSelection: { model } }, valid);
      }
    }
    check(kind, { ...send, streamingBehavior: "steer" }, kind === "prompt");
    check(kind, { ...send, streamingBehavior: "followUp" }, kind === "prompt");
    check(kind, { ...send, message: "/command", expandPromptTemplates: true }, kind === "prompt");
  }
  for (const fields of [
    { streamingBehavior: "follow_up" }, { expandPromptTemplates: "yes" }, { expandPromptTemplates: true },
    { expandPromptTemplates: true, message: "/command", images: [image] },
  ]) check("prompt", { ...send, ...fields }, false);
  check("message", send, false);
});

test("mixed valid and invalid images fail before echo or queueing and leave the cid reusable", async () => {
  const image = { data: "AAAA", mimeType: "image/png" };
  for (const { bridge, sent, delivered } of [wired(), wiredBusy()]) {
    try {
      const args = { message: "with attachments", cid: "safe-retry" };
      bridge.handle({ type: "command", id: "bad", room: "r1", command: "steer",
        args: { ...args, images: [image, { ...image, data: "not base64" }] } });
      await bridge.cmdQueue;
      await new Promise(resolve => setImmediate(resolve));
      const failure = sent.find(f => f.type === "command_result" && f.id === "bad");
      assert.equal(failure?.code, "bad_args");
      assert.equal(bridge.pendingDeliveries.length + delivered.length + bridge.remoteQueue.length, 0);
      assert.equal(sent.filter(f => f.type === "event").length, 0);
      await bridge.cmdSendLike("steer", { ...args, images: [image] });
      assert.equal(delivered.length + bridge.remoteQueue.length, 1);
    } finally { quiet(bridge); }
  }
});

test("a local command and later remote steer with the same text deliver the cid only on the second user entry", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { bridge, sent } = wiredBusy();
  try {
    const text = "same content";
    const user = timestamp => ({ timestamp, role: "user", content: text });
    const local = user(Date.now());
    bridge.noteQueuedInput({ type: "input", source: "rpc", text, streamingBehavior: "steer" });
    t.mock.timers.tick(20);
    bridge.pi.sendUserMessage = (text, opts) => bridge.noteQueuedInput({
      type: "input", source: "extension", text, streamingBehavior: opts.deliverAs,
    });
    const cid = "second";
    await bridge.executeCommand("steer", { message: text, cid });
    bridge.flushRemoteQueue("turn_end");
    for (const type of ["message_start", "message_end"]) {
      bridge.forward({ type, message: local, cid: "untrusted", delivery: { enc: 1, ct: "untrusted" } });
    }
    assert.equal(bridge.pendingDeliveries.length, 1);
    assert.equal(events(sent, "remote_message_delivered").length, 0);
    const remote = user(Date.now());
    for (const type of ["message_start", "message_end"]) bridge.forward({ type, message: remote });
    assert.deepEqual(events(sent, "message_end").map(event => event.cid), [undefined, cid]);
    assert.deepEqual(events(sent, "remote_message_delivered").map(event => event.cid), [cid]);
    assert.ok([...events(sent, "message_start"), ...events(sent, "message_end")].every(e => e.delivery === undefined));
    assert.equal(bridge.pendingDeliveries.length, 0);
    assert.equal(remote.cid, undefined, "Pi's stored message remains unchanged");
  } finally { quiet(bridge); }
});

test("direct image-only sends use the actual attachment identity, not an empty text match", async () => {
  const { bridge, sent } = wired();
  try {
    const image = data => ({ data, mimeType: "image/png" });
    const first = image("QQ=="), second = image("Qg==");
    await bridge.executeCommand("prompt", { message: "", images: [first], cid: "first" });
    await bridge.executeCommand("prompt", { message: "", images: [second], cid: "second" });
    const accept = (image, timestamp) => {
      const message = { role: "user", timestamp, content: [{ type: "image", ...image }] };
      bridge.trackDelivery({ type: "message_start", message });
      return bridge.trackDelivery({ type: "message_end", message });
    };
    assert.equal(accept(image("Qw=="), 20), undefined);
    assert.equal(accept(second, 21), "second");
    assert.equal(accept(first, 22), "first");
    assert.deepEqual(events(sent, "remote_message_delivered").map(e => e.cid), ["second", "first"]);
    assert.equal(bridge.pendingDeliveries.length, 0);
  } finally { quiet(bridge); }
});

test("a busy template uses the prepared Pi queue timestamp and payload, never the next unrelated terminal input", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const intercepted of [false, true]) {
    const { bridge, sent } = wiredBusy();
    try {
      bridge.pi.getCommands = () => [{ name: "derive", source: "prompt" }];
      bridge.pi.sendUserMessage = (text, options) => {
        bridge.noteQueuedInput({ type: "input", source: "extension", text, streamingBehavior: options.deliverAs });
      };
      const args = { message: "/derive private-arguments", expandPromptTemplates: true, cid: "template", streamingBehavior: "steer" };
      const status = await bridge.executeCommand("prompt", args);
      assert.deepEqual(status, { disposition: "queued", expanded: true });
      assert.equal(events(sent, "remote_message").length, 0);
      assert.ok(!JSON.stringify(sent).includes("private-arguments"));
      t.mock.timers.tick(20);
      const message = { role: "user", timestamp: Date.now(), content: "Expanded actual user text" };
      if (intercepted) bridge.noteQueuedInput({ type: "input", source: "rpc", text: message.content, streamingBehavior: "steer" });
      bridge.trackDelivery({ type: "turn_end", context: { pendingMessages: [message] } });
      bridge.trackDelivery({ type: "message_start", message });
      const claimed = bridge.trackDelivery({ type: "message_end", message });
      bridge.trackDelivery({ type: "agent_settled" });
      bridge.trackDelivery({ type: "agent_settled" });
      assert.equal(claimed, intercepted ? undefined : "template");
      assert.equal(events(sent, "remote_message_delivered").length, intercepted ? 0 : 1);
      assert.equal(events(sent, "remote_message_unknown").length, intercepted ? 1 : 0);
      assert.equal(events(sent, "remote_message_failed").length, 0);
      assert.equal(bridge.pendingDeliveries.length, 0);
      await assert.rejects(bridge.executeCommand("prompt", args), { code: "result_unknown" });
    } finally { quiet(bridge); }
  }
});

test("definitive receipts keep their original time and verdict until acknowledged or expired", () => {
  const { bridge, sent } = wired();
  try {
    const finalTypes = ["remote_message_delivered", "remote_message_failed", "remote_message_canceled"];
    for (const [index, type] of finalTypes.entries()) {
      const cid = "once-" + index;
      bridge.sendEvent({ type, cid }, true);
      const receipt = bridge.pendingMessageReceipts.get(cid);
      for (const next of [...finalTypes, "remote_message_unknown"]) bridge.sendEvent({ type: next, cid }, true);
      assert.equal(bridge.pendingMessageReceipts.get(cid), receipt);
      assert.deepEqual(sent.filter(frame => frame.event?.cid === cid).map(frame => frame.event.type), [type]);
      receipt.observed -= 600_001;
      bridge.sendEvent({ type: "remote_message_unknown", cid }, true);
      assert.equal(bridge.pendingMessageReceipts.get(cid).type, "remote_message_unknown");
    }
    bridge.sendEvent({ type: "remote_message_delivered", cid: "same-id" }, true);
    bridge.roomId = "different";
    bridge.sendEvent({ type: "remote_message_canceled", cid: "same-id" }, true);
    assert.equal(bridge.pendingMessageReceipts.get("same-id").type, "remote_message_canceled");
  } finally { quiet(bridge); }
});

test("an unconfirmed receipt keeps no body, replays once and cannot downgrade a definitive result", () => {
  const { bridge, sent } = wired();
  try {
    bridge.authed = false;
    const partial = { type: "remote_message_unknown", cid: "pending", text: "untrusted", error: "untrusted" };
    bridge.sendEvent(partial, true);
    assert.equal(sent.length, 0);
    bridge.authed = true;
    bridge.syncSnapshot = () => {};
    const resume = { type: "room_registered", room: "r1" };
    bridge.handle(resume);
    const [first] = events(sent, "remote_message_unknown");
    assert.deepEqual(Object.keys(first).sort(), ["at", "cid", "type"]);
    assert.equal(first.cid, "pending");
    const done = { type: "remote_message_delivered", cid: first.cid, at: Date.now() };
    bridge.sendEvent(done, true);
    bridge.sendEvent(partial, true);
    assert.equal(events(sent, "remote_message_unknown").length, 1);
    const ack = { type: "message_receipt", room: "r1", cid: first.cid };
    bridge.handle({ ...ack, eventType: first.type });
    assert.equal(bridge.pendingMessageReceipts.get(first.cid)?.type, done.type);
    bridge.handle({ ...ack, eventType: done.type });
    assert.equal(bridge.pendingMessageReceipts.size, 0);
    assert.ok(!JSON.stringify(sent).includes("untrusted"));
  } finally { quiet(bridge); }
});
