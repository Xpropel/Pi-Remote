"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { randomBytes } = require("node:crypto");
const { RoomStore } = require("../relay/store.js");
const { limits } = require("../protocol/v5.json");

const room = "history";
const token = (n = 16) => randomBytes(n).toString("hex");
const meta = () => ({ enc: 1, ackFp: token(8), rckWrap: randomBytes(60).toString("base64") });
const original = () => Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "source-" + i, timestamp: i + 1 }));
const sealed = (n = 7, bytes = 96) => Array.from({ length: n }, (_, i) => ({
  enc: 1, h: token(32), ct: randomBytes(bytes).toString("base64"), role: i % 2 ? "assistant" : "user",
}));

function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-staged-"));
  const target = path.join(dir, room + ".jsonl");
  const settings = { persist: true, prewarm: false, ...opts };
  const db = new RoomStore(dir, settings);
  const data = original();
  db.seedOrMerge(room, data);
  db.flushAll();
  const current = db.info(room);
  const before = settings.persist ? fs.readFileSync(target) : null;
  const key = meta();
  const writer = {};
  const records = sealed();
  const id = token();
  const page = (index, from, list, extra = {}) => ({
    id, baseRev: current.rev, index, from, total: records.length, lastHash: list.at(-1)?.h,
    final: from + list.length === records.length, ...extra,
  });
  function send(index, from, list, extra, body = key, cap = 1024 * 1024, owner = writer) {
    return db.migrations.accept(room, owner, list, page(index, from, list, extra), body, cap);
  }
  const start = () => send(0, 0, records.slice(0, 2));
  const finish = () => send(1, 2, records.slice(2));
  const artifacts = () => fs.readdirSync(dir).filter(name => /^\.(incoming|migrate)!/.test(name));
  const intact = () => {
    assert.equal(db.info(room).rev, current.rev);
    assert.equal(db.info(room).enc, 0);
    assert.equal(db.info(room).msgCount, data.length);
    if (before) assert.deepEqual(fs.readFileSync(target), before);
  };
  t.after(async () => {
    try { await db.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return { db, dir, target, current, key, writer, records, id, send, start, finish, intact, artifacts };
}

for (const persist of [false, true]) {
  test("three pages publish one verified encrypted generation with persistence " + persist, async t => {
    const { db, dir, current, key, records, send, start, intact, artifacts } = setup(t, { persist, cacheSize: 2 });
    assert.deepEqual(start(), { ok: true, pending: true, landed: 2, lastHash: records[1].h });
    intact();
    assert.equal(artifacts().length, Number(persist));
    if (persist && process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, artifacts()[0])).mode & 0o777, 0o600);
    assert.deepEqual(send(1, 2, records.slice(2, 5)), { ok: true, pending: true, landed: 5, lastHash: records[4].h });
    intact();
    assert.deepEqual(send(2, 5, records.slice(5)), { ok: true, msgCount: 7, lastHash: records[6].h });
    assert.equal(db.migrations.jobs.size, 0);
    assert.deepEqual(artifacts(), []);
    assert.notEqual(db.info(room).rev, current.rev);
    assert.deepEqual(db.encInfo(room), key);
    assert.deepEqual(db.snapshot(room).items.map(row => JSON.parse(row)), records);
    assert.deepEqual(start(), { ok: false, reason: "already_encrypted" });
    const next = sealed(1)[0];
    assert.equal(db.record(room, { type: "message_end", message: next }), 8);
    if (!persist) return;
    const rev = db.info(room).rev;
    await db.close();
    assert.ok(!fs.readFileSync(path.join(dir, room + ".jsonl"), "utf8").includes("source-"));
    const reopened = new RoomStore(dir, { persist: true, prewarm: false });
    try {
      assert.equal(reopened.info(room).rev, rev);
      assert.deepEqual(reopened.snapshot(room).items.map(row => JSON.parse(row)), [...records, next]);
    } finally { await reopened.close(); }
  });
}

