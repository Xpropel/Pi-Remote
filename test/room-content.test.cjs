"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const {
  boot, control, genDeviceKeys, pairDeviceWithKeys, deviceKeyAuth, enrollReader, reportKey, keyBarrier,
} = require("./helpers/key-room.cjs");
const { sealAckText, openAckJson } = require("../deploy/lib/attach-launch.cjs");
const { limits, sealedRoomCommands } = require("../protocol/v5.json");

const room = "project-chat";
const deviceId = "studio";
const roomInfo = { id: room, deviceId, cwd: "/studio", platform: "linux", epoch: 1, instance: "021234567890" };
const address = { expectedDeviceId: deviceId, expectedAccountId: "admin", expectedClearedAt: 0 };
const random = (size = 16) => crypto.randomBytes(size).toString("hex");

async function setup(t, register = true, options = {}) {
  const relay = await boot({ persistTranscripts: true, allowRemoteBash: true, rateBurst: 256, ...options });
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { recursive: true, force: true });
  });
  const admin = await control(t, relay);
  const keys = genDeviceKeys();
  await pairDeviceWithKeys(relay, admin, deviceId, keys);
  const { conn: host } = await deviceKeyAuth(relay, deviceId, keys);
  t.after(() => host.close());
  const viewer = await enrollReader(t, relay, admin, "reader");
  const key = crypto.randomBytes(32);
  const pointer = { ackFp: random(8), rckWrap: crypto.randomBytes(60).toString("base64") };
  const seal = body => sealAckText(key, JSON.stringify(body));
  const open = ct => openAckJson(key, ct);
  async function claim(info = roomInfo) {
    host.send({ type: "room_register", room: info });
    return host.type("room_registered", f => f.room === room);
  }
  if (register) {
    await reportKey(host, pointer.ackFp);
    await reportKey(viewer, pointer.ackFp);
    const active = await claim({ ...roomInfo, enc: 1, ...pointer });
    assert.equal(active.enc, 1);
    assert.deepEqual(active.keyInfo, pointer);
    assert.equal(active.keyPending, undefined);
  }
  const ack = (id, target = viewer) => target.type("ack", f => f.id === id);
  const call = (frame, target = viewer) => { target.send(frame); return ack(frame.id, target); };
  function request(command, args, target = address) {
    const binding = random();
    const dedupeKey = random();
    const inner = { type: "room.command", room, command, binding, dedupeKey, ...target, args };
    return { type: "command", id: random(6), command, room, dedupeKey, ...target,
      args: { enc: 1, binding, ct: seal(inner), ...(args.cid && { cid: args.cid }) } };
  }
  const receive = frame => host.type("command", f => f.args?.binding === frame.args.binding);
  const reply = (frame, data) => host.send({ type: "command_result", room, id: frame.id, ok: true, data });
  const result = (frame, data) => ({
    enc: 1, binding: frame.args.binding,
    ct: seal({ type: "room.result", room, command: frame.command, binding: frame.args.binding, data }),
  });
  return { relay, admin, host, viewer, keys, key, pointer, seal, open, claim, call, request, receive, reply, result };
}

test("a key-authenticated connection reserves no writer without a key, then narrowly reserves an empty room", async t => {
  const { relay, admin, host, viewer, claim, pointer, call } = await setup(t, false);
  host.send({ type: "room_register", room: roomInfo });
  assert.equal((await host.type("error", f => f.room === room)).code, "crypto_required");
  assert.equal(!!relay.rooms.peek(room), false);
  await reportKey(host, pointer.ackFp);
  const anchor = await claim();
  assert.equal(anchor.keyPending, true);
  assert.equal(anchor.enc, 0);
  assert.equal(anchor.msgCount, 0);
  assert.equal(!!anchor.keyInfo, false);
  assert.equal(relay.rooms.peek(room).online, false);
  assert.equal(relay.rooms.list().some(row => row.id === room), false);
  const marker = random();
  const message = { role: "user", content: marker };
  for (const frame of [
    { type: "event", room, event: { type: "message_end", message } },
    { type: "snapshot", room, messages: [message] },
    { type: "state", room, busy: true },
    { type: "room_register", room: { ...roomInfo, epoch: 2, enc: 1, ...pointer, ackFp: random(8) } },
  ]) {
    host.send(frame);
    assert.equal((await host.type("error", f => f.room === room)).code, "crypto_required");
  }
  viewer.send({ type: "subscribe", room, id: "hidden" });
  assert.equal((await viewer.type("error", f => f.id === "hidden")).code, "crypto_required");
  assert.equal((await call({ type: "command", id: "plain", command: "prompt", room, args: { message: marker } })).ok, false);
  assert.ok(!host.frames.some(f => f.type === "command"));
  assert.equal(relay.store.info(room).msgCount, 0);
  assert.ok(!JSON.stringify(admin.frames).includes(marker));
  const ready = await claim({ ...roomInfo, enc: 1, ...pointer });
  assert.equal(ready.epoch, 1);
  assert.deepEqual(ready.keyInfo, pointer);
  assert.equal(relay.rooms.peek(room).online, true);
  assert.equal(relay.rooms.list().find(row => row.id === room).enc, 1);
});

