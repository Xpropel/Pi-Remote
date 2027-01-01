"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const { AttachController } = require("../deploy/attach.cjs");
const { authenticated, connectCatalog, preview, receipt } = require("./helpers/attach-v5.cjs");

function fixture(t, policy = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-")));
  const agentDir = path.join(root, "pi");
  const cwd = path.join(root, "workspace");
  const folder = path.join(agentDir, "sessions", "--project--");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(cwd);
  const ctl = new AttachController({
    agentDir, env: { HOME: root, PI_CODING_AGENT_DIR: agentDir }, deviceId: "desktop", accountId: "admin",
    projects: [cwd], exitHome: root, attachFile: path.join(agentDir, "window.json"),
    writeOut() {}, exit() {}, status: false, launcher: "hidden",
  });
  t.after(() => {
    ctl.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const frames = [];
  const socket = connectCatalog(ctl, frames, policy);
  function save(id, body = id, dir = folder) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "123_" + id + ".jsonl");
    fs.writeFileSync(file, [
      { type: "session", version: 3, id, cwd },
      { type: "message", id: "q", parentId: null, message: { role: "user", content: "Question" } },
      { type: "message", id: "a", parentId: "q", message: { role: "assistant", content: body } },
    ].map(x => JSON.stringify(x)).join("\n") + "\n");
    return file;
  }
  return { ctl, socket, root, folder, cwd, save, frames };
}

async function waitFor(condition) {
  const deadline = performance.now() + 3000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("Expected catalog state was not observed");
    await turn();
  }
}

test("incomplete and incompatible auth results cannot register a device", t => {
  for (const invalid of [
    { proto: 4 }, { boot: undefined }, { boot: "invalid" }, { accountId: "other" }, { ok: "true" },
    { manifestBatch: null }, { manifestBatch: { ...authenticated().manifestBatch, generation: "bad" } },
    { manifestBatch: { ...authenticated().manifestBatch, pageBytes: -1 } },
  ]) {
    const { ctl, frames } = fixture(t);
    ctl.authed = false;
    ctl.handleMessage(authenticated(invalid));
    assert.equal(ctl.authed, false);
    assert.equal(ctl.closing, true);
    assert.equal(fs.existsSync(ctl.attachFile), false);
    assert.deepEqual(frames, []);
  }
});

test("an invalid workspace in one log cannot block the whole catalog or prove a removal", async t => {
  const { ctl, frames, save, cwd } = fixture(t);
  const healthy = save("healthy");
  const corrupt = () => {
    const file = save("damaged");
    const [, ...entries] = fs.readFileSync(file, "utf8").split("\n");
    const header = { type: "session", version: 3, id: "damaged", cwd: cwd + "\0invalid" };
    fs.writeFileSync(file, [JSON.stringify(header), ...entries].join("\n"));
  };
  corrupt();
  await ctl.publishLibrary();
  assert.equal(ctl.libraryIncomplete, true);
  assert.deepEqual(frames.flatMap(frame => frame.sessions.map(row => row.id)), ["healthy"]);
  assert.ok(frames.every(frame => frame.truncated && !frame.removed));
  assert.equal(ctl.publishedSessions.size, 1);
  save("damaged");
  await ctl.rescanOnce();
  assert.equal(ctl.libraryIncomplete, false);
  assert.equal(ctl.publishedSessions.size, 2);
  const known = ctl.publishedSessions.get("damaged");
  corrupt();
  fs.unlinkSync(healthy);
  frames.length = 0;
  await ctl.publishLibrary();
  assert.equal(ctl.libraryIncomplete, true);
  assert.equal(ctl.publishedSessions.get("damaged"), known);
  assert.ok(ctl.uncertainSessions.has("damaged"));
  assert.ok(ctl.publishedSessions.has("healthy"));
  assert.ok(frames.every(frame => !frame.removed && frame.truncated));
  await preview(ctl, "damaged", "unavailable");
  assert.equal(frames.at(-1).code, "session_switched");
});

test("a single page, a live edit and a removal become visible only at their own receipt", async t => {
  const { ctl, frames, save, socket } = fixture(t);
  const file = save("live");
  ctl.onlineRooms = [{ id: "live", online: true }];
  socket.acknowledge = false;
  const initial = ctl.publishLibrary();
  await waitFor(() => frames.length);
  const first = frames[0];
  assert.deepEqual(first.batch, { id: first.batch.id, index: 0, count: 1, total: 1 });
  assert.equal(first.sequence, 1);
  assert.equal(first.sessions[0].active, true);
  assert.ok(!ctl.publishedSessions.size);
  for (const extra of [{ deviceId: "other" }, { batchId: "0".repeat(32) }, { generation: "0".repeat(32) },
    { sequence: 2 }, { ok: "true" }]) ctl.handleMessage(receipt(first, extra));
  await turn();
  assert.ok(!ctl.publishedSessions.size);
  assert.equal(ctl.librarySequence, 1);
  ctl.handleMessage(receipt(first));
  await initial;
  assert.equal(ctl.publishedSessions.get("live").row.fileRevision, first.sessions[0].fileRevision);

  save("live", "Revised answer");
  const edit = ctl.rescanOnce();
  await waitFor(() => frames.length === 2);
  assert.equal(frames[1].sequence, 2);
  assert.equal(frames[1].full, false);
  assert.notEqual(frames[1].sessions[0].fileRevision, first.sessions[0].fileRevision);
  ctl.handleMessage(receipt(first));
  assert.equal(ctl.publishedSessions.get("live").row.fileRevision, first.sessions[0].fileRevision);
  ctl.handleMessage(receipt(frames[1]));
  await edit;
  fs.unlinkSync(file);
  await ctl.rescanOnce();
  assert.equal(frames.length, 2, "an active room retains its metadata");
  ctl.onlineRooms = [];
  const removal = ctl.rescanOnce();
  await waitFor(() => frames.length === 3);
  assert.equal(frames[2].sequence, 3);
  assert.equal(frames[2].batch.total, 0);
  assert.deepEqual(frames[2].sessions, []);
  assert.deepEqual(frames[2].removed, ["live"]);
  assert.equal(ctl.publishedSessions.size, 1);
  ctl.handleMessage(receipt(frames[2]));
  await removal;
  assert.equal(ctl.publishedSessions.size, 0);
  assert.equal(ctl.librarySequence, 4);
});

test("a rejected upload observes current files again using the outstanding sequence and a new ID", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctl, save, socket, frames } = fixture(t);
  const stale = save("obsolete");
  socket.acknowledge = false;
  const first = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  ctl.handleMessage(receipt(frames[0], { ok: false, code: "busy", retryAfterMs: 1500 }));
  await first;
  assert.equal(ctl.publishedSessions.size, 0);
  fs.unlinkSync(stale);
  save("current");
  socket.acknowledge = true;
  t.mock.timers.tick(1499);
  assert.equal(frames.length, 1);
  t.mock.timers.tick(1);
  await waitFor(() => !ctl.libraryScan && frames.length === 2);
  assert.equal(frames[1].sequence, frames[0].sequence);
  assert.notEqual(frames[1].batch.id, frames[0].batch.id);
  assert.deepEqual(frames[1].sessions.map(row => row.id), ["current"]);
  assert.deepEqual([...ctl.publishedSessions.keys()], ["current"]);
  assert.equal(ctl.librarySequence, 2);
  assert.equal(ctl.libraryRetryDelay, 0);
});

test("a missing receipt retries the exact final part once and an expired socket cannot commit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctl, socket, frames, save } = fixture(t, { pageBytes: 1800 });
  for (let i = 0; i < 26; i++) save("id-" + i);
  socket.acknowledge = false;
  const upload = ctl.publishLibrary();
  await waitFor(() => frames.length > 1 && frames.length === frames[0].batch.count);
  const last = frames.at(-1);
  t.mock.timers.tick(5000);
  assert.equal(frames.length, last.batch.count + 1);
  assert.deepEqual(frames.at(-1), last);
  assert.equal(ctl.publishedSessions.size, 0);
  ctl.handleMessage(receipt(last));
  await upload;
  assert.equal(ctl.publishedSessions.size, 26);
  const count = frames.length;
  save("unconfirmed");
  const edit = ctl.rescanOnce();
  await waitFor(() => frames.length > count);
  const pending = frames.at(-1);
  t.mock.timers.tick(5000);
  t.mock.timers.tick(5000);
  await edit;
  assert.equal(ctl.authed, false);
  assert.equal(ctl.pendingLibraryAck, null);
  assert.equal(ctl.publishedSessions.has("unconfirmed"), false);
  connectCatalog(ctl, frames);
  ctl.handleMessage(receipt(pending));
  assert.equal(ctl.librarySequence, 1);
  await ctl.publishLibrary();
  assert.notEqual(frames.at(-1).generation, pending.generation);
  assert.equal(ctl.publishedSessions.has("unconfirmed"), true);
});

