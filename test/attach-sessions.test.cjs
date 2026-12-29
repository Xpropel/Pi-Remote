"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { setImmediate: turn } = require("node:timers/promises");
const { AttachController } = require("../deploy/attach.cjs");
const { readArchive } = require("../deploy/session-library.cjs");
const { acquireProcessLock } = require("../relay/dirLock.js");
const { connectCatalog, receipt } = require("./helpers/attach-v5.cjs");
const { isSessionFileData } = require("../deploy/lib/contract.generated.mjs");

function message(id, parentId, role, content) {
  return { type: "message", id, parentId, message: { role, content } };
}

const branch = [
  message("q1", null, "user", "Question one"),
  message("a1", "q1", "assistant", [
    { type: "thinking", thinking: "private thoughts" },
    { type: "toolCall", name: "tool", arguments: { description: "private argument" } },
    { type: "text", text: "Reply one" },
  ]),
  message("abandoned", "a1", "user", "other branch"),
  message("tool", "a1", "toolResult", "private output"),
  message("q2", "tool", "user", [{ type: "image", data: "private image" }, { type: "text", text: "Question two" }]),
  message("a2", "q2", "assistant", "Reply two"),
];

async function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "edit-pi-")));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "work");
  const folder = options.project ? path.join(cwd, "history") : path.join(agentDir, "sessions", "--work--");
  fs.mkdirSync(cwd);
  fs.mkdirSync(folder, { recursive: true });
  const config = path.join(cwd, ".pi", "settings.json");
  if (options.project) {
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, '{"sessionDir":"history"}');
  }
  const id = "project.abc_v2";
  const file = path.join(folder, "123_" + id + ".jsonl");
  const header = { type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() };
  fs.writeFileSync(file, [header, ...(options.rows || branch)].map(row =>
    typeof row === "string" ? row : JSON.stringify(row)).join("\n"));
  const env = { HOME: root, PI_CODING_AGENT_DIR: agentDir, PATH: "" };
  const ctl = new AttachController({
    env, agentDir, projects: [cwd], exitHome: root, deviceId: "computer", accountId: "admin",
    attachFile: path.join(root, "attach.json"), writeOut() {}, exit() {}, status: false, launcher: "hidden",
  });
  const frames = [];
  const socket = connectCatalog(ctl, frames);
  if (options.key) {
    ctl.archiveAckKey = () => options.key;
    ctl.authMode = "key";
  }
  t.after(() => {
    ctl.shutdown();
    fs.rmSync(root, { force: true, recursive: true });
  });
  await ctl.publishLibrary();
  const row = sessionId => ctl.publishedSessions.get(sessionId || id)?.row;
  assert.ok(row(), "fixture should be in the confirmed catalog");
  const original = row().fileRevision;
  let serial = 0;
  const request = (action, args) => ({
    type: "session_file", requestId: "file_" + ++serial, op: "sessions." + action,
    deviceId: ctl.deviceId, sessionId: id, fileRevision: row()?.fileRevision || original, ...args,
  });
  const invoke = async (action, args) => {
    const frame = request(action, args);
    await ctl.handleMessage(frame);
    const responses = frames.filter(x => x.requestId === frame.requestId);
    assert.equal(responses.length, 1);
    const reply = responses[0];
    assert.equal(reply.type, "session_file_result");
    assert.equal(reply.deviceId, frame.deviceId);
    if (reply.ok) assert.equal(isSessionFileData(frame.op, reply.data), true);
    else assert.deepEqual(Object.keys(reply).sort(), ["code", "deviceId", "ok", "requestId", "type"]);
    return reply;
  };
  return { root, ctl, file, folder, cwd, config, id, agentDir, frames, socket, request, invoke, row, original };
}

async function pendingPage(ctl) {
  const until = performance.now() + 3000;
  while (!ctl.pendingLibraryAck?.last && performance.now() < until) await turn();
  assert.ok(ctl.pendingLibraryAck?.last, "the file mutation must await an explicit catalog receipt");
  return ctl.pendingLibraryAck.last;
}