test("an existing room requires the original pointer, including when a previous account key can still open it", async t => {
  const { relay, host, claim, pointer, seal } = await setup(t);
  const message = { enc: 1, role: "assistant", h: random(32), ct: seal({ content: random() }) };
  host.send({ type: "snapshot", room, enc: 1, messages: [message] });
  await reportKey(host, random(8));
  const probe = await claim({ ...roomInfo, epoch: 2 });
  assert.equal(probe.keyPending, true);
  assert.deepEqual(probe.keyInfo, pointer);
  assert.equal(probe.msgCount, 1, "a probe never resets an epoch");
  host.send({ type: "room_register", room: { ...roomInfo, epoch: 2, enc: 1, ...pointer, rckWrap: random() } });
  assert.equal((await host.type("error", f => f.room === room)).code, "crypto_required");
  assert.equal(relay.store.info(room).lastHash, message.h);
  const confirmed = await claim({ ...roomInfo, enc: 1, ...pointer });
  assert.equal(confirmed.keyPending, undefined);
  assert.equal(confirmed.msgCount, 1);
  assert.equal(relay.rooms.peek(room).online, true);
});

test("every content command passes only sealed arguments and a bound result, also on receipt lookup", async t => {
  const { relay, host, viewer, call, request, receive, result, reply, open } = await setup(t);
  const marker = random(30);
  for (const command of sealedRoomCommands) {
    const args = { message: marker, ...(["prompt", "steer", "follow_up"].includes(command) && { cid: random(12) }) };
    const frame = request(command, args);
    const pending = call(frame);
    const wire = await receive(frame);
    assert.equal(wire.dedupeKey, frame.dedupeKey);
    for (const [k, v] of Object.entries(address)) assert.equal(wire[k], v);
    assert.deepEqual(open(wire.args.ct), {
      type: "room.command", room, command, binding: frame.args.binding, dedupeKey: frame.dedupeKey, ...address, args,
    });
    if (command === "bash") assert.equal(wire.timeoutMs, 135000);
    if (command === "navigate_tree") assert.equal(wire.timeoutMs, 120000);
    const response = result(wire, { marker });
    reply(wire, response);
    const ack = await pending;
    assert.ok(ack.ok, command);
    assert.deepEqual(ack.data, response);
    assert.deepEqual(open(ack.data.ct).data, { marker });
    const cached = await call({ ...frame, id: random(), lookupOnly: true });
    assert.equal(cached.dedup, true);
    assert.deepEqual(cached.data, response);
  }
  assert.equal(host.frames.filter(f => f.type === "command").length, sealedRoomCommands.length);
  for (const data of [host.frames, viewer.frames, [...relay.rooms.dedupe.values()].map(entry => entry.result)]) {
    assert.ok(!JSON.stringify(data).includes(marker));
  }
});

test("unsealed arguments never reach a keyed computer and mixed or unbound replies never reach a viewer", async t => {
  const { host, viewer, relay, call, request, receive, result, reply } = await setup(t);
  const marker = random(28);
  for (const command of sealedRoomCommands) {
    const frame = request(command, { message: marker });
    assert.equal((await call({ ...frame, args: { message: marker } })).code, "crypto_required", command);
    assert.equal((await call({ ...frame, args: { ...frame.args, message: marker } })).code, "bad_args", command);
  }
  const req = request("prompt", { message: marker, cid: random() });
  for (const invalid of [
    { args: { ...req.args, ct: "not a ciphertext" } }, { args: { ...req.args, binding: "x" } },
    { args: { ...req.args, cid: "" } }, { expectedDeviceId: "second" }, { expectedClearedAt: 1 },
    { expectedAccountId: undefined }, { dedupeKey: "" }, { plaintext: marker },
  ]) assert.equal((await call({ ...req, ...invalid })).ok, false);
  await keyBarrier(host);
  assert.equal(host.frames.some(f => f.type === "command"), false);
  for (const bad of [
    { ok: true, data: { message: marker } },
    { ok: true, data: { ...result(req, {}), error: marker } },
    { ok: true, data: result(req, {}) },
    { ok: false, error: marker, code: "bad_args" },
    { ok: false, code: marker },
  ]) {
    const frame = request("queue_get", { id: "rq_0123456789ab" });
    const pending = call(frame);
    const wire = await receive(frame);
    if (bad.ok) reply(wire, bad.data);
    else host.send({ ...bad, type: "command_result", id: wire.id, room });
    const ack = await pending;
    assert.equal(ack.code, bad.code === "bad_args" ? "bad_args" : "invalid_response");
    assert.equal(ack.data, undefined);
  }
  assert.ok(!JSON.stringify(viewer.frames).includes(marker));
  assert.ok(!JSON.stringify([...relay.rooms.dedupe.values()].map(entry => entry.result)).includes(marker));
});

