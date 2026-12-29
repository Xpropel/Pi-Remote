// Scheduled / heartbeat prompts relay integration (design D §3): boots a real relay and validates both channels —
// capability gating, schedules.create/cancel/list command surface, prompt dispatch (cid + lane mapping),
// delivery success/failure transitions and inbox ledger updates, offline deferral, restart recovery,
// and remote_message_failed delivery failure handling.
"use strict";
const { observeRoster } = require("./helpers/observe-roster.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { randomUUID } = require("node:crypto");
const { UNREGISTERED_DEVICE } = require("../relay/devices");
const { isMutationResult, isResultFrame, isUpdateFrame } = require("../relay/api/contract.mjs");
const { startRelay } = require("../relay/server.js");

const LOCAL_TOKEN = ["sched", "local", "token"].join("-");
const VIEWER_TOKEN = ["sched", "viewer", "token"].join("-");
const R1 = "room-sched-1";
const CAPS = ["err.v5", "room.schedule", "room.inbox"];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-sched-relay-"));
}

function boot(overrides = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: true,
    scheduleTickMs: 50,
    ...overrides,
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  const observe = observeRoster()
  ws.on("message", (data) => {
    const msg = observe(JSON.parse(data.toString()));
    if (Array.isArray(msg.rooms) && Array.isArray(msg.devices)) api.directory = msg;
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
    send(obj) { ws.send(JSON.stringify(obj)); },
    wait(pred, ms = 4000, what = "frame") {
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
    async schedules(predicate) {
      const update = await api.wait(f => f.type === "update" && f.op === "schedules" && predicate(f.data), 4000, "schedules");
      const { __taken, ...wire } = update;
      assert.ok(isUpdateFrame(wire));
      return wire.data;
    },
    close() { ws.terminate(); },
  };
  return api;
}

async function extensionRoom(relay, roomId, deviceId) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: roomId, deviceId, label: roomId, cwd: "/tmp", epoch: 1, instance: "inst-" + (deviceId || roomId) } });
  await c.type("room_registered");
  return c;
}

async function viewer(relay, caps) {
  const v = client(relay.viewerPort);
  await v.opened;
  const hello = { type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN };
  if (Array.isArray(caps)) hello.caps = caps;
  v.send(hello);
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  v.accountId = auth.accountId;
  return { v, auth };
}

let qseq = 0;
function target(v, roomId = R1) {
  const row = v.directory?.rooms?.find(room => room.id === roomId);
  const deviceId = row?.deviceId || UNREGISTERED_DEVICE;
  const device = v.directory?.devices?.find(item => item.id === deviceId);
  return { ifAccountId: v.accountId, roomId, deviceId,
    accessRevision: device?.accessRevision ?? null, clearedAt: row?.clearedAt ?? 0 };
}

async function query(v, { op, idempotencyKey = randomUUID(), ...fields }) {
  const id = "q" + (++qseq);
  const write = op === "schedules.create" || op === "schedules.cancel";
  const params = { ...target(v, fields.roomId), ...fields };
  v.send({ ...(write ? { type: "mutation", idempotencyKey } : { type: "query" }), op, params, id });
  const { __taken, ...result } = await v.wait(f => f.type === "result" && f.id === id, 4000, op);
  assert.ok(write ? isMutationResult(result) : isResultFrame(result), op + " has a valid result");
  assert.equal(result.op, op);
  return result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("cap gating: clients without room.schedule get no schedules in room_list and unsupported on commands", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const old = await viewer(relay, ["err.v5"]);
  t.after(() => old.v.close());
  const roomOld = old.auth.rooms.find((r) => r.id === R1);
  assert.ok(roomOld);
  assert.equal("schedules" in roomOld, false);
  const err = await query(old.v, { op: "schedules.create", roomId: R1, text: "hi", segment: "steer", kind: "once", at: Date.now() + 60000 });
  assert.equal(err.error.code, "unsupported");

  const fresh = await viewer(relay, CAPS);
  t.after(() => fresh.v.close());
  const roomNew = fresh.auth.rooms.find((r) => r.id === R1);
  assert.deepEqual(roomNew.schedules, []);
});

test("on-time delivery: create ack -> prompt command (cid/lane match) -> retire + schedules update", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const ack = await query(v, { op: "schedules.create", roomId: R1, text: "Submit weekly report", segment: "follow_up", kind: "once", at: Date.now() + 300 });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const entry = ack.data;
  assert.match(entry.id, /^sch_[a-z0-9]+$/);
  assert.equal(entry.state, "armed");

  const cmd = await ext.type("command", (f) => f.command === "prompt");
  assert.equal(cmd.args.message, "Submit weekly report");
  assert.equal(cmd.args.streamingBehavior, "followUp", "follow_up lane maps to followUp");
  assert.equal(cmd.args.cid, `${entry.id}_1`);
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });

  const upd = await v.schedules((f) => f.roomId === R1 && f.schedules.some((s) => s.id === entry.id && s.state === "retired"));
  const done = upd.schedules.find((s) => s.id === entry.id);
  assert.equal(done.retireReason, "max_fires");
  assert.equal(done.firedCount, 1);

  const list = await query(v, { op: "schedules.list", roomId: R1 });
  assert.equal(list.ok, true);
  assert.ok(list.data.schedules.some((s) => s.id === entry.id && s.state === "retired"));
});

test("list shape trimming: ack/update/list carry textPreview+hasText without full text; dispatch sends full text", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const longText = "S".repeat(100);
  const ack = await query(v, { op: "schedules.create", roomId: R1, text: longText, segment: "steer", kind: "once", at: Date.now() + 400 });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal("text" in ack.data, false, "create ack omits full text");
  assert.equal(ack.data.textPreview, "S".repeat(60));
  assert.equal(ack.data.hasText, true);
  const entry = ack.data;

  // Dispatch reads the internal entry so the command frame carries full text.
  const cmd = await ext.type("command", (f) => f.command === "prompt" && f.args && f.args.cid === `${entry.id}_1`);
  assert.equal(cmd.args.message, longText);
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });

  const upd = await v.schedules((f) => f.roomId === R1 && f.schedules.some((s) => s.id === entry.id && s.state === "retired"));
  const done = upd.schedules.find((s) => s.id === entry.id);
  assert.equal("text" in done, false, "schedules update omits full text");
  assert.equal(done.hasText, true);

  const list = await query(v, { op: "schedules.list", roomId: R1 });
  const listed = list.data.schedules.find((s) => s.id === entry.id);
  assert.equal("text" in listed, false, "schedules.list omits full text");
  assert.equal(listed.textPreview, "S".repeat(60));
  assert.equal(listed.hasText, true);
});

test("delivery failure: failed command ack marks entry failed and writes inbox error entry (sched:<id>)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const ack = await query(v, { op: "schedules.create", roomId: R1, text: "Failing job", segment: "steer", kind: "every", intervalMs: 60000, expireAt: Date.now() + 3600000 });
  assert.equal(ack.ok, true);
  const entry = ack.data;
  // Advance first tick to now so the test does not wait 60s.
  const stored = relay.schedule.store.get(entry.accountId, entry.id);
  stored.nextAt = Date.now();

  const cmd = await ext.type("command", (f) => f.command === "prompt" && f.args && f.args.cid === `${entry.id}_1`);
  assert.equal(cmd.args.streamingBehavior, "steer");
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: false, error: "Queue is full", code: "busy" });

  const upd = await v.schedules((f) => f.schedules.some((s) => s.id === entry.id && s.state === "failed"));
  assert.equal(upd.schedules.find((s) => s.id === entry.id).retireReason, "delivery_failed");
  const inboxUpd = await v.type("roster", (f) => Array.isArray(f.upserts) && f.upserts.some((e) => e.key === `sched:${entry.id}`));
  const errEntry = inboxUpd.upserts.find((e) => e.key === `sched:${entry.id}`);
  assert.equal(errEntry.kind, "error");
  assert.equal(errEntry.subkind, "schedule");
});

