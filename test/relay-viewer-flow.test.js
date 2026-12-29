"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { createViewerBudget, installViewerFlow, fitResponse, recentViewerPressure } = require("../relay/viewerFlow");
const { rememberAssistantStart, rememberAssistantDelta, prefix } = require("../relay/liveDraft");
const { sendCachedTools, sendCachedAssistant } = require("../relay/rooms");
const { send } = require("../relay/wire");
const cfg = { viewerMaxBufferBytes: 8192, viewerLagBytes: 2048, maxPayloadBytes: 4096 };

function peer(t, replay) {
  const budget = createViewerBudget();
  const frames = [], callbacks = [];
  const ws = Object.assign(new EventEmitter(), {
    _room: { id: "first", online: true, busy: true },
    readyState: 1, bufferedAmount: 0,
    send(data, cb) { frames.push(JSON.parse(data)); callbacks.push(cb); },
    terminate() { this.readyState = 3; this.emit("close"); },
  });
  t.after(() => ws.terminate());
  installViewerFlow(ws, cfg, budget, replay);
  const put = (frame, stream) => send(ws, frame, cfg, stream ? { droppable: true, stream } : undefined);
  return { ws, frames, budget, callbacks, put };
}

async function until(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await delay(10);
  assert.ok(predicate());
}

test("viewer pauses, final result precedes receipt and pending writes release exactly once", async t => {
  const { ws, budget, frames, callbacks, put } = peer(t);
  ws.bufferedAmount = 8100;
  assert.ok(put({ type: "room_event", event: { type: "message_end", data: "中".repeat(500) } }));
  assert.ok(put({ type: "ack", id: "a", ok: true }));
  assert.equal(budget.waiting, 2);
  assert.equal(ws._viewerFlow.pendingBytes, budget.bytes);
  assert.deepEqual(frames, []);
  ws.bufferedAmount = 0;
  await until(() => frames.length === 2);
  assert.deepEqual(frames.map(f => f.type), ["room_event", "ack"]);
  assert.equal(budget.waiting, 0);
  assert.equal(budget.bytes, 0);
  assert.equal(budget.inFlight, frames.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0));
  callbacks.shift()();
  ws.terminate();
  callbacks.shift()(new Error("late close callback"));
  assert.equal(budget.inFlight, 0);
  assert.equal(budget.stalled, 0);
});

test("navigation discards only prior room state and never forwards stale replay", async t => {
  let replayed = false;
  const { ws, budget, frames, put } = peer(t, () => { replayed = true; });
  ws.bufferedAmount = cfg.viewerMaxBufferBytes;
  for (const type of ["subscribed", "snapshot", "room_event", "room_state", "delivery_receipts"]) {
    assert.ok(put({ room: "first", type }));
  }
  assert.ok(!put({ type: "room_event" }, "message_update"));
  assert.ok(put({ type: "ack", id: "preserved", room: "first" }));
  ws._viewerFlow.leave();
  assert.equal(budget.waiting, 1);
  ws._room = { id: "next", online: true, busy: true };
  ws.bufferedAmount = 0;
  assert.ok(put({ room: "next", type: "subscribed" }));
  await until(() => frames.length === 2);
  assert.deepEqual(frames.map(f => f.type), ["ack", "subscribed"]);
  assert.equal(replayed, false);
});

test("many missed previews merge into one repair after drain, no other data treated as previews", async t => {
  const recovered = [];
  const { ws, budget, frames, put } = peer(t, (room, streams) => recovered.push([room.id, ...streams]));
  ws.bufferedAmount = 4000;
  for (let i = 0; i < 30; i++) assert.ok(!put({ type: "room_event" }, "message_update"));
  assert.ok(!put({ type: "room_event" }, "tool_execution_update"));
  assert.ok(!put({ type: "room_event" }, "provider_stream_event"));
  assert.ok(put({ type: "ack", id: "a" }));
  assert.equal(budget.skipped, 32);
  assert.equal(frames.length, 1);
  ws.bufferedAmount = 0;
  await until(() => recovered.length > 0);
  assert.deepEqual(recovered, [["first", "message_update", "tool_execution_update"]]);
});

