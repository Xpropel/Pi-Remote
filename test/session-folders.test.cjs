"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { AttachController, normalizeDir } = require("../deploy/attach.cjs");
const { restartSession } = require("../deploy/lib/managed-pi.cjs");
const history = require("../deploy/lib/session-folders.cjs");

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "private-session-folders-")));
  const profile = path.join(base, "agent");
  const cwd = path.join(base, "First project");
  const other = path.join(base, "Second project");
  const custom = path.join(base, "Saved chats");
  for (const dir of [cwd, other, custom, profile, path.join(profile, "sessions")]) fs.mkdirSync(dir);
  const env = { HOME: base, PI_CODING_AGENT_DIR: profile };
  const ctl = new AttachController({
    platform: process.platform, deviceId: "pc", accountId: "admin", env, projects: [cwd, other],
    launcher: "hidden", attachFile: path.join(profile, "window.json"), exitHome: base,
    writeOut: () => {}, status: false,
  });
  const frames = [];
  ctl.authed = true;
  ctl.previewOnDemand = true;
  ctl.ws = { readyState: 1, send(raw) { frames.push(JSON.parse(raw)); } };
  t.after(() => {
    ctl.stopRescan();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const list = () => frames.flatMap(f => f.sessions || []).map(entry => entry.id);
  const configure = (folder, sessionDir) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "settings.json"), JSON.stringify({ sessionDir }));
  };
  function save(dir, id, project = cwd, filename = "2026-12-01T10-04-02-017Z_" + id + ".jsonl") {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, filename);
    fs.writeFileSync(file, [
      { type: "session", version: 3, id, cwd: project },
      { type: "message", id: "a", parentId: null, message: { role: "user", content: "Personal note" } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    return file;
  }
  return { base, cwd, other, profile, custom, env, ctl, list, frames, configure, save };
}

for (const mode of ["default", "env", "profile", "relative", "project"]) {
  test("history lookup, index, file operations and restart agree in " + mode + " storage", async t => {
    const { cwd, env, ctl, profile, custom, save, configure, list, frames } = setup(t);
    const folder = mode === "default" ? path.join(profile, "sessions", "--first--")
      : ["project", "relative"].includes(mode) ? path.join(cwd, "Saved chats") : custom;
    if (mode === "profile") configure(profile, folder);
    if (mode === "relative") configure(profile, "Saved chats");
    if (mode === "project") configure(path.join(cwd, ".pi"), "Saved chats");
    if (mode === "env") env.PI_CODING_AGENT_SESSION_DIR = folder;
    const id = "my_first_session";
    const file = save(folder, id);
    await ctl.publishLibrary();
    assert.deepEqual(list(), [id]);
    assert.equal((await ctl.sessionLookup(id)).path, file);
    assert.equal(ctl.resolveSessionFileInRoot(file).realFile, file);
    const locate = () => history.locate(history.folders(ctl), id, file);
    assert.deepEqual(locate(), { ok: true, file });
    const result = restartSession(ctl, id, { cwd, sessionFile: file, source: "remote" });
    assert.equal(result.path, file);
    fs.renameSync(file, file + ".saved");
    const copy = save(folder, id, cwd, "123_" + id + ".jsonl");
    assert.equal(restartSession(ctl, id, result).ok, false);
    assert.equal(restartSession(ctl, id, { cwd, sessionFile: file, source: "remote" }).ok, false);
    fs.renameSync(file + ".saved", file);
    assert.equal(locate().ok, false);
    assert.equal(await ctl.sessionLookup(id), null);
    fs.unlinkSync(copy);
    assert.equal(locate().file, file);
    fs.unlinkSync(file);
    await ctl.rescanOnce();
    assert.deepEqual(frames.flatMap(f => f.removed || []), [id]);
  });
}

test("explicit environment overrides project and user defaults, including legacy nested history", async t => {
  const { cwd, env, ctl, profile, custom, save, configure, list } = setup(t);
  env.PI_CODING_AGENT_SESSION_DIR = custom;
  configure(profile, "ignored");
  configure(path.join(cwd, ".pi"), "ignored");
  save(path.join(cwd, "ignored"), "wrong");
  save(custom, "recent");
  save(path.join(custom, "--older--"), "older");
  await ctl.publishLibrary();
  assert.deepEqual(list().sort(), ["older", "recent"]);
  assert.equal(await ctl.sessionLookup("wrong"), null);
  save(path.join(custom, "--older--"), "recent");
  assert.equal(await ctl.sessionLookup("recent"), null);
  assert.equal(history.locate(history.folders(ctl), "recent").ok, false);
});

test("non-Pi JSONL files do not become sessions or prevent unrelated removals", async t => {
  const { ctl, profile, custom, save, configure, list, frames } = setup(t);
  configure(profile, custom);
  const file = save(custom, "previous");
  const keep = save(custom, "keep");
  const data = path.join(custom, "notes.jsonl");
  fs.writeFileSync(data, '{"type":"record","id":"notes"}\n');
  await ctl.publishLibrary();
  assert.deepEqual(list().sort(), ["keep", "previous"]);
  assert.ok(!ctl.resolveSessionFileInRoot(data).ok);
  assert.equal(ctl.libraryIncomplete, false);
  fs.unlinkSync(file);
  fs.writeFileSync(keep, "{");
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []), ["previous"]);
  assert.ok(ctl.publishedIds.has("keep"));
  assert.equal(await ctl.sessionLookup("keep"), null);
  assert.ok(!ctl.resolveSessionFileInRoot(keep).ok);
});