test("a drifted request or anchor aborts only its own candidate, without a second write", t => {
  const { db, records, key, start, send, finish, intact, artifacts } = setup(t);
  for (const extra of [
    { index: 0 }, { id: token() }, { baseRev: token(6) }, { from: 1 }, { total: 8, final: false },
    { final: false }, { final: 1 }, { lastHash: token(32) }, { bytes: 22 }, { total: limits.migrationMaxMessages + 1 },
  ]) {
    assert.ok(start().pending);
    assert.equal(send(1, 2, records.slice(2), extra).ok, false);
    assert.equal(finish().ok, false);
    assert.equal(db.migrations.jobs.size, 0);
    assert.deepEqual(artifacts(), []);
    intact();
  }
  assert.ok(start().pending);
  assert.equal(send(1, 2, records.slice(2), {}, meta()).ok, false);
  intact();
  assert.ok(start().pending);
  assert.equal(send(1, 2, records.slice(2), {}, key, 2048, {}).reason, "live_writer");
  assert.equal(db.migrations.cancel(room, {}), false);
  assert.equal(finish().ok, true);
});

test("cancel, explicit drop, idle timeout and shutdown discard unfinished files", async t => {
  const { db, writer, id, start, finish, intact, artifacts } = setup(t);
  assert.ok(start().pending);
  assert.equal(db.migrations.cancel(room, writer, token()), false);
  assert.equal(db.migrations.cancel(room, writer, id), true);
  assert.equal(db.migrations.cancel(room, writer, id), false);
  intact();
  assert.deepEqual(artifacts(), []);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.ok(start().pending);
  t.mock.timers.tick(limits.migrationIdleMs + 1);
  assert.equal(db.migrations.jobs.size, 0);
  assert.equal(finish().ok, false);
  intact();
  assert.ok(start().pending);
  await db.close();
  assert.deepEqual(artifacts(), []);
  const second = setup(t);
  assert.ok(second.start().pending);
  second.db.drop(room);
  assert.deepEqual(second.artifacts(), []);
  assert.equal(second.db.migrations.jobs.size, 0);
});

test("no migration can remove a pending remote receipt or exceed a configured record or file limit", t => {
  const { db, current, records, key, start, send, intact } = setup(t);
  const trailer = { msgCount: records.length, lastHash: records.at(-1).h };
  assert.equal(send(0, 0, records, {}, key, 30).reason, "snapshot_cap");
  assert.equal(db.migrateRoom(room, records, trailer, key, { snapshotBytes: 30 }).reason, "snapshot_cap");
  intact();
  db.maxRoomFileBytes = 1024;
  assert.equal(send(0, 0, records).reason, "file_cap");
  intact();
  db.record(room, { type: "remote_message", at: 123, text: "unconfirmed", cid: "waiting" });
  assert.equal(start().reason, "pending_delivery");
  assert.equal(db.migrateRoom(room, records, trailer, key).reason, "pending_delivery");
  assert.equal(db.info(room).rev, current.rev);
  assert.equal(db.info(room).enc, 0);
});

test("failed page writes, fsync and replacement do not publish a partial generation", t => {
  const { db, start, finish, artifacts, intact } = setup(t);
  function interrupt(method, reject) {
    const original = fs[method];
    let hit = false;
    assert.ok(start().pending);
    fs[method] = (...args) => {
      if (!hit && reject(...args)) {
        hit = true;
        throw Object.assign(new Error("interrupted"), { code: "ENOSPC" });
      }
      return original(...args);
    };
    let result;
    try { result = finish(); } finally { fs[method] = original; }
    assert.ok(hit, method);
    assert.deepEqual(result, { ok: false, reason: "write_failed" });
    assert.equal(db.migrations.jobs.size, 0);
    assert.deepEqual(artifacts(), []);
    intact();
  }
  interrupt("writeSync", () => true);
  interrupt("fsyncSync", () => true);
  interrupt("renameSync", from => path.basename(from).startsWith(".incoming!"));
  interrupt("renameSync", from => path.basename(from).endsWith("!new.tmp"));
  assert.ok(start().pending);
  assert.equal(finish().ok, true);
});

test("changes on disk invalidate both a staged file and the source, even with the original length", t => {
  const { db, dir, target, start, finish, intact, artifacts } = setup(t);
  function change(file) {
    const content = fs.readFileSync(file);
    const at = Math.floor(content.length / 2);
    content[at] ^= 1;
    fs.writeFileSync(file, content);
    const timestamp = new Date(Date.now() - 120000);
    fs.utimesSync(file, timestamp, timestamp);
    return content;
  }
  assert.ok(start().pending);
  change(path.join(dir, artifacts()[0]));
  assert.equal(finish().ok, false);
  intact();
  assert.ok(start().pending);
  const edited = change(target);
  assert.equal(finish().reason, "source_changed");
  assert.equal(db.info(room).enc, 0);
  assert.deepEqual(fs.readFileSync(target), edited);
  assert.deepEqual(artifacts(), []);
});

