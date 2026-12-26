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

async function liveRoom(t) {
  const ctx = await setup(t);
  const { relay, host, admin, pointer, seal, open } = ctx;
  const watch = async (name, subscribe = true) => {
    const client = await enrollReader(t, relay, admin, name);
    await reportKey(client, pointer.ackFp);
    if (subscribe) await join(client);
    return client;
  };
  const join = async (client, extras = {}) => {
    client.send({ type: "subscribe", room, ...extras });
    return client.type("snapshot", f => f.room === room);
  };
  const update = event => host.send({ type: "event", room, event });
  const envelope = (text, stopReason = "pending") => ({
    enc: 1, role: "assistant", h: random(32),
    ct: seal({ role: "assistant", timestamp: 1337, content: [{ type: "text", text }], stopReason }),
  });
  async function start() {
    host.send({ type: "state", room, busy: true });
    update({ type: "message_start", message: envelope("") });
    await keyBarrier(host);
  }
  function end(text) {
    update({ type: "message_end", message: envelope(text, "stop") });
  }
  const request = () => host.type("live_preview_request", f => f.room === room);
  const respond = (job, message, fields = {}) =>
    host.send({ type: "live_preview_result", requestId: job.requestId, room, ok: true, message, ...fields });
  const preview = client => client.type("room_event", f => f.event?.type === "live_preview");
  const count = client => client.frames.filter(f => f.event?.type === "live_preview").length;
  return { ...ctx, open, watch, join, update, envelope, start, end, request, respond, preview, count };
}

test("a single encrypted projection reaches only concurrent joiners, ordered before subsequent deltas", async t => {
  const { relay, host, viewer, watch, join, update, envelope, start, request, respond, preview, count, open, seal } = await liveRoom(t);
  await join(viewer);
  await start();
  const initial = random();
  update({ type: "message_update", assistantMessageEvent: { type: "text_delta", enc: 1, delta: seal(initial) } });
  const b = await watch("second");
  const pending = await request();
  assert.match(pending.requestId, /^[0-9a-f]{32}$/);
  const c = await watch("third");
  const d = await watch("fourth");
  d.send({ type: "unsubscribe" });
  await keyBarrier(d);
  const msg = envelope(initial);
  respond({ requestId: random() }, msg);
  update({ type: "live_preview", message: msg, resume: true });
  respond(pending, msg);
  respond(pending, msg);
  update({ type: "message_update", assistantMessageEvent: { type: "text_delta", enc: 1, delta: seal("after") } });
  for (const peer of [b, c]) {
    const caught = await preview(peer);
    const after = await peer.type("room_event", f => f.event?.type === "message_update");
    assert.ok(peer.frames.indexOf(caught) < peer.frames.indexOf(after));
    assert.equal(caught.event.resume, true);
    assert.deepEqual(caught.event.message, msg);
    assert.equal(open(caught.event.message.ct).content[0].text, initial);
    assert.equal(open(after.event.assistantMessageEvent.delta), "after");
    assert.equal(count(peer), 1);
    assert.equal(JSON.stringify(peer.frames).includes(initial), false);
  }
  await keyBarrier(viewer);
  await keyBarrier(d);
  assert.equal(count(viewer), 0);
  assert.equal(count(d), 0);
  assert.equal(host.frames.filter(f => f.type === "live_preview_request").length, 1);
  const record = relay.rooms.peek(room);
  assert.equal(record.livePull, null);
  assert.equal(record.assistantDraft, null);
  assert.equal(relay.store.info(room).msgCount, 0, "resume must not insert a message");
});

test("an encrypted delta subscriber resumes, but a late preview cannot replace a final or a different turn", async t => {
  const { host, viewer, join, start, end, request, respond, envelope, preview, count } = await liveRoom(t);
  const first = await join(viewer);
  viewer.send({ type: "unsubscribe" });
  await keyBarrier(viewer);
  await start();
  const snapshot = await join(viewer, { since: { rev: first.rev, seq: first.seq } });
  assert.equal(snapshot.delta, true);
  const job = await request();
  const msg = envelope("active");
  respond(job, msg, { partial: true });
  const got = await preview(viewer);
  assert.equal(got.event.partial, true);
  await join(viewer);
  const late = await request();
  end("done");
  respond(late, msg);
  await viewer.type("room_event", f => f.event?.type === "message_end");
  await start();
  respond(late, msg);
  await keyBarrier(host);
  await keyBarrier(viewer);
  assert.equal(count(viewer), 1);
});

test("room projection cannot be supplied by another socket or expose an oversized or mixed plaintext frame", async t => {
  const { host, relay, viewer, join, watch, start, request, respond, envelope, count, preview } = await liveRoom(t);
  const other = await watch("wrong", false);
  await start();
  for (const extra of [{ content: "private" }, { ct: "a".repeat(limits.livePreviewCtMax + 4) }, { role: "user" }]) {
    await join(viewer);
    const job = await request();
    respond(job, { ...envelope("active"), ...extra });
    await keyBarrier(host);
    assert.equal(relay.rooms.peek(room).livePull, null);
  }
  await join(viewer);
  const job = await request();
  other.send({ type: "live_preview_result", requestId: job.requestId, room, ok: true, message: envelope("wrong") });
  await keyBarrier(other);
  await keyBarrier(viewer);
  assert.equal(count(viewer), 0);
  const expected = envelope("active");
  respond(job, expected);
  assert.deepEqual((await preview(viewer)).event.message, expected);
  assert.equal(count(viewer), 1);
});