test("project settings cannot publish another project or authorize a folder outside the workspace", async t => {
  const { cwd, ctl, other, custom, save, configure, list } = setup(t);
  const settings = path.join(cwd, ".pi");
  const selected = path.join(cwd, "history");
  configure(settings, "history");
  save(selected, "mine");
  const unlisted = save(selected, "not_mine", other);
  await ctl.publishLibrary();
  assert.deepEqual(list(), ["mine"]);
  assert.ok(!ctl.resolveSessionFileInRoot(unlisted).ok);
  assert.equal(await ctl.sessionLookup("not_mine"), null);
  configure(settings, custom);
  const outside = save(custom, "external");
  assert.equal(await ctl.sessionLookup("external"), null);
  assert.ok(!ctl.resolveSessionFileInRoot(outside).ok);
  assert.ok(!restartSession(ctl, "external", { cwd, source: "remote" }).ok);
  // Only the locally verified live process can supply the original file.
  const recovery = restartSession(ctl, "external", { cwd, source: "remote", sessionFile: outside });
  assert.equal(recovery.path, outside);
  assert.equal((await ctl.planLaunch({ sessionId: "external", source: "remote", resume: recovery })).sessionPath, outside);
  configure(settings, "history");
  assert.equal(restartSession(ctl, "external", recovery).ok, false);
});

test("unreadable configuration never publishes or edits default history by accident", async t => {
  const { ctl, profile, save, list } = setup(t);
  const file = save(path.join(profile, "sessions", "--first--"), "private");
  fs.writeFileSync(path.join(profile, "settings.json"), "{");
  await ctl.publishLibrary();
  assert.deepEqual(list(), []);
  assert.ok(ctl.libraryIncomplete);
  assert.equal(await ctl.sessionLookup("private"), null);
  assert.equal(ctl.resolveSessionFileInRoot(file).ok, false);
});

test("a live tmux prompt cannot start a second pane merely because ten minutes elapsed", async t => {
  const { cwd, ctl } = setup(t);
  const name = "pi-test-abcdefgh1234";
  const key = normalizeDir(cwd);
  ctl.spawnedByCwd.set(key, { at: Date.now() - 660_000, cwd, tmuxSession: name });
  let alive = true;
  ctl.tmuxAlive = session => session === name && alive;
  const pending = await ctl.planLaunch({ cwd, source: "remote" });
  assert.equal(pending.status, "already_running");
  assert.equal(pending.data.tmuxSession, name);
  alive = false;
  assert.equal((await ctl.planLaunch({ cwd, source: "remote" })).status, "spawn");
});