test("a process exit between pages, before rename or after rename reopens exactly one whole generation", async t => {
  const child = String.raw`
    const fs = require("node:fs");
    const path = require("node:path");
    const { RoomStore } = require(process.argv[1]);
    const [dir, point] = process.argv.slice(2);
    const db = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 512 });
    const source = Array.from({ length: 20 }, (_, idx) => ({ role: "user", timestamp: 1 + idx, content: "source-" + idx + "-".repeat(110) }));
    db.seedOrMerge("history", source.slice(0, 10));
    db.seedOrMerge("history", source);
    db.flushAll();
    const baseRev = db.info("history").rev;
    const meta = { enc: 1, ackFp: "a".repeat(16), rckWrap: "b".repeat(80) };
    const messages = source.map((row, i) => ({ role: row.role, h: i.toString(16).padStart(64,"0"), enc: 1, ct: "w".repeat(120) }));
    const send = (index, from, to) => db.migrations.accept("history", db, messages.slice(from, to),
      { id: "a".repeat(32), baseRev, index, from, total: messages.length, lastHash: messages[to - 1].h, final: to === messages.length }, meta, 1024);
    if (!send(0, 0, 12).pending) process.exit(7);
    if (point === "between") process.exit(17);
    const rename = fs.renameSync;
    fs.renameSync = (a, b) => {
      if (!a.endsWith("!new.tmp")) return rename(a, b);
      if (point === "after") rename(a, b);
      process.exit(17);
    };
    send(1, 12, 20);
    process.exit(9);
  `;
  for (const point of ["between", "before", "after"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "partial-candidate-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const childResult = require("node:child_process").spawnSync(process.execPath,
      ["-e", child, require.resolve("../relay/store.js"), dir, point], { encoding: "utf8", timeout: 10000 });
    assert.equal(childResult.status, 17, point + ": " + childResult.stderr);
    const db = new RoomStore(dir, { persist: true, prewarm: false });
    try {
      const snap = db.snapshot(room);
      const rows = snap.items.map(JSON.parse);
      assert.equal(rows.length, 20);
      assert.equal(db.info(room).enc, Number(point === "after"));
      assert.equal(snap.truncated, false);
      for (const [i, row] of rows.entries()) {
        if (point === "after") assert.equal(row.h, i.toString(16).padStart(64, "0"));
        else assert.equal(row.content, "source-" + i + "-".repeat(110));
      }
      assert.ok(!fs.readdirSync(dir).some(name => /^\.(incoming|migrate)!/.test(name)));
    } finally { await db.close(); }
  }
});

test("a newly discovered history segment is never discarded by a previously authorized conversion", t => {
  const { dir, start, finish, intact, artifacts } = setup(t);
  assert.ok(start().pending);
  const extra = path.join(dir, room + ".0042.jsonl");
  const bytes = JSON.stringify({ k: "msg", seq: 1, m: original()[0] }) + "\n";
  fs.writeFileSync(extra, bytes);
  assert.equal(finish().ok, false);
  assert.equal(fs.readFileSync(extra, "utf8"), bytes);
  intact();
  assert.deepEqual(artifacts(), []);
});

test("the one-time source comparison covers all fields without revealing the expected digest", async t => {
  const { db, current, writer } = setup(t);
  const source = await db.sources.prepare(room, writer);
  assert.deepEqual(Object.keys(source).sort(), ["count", "hints", "nonce", "rev", "seq"]);
  assert.equal(source.rev, current.rev);
  assert.deepEqual(source.hints, []);
  const hash = records => {
    const { createHash } = require("node:crypto");
    const h = createHash("sha256").update("pi-remote-migration-source-v1\n" + room + "\n" + current.rev + "\n" + source.nonce + "\n");
    for (const { content, role, timestamp } of records) h.update(JSON.stringify({ content, role, timestamp }) + "\n");
    return h.digest("hex");
  };
  const rows = original();
  const match = hash(rows);
  assert.equal(db.sources.verify(room, writer, match, true), null);
  assert.equal(db.sources.verify(room, {}, match, true), "source_changed");
  rows[2].content += "!";
  assert.equal(db.sources.verify(room, writer, hash(rows), true), "source_mismatch");
  const replacement = await db.sources.prepare(room, writer);
  assert.notEqual(source.nonce, replacement.nonce);
  assert.equal(db.sources.verify(room, writer, match, true), "source_mismatch");
});

