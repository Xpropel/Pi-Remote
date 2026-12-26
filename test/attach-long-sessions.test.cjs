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
  assert.equal(ctl.libraryIndexes, null, "a changed workspace selection retires every cached index");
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

async function writingSession(t, { sealed = false, dense = false, question = JSON.stringify(marker) } = {}) {
  const f = fixture(t, { small: true });
  const { ctl, file, cwd, append, row, hint } = f;
  const key = sealed && crypto.randomBytes(32);
  if (key) ctl.archiveAckKey = () => key;
  const text = [
    { type: "session", id, cwd, version: 3 },
    message("start", null, "user", question),
    message("output", "start", "toolResult", marker + "T".repeat(600 * 1024)),
    message("reply", "output", "assistant", "answer", { provider: "demo", model: "v1" }),
  ].map(record).join("");
  fs.writeFileSync(file, text);
  const extra = dense ? 140 : 0;
  let parent = "reply";
  for (let i = 0; i < extra; i++) {
    append(message("row" + i, parent, i % 2 ? "user" : "assistant", "small"));
    parent = "row" + i;
  }
  await ctl.publishLibrary();
  assert.equal(ctl.libraryIndexes?.entries.size || 0, 0);
  append(message("next", parent, "user", "other question"));
  await hint();
  assert.equal(row().messageCount, 3 + extra);
  assert.equal(ctl.libraryIndexes?.entries.size || 0, 0, "one edit must use the original small-file path");
  append(message("continued", "next", "assistant", "response"));
  await hint();
  assert.equal(row().messageCount, 4 + extra);
  const learned = ctl.libraryIndexes.entries.get(file);
  assert.ok(learned?.digest);
  assert.equal(!!learned.linear, dense);
  assert.ok(!JSON.stringify(learned).includes(marker));
  return { ...f, key };
}

test("verified medium growth retains only the matching first user projection on the selected branch", async t => {
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { file, key, frames, row, append, hint, ctl } = await writingSession(t, { sealed: true });
  const previous = row();
  assert.equal(openAckJson(key, previous.firstMessageEnc.ct), marker);
  append(message("added", "continued", "assistant", "annotation", { provider: "demo", model: "v2", thinkingLevel: "high" }));
  await hint();
  assert.notEqual(row().fileRevision, previous.fileRevision);
  assert.equal(row().firstMessage, null);
  assert.equal(row().firstMessageEnc.ct, previous.firstMessageEnc.ct);
  assert.equal(row().lastModel.modelId, "v2");
  assert.equal(row().lastThinkingLevel, "high");

  const other = JSON.stringify("another question");
  append(message("another", null, "user", other));
  await hint();
  assert.equal(row().messageCount, 1);
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), "another question");
  append({ type: "leaf", leafId: "added" });
  await hint();
  assert.equal(row().messageCount, 5);
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), marker);
  await preview(ctl, id);
  const archive = frames.at(-1).session;
  assert.equal(openAckJson(key, archive.firstMessage.ct), marker);
  assert.equal(openAckJson(key, archive.ct).messages[0].text, JSON.stringify(marker));
  assert.ok(!JSON.stringify(frames).includes(marker));
  assert.ok(!JSON.stringify(ctl.libraryIndexes.entries.get(file)).includes(marker));
});