test("a socket exceeding the frame budget frees reservations without delaying its peers", t => {
  const { ws, budget, put } = peer(t);
  ws.bufferedAmount = cfg.viewerMaxBufferBytes;
  for (let n = 0; n < 96; n++) assert.ok(put({ type: "ack", id: n }));
  assert.ok(!put({ type: "ack", id: "extra" }));
  assert.equal(ws.readyState, 3);
  assert.equal(budget.waiting, 0);
  assert.equal(budget.bytes, 0);
  assert.equal(recentViewerPressure(budget).stalled, true);
  assert.equal(recentViewerPressure(budget, budget.lastStall + 300000).stalled, false);
});

test("oversized deltas become whole-record suffixes and preserve the newest receipts and headers", () => {
  const messages = Array.from({ length: 21 }, (_, i) => ({ role: "user", content: "中📝".repeat(30) + i }));
  const input = { type: "snapshot", room: "r", enc: 1, keyInfo: { id: "version" }, seq: 33, rev: "v",
    delta: true, baseSeq: 12, finalFrames: [{ cid: "a" }], messages };
  const fit = (frame, size) => {
    const raw = fitResponse(JSON.stringify(frame), size);
    assert.ok(raw && Buffer.byteLength(raw) <= size);
    return JSON.parse(raw);
  };
  const suffix = fit(input, 1024);
  assert.ok(suffix.truncated && suffix.transportLimited && suffix.messages.length);
  assert.equal("delta" in suffix || "baseSeq" in suffix, false);
  assert.deepEqual(suffix.messages, messages.slice(-suffix.messages.length));
  assert.deepEqual(suffix.keyInfo, input.keyInfo);
  assert.deepEqual(suffix.finalFrames, input.finalFrames);
  const many = Array.from({ length: 100 }, (_, n) => ({ cid: "entry-" + n }));
  const small = fit({ ...input, finalFrames: many }, 600);
  assert.ok(small.finalFrames.length > 0);
  assert.deepEqual(small.finalFrames, many.slice(-small.finalFrames.length));
  assert.deepEqual(small.messages, []);
  assert.equal(fit({ type: "room_event", room: "r", seq: 10, data: "x".repeat(2000) }, 400).refresh, true);
  assert.equal(fit({ type: "ack", id: "a", ok: true, data: "x".repeat(2000) }, 400).code, "result_unknown");
  assert.equal(fit({ type: "ack", id: "a", ok: false, error: "x".repeat(2000) }, 400).code, "payload_too_large");
  assert.equal(fit({ type: "auth_result", ok: true, rooms: [{ id: "x", firstMessage: "x".repeat(2000) }] }, 400).ok, true);
  assert.equal(fit({ type: "auth_result", ok: true, rooms: [{ id: "x", label: "x".repeat(2000) }] }, 400).ok, false);
});

test("live prefix fits every byte boundary including JSON escapes, emoji and unpaired surrogates", () => {
  for (const text of [
    "a📝语言\n\"📝\\\t📝📝📝abcdef",
    Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join("") + "\"\\/",
    "\x7f\x80\u07ff\u0800\ud7ff\ue000\uffff\u{10000}\u{10ffff}",
    "\ud800a\udfff🧭\ud801\ud802b\udc00\ud800",
  ]) {
    const bytes = Buffer.byteLength(JSON.stringify(text)) - 2;
    for (let max = 0; max <= bytes + 1; max++) {
      let expected = "";
      for (const letter of text) {
        if (Buffer.byteLength(JSON.stringify(expected + letter)) - 2 > max) break;
        expected += letter;
      }
      // The replay copy drops a trailing high surrogate and replaces
      // other unpaired units when copying the selected UTF-8 bytes.
      const copy = expected.replace(/[\uD800-\uDBFF]$/, "").toWellFormed();
      assert.equal(prefix(text, max), copy, "byte budget " + max);
    }
  }
});

test("long assistant completions do not repeatedly serialize growing prefixes", t => {
  const room = {};
  rememberAssistantStart(room, { message: { role: "assistant" } });
  const content = "中🧭\n\"".repeat(100000);
  const stringify = JSON.stringify;
  let encodes = 0;
  const tracker = t.mock.method(JSON, "stringify", (value, ...args) => {
    if (typeof value === "string") encodes++;
    return stringify(value, ...args);
  });
  rememberAssistantDelta(room, { assistantMessageEvent: { type: "text_end", content } }, cfg);
  tracker.mock.restore();
  const { blocks, partial, bytes } = room.assistantDraft;
  assert.ok(partial && content.startsWith(blocks[0].text) && blocks[0].text.isWellFormed());
  assert.equal(bytes, Buffer.byteLength(stringify(blocks[0].text)) - 2);
  assert.ok(bytes > 0 && bytes <= cfg.maxPayloadBytes);
  assert.ok(encodes <= 1, "only the retained text needs a final byte count");
});