test("a rename keeps the ID, path and active branch, and only completes after its own catalog receipt", async t => {
  const { ctl, file, id, invoke, original, frames, row, socket } = await fixture(t);
  socket.acknowledge = false;
  const next = invoke("rename", { name: "Saved note" });
  const page = await pendingPage(ctl);
  assert.equal(page.sessions[0].id, id);
  assert.equal(row().fileRevision, original);
  assert.equal(frames.some(x => x.type === "session_file_result"), false);
  assert.equal((await invoke("delete", { requireTrash: false })).code, "busy");
  const launching = await ctl.launch({ source: "remote", sessionId: id });
  assert.equal(launching.code, "busy");
  ctl.handleMessage(receipt(page));
  const result = await next;
  assert.equal(result.ok, true, result.code);
  assert.deepEqual(result.data, { deviceId: "computer", sessionId: id, fileRevision: row().fileRevision, name: "Saved note" });
  assert.notEqual(result.data.fileRevision, original);
  assert.equal(fs.existsSync(file), true);
  const last = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").at(-1));
  assert.equal(last.type, "session_info");
  assert.equal(last.parentId, "a2");
  assert.deepEqual(readArchive(file).messages.map(m => m.id), ["q1", "a1", "q2", "a2"]);
  assert.equal(ctl.sessionCommits.size + ctl.sessionWrites.size + ctl.sessionFiles.size, 0);
});

test("a failed catalog commit reports an unknown result and never appends the modification twice", async t => {
  const { ctl, file, socket, invoke, row, original } = await fixture(t);
  socket.acknowledge = false;
  const pending = invoke("rename", { name: "Recorded on disk" });
  const page = await pendingPage(ctl);
  ctl.handleMessage(receipt(page, { ok: false, code: "busy", retryAfterMs: 1000 }));
  assert.equal((await pending).code, "result_unknown");
  assert.equal(row().fileRevision, original);
  socket.acknowledge = true;
  await ctl.rescanOnce();
  assert.equal(row().name, "Recorded on disk");
  assert.equal(fs.readFileSync(file, "utf8").split("Recorded on disk").length - 1, 1);
  assert.equal((await invoke("rename", { fileRevision: original, name: "second" })).code, "revision_conflict");
});

test("file operations never consume paths, unsupported arguments, another device or old selectors", async t => {
  const { ctl, file, invoke, frames, request, original } = await fixture(t);
  const before = fs.readFileSync(file);
  for (const [action, bad] of [
    ["rename", { name: " " }], ["rename", { name: "x".repeat(201) }], ["rename", { name: "bad\nvalue" }],
    ["rename", { name: "new", sessionPath: file }], ["export", { format: "txt" }], ["export", { path: file }],
    ["export", { maxBytes: 10 }], ["delete", { requireTrash: false, pathHint: file }], ["delete", {}],
    ["fork", { entryId: ".." }], ["fork", { position: "at" }], ["fork", { entryId: "q1", position: "bad" }],
    ["delete", { requireTrash: 1 }], ["export", { sessionId: "../escape" }], ["rename", { name: "new", fileRevision: null }],
  ]) assert.equal((await invoke(action, bad)).code, "bad_args");
  for (const [action, args] of [["rename", { name: "new" }], ["delete", { requireTrash: false }], ["export", {}], ["fork", {}]]) {
    assert.equal((await invoke(action, { ...args, fileRevision: original + "a" })).code, "revision_conflict");
  }
  const total = frames.length;
  await ctl.handleMessage(request("export", { deviceId: "other" }));
  assert.equal(frames.length, total);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("text exports contain only visible active-branch text and explicit JSONL returns the whole file", async t => {
  const { invoke, file, original } = await fixture(t);
  const text = await invoke("export");
  assert.equal(text.ok, true, text.code);
  assert.equal(text.data.fileRevision, original);
  assert.equal(text.data.text, "[User]: Question one\n\n[Assistant]: Reply one\n\n[User]: Question two\n\n[Assistant]: Reply two");
  assert.equal(text.data.bytes, Buffer.byteLength(text.data.text));
  assert.equal(text.data.chars, text.data.text.length);
  const full = await invoke("export", { format: "jsonl" });
  assert.equal(full.ok, true, full.code);
  assert.equal(full.data.text, fs.readFileSync(file, "utf8"));
  assert.equal((await invoke("export", { binding: "f".repeat(32) })).code, "crypto_required");
});

test("a sealed export binds its bytes to this device, source, revision and viewer request", async t => {
  const key = crypto.randomBytes(32);
  const { ctl, invoke, file, id, original, frames } = await fixture(t, { key });
  const binding = "ab".repeat(16);
  assert.equal((await invoke("export")).code, "crypto_required");
  const result = await invoke("export", { binding, format: "jsonl" });
  assert.equal(result.ok, true, result.code);
  const sealed = result.data.text;
  assert.equal(sealed.enc, 1);
  const bytes = Buffer.from(sealed.ct, "base64");
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(-16));
  const payload = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]));
  assert.deepEqual(payload, {
    type: "session.export", deviceId: "computer", sessionId: id, fileRevision: original, format: "jsonl", binding,
    text: fs.readFileSync(file, "utf8"),
  });
  assert.equal(JSON.stringify(frames).includes("Question one"), false);
  assert.equal(JSON.stringify(frames).includes("private argument"), false);
  ctl.archiveAckKey = () => null;
  assert.equal((await invoke("export", { binding })).code, "crypto_required");
});