test("a concurrent write and restoration in a different directory survive a delayed receipt", async t => {
  const { ctl, frames, save, socket, folder } = fixture(t);
  const original = save("returned");
  save("live", "Old");
  await ctl.publishLibrary();
  fs.unlinkSync(original);
  save("live", "First update");
  socket.acknowledge = false;
  const upload = ctl.publishLibrary();
  await waitFor(() => frames.length === 2);
  const pending = frames.at(-1);
  assert.equal(pending.coverage, "listed");
  const moved = save("returned", "Moved", path.join(path.dirname(folder), "--other--"));
  save("live", "Later update");
  for (let i = 0; i < 100; i++) {
    ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: "live" });
  }
  socket.acknowledge = true;
  ctl.handleMessage(receipt(pending));
  await upload;
  await waitFor(() => !ctl.libraryScan && ctl.publishedSessions.get("returned")?.file === moved);
  assert.equal(frames.length, 3);
  assert.ok(!frames.some(frame => frame.removed));
  await preview(ctl, "live");
  assert.equal(frames.at(-1).session.messages.at(-1).text, "Later update");
});

test("over-budget observations make independent page commits and never drop a verified restoration", async t => {
  const { ctl, frames, save } = fixture(t, { pageBytes: 1800, maxParts: 2 });
  const original = save("restored");
  await ctl.publishLibrary();
  fs.unlinkSync(original);
  await ctl.rescanOnce();
  const end = frames.length;
  for (let i = 0; i < 48; i++) save("id-" + i);
  save("restored", "Rediscovered");
  await ctl.publishLibrary();
  const pages = frames.slice(end);
  assert.ok(pages.length > 2);
  const ids = pages.flatMap(frame => frame.sessions.map(s => s.id));
  assert.equal(new Set(ids).size, 49);
  assert.equal(ids.length, 49);
  for (const [i, frame] of pages.entries()) {
    assert.ok(frame.full && frame.truncated && !frame.removed);
    assert.equal(frame.batch.count, 1);
    assert.equal(frame.batch.total, frame.sessions.length);
    assert.equal(frame.sequence, i + end + 1);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 1800);
  }
  assert.equal(ctl.publishedSessions.size, 49);
  await preview(ctl, "restored");
  assert.equal(frames.at(-1).session.messages.at(-1).text, "Rediscovered");
});

test("a paired computer awaiting its content key sends no plaintext excerpt or preview", async t => {
  const { ctl, frames, save } = fixture(t);
  ctl.deviceKeys = {};
  save("locked", "private answer");
  await ctl.publishLibrary();
  const before = frames[0].sessions[0];
  assert.equal(before.firstMessage, null);
  await preview(ctl, "locked");
  assert.equal(frames.at(-1).code, "crypto_required");
  assert.equal(frames.at(-1).fileRevision, before.fileRevision);
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  await ctl.rescanOnce();
  const restored = frames.at(-1).sessions[0];
  assert.notEqual(restored.fileRevision, before.fileRevision);
  assert.equal(restored.firstMessageEnc.enc, 1);
  await preview(ctl, "locked");
  assert.equal(frames.at(-1).session.enc, 1);
  assert.equal(frames.at(-1).fileRevision, restored.fileRevision);
  assert.ok(!JSON.stringify(frames).includes("private answer"));
  assert.ok(!JSON.stringify(frames).includes("Question"));
});

test("a first unlock during confirmation discards the locked rows and starts a fresh full observation", async t => {
  const { ctl, socket, frames, save } = fixture(t);
  ctl.deviceKeys = {};
  socket.acknowledge = false;
  save("waiting");
  const initial = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  const before = frames[0].sessions[0];
  assert.equal(before.firstMessage, null);
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  save("arrived");
  socket.acknowledge = true;
  ctl.handleMessage(receipt(frames[0]));
  await initial;
  assert.ok(ctl.ws === socket);
  assert.equal(ctl.catalogBaseline, null);
  assert.equal(ctl.publishedSessions.size, 0);
  // A repeat of the old receipt must not consume another sequence.
  ctl.handleMessage(receipt(frames[0]));
  await waitFor(() => settled(ctl));
  assert.equal(frames.length, 2);
  const next = frames[1];
  assert.equal(next.full, true);
  assert.equal(next.sequence, frames[0].sequence + 1);
  assert.equal(next.generation, frames[0].generation);
  assert.deepEqual(next.sessions.map(s => s.id).sort(), ["arrived", "waiting"]);
  assert.ok(next.sessions.every(s => s.firstMessage === null && s.firstMessageEnc?.enc === 1));
  assert.notEqual(ctl.publishedSessions.get("waiting").row.fileRevision, before.fileRevision);
  assert.ok(!JSON.stringify(frames).includes("Question"));
});

test("incomplete receipts, scope changes, lost access and updates to nonempty sealed listings still require a new connection", async t => {
  const cases = [
    { change: "scope" }, { change: "loss", active: true }, { change: "rotation", active: true },
    { change: "partial" }, { change: "rejected" },
    { change: "scope", active: true, empty: true }, { change: "loss", active: true, empty: true },
    { change: "rejected", active: true, empty: true },
  ];
  for (const { change, active, empty } of cases) {
    const { ctl, socket, frames, save } = fixture(t, change === "partial" ? { maxRows: 1 } : {});
    ctl.deviceKeys = {};
    socket.acknowledge = false;
    if (active) ctl.archiveAckKey = () => Buffer.alloc(32, 7);
    if (!empty) {
      save("first");
      save("second");
    }
    const initial = ctl.publishLibrary();
    await waitFor(() => frames.length === 1);
    assert.equal(frames[0].truncated, change === "partial");
    if (change === "scope") ctl.projects = [];
    ctl.archiveAckKey = () => change === "loss" ? null : Buffer.alloc(32, 8);
    ctl.handleMessage(receipt(frames[0], change === "rejected" ? { ok: false, code: "busy" } : {}));
    await initial;
    assert.equal(ctl.authed, false, empty ? `empty ${change}` : change);
    assert.equal(ctl.ws, null);
    assert.equal(ctl.publishedSessions.size, 0);
    assert.equal(ctl.catalogBaseline, null);
    assert.equal(frames.length, 1);
    ctl.shutdown();
  }
});

test("an empty replacement with pending removals cannot reuse the connection after a device update", async t => {
  const { ctl, socket, frames, save } = fixture(t);
  ctl.deviceKeys = {};
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  const file = save("previous");
  await ctl.publishLibrary();
  assert.ok(ctl.publishedSessions.has("previous"));
  socket.acknowledge = false;
  fs.unlinkSync(file);
  const replacement = ctl.publishLibrary();
  await waitFor(() => frames.length === 2);
  assert.deepEqual(frames[1].sessions, []);
  assert.equal(ctl.libraryScan.hasMissing, true);
  ctl.archiveAckKey = () => Buffer.alloc(32, 8);
  ctl.handleMessage(receipt(frames[1]));
  await replacement;
  assert.equal(ctl.ws, null);
  assert.equal(ctl.catalogBaseline, null);
  assert.equal(frames.length, 2);
});