test("bounded replay spans sparse indexes and tool fields, hides plaintext for sealed sessions", t => {
  const { ws, frames } = peer(t);
  const room = ws._room;
  rememberAssistantStart(room, { message: { role: "assistant", timestamp: 5 } });
  const emit = assistantMessageEvent => rememberAssistantDelta(room, { assistantMessageEvent }, cfg);
  emit({ type: "text_delta", contentIndex: 0, delta: "a中📝".repeat(20000) });
  emit({ type: "toolcall_delta", contentIndex: 128, delta: "x".repeat(100000) });
  emit({ type: "toolcall_end", contentIndex: 128, toolCall: { id: "c", arguments: { key: "x".repeat(100000) } } });
  assert.ok(room.assistantDraft.bytes <= cfg.maxPayloadBytes && room.assistantDraft.partial);
  sendCachedAssistant(ws, room, cfg, { encInfo: () => ({}) }, true);
  assert.equal(frames.length, 0);
  sendCachedAssistant(ws, room, cfg, null, true);
  assert.ok(frames[0].event.message.content[0].text.startsWith("a中📝"));
  assert.equal(frames[0].event.type, "live_preview");
  assert.ok(frames[0].event.partial);
  assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= cfg.maxPayloadBytes));
  emit({ type: "text_end", contentIndex: 0, content: "short" });
  assert.equal(room.assistantDraft.blocks[0].text, "short");
  assert.ok(room.assistantDraft.bytes < 20);
});

test("a tool whose arguments are too large keeps its identity, time and latest update", t => {
  const { ws, frames } = peer(t);
  const room = ws._room;
  room.runningTools = [{ fromStart: true, toolCallId: "c1", toolName: "find", startedAt: 55,
    args: { text: "x".repeat(9000) }, partialResult: { text: "current" } }];
  sendCachedTools(ws, room, cfg);
  const start = frames.shift().event;
  assert.equal(start.partial, true);
  assert.equal(start.args, undefined);
  assert.equal(start.toolCallId, "c1");
  assert.equal(start.startedAt, 55);
  assert.equal(frames.shift().event.partialResult.text, "current");
  sendCachedTools(ws, room, cfg, true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event.type, "tool_execution_update");
});

test("healthy viewer with bufferedAmount 0 uses reserved headroom but cannot bypass global WIRE_BYTES cap", async t => {
  const sharedBudget = createViewerBudget();
  const bigCfg = { viewerMaxBufferBytes: 1024 * 1024, viewerLagBytes: 256 * 1024, maxPayloadBytes: 256 * 1024 };
  const slowFrames = [];
  const slow = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 512 * 1024,
    send(data) { slowFrames.push(JSON.parse(data)); /* never invokes callback */ },
    terminate() { this.readyState = 3; this.emit("close"); },
  });
  const healthyFrames = [];
  const healthy = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0,
    send(data, cb) { healthyFrames.push(JSON.parse(data)); cb?.(); },
    terminate() { this.readyState = 3; this.emit("close"); },
  });
  t.after(() => { slow.terminate(); healthy.terminate(); });
  installViewerFlow(slow, bigCfg, sharedBudget);
  installViewerFlow(healthy, bigCfg, sharedBudget);
  // Fill the non-reserved region (WIRE_BYTES - RESERVED): lagged viewer queues, healthy viewer uses RESERVED.
  const WIRE_BYTES = 128 * 1024 * 1024;
  const RESERVED = 24 * 1024 * 1024 + 64 * 1024;
  sharedBudget.inFlight = WIRE_BYTES - RESERVED;
  assert.equal(send(slow, { type: "ack", id: "s-1" }, bigCfg), true);
  assert.equal(slowFrames.length, 0, "lagged viewer must queue above non-reserved cap");
  for (let i = 0; i < 120; i++) {
    assert.equal(send(healthy, { type: "ack", id: "h-" + i }, bigCfg), true);
  }
  assert.equal(healthy.readyState, 1, "healthy viewer must stay connected using reserved headroom");
  assert.equal(healthyFrames.length, 120);
  assert.equal(sharedBudget.stalled, 0);
  // Once global WIRE_BYTES itself is saturated, bufferedAmount === 0 must queue instead of bypassing the cap.
  sharedBudget.inFlight = WIRE_BYTES;
  const before = healthyFrames.length;
  assert.equal(send(healthy, { type: "ack", id: "capped" }, bigCfg), true);
  assert.equal(healthyFrames.length, before, "bufferedAmount 0 must not bypass WIRE_BYTES");
  assert.equal(healthy._viewerFlow.pendingBytes > 0, true);
});

