"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { AttachController, normalizeDir } = require("../deploy/attach.cjs");
const { restartSession } = require("../deploy/lib/managed-pi.cjs");
const history = require("../deploy/lib/session-folders.cjs");
const library = require("../deploy/lib/attach-library.cjs");
function readable(ctl, file) {
  const item = ctl.publishedFiles.get(file);
  return !!item && !!library.authorized(ctl, history.folders(ctl), item.id, item.row.fileRevision, library.contentMode(ctl)).record;
}
const { connectCatalog, receipt, preview } = require("./helpers/attach-v5.cjs");
const { setImmediate: nextTurn } = require("node:timers/promises");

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
  connectCatalog(ctl, frames);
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
    assert.equal(readable(ctl, file), true);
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
  assert.ok(!readable(ctl, data));
  assert.equal(ctl.libraryIncomplete, false);
  fs.unlinkSync(file);
  fs.writeFileSync(keep, "{");
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []), []);
  assert.equal(ctl.libraryIncomplete, true);
  assert.ok(ctl.publishedSessions.has("keep"));
  assert.equal(await ctl.sessionLookup("keep"), null);
  assert.ok(!readable(ctl, keep));
  save(custom, "keep");
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []), ["previous"]);
  assert.equal(ctl.libraryIncomplete, false);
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
  assert.ok(!readable(ctl, unlisted));
  assert.equal(await ctl.sessionLookup("not_mine"), null);
  configure(settings, custom);
  const outside = save(custom, "external");
  assert.equal(await ctl.sessionLookup("external"), null);
  assert.ok(!readable(ctl, outside));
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
  assert.equal(readable(ctl, file), false);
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
  assert.equal(readable(ctl, archived), false);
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
  ctl.manifestBatch.pageBytes = 4096;
  await ctl.publishLibrary();
  assert.ok(ctl.publishedSessions.has("original"));
  configure(profile, custom);
  frames.length = 0;
  await ctl.publishLibrary();
  await ctl.rescanOnce();
  assert.equal(frames[0].coverage, "flat");
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.ok(fs.existsSync(original));
  assert.ok(!ctl.publishedSessions.has("original"), "old location is no longer available for preview");
  assert.ok(ctl.publishedSessions.has("custom"));
  frames.length = 0;
  fs.unlinkSync(path.join(profile, "settings.json"));
  await ctl.publishLibrary();
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.equal(frames[0].coverage, "tree");
  assert.ok(ctl.publishedSessions.has("original"));
});

test("a full multi-page scan cannot publish an independent removal until the matching commit is confirmed", async t => {
  const { ctl, profile, save, frames } = setup(t);
  const folder = path.join(profile, "sessions", "--project--");
  const original = save(folder, "original");
  for (let i = 0; i < 32; i++) save(folder, "doc-" + i);
  ctl.manifestBatch.pageBytes = 2200;
  await ctl.publishLibrary();
  assert.ok(frames.length > 1 && frames.every(frame => frame.batch));
  const old = receipt(frames.at(-1));
  fs.unlinkSync(original);
  frames.length = 0;
  ctl.ws.acknowledge = false;
  const scan = ctl.publishLibrary();
  await until(() => frames.length && frames.length === frames[0].batch.count);
  assert.ok(frames.every(frame => frame.batch && !frame.removed && frame.coverage === "listed"));
  const current = receipt(frames.at(-1));
  ctl.handleMessage(old);
  ctl.handleMessage({ ...current, generation: "2d".repeat(16) });
  ctl.handleMessage({ ...current, sequence: 0 });
  assert.equal(ctl.pendingLibraryAck.id, current.batchId);
  assert.ok(ctl.publishedSessions.has("original"));
  // Restore before acknowledging the new index. There must be no stale
  // deletion even before the next scheduled observation runs.
  save(folder, "original");
  ctl.ws.acknowledge = true;
  ctl.handleMessage(current);
  await scan;
  assert.equal(ctl.pendingLibraryAck, null);
  await ctl.rescanOnce();
  assert.ok(frames.every(frame => !frame.removed?.length));
  assert.ok(ctl.publishedSessions.has("original"));
});