test("an activation rescan explicitly retires a removed project file from the committed locked listing", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, socket, frames, save, folder, cwd } = fixture(t);
  ctl.deviceKeys = {};
  ctl.sessionAccess = "projects";
  const root = path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform));
  const removed = save("gone", "secret-body-marker", root);
  const survivor = save("kept", "secret-body-marker", root);
  socket.acknowledge = false;
  const initial = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  assert.equal(frames[0].coverage, "listed");
  assert.equal(frames[0].sessions.length, 2);
  fs.unlinkSync(removed);
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  socket.acknowledge = true;
  ctl.handleMessage(receipt(frames[0]));
  await initial;
  await waitFor(() => settled(ctl));
  assert.ok(ctl.ws === socket);
  assert.equal(ctl.publishedSessions.get("kept").file, survivor);
  assert.equal(ctl.publishedSessions.has("gone"), false);
  assert.deepEqual(frames.flatMap(frame => frame.removed ?? []), ["gone"]);
  assert.equal(ctl.lockedListing, null);
  assert.ok(!JSON.stringify(frames).includes("secret-body-marker"));
});

test("locked metadata cannot serve previews or retire a session restored under a different filename", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, socket, frames, save, folder, cwd } = fixture(t);
  ctl.deviceKeys = {};
  ctl.sessionAccess = "projects";
  const root = path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform));
  const file = save("returning", "previous answer", root);
  socket.acknowledge = false;
  const initial = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  const first = frames[0];
  fs.unlinkSync(file);
  ctl.onlineRooms = [{ id: "returning" }];
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  socket.acknowledge = true;
  ctl.handleMessage(receipt(first));
  await initial;
  await waitFor(() => settled(ctl));
  assert.ok(ctl.lockedListing?.has("returning"));
  assert.equal(ctl.publishedSessions.size, 0);
  await preview(ctl, "returning", "previous", first.sessions[0].fileRevision);
  assert.equal(frames.at(-1).code, "not_found");
  ctl.onlineRooms = [];
  const restored = path.join(root, "987_returning.jsonl");
  fs.renameSync(save("returning", "new answer", root), restored);
  await ctl.rescanOnce();
  assert.equal(ctl.publishedSessions.get("returning").file, restored);
  assert.equal(ctl.lockedListing, null);
  assert.ok(!frames.some(frame => frame.removed));
  await preview(ctl, "returning", "current");
  assert.equal(frames.at(-1).session.enc, 1);
  assert.ok(!JSON.stringify(frames).includes("answer"));
});

test("a grant during local indexing rechecks the entire committed catalog without consuming its sequence twice", async t => {
  const catalog = require("../deploy/lib/attach-catalog.cjs");
  const { ctl, socket, frames } = fixture(t);
  const records = Array.from({ length: 2049 }, (_, i) => ({
    id: "room-" + i, row: { id: "room-" + i, cwd: "/work", name: "Record", firstMessage: null },
  }));
  let time = 0, applied = 0, access = "current";
  t.mock.method(performance, "now", () => time);
  const op = ctl.libraryScan = {
    socket, generation: ctl.manifestBatch.generation, access: () => access, full: true,
    root: "/fixture", coverage: "both", updatedAt: Date.now(),
  };
  const accepted = await catalog.upsert(ctl, op, records, () => {
    if (++applied === 1024) {
      // Make the first slice yield exactly once, after the commit
      // receipt and before the rest of the local index is installed.
      time += 5;
      setImmediate(() => { access = "unlocked"; });
    }
  });
  assert.equal(accepted, false);
  assert.equal(applied, 1024);
  assert.ok(ctl.ws === socket && ctl.authed);
  assert.equal(ctl.librarySequence, 2);
  assert.equal(ctl.catalogBaseline, null);
  assert.equal(op.recheck, true);
  // The replacement starts a distinct transaction on the same socket.
  access = "current";
  frames.length = 0;
  records[0].row.name = "Updated after activation";
  applied = 0;
  const next = ctl.libraryScan = { ...op, recheck: false };
  assert.ok(await catalog.upsert(ctl, next, records, () => { applied++; }));
  assert.ok(frames.every(frame => frame.sequence === 2 && frame.generation === op.generation));
  assert.equal(applied, records.length);
  assert.equal(ctl.librarySequence, 3);
  assert.ok(ctl.catalogBaseline?.digest);
});

test("metadata scans do not reread message bodies for previews and a canceled selection publishes nothing", async t => {
  const { ctl, frames, save } = fixture(t);
  const file = save("big");
  const part = "x".repeat(48000);
  const stream = require("../deploy/lib/session-stream.cjs");
  for (let i = 0; i < 46; i++) {
    fs.appendFileSync(file, JSON.stringify({ type: "message", id: "id" + i, parentId: i ? "id" + (i - 1) : "a",
      message: { role: "assistant", content: part } }) + "\n");
  }
  const read = t.mock.method(stream, "readEntry");
  await ctl.publishLibrary();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(frames[0].sessions[0].messageCount, 48);
  const pending = preview(ctl, "big", "io");
  ctl.handleMessage({ type: "session_preview_cancel", deviceId: ctl.deviceId, sessionId: "big", previewId: "io" });
  await pending;
  assert.equal(ctl.previewReads.size, 0);
  assert.equal(frames.length, 1);
  await preview(ctl, "big", "selected");
  assert.equal(frames.at(-1).previewId, "selected");
  assert.equal(frames.at(-1).session.messageCount, 48);
  assert.ok(read.mock.callCount() > 0);
});

test("preview serialization strips unknown data and never sends plain empty excerpts in sealed mode", () => {
  const { archiveWireBody, manifestWireRow } = require("../deploy/attach.cjs");
  const raw = {
    id: "one", path: "/private/file.jsonl", private: "never-send", cwd: "/project", firstMessage: "",
    lastModel: { modelId: "abc", provider: "local", headers: "never-send" }, messageCount: 2,
    messages: [
      { id: "tmp", role: "toolResult", text: "never-send" },
      { id: "u", role: "user", text: "visible", timestamp: -1, extra: "never-send" },
      { id: "a", role: "assistant", text: "reply", timestamp: 1234 },
    ],
  };
  const key = Buffer.alloc(32);
  const plain = archiveWireBody(raw, null);
  assert.equal(plain.firstMessage, null);
  assert.deepEqual(plain.messages, [
    { id: "u", role: "user", text: "visible" }, { id: "a", role: "assistant", text: "reply", timestamp: 1234 },
  ]);
  assert.equal(JSON.stringify(plain).includes("never-send"), false);
  const sealed = archiveWireBody(raw, key);
  assert.equal(sealed.firstMessage, null);
  assert.deepEqual(sealed.messages, []);
  assert.equal(sealed.enc, 1);
  assert.equal(JSON.stringify(sealed).includes("never-send"), false);
  assert.equal(manifestWireRow(raw, key).firstMessage, null);
});

test("a burst of changes to a known Pi writes only that session without enumerating unrelated history", async t => {
  const { ctl, frames, save, folder } = fixture(t);
  save("target", "before");
  for (let i = 0; i < 12; i++) save("other-" + i, "unchanged", path.join(path.dirname(folder), "--other-" + i + "--"));
  await ctl.publishLibrary();
  const first = ctl.publishedSessions.get("target").row.fileRevision;
  const read = fs.readdirSync;
  let inventoryReads = 0;
  t.mock.method(fs, "readdirSync", (...args) => {
    if (String(args[0]).startsWith(path.dirname(folder))) inventoryReads++;
    return read(...args);
  });
  frames.length = 0;
  save("target", "after");
  for (let i = 0; i < 100; i++) {
    ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: "target" });
  }
  await waitFor(() => !ctl.libraryTimer && !ctl.libraryScan);
  assert.equal(inventoryReads, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].full, false);
  assert.equal(frames[0].coverage, "listed");
  assert.equal(frames[0].sessions.length, 1);
  assert.equal(frames[0].sessions[0].id, "target");
  assert.notEqual(frames[0].sessions[0].fileRevision, first);
  assert.equal(ctl.publishedSessions.size, 13);
});

test("a confirmed preview can finish while an unrelated transaction is still waiting for its receipt", async t => {
  const { ctl, socket, frames, save } = fixture(t);
  save("ready", "already saved");
  await ctl.publishLibrary();
  save("new", "new file");
  socket.acknowledge = false;
  const upload = ctl.rescanOnce();
  await waitFor(() => ctl.pendingLibraryAck?.last);
  const page = ctl.pendingLibraryAck.last;
  const reading = preview(ctl, "ready", "first");
  try {
    await waitFor(() => frames.some(f => f.type === "session_archive" && f.previewId === "first"));
    assert.equal(ctl.pendingLibraryAck.id, page.batch.id);
    assert.equal(ctl.publishedSessions.has("new"), false);
  } finally {
    ctl.handleMessage(receipt(page));
    await Promise.all([upload, reading]);
  }
});