test("cold forks preserve the selected branch, exclude later messages and acknowledge only new-file metadata", async t => {
  const { ctl, invoke, file, folder, row, original } = await fixture(t, { project: true });
  const before = fs.readFileSync(file);
  for (const [args, ids] of [
    [{ entryId: "q1", position: "before" }, []],
    [{ entryId: "q2", position: "before" }, ["q1", "a1"]],
    [{ entryId: "abandoned", position: "at" }, ["q1", "a1", "abandoned"]],
    [{}, ["q1", "a1", "q2", "a2"]],
  ]) {
    const result = await invoke("fork", args);
    assert.equal(result.ok, true, result.code);
    const { session } = result.data;
    assert.equal(result.data.fileRevision, original);
    assert.equal(session.clearedAt, 0);
    assert.equal(session.parentSession, file);
    assert.equal(path.dirname(session.path), folder);
    assert.equal(session.fileRevision, row(session.id).fileRevision);
    assert.equal(session.messageCount, ids.length);
    assert.equal("firstMessage" in session, false);
    assert.equal(JSON.stringify(result.data).includes("Question"), false);
    assert.deepEqual(readArchive(session.path).messages.map(m => m.id), ids);
    assert.equal((await ctl.sessionLookup(session.id)).path, session.path);
  }
  assert.equal((await invoke("fork", { entryId: "missing" })).code, "not_found");
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readdirSync(folder).some(name => name.endsWith(".partial")), false);
});

test("online or launching sessions cannot be renamed or deleted and a snapshot remains readable", async t => {
  const { ctl, invoke, file, id, cwd } = await fixture(t);
  ctl.onlineRooms = [{ id, cwd, online: true }];
  assert.equal((await invoke("rename", { name: "wrong" })).code, "session_running");
  assert.equal((await invoke("delete", { requireTrash: false })).code, "session_running");
  assert.equal((await invoke("export")).ok, true);
  ctl.onlineRooms = [];
  ctl.startingSessionId = id;
  assert.equal((await invoke("delete", { requireTrash: false })).code, "session_running");
  assert.equal(fs.existsSync(file), true);
});

test("trash is never downgraded, explicit permanent removal waits for the matching deletion receipt", async t => {
  const { ctl, invoke, file, id, frames, socket, original } = await fixture(t);
  assert.equal((await invoke("delete", { requireTrash: true })).code, "trash_unavailable");
  ctl.advertisedTrash = true;
  assert.equal((await invoke("delete", { requireTrash: false })).code, "trash_unavailable");
  assert.equal(fs.existsSync(file), true);
  ctl.advertisedTrash = false;
  socket.acknowledge = false;
  const pending = invoke("delete", { requireTrash: false });
  const page = await pendingPage(ctl);
  assert.deepEqual(page.removed, [id]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(ctl.publishedSessions.has(id), true);
  ctl.handleMessage(receipt(page));
  assert.deepEqual((await pending).data, { sessionId: id, deviceId: "computer", fileRevision: original, method: "unlink" });
  assert.equal(ctl.publishedSessions.has(id), false);
  assert.equal((await invoke("delete", { requireTrash: false })).code, "not_found");
  assert.equal(frames.filter(x => x.removed?.includes(id)).length, 1);
});

test("a real trash process moves the selected file instead of permanently unlinking it", async t => {
  const { ctl, invoke, file, root } = await fixture(t);
  const destination = path.join(root, "saved");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  ctl.env.PATH = bin;
  ctl.env.SAVED_FILE = destination;
  if (process.platform === "win32") {
    ctl.env.SystemRoot = process.env.SystemRoot;
    fs.writeFileSync(path.join(bin, "trash.cmd"), '@echo off\r\nmove /Y "%~1" "%SAVED_FILE%" >nul\r\n');
  } else fs.writeFileSync(path.join(bin, "trash"), '#!/bin/sh\n/bin/mv -- "$1" "$SAVED_FILE"\n', { mode: 0o700 });
  const result = await invoke("delete", { requireTrash: true });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.data.method, "trash");
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(destination), true);
});