test("a pending first snapshot carries its room key, and confirmed empty rooms need no additional resend", async t => {
  const { host, viewer, relay, pointer } = await setup(t, true, {
    persistTranscripts: false, resendSnapshotWaitMs: 40, snapshotCacheTtlMs: 1,
  });
  viewer.send({ type: "subscribe", room });
  await host.type("resend_snapshot");
  const pending = await viewer.type("snapshot");
  assert.equal(pending.snapshotPending, true);
  assert.equal(pending.enc, 1);
  assert.deepEqual(pending.keyInfo, pointer);
  host.send({ type: "snapshot", room, enc: 1, messages: [] });
  const confirmed = await viewer.type("snapshot");
  assert.equal(confirmed.snapshotPending, undefined);
  assert.deepEqual(confirmed.keyInfo, pointer);
  viewer.send({ type: "unsubscribe", room });
  await keyBarrier(viewer);
  relay.rooms.invalidate(room);
  viewer.send({ type: "subscribe", room });
  const again = await viewer.type("snapshot");
  assert.equal(again.snapshotPending, undefined);
  assert.deepEqual(again.keyInfo, pointer);
  assert.equal(host.frames.filter(f => f.type === "resend_snapshot").length, 1);
});

test("live and late subscribers get only the sealed queue and status, while a cancel still has a delivery receipt", async t => {
  const { host, viewer, relay, seal, open, call, reply } = await setup(t);
  const marker = random(30);
  viewer.send({ type: "subscribe", room });
  await viewer.type("snapshot");
  const queueId = "rq_" + random(6);
  const cid = random(8);
  const rev = 17;
  const body = { type: "remote_queue_state", room, rev, items: [{ id: queueId, cid, text: marker }] };
  const queue = { type: body.type, rev, enc: 1, ct: seal(body) };
  const inner = { type: "ext_status", room, statuses: { task: marker }, title: marker };
  const status = { type: "ext_status", statuses: {}, widgets: [], textEnc: { enc: 1, ct: seal(inner) },
    tap: { state: "ok" }, at: 5 };
  const send = event => host.send({ type: "event", room, event });
  const next = type => viewer.type("room_event", f => f.room === room && f.event.type === type).then(f => f.event);
  send(queue);
  send({ ...status, title: marker, working: { message: marker } });
  for (const replay of [false, true]) {
    if (replay) {
      viewer.send({ type: "unsubscribe", room });
      viewer.send({ type: "subscribe", room });
      await viewer.type("snapshot");
    }
    const delivered = await next("remote_queue_state");
    assert.equal(delivered.items, undefined);
    assert.equal(delivered.rev, rev);
    assert.deepEqual(open(delivered.ct), body);
    const exposed = await next("ext_status");
    assert.deepEqual(open(exposed.textEnc.ct), inner);
    assert.equal(exposed.title, undefined);
    assert.equal(exposed.working, undefined);
  }
  const bad = [
    { ...queue, items: body.items }, { ...queue, ct: "a".repeat(limits.sealedQueueCtMax + 4) },
    { type: "ext_status", statuses: { task: marker }, widgets: [] },
    { type: "message_end", message: { role: "user", h: random(32), ct: seal(body), enc: 1, content: marker } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: marker } },
    { type: "tool_execution_start", toolCallId: "a", args: { text: marker } },
    { type: "tool_execution_end", toolCallId: "a", result: { content: [{ data: marker }] } },
    { type: "bash_execution_update", delta: marker },
  ];
  for (const event of bad) {
    send(event);
    assert.equal((await host.type("error", f => f.room === room)).code, "crypto_required");
  }
  assert.equal(relay.rooms.peek(room).remoteQueue.ct, queue.ct);
  const cancel = call({ type: "command", id: "cancel", command: "queue_cancel", room, args: { id: queueId }, ...address });
  const wire = await host.type("command", f => f.command === "queue_cancel");
  send({ type: "remote_message_canceled", cid, at: Date.now() });
  reply(wire, { ok: true, id: queueId, text: marker });
  assert.deepEqual((await cancel).data, { ok: true, id: queueId });
  assert.equal((await next("remote_message_canceled")).cid, cid);
  assert.equal(relay.rooms.peek(room).finalFrames.get(cid).disposition, "canceled");
  send({ type: "remote_message_failed", error: marker, text: marker, code: marker, cid: random(8) });
  assert.equal((await next("remote_message_failed")).code, "internal");
  assert.equal(JSON.stringify(viewer.frames).includes(marker), false);
  assert.equal(relay.store.info(room).msgCount, 0);
});