async function until(test) {
  const expiry = performance.now() + 2000;
  while (!test()) {
    if (performance.now() > expiry) throw new Error("Expected session frame did not arrive");
    await nextTurn();
  }
}

test("the byte budget includes UTF-8 titles, explicit removals and sealed preview envelopes", async t => {
  const { ctl, frames, profile, save } = setup(t);
  ctl.manifestBatch.pageBytes = 1900;
  const folder = path.join(profile, "sessions", "--first--");
  const files = Array.from({ length: 205 }, (_, i) => save(folder, "session-" + i));
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, files.length);
  for (const file of files) fs.unlinkSync(file);
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(frame => frame.removed || []).sort(),
    files.map((_, i) => "session-" + i).sort());
  assert.equal(ctl.publishedSessions.size, 0);
  assert.ok(frames.filter(frame => frame.removed).length > 1);
  const title = "很长的名字🌱".repeat(200);
  const file = save(folder, "title");
  fs.appendFileSync(file, JSON.stringify({ type: "session_info", name: title }) + "\n");
  await ctl.rescanOnce();
  const entry = frames.at(-1).sessions[0];
  assert.ok(entry.name.endsWith("…") && !entry.name.includes("\uFFFD"));
  assert.equal(entry.path, file);
  assert.ok(fs.readFileSync(file, "utf8").includes(title));
  const summary = save(folder, "summary");
  const text = "Context ".repeat(45);
  for (let i = 0; i < 20; i++) {
    fs.appendFileSync(summary, JSON.stringify({ type: "message", id: String(i), parentId: i ? String(i - 1) : "a",
      message: { role: "assistant", content: text + i } }) + "\n");
  }
  await ctl.rescanOnce();
  await preview(ctl, "summary", "op1");
  const short = frames.at(-1).session;
  assert.ok(short.truncated && short.messages.length > 0);
  assert.equal(short.messages.length + short.omitted, 21);
  assert.equal(short.messages.at(-1).text, text + 19);
  ctl.archiveAckKey = () => Buffer.alloc(32, 7);
  await ctl.rescanOnce();
  await preview(ctl, "summary", "op2");
  assert.equal(frames.at(-1).session.enc, 1);
  assert.ok(!JSON.stringify(frames.at(-1)).includes("Context"));
  fs.appendFileSync(summary, JSON.stringify({ type: "message", id: "big", parentId: "19",
    message: { role: "user", content: title } }) + "\n");
  await ctl.rescanOnce();
  await preview(ctl, "summary", "op3");
  assert.equal(frames.at(-1).code, "payload_too_large");
  assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 1900));
});

test("a directory timestamp shared by consecutive edits cannot hide additions or replacements", async t => {
  const { profile, save, ctl, frames } = setup(t);
  const folder = path.join(profile, "sessions", "--shared-tick--");
  const old = save(folder, "before");
  // Two updates can land in a single filesystem timestamp tick. Freeze
  // only the directory observation, leaving real file revisions intact.
  const stat = fs.lstatSync;
  const fixed = stat(folder), precise = stat(folder, { bigint: true });
  t.mock.method(fs, "lstatSync", (file, options) =>
    file === folder ? (options?.bigint ? precise : fixed) : stat(file, options));
  await ctl.publishLibrary();
  frames.length = 0;
  fs.unlinkSync(old);
  save(folder, "newone");
  await ctl.rescanOnce();
  assert.deepEqual([...ctl.publishedSessions.keys()], ["newone"]);
  assert.deepEqual(frames.flatMap(frame => frame.removed || []), ["before"]);
  assert.equal(ctl.libraryIncomplete, false);
  save(folder, "another");
  frames.length = 0;
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(frame => frame.sessions.map(row => row.id)), ["another"]);
  assert.equal(ctl.publishedSessions.size, 2);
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
  assert.equal(ctl.publishedSessions.get("after").file, file);
  assert.ok(!ctl.publishedSessions.has("before"));
  fs.unlinkSync(last);
  frames.length = 0;
  await ctl.rescanOnce();
  assert.deepEqual(frames.flatMap(f => f.removed || []), ["delete-next"]);
  assert.deepEqual([...ctl.publishedSessions.keys()], ["after"]);
  assert.equal(ctl.libraryIncomplete, false);
});