test("cached directory listings recheck edited files and discover membership changes even if the mtime was restored", async t => {
  const { ctl, frames, folder, save } = fixture(t);
  const first = save("before", "old");
  await ctl.publishLibrary();
  const original = ctl.publishedSessions.get("before").row.fileRevision;
  const stamp = fs.statSync(folder);
  save("before", "new");
  await ctl.rescanOnce();
  assert.notEqual(ctl.publishedSessions.get("before").row.fileRevision, original);
  save("after", "added");
  fs.utimesSync(folder, stamp.atime, stamp.mtime);
  await ctl.rescanOnce();
  assert.equal(ctl.publishedSessions.has("after"), true);
  fs.unlinkSync(first);
  fs.utimesSync(folder, stamp.atime, stamp.mtime);
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(x => x.removed || []), ["before"]);
  assert.equal(ctl.publishedSessions.has("after"), true);
});

test("large repeated observations confirm the exact UTF-8 page digest, including after reconnect", async t => {
  const { createHash } = require("node:crypto");
  const { ctl, save, frames } = fixture(t, { pageBytes: 8192 });
  for (let n = 0; n < 260; n++) save("row-" + n, "hello 世界");
  await ctl.publishLibrary();
  assert.equal(frames.every(x => x.type === "session_manifest"), true);
  const [first] = frames;
  const expected = createHash("sha256").update(JSON.stringify([first.root, first.coverage]));
  for (const page of frames) expected.update(JSON.stringify(page.sessions));
  const digest = expected.digest("hex");
  frames.length = 0;
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  const [check] = frames;
  assert.equal(check.type, "session_catalog_check");
  assert.equal(check.digest, digest);
  assert.equal(check.total, 260);
  assert.equal(check.sequence, first.sequence + 1);
  assert.equal(ctl.librarySequence, check.sequence + 1);
  assert.equal("sessions" in check, false);
  assert.equal(Buffer.byteLength(JSON.stringify(check)) < 1024, true);
  frames.length = 0;
  connectCatalog(ctl, frames, { pageBytes: 8192 });
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "session_catalog_check");
  assert.equal(frames[0].sequence, 1);
  assert.notEqual(frames[0].generation, check.generation);
  assert.equal(frames[0].digest, digest);
  assert.equal(ctl.publishedSessions.get("row-0").generation, frames[0].generation);
});

test("a rejected patch uploads with a new ID and the same sequence and ignores a late receipt", async t => {
  const { ctl, save, socket, frames } = fixture(t, { pageBytes: 12000 });
  for (let n = 0; n < 256; n++) save("row-" + n, "old");
  await ctl.publishLibrary();
  const previous = ctl.publishedSessions.get("row-0");
  const sequence = ctl.librarySequence;
  save("row-0", "new");
  frames.length = 0;
  socket.acknowledge = false;
  const scan = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  const [check] = frames;
  assert.equal(check.type, "session_catalog_patch");
  assert.deepEqual(check.replacements.map(row => row.id), ["row-0"]);
  assert.equal(check.baseDigest, ctl.catalogBaseline.digest);
  for (const invalid of [
    { generation: "f".repeat(32) }, { sequence: sequence + 1 }, { batchId: "1".repeat(32) },
    { deviceId: "elsewhere" }, { ok: false }, { ok: true, code: "upload_required" },
  ]) ctl.handleMessage(receipt(check, invalid));
  assert.equal(ctl.pendingLibraryAck.id, check.batchId);
  ctl.handleMessage(receipt(check, { ok: false, code: "upload_required" }));
  await waitFor(() => frames.length > 1 && frames.length === frames[1].batch.count + 1);
  const last = frames.at(-1);
  assert.notEqual(last.batch.id, check.batchId);
  assert.equal(last.sequence, sequence);
  assert.equal(ctl.librarySequence, sequence);
  ctl.handleMessage(receipt(check));
  assert.equal(ctl.pendingLibraryAck.id, last.batch.id);
  assert.equal(ctl.publishedSessions.get("row-0"), previous);
  ctl.handleMessage(receipt(last));
  await scan;
  assert.equal(ctl.librarySequence, sequence + 1);
  assert.notEqual(ctl.publishedSessions.get("row-0").stamp, previous.stamp);
});

test("a digest retry repeats the exact check while negative backpressure never starts a full upload", async t => {
  const { ctl, save, socket, frames } = fixture(t);
  for (let n = 0; n < 256; n++) save("record-" + n);
  await ctl.publishLibrary();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  socket.acknowledge = false;
  frames.length = 0;
  const sequence = ctl.librarySequence;
  const syncId = "f0".repeat(16);
  const full = require("../deploy/lib/attach-library.cjs").runScan(ctl, true, syncId);
  await waitFor(() => frames.length === 1);
  assert.equal(frames[0].type, "session_catalog_check");
  assert.equal(frames[0].resyncId, syncId);
  t.mock.timers.tick(5000);
  assert.deepEqual(frames[1], frames[0]);
  ctl.handleMessage(receipt(frames[1], { ok: false, code: "busy", retryAfterMs: 4000 }));
  await full;
  assert.equal(ctl.librarySequence, sequence);
  assert.equal(frames.length, 2);
  assert.equal(ctl.libraryRequest.resyncId, syncId);
});

test("small or partial catalogs always publish observations directly", async t => {
  const { ctl, save, frames } = fixture(t, { maxRows: 255 });
  for (let n = 0; n < 255; n++) save("record-" + n);
  await ctl.publishLibrary();
  await ctl.publishLibrary();
  save("record-255");
  await ctl.publishLibrary();
  assert.equal(frames.every(frame => frame.type === "session_manifest"), true);
  assert.equal(frames.at(-1).truncated, true);
});

test("losing the first upload receipt still probes on reconnect and an unknown proof requests the full batch", async t => {
  const { ctl, save, socket, frames } = fixture(t);
  for (let n = 0; n < 256; n++) save("record-" + n);
  socket.acknowledge = false;
  const first = ctl.publishLibrary();
  await waitFor(() => frames.length === 1);
  const lost = frames[0];
  frames.length = 0;
  connectCatalog(ctl, frames);
  await first;
  assert.equal(ctl.publishedSessions.size, 0);
  ctl.handleMessage(receipt(lost));
  await ctl.publishLibrary();
  assert.equal(frames.length, 2);
  const [probe, upload] = frames;
  assert.equal(probe.type, "session_catalog_check");
  assert.equal(probe.sequence, 1);
  assert.notEqual(probe.generation, lost.generation);
  assert.equal(upload.type, "session_manifest");
  assert.equal(upload.generation, probe.generation);
  assert.equal(upload.sequence, 1);
  assert.notEqual(upload.batch.id, probe.batchId);
  assert.equal(ctl.publishedSessions.size, 256);
  assert.equal(ctl.librarySequence, 2);
});

test("verified patches carry whole changed observations, including active state and a replacement after reconnect", async t => {
  const { ctl, save, frames } = fixture(t);
  for (let i = 0; i < 320; i++) save("row-" + i);
  await ctl.publishLibrary();
  const old = ctl.catalogBaseline.digest;
  const before = ctl.publishedSessions.get("row-30");
  frames.length = 0;
  ctl.onlineRooms = [{ id: "row-30", online: true }];
  save("row-10", "longer new text");
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  const [patch] = frames;
  assert.equal(patch.type, "session_catalog_patch");
  assert.equal(patch.baseDigest, old);
  assert.equal("sessions" in patch, false);
  assert.deepEqual(patch.replacements.map(r => r.id).sort(), ["row-10", "row-30"]);
  const active = patch.replacements.find(r => r.id === "row-30");
  assert.equal(active.active, true);
  assert.equal(active.fileRevision, before.row.fileRevision);
  assert.notEqual(ctl.catalogBaseline.digest, old);
  const after = ctl.catalogBaseline.digest;
  frames.length = 0;
  connectCatalog(ctl, frames);
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "session_catalog_check");
  assert.equal(frames[0].digest, after);
  assert.equal(ctl.publishedSessions.get("row-30").generation, frames[0].generation);
  frames.length = 0;
  save("row-57", "changed after reconnect");
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].baseDigest, after);
  assert.equal(frames[0].replacements[0].id, "row-57");
});

