"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { AttachController } = require("../deploy/attach.cjs");
const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
const { connectCatalog, preview } = require("./helpers/attach-v5.cjs");
const history = require("../deploy/lib/attach-library.cjs");
const stream = require("../deploy/lib/session-stream.cjs");
const library = require("../deploy/session-library.cjs");

const id = "large-session";
const marker = "body-" + crypto.randomUUID();
const timestamp = "2026-04-30T12:00:00.000Z";
const record = entry => JSON.stringify({ timestamp, ...entry }) + "\n";
const message = (id, parentId, role, content, extra) => ({
  type: "message", id, parentId, message: { role, content, ...extra },
});

function fixture(t, { image = false, small = false } = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-index-")));
  const agentDir = path.join(home, "agent");
  const cwd = path.join(home, "workspace");
  const dir = path.join(agentDir, "sessions", encodeCwdDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(cwd);
  const ctl = new AttachController({
    agentDir, env: { HOME: home, PI_CODING_AGENT_DIR: agentDir }, deviceId: "desk", accountId: "admin",
    sessionAccess: "projects", projects: [cwd], exitHome: home, attachFile: path.join(agentDir, "window.json"),
    status: false, exit() {}, writeOut() {},
  });
  const frames = [];
  connectCatalog(ctl, frames);
  t.after(() => { ctl.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });
  const file = path.join(dir, "123_" + id + ".jsonl");
  const big = small ? 2048 : stream.LARGE + 4096;
  const body = image ? [
    { type: "text", text: "中文 " + marker },
    { type: "image", data: "A".repeat(big), mimeType: "image/png" },
    { type: "text", text: 'the literal "data":"abc" is text' },
    { type: "image", data: "B".repeat(70_000), mimeType: "image/png" },
  ] : marker;
  const append = entry => fs.appendFileSync(file, record(entry));
  append({ type: "session", id, cwd, version: 3, extra: marker });
  append(message("question", null, "user", body));
  append(message("tool", "question", "toolResult", image ? marker : marker + "x".repeat(big)));
  const offset = fs.statSync(file).size;
  const model = record({ type: "model_change", id: "model", parentId: "tool", provider: "demo", modelId: "model-1" });
  fs.appendFileSync(file, model);
  append({ type: "label", id: "label", parentId: "model", targetId: "question", label: marker });
  append(message("answer", "label", "assistant", marker + "-reply"));
  append({ type: "session_info", id: "title", parentId: "answer", name: "Title" });
  const row = () => ctl.publishedSessions.get(id)?.row;
  const hint = async () => {
    ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: id });
    // Run the same coalesced request without waiting on its debounce timer.
    await history.runScan(ctl, false, null, null, true);
    return row();
  };
  const warm = async () => {
    await ctl.publishLibrary();
    assert.equal(ctl.libraryIndexes?.entries.size || 0, 0, "cold discovery should not retain all logs");
    append(message("new", "title", "user", marker + "-new"));
    await hint();
    assert.equal(row().messageCount, 3);
    assert.equal(!!ctl.libraryIndexes?.entries.has(file), !small);
  };
  return { ctl, cwd, file, frames, offset: offset + model.indexOf("model-1"), append, row, hint, warm };
}

function countReads(t) {
  let bytes = 0;
  const raw = fs.readSync;
  const read = t.mock.method(fs, "readSync", function (...args) {
    const n = raw.apply(this, args);
    bytes += n;
    return n;
  });
  return () => { read.mock.restore(); return bytes; };
}