test("a project with a custom directory stops publishing the previous default copy", async t => {
  const { ctl, cwd, profile, list, save, configure } = setup(t);
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const archived = save(path.join(profile, "sessions", encodeCwdDir(cwd)), "before");
  configure(path.join(cwd, ".pi"), "recent");
  const current = save(path.join(cwd, "recent"), "after");
  await ctl.publishLibrary();
  assert.deepEqual(list(), ["after"]);
  assert.equal(ctl.resolveSessionFileInRoot(archived).ok, false);
  assert.equal(await ctl.sessionLookup("before"), null);
  assert.equal((await ctl.sessionLookup("after")).path, current);
  assert.ok(fs.existsSync(archived));
});

test("blank Pi settings mean defaults and unreadable settings cannot select a different account", async t => {
  const { ctl, profile, cwd, custom, save, list } = setup(t);
  const file = path.join(profile, "settings.json");
  fs.writeFileSync(file, "\uFEFF \r\n");
  const original = save(path.join(profile, "sessions", "--first--"), "start");
  save(custom, "unrelated");
  await ctl.publishLibrary();
  assert.deepEqual(list(), ["start"]);
  assert.equal((await ctl.sessionLookup("start")).path, original);
  const projectFile = path.join(cwd, ".pi", "settings.json");
  fs.mkdirSync(path.dirname(projectFile));
  fs.writeFileSync(projectFile, "  \n");
  assert.equal((await ctl.sessionLookup("start")).path, original);
  fs.writeFileSync(file, Buffer.from([123,34,120,34,58,34,254,34,125]));
  assert.equal(await ctl.sessionLookup("start"), null);
  assert.equal(await ctl.sessionLookup("unrelated"), null);
  assert.ok(fs.existsSync(original));
});

test("the launcher's explicit temporary Pi profile wins over the caller's default", async t => {
  const { cwd, env, profile, other, save } = setup(t);
  const selected = path.join(other, "separate profile");
  save(path.join(profile, "sessions", "--work--"), "wrong");
  const mine = save(path.join(selected, "sessions", "--work--"), "mine");
  const ctl = new AttachController({
    platform: process.platform, env, launcher: "hidden", deviceId: "pc", projects: [cwd],
    agentDir: selected, attachFile: path.join(selected, "attach.json"), status: false, writeOut: () => {},
  });
  assert.equal(await ctl.sessionLookup("wrong"), null);
  assert.equal((await ctl.sessionLookup("mine")).path, mine);
});

test("changing the history root never sends an explicit deletion for the old scope", async t => {
  const { ctl, profile, cwd, custom, save, configure, frames } = setup(t);
  const original = save(path.join(profile, "sessions", "--project--"), "original", cwd);
  save(custom, "custom", cwd);
  ctl.manifestBatch = { pageBytes: 4096, maxRows: 500, maxParts: 32, maxBytes: 1024 * 1024 };
  await ctl.publishLibrary();
  assert.ok(ctl.publishedPaths.has("original"));
  configure(profile, custom);
  frames.length = 0;
  await ctl.publishLibrary();
  await ctl.rescanOnce();
  assert.equal(frames[0].coverage, "flat");
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.ok(fs.existsSync(original));
  assert.ok(!ctl.publishedPaths.has("original"), "old location is no longer available for preview");
  assert.ok(ctl.publishedPaths.has("custom"));
  frames.length = 0;
  fs.unlinkSync(path.join(profile, "settings.json"));
  await ctl.publishLibrary();
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.equal(frames[0].coverage, "tree");
  assert.ok(ctl.publishedPaths.has("original"));
});