// A revision conflict schedules catalog reconciliation. Keep each initial
// selection independent so another case's refresh cannot retire it early.
test("a duplicate session file prevents renaming either copy", async t => {
  const { invoke, file, folder, id, original } = await fixture(t, { project: true });
  const duplicate = path.join(folder, "456_" + id + ".jsonl");
  const contents = fs.readFileSync(file);
  fs.copyFileSync(file, duplicate);
  assert.equal((await invoke("rename", { name: "other", fileRevision: original })).code, "revision_conflict");
  assert.deepEqual(fs.readFileSync(file), contents);
  assert.deepEqual(fs.readFileSync(duplicate), contents);
});

test("a same-size rewrite with the old mtime cannot be deleted using the listed revision", async t => {
  const { ctl, invoke, file, original, row } = await fixture(t, { project: true });
  const old = fs.statSync(file);
  const changed = fs.readFileSync(file, "utf8").replace("Question one", "Question two");
  fs.writeFileSync(file, changed);
  fs.utimesSync(file, old.atime, old.mtime);
  const selection = { requireTrash: false, fileRevision: original };
  assert.equal((await invoke("delete", selection)).code, "revision_conflict");
  await ctl.publishLibrary();
  assert.notEqual(row().fileRevision, original);
  assert.equal((await invoke("delete", selection)).code, "revision_conflict");
  assert.equal(fs.readFileSync(file, "utf8"), changed);
});

for (const moved of [true, false]) {
  const cause = moved ? "changing the selected project folder" : "removing a session file";
  test(cause + " blocks the listed revision before and after a catalog refresh", async t => {
    const { ctl, invoke, file, config, row, original } = await fixture(t, { project: true });
    if (moved) fs.writeFileSync(config, '{"sessionDir":"new-folder"}');
    else fs.unlinkSync(file);
    const selection = { fileRevision: original };
    assert.equal((await invoke("export", selection)).code, moved ? "session_outside_root" : "revision_conflict");
    await ctl.publishLibrary();
    assert.equal(row(), undefined);
    assert.equal((await invoke("export", selection)).code, "not_found");
    assert.equal(fs.existsSync(file), moved);
  });
}

test("session file and directory links are refused before content can be read or written", async t => {
  const { file, root, folder, invoke } = await fixture(t);
  const outside = path.join(root, "other");
  fs.linkSync(file, outside);
  assert.equal((await invoke("export")).code, "session_outside_root");
  fs.unlinkSync(outside);
  const moved = path.join(root, "moved");
  fs.renameSync(folder, moved);
  fs.symlinkSync(moved, folder, "junction");
  assert.equal((await invoke("delete", { requireTrash: false })).code, "session_outside_root");
  assert.equal(fs.existsSync(file), true);
});

test("simultaneous local edits are serialized, and cancellation or losing the socket before commit produces no output", async t => {
  const { ctl, request, invoke, frames, file, agentDir } = await fixture(t);
  const lockDir = path.join(agentDir, "session-edits");
  fs.mkdirSync(lockDir);
  const lock = acquireProcessLock(path.join(lockDir, crypto.createHash("sha256").update(file).digest("hex") + ".lock"));
  try { assert.equal((await invoke("rename", { name: "later" })).code, "busy"); }
  finally { lock.release(); }
  const frame = request("export");
  const exporting = ctl.handleMessage(frame);
  ctl.handleMessage({ type: "session_file_cancel", requestId: frame.requestId, deviceId: ctl.deviceId });
  await exporting;
  const original = fs.readFileSync(file);
  const stale = request("delete", { requireTrash: false });
  const pending = ctl.handleMessage(stale);
  connectCatalog(ctl, frames);
  await pending;
  assert.equal(frames.some(x => [frame.requestId, stale.requestId].includes(x.requestId)), false);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(ctl.sessionWrites.size, 0);
});