test("a hot branch index contains no bodies, never prunes branch ancestry and reads only selected lines on preview", async t => {
  const { ctl, file, frames, append, row, hint, warm } = fixture(t);
  await warm();
  const index = ctl.libraryIndexes.entries.get(file);
  assert.ok(!JSON.stringify(index).includes(marker));
  assert.ok(!JSON.stringify([...index.parsed.byId]).includes(marker));
  const first = row().fileRevision;
  const bytes = countReads(t);
  await preview(ctl, id);
  assert.ok(bytes() < 64 * 1024, "a preview must not re-read earlier tool data");
  const current = frames.at(-1).session;
  assert.equal(current.name, "Title");
  assert.equal(current.firstMessage, marker);
  assert.deepEqual(current.messages.map(m => m.id), ["question", "answer", "new"]);

  append(message("branch", "question", "assistant", "fork", { provider: "other", model: "fast", thinkingLevel: "high" }));
  await hint();
  assert.equal(row().messageCount, 2);
  assert.notEqual(row().fileRevision, first);
  assert.equal(row().lastModel.modelId, "fast");
  assert.equal(row().lastThinkingLevel, "high");
  await preview(ctl, id);
  assert.deepEqual(frames.at(-1).session.messages.map(m => m.text), [marker, "fork"]);
  append({ type: "leaf", leafId: "new" });
  await hint();
  assert.equal(row().messageCount, 3);
  assert.equal(row().lastModel.modelId, "model-1");
  assert.equal(row().lastThinkingLevel, undefined);
  await preview(ctl, id, "prior", first);
  assert.equal(frames.at(-1).code, "session_switched");
});

test("growth with an interior rewrite, mtime rollback, replacement and truncation cannot preserve obsolete rows", async t => {
  const { ctl, cwd, file, frames, offset, append, row, hint, warm } = fixture(t);
  await warm();
  const prior = row().fileRevision;
  const fd = fs.openSync(file, "r+");
  try { fs.writeSync(fd, Buffer.from("model-2"), 0, 7, offset); } finally { fs.closeSync(fd); }
  append(message("extra", "new", "assistant", "new body"));
  fs.utimesSync(file, 1000, 1000);
  await hint();
  assert.equal(row().lastModel.modelId, "model-2", "the first block is identical; compare the entire old prefix");
  assert.notEqual(row().fileRevision, prior);
  const replace = file + ".part";
  fs.writeFileSync(replace, record({ type: "session", id, cwd }) +
    record(message("original", null, "user", "replacement")) +
    record(message("log", "original", "toolResult", "x".repeat(3 * 1024 * 1024))));
  fs.renameSync(replace, file);
  await hint();
  assert.equal(row().firstMessage, "replacement");
  assert.equal(row().messageCount, 1);
  fs.writeFileSync(file, record({ type: "session", id, cwd }));
  await hint();
  assert.equal(row().messageCount, 0);
  assert.equal(ctl.libraryIndexes.entries.has(file), false);
  await preview(ctl, id);
  assert.deepEqual(frames.at(-1).session.messages, []);
});

test("a concurrent append during prefix verification cannot publish an unverified revision", async t => {
  const { ctl, file, append, hint, row, warm } = fixture(t);
  await warm();
  const previous = row().fileRevision;
  append(message("update", "new", "user", "first write"));
  const read = fs.readSync;
  let changed = false;
  const reading = t.mock.method(fs, "readSync", function (...args) {
    const n = read.apply(this, args);
    if (!changed && n >= 256 * 1024 && args[4] === 0) {
      changed = true;
      append(message("raced", "update", "assistant", "second write"));
    }
    return n;
  });
  await hint();
  reading.mock.restore();
  assert.equal(changed, true);
  assert.equal(row().fileRevision, previous);
  await ctl.publishLibrary();
  assert.notEqual(row().fileRevision, previous);
  assert.equal(row().messageCount, 5);
  assert.equal(row().sizeBytes, fs.statSync(file).size);
});

test("an unfinished final line is parsed again with its completion, not treated as an append boundary", async t => {
  const { file, row, hint, warm } = fixture(t);
  await warm();
  const added = record(message("final", "new", "assistant", "split line"));
  fs.appendFileSync(file, added.slice(0, -11));
  await hint();
  assert.equal(row().messageCount, 3);
  fs.appendFileSync(file, added.slice(-11, -1));
  await hint();
  assert.equal(row().messageCount, 4);
  fs.appendFileSync(file, "\n" + record(message("last", "final", "user", "done")));
  await hint();
  assert.equal(row().messageCount, 5);
});

test("an explicit preview retains offsets without hashing the static library", async t => {
  const { ctl, file, frames } = fixture(t);
  await ctl.publishLibrary();
  await preview(ctl, id);
  const index = ctl.libraryIndexes.entries.get(file);
  assert.equal(index.digest, undefined);
  assert.ok(!JSON.stringify(index).includes(marker));
  const bytes = countReads(t);
  await preview(ctl, id);
  assert.ok(bytes() < 64 * 1024);
  assert.equal(frames.at(-1).session.messageCount, 2);
});