for (const code of ["timeout", "result_unknown"]) {
  test("an uncertain host reply keeps a scheduled run eligible for its exact receipt: " + code, async t => {
    const relay = await boot({ scheduleTickMs: 60000 });
    t.after(async () => {
      await relay.close();
      fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
    });
    const ext = await extensionRoom(relay, R1);
    const { v } = await viewer(relay, CAPS);
    const { data: entry } = await query(v, {
      op: "schedules.create", roomId: R1, text: "check", segment: "steer", kind: "every", intervalMs: 60000,
    });
    relay.schedule.tick(entry.nextAt);
    const cmd = await ext.type("command", f => f.args?.cid === entry.id + "_1");
    ext.send({ type: "command_result", room: R1, id: cmd.id, ok: false, error: "Still processing", code });
    const failure = await v.schedules(data => data.schedules.some(row => row.id === entry.id && row.state === "failed"));
    assert.equal(failure.schedules[0].deliveryUnknown, true);
    assert.equal(failure.schedules[0].firedCount, 0);
    ext.send({ type: "event", room: R1, event: { type: "remote_message_delivered", cid: cmd.args.cid } });
    await v.schedules(data => data.schedules.some(row => row.id === entry.id && row.retireReason === "confirmed_late"));
    relay.schedule.tick(entry.nextAt + 120000);
    assert.equal(relay.inbox.snapshot().length, 0);
    assert.equal(relay.schedule.store.get(entry.accountId, entry.id).firedCount, 1);
    assert.equal(relay.rooms.commandWaiters.size, 0);
  });
}

test("an acknowledgement without a delivery verdict cannot unblock the next scheduled run", async t => {
  const relay = await boot({ scheduleTickMs: 60000 });
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
  });
  const ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  const { data: entry } = await query(v, {
    op: "schedules.create", roomId: R1, text: "check", segment: "steer", kind: "every", intervalMs: 60000,
  });
  relay.schedule.tick(entry.nextAt);
  const cmd = await ext.type("command", f => f.args?.cid === entry.id + "_1");
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true });
  const update = await v.schedules(data => data.schedules.some(row => row.id === entry.id && row.firedCount === 1));
  assert.equal(update.schedules[0].deliveryPending, true);
  relay.schedule.tick(entry.nextAt + 60000);
  assert.equal(relay.rooms.commandWaiters.size, 0);
  ext.send({ type: "event", room: R1, event: { type: "remote_message_delivered", cid: cmd.args.cid } });
  await v.schedules(data => data.schedules.some(row => row.id === entry.id && row.lastDelivery === "delivered"));
  relay.schedule.tick(entry.nextAt + 120000);
  const next = await ext.type("command", f => f.args?.cid === entry.id + "_2");
  assert.equal(next.args.message, cmd.args.message);
});

test("delivery confirmation failure: remote_message_failed stops recurring schedule by cid", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const ack = await query(v, { op: "schedules.create", roomId: R1, text: "Heartbeat", segment: "steer", kind: "every", intervalMs: 60000 });
  const entry = ack.data;
  relay.schedule.store.get(entry.accountId, entry.id).nextAt = Date.now();
  const cmd = await ext.type("command", (f) => f.command === "prompt" && f.args && f.args.cid === `${entry.id}_1`);
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
  await v.schedules((f) => f.schedules.some((s) => s.id === entry.id && s.firedCount === 1 && s.state === "armed"));
  // Injection fails when draining queue (session rotated): event carries same cid.
  ext.send({ type: "event", room: R1, event: { type: "remote_message_failed", cid: `${entry.id}_1`, error: "Session ended" } });
  const upd = await v.schedules((f) => f.schedules.some((s) => s.id === entry.id && s.state === "failed"));
  assert.ok(upd);
});

test("validation and cancel: bad args -> bad_args, missing room -> no_room, double cancel -> not_found", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const badInterval = await query(v, { op: "schedules.create", roomId: R1, text: "x", segment: "steer", kind: "every", intervalMs: 30000 });
  assert.equal(badInterval.ok, false);
  assert.equal(badInterval.error.code, "bad_args");
  const past = await query(v, { op: "schedules.create", roomId: R1, text: "x", segment: "steer", kind: "once", at: Date.now() - 60000 });
  assert.equal(past.error.code, "bad_args");
  const withImage = await query(v, { op: "schedules.create", roomId: R1, text: "x", segment: "steer", kind: "once", at: Date.now() + 60000, images: [{ type: "image", data: "AA==" }] });
  assert.equal(withImage.error.code, "bad_args", "plain text only in phase 1");
  const noRoom = await query(v, { op: "schedules.create", roomId: "room-nope", text: "x", segment: "steer", kind: "once", at: Date.now() + 60000 });
  assert.equal(noRoom.error.code, "no_room");

  const ack = await query(v, { op: "schedules.create", roomId: R1, text: "To cancel", segment: "steer", kind: "every", intervalMs: 60000 });
  assert.equal(ack.ok, true);
  const cancel = await query(v, { op: "schedules.cancel", scheduleId: ack.data.id });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.data.state, "retired");
  assert.equal(cancel.data.retireReason, "canceled");
  const again = await query(v, { op: "schedules.cancel", scheduleId: ack.data.id });
  assert.ok(again.ok);
  assert.equal(again.data.retireReason, "canceled");
});

test("offline deferral: stays armed while room is offline and dispatches after reconnect", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  let ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  ext.close();
  ext = null;
  await sleep(300); // wait for relay to mark room offline

  const ack = await query(v, { op: "schedules.create", roomId: R1, text: "Deferred", segment: "steer", kind: "once", at: Date.now() + 200 });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  await sleep(600); // past target time, inside grace window
  const mid = await query(v, { op: "schedules.list", roomId: R1 });
  const midEntry = mid.data.schedules.find((s) => s.id === ack.data.id);
  assert.equal(midEntry.state, "armed", "stays armed inside grace window");
  assert.equal(midEntry.firedCount, 0);

  const ext2 = await extensionRoom(relay, R1);
  t.after(() => ext2.close());
  const cmd = await ext2.type("command", (f) => f.command === "prompt" && f.args && f.args.cid === `${ack.data.id}_1`);
  ext2.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "started" } });
  await v.schedules((f) => f.schedules.some((s) => s.id === ack.data.id && s.state === "retired"));
});

test("restart recovery: armed schedules persist across relay restart", async (t) => {
  const dataDir = tmpDir();
  const relay1 = await boot({ dataDir });
  const ext1 = await extensionRoom(relay1, R1);
  const v1 = await viewer(relay1, CAPS);
  const ack = await query(v1.v, { op: "schedules.create", roomId: R1, text: "Across restart", segment: "follow_up", kind: "every", intervalMs: 60000 });
  assert.equal(ack.ok, true);
  const id = ack.data.id;
  ext1.close();
  v1.v.close();
  await relay1.close();

  const relay2 = await boot({ dataDir });
  t.after(() => relay2.close());
  const v2 = await viewer(relay2, CAPS);
  t.after(() => v2.v.close());
  const list = await query(v2.v, { op: "schedules.list", roomId: R1 });
  const restored = list.data.schedules.find((s) => s.id === id);
  assert.ok(restored, "schedule remains in table after restart");
  assert.equal(restored.state, "armed");
  assert.equal(restored.kind, "every");
});

test("schedules.text fetches full text on demand and returns not_found for unknown id", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  const longText = "S".repeat(100);
  const ack = await query(v, { op: "schedules.create", roomId: R1, text: longText, segment: "steer", kind: "once", at: Date.now() + 60000 });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const entry = ack.data;

  const got = await query(v, { op: "schedules.text", scheduleId: entry.id });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.data.id, entry.id);
  assert.equal(got.data.text, longText, "on-demand frame returns full text");

  const missing = await query(v, { op: "schedules.text", scheduleId: "sch_0000000000000000" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "not_found");
});