test("a source changed just before publishing a fork leaves no partial file or stale branch", async t => {
  const { invoke, file, folder } = await fixture(t);
  const sync = fs.fsyncSync;
  let replaced = false;
  t.mock.method(fs, "fsyncSync", fd => {
    sync(fd);
    if (!replaced && fs.readdirSync(folder).some(name => name.endsWith(".partial"))) {
      replaced = true;
      fs.appendFileSync(file, "\n" + JSON.stringify(message("a3", "a2", "assistant", "late")));
    }
  });
  assert.equal((await invoke("fork")).code, "revision_conflict");
  assert.equal(replaced, true);
  assert.deepEqual(fs.readdirSync(folder), [path.basename(file)]);
});

test("exports reject oversized or corrupt content without returning prefixes, while a large valid cold fork streams", async t => {
  const large = "a".repeat(8 * 1024 * 1024 + 20);
  const { invoke, file, ctl } = await fixture(t, { rows: [...branch, message("long", "a2", "assistant", large)] });
  for (const format of ["text", "jsonl"]) {
    const reply = await invoke("export", { format });
    assert.equal(reply.code, "payload_too_large");
    assert.equal("data" in reply, false);
  }
  const fork = await invoke("fork", { entryId: "a1" });
  assert.equal(fork.ok, true, fork.code);
  assert.equal(fork.data.session.messageCount, 2);
  fs.appendFileSync(file, "\n{incomplete");
  await ctl.rescanOnce();
  const before = fs.statSync(file).size;
  assert.equal((await invoke("rename", { name: "wrong" })).code, "internal");
  assert.equal((await invoke("fork")).code, "internal");
  assert.equal(fs.statSync(file).size, before);
});

test("a confirmed deletion in custom-only history does not wait for a nonexistent default directory", async t => {
  const { ctl, invoke, id, file, frames, agentDir } = await fixture(t, { project: true });
  assert.equal(fs.existsSync(path.join(agentDir, "sessions")), false);
  assert.equal(ctl.libraryIncomplete, false);
  const reply = await invoke("delete", { requireTrash: false });
  assert.equal(reply.ok, true, reply.code);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(frames.filter(x => x.removed).map(x => x.removed), [[id]]);
});

test("a malformed unrelated JSONL document cannot suppress a confirmed targeted removal", async t => {
  const { ctl, folder, id, invoke, frames } = await fixture(t);
  fs.writeFileSync(path.join(folder, "other.jsonl"), "{broken");
  await ctl.rescanOnce();
  assert.equal(ctl.libraryIncomplete, true);
  assert.equal((await invoke("delete", { requireTrash: false })).ok, true);
  assert.deepEqual(frames.filter(x => x.removed).map(x => x.removed), [[id]]);
});

const exportRows = () => [
  message("q", null, "user", "Opening question"),
  message("tool", "q", "toolResult", "tool output ".repeat(12000)),
  message("draft", "q", "assistant", "Other branch"),
  message("a", "tool", "assistant", "Visible answer 🎯"),
];
const visible = "[User]: Opening question\n\n[Assistant]: Visible answer 🎯";

// Schedule ordinary UI actions when the first data block has been read.
// The much smaller header checks are independent of the export body.
function observeExport(t, during) {
  const read = fs.readSync;
  let count = 0;
  t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    if (n >= 65536 && args[4] === 0 && ++count === 1 && during) setImmediate(during);
    return n;
  });
  return () => count;
}

test("simultaneous exports read once and seal each remaining viewer's own request after the first leaves", async t => {
  const key = crypto.randomBytes(32);
  const { ctl, request, frames, invoke } = await fixture(t, { key, rows: exportRows() });
  const input = ["a", "b", "c"].map(letter => request("export", { binding: letter.repeat(32) }));
  const reads = observeExport(t, () => ctl.handleMessage({
    type: "session_file_cancel", deviceId: ctl.deviceId, requestId: input[0].requestId,
  }));
  await Promise.all(input.map(frame => ctl.handleMessage(frame)));
  assert.equal(reads(), 1);
  const replies = frames.filter(frame => frame.type === "session_file_result");
  assert.equal(replies.length, 2);
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  for (const expected of input.slice(1)) {
    const reply = replies.find(x => x.requestId === expected.requestId);
    assert.ok(reply?.ok);
    assert.equal(reply.data.text.enc, 1);
    const body = openAckJson(key, reply.data.text.ct);
    assert.equal(body.binding, expected.binding);
    assert.equal(body.text, visible);
    assert.equal(body.fileRevision, expected.fileRevision);
  }
  assert.equal(ctl.sessionFiles.size, 0);
  assert.ok((await invoke("export", { binding: "d".repeat(32) })).ok);
  assert.equal(reads(), 2, "a completed export is not retained");
});