test("a change of membership or too many edits cannot use the replacement shortcut", async t => {
  const { ctl, save, frames } = fixture(t);
  for (let i = 0; i < 300; i++) save("entry-" + i);
  await ctl.publishLibrary();
  const assertFull = async () => {
    frames.length = 0;
    await ctl.publishLibrary();
    assert.equal(frames.some(x => x.type === "session_catalog_patch"), false);
    assert.equal(frames.some(x => x.type === "session_manifest" && x.full && x.sessions.length === 300), true);
  };
  for (let i = 0; i < 65; i++) save("entry-" + i, "modified while offline");
  await assertFull();
  const prior = ctl.publishedSessions.get("entry-1");
  fs.unlinkSync(prior.file);
  save("replacement-identity");
  await assertFull();
  assert.equal(ctl.publishedSessions.has("entry-1"), false);
  assert.ok(ctl.publishedSessions.has("replacement-identity"));
});

test("an encrypted-only preview never reads the file with an unsealed host and rejects extra fields", async t => {
  const { ctl, frames, save } = fixture(t);
  const archive = require("../deploy/lib/attach-library.cjs");
  const source = save("private", "local content");
  await ctl.publishLibrary();
  const { fileRevision } = ctl.publishedSessions.get("private").row;
  const frame = { type: "session_preview", deviceId: ctl.deviceId, sessionId: "private",
    previewId: "guarded", fileRevision, requireSealed: true };
  const inspect = t.mock.method(fs, "lstatSync");
  for (const patch of [{ requireSealed: undefined }, { requireSealed: 0 }, { path: source },
    { fileRevision: undefined }, { previewId: "unsafe id" }, { sessionId: "../private" }]) {
    await archive.preview(ctl, { ...frame, ...patch });
  }
  assert.equal(ctl.previewReads.size, 0);
  assert.equal(frames.length, 1);
  await archive.preview(ctl, frame);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], { type: "session_preview_result", deviceId: ctl.deviceId, sessionId: "private",
    previewId: frame.previewId, fileRevision, ok: false, code: "crypto_required" });
  assert.ok(!inspect.mock.calls.some(call => call.arguments[0] === source));
  inspect.mock.restore();
  await archive.preview(ctl, { ...frame, previewId: "allowed", requireSealed: false });
  assert.equal(frames[2].type, "session_archive");
  assert.equal(frames[2].session.messages.at(-1).text, "local content");
});

function beforeCatalogCheck(t, folder, mutate) {
  const read = fs.readdirSync;
  let visits = 0;
  t.mock.method(fs, "readdirSync", (...args) => {
    if (args[0] === path.dirname(folder) && ++visits === 2) mutate();
    return read(...args);
  });
}

function appendAnswer(file, n = 1) {
  const entry = { type: "message", id: "next" + n, parentId: n === 1 ? "a" : "next" + (n - 1),
    message: { role: "assistant", content: "Additional answer " + n } };
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
}

function settled(ctl) {
  return !ctl.libraryTimer && !ctl.libraryRequest && !ctl.libraryScan;
}

test("a live Pi write during initial verification does not restart all reads or publish a stale revision", async t => {
  const { ctl, frames, save, socket, folder } = fixture(t);
  const target = save("typing");
  for (let i = 0; i < 24; i++) save("other-" + i);
  const open = fs.openSync;
  let opened = 0;
  t.mock.method(fs, "openSync", (...args) => {
    if (String(args[0]).endsWith(".jsonl") && args[0] !== target) opened++;
    return open(...args);
  });
  beforeCatalogCheck(t, folder, () => {
    appendAnswer(target);
    ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: "typing" });
  });
  socket.acknowledge = false;
  const publishing = ctl.publishLibrary();
  await waitFor(() => frames.length);
  assert.equal(ctl.publishedSessions.size, 0);
  assert.equal(frames[0].coverage, "tree");
  const row = frames[0].sessions.find(item => item.id === "typing");
  assert.equal(row.messageCount, 3);
  assert.equal(row.sizeBytes, fs.statSync(target).size);
  assert.equal(frames[0].sessions.length, 25);
  assert.equal(opened, 24, "unchanged siblings must only be opened once");
  socket.acknowledge = true;
  ctl.handleMessage(receipt(frames[0]));
  await publishing;
  assert.equal(ctl.publishedSessions.size, 25);
  const issued = ctl.publishedSessions.get("typing");
  assert.equal(issued.row.fileRevision, row.fileRevision);
  await waitFor(() => settled(ctl));
  assert.equal(opened, 24);
  assert.ok(frames.every(frame => !frame.removed));
});

test("a still-growing file does not starve stable siblings or authorize implicit removal, and gets a complete retry", async t => {
  const { ctl, frames, save, folder } = fixture(t);
  const file = save("streaming");
  save("stable");
  let changing = false;
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    if (changing) {
      changing = false;
      appendAnswer(file, 2);
    }
    return n;
  });
  beforeCatalogCheck(t, folder, () => { appendAnswer(file); changing = true; });
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, 1);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].truncated, true);
  assert.equal(frames[0].coverage, "listed");
  assert.deepEqual(frames[0].sessions.map(x => x.id), ["stable"]);
  assert.ok(ctl.uncertainSessions.has("streaming"));
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.size, 2);
  assert.ok(!ctl.uncertainSessions.has("streaming"));
  assert.equal(ctl.publishedSessions.get("streaming").row.messageCount, 4);
  assert.equal(ctl.publishedSessions.get("streaming").row.sizeBytes, fs.statSync(file).size);
  assert.ok(!frames.some(frame => frame.removed));
});

test("a duplicate in another directory discovered during verification cannot replace the original file", async t => {
  const { ctl, frames, save, folder } = fixture(t);
  const source = save("repeated", "original");
  await ctl.publishLibrary();
  const prior = ctl.publishedSessions.get("repeated");
  frames.length = 0;
  let copy;
  beforeCatalogCheck(t, folder, () => {
    copy = save("repeated", "second", path.join(path.dirname(folder), "--other--"));
  });
  await ctl.publishLibrary();
  assert.equal(frames.length, 0, "membership changed before publication");
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.get("repeated"), prior);
  assert.ok(ctl.uncertainSessions.has("repeated"));
  assert.ok(!frames.some(f => f.removed || f.sessions?.some(e => e.id === "repeated")));
  assert.ok(frames.every(f => !f.full || f.truncated || f.coverage === "listed"));
  await preview(ctl, "repeated", "blocked-copy");
  assert.equal(frames.at(-1)?.ok, false);
  fs.unlinkSync(copy);
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.get("repeated").file, source);
  assert.equal(ctl.uncertainSessions.size, 0);
  await preview(ctl, "repeated", "unique-again");
  assert.equal(frames.at(-1)?.session?.messages.at(-1)?.text, "original");
});

test("a project permission change during verification cancels the whole outgoing observation", async t => {
  const { ctl, frames, save, folder } = fixture(t);
  const original = save("private");
  beforeCatalogCheck(t, folder, () => { ctl.sessionAccess = "projects"; ctl.projects = []; });
  await ctl.publishLibrary();
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.size, 0);
  assert.ok(frames.every(f => !f.removed && f.coverage === "listed" && !f.sessions.length));
  assert.ok(fs.existsSync(original));
  ctl.sessionAccess = "all";
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.get("private").file, original);
});

test("a directory removed during inspection is not proof that its previously committed session disappeared", async t => {
  const { ctl, frames, folder, save } = fixture(t);
  save("survivor");
  await ctl.publishLibrary();
  const moved = path.join(path.dirname(path.dirname(folder)), "temporarily-offline");
  frames.length = 0;
  beforeCatalogCheck(t, folder, () => fs.renameSync(path.dirname(folder), moved));
  await ctl.publishLibrary();
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.ok(frames.every(f => !f.removed && (!f.full || f.truncated || f.coverage === "listed")));
  fs.renameSync(moved, path.dirname(folder));
  await ctl.publishLibrary();
  assert.ok(ctl.publishedSessions.has("survivor"));
  assert.ok(!frames.some(f => f.removed));
});