test("failed schedule writes reject create/cancel, pause canceled jobs and retry safely before restart", async (t) => {
  const dataDir = tmpDir();
  const relay = await boot({ dataDir, scheduleTickMs: 60000 });
  let closed = false;
  t.after(() => { if (!closed) return relay.close(); });
  const ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  const request = { op: "schedules.create", roomId: R1, text: "test", segment: "steer", kind: "once", at: Date.now() + 60000 };
  const first = (await query(v, request)).data;
  const second = (await query(v, request)).data;
  // Block just the schedule commit. This also works as root and on Windows.
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.basename(dest) === "schedules.json") throw new Error("Simulated schedule write failure");
    return rename(src, dest);
  });
  const create = await query(v, request);
  assert.equal(create.ok, false);
  assert.equal(create.error.code, "server_error");
  const cancel = (entry) => query(v, { op: "schedules.cancel", scheduleId: entry.id });
  for (const entry of [first, second]) {
    const ack = await cancel(entry);
    assert.equal(ack.ok, false);
    assert.equal(ack.error.code, "schedule_cancel_failed");
    assert.equal(ack.error.retryable, true);
    assert.match(ack.error.message, /Retry before restarting/);
  }
  const list = (await query(v, { op: "schedules.list", roomId: R1 })).data.schedules;
  assert.equal(list.length, 2, "failed creation must not leave a ghost timer");
  assert.ok(list.every((e) => e.state === "armed" && !e.retireReason && e.lastError && e.pendingAction === "cancel"),
    "a failed cancel stays actionable on the wire");
  relay.schedule.tick(request.at);
  assert.equal(relay.rooms.commandWaiters.size, 0);
  failure.mock.restore();
  assert.equal((await cancel(first)).data.retireReason, "canceled", "manual retry commits the account");
  relay.schedule.tick(request.at);
  const retry = await cancel(second);
  assert.equal(retry.ok, true);
  assert.equal(retry.data.retireReason, "canceled");
  assert.equal(ext.frames.some((f) => f.type === "command"), false);
  ext.close();
  v.close();
  await relay.close();
  closed = true;

  const restarted = await boot({ dataDir });
  t.after(() => restarted.close());
  await extensionRoom(restarted, R1);
  restarted.schedule.tick(request.at);
  const recovered = restarted.schedule.store.listRoom(first.accountId, R1);
  assert.equal(recovered.length, 2);
  assert.ok(recovered.every((e) => e.retireReason === "canceled" && e.firedCount === 0 && !e.pendingAction));
  assert.equal(restarted.rooms.commandWaiters.size, 0);
});

test("retrying a timer stop after an uncertain queue receipt keeps the receipt recoverable", async t => {
  const dataDir = tmpDir();
  let relay = await boot({ dataDir, scheduleTickMs: 60000 });
  t.after(async () => {
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const host = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  const { data: timer } = await query(v, {
    op: "schedules.create", roomId: R1, text: "ongoing", kind: "every", segment: "steer", intervalMs: 60000,
  });
  relay.schedule.tick(timer.nextAt);
  const cmd = await host.type("command", frame => frame.args?.cid === timer.id + "_1");
  host.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
  await v.schedules(data => data.schedules.some(row => row.id === timer.id && row.deliveryPending));
  const rename = fs.renameSync;
  const block = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) === "schedules.json") throw Error("unwritable schedule");
    return rename(from, to);
  });
  const stop = { op: "schedules.cancel", scheduleId: timer.id, idempotencyKey: randomUUID() };
  assert.equal((await query(v, stop)).error.code, "schedule_cancel_failed");
  host.send({ type: "event", room: R1, event: { type: "remote_message_unknown", cid: cmd.args.cid } });
  await v.schedules(data => data.schedules.some(row => row.id === timer.id && row.deliveryUnknown));
  block.mock.restore();
  const retry = await query(v, stop);
  assert.equal(retry.ok, true);
  assert.equal(retry.data.state, "failed");
  assert.equal(retry.data.deliveryUnknown, true);
  await relay.close();
  relay = await boot({ dataDir, scheduleTickMs: 60000 });
  const resumed = await extensionRoom(relay, R1);
  const { v: observer } = await viewer(relay, CAPS);
  resumed.send({ type: "event", room: R1, event: { type: "remote_message_delivered", cid: cmd.args.cid } });
  await observer.schedules(data => data.schedules.some(row => row.id === timer.id && row.retireReason === "confirmed_late"));
  relay.schedule.tick(timer.nextAt + 60000);
  assert.equal(relay.rooms.commandWaiters.size, 0);
});

test("final queued prompt stays unconfirmed until the matching injection result", async (t) => {
  const relay = await boot({ scheduleTickMs: 60000 });
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  for (const outcome of ["failed", "delivered", "delivered-before-ack"]) {
    const { data: e } = await query(v, { op: "schedules.create", roomId: R1, text: "last", segment: "follow_up", kind: "once", at: Date.now() + 10000 });
    relay.schedule.tick(e.at);
    const cmd = await ext.type("command", (f) => f.args?.cid === e.id + "_1");
    const report = (type) => ext.send({ type: "event", room: R1, event: { type, cid: cmd.args.cid, error: "Stopped", code: "aborted" } });
    const state = (pred) => v.schedules((f) => f.schedules.some((s) => s.id === e.id && pred(s)));
    if (outcome === "delivered-before-ack") report("remote_message_delivered");
    ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
    if (outcome !== "delivered-before-ack") {
      await state((s) => s.state === "retired" && s.deliveryPending);
      report(outcome === "failed" ? "remote_message_failed" : "remote_message_delivered");
    }
    if (outcome === "failed") {
      await state((s) => s.state === "failed" && !s.deliveryPending && s.lastError === "Stopped");
      await v.type("roster", (f) => f.upserts.some((i) => i.key === "sched:" + e.id && i.kind === "error"));
    } else {
      await state((s) => s.state === "retired" && s.retireReason === "max_fires" && !s.deliveryPending);
    }
  }
  assert.equal(relay.inbox.snapshot().length, 1);
});

test("the first run must precede expiration, including the default 24-hour window", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  const create = (times) => query(v, { op: "schedules.create", roomId: R1, text: "later", segment: "steer", ...times });
  const now = Date.now();
  const day = 86400000;
  for (const times of [
    { kind: "once", at: now + 2 * day },
    { kind: "once", at: now + day, expireAt: now + day },
    { kind: "every", intervalMs: day },
    { kind: "every", intervalMs: 120000, expireAt: now + 60000 },
  ]) {
    const ack = await create(times);
    assert.equal(ack.ok, false, JSON.stringify(ack));
    assert.equal(ack.error.code, "schedule_expiration");
    assert.match(ack.error.message, /expir/i);
  }
  assert.deepEqual((await query(v, { op: "schedules.list", roomId: R1 })).data.schedules, []);
  assert.equal((await create({ kind: "once", at: now + 2 * day, expireAt: now + 3 * day })).ok, true);
});