test("content search and export share a key on the exact two endpoints and never return stale or plaintext payloads", async t => {
  const { host, viewer, seal, open, key } = await setup(t, false);
  const { observation, publisher } = require("./helpers/catalog.cjs");
  host.send({ type: "device_register", device: {
    id: deviceId, sessionAccess: "all", name: "Studio", platform: "linux", projects: [roomInfo.cwd],
  } });
  const roster = await host.type("room_list", f => f.devices.some(d => d.id === deviceId && d.accessRevision));
  const { accessRevision } = roster.devices.find(d => d.id === deviceId);
  const row = observation({ id: room, cwd: roomInfo.cwd });
  await publisher({
    auth: host.frames.find(f => f.type === "auth_result"), send: frame => host.send(frame),
    next: filter => host.wait(filter),
  }, deviceId).publish([row], { full: true });
  async function query(op, params) {
    const id = random(8);
    viewer.send({ type: "query", id, op, params: { ...params, deviceId, accessRevision } });
    return viewer.type("result", f => f.id === id);
  }
  const marker = random(28);
  const binding = random();
  const lookup = { query: { enc: 1, ct: seal({ type: "search.query", deviceId, binding, text: marker }) } };
  const file = { sessionId: room, fileRevision: row.fileRevision, clearedAt: 0, binding, format: "jsonl" };
  const search = () => query("sessions.searchContent", lookup);
  const read = () => query("sessions.export", file);
  const fingerprint = crypto.hash("sha256", key).slice(0, 16);
  await reportKey(viewer, fingerprint);
  for (const ask of [search, read]) assert.equal((await ask()).error.code, "crypto_required");
  await reportKey(host, random(8));
  for (const ask of [search, read]) assert.equal((await ask()).error.code, "key_mismatch");
  assert.equal(host.frames.some(f => ["content_search", "session_file"].includes(f.type)), false);
  await reportKey(host, fingerprint);
  const address = { deviceId, sessionId: room, fileRevision: row.fileRevision, format: file.format };
  const answer = (job, data) => host.send({
    type: job.type === "content_search" ? "content_result" : "session_file_result",
    deviceId, requestId: job.requestId, ok: true, data,
  });
  const summary = { scannedFiles: 1, skippedFiles: 0, partialFiles: 0 };
  const metrics = { ...address, bytes: marker.length, chars: marker.length };
  const first = search();
  const job = await host.type("content_search");
  assert.equal(open(job.query.ct).text, marker);
  assert.deepEqual(job.files, [{ id: room, fileRevision: row.fileRevision, clearedAt: 0 }]);
  answer(job, { ...summary, results: [] });
  assert.equal((await first).error.code, "invalid_response");
  const second = read();
  answer(await host.type("session_file"), { ...metrics, text: marker });
  assert.equal((await second).error.code, "crypto_required");

  const text = { enc: 1, ct: seal({ type: "session.export", binding, ...address, text: marker }) };
  const results = { enc: 1, ct: seal({ type: "search.results", deviceId, binding, results: [] }) };
  for (const rotate of [false, true]) {
    const a = search(), b = read();
    const request = await host.type("content_search");
    const exportJob = await host.type("session_file");
    assert.equal(exportJob.binding, binding);
    if (rotate) {
      const fp = random(8);
      await reportKey(viewer, fp);
      await reportKey(host, fp);
    }
    answer(request, { ...summary, results });
    answer(exportJob, { ...metrics, text });
    if (rotate) {
      assert.equal((await a).error.code, "key_mismatch");
      assert.equal((await b).error.code, "key_mismatch");
    } else {
      assert.equal(open((await a).data.results.ct).binding, binding);
      assert.equal(open((await b).data.text.ct).text, marker);
    }
  }
  assert.equal(JSON.stringify(viewer.frames).includes(marker), false);
});