test("linked copies do not disclose an unapproved first excerpt through the catalog", async t => {
  const { ctl, frames, root, save } = fixture(t);
  const original = save("one-file");
  const external = path.join(root, "other-document");
  try { fs.linkSync(original, external); }
  catch (error) {
    if (["ENOTSUP", "EPERM", "EXDEV"].includes(error.code)) return t.skip("hard links unavailable");
    throw error;
  }
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, 0);
  assert.ok(!JSON.stringify(frames).includes("Question"));
  fs.unlinkSync(external);
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, 1);
});

test("an edit that races the first body read is retried even without an extension notification", async t => {
  const { ctl, frames, save } = fixture(t);
  const active = save("a");
  save("b");
  const original = fs.readSync;
  let edited = false;
  t.mock.method(fs, "readSync", (...args) => {
    const n = original(...args);
    if (!edited && args[1].toString("utf8", args[2], args[2] + n).includes('"id":"a","cwd"')) {
      edited = true;
      appendAnswer(active);
    }
    return n;
  });
  await ctl.publishLibrary();
  assert.ok(edited);
  assert.ok(frames.every(frame => !frame.removed && frame.truncated));
  assert.equal(ctl.publishedSessions.size, 1);
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.get("a")?.row.messageCount, 3);
  assert.equal(ctl.publishedSessions.get("b")?.row.messageCount, 2);
});

test("a different header id during verification causes discovery, never an in-place patch of the old row", async t => {
  const { ctl, frames, folder, save } = fixture(t);
  const first = save("first");
  const second = save("second");
  await ctl.publishLibrary();
  const prior = ctl.publishedSessions.get("first");
  frames.length = 0;
  beforeCatalogCheck(t, folder, () => fs.copyFileSync(first, second));
  await ctl.publishLibrary();
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.ok(frames.every(frame => !frame.removed && !frame.sessions?.some(row => row.id === "first")));
  assert.equal(ctl.publishedSessions.get("first"), prior);
  assert.ok(ctl.uncertainSessions.has("first"));
  save("second");
  await ctl.publishLibrary();
  assert.equal(ctl.uncertainSessions.size, 0);
  assert.equal(ctl.publishedSessions.size, 2);
});

test("a key acquired during verification requires a fresh sealed observation", async t => {
  const { ctl, frames, folder, save } = fixture(t);
  save("rotating");
  let key = null;
  ctl.archiveAckKey = () => key;
  beforeCatalogCheck(t, folder, () => { key = require("node:crypto").randomBytes(32); });
  await ctl.publishLibrary();
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.ok(!JSON.stringify(frames).includes("Question"));
  assert.equal(ctl.publishedSessions.get("rotating").row.firstMessageEnc.enc, 1);
});

test("project settings that move session storage invalidate the in-progress inventory", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, frames, folder, cwd, save } = fixture(t);
  const old = save("prior", "before", path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform)));
  const selected = path.join(cwd, "selected");
  save("new", "after", selected);
  beforeCatalogCheck(t, folder, () => {
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: "selected" }));
  });
  await ctl.publishLibrary();
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.deepEqual([...ctl.publishedSessions.keys()], ["new"]);
  assert.ok(frames.every(frame => !frame.removed && !frame.sessions?.some(row => row.id === "prior")));
  assert.ok(fs.existsSync(old));
});

function largeFixture(t, options = {}) {
  const f = fixture(t, { maxRows: 64, ...options });
  const ids = Array.from({ length: 260 }, (_, n) => ["Z", "z", "-", "9", "a", "A", "_", ".x"][n % 8] + n);
  const names = [f.folder, path.join(path.dirname(f.folder), "--second--")];
  const files = ids.map((id, i) => f.save(id, "example 目录", names[i % 2]));
  const hint = i => f.ctl.handleMessage({ type: "session_changed", deviceId: f.ctl.deviceId, sessionId: ids[i] });
  return { ...f, ids, files, hint };
}

test("an oversized observation certifies ordered presence with one independent receipt per page", async t => {
  const { createHash } = require("node:crypto");
  const { catalogPage, catalogCheck } = require("../deploy/lib/contract.generated.mjs");
  const { ctl, frames, ids, files } = largeFixture(t, { maxParts: 1, pageBytes: 8192, maxBytes: 6137 });
  fs.writeFileSync(files[0], fs.readFileSync(files[0], "utf8").replace("Question", "问题 🌐 目录"));
  const resyncId = "7".repeat(32);
  ctl.handleMessage({ type: "session_resync", deviceId: ctl.deviceId, resyncId });
  await waitFor(() => settled(ctl));
  const [first] = frames;
  assert.ok(frames.length > 2);
  const digest = createHash("sha256").update("pi-remote-catalog-presence-v1\n")
    .update(JSON.stringify([first.root, first.coverage, ids.length, frames.length]));
  const transactions = new Set();
  for (const [index, frame] of frames.entries()) {
    assert.ok(catalogPage.is(frame));
    assert.equal(Object.keys(frame).at(-1), "sessions");
    assert.deepEqual(frame.inventory, { id: first.inventory.id, count: frames.length, index, total: ids.length });
    assert.equal(frame.generation, first.generation);
    assert.equal(frame.sequence, index + 1);
    assert.equal(frame.updatedAt, first.updatedAt);
    assert.equal(frame.resyncId, index === frames.length - 1 ? resyncId : undefined);
    assert.ok(frame.full && frame.truncated && frame.sessions.length > 0 && !frame.removed);
    assert.ok(!transactions.has(frame.batch.id));
    transactions.add(frame.batch.id);
    assert.equal(frame.batch.index, 0);
    assert.equal(frame.batch.count, 1);
    assert.equal(frame.batch.total, frame.sessions.length);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 6137);
    digest.update(JSON.stringify(frame.sessions));
  }
  assert.deepEqual(frames.flatMap(f => f.sessions.map(s => s.id)), ids.slice().sort());
  const expected = digest.digest("hex");
  assert.equal(ctl.catalogBaseline.digest, expected);
  assert.equal(ctl.catalogBaseline.presence, true);
  // Recover without the in-process digest. Both peers must independently
  // bind every original JSON page boundary to the same domain.
  ctl.catalogBaseline = null;
  frames.length = 0;
  ctl.handleMessage({ type: "session_resync", deviceId: ctl.deviceId, resyncId });
  await waitFor(() => settled(ctl));
  assert.equal(frames.length, 1);
  assert.ok(catalogCheck.is(frames[0]));
  assert.equal(frames[0].presence, true);
  assert.equal(frames[0].total, ids.length);
  assert.equal(frames[0].resyncId, resyncId);
  assert.equal(frames[0].digest, expected);
});

test("a lost final receipt can recover the exact inventory without accepting its old generation", async t => {
  const { ctl, frames, ids } = largeFixture(t);
  const handle = ctl.handleMessage.bind(ctl);
  let lost;
  t.mock.method(ctl, "handleMessage", frame => {
    if (frame.type === "session_manifest_applied" && frame.catalogDigest && !lost) { lost = frame; return; }
    return handle(frame);
  });
  const upload = ctl.publishLibrary();
  await waitFor(() => lost);
  assert.equal(ctl.publishedSessions.size, 256);
  assert.equal(ctl.catalogBaseline, null);
  connectCatalog(ctl, frames, { maxRows: 64 });
  await upload;
  frames.length = 0;
  ctl.handleMessage(lost);
  assert.equal(ctl.librarySequence, 1);
  assert.equal(ctl.publishedSessions.size, 256);
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].presence, true);
  assert.equal(frames[0].sequence, 1);
  assert.notEqual(frames[0].generation, lost.generation);
  assert.equal(frames[0].digest, lost.catalogDigest);
  assert.equal(ctl.publishedSessions.size, ids.length);
  for (const item of ctl.publishedSessions.values()) assert.equal(item.generation, frames[0].generation);
});