test("an in-place first question edit with no append invalidates the excerpt and active offsets", async t => {
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, file, frames, key, row, hint } = await writingSession(t, { sealed: true, dense: true });
  const previous = row();
  const previousTime = fs.statSync(file);
  const edited = "D".repeat(marker.length);
  const offset = fs.readFileSync(file).indexOf(marker);
  assert.ok(offset > 0);
  const fd = fs.openSync(file, "r+");
  try { fs.writeSync(fd, Buffer.from(edited), 0, edited.length, offset); }
  finally { fs.closeSync(fd); }
  // A text editor may preserve the original modification time.
  fs.utimesSync(file, previousTime.atime, previousTime.mtime);
  await hint();
  assert.equal(row().sizeBytes, previous.sizeBytes);
  assert.equal(row().messageCount, previous.messageCount);
  assert.notEqual(row().fileRevision, previous.fileRevision);
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), edited);
  assert.ok(!ctl.libraryIndexes?.entries.has(file));
  await preview(ctl, id);
  assert.equal(openAckJson(key, frames.at(-1).session.firstMessage.ct), edited);
  assert.equal(openAckJson(key, frames.at(-1).session.ct).messages[0].text, JSON.stringify(edited));
});

test("a same-id replacement, first entry edit and truncation each retire the previous projection", async t => {
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { file, cwd, key, row, append, hint, ctl } = await writingSession(t, { sealed: true, dense: true });
  const old = row();
  const replacement = file + ".moved";
  fs.copyFileSync(file, replacement);
  fs.appendFileSync(replacement, record(message("branch", "continued", "assistant", "new file")));
  fs.renameSync(replacement, file);
  await hint();
  assert.notEqual(row().fileRevision, old.fileRevision);
  assert.notEqual(row().firstMessageEnc.ct, old.firstMessageEnc.ct);
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), marker);
  const offset = fs.readFileSync(file).indexOf(marker);
  assert.ok(offset > 0);
  const edited = "C".repeat(marker.length);
  const fd = fs.openSync(file, "r+");
  try { fs.writeSync(fd, Buffer.from(edited), 0, edited.length, offset); }
  finally { fs.closeSync(fd); }
  append(message("later", "branch", "assistant", "new data"));
  await hint();
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), edited);
  fs.writeFileSync(file, record({ type: "session", id, cwd }) +
    record(message("fresh", null, "user", JSON.stringify("start over"))));
  await hint();
  assert.equal(row().messageCount, 1);
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), "start over");
  assert.equal(ctl.libraryIndexes.entries.has(file), false);
});

test("very long first questions are not reread to refresh an unchanged excerpt or a visible preview", async t => {
  const question = "题目".repeat(100000);
  const { ctl, file, frames, append, row, hint } = await writingSession(t, { question });
  const expected = row().firstMessage;
  append(message("finish", "continued", "assistant", "done"));
  const bytes = countReads(t);
  await hint();
  assert.ok(bytes() <= fs.statSync(file).size + 4096);
  assert.equal(row().firstMessage, expected);
  const read = countReads(t);
  await preview(ctl, id);
  assert.ok(read() <= Buffer.byteLength(question) + 8192);
  assert.equal(frames.at(-1).session.firstMessage, expected);
  assert.deepEqual(frames.at(-1).session.messages, library.readArchive(file).messages);
});

for (const change of ["key", "project", "directory"]) {
  test("live index discards an in-flight " + change + " change without publishing stale metadata", async t => {
    const { ctl, row, hint, frames, append, cwd, key } = await writingSession(t, { sealed: true, dense: true });
    const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
    const before = row();
    const afterKey = crypto.randomBytes(32);
    const read = fs.readSync;
    let changed = false;
    const observer = t.mock.method(fs, "readSync", function (...args) {
      const n = read.apply(this, args);
      if (!changed && n >= 256 * 1024 && args[4] === 0) {
        changed = true;
        if (change === "key") ctl.archiveAckKey = () => afterKey;
        if (change === "project") ctl.projects = [];
        if (change === "directory") {
          fs.mkdirSync(path.join(cwd, ".pi"));
          fs.mkdirSync(path.join(cwd, "selected"));
          fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), '{"sessionDir":"selected"}');
        }
      }
      return n;
    });
    frames.length = 0;
    append(message("later", "continued", "assistant", "interrupted"));
    await hint();
    observer.mock.restore();
    assert.equal(changed, true);
    assert.equal(frames.length, 0);
    assert.equal(ctl.libraryIndexes, null);
    assert.equal(row(), before);
    await ctl.publishLibrary();
    if (change === "key") {
      assert.notEqual(row().firstMessageEnc.ct, before.firstMessageEnc.ct);
      assert.equal(openAckJson(afterKey, row().firstMessageEnc.ct), marker);
      assert.equal(openAckJson(key, before.firstMessageEnc.ct), marker);
    } else assert.equal(row(), undefined);
    assert.ok(frames.every(frame => !frame.removed));
  });
}