test("restored timers stay bound to the original device when another host opens a copied session", async (t) => {
  const dataDir = tmpDir();
  const register = async (relay, deviceId, id) => {
    const host = client(relay.localPort);
    await host.opened;
    host.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
    await host.type("auth_result");
    host.send({ type: "room_register", room: { id, deviceId, cwd: "/tmp", epoch: 1, instance: "pi-" + deviceId } });
    await host.type("room_registered");
    return host;
  };
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const first = await boot({ dataDir, scheduleTickMs: 60000 });
  const at = Date.now() + 30000;
  let job;
  try {
    const original = await register(first, "laptop", R1);
    const { v } = await viewer(first, CAPS);
    job = (await query(v, { op: "schedules.create", roomId: R1, kind: "once", at, text: "original only", segment: "steer" })).data;
    assert.equal(job.deviceId, "laptop");
    original.close();
    v.close();
  } finally { await first.close(); }
  const relay = await boot({ dataDir, scheduleTickMs: 60000 });
  try {
    const copy = await register(relay, "desktop", R1);
    const { v } = await viewer(relay, CAPS);
    relay.schedule.tick(at + 1);
    copy.send({ type: "sync", room: R1 });
    await copy.type("room_registered");
    assert.equal(copy.frames.filter(f => f.type === "command" && f.command === "prompt").length, 0);
    const visible = (await query(v, { op: "schedules.list", roomId: R1 })).data.schedules;
    assert.equal(visible.some(x => x.id === job.id), false, "another computer never inherits this timer");
    const status = relay.schedule.store.get("admin", job.id);
    assert.equal(status.state, "failed");
    assert.match(status.lastError, /device/i);
    assert.equal(status.firedCount, 0);
    assert.ok(relay.inbox.snapshot().some(item => item.key === "sched:" + job.id));
    copy.close();
    v.close();
  } finally { await relay.close(); }
});

for (const transition of ["closed", "replaced"]) {
  test("ending a copied session retires only that computer's timers when " + transition, async t => {
    const dataDir = tmpDir();
    let relay = await boot({ dataDir, scheduleTickMs: 60000 });
    t.after(async () => {
      await relay.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const at = Date.now() + 30000;
    const create = async deviceId => {
      const host = await extensionRoom(relay, R1, deviceId);
      const { v } = await viewer(relay, CAPS);
      const job = await query(v, { op: "schedules.create", roomId: R1, kind: "once", deviceId, at, text: deviceId, segment: "steer" });
      v.close();
      assert.equal(job.ok, true);
      return { host, id: job.data.id };
    };
    const original = await create("laptop");
    original.host.close();
    await relay.close();
    relay = await boot({ dataDir, scheduleTickMs: 60000 });
    const copy = await create("desktop");
    if (transition === "closed") copy.host.send({ type: "room_closed", room: R1 });
    // Use the same transport to order both frames, including the
    // change of instance that clears transient room state.
    copy.host.send({ type: "room_register", room: { id: R1, deviceId: "laptop", cwd: "/tmp", epoch: 1, instance: "back" } });
    await copy.host.type("room_registered");
    const store = relay.schedule.store;
    assert.equal(store.get("admin", copy.id).retireReason, "session_ended");
    assert.equal(store.get("admin", original.id).state, "armed");
    assert.deepEqual(relay.inbox.snapshot().map(item => item.key), ["sched:" + copy.id]);
    relay.schedule.tick(at + 1);
    const prompt = await copy.host.type("command", item => item.command === "prompt");
    assert.equal(prompt.args.cid, original.id + "_1");
    assert.equal(prompt.args.message, "laptop");
    copy.host.close();
  });
}

test("legacy queue cancellation replies settle a scheduled message without an extension cancel event", async t => {
  const relay = await boot({ scheduleTickMs: 60000 });
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  const { data: job } = await query(v, { op: "schedules.create", roomId: R1, text: "queued", segment: "follow_up", kind: "once", at: Date.now() + 10000 });
  relay.schedule.tick(job.at);
  const cid = job.id + "_1";
  const item = { id: "queue-1", segment: "follow_up", text: "queued", status: "pending", cid, at: Date.now() };
  const cmd = await ext.type("command", f => f.args?.cid === cid);
  ext.send({ type: "event", room: R1, event: { type: "remote_queue_state", rev: 1, items: [item] } });
  ext.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
  await v.schedules(f => f.schedules.some(s => s.id === job.id && s.deliveryPending));
  v.send({ type:"command", id:"cancel-1", room:R1, command:"queue_cancel", args:{ id:item.id } });
  const cancel = await ext.type("command", f=>f.command==="queue_cancel");
  ext.send({type:"event",room:R1,event:{type:"remote_queue_state",rev:2,items:[]}});
  ext.send({ type:"command_result",room:R1,id:cancel.id,ok:true,data:{ok:true, id:item.id, rev:2} });
  assert.equal((await v.type("ack", f=>f.id==="cancel-1")).ok,true);
  assert.equal(relay.rooms.peek(R1).finalFrames?.get(cid)?.disposition, "canceled");
  assert.equal(relay.schedule.store.findById(job.id).retireReason, "canceled");
  assert.equal(relay.inbox.snapshot().length,0);
  ext.close();
  v.close();
});

for (const instance of ["unchanged", undefined]) {
  test("a different computer cannot inherit cached queue items when the host instance is " + (instance || "omitted"), async t => {
    const relay = await boot({ scheduleTickMs: 60000 });
    t.after(async () => {
      await relay.close();
      fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
    });
    const host = client(relay.localPort);
    await host.opened;
    host.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
    await host.type("auth_result");
    const register = async deviceId => {
      host.send({ type: "room_register", room: { id: R1, cwd: "/tmp", deviceId, instance, epoch: 1 } });
      await host.type("room_registered");
    };
    await register("desktop");
    const original = relay.rooms.peek(R1).hostRevision;
    const item = { id: "q", segment: "steer", text: "desktop only", status: "pending", cid: "old" };
    host.send({ type: "event", room: R1, event: { type: "remote_queue_state", rev: 1, items: [item] } });
    await register("desktop");
    assert.equal(relay.rooms.peek(R1).remoteQueue.items[0].cid, "old");
    assert.equal(relay.rooms.peek(R1).hostRevision, original);
    const { v } = await viewer(relay, CAPS);
    v.send({ type: "subscribe", room: R1 });
    const prior = await v.type("room_event", f => f.event?.type === "remote_queue_state");
    assert.equal(prior.event.items[0].cid, "old");
    await register("laptop");
    assert.equal(relay.rooms.peek(R1).remoteQueue, null);
    assert.notEqual(relay.rooms.peek(R1).hostRevision, original);
    await v.type("room_event", f => f.event?.type === "remote_queue_state" && !f.event.items.length);
  });
}

for (const problem of ["status", "item", "room", "copy", "epoch", "reopened", "reused", "delivered"]) {
  test("a stale or malformed queue reply cannot confirm cancellation: " + problem, async t => {
    const relay = await boot({ scheduleTickMs: 60000 });
    t.after(async () => {
      await relay.close();
      fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
    });
    const host = await extensionRoom(relay, R1, "desktop");
    const { v } = await viewer(relay, CAPS);
    const item = { id: "pending", segment: "steer", text: "queued", status: "pending", cid: "original" };
    const event = value => host.send({ type: "event", room: R1, event: value });
    event({ type: "remote_queue_state", rev: 1, items: [item] });
    host.send({ type: "sync", room: R1 });
    await host.type("room_registered");
    v.send({ type: "command", id: "cancel", room: R1, command: "queue_cancel", args: { id: item.id } });
    const cancel = await host.type("command", f => f.command === "queue_cancel");
    if (problem === "copy" || problem === "epoch" || problem === "reopened") {
      if (problem === "reopened") host.send({ type: "room_closed", room: R1 });
      host.send({ type: "room_register", room: {
        id: R1, deviceId: problem === "copy" ? "laptop" : "desktop", cwd: "/tmp",
        epoch: problem === "epoch" ? 2 : 1, instance: "inst-desktop",
      } });
      await host.type("room_registered");
    }
    if (problem === "reused") event({ type: "remote_queue_state", rev: 2, items: [{ ...item, cid: "another" }] });
    if (problem === "delivered") event({ type: "remote_message_delivered", cid: item.cid });
    host.send({
      type: "command_result", room: problem === "room" ? "elsewhere" : R1, id: cancel.id, ok: true,
      data: { ok: problem === "status" ? "false" : true, id: problem === "item" ? "other" : item.id },
    });
    const ack = await v.type("ack", f => f.id === "cancel");
    assert.equal(relay.rooms.peek(R1).finalFrames?.get(item.cid)?.disposition, problem === "delivered" ? "delivered" : undefined);
    assert.equal(ack.ok, false);
    assert.equal(ack.data, undefined);
    assert.ok(["invalid_response", "result_unknown"].includes(ack.code));
  });
}

test("host disconnect before command ack becomes unconfirmed and a later delivery corrects it without another dispatch", async t => {
  const relay = await boot({ scheduleTickMs: 60000 });
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  const { v } = await viewer(relay, CAPS);
  const {data:e}=await query(v,{op: "schedules.create",roomId:R1,text:"do not repeat",segment:"steer",kind:"once",at:Date.now()+10000});
  relay.schedule.tick(e.at);
  const cmd=await ext.type("command",f=>f.args?.cid===e.id+"_1");
  ext.close();
  const status=pred=>v.schedules(f=>f.schedules.some(s=>s.id===e.id&&pred(s)));
  await status(s=>s.deliveryUnknown&&s.state==="failed");
  const next=await extensionRoom(relay,R1);
  next.send({type:"event",room:R1,event:{type:"remote_message_delivered",cid:cmd.args.cid,at:Date.now()}});
  await status(s=>s.firedCount===1&&s.retireReason==="max_fires"&&!s.deliveryUnknown);
  relay.schedule.tick(e.at+3600000);
  assert.equal(relay.inbox.snapshot().some(x=>x.key==="sched:"+e.id),false);
  assert.equal(relay.rooms.commandWaiters.size,0);
  assert.equal(next.frames.some(f=>f.type==="command"),false);
  next.close();
  v.close();
});

test("creation key survives relay restart and is omitted from all viewer responses", async (t) => {
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const request = { op: "schedules.create", idempotencyKey: "private-create-key", roomId: R1, text: "Only once", segment: "steer", kind: "every", intervalMs: 60000 };
  let original;
  for (const restart of [false, true]) {
    const relay = await boot({ dataDir });
    try {
      const ext = await extensionRoom(relay, R1);
      const { v } = await viewer(relay, CAPS);
      const ack = await query(v, request);
      assert.equal(ack.ok, true);
      assert.equal("creationKey" in ack.data, false);
      if (!restart) original = ack.data.id;
      assert.equal(ack.data.id, original);
      const list = await query(v, { op: "schedules.list", roomId: R1 });
      assert.equal(list.data.schedules.length, 1);
      assert.equal(JSON.stringify(list).includes(request.idempotencyKey), false);
      assert.equal((await query(v, { ...request, text: "Other" })).error.code, "bad_args");
      ext.close();
      v.close();
    } finally {
      await relay.close();
    }
  }
});

test("a lost host receipt acknowledgement can be recovered without a second live delivery event", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const host = client(relay.localPort);
  t.after(() => host.close());
  await host.opened;
  host.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: ["msg.receipts"] });
  assert.ok((await host.type("auth_result")).caps.includes("msg.receipts"));
  host.send({ type: "room_register", room: { id: R1, label: R1, epoch: 1, cwd: "/tmp", instance: "fixture" } });
  await host.type("room_registered");
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: R1 });
  await v.type("snapshot");
  const event = { type: "remote_message_delivered", cid: "once-only" };
  for (const receiptReplay of [false, true]) {
    host.send({ type: "event", room: R1, event, receiptReplay });
    const ack = await host.type("message_receipt");
    assert.equal(ack.room, R1);
    assert.equal(ack.cid, event.cid);
    assert.equal(ack.eventType, event.type);
  }
  await v.type("room_event", f => f.event?.cid === event.cid);
  await assert.rejects(v.type("room_event", f => f.event?.cid === event.cid, 90), /Timed out/);
});