test("plain text and JSONL exports preserve independent contents, original line endings and active branch", async t => {
  const { ctl, request, frames, file } = await fixture(t, { rows: exportRows() });
  const original = "\uFEFF" + fs.readFileSync(file, "utf8").replaceAll("\n", "\r\n") + "\r\n";
  fs.writeFileSync(file, original);
  await ctl.rescanOnce();
  const reads = observeExport(t);
  const messages = [request("export", { format: "text" }), request("export", { format: "jsonl" })];
  await Promise.all(messages.map(frame => ctl.handleMessage(frame)));
  assert.equal(reads(), 2);
  for (const frame of messages) {
    const result = frames.find(value => value.requestId === frame.requestId);
    assert.ok(result?.ok, result?.code);
    assert.equal(result.data.format, frame.format);
    assert.equal(result.data.text, frame.format === "text" ? visible : original);
  }
  assert.equal(ctl.sessionFiles.size, 0);
});

test("the last viewer closing a download clears every pending export without a late result", async t => {
  const { ctl, request, frames } = await fixture(t, { rows: exportRows() });
  const input = [request("export"), request("export")];
  const reads = observeExport(t, () => {
    for (const { requestId, deviceId } of input) ctl.handleMessage({ type: "session_file_cancel", requestId, deviceId });
  });
  await Promise.all(input.map(frame => ctl.handleMessage(frame)));
  assert.equal(reads(), 1);
  assert.equal(ctl.sessionFiles.size, 0);
  assert.equal(frames.some(f => f.type === "session_file_result"), false);
});

test("closing the computer during an export releases its readers", async t => {
  const { ctl, request, frames } = await fixture(t, { rows: exportRows() });
  const reads = observeExport(t, () => ctl.shutdown());
  await Promise.all([request("export"), request("export")].map(frame => ctl.handleMessage(frame)));
  assert.equal(reads(), 1);
  assert.equal(ctl.sessionFiles.size, 0);
  assert.equal(frames.some(f => f.type === "session_file_result"), false);
});

test("a local project history move during export is observed before replying to either reader", async t => {
  const { ctl, cwd, config, invoke } = await fixture(t, { rows: exportRows(), project: true });
  fs.mkdirSync(path.join(cwd, "recent"));
  const reads = observeExport(t, () => fs.writeFileSync(config, JSON.stringify({ sessionDir: "recent" })));
  const results = await Promise.all([invoke("export"), invoke("export")]);
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.code, "session_outside_root");
    assert.equal(result.data, undefined);
  }
  assert.equal(reads(), 1);
  assert.equal(ctl.sessionFiles.size, 0);
  fs.writeFileSync(config, JSON.stringify({ sessionDir: "history" }));
  assert.equal((await invoke("export")).data.text, visible);
  assert.equal(reads(), 2);
});

test("leaving a multi-chunk text export closes the file without reading its tail", async t => {
  const rows = exportRows();
  rows[1].message.content = "earlier output ".repeat(100000);
  const { ctl, request, frames, file } = await fixture(t, { rows });
  const size = fs.statSync(file).size;
  const start = request("export");
  const read = fs.readSync, close = fs.closeSync;
  let active, consumed = 0, stopped = false;
  t.mock.method(fs, "readSync", (fd, ...args) => {
    const n = read(fd, ...args);
    if (n >= 65536 && !active) {
      active = fd;
      setImmediate(() => ctl.handleMessage({
        type: "session_file_cancel", deviceId: ctl.deviceId, requestId: start.requestId,
      }));
    }
    if (fd === active) consumed += n;
    return n;
  });
  t.mock.method(fs, "closeSync", fd => {
    if (fd === active) stopped = true;
    return close(fd);
  });
  await ctl.handleMessage(start);
  assert.ok(consumed > 0 && consumed < size);
  assert.ok(stopped);
  assert.equal(ctl.sessionFiles.size, 0);
  assert.equal(frames.some(frame => frame.requestId === start.requestId), false);
});