test("source hints describe only observable projection differences and a changed tool or image changes the proof", async t => {
  const { db, writer } = setup(t);
  const content = [{ type: "image", data: "", omitted: true, omittedBytes: 1024 }, {
    type: "toolResult", reply: [{ type: "image", data: "private_base64", entryId: "x", blockIndex: 1 }],
  }];
  const entries = [
    { role: "assistant", timestamp: 100, content, usage: { output: 22 }, truncated: true },
    { role: "custom", timestamp: 45, content: "call" },
    { role: "branchSummary", content: "hidden summary" },
    { role: "user", timestamp: 110, content: [{ type: "image", data: "private" }] },
  ];
  db.seedOrMerge(room, entries);
  const src = await db.sources.prepare(room, writer);
  assert.deepEqual(src.hints, [
    { index: 0, truncated: true, omitted: [0], unaddressed: [0] },
    { index: 1, timestamp: 45 }, { index: 2, timestamp: null }, { index: 3, unaddressed: [0] },
  ]);
  assert.doesNotMatch(JSON.stringify(src), /private|summary|call|usage|output/);
  const hash = rows => {
    const digest = require("node:crypto").createHash("sha256");
    digest.update("pi-remote-migration-source-v1\n" + room + "\n" + src.rev + "\n" + src.nonce + "\n");
    for (const row of rows) digest.update(require("../relay/canonicalJson").canonicalJson(row)).update("\n");
    return digest.digest("hex");
  };
  assert.equal(db.sources.verify(room, writer, hash(entries), true), null);
  for (const change of [
    row => row.usage.output++, row => row.content[0].omittedBytes++, row => row.content[1].reply[0].entryId += "a",
    row => row.content[1].reply[0].data += "A", row => row.content[1].reply.push({ type: "text", text: "new" }),
  ]) {
    const variant = structuredClone(entries);
    change(variant[0]);
    assert.equal(db.sources.verify(room, writer, hash(variant), true), "source_mismatch");
  }
});

test("a large segmented source is checked off the event loop and cancellation never leaves a worker or digest", async t => {
  const { db, writer } = setup(t, { segmentMaxBytes: 1024, cacheSize: 2 });
  const data = Array.from({ length: 128 }, (_, i) => ({ role: "user", timestamp: i + 1, content: "界".repeat(2048) + i }));
  db.seedOrMerge(room, data.slice(0, 67));
  db.seedOrMerge(room, data);
  db.flushAll();
  assert.ok(db.rooms.get(room).segs.length > 0);
  const first = db.sources.prepare(room, writer);
  assert.equal(db.sources.running.size, 1);
  db.sources.cancel(room, writer);
  assert.equal(await first, undefined);
  const next = await db.sources.prepare(room, writer);
  assert.equal(next.count, data.length);
  const proof = require("node:crypto").createHash("sha256");
  proof.update("pi-remote-migration-source-v1\n" + room + "\n" + next.rev + "\n" + next.nonce + "\n");
  for (const { content, role, timestamp } of data) proof.update(JSON.stringify({ content, role, timestamp }) + "\n");
  const digest = proof.digest("hex");
  assert.equal(db.sources.verify(room, writer, digest, true), null);
  db.record(room, { type: "message_end", message: { role: "user", content: "more", timestamp: 129 } });
  assert.equal(db.sources.verify(room, writer, digest, true), "source_changed");
  await db.close();
  assert.equal(db.sources.running.size, 0);
  assert.equal(db.sources.pending.size, 0);
});

test("unverifiable sources fail closed, including evicted memory prefixes and unresolved legacy echoes", async t => {
  const memory = setup(t, { persist: false, cacheMaxBytes: 80 });
  assert.equal(await memory.db.sources.prepare(room, memory.writer), null);
  const disk = setup(t);
  disk.db.record(room, { type: "remote_message", at: 1, text: "unconfirmed" });
  assert.equal(await disk.db.sources.prepare(room, disk.writer), null);
  assert.equal(disk.db.info(room).enc, 0);
});