test("stalled send callbacks with bufferedAmount 0 still trigger STALL_MS abort", async t => {
  const { performance } = require("node:perf_hooks");
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const sharedBudget = createViewerBudget();
  const bigCfg = { viewerMaxBufferBytes: 1024 * 1024, viewerLagBytes: 256 * 1024, maxPayloadBytes: 256 * 1024 };
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0,
    send() { /* stalled callback */ },
    terminate() { this.readyState = 3; this.emit("close"); },
  });
  t.after(() => ws.terminate());
  installViewerFlow(ws, bigCfg, sharedBudget);
  sharedBudget.inFlight = 128 * 1024 * 1024;
  assert.equal(send(ws, { type: "ack", id: "stuck" }, bigCfg), true);
  assert.equal(ws.readyState, 1);
  assert.ok(ws._viewerFlow.pendingBytes > 0);
  now += 3600;
  await until(() => ws.readyState === 3);
  assert.equal(sharedBudget.stalled, 1);
  assert.equal(sharedBudget.bytes, 0);
});

test("single oversize frame in queue allows subsequent tiny frames while still bounding accumulation", async t => {
  const sharedBudget = createViewerBudget();
  const largeCfg = { viewerMaxBufferBytes: 12 * 1024 * 1024, viewerLagBytes: 2 * 1024 * 1024, maxPayloadBytes: 256 * 1024 };
  const sent = [];
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 1024,
    send(data, cb) { sent.push(data); cb?.(); },
    terminate() { this.readyState = 3; this.emit("close"); },
  });
  t.after(() => ws.terminate());
  installViewerFlow(ws, largeCfg, sharedBudget);
  // Force queuing by saturating shared inFlight while bufferedAmount > 0.
  sharedBudget.inFlight = 256 * 1024 * 1024;
  const payload = JSON.stringify({ type: "snapshot", room: "big", messages: ["x".repeat(5 * 1024 * 1024)] });
  const ack = JSON.stringify({ type: "ack", id: "tiny" });
  assert.ok(Buffer.byteLength(payload) > 4 * 1024 * 1024);
  assert.equal(send(ws, payload, largeCfg), true);
  assert.equal(send(ws, ack, largeCfg), true, "tiny frame after single oversize frame must not trip deferred frame limit");
  assert.equal(ws.readyState, 1);
  ws.bufferedAmount = 0;
  sharedBudget.inFlight = 0;
  await until(() => sent.length === 2);
  assert.equal(sent[0], payload);
  assert.equal(sent[1], ack);
  // A second oversize frame while one is already queued must still abort.
  ws.bufferedAmount = 1024;
  sharedBudget.inFlight = 256 * 1024 * 1024;
  assert.equal(send(ws, payload, largeCfg), true);
  assert.equal(send(ws, payload, largeCfg), false);
  assert.equal(ws.readyState, 3);
  assert.equal(sharedBudget.stalled, 1);
});

test("snapshotBodyFrom includes writePending and writeConflict sparsely and MessageDispatch guards missing maxPayloadBytes", () => {
  const { snapshotBodyFrom } = require("../relay/wire");
  const { MessageDispatch } = require("../relay/messageDispatch");
  const clean = JSON.parse("{" + snapshotBodyFrom({ rev: "r", seq: 1, truncated: false, items: [] }) + "}");
  assert.equal("writePending" in clean, false);
  assert.equal("writeConflict" in clean, false);
  const dirty = JSON.parse("{" + snapshotBodyFrom({ rev: "r", seq: 1, truncated: false, writePending: true, writeConflict: true, items: [] }) + "}");
  assert.equal(dirty.writePending, true);
  assert.equal(dirty.writeConflict, true);
  const d1 = new MessageDispatch({}, {}, {});
  assert.equal(Number.isFinite(d1.maxBytes) && d1.maxBytes >= 8 * 1024 * 1024, true);
  const d2 = new MessageDispatch({}, { maxPayloadBytes: undefined }, {});
  assert.equal(d2.maxBytes, 8 * 1024 * 1024);
  const d3 = new MessageDispatch({}, { maxPayloadBytes: 16 * 1024 * 1024 }, {});
  assert.equal(d3.maxBytes, 16 * 1024 * 1024);
});