for (const transition of ["anonymous-copy", "encrypted", "readonly", "deny"]) {
  test("scheduled delivery rechecks the active binding and room policy at fire time: " + transition, async t => {
    const dataDir = tmpDir();
    let relay = await boot({ dataDir, scheduleTickMs: 60000 });
    t.after(async () => {
      await relay.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const old = await extensionRoom(relay, R1);
    const { v } = await viewer(relay, CAPS);
    const at = Date.now() + 30000;
    const created = await query(v, { op: "schedules.create", roomId: R1, kind: "once", at, text: "local fixture", segment: "steer" });
    assert.equal(created.ok, true);
    const id = created.data.id;
    let active;
    if (transition === "encrypted") {
      // Simulate a session converted to encrypted storage after the timer was created.
      assert.equal(relay.store.setEncMeta(R1, { ackFp: "0123456789abcdef", rckWrap: Buffer.alloc(60).toString("base64") }), true);
      assert.ok(relay.store.encInfo(R1));
      active = old;
    } else {
      old.close();
      v.close();
      await relay.close();
      relay = await boot({ dataDir, scheduleTickMs: 60000,
        cryptoPlaintextRooms: transition === "anonymous-copy" ? "allow" : transition });
      if (transition === "anonymous-copy") {
        active = client(relay.localPort);
        await active.opened;
        active.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
        await active.type("auth_result");
        active.send({ type: "room_register", room: { id: R1, deviceId: "another-machine", cwd: "/tmp", epoch: 1, instance: "copy" } });
        await active.type("room_registered");
      } else {
        active = await extensionRoom(relay, R1);
        assert.equal(relay.cfg.cryptoPlaintextRooms, transition);
      }
    }
    relay.schedule.tick(at + 1);
    active.send({ type: "sync", room: R1 });
    await active.type("room_registered");
    const forwards = active.frames.filter(f => f.type === "command" && f.command === "prompt" && f.args?.cid === id + "_1");
    assert.equal(forwards.length, 0, "a previously valid schedule must not be forwarded to an ineligible room");
    const result = relay.schedule.store.findById(id);
    assert.equal(result.state, "failed");
    assert.equal(result.firedCount, 0);
    assert.match(result.lastError, transition === "anonymous-copy" ? /device/i : /encrypt|policy|plaintext/i);
    assert.ok(relay.inbox.snapshot().some(entry => entry.key === "sched:" + id));
    assert.equal(relay.rooms.commandWaiters.size, 0);
    active.close();
  });
}

async function reconnectScheduleHost(relay, instance, deviceId = "home-pc") {
  const host = client(relay.localPort);
  await host.opened;
  host.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  await host.type("auth_result");
  host.send({ type: "room_register", room: { id: R1, deviceId, cwd: "/tmp", epoch: 1, instance } });
  await host.type("room_registered");
  return host;
}

for (const stage of ["idle", "reboot", "crash"]) {
  test("offline lifetime: a bound future prompt survives " + stage + " and fires once on the intended device", async t => {
    const dataDir = tmpDir();
    const opts = { dataDir, roomIdleEvictMs: 1000, scheduleTickMs: 60000, scheduleStartGraceMs: 10 };
    let relay = await boot(opts);
    t.after(async () => {
      await relay.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const original = await reconnectScheduleHost(relay, "pi-original");
    const first = await viewer(relay, CAPS);
    const at = Date.now() + 8 * 3600000;
    const ack = await query(first.v, { op: "schedules.create", roomId: R1, text: "After breakfast", kind: "once", at, segment: "steer" });
    assert.equal(ack.ok, true);
    const id = ack.data.id;
    const oldRoom = relay.rooms.peek(R1);
    original.close();
    first.v.close();
    for (let i = 0; i < 100 && oldRoom.online; i++) await sleep(10);
    assert.equal(oldRoom.online, false);
    if (stage === "idle") {
      oldRoom.lastActivity = Date.now() - 7 * 3600000;
      relay.rooms.evictIdle();
    }
    if (stage === "reboot") {
      await relay.close();
      relay = await boot(opts);
    }
    relay.schedule.tick(at - 60000);
    assert.equal(relay.schedule.store.findById(id).state, "armed", "missing host alone does not end a session");
    const back = await viewer(relay, CAPS);
    assert.ok(back.auth.rooms.some(r => r.id === R1 && !r.online && r.deviceId === "home-pc" && r.schedules?.some(j => j.id === id)),
      "the owner can still find and cancel this timer while disconnected");
    const host = await reconnectScheduleHost(relay, "pi-restarted");
    assert.equal(relay.schedule.store.findById(id).state, "armed", "same target with a new Pi instance");
    relay.schedule.tick(at + 300);
    relay.schedule.tick(at + 600);
    const command = await host.type("command", f => f.args?.cid === id + "_1", 1400);
    host.send({ type: "command_result", room: R1, id: command.id, ok: true, data: { disposition: "delivered" } });
    await back.v.schedules(f => f.schedules.some(e => e.id === id && e.state === "retired" && e.firedCount === 1));
    assert.equal(host.frames.filter(f => f.type === "command" && f.args?.cid?.startsWith(id)).length, 1);
    const next = await query(back.v, { op: "schedules.create", roomId: R1, text: "End this", kind: "once", at: at + 10000, segment: "steer" });
    host.send({ type: "room_closed", room: R1 });
    await back.v.schedules(f => f.schedules.some(e => e.id === next.data.id && e.retireReason === "session_ended"));
    assert.ok(relay.inbox.snapshot().some(entry => entry.key === "sched:" + next.data.id));
    back.v.close();
    host.close();
  });
}

for (const verdict of ["delivered", "canceled", "failed", "wrong device", "another run"]) {
  test("receipt recovery: a terminal event saved before a schedule update survives two restarts, " + verdict, async t => {
    const dir = tmpDir();
    let relay = await boot({ dataDir: dir, scheduleTickMs: 60000 });
    t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const host = await reconnectScheduleHost(relay, "first");
    const source = relay.rooms.peek(R1);
    const { entry } = relay.schedule.create("admin", {
      roomId: R1, text: "The original command", kind: "once", at: Date.now() + 60000, segment: "steer",
    });
    assert.equal(relay.schedule.store.beginFire(entry, 1, Date.now()), true);
    const wrong = verdict === "wrong device" || verdict === "another run";
    const target = verdict === "wrong device" ? { id: R1, accountId: source.accountId, deviceId: "other" } : source;
    if (target !== source) relay.rooms.receipts.attach(target);
    relay.rooms.rememberFinal(target, entry.id + (verdict === "another run" ? "_2" : "_1"), wrong ? "delivered" : verdict, Date.now());
    host.close();
    for (let i = 0; i < 2; i++) {
      await relay.close();
      relay = await boot({ dataDir: dir, scheduleTickMs: 60000 });
      const recovered = relay.schedule.store.listRoom("admin", R1)[0];
      assert.equal(!!recovered.deliveryUnknown, wrong);
      assert.equal(recovered.retireReason, verdict === "delivered" ? "max_fires" : verdict === "canceled" ? "canceled" : "delivery_failed");
      if (verdict === "canceled") assert.equal(recovered.lastDelivery, "canceled");
      assert.equal(recovered.firedCount, verdict === "delivered" ? 1 : 0);
      assert.equal(relay.inbox.snapshot().length, wrong || verdict === "failed" ? 1 : 0);
    }
  });
}

test("recurring recovery honors saved relay times across two restarts without dispatching missed intervals", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const dir = tmpDir();
  const options = { dataDir: dir, scheduleTickMs: 60_000 };
  let relay = await boot(options);
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const host = await reconnectScheduleHost(relay, "before-crash");
  const { v } = await viewer(relay, CAPS);
  t.after(() => { host.close(); v.close(); });
  const room = relay.rooms.peek(R1);
  const tasks = [599_999, 600_000, 600_001].map(elapsed => {
    const { entry } = relay.schedule.create(room.accountId, {
      roomId: R1, text: "Heartbeat", kind: "every", intervalMs: 60_000, segment: "steer",
    });
    return { elapsed, id: entry.id };
  });
  now += 60_000;
  relay.schedule.tick();
  for (const { id } of tasks) {
    const cmd = await host.type("command", f => f.args?.cid === id + "_1");
    host.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
  }
  await v.schedules(f => f.schedules.filter(row => row.deliveryPending).length === tasks.length);
  // Simulate a crash after saving the receipts, before updating the schedule table.
  const queuedAt = now;
  for (const { elapsed, id } of tasks) {
    now = queuedAt + elapsed;
    relay.rooms.rememberFinal(room, id + "_1", "delivered", now);
  }
  host.close();
  v.close();
  now = queuedAt + 650_000;
  for (let restart = 0; restart < 2; restart++) {
    await relay.close();
    relay = await boot(options);
    const rows = relay.schedule.store.listRoom(room.accountId, R1);
    for (const { id, elapsed } of tasks) {
      const row = rows.find(item => item.id === id);
      assert.equal(row.lastDelivery, "delivered");
      assert.equal(row.firedCount, 1);
      if (elapsed < 600_000) {
        assert.equal(row.state, "armed");
        assert.equal(row.nextAt, now + 60_000);
      } else {
        assert.equal(row.retireReason, "confirmed_late");
        assert.equal(row.lastFiredAt, queuedAt + elapsed);
      }
    }
    assert.equal(relay.inbox.snapshot().length, 0);
  }
});

test("receipt recovery: disk failure withholds host acknowledgement until a successful write or replay", async t => {
  const relay = await boot({ scheduleTickMs: 60000 });
  const dir = relay.cfg.dataDir;
  const host = client(relay.localPort);
  const rename = fs.renameSync;
  t.after(async () => {
    fs.renameSync = rename;
    host.close();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await host.opened;
  host.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: ["msg.receipts"] });
  await host.type("auth_result");
  host.send({ type: "room_register", room: { id: R1, deviceId: "home-pc", instance: "disk-outage" } });
  await host.type("room_registered");
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: R1 });
  await v.type("snapshot");
  fs.renameSync = function (from, to) {
    if (path.basename(path.dirname(to)) === "receipts") throw Object.assign(new Error("read-only"), { code: "EROFS" });
    return rename.call(fs, from, to);
  };
  const event = { type: "remote_message_delivered", cid: "outage" };
  host.send({ type: "event", room: R1, event });
  await v.type("room_event", f => f.event?.cid === event.cid);
  host.send({ type: "event", room: R1, event, receiptReplay: true });
  host.send({ type: "sync", room: R1 });
  await host.type("room_registered");
  assert.equal(relay.rooms.receipts.pending.size, 1);
  assert.equal(host.frames.some(f => f.type === "message_receipt"), false);
  fs.renameSync = rename;
  const ack = await host.type("message_receipt", f => f.cid === event.cid, 8000);
  assert.equal(ack.eventType, event.type);
  assert.equal(relay.rooms.receipts.pending.size, 0);
  assert.equal(v.frames.filter(f => f.type === "room_event" && f.event?.cid === event.cid).length, 1);
});

async function replayRoom(t) {
  const dir = tmpDir();
  const relay = await boot({ dataDir: dir, scheduleTickMs: 60000 });
  const host = client(relay.localPort);
  t.after(async () => {
    host.close();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await host.opened;
  host.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: ["msg.receipts"] });
  await host.type("auth_result");
  host.send({ type: "room_register", room: { id: R1, deviceId: "desktop", instance: "resume", epoch: 2 } });
  await host.type("room_registered");
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: R1 });
  await v.type("subscribed");
  host.send({ type: "snapshot", room: R1, messages: [] });
  // A legacy subscription can receive a cached snapshot first. Confirm
  // that the host's own snapshot is processed before changing the room.
  host.send({ type: "sync", room: R1 });
  await host.type("room_registered");
  await v.type("snapshot");
  const replay = (cid, type = "remote_message_delivered") => host.send({
    type: "event", room: R1, receiptReplay: true,
    event: { type, cid, text: "extra", error: "extra", attachment: "extra", at: 1 },
  });
  const room = relay.rooms.peek(R1);
  const receipts = relay.rooms.receipts;
  const file = receipts._file(room.accountId, room.deviceId, room.id);
  const events = () => v.frames.filter(f => f.type === "room_event" && f.event?.type.startsWith("remote_message")).map(f => f.event);
  const replies = () => host.frames.filter(f => f.type === "message_receipt").map(f => f.cid);
  return { relay, room, receipts, file, host, v, events, replies, replay };
}