test("other workspace changes retire the old offsets even when this session remains accessible", async t => {
  const { ctl, cwd, frames } = await writingSession(t);
  const other = path.join(path.dirname(cwd), "another-workspace");
  fs.mkdirSync(other);
  ctl.projects = [cwd, other];
  await preview(ctl, id, "expanded");
  assert.equal(frames.at(-1).session.messageCount, 4);
  assert.equal(ctl.libraryIndexes, null);
});

test("a simultaneous burst beyond the cache limit does not cycle through every medium index", async t => {
  const { ctl, cwd, file } = fixture(t, { small: true });
  const logs = Array.from({ length: 9 }, (_, n) => {
    const sessionId = n ? "extra-" + n : id;
    const target = n ? path.join(path.dirname(file), "200_" + sessionId + ".jsonl") : file;
    fs.writeFileSync(target, record({ type: "session", id: sessionId, cwd }) +
      record(message("initial", null, "user", marker)) +
      record(message("bulk", "initial", "toolResult", "T".repeat(512 * 1024))));
    return { sessionId, file: target, last: "bulk", count: 1 };
  });
  await ctl.publishLibrary();
  const change = async items => {
    for (const item of items) {
      const next = "row" + ++item.count;
      fs.appendFileSync(item.file, record(message(next, item.last, "assistant", "update")));
      item.last = next;
      ctl.handleMessage({ type: "session_changed", sessionId: item.sessionId, deviceId: ctl.deviceId });
    }
    await history.runScan(ctl, false, null, null, true);
    for (const item of logs) assert.equal(ctl.publishedSessions.get(item.sessionId).row.messageCount, item.count);
  };
  await change(logs);
  await change(logs);
  assert.equal(ctl.libraryIndexes?.entries.size || 0, 0);
  await change(logs.slice(0, 4));
  assert.equal(ctl.libraryIndexes.entries.size, 1);
  await change(logs.slice(0, 4));
  assert.equal(ctl.libraryIndexes.entries.size, 2, "at most one new index per burst");
  await change(logs);
  assert.equal(ctl.libraryIndexes.entries.size, 2, "an oversized burst still reuses existing indexes");
  assert.ok(ctl.libraryIndexes.bytes <= 8 * 1024 * 1024);
});

test("a locked projection and a new socket generation cannot carry over a live log index", async t => {
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, file, frames, key, row, append, hint } = await writingSession(t, { sealed: true });
  const original = row();
  ctl.authMode = "key";
  ctl.archiveAckKey = () => null;
  await ctl.publishLibrary();
  assert.equal(ctl.libraryIndexes, null);
  assert.equal(row().firstMessage, null);
  assert.equal(row().firstMessageEnc, undefined);
  assert.notEqual(row().fileRevision, original.fileRevision);
  ctl.archiveAckKey = () => key;
  await ctl.publishLibrary();
  assert.equal(openAckJson(key, row().firstMessageEnc.ct), marker);
  assert.notEqual(row().firstMessageEnc.ct, original.firstMessageEnc.ct);
  append(message("one", "continued", "user", "more"));
  await hint();
  append(message("two", "one", "assistant", "work"));
  await hint();
  assert.ok(ctl.libraryIndexes.entries.has(file));
  const generation = ctl.manifestBatch.generation;
  connectCatalog(ctl, frames);
  assert.notEqual(ctl.manifestBatch.generation, generation);
  assert.equal(ctl.libraryIndexes, null);
  await ctl.publishLibrary();
  assert.equal(row().messageCount, 6);
  assert.equal(ctl.libraryIndexes, null);
  assert.ok(!JSON.stringify(frames).includes(marker));
});