test("terminal receipts stay on the owning subscription and never leak a host exception or scrollback", async t => {
  const { host, viewer, relay, watch, join, call, reply, seal } = await liveRoom(t);
  const marker = random();
  const id = "sh_" + random(6);
  const first = random(), second = random();
  const cmd = (command, args, peer) => call({ id: random(), type: "command", command,
    args, room, dedupeKey: "no-terminal-cache", ...address }, peer);
  const next = name => host.type("command", f => f.command === name);
  const open = (peer = viewer) => cmd("shell_open", { cols: 80, rows: 30, enc: 1 }, peer);
  const opened = inputId => ({
    enc: 1, buffer: "", bufferEnc: seal({ type: "shell.buffer", room, shellId: id, inputId, seq: 7, data: marker }),
    pty: true, shellId: id, inputId, shell: "bash", cwd: "/work", cols: 80, rows: 30, reused: true, seq: 7,
  });
  const bytes = (inputId, seq) => ({ shellId: id, inputId, enc: 1, seq,
    ct: seal({ type: "shell.input", room, shellId: id, inputId, seq, data: marker }) });
  assert.equal((await open()).code, "room_offline");
  await join(viewer);
  const b = await watch("other-reader");
  const mixed = open();
  reply(await next("shell_open"), { ...opened(first), buffer: marker });
  assert.equal((await mixed).code, "invalid_response");
  const active = open();
  reply(await next("shell_open"), opened(first));
  assert.equal((await active).data.inputId, first);
  assert.equal((await cmd("shell_input", bytes(first, 1), b)).code, "session_switched");
  assert.equal((await cmd("shell_input", bytes(first, 2))).code, "session_switched");
  assert.equal((await cmd("shell_input", { ...bytes(first, 1), data: marker })).code, "crypto_required");
  assert.equal(host.frames.filter(f => f.command === "shell_input").length, 0);
  const good = cmd("shell_input", bytes(first, 1));
  reply(await next("shell_input"), { ok: true, shellId: id, inputId: first, seq: 1, extra: marker });
  assert.deepEqual((await good).data, { ok: true, shellId: id, inputId: first, seq: 1 });
  assert.equal((await cmd("shell_input", bytes(first, 1))).code, "session_switched");
  const pending = cmd("shell_input", bytes(first, 2));
  const delayed = await next("shell_input");
  const reattach = open();
  reply(await next("shell_open"), opened(second));
  assert.equal((await reattach).data.inputId, second);
  reply(delayed, { ok: true, shellId: id, inputId: first, seq: 2 });
  assert.equal((await pending).code, "session_switched");
  assert.equal((await cmd("shell_input", bytes(first, 3))).code, "session_switched");
  const closed = cmd("shell_input", bytes(second, 1));
  const sequence = await next("shell_input");
  host.send({ type: "command_result", id: sequence.id, room, ok: false, error: marker, code: "not_found" });
  assert.equal((await closed).code, "not_found");
  host.send({ type: "event", room, event: { type: "shell_output", enc: 1, seq: 8, shellId: id, ct: seal({}), data: marker } });
  assert.equal((await host.type("error", f => f.room === room)).code, "crypto_required");
  await keyBarrier(b);
  assert.equal(JSON.stringify(viewer.frames).includes(marker), false);
  assert.equal(JSON.stringify(b.frames).includes(marker), false);
  assert.equal(relay.rooms.dedupe.size, 0);
});

test("an encrypted history cannot be replaced by an unaligned tail, partial migration or late page of another branch", async t => {
  const { relay, host, pointer, seal } = await setup(t);
  const make = label => ({ enc: 1, h: random(32), role: "assistant", ct: seal({ label }) });
  const first = [make("first branch"), make("same tail on both branches")];
  const send = data => host.send({ type: "snapshot", room, enc: 1, ...data });
  const checkpoint = async () => {
    const requestId = random();
    host.send({ type: "sync", room, requestId });
    return host.type("room_registered", f => f.requestId === requestId);
  };
  const refused = async data => {
    send(data);
    const conflict = await host.type("error", f => f.room === room);
    assert.equal(conflict.code, "history_conflict");
  };
  send({ messages: first });
  const a = await checkpoint();
  assert.equal(a.msgCount, 2);
  await refused({ messages: [], truncated: true, dropped: 4 });
  await refused({ messages: [make("new")], truncated: true, dropped: 4 });
  send({ messages: first, truncated: true, dropped: 4, ...pointer,
    migration: { msgCount: first.length, lastHash: first.at(-1).h } });
  const migration = await host.type("migration_result");
  assert.equal(migration.ok, false);
  assert.equal(migration.reason, "history_incomplete");
  assert.equal((await checkpoint()).rev, a.rev);
  const second = [make("second branch"), first.at(-1)];
  send({ messages: second });
  const b = await checkpoint();
  assert.notEqual(a.rev, b.rev);
  for (const rev of [undefined, a.rev]) {
    await refused({ mode: "append", base: { count: 2, hash: a.lastHash, rev }, messages: [make("stale")] });
    assert.equal((await checkpoint()).msgCount, 2);
  }
  const next = make("continuation");
  send({ mode: "append", base: { count: 2, hash: b.lastHash, rev: b.rev }, messages: [next] });
  const c = await checkpoint();
  assert.equal(c.msgCount, 3);
  assert.equal(c.rev, b.rev);
  assert.equal(c.lastHash, next.h);
  assert.deepEqual(c.keyInfo, pointer);
  const snap = relay.store.snapshot(room, { limit: 10, maxBytes: 64 * 1024 });
  assert.deepEqual(snap.items.map(item => JSON.parse(item).h), [...second, next].map(m => m.h));
});