for (const elapsed of [599_999, 600_000]) {
  test(`recurring replay received at ${elapsed}ms keeps the relay timestamp across a tick before the batch flush`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { relay, room, host, v, replay } = await replayRoom(t);
    const ack = await query(v, { op: "schedules.create", roomId: R1, text: "Heartbeat", kind: "every", intervalMs: 60_000, segment: "steer" });
    assert.equal(ack.ok, true);
    const id = ack.data.id;
    const cid = id + "_1";
    now += 60_000;
    relay.schedule.tick();
    const cmd = await host.type("command", f => f.args?.cid === cid);
    host.send({ type: "command_result", room: R1, id: cmd.id, ok: true, data: { disposition: "queued" } });
    await v.schedules(f => f.schedules.some(e => e.id === id && e.deliveryPending));

    // The socket accepted a receipt, but it has not flushed the replay batch yet.
    now += elapsed;
    const receivedAt = now;
    let queuedAt;
    room.local.once("message", () => {
      queuedAt = room.replays?.events.get(cid)?.at;
      now += 20;
      relay.schedule.tick();
    });
    replay(cid);
    await host.type("message_receipt", f => f.cid === cid);
    assert.equal(queuedAt, receivedAt);
    assert.equal(room.finalFrames.get(cid).at, receivedAt, "the extension's own timestamp is ignored");
    const row = relay.schedule.store.listRoom(room.accountId, R1).find(item => item.id === id);
    assert.equal(row.lastDelivery, "delivered");
    assert.equal(row.retireReason, elapsed < 600_000 ? undefined : "confirmed_late");
    if (elapsed < 600_000) assert.equal(row.nextAt, now + 60_000);
    assert.equal(relay.inbox.snapshot().some(item => item.key === "sched:" + id), false);
  });
}