test("short turns use compact branch totals only while appends extend the verified leaf", async t => {
  const { file, ctl, frames, row, append, hint } = await writingSession(t);
  const check = async () => {
    const before = row();
    await hint();
    const { fileRevision, ...current } = row();
    assert.notEqual(fileRevision, before.fileRevision);
    const source = library.readArchive(file);
    assert.deepEqual(current, ctl.manifestWire(source));
    await preview(ctl, id);
    assert.deepEqual(frames.at(-1).session.messages, source.messages);
  };
  let last = "continued";
  const add = (name, role = "assistant", fields) => {
    append(message(name, last, role, "text", fields));
    last = name;
  };
  for (let i = 0; i < 150; i++) add("record" + i, i % 2 ? "user" : "assistant");
  append({ type: "model_change", id: "model", parentId: last, provider: "local", modelId: "example" });
  await check();
  const compact = ctl.libraryIndexes.entries.get(file);
  assert.ok(compact.linear.ids.has("model"));
  assert.equal(compact.parsed.entries, undefined);
  assert.equal(compact.parsed.byId, undefined);
  assert.ok(!JSON.stringify(compact).includes(marker));
  assert.ok(!JSON.stringify([...compact.linear.ids]).includes(marker));
  append({ type: "thinking_level_change", id: "level", parentId: "model", thinkingLevel: "high" });
  last = "level";
  add("reply2", "assistant", { model: "example" });
  add("question3", "user");
  await check();
  assert.deepEqual(row().lastModel, { provider: "local", modelId: "example" });
  assert.equal(row().lastThinkingLevel, "high");
  append({ type: "leaf", leafId: "continued" });
  await check();
  assert.equal(row().messageCount, 4);
  append({ type: "leaf", leafId: last });
  await check();
  assert.equal(row().messageCount, 156);
  add("larger", "toolResult");
  append(message("large", last, "toolResult", "x".repeat(stream.LARGE)));
  await check();
  assert.ok(ctl.libraryIndexes.entries.get(file).parsed.byId.has("model"));
});

for (const interrupted of ["read error", "cancel"]) {
  test("the shared prefix buffer returns empty after normal reads and " + interrupted, async t => {
    const { file, ctl, frames, row, append, hint } = await writingSession(t, { dense: true });
    const cache = ctl.libraryIndexes;
    assert.equal(cache.scratch, null);
    append(message("later", "continued", "user", "more"));
    await hint();
    const bytes = cache.scratch;
    assert.ok(Buffer.isBuffer(bytes));
    assert.ok(cache.bytes + bytes.length <= 8 * 1024 * 1024);
    assert.ok(bytes.every(n => n === 0));
    const before = row();
    const raw = fs.readSync;
    let borrowed = false;
    const read = t.mock.method(fs, "readSync", function (...args) {
      const n = raw.apply(this, args);
      if (args[1] === bytes && args[4] === 0) {
        borrowed = cache.scratch === null && bytes.includes(marker);
        if (interrupted === "read error") throw new Error("simulated read failure");
        history.cancelLibrary(ctl);
      }
      return n;
    });
    frames.length = 0;
    append(message("finish", "later", "assistant", "done"));
    await hint();
    read.mock.restore();
    assert.ok(borrowed);
    assert.equal(row(), before);
    assert.equal(frames.length, 0);
    if (interrupted === "read error") assert.equal(ctl.libraryRequest.all, true);
    else assert.equal(ctl.libraryIndexes, null);
    assert.ok(bytes.every(n => n === 0));
    cache.delete(file);
    assert.equal(cache.scratch, null);
  });
}