test("a full multi-page scan cannot publish an independent removal until the matching commit is confirmed", async t => {
  const { ctl, profile, save, frames } = setup(t);
  const folder = path.join(profile, "sessions", "--project--");
  const original = save(folder, "original");
  for (let i = 0; i < 32; i++) save(folder, "doc-" + i);
  ctl.manifestBatch = { pageBytes: 2200, maxRows: 500, maxParts: 32, maxBytes: 1024 * 1024 };
  await ctl.publishLibrary();
  assert.ok(frames.length > 1 && frames.every(frame => frame.batch));
  const old = frames[0].batch.id;
  fs.unlinkSync(original);
  frames.length = 0;
  await ctl.publishLibrary();
  assert.ok(frames.every(frame => frame.batch && !frame.removed));
  const current = frames[0].batch.id;
  ctl.handleMessage({ type: "session_manifest_applied", deviceId: ctl.deviceId, batchId: old });
  assert.equal(ctl.pendingLibraryAck.id, current);
  assert.ok(ctl.publishedIds.has("original"));
  // The same file returned before confirmation. An old delete list
  // would now erase live data from the index.
  save(folder, "original");
  ctl.handleMessage({ type: "session_manifest_applied", deviceId: ctl.deviceId, batchId: current });
  await ctl.libraryScan?.promise;
  assert.equal(ctl.pendingLibraryAck, null);
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.ok(ctl.publishedPaths.has("original"));
});

test("constrained manifest budgets apply to UTF-8 incremental titles, removals and archive previews", async t => {
  const { ctl, frames } = setup(t);
  ctl.manifestBatch = { pageBytes: 1900, maxRows: 500, maxParts: 32, maxBytes: 1024 * 1024 };
  const api = require("../deploy/lib/attach-library.cjs");
  const ids = Array.from({ length: 205 }, (_, i) => "session-" + i);
  for (const id of ids) ctl.publishedIds.add(id);
  assert.ok(api.sendRemoved(ctl, ids));
  assert.deepEqual(frames.flatMap(frame => frame.removed), ids);
  assert.equal(ctl.publishedIds.size, 0);
  const title = "很长的名字🌱".repeat(200);
  const row = { id: "title", name: title, path: "/folder/one.jsonl", cwd: "/work" };
  assert.ok(api.sendUpdate(ctl, row, "/folder"));
  assert.equal(row.name, title);
  const entry = frames.at(-1).sessions[0];
  assert.ok(entry.name.endsWith("…") && !entry.name.includes("\uFFFD"));
  assert.equal(entry.path, row.path);
  const preview = { id: "summary", messages: Array.from({ length: 20 }, (_, i) => ({ role: "user", text: "Context ".repeat(45) + i })) };
  assert.equal(api.sendArchiveBody(ctl, preview, "op1"), null);
  const short = frames.at(-1).session;
  assert.ok(short.truncated && short.messages.length > 0);
  assert.equal(short.messages.length + short.omitted, 20);
  assert.deepEqual(short.messages.at(-1), preview.messages.at(-1));
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  assert.equal(api.sendArchiveBody(ctl, preview, "op2"), null);
  assert.equal(frames.at(-1).session.enc, 1);
  assert.ok(!JSON.stringify(frames.at(-1)).includes("Context"));
  const before = frames.length;
  assert.equal(api.sendArchiveBody(ctl, { id: "huge", messages: [{ role: "user", text: title }] }, "op3"), "payload_too_large");
  assert.equal(frames.length, before);
  assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 1900));
});

test("an in-place Pi file replacement retires only its prior ID and keeps scanning other folders", async t => {
  const { ctl, cwd, profile, save, frames } = setup(t);
  const first = path.join(profile, "sessions", "--one--");
  const second = path.join(profile, "sessions", "--two--");
  const file = save(first, "before");
  const other = save(second, "delete-first");
  const last = save(second, "delete-next");
  await ctl.publishLibrary();
  frames.length = 0;
  save(first, "after", cwd, path.basename(file));
  fs.unlinkSync(other);
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []).sort(), ["before", "delete-first"]);
  assert.equal(ctl.publishedFiles.get(file)?.id, "after");
  assert.equal(ctl.publishedPaths.get("after"), file);
  assert.ok(!ctl.publishedPaths.has("before"));
  fs.unlinkSync(last);
  frames.length = 0;
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []), ["delete-next"]);
  assert.deepEqual([...ctl.publishedIds], ["after"]);
  assert.equal(ctl.libraryIncomplete, false);
});