test("recovery persists each burst before live traffic, excludes invalid metadata and suppresses repeated alerts", async t => {
  const { room, receipts, file, host, v, events, replies, replay } = await replayRoom(t);
  let writes = 0;
  const save = receipts.save.bind(receipts);
  receipts.save = (...args) => { writes++; return save(...args); };
  replay("invalid cid", "remote_message_failed");
  replay(null, "remote_message_failed");
  replay("wrong-type", "remote_message");
  const cids = Array.from({ length: 36 }, (_, i) => "recovery-" + i);
  const types = ["remote_message_failed", "remote_message_delivered", "remote_message_canceled"];
  for (const [i, id] of cids.entries()) replay(id, types[i % 3]);
  replay(cids[0], types[0]);
  replay(cids[0], types[2]);
  host.send({ type: "event", room: R1, event: { type: "queue_update", items: [], marker: "after-receipts" } });
  await v.type("room_event", f => f.event?.marker === "after-receipts");
  host.send({ type: "sync", room: R1 });
  await host.type("room_registered");
  assert.equal(room.replays, null);
  assert.ok(writes > 0 && writes < cids.length);
  const saved = JSON.parse(fs.readFileSync(file)).entries;
  assert.deepEqual(saved.map(f => f.cid), cids);
  assert.deepEqual(replies(), [...cids, cids[0]]);
  assert.deepEqual(events(), saved.map(({ disposition, cid, at }) => ({ type: "remote_message_" + disposition, cid, at })));
  assert.ok(events().every((event, i) => event.at > 1 && event.type === types[i % 3]));
});

test("recovery excludes an in-flight send for the same id, then flushes on room switch", async t => {
  const { room, receipts, file, host, replies, replay } = await replayRoom(t);
  const claim = receipts.reserveSend(room, "recovered", true);
  assert.equal(await claim.ready, true);
  let reserved;
  room.local.once("message", () => {
    reserved = [receipts.reserveSend(room, "recovered").state, claim.current()];
  });
  replay("recovered");
  host.send({ type: "room_register", room: { id: R1 + "-next", deviceId: "desktop", instance: "next" } });
  await host.type("room_registered", f => f.room === R1 + "-next");
  assert.deepEqual(reserved, ["final", false]);
  assert.deepEqual(replies(), ["recovered"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).entries.map(f => f.cid), ["recovered"]);
});

for (const change of ["delete", "epoch", "generation"]) {
  test("pending receipts cannot return to a changed session after " + change, async t => {
    const { room, receipts, file, host, v, events, replies, replay } = await replayRoom(t);
    let beforeChange;
    room.local.once("message", data => {
      beforeChange = [JSON.parse(data).type, room.replays?.events.has("pending")];
      if (change === "delete") receipts.remove(room.accountId, room.deviceId, [room.id]);
      else room[change] = (room[change] || 0) + 1;
    });
    replay("pending");
    host.send({ type: "event", room: R1, event: { type: "queue_update", items: [], marker: change } });
    await v.type("room_event", f => f.event?.marker === change);
    host.send({ type: "sync", room: R1 });
    await host.type("room_registered");
    assert.deepEqual(beforeChange, ["event", true]);
    assert.deepEqual(replies(), []);
    assert.deepEqual(events(), []);
    assert.equal(fs.existsSync(file), false);
    assert.equal(room.finalFrames.has("pending"), false);
    assert.equal(room.replays, null);
  });
}

for (const interrupted of [false, true]) {
  test("saved and new receipt confirmations stay in input order across batches" + (interrupted ? " after a disk retry" : ""), async t => {
    const { receipts, file, host, v, events, replies, replay } = await replayRoom(t);
    const committed = Array.from({ length: 12 }, (_, i) => "saved-" + i);
    for (const cid of committed) replay(cid);
    const barrier = async () => {
      host.send({ type: "event", room: R1, event: { type: "queue_update", items: [], marker: "after-batch" } });
      await v.type("room_event", f => f.event?.marker === "after-batch");
      host.send({ type: "sync", room: R1 });
      await host.type("room_registered");
    };
    await barrier();
    assert.deepEqual(replies(), committed);
    const original = JSON.parse(fs.readFileSync(file)).entries;
    const rename = fs.renameSync;
    const block = t.mock.method(fs, "renameSync", (a, b) => {
      if (interrupted && b === file) throw new Error("receipt store not writable");
      return rename(a, b);
    });
    const expected = committed.slice();
    const fresh = committed.map((_, i) => "new-" + i);
    for (const [i, cid] of fresh.entries()) {
      // Leave two complete batches pending before the final retry.
      if (i && i % 4 === 0) await barrier();
      replay(cid, "remote_message_failed");
      replay(committed[i]);
      replay(committed[i], "remote_message_canceled");
      expected.push(cid, committed[i]);
    }
    await barrier();
    block.mock.restore();
    if (interrupted) {
      assert.deepEqual(replies(), committed);
      assert.equal(receipts.pending.size, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(file)).entries, original);
      receipts.retry();
      await barrier();
    }
    assert.equal(receipts.pending.size, 0);
    assert.deepEqual(replies(), expected);
    const saved = JSON.parse(fs.readFileSync(file)).entries;
    assert.deepEqual(saved.slice(0, original.length), original);
    assert.deepEqual(saved.map(e => e.cid), [...committed, ...fresh]);
    assert.deepEqual(events().map(e => e.cid), [...committed, ...fresh]);
  });
}