test("edits while an inventory waits for receipts are committed only after the final page", async t => {
  const { ctl, socket, frames, files, ids, hint } = largeFixture(t);
  socket.acknowledge = false;
  const upload = ctl.publishLibrary();
  await waitFor(() => frames.length);
  const count = frames[0].inventory.count;
  const digest = "1".repeat(64);
  for (let i = 0; i < count; i++) {
    await waitFor(() => frames.length === i + 1);
    const current = frames[i];
    assert.ok(!ctl.catalogBaseline);
    assert.equal(current.inventory.index, i);
    appendAnswer(files[1], i + 1);
    hint(1);
    hint(1);
    ctl.handleMessage(receipt(current, { catalogDigest: i + 1 === count ? digest : "2".repeat(64) }));
  }
  await upload;
  await waitFor(() => frames.length > count);
  const patch = frames[count];
  assert.equal(patch.type, "session_catalog_patch");
  assert.equal(patch.presence, true);
  assert.equal(patch.total, ids.length);
  assert.equal(patch.coverage, frames[0].coverage);
  assert.equal(patch.baseDigest, digest);
  assert.deepEqual(patch.replacements.map(row => row.id), [ids[1]]);
  assert.equal(patch.replacements[0].sizeBytes, fs.statSync(files[1]).size);
  assert.notEqual(ctl.publishedSessions.get(ids[1]).row.fileRevision, patch.replacements[0].fileRevision);
  appendAnswer(files[1], count + 1);
  hint(1);
  ctl.handleMessage(receipt(patch, { catalogDigest: "3".repeat(64) }));
  await waitFor(() => frames.length > count + 1);
  const latest = frames.at(-1);
  assert.equal(latest.baseDigest, "3".repeat(64));
  assert.equal(latest.sequence, patch.sequence + 1);
  assert.equal(latest.replacements[0].sizeBytes, fs.statSync(files[1]).size);
  ctl.handleMessage(receipt(latest, { catalogDigest: "4".repeat(64) }));
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.get(ids[1]).row.fileRevision, latest.replacements[0].fileRevision);
  assert.equal(ctl.catalogBaseline.digest, "4".repeat(64));
});

test("a stale proof during a live edit falls back to that listed item only, with a fresh transaction", async t => {
  const { ctl, socket, frames, files, ids, hint } = largeFixture(t);
  await ctl.publishLibrary();
  const original = ctl.publishedSessions.get(ids[0]);
  frames.length = 0;
  socket.acknowledge = false;
  appendAnswer(files[0]);
  hint(0);
  await waitFor(() => frames.length);
  const [patch] = frames;
  assert.equal(patch.type, "session_catalog_patch");
  assert.ok(patch.presence);
  ctl.handleMessage(receipt(patch, { ok: false, code: "upload_required" }));
  await waitFor(() => frames.length > 1);
  const next = frames[1];
  assert.equal(next.type, "session_manifest");
  assert.equal(next.sequence, patch.sequence);
  assert.notEqual(next.batch.id, patch.batchId);
  assert.ok(!next.full && !next.truncated && !next.inventory && !next.removed);
  assert.equal(next.coverage, "listed");
  assert.deepEqual(next.sessions, patch.replacements);
  ctl.handleMessage(receipt(patch, { catalogDigest: "9".repeat(64) }));
  assert.equal(ctl.publishedSessions.get(ids[0]), original);
  ctl.handleMessage(receipt(next));
  await waitFor(() => settled(ctl));
  assert.equal(ctl.catalogBaseline, null);
  assert.equal(frames.length, 2);
  assert.equal(ctl.publishedSessions.get(ids[0]).row.fileRevision, next.sessions[0].fileRevision);
});

test("a failed full presence check starts one new inventory at the expected sequence", async t => {
  const { ctl, socket, frames, ids } = largeFixture(t, { maxRows: 300, maxBytes: 18000 });
  await ctl.publishLibrary();
  const initialId = frames[0].inventory.id;
  frames.length = 0;
  socket.acknowledge = false;
  const upload = ctl.publishLibrary();
  await waitFor(() => frames.length);
  const check = frames.shift();
  assert.equal(check.type, "session_catalog_check");
  assert.ok(check.presence);
  socket.acknowledge = true;
  ctl.handleMessage(receipt(check, { ok: false, code: "upload_required" }));
  await upload;
  assert.notEqual(frames[0].inventory.id, initialId);
  assert.notEqual(frames[0].batch.id, check.batchId);
  assert.equal(frames[0].sequence, check.sequence);
  assert.ok(frames.every(frame => frame.inventory?.id === frames[0].inventory.id && frame.truncated && !frame.removed));
  assert.equal(frames.reduce((sum, f) => sum + f.sessions.length, 0), ids.length);
  assert.equal(ctl.catalogBaseline.digest, check.digest);
});

test("revocation during commit stops the next inventory page and cannot authorize an old row", async t => {
  const { ctl, socket, frames } = largeFixture(t);
  socket.acknowledge = false;
  const drop = t.mock.method(ctl, "dropConnection", () => {
    ctl.authed = false;
    require("../deploy/lib/attach-library.cjs").cancelLibrary(ctl);
  });
  const upload = ctl.publishLibrary();
  await waitFor(() => frames.length);
  ctl.handleMessage(receipt(frames[0]));
  await waitFor(() => frames.length === 2);
  ctl.sessionAccess = "projects";
  ctl.projects = [];
  ctl.handleMessage(receipt(frames[1]));
  await upload;
  assert.equal(drop.mock.callCount(), 1);
  assert.equal(frames.length, 2);
  assert.equal(ctl.catalogBaseline, null);
  assert.equal(ctl.publishedSessions.size, frames[0].sessions.length);
  connectCatalog(ctl, frames, { maxRows: 64 });
  ctl.handleMessage(receipt(frames[1]));
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, 0);
  assert.ok(frames.slice(2).every(f => f.coverage === "listed" && !f.sessions.length && !f.removed));
});

test("a duplicate in a different folder invalidates a confirmed inventory until uniqueness is proved again", async t => {
  const { ctl, frames, ids, save, folder } = largeFixture(t);
  await ctl.publishLibrary();
  const old = ctl.publishedSessions.get(ids[0]);
  frames.length = 0;
  const duplicate = save(ids[0], "copy", path.join(path.dirname(folder), "--other--"));
  await ctl.publishLibrary();
  assert.equal(ctl.catalogBaseline, null);
  assert.ok(ctl.uncertainSessions.has(ids[0]));
  assert.equal(ctl.publishedSessions.get(ids[0]), old);
  assert.ok(frames.every(f => !f.inventory && f.truncated && !f.removed && !f.sessions.some(s => s.id === ids[0])));
  fs.unlinkSync(duplicate);
  frames.length = 0;
  await ctl.publishLibrary();
  assert.ok(!ctl.uncertainSessions.size);
  assert.equal(frames[0].type, "session_catalog_check");
  assert.equal(frames[0].presence, true);
  assert.ok(frames.slice(1).every(f => f.inventory && f.truncated));
  assert.ok(ctl.catalogBaseline?.presence);
});

test("a title clipped for a small connection cannot establish a reusable inventory", async t => {
  const { ctl, frames, ids } = largeFixture(t, { pageBytes: 2550 });
  const wire = ctl.manifestWire.bind(ctl);
  t.mock.method(ctl, "manifestWire", (record, key) => {
    const item = wire(record, key);
    if (item.id === ids[0]) item.name = "Σ".repeat(3200);
    return item;
  });
  await ctl.publishLibrary();
  assert.equal(ctl.catalogBaseline, null);
  assert.ok(frames.length > 1);
  assert.ok(frames.every(frame => frame.truncated && !frame.inventory && !frame.removed));
  const clipped = frames.flatMap(frame => frame.sessions).find(s => s.id === ids[0]);
  assert.ok(clipped.name.endsWith("…"));
  assert.equal(ctl.publishedSessions.get(ids[0]).row.name, "Σ".repeat(3200));
});