test("one broadcast measures its UTF-8 payload once while preserving each viewer's flow control", async t => {
  const { broadcast } = require("../relay/wire");
  const peers = [peer(t), peer(t), peer(t)];
  const busy = peers[1];
  busy.ws.bufferedAmount = cfg.viewerMaxBufferBytes;
  const frame = { type: "room_event", room: "first", event: { type: "message_end", text: "工作正常 🎉" } };
  const payload = JSON.stringify(frame);
  const actual = Buffer.byteLength;
  let measures = 0;
  const stub = t.mock.method(Buffer, "byteLength", (text, encoding) => {
    if (text === payload) measures++;
    return actual(text, encoding);
  });
  try {
    broadcast(new Set(peers.map(row => row.ws)), frame, cfg);
  } finally { stub.mock.restore(); }
  assert.equal(measures, 1);
  assert.deepEqual(peers[0].frames, [frame]);
  assert.deepEqual(peers[2].frames, [frame]);
  assert.deepEqual(busy.frames, []);
  assert.equal(busy.budget.bytes, actual(payload));
  busy.ws.bufferedAmount = 0;
  await until(() => busy.frames.length === 1);
  assert.deepEqual(busy.frames, [frame]);
  for (const row of peers) {
    assert.equal(row.budget.inFlight, actual(payload));
    row.callbacks.shift()();
    assert.equal(row.budget.inFlight, 0);
  }
});

test("a successful send wakes a blocked viewer without waiting for the fallback poll", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ws, budget, put, callbacks, frames } = peer(t);
  assert.ok(put({ type: "ack", id: "one" }));
  assert.ok(put({ type: "ack", id: "two" }));
  ws.bufferedAmount = cfg.viewerMaxBufferBytes;
  assert.ok(put({ type: "room_event", room: "first" }));
  assert.ok(put({ type: "ack", id: "three" }));
  assert.equal(budget.waiting, 2);
  ws.bufferedAmount = 0;
  callbacks.shift()();
  callbacks.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames.map(row => row.id || row.type), ["one", "two", "room_event", "three"]);
  assert.equal(budget.waiting, 0);
  assert.equal(budget.bytes, 0);
  t.mock.timers.tick(500);
  assert.equal(frames.length, 4);
  for (const done of callbacks) done();
  assert.equal(budget.inFlight, 0);
});

test("disconnect or navigation cancels a pending drain of an old subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const operation of ["stop", "leave"]) {
    const { ws, budget, put, callbacks, frames } = peer(t);
    assert.ok(put({ type: "ack", id: "sent" }));
    ws.bufferedAmount = cfg.viewerMaxBufferBytes;
    assert.ok(put({ type: "room_event", room: "previous" }));
    ws.bufferedAmount = 0;
    callbacks.shift()();
    ws._viewerFlow[operation]();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(500);
    assert.equal(frames.length, 1);
    assert.equal(budget.waiting + budget.bytes + budget.inFlight, 0);
  }
});

test("a synchronous transport failure cannot report successful delivery or keep a roster baseline", t => {
  const { RosterPublisher } = require("../relay/roster");
  const { ws, budget, put } = peer(t);
  const publisher = new RosterPublisher(cfg);
  ws.send = (_, done) => done(new Error("transport stopped"));
  publisher.publish([ws], { rooms: [{ id: "room" }], devices: [], inbox: [], cleanupPending: false });
  assert.equal(ws.readyState, 3);
  assert.equal(budget.stalled, 1);
  assert.equal(budget.inFlight + budget.bytes, 0);
  assert.equal(publisher.bytes, 0);
  assert.equal(ws._rosterRev, undefined);
  assert.equal(put({ type: "ack", id: "later" }), false);
});