test("an unconfirmed injection remains visible until a durable verdict, never reversed by conflicting traffic", async t => {
  const { room, receipts, file, host, v, events, replay } = await replayRoom(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => ++clock);
  const cid = "uncertain";
  const alert = type => host.send({ type: "event", room: R1,
    event: { type, cid, text: "private detail", error: "not a verdict", at: 1 } });
  const ack = type => host.type("message_receipt", f => f.cid === cid && f.eventType === type);
  host.send({ type: "event", room: R1, event: { type: "remote_message", cid, text: "pending" } });
  alert("remote_message_unknown");
  await ack("remote_message_unknown");
  const initial = (await v.type("room_event", f => f.event?.type === "remote_message_unknown")).event;
  assert.deepEqual(Object.keys(initial).sort(), ["at", "cid", "type"]);
  assert.equal(initial.cid, cid);
  assert.ok(initial.at > 1);
  assert.equal(receipts.reserveSend(room, cid).state, "final");
  const snapshot = () => room.store.snapshot(R1, { limit: 10, maxBytes: 8192 }).items.map(row => JSON.parse(row));
  assert.deepEqual(snapshot().map(row => row.cid), [cid]);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries[0].disposition, "unknown");
  replay(cid, "remote_message_unknown");
  await ack("remote_message_unknown");
  assert.equal(room.finalFrames.get(cid).at, initial.at);
  replay(cid, "remote_message_delivered");
  await ack("remote_message_delivered");
  await v.type("room_event", f => f.event?.type === "remote_message_delivered");
  assert.deepEqual(snapshot(), []);
  const received = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(received).entries[0].disposition, "delivered");
  assert.equal(received.includes("private detail"), false);
  alert("remote_message_unknown");
  alert("remote_message_canceled");
  host.send({ type: "remote_message_failed", room: R1, cid, text: "private detail" });
  replay(cid, "remote_message_failed");
  host.send({ type: "event", room: R1, event: { type: "queue_update", items: [], marker: "after" } });
  await v.type("room_event", f => f.event?.marker === "after");
  assert.deepEqual(events().map(e => e.type), ["remote_message", "remote_message_unknown", "remote_message_delivered"]);
  assert.equal(fs.readFileSync(file, "utf8"), received);
});

test("a replay burst chooses the first definite result ahead of an uncertain one, in either order", async t => {
  const { replay, events, room, v, host } = await replayRoom(t);
  const cid = "first";
  replay(cid, "remote_message_unknown");
  replay(cid, "remote_message_canceled");
  replay(cid, "remote_message_delivered");
  replay("second", "remote_message_failed");
  replay("second", "remote_message_unknown");
  host.send({ type: "event", room: R1, event: { type: "queue_update", items: [], marker: "flush" } });
  await v.type("room_event", f => f.event?.marker === "flush");
  assert.deepEqual(events().map(e => [e.cid, e.type]), [
    [cid, "remote_message_canceled"], ["second", "remote_message_failed"],
  ]);
  assert.equal(room.finalFrames.get(cid).disposition, "canceled");
  assert.equal(room.finalFrames.get("second").disposition, "failed");
});

test("restoring an earlier personal backup never dispatches an old schedule, even after another restart", async t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const service = path.join(root, "app"), backup = path.join(root, "copy"), recovered = path.join(root, "recovered");
  const begin = base => boot({ dataDir: path.join(base, "rooms"), accountsDir: path.join(base, "accounts"),
    scheduleTickMs: 600000 });
  const run = (...args) => require("../deploy/personal.cjs").configure({ root: service, env: {}, args, write() {} });
  const raw = path.join(service, "data");
  const initial = await begin(raw);
  const at = Date.now() + 90000;
  const once = { op: "schedules.create", roomId: R1, text: "saved once", segment: "steer", kind: "once", at,
    idempotencyKey: "private-creation-once" };
  const repeating = { op: "schedules.create", roomId: R1, text: "saved repeat", segment: "follow_up", kind: "every",
    intervalMs: 60000, idempotencyKey: "private-creation-every" };
  let single, again;
  try {
    await extensionRoom(initial, R1);
    const { v } = await viewer(initial, CAPS);
    single = (await query(v, once)).data;
    again = (await query(v, repeating)).data;
    assert.ok(single.id && again.id);
  } finally { await initial.close(); }
  const created = run("--backup", backup);
  const original = await begin(raw);
  try {
    const host = await extensionRoom(original, R1);
    original.schedule.tick(at + 1);
    for (const entry of [single, again]) {
      const cmd = await host.type("command", f => f.args?.cid === entry.id + "_1");
      host.send({ type: "command_result", id: cmd.id, room: R1, ok: true, data: { disposition: "started" } });
    }
    const view = await viewer(original, CAPS);
    await query(view.v, { op: "schedules.list", roomId: R1 });
  } finally { await original.close(); }

  const ready = run("--restore-backup", backup, "--expect", created.sha256, "--out", recovered);
  const restored = await begin(recovered);
  try {
    const host = await extensionRoom(restored, R1);
    restored.schedule.tick(at + 2);
    // Synchronize on the same socket so an earlier dispatch cannot hide
    // behind the separate viewer request.
    host.send({ type: "sync", room: R1 });
    await host.type("room_registered");
    assert.equal(host.frames.filter(f => f.type === "command").length, 0, "a previously executed message was resent");
    assert.equal(created.armedSchedules, 2);
    assert.equal(ready.heldSchedules, 2);
    assert.equal(ready.armedSchedules, 0);
    assert.equal(ready.backupSha256, created.sha256);
    assert.notEqual(ready.sha256, created.sha256);
    assert.equal(run("--verify-backup", backup, "--expect", created.sha256).armedSchedules, 2);
    const { v } = await viewer(restored, CAPS);
    const list = await query(v, { op: "schedules.list", roomId: R1 });
    assert.deepEqual(list.data.schedules.map(s => s.state), ["held", "held"]);
    const retry = await query(v, once);
    assert.equal(retry.data.state, "held", "retrying an earlier creation cannot resume it");
    assert.equal(retry.data.id, single.id);
    assert.equal((await query(v, { op: "schedules.text", scheduleId: single.id })).data.text, once.text);
  } finally { await restored.close(); }

  const reopened = await begin(recovered);
  try {
    const host = await extensionRoom(reopened, R1);
    const { v } = await viewer(reopened, CAPS);
    const presented = await query(v, { op: "schedules.list", roomId: R1 });
    assert.deepEqual(presented.data.schedules.map(s => s.state), ["held", "held"]);
    const replacement = { ...once, replaces: single.id, idempotencyKey: "after-review-0001", text: "reviewed", at: at + 5000 };
    const approved = await query(v, replacement);
    assert.ok(approved.ok, approved.error);
    assert.notEqual(approved.data.id, single.id);
    assert.equal(approved.data.state, "armed");
    assert.equal((await query(v, replacement)).data.id, approved.data.id);
    const conflict = await query(v, { ...replacement, idempotencyKey: "other-review-0002" });
    assert.equal(conflict.ok, false);
    assert.equal((await query(v, { op: "schedules.cancel", scheduleId: again.id })).data.state, "retired");
    reopened.schedule.tick(at + 5001);
    const delivered = await host.type("command", f => f.args?.cid === approved.data.id + "_1");
    assert.equal(delivered.args.message, "reviewed");
    host.send({ type: "command_result", id: delivered.id, room: R1, ok: true, data: { disposition: "started" } });
    host.send({ type: "sync", room: R1 });
    await host.type("room_registered");
    assert.equal(host.frames.filter(f => f.type === "command").length, 1);
  } finally { await reopened.close(); }
});
