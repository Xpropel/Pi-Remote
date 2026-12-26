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