test("ordinary project catalogs read the header and index from a single file open at every size", async t => {
  const { ctl, cwd, profile, save } = setup(t);
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const folder = path.join(profile, "sessions", encodeCwdDir(cwd));
  ctl.sessionAccess = "projects";
  const files = new Map();
  for (const [id, size] of [["note", 80], ["long-header", 1024], ["medium", 300000], ["transcript", 2200000]]) {
    const file = save(folder, id);
    if (id === "long-header") {
      const data = fs.readFileSync(file, "utf8").trimEnd().split("\n");
      data[0] = JSON.stringify({ ...JSON.parse(data[0]), sample: "项目".repeat(150) });
      fs.writeFileSync(file, "\uFEFF" + data.join("\r\n") + "\r\n");
    }
    fs.appendFileSync(file, JSON.stringify({
      type: "message", id: "b", parentId: "a", message: { role: "assistant", content: "x".repeat(size) },
    }) + "\n");
    files.set(file, 0);
  }
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (files.has(file)) files.set(file, files.get(file) + 1);
    return open(file, ...args);
  });
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.size, files.size);
  for (const [file, count] of files) {
    assert.equal(count, 1);
    const { row } = ctl.publishedFiles.get(file);
    assert.equal(row.messageCount, 2);
    assert.equal(row.firstMessage, "Personal note");
    assert.equal(row.sizeBytes, fs.statSync(file).size);
    assert.equal(row.path, file);
  }
  await ctl.rescanOnce();
  assert.ok([...files.values()].every(count => count === 1));
});

for (const mode of ["all", "projects"]) {
  test(mode + " simultaneous room updates inspect only their own project settings", async t => {
    const { ctl, profile, cwd, other, base, save, frames } = setup(t);
    const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
    const selected = [cwd, other];
    const projects = [...selected];
    for (let i = 0; i < 30; i++) {
      const dir = path.join(base, "project-" + i);
      fs.mkdirSync(dir);
      projects.push(dir);
    }
    ctl.projects = projects;
    ctl.sessionAccess = mode;
    const active = selected.map((project, i) => {
      const id = "active-" + i;
      const file = save(path.join(profile, "sessions", encodeCwdDir(project)), id, project);
      return { file, id };
    });
    await ctl.publishLibrary();
    assert.equal(ctl.publishedSessions.size, active.length);
    const lstat = fs.lstatSync, touched = new Set();
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (typeof file === "string" && file.endsWith(path.join(".pi", "settings.json"))) touched.add(file);
      return lstat(file, ...args);
    });
    const read = t.mock.method(fs, "readdirSync");
    for (let turn = 1; turn <= 3; turn++) {
      frames.length = 0;
      touched.clear();
      for (const { id, file } of active) {
        fs.appendFileSync(file, JSON.stringify({
          type: "message", id: "turn-" + turn, parentId: turn === 1 ? "a" : "turn-" + (turn - 1),
          message: { role: "assistant", content: "Reply " + turn },
        }) + "\n");
        for (let i = 0; i < 5; i++) library.changed(ctl, id);
      }
      await library.runScan(ctl, false, null, null, true);
      assert.equal(read.mock.callCount(), 0);
      assert.deepEqual([...touched].sort(), selected.map(p => path.join(p, ".pi", "settings.json")).sort());
      assert.equal(frames.length, 1);
      assert.equal(frames[0].sessions.length, active.length);
      assert.ok(frames[0].sessions.every(row => row.messageCount === 1 + turn));
    }
  });
}