test("a sealed inventory reuses only unchanged ciphertext and an account key rotation rebuilds every row", async t => {
  const { ctl, frames, ids } = largeFixture(t);
  let active = Buffer.alloc(32, 1);
  ctl.archiveAckKey = () => active;
  await ctl.publishLibrary();
  const old = ctl.publishedSessions.get(ids[3]).row;
  assert.equal(old.firstMessage, null);
  assert.ok(old.firstMessageEnc?.ct);
  const baseline = ctl.catalogBaseline.digest;
  frames.length = 0;
  connectCatalog(ctl, frames, { maxRows: 64 });
  await ctl.publishLibrary();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].digest, baseline);
  assert.equal(ctl.publishedSessions.get(ids[3]).row.firstMessageEnc.ct, old.firstMessageEnc.ct);
  frames.length = 0;
  active = Buffer.alloc(32, 2);
  await ctl.publishLibrary();
  const current = ctl.publishedSessions.get(ids[3]).row;
  assert.notEqual(current.firstMessageEnc.ct, old.firstMessageEnc.ct);
  assert.notEqual(current.fileRevision, old.fileRevision);
  assert.notEqual(ctl.catalogBaseline.digest, baseline);
  assert.equal(frames[0].type, "session_catalog_check");
  assert.notEqual(frames[0].digest, baseline);
  assert.ok(frames.slice(1).every(f => f.inventory && f.sessions.every(s => s.firstMessage === null && s.firstMessageEnc?.ct)));
  assert.equal(frames.slice(1).reduce((count, f) => count + f.sessions.length, 0), ids.length);
});

function raceHint(t, ctl, id, mutate) {
  const { runScan } = require("../deploy/lib/attach-library.cjs");
  const read = fs.readSync;
  const marker = Buffer.from('"id":"' + id + '","cwd"');
  let reads = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    if (args[1]?.subarray?.(args[2], args[2] + n).includes(marker)) mutate(++reads);
    return n;
  });
  ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: id });
  return runScan(ctl, false, null, null, true);
}

test("one append during a known-file read retries only that file and never publishes its stale prefix", async t => {
  const { ctl, save, frames } = fixture(t);
  const file = save("editing");
  const other = save("idle");
  await ctl.publishLibrary();
  const old = ctl.publishedSessions.get("editing");
  frames.length = 0;
  const stat = fs.lstatSync;
  let unrelated = 0;
  t.mock.method(fs, "lstatSync", (...args) => {
    if (args[0] === other) unrelated++;
    return stat(...args);
  });
  appendAnswer(file);
  await raceHint(t, ctl, "editing", n => { if (n === 1) appendAnswer(file, 2); });
  assert.equal(ctl.publishedSessions.get("editing"), old);
  assert.equal(frames.length, 0);
  await waitFor(() => settled(ctl));
  assert.equal(unrelated, 0, "an unrelated file does not need a new stat");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].sessions[0].messageCount, 4);
  assert.equal(frames[0].sessions[0].sizeBytes, fs.statSync(file).size);
  assert.notEqual(frames[0].sessions[0].fileRevision, old.row.fileRevision);
});

test("a second append race returns to discovery and finds newly created siblings", async t => {
  const { ctl, save, frames } = fixture(t);
  const file = save("writing");
  await ctl.publishLibrary();
  frames.length = 0;
  appendAnswer(file);
  await raceHint(t, ctl, "writing", n => {
    if (n <= 2) appendAnswer(file, n + 1);
    if (n === 2) save("also-created");
  });
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.get("writing").row.messageCount, 5);
  assert.ok(ctl.publishedSessions.has("also-created"));
  assert.equal(frames.filter(frame => frame.sessions?.some(row => row.id === "writing")).length, 1);
  assert.ok(frames.every(frame => !frame.removed));
});

for (const change of ["move", "replacement", "folder setting", "concurrent poll"]) {
  test("known-file retry rechecks " + change + " before publishing the updated item", async t => {
    const { ctl, save, frames, folder, cwd } = fixture(t);
    const file = save("live-write");
    await ctl.publishLibrary();
    frames.length = 0;
    appendAnswer(file);
    await raceHint(t, ctl, "live-write", n => { if (n === 1) appendAnswer(file, 2); });
    assert.equal(frames.length, 0);
    let target = file;
    if (change === "move") {
      target = path.join(path.dirname(folder), "--next--", path.basename(file));
      fs.mkdirSync(path.dirname(target));
      fs.renameSync(file, target);
    } else if (change === "replacement") {
      const replacement = save("live-write", "replaced", path.join(path.dirname(folder), "--staging--"));
      fs.renameSync(replacement, file);
    } else if (change === "folder setting") {
      fs.mkdirSync(path.join(cwd, ".pi"));
      fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: "chosen" }));
      target = save("live-write", "relocated", path.join(cwd, "chosen"));
    } else {
      save("also-written");
      await ctl.rescanOnce();
      assert.ok(ctl.publishedSessions.has("also-written"));
    }
    await waitFor(() => settled(ctl));
    const row = ctl.publishedSessions.get("live-write");
    assert.equal(row.file, target);
    assert.equal(row.row.sizeBytes, fs.statSync(target).size);
    assert.equal(row.row.messageCount, ["move", "concurrent poll"].includes(change) ? 4 : 2);
    assert.ok(frames.every(frame => !frame.removed));
    assert.equal(frames.filter(frame => frame.sessions?.some(item => item.id === "live-write")).length, 1);
  });
}

test("moving a project session folder can retain the original files and switch back without a false duplicate", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, frames, folder, cwd, save } = fixture(t);
  const root = path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform));
  const old = save("kept", "original", root);
  const chosen = path.join(cwd, "chosen");
  const current = save("kept", "copy", chosen);
  appendAnswer(current);
  const settings = path.join(cwd, ".pi", "settings.json");
  fs.mkdirSync(path.dirname(settings));
  const select = on => fs.writeFileSync(settings, JSON.stringify(on ? { sessionDir: "chosen" } : {}));
  const check = async (file, count) => {
    for (let i = 0; i < 2; i++) {
      await ctl.rescanOnce();
      const row = ctl.publishedSessions.get("kept");
      assert.equal(row?.file, file);
      assert.equal(row.row.messageCount, count);
      assert.equal(ctl.uncertainSessions.has("kept"), false);
    }
  };
  await ctl.publishLibrary();
  await check(old, 2);
  select(true);
  await check(current, 3);
  await ctl.publishLibrary();
  assert.equal(ctl.uncertainSessions.has("kept"), false);

  const extra = path.join(chosen, "900_kept.jsonl");
  fs.copyFileSync(current, extra);
  await ctl.rescanOnce();
  assert.ok(ctl.uncertainSessions.has("kept"), "two live candidates in the selected location remain ambiguous");
  fs.unlinkSync(extra);
  await check(current, 3);

  const read = fs.readdirSync;
  let unavailable = true, failed = 0;
  t.mock.method(fs, "readdirSync", (name, ...args) => {
    if (unavailable && name === chosen) {
      failed++;
      throw Object.assign(new Error("volume unavailable"), { code: "EIO" });
    }
    return read(name, ...args);
  });
  appendAnswer(current, 2);
  await ctl.publishLibrary();
  assert.ok(failed);
  assert.equal(ctl.libraryIncomplete, true);
  unavailable = false;
  await check(current, 4);
  select(false);
  await check(old, 2);
  select(true);
  await check(current, 4);
  assert.ok(frames.every(frame => !frame.removed));
  assert.ok(fs.existsSync(old) && fs.existsSync(current));
});

test("a known-file retry observes a project removal and a later re-selection of the same folder", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, frames, folder, cwd, save } = fixture(t);
  const root = path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform));
  const file = save("resumed", "answer", root);
  ctl.sessionAccess = "projects";
  await ctl.publishLibrary();
  frames.length = 0;
  appendAnswer(file);
  await raceHint(t, ctl, "resumed", n => { if (n === 1) appendAnswer(file, 2); });
  ctl.projects = [];
  await waitFor(() => settled(ctl));
  assert.equal(ctl.publishedSessions.has("resumed"), false);
  assert.ok(frames.every(frame => !frame.removed && !frame.sessions?.some(item => item.id === "resumed")));
  assert.ok(fs.existsSync(file));
  ctl.projects = [cwd];
  await ctl.rescanOnce();
  assert.equal(ctl.publishedSessions.get("resumed").row.messageCount, 4);
});
