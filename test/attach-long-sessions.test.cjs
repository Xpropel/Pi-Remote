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

test("a dense scan can stop inside a chunk and does not copy every question into the index", async t => {
  const { ctl, file, cwd, frames, row } = fixture(t, { small: true });
  const lines = [record({ type: "session", id, cwd, version: 3 })];
  for (let i = 0; i < 2000; i++) {
    lines.push(record(message("side" + i, i ? "side" + (i - 1) : null, "user", marker + i)));
  }
  lines.push(record(message("question", null, "user", "Selected first question")));
  lines.push(record(message("tool", "question", "toolResult", "x".repeat(stream.LARGE))));
  lines.push(record(message("answer", "tool", "assistant", "Selected answer")));
  fs.writeFileSync(file, lines.join(""));
  const stat = fs.statSync(file);
  let seen = 0;
  const options = { textOf: m => { seen++; return m.content; }, clipPreview: (text, max) => text.slice(0, max), perMessage: 8000 };
  await assert.rejects(stream.collectAsync(stream.scan(file, stat, options), () => false, 0), /superseded/);
  assert.ok(seen > 0 && seen <= 128, "check cancellation before completing a dense chunk");
  const parsed = stream.collect(stream.scan(file, stat, options));
  assert.equal(parsed.entries.filter(entry => entry.summary).length, 1);
  seen = 0;
  const strict = stream.collect(stream.scan(file, stat, { ...options, strict: true }));
  assert.equal(seen, 0, "a strict disk edit does not need display excerpts");
  assert.equal(strict.entries.length, 2003);
  await ctl.publishLibrary();
  assert.equal(row().messageCount, 2);
  assert.equal(row().firstMessage, "Selected first question");
  await preview(ctl, id);
  assert.deepEqual(frames.at(-1).session.messages.map(m => m.id), ["question", "answer"]);
  assert.equal(JSON.stringify(frames).includes(marker), false);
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

function cancelRead(ctl, sessionId, previewId) {
  ctl.handleMessage({ type: "session_preview_cancel", deviceId: ctl.deviceId, sessionId, previewId });
}

async function selections(t, small = true) {
  const f = fixture(t, { small });
  const { ctl, cwd, frames, file } = f;
  const other = path.join(path.dirname(file), "20_other.jsonl");
  fs.writeFileSync(other, record({ type: "session", cwd, id: "other" }) +
    record(message("start", null, "user", "other session")));
  await ctl.publishLibrary();
  frames.length = 0;
  return { ...f, other };
}

test("rapid preview replacements retire superseded selections before opening their files", async t => {
  const { ctl, frames, file } = await selections(t);
  const raw = fs.openSync;
  let opens = 0;
  t.mock.method(fs, "openSync", function (...args) {
    if (args[0] === file) opens++;
    return raw.apply(this, args);
  });
  const pending = [];
  for (let i = 0; i < 16; i++) {
    pending.push(preview(ctl, id, "read-" + i));
    if (i % 2 === 0) cancelRead(ctl, id, "read-" + i);
  }
  cancelRead(ctl, id, "read-13");
  await Promise.all(pending);
  assert.equal(opens, 1);
  assert.deepEqual(frames.map(f => [f.type, f.previewId]), [["session_archive", "read-15"]]);
  assert.equal(ctl.previewReads.size, 0);
});

test("a preview waiting for an index receipt does not block a verified selection and can be canceled", async t => {
  const { ctl, frames } = await selections(t);
  const wait = Promise.withResolvers();
  ctl.libraryScan = { promise: wait.promise };
  try {
    const pending = preview(ctl, id, "pending", "newer-version");
    await preview(ctl, "other", "visible");
    cancelRead(ctl, id, "pending");
    await pending;
    assert.deepEqual(frames.map(f => f.previewId), ["visible"]);
    assert.equal(frames[0].session.messages[0].text, "other session");
    assert.equal(ctl.previewReads.size, 0);
  } finally {
    ctl.libraryScan = null;
    wait.resolve();
  }
});

test("queued previews check the current file revision after the first selection is sent", async t => {
  const { ctl, frames, other } = await selections(t);
  const send = ctl.send.bind(ctl);
  ctl.send = frame => {
    if (frame.type === "session_archive" && frame.previewId === "initial") {
      fs.appendFileSync(other, record(message("changed", "start", "assistant", "new answer")));
    }
    return send(frame);
  };
  const pending = [preview(ctl, id, "initial"), preview(ctl, "other", "old")];
  await Promise.all(pending);
  assert.deepEqual(frames.map(f => [f.type, f.previewId, f.code]), [
    ["session_archive", "initial", undefined], ["session_preview_result", "old", "session_switched"],
  ]);
  assert.equal(ctl.previewReads.size, 0);
  await ctl.publishLibrary();
  await preview(ctl, "other", "fresh");
  assert.equal(frames.at(-1).session.messages.at(-1).text, "new answer");
});

test("disconnect during a preview closes the active read, drops queued work and permits a fresh login", async t => {
  const { ctl, frames, file } = await selections(t);
  const raw = fs.openSync;
  let canceled = false;
  const observe = t.mock.method(fs, "openSync", function (...args) {
    const fd = raw.apply(this, args);
    if (!canceled && args[0] === file) {
      canceled = true;
      history.cancelLibrary(ctl);
    }
    return fd;
  });
  await Promise.all([preview(ctl, id, "active"), preview(ctl, "other", "queued")]);
  observe.mock.restore();
  assert.ok(canceled);
  assert.equal(frames.length, 0);
  assert.equal(ctl.previewReads.size, 0);
  assert.deepEqual(ctl.previewSlots, { short: null, long: null });
  assert.equal(ctl.previewTurn, null);
  connectCatalog(ctl, frames);
  await ctl.publishLibrary();
  await preview(ctl, "other", "new");
  assert.equal(frames.at(-1).previewId, "new");
});

test("an in-progress long preview leaves a slot for a short one and can be canceled after admission", async t => {
  const { ctl, frames, file, cwd } = await selections(t, false);
  const second = path.join(path.dirname(file), "321_next.jsonl");
  fs.writeFileSync(second, record({ type: "session", id: "next", cwd }) +
    record(message("start", null, "user", "second long session")) +
    record(message("tools", "start", "toolResult", "x".repeat(300000))));
  await ctl.publishLibrary();
  frames.length = 0;
  const admitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const collect = stream.collectAsync;
  let blocked = true;
  t.mock.method(stream, "collectAsync", async function (...args) {
    if (blocked) {
      blocked = false;
      admitted.resolve();
      await release.promise;
    }
    return collect.apply(this, args);
  });
  const slow = preview(ctl, id, "long");
  let queued;
  try {
    await admitted.promise;
    queued = preview(ctl, "next", "queued");
    await preview(ctl, "other", "quick");
    assert.equal(ctl.previewReads.size, 2);
    assert.deepEqual(frames.map(frame => frame.previewId), ["quick"]);
    cancelRead(ctl, id, "long");
  } finally { release.resolve(); }
  await Promise.all([slow, queued]);
  assert.deepEqual(frames.map(frame => frame.previewId), ["quick", "queued"]);
  assert.equal(frames.at(-1).session.messages[0].text, "second long session");
  assert.equal(ctl.previewReads.size, 0);
  assert.deepEqual(ctl.previewSlots, { short: null, long: null });
});

for (const stop of ["cancel", "sharing", "account key"]) {
  test("an active long record stops between chunks after " + stop, async t => {
    const { ctl, file, frames } = await selections(t, false);
    const newKey = crypto.randomBytes(32);
    const read = fs.readSync;
    const close = fs.closeSync;
    const open = fs.openSync;
    let selected, opened = 0, closed = 0, bytes = 0, changed = false;
    t.mock.method(fs, "openSync", function (...args) {
      const fd = open.apply(this, args);
      if (args[0] === file) { selected = fd; opened++; }
      return fd;
    });
    t.mock.method(fs, "closeSync", function (fd) {
      if (fd === selected) { selected = null; closed++; }
      return close.call(this, fd);
    });
    t.mock.method(fs, "readSync", function (...args) {
      const n = read.apply(this, args);
      if (args[0] === selected) {
        bytes += n;
        if (!changed && bytes >= 256 * 1024) {
          changed = true;
          if (stop === "sharing") ctl.projects = [];
          else if (stop === "account key") ctl.archiveAckKey = () => newKey;
          else cancelRead(ctl, id, "reading");
        }
      }
      return n;
    });
    await preview(ctl, id, "reading");
    assert.ok(changed);
    assert.equal(opened, 1);
    assert.equal(closed, opened);
    assert.ok(bytes < fs.statSync(file).size);
    assert.equal(ctl.previewReads.size, 0);
    assert.deepEqual(ctl.previewSlots, { short: null, long: null });
    if (stop === "cancel") assert.equal(frames.length, 0);
    else {
      assert.equal(frames.length, 1);
      assert.equal(frames[0].code, "session_switched");
      assert.equal(ctl.libraryIndexes, null);
    }
    assert.ok(!JSON.stringify(frames).includes(marker));
  });
}

test("a changed identity file blocks the old selection at delivery even without another host event", async t => {
  const { ctl, frames, cwd } = await selections(t, false);
  const { generateDeviceKeys, writeDeviceKeyFile } = require("../deploy/lib/attach-keys.cjs");
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const identity = generateDeviceKeys(ctl.deviceId);
  identity.contentKeys = { [ctl.accountId]: crypto.randomBytes(32).toString("base64") };
  ctl.deviceKeys = identity;
  ctl.keyFilePath = path.join(path.dirname(cwd), "identity.json");
  writeDeviceKeyFile(ctl.keyFilePath, identity);
  await ctl.publishLibrary();
  frames.length = 0;
  const replacement = crypto.randomBytes(32);
  const read = fs.readSync;
  let changed = false;
  const observe = t.mock.method(fs, "readSync", function (...args) {
    const n = read.apply(this, args);
    if (!changed && n >= 256 * 1024) {
      changed = true;
      writeDeviceKeyFile(ctl.keyFilePath, {
        ...identity, contentKeys: { [ctl.accountId]: replacement.toString("base64") },
      });
    }
    return n;
  });
  await preview(ctl, id, "old");
  observe.mock.restore();
  assert.ok(changed);
  assert.deepEqual(frames.map(f => f.code), ["session_switched"]);
  assert.equal(ctl.libraryIndexes, null);
  await ctl.publishLibrary();
  await preview(ctl, id, "new");
  assert.equal(openAckJson(replacement, frames.at(-1).session.ct).messages[0].text, marker);
  assert.ok(!JSON.stringify(frames).includes(marker));
});

test("a first preview skips old tools and preserves a mixed tail only for the exact published revision", async t => {
  const { ctl, frames, file, append, row, hint } = fixture(t);
  let parent = "title";
  for (let i = 0; i < 240; i++) {
    const role = i % 11 === 0 ? "toolResult" : i % 2 ? "assistant" : "user";
    const entry = message("tail" + i, parent, role, marker + "-" + i + "🌿" + "x".repeat(1200));
    if (i === 1) Object.assign(entry.message, { provider: "local", model: "recent", thinkingLevel: "high" });
    append(entry);
    parent = entry.id;
  }
  await ctl.publishLibrary();
  assert.equal(ctl.libraryIndexes, null);
  const published = ctl.publishedSessions.get(id);
  assert.ok(published.previewWindow);
  assert.ok(!JSON.stringify(published.previewWindow).includes(marker));
  assert.equal(Object.hasOwn(row(), "previewWindow"), false);
  const expected = ctl.archiveWire(library.readArchive(file));
  assert.ok(expected.truncated);
  // Treat a mismatched count as a hint failure and read the full branch.
  const index = { unchanged: true, window: { ...published.previewWindow, row: row(), rows: 0 } };
  const fallback = await library.readLibraryPreview(file, () => true, index);
  assert.equal(index.next.window, undefined);
  assert.deepEqual(ctl.archiveWire(fallback), expected);
  assert.deepEqual(library.readArchive(file, { index, textBudget: 48 }).messages,
    library.readArchive(file, { textBudget: 48 }).messages);
  assert.equal(index.next.window, undefined);
  const reads = countReads(t);
  await preview(ctl, id, "mixed-tail");
  const firstBytes = reads();
  assert.deepEqual(frames.at(-1).session, expected);
  assert.ok(firstBytes > 0 && firstBytes < fs.statSync(file).size / 2, "do not reread the hidden tool body");
  assert.equal(ctl.libraryIndexes.entries.get(file).digest, undefined);
  assert.ok(!JSON.stringify(ctl.libraryIndexes.entries.get(file)).includes(marker));
  await preview(ctl, id, "mixed-again");
  assert.deepEqual(frames.at(-1).session, expected);
  append(message("replacement", "question", "assistant", "Selected another branch"));
  await preview(ctl, id, "mixed-stale");
  assert.equal(frames.at(-1).code, "session_switched");
  await hint();
  await preview(ctl, id, "mixed-replaced");
  assert.deepEqual(frames.at(-1).session.messages.map(item => item.id), ["question", "replacement"]);
});

test("a dense history learns only visible positions on demand, rereads selected messages and resets on a branch switch", async t => {
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, frames, file, cwd, append, row, hint } = fixture(t, { small: true });
  const key = crypto.randomBytes(32);
  ctl.archiveAckKey = () => key;
  const n = 16500;
  const lines = [record({ type: "session", id, cwd, version: 3 })];
  for (let i = 0; i < n; i++) {
    lines.push(record(message("m" + i, i ? "m" + (i - 1) : null, i % 2 ? "assistant" : "user",
      i ? "short message " + i : JSON.stringify(marker))));
  }
  fs.writeFileSync(file, lines.join(""));
  assert.ok(fs.statSync(file).size > stream.LARGE);
  await ctl.publishLibrary();
  assert.equal(row().messageCount, n);
  assert.equal(ctl.libraryIndexes, null);
  const received = () => {
    const { ct, firstMessage, ...archive } = frames.at(-1).session;
    return { ...archive, firstMessage: openAckJson(key, firstMessage.ct), ...openAckJson(key, ct) };
  };
  const checkRepeat = async name => {
    const expected = received();
    assert.equal(expected.firstMessage, marker);
    assert.equal(expected.messageCount, row().messageCount);
    assert.equal((expected.omitted || 0) + expected.messages.length, expected.messageCount);
    const reads = countReads(t);
    await preview(ctl, id, name);
    const bytes = reads();
    assert.ok(bytes > 0 && bytes < fs.statSync(file).size * 0.6, "only read the selected records and first question");
    assert.deepEqual(received(), expected);
    assert.ok(!JSON.stringify(ctl.libraryIndexes.entries.get(file)).includes(marker));
    assert.ok(ctl.libraryIndexes.bytes + (ctl.libraryIndexes.scratch?.length || 0) <= 8 * 1024 * 1024);
  };
  const coldReads = countReads(t);
  await preview(ctl, id, "static");
  const amount = coldReads();
  assert.ok(amount > 0 && amount < fs.statSync(file).size * 0.6,
    "the first preview of an unchanged dense log reads its visible tail and first question");
  await checkRepeat("static-repeat");
  const initial = ctl.libraryIndexes.entries.get(file);
  assert.equal(initial.digest, undefined);
  assert.equal(initial.linear.ids, undefined, "a static preview has no verified append prefix");
  assert.ok(initial.preview.entries.length < n);
  append(message("active", "m" + (n - 1), "user", "new question"));
  await hint();
  const before = row();
  append({ type: "model_change", id: "model", parentId: "active", provider: "local", modelId: "example" });
  append(message("last", "model", "assistant", "final response", { model: "example" }));
  await hint();
  assert.equal(row().messageCount, n + 2);
  assert.deepEqual(row().lastModel, { provider: "local", modelId: "example" });
  assert.equal(row().firstMessageEnc.ct, before.firstMessageEnc.ct);
  const cached = ctl.libraryIndexes.entries.get(file);
  assert.equal(cached.linear.entryCount, n + 3);
  assert.equal(cached.linear.ids.size, n + 3);
  assert.equal(cached.parsed.entries, undefined);
  assert.equal(cached.parsed.byId, undefined);
  assert.ok(!JSON.stringify(cached).includes(marker));
  assert.ok(!JSON.stringify([...cached.linear.ids]).includes(marker));
  assert.ok(ctl.libraryIndexes.bytes + ctl.libraryIndexes.scratch.length <= 8 * 1024 * 1024);
  const read = countReads(t);
  await preview(ctl, id, "full");
  assert.ok(read() >= fs.statSync(file).size);
  assert.equal(openAckJson(key, frames.at(-1).session.ct).messages.at(-1).text, "final response");
  assert.ok(ctl.libraryIndexes.entries.get(file) === cached);
  await checkRepeat("live-repeat");
  append({ type: "leaf", leafId: "m1" });
  await hint();
  assert.equal(row().messageCount, 2);
  assert.equal(row().lastModel, undefined);
  assert.equal(ctl.libraryIndexes.entries.get(file).linear.entryCount, n + 4);
  await preview(ctl, id, "other-branch");
  assert.deepEqual(openAckJson(key, frames.at(-1).session.ct).messages.map(m => m.id), ["m0", "m1"]);
  await checkRepeat("branch-repeat");
  append(message("latest", "m1", "user", "continue this branch"));
  await preview(ctl, id, "stale");
  assert.equal(frames.at(-1).code, "session_switched");
  await hint();
  await preview(ctl, id, "updated");
  assert.deepEqual(received().messages.map(m => m.id), ["m0", "m1", "latest"]);
  await checkRepeat("updated-repeat");
  assert.ok(!JSON.stringify(frames).includes(marker));
});