test("image-heavy entries use verified byte ranges only for previews; strict/raw reads retain every byte", async t => {
  const { ctl, file, frames, warm } = fixture(t, { image: true });
  await warm();
  const bytes = countReads(t);
  await preview(ctl, id);
  assert.ok(bytes() < 64 * 1024);
  const text = frames.at(-1).session.messages[0].text;
  assert.equal(text, '中文 ' + marker + '\n[image]\nthe literal "data":"abc" is text\n[image]');
  const stat = fs.lstatSync(file);
  const fd = stream.open(file, stat);
  try {
    const metadata = ctl.libraryIndexes.entries.get(file).parsed.byId.get("question");
    const full = stream.readEntry(fd, metadata);
    assert.equal(full.message.content[1].data.length, stream.LARGE + 4096);
    assert.equal(full.message.content[3].data.length, 70_000);
  } finally { fs.closeSync(fd); }
  assert.deepEqual(library.readArchive(file).messages.map(m => m.text), frames.at(-1).session.messages.map(m => m.text));
});

test("a canceled read, revoked project, changed key or disconnected window never reuses earlier access", async t => {
  const { ctl, cwd, file, frames, append, warm, hint } = fixture(t);
  await warm();
  const before = frames.length;
  const reading = preview(ctl, id, "canceled");
  ctl.handleMessage({ type: "session_preview_cancel", deviceId: "desk", sessionId: id, previewId: "canceled" });
  await reading;
  assert.equal(frames.length, before);
  ctl.projects = [];
  await preview(ctl, id);
  assert.equal(frames.at(-1).code, "not_found");
  assert.equal(ctl.libraryIndexes.entries.has(file), false);
  ctl.projects = [cwd];
  append(message("again", "new", "user", "visible"));
  await hint();
  assert.equal(ctl.libraryIndexes.entries.has(file), true);
  const account = crypto.randomBytes(32);
  ctl.archiveAckKey = () => account;
  await preview(ctl, id);
  assert.equal(frames.at(-1).code, "session_switched");
  assert.equal(ctl.libraryIndexes, null);
  await ctl.publishLibrary();
  await preview(ctl, id);
  assert.equal(frames.at(-1).session.enc, 1);
  assert.ok(!JSON.stringify(frames.at(-1)).includes(marker));
  assert.equal(ctl.libraryIndexes.entries.has(file), true);
  history.cancelLibrary(ctl);
  assert.equal(ctl.libraryIndexes, null);
});

test("small files stay out of the index and office-scale libraries cannot retain unlimited rows or files", async t => {
  const { ctl, file, warm } = fixture(t, { small: true });
  await warm();
  await preview(ctl, id);
  assert.ok(!ctl.libraryIndexes);
  const cache = new stream.SessionIndexes("plain");
  const stat = fs.lstatSync(file);
  const load = index => stream.collect(stream.scan(file, stat, {
    index, strict: false, textOf: () => marker, clipPreview: text => text, perMessage: 1000,
  }));
  for (let i = 0; i < 20; i++) {
    const index = cache.begin("file" + i, "", "v1");
    load(index);
    index.commit();
  }
  assert.equal(cache.entries.size, 8);
  assert.ok(!cache.entries.has("file0") && cache.entries.has("file19"));
  const older = cache.begin("file19", "v1", "v2");
  load(older);
  cache.delete("file19");
  older.commit();
  assert.ok(!cache.entries.has("file19"));
  const expensive = cache.begin("expensive", "", "v1");
  const parsed = load(expensive);
  parsed.header.cwd = "x".repeat(9000);
  expensive.commit();
  assert.ok(!cache.entries.has("expensive"));
  const oversized = cache.begin("oversized", "", "v1");
  const many = load(oversized);
  // Exercise the storage charge independently of the file-count cap.
  many.entries.push(...Array(17_000).fill(many.entries[0]));
  oversized.commit();
  assert.ok(!cache.entries.has("oversized"));
  assert.ok(cache.bytes <= 8 * 1024 * 1024);
});
