"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RoomStore, hashOf } = require("../relay/store");
const { loadHashes } = require("../relay/store/recovery");
const { snapshotBodyFrom } = require("../relay/wire");
const id = "notes";
const MB = 1024 * 1024;
const cfg = { persist: true, prewarm: false, segmentMaxBytes: 9000, ckptMinBytes: 128 * MB };
const msg = (n, size = 2100) => ({ role: "assistant", timestamp: 1750000000000 + n, content: "reply-" + n + " " + "a".repeat(size) });
const batch = (n, size, start = 0) => Array.from({ length: n }, (_, i) => msg(i + start, size));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-"));
  const opened = [];
  t.after(async () => {
    try { for (const store of opened) await store.close(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const open = (opts = {}) => {
    const store = new RoomStore(dir, { ...cfg, ...opts });
    opened.push(store);
    return store;
  };
  return { dir, open, file: suffix => path.join(dir, id + suffix) };
}
function write(store, entries, key = id) {
  for (const message of entries) {
    store.record(key, { type: "message_end", message });
    store.flushAll();
  }
}
async function ready(store) {
  if (store.info(id).indexing) await store.whenIndexed(id);
  assert.equal(store.info(id).indexing, false);
  return store.info(id);
}
function exact(store, entries, options) {
  const snap = store.snapshot(id, options);
  assert.equal(snap.truncated, false);
  assert.deepEqual(snap.items, entries.map(x => JSON.stringify(x)));
}

function measureReads(t, run) {
  const read = t.mock.method(fs, "readSync");
  try {
    const value = run();
    return { value, bytes: read.mock.calls.reduce((sum, call) => sum + call.result, 0) };
  } finally { read.mock.restore(); }
}

test("large messages survive bounded checkpoints, cold-open hashes, complete reads and a truncated host continuation", async t => {
  const { open, file } = fixture(t);
  const options = { cacheMaxBytes: 700000, segmentMaxBytes: MB, ckptMinBytes: 1, ckptIntervalBytes: 1, maxRoomFileBytes: 8 * MB };
  const prior = open(options);
  const original = batch(11, 560000);
  write(prior, original);
  const rev = prior.info(id).rev;
  assert.equal(prior.info(id).fileCapped, false);
  assert.ok(fs.statSync(file(".index.json")).size < 64000);
  await prior.close();
  const store = open(options);
  assert.equal((await ready(store)).rev, rev);
  assert.deepEqual(store.tailHashes(id), original.slice(-8).map(hashOf));
  exact(store, original, { maxBytes: Buffer.byteLength(JSON.stringify(original)) - 2 });
  const next = msg(11, 100);
  const updated = store.seedOrMerge(id, [...original.slice(-4), next], { truncated: true });
  assert.equal(updated.reset, false);
  assert.equal(updated.merged, 1);
  exact(store, [...original, next]);
});

test("snapshot byte and item limits count deliverable records, not the hot copy, control rows or suppressed echoes", async t => {
  const { open } = fixture(t);
  const store = open({ cacheSize: 1, ckptMinBytes: 1, ckptIntervalBytes: 1 });
  const original = batch(26, 1800);
  for (const m of original) {
    store.record(id, { type: "remote_message", cid: "p" + m.timestamp, text: "superseded", at: m.timestamp });
    store.markRemoteFailed(id, "superseded", "p" + m.timestamp);
    write(store, [m]);
  }
  const bytes = Buffer.byteLength(JSON.stringify(original)) - 2;
  exact(store, original, { limit: 26, maxBytes: bytes });
  const short = store.snapshot(id, { limit: 26, maxBytes: bytes - 1 });
  assert.ok(short.truncated);
  assert.deepEqual(short.items, original.slice(1).map(x => JSON.stringify(x)));
  const since = { rev: store.info(id).rev, seq: 44 };
  const tail = store.snapshot(id, { limit: 4, maxBytes: bytes, since });
  assert.equal(tail.delta, true);
  assert.deepEqual(tail.items, original.slice(-4).map(x => JSON.stringify(x)));
});

test("append alignment reads a long remote suffix once within the existing disk budget", t => {
  const { open, file } = fixture(t);
  const store = open({ cacheSize: 2, segmentMaxBytes: 0 });
  const messages = batch(9, 256);
  store.seedOrMerge(id, messages);
  const base = { rev: store.info(id).rev, count: 1, hash: hashOf(messages[0]) };
  for (let i = 0; i < 450; i++) {
    store.record(id, { type: "remote_message", cid: "send" + i, at: i + 1, text: "x".repeat(5200) });
  }
  store.flushAll();
  const bytes = fs.statSync(file(".jsonl")).size;
  assert.ok(bytes < 8 * MB);
  const parse = t.mock.method(JSON, "parse");
  const hashes = measureReads(t, () => store.tailHashes(id, messages.length));
  parse.mock.restore();
  assert.deepEqual(hashes.value, messages.map(hashOf));
  assert.ok(hashes.bytes <= bytes, "each byte should be visited at most once");
  assert.ok(parse.mock.callCount() < 20, "skip remote payloads while finding message anchors");
  const result = store.appendMessages(id, base, [...messages.slice(1), msg(9)]);
  assert.ok(result.ok);
  assert.equal(result.merged, 1);
  assert.equal(store.info(id).msgCount, 10);
});

test("a restored checkpoint keeps envelope anchors beyond the last eight messages", async t => {
  const { open } = fixture(t);
  const options = { segmentMaxBytes: 0 };
  const store = open(options);
  assert.ok(store.setEncMeta(id, { ackFp: "a".repeat(16), rckWrap: "fixture" }));
  const envelopes = Array.from({ length: 13 }, (_, n) => ({
    enc: 1, role: "assistant", h: n.toString(16).padStart(64, "0"), ct: "item-" + n,
  }));
  const original = envelopes.slice(0, -1);
  store.seedOrMerge(id, original);
  const base = { rev: store.info(id).rev, count: 1, hash: original[0].h };
  assert.ok(store._writeCheckpoint(store.rooms.get(id)));
  await store.close();

  const resumed = open(options);
  await ready(resumed);
  assert.deepEqual(resumed.tailHashes(id, original.length), original.map(m => m.h));
  const changed = envelopes.slice(1);
  changed[1] = { ...changed[1], h: "f".repeat(64) };
  assert.equal(resumed.appendMessages(id, base, changed).reason, "anchor_mismatch");
  const result = resumed.appendMessages(id, base, envelopes.slice(1));
  assert.ok(result.ok);
  assert.equal(result.merged, 1);
  exact(resumed, envelopes);
});

test("reverse reads exclude system rows from both alignment and replay, including sealed messages", t => {
  const { open, dir } = fixture(t);
  const store = open({ cacheSize: 2, segmentMaxBytes: 0 });
  for (const sealed of [false, true]) {
    const key = sealed ? "sealed" : "plain";
    const meta = { k: "meta", seq: 0, rev: key };
    if (sealed) Object.assign(meta, { enc: 1, ackFp: "a".repeat(16), rckWrap: "fixture" });
    const messages = batch(12, 32).map((m, i) => sealed
      ? { enc: 1, role: m.role, h: i.toString(16).padStart(64, "0"), ct: "item-" + i }
      : m);
    messages[4].role = "system";
    const rows = messages.map((m, i) => ({ k: "msg", seq: i + 1, ...(sealed ? m : { m }) }));
    fs.writeFileSync(path.join(dir, key + ".jsonl"), [meta, ...rows].map(r => JSON.stringify(r) + "\n").join(""));
    const expected = messages.filter(m => m.role !== "system");
    assert.equal(store.info(key).msgCount, expected.length);
    assert.deepEqual(store.tailHashes(key, expected.length), expected.map(m => sealed ? m.h : hashOf(m)));
    const snap = store.snapshot(key);
    assert.equal(snap.truncated, false);
    assert.deepEqual(snap.items, expected.map(m => JSON.stringify(m)));
  }
});

test("damaged message bodies stay incomplete across cold scans, disk backfill and restarts", async t => {
  const { open, dir } = fixture(t);
  for (const [name, invalid] of [
    ["missing", { k: "msg" }], ["null", { k: "msg", m: null }], ["array", { k: "msg", m: [] }],
    ["remote", { k: "remote", text: null }],
    ["sealed", { k: "msg", enc: 1, role: "assistant", h: "a".repeat(64) }],
    ["sealed-remote", { k: "remote", enc: 1, ct: "fixture", h: "short" }],
  ]) {
    const sealed = invalid.enc === 1;
    const envelope = n => ({ enc: 1, h: String(n).repeat(64), ct: "item-" + n });
    const message = n => sealed ? { enc: 1, role: "assistant", h: String(n).repeat(64), ct: "item-" + n } : msg(n, 64);
    const row = seq => ({ k: "msg", seq, ...(sealed ? message(seq) : { m: message(seq) }) });
    const remote = (seq, cid) => ({ k: "remote", seq, cid, at: seq, ...(sealed ? envelope(seq) : { text: cid }) });
    const rows = [
      { k: "meta", seq: 0, rev: name, ...(sealed ? { enc: 1, ackFp: "a".repeat(16), rckWrap: "fixture" } : {}) },
      row(1), remote(2, "old"), { seq: 3, ...invalid }, remote(4, "pending"),
      { k: "drop", seq: 0, ref: 2 }, { k: "toolmeta", seq: 0, toolCallId: "done", endedAt: 7 },
      row(5), row(6),
    ];
    const target = path.join(dir, name + ".jsonl");
    const original = rows.map(r => JSON.stringify(r) + "\n").join("");
    fs.writeFileSync(target, original);
    for (const asyncOpen of [false, true]) {
      const store = open({ cacheSize: asyncOpen ? 20 : 1, syncScanMaxBytes: asyncOpen ? 0 : MB, ckptMinBytes: 1 });
      assert.equal(store.info(name).indexing, asyncOpen);
      await store.whenIndexed(name);
      const info = store.info(name);
      assert.ok(info.indexFailed && info.historyIncomplete, name);
      assert.equal(info.seq, 6);
      assert.equal(info.msgCount, 3);
      assert.equal(store.toolEnd(name, "done").endedAt, 7);
      assert.deepEqual(store.rooms.get(name).pendingRemotes.map(r => r.cid), ["pending"]);
      const snap = store.snapshot(name, { since: { rev: name, seq: 4 } });
      const wire = JSON.parse("{" + snapshotBodyFrom(snap) + "}");
      assert.ok(wire.truncated && wire.historyIncomplete && !wire.delta);
      const pending = { role: "user", remote: true, timestamp: 4, cid: "pending",
        ...(sealed ? envelope(4) : { content: [{ type: "text", text: "pending" }] }) };
      assert.deepEqual(wire.messages, [message(1), pending, message(5), message(6)]);
      const base = { rev: info.rev, count: info.msgCount, hash: info.lastHash };
      assert.deepEqual(store.appendMessages(name, base, [message(7)]), { ok: false, reason: "history_incomplete" });
      await store.close();
      assert.equal(fs.readFileSync(target, "utf8"), original);
      assert.equal(fs.existsSync(path.join(dir, name + ".ckpt.json")), false);
    }
  }
});

test("invalid sealed messages in a legacy manifest fall back to the intact log", async t => {
  const { open, file } = fixture(t);
  const opts = { segmentMaxBytes: 400 };
  const store = open(opts);
  assert.ok(store.setEncMeta(id, { ackFp: "a".repeat(16), rckWrap: "fixture" }));
  const messages = Array.from({ length: 7 }, (_, i) => ({
    enc: 1, role: "assistant", h: String(i).repeat(64), ct: "item-" + i,
  }));
  write(store, messages);
  await store.close();
  const path = file(".index.json");
  const manifest = JSON.parse(fs.readFileSync(path));
  const entry = manifest.segments.at(-1).state.recent.at(-1);
  entry.j = JSON.stringify({ ...JSON.parse(entry.j), h: 42 });
  fs.writeFileSync(path, JSON.stringify(manifest));
  const reader = open(opts);
  assert.equal((await ready(reader)).indexFailed, false);
  exact(reader, messages);
});

test("legacy wrapper fields stay out of viewer JSON on both cached and backfilled messages", async t => {
  const { open, file } = fixture(t);
  for (const sealed of [false, true]) {
    const meta = { k: "meta", seq: 0, rev: "older" };
    if (sealed) Object.assign(meta, { enc: 1, ackFp: "b".repeat(16), rckWrap: "fixture" });
    const messages = batch(3, 16).map((m, i) => sealed
      ? { enc: 1, role: "assistant", h: String(i).repeat(64), ct: "item-" + i }
      : m);
    const rows = messages.map((m, i) => ({
      k: "msg", seq: i + 1, ...(sealed ? m : { m }),
      ...(i === 0 ? { legacy: { key: 1 } } : i === 1 ? { echoRef: 0 } : {}),
    }));
    fs.writeFileSync(file(".jsonl"), [meta, ...rows].map(row => JSON.stringify(row) + "\n").join(""));
    for (const cacheSize of [1, 10]) {
      const store = open({ cacheSize, segmentMaxBytes: 0 });
      const snap = store.snapshot(id);
      assert.equal(snap.truncated, false);
      const wire = JSON.parse("{" + snapshotBodyFrom(snap) + "}");
      assert.deepEqual(wire.messages, messages);
      await store.close();
    }
  }
});

test("a reverse alignment window must stop at an unreadable message", t => {
  const { open, file } = fixture(t);
  const messages = batch(12, 48);
  const rows = messages.map((m, i) => ({ k: "msg", seq: i + 1, m }));
  delete rows[3].m;
  fs.writeFileSync(file(".jsonl"), rows.map(row => JSON.stringify(row) + "\n").join(""));
  const store = open({ cacheSize: 1, segmentMaxBytes: 0 });
  assert.deepEqual(store.tailHashes(id, messages.length), messages.slice(4).map(hashOf));
  const base = { rev: store.info(id).rev, count: 1, hash: hashOf(messages[0]) };
  const overlap = [...messages.slice(1, 3), ...messages.slice(4), msg(12)];
  assert.deepEqual(store.appendMessages(id, base, overlap), { ok: false, reason: "history_incomplete" });
});

test("legacy checkpoint anchors keep only the valid suffix after an invalid sealed hash", () => {
  const valid = "d".repeat(64);
  for (const bad of [42, "invalid", null]) {
    const recent = ["e".repeat(64), bad, valid].map(h => ({
      k: "msg", j: JSON.stringify({ enc: 1, role: "assistant", h, ct: "fixture" }),
    }));
    assert.deepEqual(loadHashes({ recent }), [valid]);
  }
});

for (const sealed of [false, true]) {
  test("cache eviction preserves an original after a same-size in-place restore of the " + (sealed ? "sealed" : "active") + " file", async t => {
    const { open, file } = fixture(t);
    const target = file(sealed ? ".0001.jsonl" : ".jsonl");
    const original = batch(3, 32, 10);
    const changed = batch(3, 32, 20);
    const before = transcript("saved", original.slice(0, 2));
    const after = transcript("saved", changed.slice(0, 2));
    assert.equal(Buffer.byteLength(before), Buffer.byteLength(after));
    if (sealed) fs.writeFileSync(file(".jsonl"), transcript(null, original.slice(2), 3));
    const time = new Date(1700000000000);
    fs.writeFileSync(target, before);
    fs.utimesSync(target, time, time);
    let busy = true;
    const store = open({ cacheInUse: () => busy, cacheTotalMaxBytes: 1 });
    const expected = sealed ? original : original.slice(0, 2);
    exact(store, expected);
    await store.settleCache();
    const old = fs.statSync(target);
    await new Promise(resolve => setTimeout(resolve, 25));
    fs.writeFileSync(target, after);
    fs.utimesSync(target, time, time);
    const current = fs.statSync(target);
    assert.equal(current.ino, old.ino);
    assert.equal(current.mtimeMs, old.mtimeMs);
    assert.notEqual(current.ctimeMs, old.ctimeMs);
    busy = false;
    store.releaseCache(id);
    await store.settleCache();
    assert.equal(store.cacheStats().evicted, 0);
    assert.equal(store.evictIdle(-1), 0);
    exact(store, expected);
    assert.equal(fs.readFileSync(target, "utf8"), after);
  });
}

test("a short truncated replay compares only the possible overlap and still requires a pinned suffix", t => {
  const { open } = fixture(t);
  const store = open({ persist: false });
  const messages = batch(250, 256);
  store.seedOrMerge(id, messages);
  const tail = messages.slice(-12);
  const parse = t.mock.method(JSON, "parse");
  const result = store.seedOrMerge(id, [...tail, msg(250)], { truncated: true });
  parse.mock.restore();
  assert.equal(result.merged, 1);
  assert.ok(parse.mock.callCount() <= tail.length + 2, "do not decode the unrelated prefix");
  assert.equal(store.seedOrMerge(id, [msg(250)], { truncated: true }).reason, "history_conflict");
});

test("continuous snapshots track a sequence range without adding every cached row to a set", t => {
  const { open } = fixture(t);
  const store = open({ persist: false });
  const messages = batch(2000, 32);
  store.seedOrMerge(id, messages);
  const since = { rev: store.info(id).rev, seq: 500 };
  const add = Set.prototype.add;
  let added = 0;
  const tracker = t.mock.method(Set.prototype, "add", function (key) {
    if (Number.isSafeInteger(key)) added++;
    return add.call(this, key);
  });
  const snap = store.snapshot(id, { since });
  tracker.mock.restore();
  assert.ok(snap.delta && !snap.truncated);
  assert.deepEqual(snap.items, messages.slice(500).map(m => JSON.stringify(m)));
  assert.equal(added, 0);
});

test("repeated backfill skips the unchanged hot suffix and retains the complete split record", t => {
  const { open } = fixture(t);
  const store = open({ cacheSize: 2600, segmentMaxBytes: 0 });
  const messages = batch(2605, 300);
  messages[4].content = "中🧭\n".repeat(43000);
  store.seedOrMerge(id, messages);
  const since = { rev: store.info(id).rev, seq: 4 };
  const first = measureReads(t, () => store.snapshot(id, { since }));
  assert.ok(first.value.delta && !first.value.truncated);
  assert.deepEqual(first.value.items, messages.slice(4).map(m => JSON.stringify(m)));

  const parse = t.mock.method(JSON, "parse");
  const full = measureReads(t, () => store.snapshot(id));
  parse.mock.restore();
  assert.ok(!full.value.delta && !full.value.truncated);
  assert.deepEqual(full.value.items, messages.map(m => JSON.stringify(m)));
  assert.ok(full.bytes < first.bytes / 2, "skip the cached blocks");
  assert.ok(parse.mock.callCount() <= 6, "only the five older messages need decoding");
  const next = msg(2605, 80);
  store.record(id, { type: "message_end", message: next });
  exact(store, [...messages, next]);
});

test("reverse hints preserve byte limits and recheck cache cutoffs and file versions", t => {
  const { file } = fixture(t);
  const { visitReverse } = require("../relay/store/reverse");
  const { fileStamp } = require("../relay/store/pressure");
  const name = file(".jsonl");
  const head = JSON.stringify({ k: "msg", seq: 1, m: msg(1, 32) }) + "\n";
  const tail = [
    { k: "remote", seq: 2, text: "still pending" },
    { k: "msg", seq: 3, m: msg(3, 700000) },
  ].map(row => JSON.stringify(row) + "\n").join("");
  fs.writeFileSync(name, head + tail);
  const stamp = fileStamp(name);
  const ranges = [{ file: name, bytes: stamp.size, stamp }];
  const read = (before = 3, budget = stamp.size, messagesOnly = false) => {
    const ids = [];
    const result = visitReverse(ranges, before, 0, budget, row => {
      ids.push(row.seq);
      return true;
    }, { messagesOnly });
    return { ...result, ids };
  };
  assert.deepEqual(read(3, stamp.size, true).ids, [1]);
  assert.deepEqual(read().ids, [2, 1]);
  const bytes = Buffer.byteLength(tail);
  // A complete line needs its leading separator unless it starts the file.
  for (const budget of [0, 100, 256 * 1024, bytes]) {
    assert.deepEqual(read(3, budget), { ids: [], scanned: budget, more: true });
  }
  assert.deepEqual(read(3, bytes + 1), { ids: [2], scanned: bytes + 1, more: true });
  assert.deepEqual(read(4).ids, [3, 2, 1]);
  assert.deepEqual(read().ids, [2, 1]);

  const original = fs.readSync;
  const change = t.mock.method(fs, "readSync", function (...args) {
    const n = original.apply(this, args);
    fs.utimesSync(name, 1700000000, 1700000000);
    return n;
  }, { times: 1 });
  assert.throws(() => read(), /changed during read/);
  change.mock.restore();
  assert.throws(() => read(), /changed before read/);
});

test("repeated backfill keeps distinct neighbors around damaged, duplicate and system rows", t => {
  const { open, file } = fixture(t);
  const row = seq => ({ k: "msg", seq, m: msg(seq, 20) });
  const rows = [
    { k: "meta", seq: 0, rev: "original" }, row(1),
    { k: "msg", seq: 2, m: { role: "system", content: "omit" } },
    { k: "remote", seq: 3, text: "settled" }, { k: "drop", seq: 0, ref: 3 },
    row(4), row(4), { k: "msg", seq: 5, m: null }, row(6), row(6), row(7),
  ];
  fs.writeFileSync(file(".jsonl"), rows.map(r => JSON.stringify(r) + "\n").join(""));
  const store = open({ cacheSize: 1, segmentMaxBytes: 0 });
  for (let i = 0; i < 2; i++) {
    const snap = store.snapshot(id);
    assert.ok(snap.truncated && snap.historyIncomplete);
    assert.deepEqual(snap.items, [1, 4, 6, 7].map(seq => JSON.stringify(row(seq).m)));
  }
});

test("a capped delta reuses the full snapshot suffix for both item and byte limits", t => {
  const { open } = fixture(t);
  const store = open({ cacheSize: 2, segmentMaxBytes: 0 });
  const messages = batch(120, 4096);
  store.seedOrMerge(id, messages);
  const since = { rev: store.info(id).rev, seq: 5 };
  const suffix = messages.slice(-70);
  for (const limits of [{ limit: suffix.length }, { maxBytes: Buffer.byteLength(JSON.stringify(suffix)) - 2 }]) {
    const full = measureReads(t, () => store.snapshot(id, limits));
    assert.ok(full.bytes > 0 && full.value.truncated);
    assert.deepEqual(full.value.items, suffix.map(m => JSON.stringify(m)));
    const resumed = measureReads(t, () => store.snapshot(id, { ...limits, since }));
    assert.deepEqual(resumed.value, full.value);
    assert.equal(snapshotBodyFrom(resumed.value), snapshotBodyFrom(full.value));
    assert.equal(resumed.bytes, full.bytes, "a full suffix does not need a second disk scan");
  }
});

test("a gap in a delta still recovers the available history before its requested base", t => {
  const { open } = fixture(t);
  const store = open({ cacheSize: 2, maxRoomFileBytes: 500, segmentMaxBytes: 0 });
  const saved = batch(2, 20);
  const live = batch(3, 512, 2);
  store.seedOrMerge(id, saved);
  const since = { rev: store.info(id).rev, seq: 1 };
  // The first unsaved message falls out of the cache after hitting the file cap.
  write(store, live);
  assert.ok(store.info(id).fileCapped);
  const snap = store.snapshot(id, { since });
  assert.ok(snap.truncated && !snap.delta);
  assert.deepEqual(snap.items, [...saved, ...live.slice(-2)].map(m => JSON.stringify(m)));
});

test("an optional checkpoint cannot shut off persistence for a message that still fits", t => {
  const { open, file } = fixture(t);
  const store = open({ maxRoomFileBytes: 4800, ckptMinBytes: 1, ckptIntervalBytes: 1 });
  write(store, [msg(0, 3000), msg(1, 900)]);
  assert.ok(!store.info(id).fileCapped && !store.info(id).dropped);
  assert.equal(fs.readFileSync(file(".jsonl"), "utf8").split('"k":"msg"').length - 1, 2);
  assert.equal(fs.existsSync(file(".ckpt.json")), false);
});

test("only a sealed segment remains after interrupted rotation, including async first open", async t => {
  const { open, file } = fixture(t);
  const history = batch(4);
  const store = open();
  write(store, history);
  // Exercise the actual rotation. A bare manual rename is ambiguous
  // with a legacy room whose id ends in ".0001".
  const rename = fs.renameSync;
  const stop = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === file(".0001.jsonl")) throw new Error("stop after rename");
  });
  try { assert.throws(() => store._sealSegment(store.rooms.get(id)), /stop after rename/); }
  finally { stop.mock.restore(); }
  await store.close();
  assert.equal(fs.existsSync(file(".jsonl")), false);
  assert.equal(fs.existsSync(file(".0001.jsonl")), true);
  const index = JSON.parse(fs.readFileSync(file(".index.json"), "utf8"));
  assert.equal(index.room, id);
  assert.equal(index.segments[0].file, id + ".0001.jsonl");
  assert.equal(index.segments[0].bytes, fs.statSync(file(".0001.jsonl")).size);
  const saved = open();
  exact(saved, history);
  await saved.close();
  // Also exercise the required async rescan when the optional cached
  // checkpoint is absent. Keep the segment ownership and size intact.
  index.segments[0].state = null;
  fs.writeFileSync(file(".index.json"), JSON.stringify(index));
  const again = open({ syncScanMaxBytes: 0 });
  assert.equal(again.info(id).indexing, true);
  again.record(id, { type: "message_end", message: msg(4) });
  await again.whenIndexed(id);
  assert.ok(!again.info(id).indexing && !again.info(id).indexFailed);
  exact(again, batch(5));
  await again.close();
  const read = open();
  await ready(read);
  exact(read, batch(5));
});

for (const fault of ["publish", "short", "rename"]) {
  test("an interrupted first rotation leaves the active file usable after " + fault + " failure", async t => {
    const { open, file } = fixture(t);
    const history = batch(4);
    const writer = open();
    write(writer, history);
    const original = fs.readFileSync(file(".jsonl"));
    const rename = fs.renameSync, writeFile = fs.writeFileSync;
    let hit = false;
    const broken = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === file(fault === "publish" ? ".index.json" : ".0001.jsonl") && fault !== "short") {
        hit = true;
        throw Object.assign(new Error("unavailable"), { code: "EIO" });
      }
      return rename(from, to);
    });
    const shrink = t.mock.method(fs, "writeFileSync", (name, bytes, ...args) => {
      if (fault === "short" && typeof bytes === "string" && bytes.includes('"segments"')) {
        hit = true;
        bytes = bytes.slice(0, 4);
      }
      return writeFile(name, bytes, ...args);
    });
    try { write(writer, [msg(4)]); }
    finally { broken.mock.restore(); shrink.mock.restore(); }
    assert.equal(hit, true);
    assert.equal(fs.existsSync(file(".0001.jsonl")), false);
    assert.ok(fs.readFileSync(file(".jsonl")).subarray(0, original.length).equals(original));
    await writer.close();
    const restored = open();
    exact(restored, batch(5));
    write(restored, [msg(5)]);
    await restored.close();
    assert.equal(fs.existsSync(file(".0001.jsonl")), true);
    exact(open(), batch(6));
  });
}

test("a failed directory sync of the first segment index keeps appending to the original file", async t => {
  const { open, file, dir } = fixture(t);
  const store = open();
  write(store, batch(4));
  const original = store._fsyncDir;
  let attempted = false;
  const sync = t.mock.method(store, "_fsyncDir", function (name, opts) {
    if (name === dir && fs.existsSync(file(".index.json")) && !fs.existsSync(file(".0001.jsonl"))) {
      attempted = true;
      if (opts?.strict) throw Object.assign(new Error("flush failed"), { code: "EIO" });
      return false;
    }
    return original.call(this, name, opts);
  });
  try { write(store, [msg(4)]); } finally { sync.mock.restore(); }
  assert.ok(attempted);
  assert.equal(fs.existsSync(file(".0001.jsonl")), false);
  await store.close();
  exact(open(), batch(5));
});

for (const issue of ["incomplete", "directory"]) {
  test("prewarm " + issue + " failure cannot publish an unverified first segment", async t => {
    const { open, file, dir } = fixture(t);
    const original = batch(12, 1100);
    const active = transcript("first", original);
    fs.writeFileSync(file(".jsonl"), active);
    const openHandle = fs.promises.open;
    let hit = false;
    const fault = t.mock.method(fs.promises, "open", async (name, ...args) => {
      if (issue === "directory" && name === dir && fs.existsSync(file(".index.json"))) {
        return {
          async sync() { hit = true; throw Object.assign(new Error("flush failed"), { code: "EIO" }); },
          async close() {},
        };
      }
      const handle = await openHandle(name, ...args);
      if (issue === "incomplete" && name.startsWith(file(".index.json."))) {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = text => { hit = true; return write(text.slice(0, 4)); };
      }
      return handle;
    });
    const store = open({ prewarm: true, prewarmMinBytes: 1, syncScanMaxBytes: 1 });
    try { await store.prewarmReady(); } finally { fault.mock.restore(); }
    assert.ok(hit);
    assert.equal(fs.existsSync(file(".0001.jsonl")), false);
    assert.equal(fs.readFileSync(file(".jsonl"), "utf8"), active);
    await store.close();
    exact(open(), original);
  });
}

test("a malformed message in an optional manifest cannot poison the snapshot wire format", async t => {
  const { open, file } = fixture(t);
  const store = open();
  const original = batch(21);
  write(store, original);
  await store.close();
  const name = file(".index.json");
  const manifest = JSON.parse(fs.readFileSync(name));
  manifest.segments.at(-1).state.recent[0].j = "{";
  fs.writeFileSync(name, JSON.stringify(manifest));
  const newer = open();
  assert.equal((await ready(newer)).indexFailed, false);
  exact(newer, original);
  assert.doesNotThrow(() => JSON.parse("{" + snapshotBodyFrom(newer.snapshot(id)) + "}"));
});

test("a missing segment prevents reusing later states and pauses disk changes while live content continues", async t => {
  const { open, file, dir } = fixture(t);
  const store = open();
  write(store, batch(23));
  await store.close();
  fs.renameSync(file(".0002.jsonl"), file(".0002.held"));
  const inventory = () => fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name))]);
  const saved = inventory();
  const next = open({ syncScanMaxBytes: 0 });
  const info = await ready(next);
  assert.equal(info.indexFailed, true);
  const current = next.snapshot(id, { since: { rev: info.rev, seq: info.seq - 1 } });
  assert.ok(current.historyIncomplete && current.truncated && !current.delta);
  assert.equal(next.capInfo(id).historyIncomplete, true);
  const replay = batch(4, 300, 601);
  next.seedOrMerge(id, replay, { keepLive: true });
  write(next, [msg(605, 300)]);
  assert.deepEqual(next.snapshot(id).items, batch(5, 300, 601).map(x => JSON.stringify(x)));
  await next.close();
  assert.deepEqual(inventory(), saved);
  fs.renameSync(file(".0002.held"), file(".0002.jsonl"));
  const repaired = open();
  assert.equal((await ready(repaired)).indexFailed, false);
  exact(repaired, batch(23));
});

test("staged branch replacement preserves every segment on an interrupted swap and permits a clean retry", async t => {
  const { open, file, dir } = fixture(t);
  const store = open();
  const original = batch(17);
  const updated = batch(6, 2400, 100);
  write(store, original);
  const oldRev = store.info(id).rev;
  const retained = fs.readdirSync(dir);
  const rename = fs.renameSync;
  let result;
  try {
    fs.renameSync = function (src, dst) {
      if (src === file(".0002.jsonl")) throw new Error("second rename failed");
      return rename.call(this, src, dst);
    };
    result = store.seedOrMerge(id, updated);
  } finally { fs.renameSync = rename; }
  assert.ok(result.resetFailed && !result.reset && !result.seeded);
  assert.equal(store.info(id).rev, oldRev);
  assert.deepEqual(fs.readdirSync(dir), retained);
  exact(store, original);
  await store.close();
  const after = open();
  exact(after, original);
  assert.ok(after.seedOrMerge(id, updated).reset);
  assert.notEqual(after.info(id).rev, oldRev);
  await after.close();
  exact(open(), updated);
});

test("live branch held for retry never reads from or appends to the previous branch", async t => {
  const { open, file } = fixture(t);
  const store = open({ cacheSize: 2, segmentMaxBytes: 0 });
  write(store, batch(21));
  const saved = fs.readFileSync(file(".jsonl"));
  const commit = store._publishMigration;
  store._publishMigration = () => { throw new Error("volume offline"); };
  const fresh = batch(4, 500, 222);
  const result = store.seedOrMerge(id, fresh, { keepLive: true });
  assert.equal(result.reset, true);
  assert.equal(store.info(id).writePending, true);
  store.record(id, { type: "message_end", message: msg(226, 500) });
  const snap = store.snapshot(id);
  assert.deepEqual(snap.items, batch(2, 500, 225).map(m => JSON.stringify(m)));
  assert.ok(snap.truncated);
  assert.deepEqual(fs.readFileSync(file(".jsonl")), saved);
  store._publishMigration = commit;
  store.flushAll();
  assert.ok(!store.info(id).writePending);
  assert.equal(store._retryBytes, 0);
  await store.close();
  exact(open(), batch(5, 500, 222));
});

test("a replacement that outgrows its retry allowance cannot overwrite the old branch with a suffix", async t => {
  const { open, file } = fixture(t);
  const store = open({ retryMaxBytes: 1600 });
  const initial = batch(3);
  write(store, initial);
  const saved = fs.readFileSync(file(".jsonl"));
  store._publishMigration = () => { throw new Error("disk unavailable"); };
  const fresh = batch(4, 80, 222);
  store.seedOrMerge(id, fresh, { keepLive: true });
  assert.ok(store.info(id).writePending);
  store.record(id, { type: "message_end", message: msg(226, 3000) });
  assert.ok(!store.info(id).writePending && store.info(id).dropped);
  assert.equal(store._retryBytes, 0);
  await store.close();
  assert.deepEqual(fs.readFileSync(file(".jsonl")), saved);
  exact(open(), initial);
});

test("pending seed recorded while indexing cannot append an old checkpoint to a newly published branch", async t => {
  const { open } = fixture(t);
  const prior = open();
  write(prior, batch(15));
  await prior.close();
  const store = open({ syncScanMaxBytes: 0, ckptIntervalBytes: 0, ckptMinBytes: 1 });
  assert.equal(store.info(id).indexing, true);
  const updated = batch(3, 2100, 300);
  store.seedOrMerge(id, updated, { keepLive: true });
  store.record(id, { type: "message_end", message: msg(303) });
  await store.whenIndexed(id);
  exact(store, batch(4, 2100, 300));
  await store.close();
  const latest = open();
  await ready(latest);
  exact(latest, batch(4, 2100, 300));
});

test("prewarming respects the number of attempts and keeps the newest fitting room when the cache is small", async t => {
  const { open, file } = fixture(t);
  const prior = open({ segmentMaxBytes: 0 });
  for (let i = 0; i < 8; i++) {
    const name = id + i;
    write(prior, batch(4, 2400, i * 10), name);
    const when = new Date(1750000000000 + i * 2000);
    fs.utimesSync(file(i + ".jsonl"), when, when);
  }
  await prior.close();
  const store = open({ cacheTotalMaxBytes: 14000, prewarm: true, prewarmMinBytes: 100, prewarmMaxRooms: 3 });
  let probes = 0;
  const probe = store._probeBase;
  store._probeBase = function (...args) { probes++; return probe.apply(this, args); };
  await store.prewarmReady();
  assert.ok(probes <= 3 && probes >= 1);
  assert.deepEqual([...store._prewarmed.keys()], [id + "7"]);
  assert.ok(store.cacheStats().warmBytes <= 14000);
  assert.equal(store._roomDirs.size, 0);
  assert.equal(store.info(id + "7").seq, 4);
});

test("a current checkpoint avoids reading older manifest snapshots during speculative prewarm only", async t => {
  const { open, file } = fixture(t);
  const prior = open();
  const messages = batch(18);
  write(prior, messages);
  assert.ok(prior._writeCheckpoint(prior.rooms.get(id)));
  const tail = msg(18, 100);
  write(prior, [tail]);
  await prior.close();
  const manifest = file(".index.json");
  assert.ok(JSON.parse(fs.readFileSync(manifest)).segments.length > 2);

  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", function (name) {
    if (name === manifest) reads++;
    return read.apply(this, arguments);
  });
  const store = open({ prewarm: true, prewarmMinBytes: 1024 });
  await store.prewarmReady();
  assert.equal(store._prewarmed.size, 0);
  assert.equal(reads, 0, "a verified checkpoint already bounds the tail");
  assert.equal((await ready(store)).msgCount, messages.length + 1);
  assert.ok(reads > 0, "opening the room still loads its manifest");
  exact(store, [...messages, tail]);
});

test("prewarming repairs an oversized manifest even when a checkpoint covers the transcript", async t => {
  const { open, file } = fixture(t);
  const prior = open();
  const messages = batch(10);
  write(prior, messages);
  assert.ok(prior._writeCheckpoint(prior.rooms.get(id)));
  await prior.close();
  const manifest = file(".index.json");
  fs.truncateSync(manifest, 8 * MB + 1);
  const store = open({ prewarm: true, prewarmMinBytes: 1024 });
  await store.prewarmReady();
  assert.equal(store._prewarmed.has(id), true);
  assert.ok(fs.statSync(manifest).size < MB);
  assert.ok(JSON.parse(fs.readFileSync(manifest)).segments.every(segment => segment.state));
  exact(store, messages);
});

test("prewarming verifies the checkpoint before skipping a segmented room", async t => {
  const { open, file } = fixture(t);
  const prior = open();
  const messages = batch(10);
  write(prior, messages);
  assert.ok(prior._writeCheckpoint(prior.rooms.get(id)));
  await prior.close();
  const pointer = file(".ckpt.json");
  const bad = { ...JSON.parse(fs.readFileSync(pointer)), sum: "0".repeat(40) };
  fs.writeFileSync(pointer, JSON.stringify(bad));
  const store = open({ prewarm: true, prewarmMinBytes: 1024 });
  await store.prewarmReady();
  assert.equal(store._prewarmed.has(id), true);
  assert.notEqual(JSON.parse(fs.readFileSync(pointer)).sum, bad.sum);
  exact(store, messages);
});

test("restoring long checkpoint ranges only materializes the newest superseded IDs", t => {
  const { open, file } = fixture(t);
  const store = open({ supersededMax: 4 });
  for (const ranges of [
    [[1, 100000], [100010, 100011]],
    [[100010, 100011], [6, 100000], [1, 10], [1, 10]],
  ]) {
    const room = store._newRoom(id, file(".jsonl"));
    const initial = store._statePayload(room);
    const record = {
      ...initial,
      rev: "legacy",
      maxSeq: 100015,
      superseded: ranges,
      pending: [1, 7, 99999, 100005, 100010, 100015].map(seq => ({ seq, text: String(seq) })),
    };
    assert.equal(store._stateRecValid(record), null);
    const original = JSON.stringify(record);
    let ids = room.superseded;
    let peak = 0;
    Object.defineProperty(room, "superseded", {
      get() { return ids; },
      set(value) { peak = Math.max(peak, value.size); ids = value; },
    });
    store._applyStateRec(room, record);
    assert.deepEqual([...room.superseded], [99999, 100000, 100010, 100011]);
    assert.deepEqual(room.pendingRemotes.map(row => row.seq), [100005, 100015]);
    assert.equal(JSON.stringify(record), original, "do not mutate reusable segment states");
    assert.ok(peak <= 4, "the room must never hold the entire historical set");
  }
});

test("prewarm keeps a pending echo when a smaller recovery window replaces an older checkpoint", async t => {
  const { open, file } = fixture(t);
  const prior = open({ segmentMaxBytes: 0, cacheSize: 2, supersededMax: 20 });
  for (let seq = 1; seq <= 13; seq++) {
    const text = "send-" + seq;
    prior.record(id, { type: "remote_message", text, at: seq, cid: text });
    if (seq <= 12) prior.markRemoteFailed(id, text, text);
  }
  assert.ok(prior._writeCheckpoint(prior.rooms.get(id)));
  const lastRow = () => JSON.parse(fs.readFileSync(file(".jsonl"), "utf8").trimEnd().split("\n").at(-1));
  assert.deepEqual(lastRow().superseded, [[1, 12]]);
  const tail = msg(14, 1500);
  write(prior, [tail]);
  await prior.close();

  const options = { segmentMaxBytes: 0, cacheSize: 2, supersededMax: 4, ckptIntervalBytes: 1 };
  const store = open({ ...options, prewarm: true, prewarmMinBytes: 1024 });
  await store.prewarmReady();
  assert.ok(store._prewarmed.has(id));
  assert.deepEqual(lastRow().superseded, [[9, 12]]);
  for (const active of [store, open(options)]) {
    assert.equal((await ready(active)).seq, 14);
    assert.deepEqual(active.tailHashes(id), [hashOf(tail)]);
    assert.deepEqual(active.rooms.get(id).pendingRemotes.map(row => row.cid), ["send-13"]);
    assert.deepEqual([...active.rooms.get(id).superseded], [9, 10, 11, 12]);
    await active.close();
  }
});

test("a short backward read must not truncate complete messages before the torn tail", t => {
  const { open, file } = fixture(t);
  const room = { id, file: file(".jsonl") };
  const store = open();
  const valid = batch(140, 980).map((m, i) => JSON.stringify({ k: "msg", seq: i + 1, m }) + "\n").join("");
  const original = valid + '{"k":"msg","seq":141';
  fs.writeFileSync(room.file, original);
  const read = fs.readSync;
  let interrupted = false;
  const mock = t.mock.method(fs, "readSync", function (fd, data, off, len, pos) {
    if (!interrupted && len === 65536) {
      interrupted = true;
      return 0;
    }
    return read.apply(this, arguments);
  });
  const success = store._repairTail(room);
  mock.mock.restore();
  assert(interrupted);
  assert.equal(success, false);
  assert.equal(fs.statSync(room.file).size, Buffer.byteLength(original));
  assert.equal(fs.readFileSync(room.file, "utf8"), original);
  assert(store._repairTail(room));
  assert.equal(fs.readFileSync(room.file, "utf8"), valid);
});

test("cold full scan seals with its known event count without another synchronous pass", async t => {
  const { open, file } = fixture(t);
  const entries = batch(701, 1640);
  const body = [{ k: "meta", seq: 0, rev: "cold" }, ...entries.map((m, i) => ({ k: "msg", seq: i + 1, m }))];
  fs.writeFileSync(file(".jsonl"), body.map(line => JSON.stringify(line) + "\n").join(""));
  const store = open({ segmentMaxBytes: MB, syncScanMaxBytes: 1, cacheSize: 12 });
  const read = fs.readSync;
  const bulk = [];
  const monitor = t.mock.method(fs, "readSync", function (fd, data, off, len, pos) {
    if (len >= 8192) bulk.push(len);
    return read.apply(this, arguments);
  });
  assert.equal((await ready(store)).msgCount, entries.length);
  monitor.mock.restore();
  assert.equal(bulk.length, 0);
  const manifest = JSON.parse(fs.readFileSync(file(".index.json"), "utf8"));
  assert.equal(manifest.segments[0].events, body.length);
  exact(store, entries, { limit: 900, maxBytes: 4 * MB });
});

test("a cold read in flight closes its descriptor and cannot publish into a reset room", async t => {
  const { open, file } = fixture(t);
  const messages = batch(167, 4511);
  fs.writeFileSync(file(".jsonl"), messages.map((m, i) => JSON.stringify({ k: "msg", seq: i + 1, m }) + "\n").join(""));
  const store = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
  const raw = fs.promises.open;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let held = false, descriptor;
  t.mock.method(fs.promises, "open", async (name, flags, ...rest) => {
    const h = await raw(name, flags, ...rest);
    if (name === file(".jsonl") && flags === "r" && !held) {
      held = true;
      descriptor = h;
      const read = h.read.bind(h);
      h.read = async (...args) => {
        const result = await read(...args);
        started.resolve();
        await resume.promise;
        return result;
      };
    }
    return h;
  });
  assert(store.info(id).indexing);
  const indexed = store.whenIndexed(id);
  try {
    await Promise.race([started.promise, indexed]);
    assert(held, "expected an asynchronous read");
    assert(store.reset(id));
    write(store, [msg(201, 30)]);
  } finally {
    resume.resolve();
    await indexed;
  }
  assert.equal(descriptor.fd, -1);
  exact(store, [msg(201, 30)]);
  assert.equal(store.info(id).msgCount, 1);
});

test("a split checkpoint prefix is recognized before parsing its large duplicate body", t => {
  const { open } = fixture(t);
  const store = open();
  const extra = "x".repeat(1024 * 1024);
  const checkpoint = Buffer.from(JSON.stringify({ k: "ckpt", seq: 1, body: extra }) + "\n");
  const record = Buffer.from(JSON.stringify({ k: "msg", seq: 2, m: { role: "assistant", content: "café 👋" } }) + "\n");
  const lines = [];
  store._ingestLine = (_room, _ctx, text) => lines.push(text.length);
  for (const cut of [1, 7, 11, 12, 13, 134, 256, 257, 512]) {
    const ctx = store._newIndexCtx();
    const feed = store._lineFeeder({}, ctx);
    feed(checkpoint.subarray(0, cut));
    for (let i = cut; i < checkpoint.length; i += 65536) feed(checkpoint.subarray(i, i + 65536));
    feed(record.subarray(0, record.length - 6));
    feed(record.subarray(record.length - 6));
    assert.equal(ctx.lines, 2);
    assert.deepEqual(lines.splice(0), [record.toString().trimEnd().length]);
  }
});

for (const fault of ["short", "grew", "changed"]) {
  test("cold repair preserves the file on an unfinished backward read — " + fault, async t => {
    const { open, file } = fixture(t);
    const target = file(".jsonl");
    const valid = batch(220, 500).map((m, i) => JSON.stringify({ k: "msg", seq: i + 1, m }) + "\n").join("");
    const original = valid + '{"k":"msg"';
    fs.writeFileSync(target, original);
    let expected = original;
    const store = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
    const raw = fs.promises.open;
    let changed = false;
    let displaced = null;
    const probe = t.mock.method(fs.promises, "open", async (name, flags, ...rest) => {
      const handle = await raw(name, flags, ...rest);
      if (name === target && flags === "r+") {
        const read = handle.read.bind(handle);
        handle.read = async (buf, offset, length, position) => {
          const result = await read(buf, offset, length, position);
          if (length > 1 && !changed) {
            changed = true;
            if (fault === "short") return { bytesRead: 0, buffer: buf };
            if (fault === "grew") {
              const suffix = ',"seq":221,"m":{"role":"assistant","content":"saved"}}\n';
              fs.appendFileSync(target, suffix);
              expected += suffix;
            } else {
              const replacement = target + ".new";
              expected = original.replace("reply-0", "reply-x");
              fs.writeFileSync(replacement, expected);
              if (process.platform === "win32") {
                // Move the open target aside first: libuv's MoveFileExW rejects replacing an open destination on Windows.
                displaced = target + ".old";
                fs.renameSync(target, displaced);
                fs.renameSync(replacement, target);
                try { fs.unlinkSync(displaced); displaced = null; } catch {}
              } else {
                fs.renameSync(replacement, target);
              }
            }
          }
          return result;
        };
      }
      return handle;
    });
    const info = await ready(store);
    probe.mock.restore();
    if (displaced) try { fs.unlinkSync(displaced); } catch {}
    assert.equal(changed, true);
    assert.equal(info.indexFailed, true);
    assert.equal(fs.statSync(target).size, Buffer.byteLength(expected));
    assert.equal(fs.readFileSync(target, "utf8"), expected);
    await store.close();
    const next = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
    const fresh = await ready(next);
    assert.equal(fresh.indexFailed, false);
    assert.equal(fresh.msgCount, fault === "grew" ? 221 : 220);
    assert(fs.readFileSync(target, "utf8").startsWith(expected.slice(0, valid.length)));
  });
}

test("cold input trims the hot cache once per slice and preserves its exact UTF-8 suffix", t => {
  const { open, file } = fixture(t);
  const store = open({ cacheSize: 12, cacheMaxBytes: 1200 });
  const room = store._newRoom(id, file(".jsonl"));
  const ctx = store._newIndexCtx();
  const feed = store._lineFeeder(room, ctx);
  const messages = batch(500, 4);
  const line = (m, seq) => JSON.stringify({ k: "msg", seq, m }) + "\n";
  const input = Buffer.from(messages.map((m, i) => line(m, i + 1)).join(""));
  let trims = 0;
  for (const method of ["shift", "splice"]) {
    const remove = room.recent[method];
    room.recent[method] = function (...args) {
      trims++;
      return remove.apply(this, args);
    };
  }
  const check = expected => {
    const json = expected.map(m => JSON.stringify(m));
    assert.deepEqual(room.recent.map(entry => entry.json), json);
    assert.equal(room.recentBytes, json.reduce((sum, value) => sum + Buffer.byteLength(value), 0));
  };
  feed(input, true);
  check(messages.slice(-12));
  assert.ok(trims <= 1, "evictions must not shift the retained window for every row");

  const large = { ...msg(501), content: "👋".repeat(400) };
  const split = Buffer.from(line(large, 501));
  feed(split.subarray(0, 300), true);
  check(messages.slice(-12));
  feed(split.subarray(300), true);
  check([large]); // A single entry can exceed the byte cap.
  const tail = batch(5, 0, 502).map(m => ({ ...m, content: "汉".repeat(100) }));
  feed(Buffer.from(tail.map((m, i) => line(m, i + 502)).join("")));
  check(tail.slice(-3));
  store._finishIndex(room, ctx);
  assert.equal(room.seq, 506);
  assert.equal(room.indexPartial, false);
});

test("an interrupted cold slice leaves only its bounded, ordered hot cache", t => {
  const { open, file } = fixture(t);
  const store = open({ cacheSize: 3 });
  const room = store._newRoom(id, file(".jsonl"));
  const feed = store._lineFeeder(room, store._newIndexCtx());
  const ingest = store._ingestLine;
  store._ingestLine = function (...args) {
    if (room.seq === 8) throw new Error("interrupted scan");
    ingest.apply(this, args);
  };
  const data = transcript("partial", batch(12, 100));
  assert.throws(() => feed(Buffer.from(data)), /interrupted scan/);
  assert.deepEqual(room.recent.map(entry => entry.seq), [6, 7, 8]);
  assert.equal(room.recentBytes, room.recent.reduce((n, entry) => n + Buffer.byteLength(entry.json), 0));
});

test("cold input slices keep the same first and trailing alignment anchors through remote echoes", t => {
  const { open, file } = fixture(t);
  const store = open({ cacheSize: 2, cacheMaxBytes: 1800 });
  for (const stride of [17, 211, 1024, 8192, 65536]) {
    const rows = [{ k: "meta", seq: 0, rev: "slices" }];
    const expected = [];
    let seq = 0;
    for (let i = 0; i < 351; i++) {
      if (i % 21 === 0) rows.push({ k: "remote", seq: ++seq, text: "reply-" + i, at: i + 1 });
      if (i % 59 === 20) {
        const h = i.toString(16).padStart(64, "0");
        rows.push({ k: "msg", seq: ++seq, enc: 1, role: "assistant", h, ct: "fixture" });
        expected.push(h);
      }
      const m = { ...msg(i, 57), role: i % 21 === 0 ? "user" : "assistant" };
      if (m.role === "user") m.content = "reply-" + i;
      rows.push({ k: "msg", seq: ++seq, m });
      expected.push(hashOf(m));
      if (i % 12 === 7) rows.push({ k: "msg", seq: ++seq, m: { role: "system", content: "hidden" } });
    }
    const raw = Buffer.from(rows.map(row => JSON.stringify(row) + "\n").join(""));
    const room = store._newRoom(id, file(".jsonl"));
    const ctx = store._newIndexCtx();
    const feed = store._lineFeeder(room, ctx);
    for (let off = 0; off < raw.length; off += stride) {
      feed(raw.subarray(off, off + stride));
      assert.equal(ctx.lastMessages.length, 0);
    }
    store._finishIndex(room, ctx);
    assert.equal(room.msgCount, expected.length);
    assert.equal(room.firstMsgHash, expected[0]);
    assert.equal(room.lastMsgHash, expected.at(-1));
    assert.deepEqual(room._hashTail, expected.slice(-8));
    assert.deepEqual(room.pendingRemotes, []);
    assert.equal(room.recent.length, 2);
    assert.equal(room.indexPartial, false);
  }
});

function transcript(rev, entries, first = 1) {
  const rows = first === 1 ? [{ k: "meta", seq: 0, rev }] : [];
  entries.forEach((m, i) => rows.push({ k: "msg", seq: first + i, m }));
  return rows.map(row => JSON.stringify(row) + "\n").join("");
}

for (const sync of [true, false]) {
  test("a restored file never inherits the checkpoint or tail cut from its predecessor (" + (sync ? "sync" : "async") + ")", async t => {
    const { open, file } = fixture(t);
    const path = file(".jsonl");
    const first = open({ segmentMaxBytes: 0, ckptMinBytes: 1, ckptIntervalBytes: 1 });
    write(first, [msg(0)]);
    await first.close();
    assert.ok(fs.existsSync(file(".ckpt.json")));
    fs.appendFileSync(path, transcript(null, [msg(1)], 2));

    const actual = [msg(7, 100)];
    const valid = transcript("restored", actual);
    const swap = () => {
      fs.writeFileSync(file(".copy"), valid + '{"k":"msg","seq":2,"m":"' + "z".repeat(32000));
      fs.renameSync(file(".copy"), path);
    };
    const opts = { segmentMaxBytes: 0, syncScanMaxBytes: sync ? MB : 1 };
    const reader = open(opts);
    if (sync) {
      const repair = reader._repairTail;
      t.mock.method(reader, "_repairTail", function (...args) {
        swap();
        return repair.apply(this, args);
      }, { times: 1 });
    } else {
      assert.equal(reader.info(id).indexing, true);
      swap();
    }
    assert.equal((await ready(reader)).rev, "restored");
    exact(reader, actual);
    const disk = fs.readFileSync(path, "utf8");
    assert.ok(disk.startsWith(valid));
    assert.ok(!disk.slice(valid.length).includes("zzzz"));
    write(reader, [msg(8, 200)]);
    await reader.close();
    const final = open(opts);
    assert.equal((await ready(final)).indexFailed, false);
    exact(final, [...actual, msg(8, 200)]);
  });
}

test("a scan cannot publish a mixture of old and new bytes after a same-size in-place restore", async t => {
  const { open, file } = fixture(t);
  const target = file(".jsonl");
  const prior = batch(460, 940, 100);
  const restored = batch(460, 940, 500);
  const a = transcript("history-a", prior);
  const b = transcript("history-b", restored);
  assert.equal(Buffer.byteLength(a), Buffer.byteLength(b));
  fs.writeFileSync(target, a);
  const time = new Date(1700000000000);
  fs.utimesSync(target, time, time);
  const reader = open({ segmentMaxBytes: 0, syncScanMaxBytes: 1, cacheSize: 1000 });
  const feed = reader._lineFeeder.bind(reader);
  let changed = false;
  reader._lineFeeder = (room, ctx) => {
    const parse = feed(room, ctx);
    return (...args) => {
      parse(...args);
      if (changed) return;
      changed = true;
      fs.writeFileSync(target, b);
      fs.utimesSync(target, time, time);
    };
  };
  // Give filesystems with coarse time resolution a distinct change time.
  await new Promise(resolve => setTimeout(resolve, 25));
  const info = await ready(reader);
  assert.equal(changed, true);
  assert.equal(info.rev, "history-b");
  assert.equal(info.indexFailed, false);
  exact(reader, restored);
});

test("a prewarmed entry cannot hide a replaced sealed segment that has the same length", async t => {
  const { open, file } = fixture(t);
  const sealed = file(".0001.jsonl");
  const current = [msg(3), msg(4)];
  fs.writeFileSync(sealed, transcript("new", [msg(2)]));
  fs.writeFileSync(file(".jsonl"), transcript(null, current.slice(1), 2));
  const store = open({ segmentMaxBytes: 0, prewarm: true, prewarmMinBytes: 1, ckptPayloadMaxBytes: 16 });
  await store.prewarmReady();
  assert.equal(store._prewarmed.has(id), true);
  fs.writeFileSync(file(".tmp"), transcript("new", current.slice(0, 1)));
  fs.renameSync(file(".tmp"), sealed);
  assert.equal((await ready(store)).indexFailed, false);
  exact(store, current);
});

test("repeated rotation degrades without publishing mixed results or assigning a checkpoint", async t => {
  const { open, file } = fixture(t);
  const reader = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
  let updates = 0;
  const target = file(".jsonl");
  fs.writeFileSync(target, transcript("initial", batch(20, 130)));
  const scan = reader._scanVirtualAsync.bind(reader);
  reader._scanVirtualAsync = async (...args) => {
    const position = await scan(...args);
    updates++;
    fs.writeFileSync(file(".restored"), transcript("replacement-" + updates, [msg(updates)]));
    fs.renameSync(file(".restored"), target);
    return position;
  };
  assert.equal((await ready(reader)).indexFailed, true);
  assert.equal(updates, 2);
  const data = reader.snapshot(id);
  assert.ok(data.historyIncomplete && data.truncated && !data.items.length);
  assert.equal(fs.existsSync(file(".ckpt.json")), false);
  assert.equal(fs.readFileSync(target, "utf8"), transcript("replacement-2", [msg(2)]));
});

for (const state of ["absent", "swapped", "torn"]) {
  test("active transcript waits for its original file, including earlier pages and queued data — " + state, async t => {
    const { open, file } = fixture(t);
    const target = file(".jsonl");
    const opts = { segmentMaxBytes: 0, cacheSize: 2 };
    const store = open(opts);
    const messages = batch(16, 1000);
    write(store, messages);
    const held = file(".away");
    const original = fs.readFileSync(target);
    const other = transcript("other", batch(16, 1000, 300)) + (state === "torn" ? '{"k":"msg"' : "");
    fs.renameSync(target, held);
    if (state !== "absent") fs.writeFileSync(target, other);
    try {
      const preview = store.snapshot(id);
      assert.ok(preview.items.every(item => messages.some(m => JSON.stringify(m) === item)));
      assert.equal(preview.truncated, true);
      write(store, [msg(99)]);
      assert.equal(store.info(id).writeConflict, true);
      assert.equal(store.capInfo(id).writePending, true);
      assert.equal(store.capInfo(id).writeConflict, true);
      assert.equal(fs.existsSync(target), state !== "absent");
      if (state !== "absent") assert.equal(fs.readFileSync(target, "utf8"), other);
      assert.deepEqual(fs.readFileSync(held), original);
      write(store, [msg(79)], "separate");
      assert.equal(store.info("separate").writePending, undefined);
    } finally {
      fs.renameSync(held, target);
      store.flushAll();
    }
    assert.equal(store.capInfo(id), null);
    assert.equal(store.info(id).writeConflict, undefined);
    await store.close();
    exact(open(opts), [...messages, msg(99)]);
  });
}

test("a retry of an unconfirmed disk sync must still refer to the same file", async t => {
  const { open, file } = fixture(t);
  const store = open({ segmentMaxBytes: 0 });
  const target = file(".jsonl");
  const old = file(".held");
  write(store, [msg(1)]);
  t.mock.method(store, "_fsyncFile", () => false, { times: 1 });
  write(store, [msg(2)]);
  assert.ok(store.info(id).writePending);
  fs.renameSync(target, old);
  const replacement = transcript("another", [msg(3)]);
  fs.writeFileSync(target, replacement);
  try {
    store.flushAll();
    assert.equal(store.info(id).writeConflict, true);
    assert.equal(fs.readFileSync(target, "utf8"), replacement);
  } finally {
    fs.renameSync(old, target);
    store.flushAll();
  }
  assert.equal(store.info(id).writePending, undefined);
  await store.close();
  exact(open(), [msg(1), msg(2)]);
});

for (const inFlight of [false, true]) {
  test("a sync client cannot redirect a pending branch replacement to a restored copy (staged=" + inFlight + ")", async t => {
    const { open, file } = fixture(t);
    const store = open({ segmentMaxBytes: 0 });
    const target = file(".jsonl");
    const held = file(".held");
    const incoming = [msg(90), msg(91)];
    const other = transcript("another", [msg(3)]);
    write(store, [msg(1), msg(2)]);
    const swap = () => {
      fs.renameSync(target, held);
      fs.writeFileSync(target, other);
    };
    if (inFlight) {
      const sync = store._fsyncFile;
      t.mock.method(store, "_fsyncFile", function (...args) {
        const ok = sync.apply(this, args);
        if (args[0].endsWith(".tmp") && !fs.existsSync(held)) swap();
        return ok;
      });
    } else swap();
    try {
      const result = store.seedOrMerge(id, incoming, { keepLive: true });
      assert.ok(result.reset);
      store.flushAll();
      assert.equal(store.info(id).writeConflict, true);
      assert.equal(fs.readFileSync(target, "utf8"), other);
      assert.deepEqual(store.snapshot(id).items, incoming.map(m => JSON.stringify(m)));
    } finally {
      t.mock.restoreAll();
      if (fs.existsSync(held)) fs.renameSync(held, target);
      store.flushAll();
    }
    assert.equal(store.info(id).writeConflict, undefined);
    await store.close();
    exact(open(), incoming);
  });
}

test("a reset before the first cold read checks both the sealed prefix and the active version", async t => {
  const { open, file } = fixture(t);
  const target = file(".jsonl");
  const sealed = file(".0001.jsonl");
  fs.writeFileSync(sealed, transcript("original", [msg(1)]));
  fs.writeFileSync(target, transcript(null, [msg(2)], 2));
  const store = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
  assert.ok(store.info(id).indexing);
  const swapped = transcript(null, [msg(9)], 2);
  fs.writeFileSync(file(".replacement"), swapped);
  fs.renameSync(file(".replacement"), target);
  assert.equal(store.reset(id), false);
  assert.equal(fs.readFileSync(target, "utf8"), swapped);
  assert.equal(fs.readFileSync(sealed, "utf8"), transcript("original", [msg(1)]));
  await store.whenIndexed(id);
  assert.equal(store.reset(id), true);
  assert.equal(fs.existsSync(sealed), false);
  assert.equal(fs.readFileSync(target, "utf8"), "");
});

// Pause a single real durability operation while another actor uses the
// same room. The gate also catches a regression to a blocking sync call.
function holdColdSync(t, match) {
  const open = fs.promises.open;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let handle;
  t.mock.method(fs.promises, "open", async (name, flags, ...rest) => {
    const h = await open(name, flags, ...rest);
    if (match(name, flags) && !handle) {
      const sync = h.sync.bind(h);
      h.sync = async () => {
        if (!handle) {
          handle = h;
          started.resolve();
          await resume.promise;
        }
        return sync();
      };
    }
    return h;
  });
  return async (indexed, act) => {
    try {
      await Promise.race([started.promise, indexed]);
      assert.ok(handle, "no asynchronous durability operation");
      await act();
    } finally {
      resume.resolve();
      await indexed;
    }
    assert.equal(handle.fd, -1);
  };
}

for (const op of ["reset", "drop", "shutdown", "restore"]) {
  test("cold durability stays bound to the original history during " + op, async t => {
    const { open, file, dir } = fixture(t);
    const original = batch(8, 500), incoming = batch(8, 500, 8);
    fs.writeFileSync(file(".jsonl"), transcript("before", original));
    const pause = holdColdSync(t, name => name.startsWith(file(".ckpt.json.")));
    const store = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
    assert(store.info(id).indexing);
    let closing;
    await pause(store.whenIndexed(id), async () => {
      assert.equal(store.info(id).rev, null);
      assert.equal(store.record(id, { type: "message_end", message: msg(30) }), 0);
      if (op === "reset") {
        assert.equal(store.reset(id), true);
        write(store, incoming);
      } else if (op === "drop") {
        assert.equal(store.drop(id), true);
        assert.equal(store.roomFileExists(id), false);
      } else if (op === "shutdown") {
        let settled = false;
        closing = store.close().finally(() => { settled = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false);
      } else {
        fs.writeFileSync(file(".replacement"), transcript("newrev", incoming));
        fs.renameSync(file(".replacement"), file(".jsonl"));
      }
    });
    await closing;
    assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp")), false);
    if (op === "drop") {
      assert.equal(store.roomFileExists(id), false);
      return;
    }
    if (op === "reset") assert(!fs.existsSync(file(".ckpt.json")));
    if (op === "restore") {
      assert.equal(store.info(id).rev, "newrev");
      assert.equal(JSON.parse(fs.readFileSync(file(".ckpt.json"))).rev, "newrev");
    }
    const expected = op === "reset" ? incoming : [...(op === "restore" ? incoming : original), msg(30)];
    if (op !== "shutdown") exact(store, expected);
    await store.close();
    exact(open({ segmentMaxBytes: 0 }), expected);
  });
}

test("cold durability lets a live viewer join a prewarm and replay writes in order", async t => {
  const { open, file } = fixture(t);
  const original = batch(12, 1100);
  fs.writeFileSync(file(".jsonl"), transcript("first", original));
  const pause = holdColdSync(t, name => name.startsWith(file(".index.json.")));
  const store = open({ prewarm: true, prewarmMinBytes: 1, syncScanMaxBytes: 1 });
  await pause(store.prewarmReady(), () => {
    assert(store.info(id).indexing);
    for (const message of [msg(12), msg(13)]) assert.equal(store.record(id, { type: "message_end", message }), 0);
  });
  const expected = [...original, msg(12), msg(13)];
  exact(store, expected);
  assert.equal(store._prewarmed.has(id), false);
  await store.close();
  exact(open(), expected);
});

for (const failAt of ["transcript", "pointer", "directory"]) {
  test("cold durability handles failure at " + failAt + " without losing a line or reusing pending metadata", async t => {
    const { open, file, dir } = fixture(t);
    const original = batch(12, 180);
    const options = { segmentMaxBytes: 0, ckptMinBytes: 1, ckptIntervalBytes: 1 };
    const writer = open(options);
    write(writer, original.slice(0, 1));
    await writer.close();
    const pointer = file(".ckpt.json");
    const prior = fs.readFileSync(pointer, "utf8");
    fs.appendFileSync(file(".jsonl"), transcript(null, original.slice(1), 2));
    const raw = fs.promises.open;
    let failed = 0;
    t.mock.method(fs.promises, "open", async (...args) => {
      const h = await raw(...args);
      const [name, flags] = args;
      if (failAt === "transcript" ? name === file(".jsonl") && flags === "r+" :
          failAt === "pointer" ? name.startsWith(pointer + ".") : name === dir) {
        h.sync = async () => { failed++; throw Object.assign(new Error("disk unavailable"), { code: "EIO" }); };
      }
      return h;
    });
    const store = open({ ...options, syncScanMaxBytes: 1 });
    await ready(store);
    assert.equal(failed, 1);
    assert.equal(fs.readFileSync(pointer, "utf8") === prior, failAt !== "directory");
    assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp")), false);
    const live = store.rooms.get(id);
    if (failAt === "directory") assert.equal(live.dirSynced, false);
    exact(store, original);
    write(store, [msg(12)]);
    await store.close();
    exact(open(), [...original, msg(12)]);
  });
}

for (const rolled of [false, true]) {
  test("a failed first batch rename keeps every pending line and permits an independent write (rollover " + rolled + ")", async t => {
    const { open, file, dir } = fixture(t);
    const options = { segmentMaxBytes: 1800 };
    const store = open(options);
    const batchToWrite = batch(3, 440);
    const existing = rolled ? [msg(99, 700)] : [];
    write(store, existing);
    for (const message of batchToWrite) store.record(id, { type: "message_end", message });
    const room = store.rooms.get(id);
    const pending = room.buf.slice();
    const rename = fs.renameSync;
    let rejected = 0;
    const block = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === file(".jsonl")) {
        rejected++;
        assert.equal(fs.statSync(to).size, 0);
        throw new Error("volume busy");
      }
      return rename(from, to);
    });
    store.flushAll();
    assert.equal(rejected, 1);
    assert.deepEqual(room.buf, pending);
    assert.equal(fs.statSync(file(".jsonl")).size, 0);
    assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp")), false);
    write(store, [msg(81, 30)], "independent");
    assert.equal(store.rooms.get("independent").buf.length, 0);
    block.mock.restore();
    store.flushAll();
    assert.equal(room.buf.length, 0);
    await store.close();
    const reader = open(options);
    exact(reader, [...existing, ...batchToWrite]);
    assert.deepEqual(reader.recent("independent").messages, [msg(81, 30)]);
  });
}

test("recovery removes only unpublished first batches belonging to the requested room", t => {
  const { open, dir } = fixture(t);
  const first = path.join(dir, ".append!" + id + "!abcd1234abcd.tmp");
  const next = path.join(dir, ".append!other!abcd1234abcd.tmp");
  const unknown = path.join(dir, ".append!" + id + "!private.tmp");
  const store = open();
  for (const name of [first, next, unknown]) fs.writeFileSync(name, "no newline");
  store.info(id);
  assert(!fs.existsSync(first));
  assert(fs.existsSync(next) && fs.existsSync(unknown));
  assert.equal(store.drop("other"), true);
  assert(!fs.existsSync(next));
  assert.equal(fs.readFileSync(unknown, "utf8"), "no newline");
});

for (const operation of ["reset", "drop", "close", "append", "error"]) {
  test("pending replay sync respects " + operation + " without duplicate writes or a stale completion", async t => {
    const { open, file } = fixture(t);
    const initial = batch(5, 300);
    const old = file(".jsonl");
    fs.writeFileSync(old, transcript("start", initial));
    const store = open({ syncScanMaxBytes: 1, segmentMaxBytes: 0 });
    let setError = false;
    const raw = fs.promises.open;
    t.mock.method(fs.promises, "open", async (...args) => {
      const h = await raw(...args);
      if (operation === "error" && args[0] === old && args[1] === "r+" && fs.readFileSync(old, "utf8").includes("reply-91 ")) {
        h.sync = async () => { setError = true; throw new Error("sync paused"); };
      }
      return h;
    });
    const pause = holdColdSync(t, (name, flags) =>
      name === old && flags === "r+" && fs.readFileSync(old, "utf8").includes("reply-91 "));
    assert(store.info(id).indexing);
    const indexed = store.whenIndexed(id);
    assert.equal(store.record(id, { type: "message_end", message: msg(91) }), 0);
    let closing;
    await pause(indexed, async () => {
      assert.equal(store.whenIndexed(id), indexed);
      if (operation === "reset") {
        assert(store.reset(id));
        write(store, [msg(92)]);
      } else if (operation === "drop") {
        assert(store.drop(id));
        write(store, [msg(92)]);
      } else if (operation === "append") {
        write(store, [msg(92)]);
      } else if (operation === "close") {
        let done = false;
        closing = store.close().then(() => { done = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(done, false);
      }
    });
    if (operation === "error") {
      const room = store.rooms.get(id);
      assert(setError && room._syncPending);
      assert.equal(room.buf.length, 0);
      store.flushAll();
      assert.equal(room._syncPending, false);
    }
    await closing;
    await store.close();
    assert.equal(store._retiringIndexes.size, 0);
    const expected = ["reset", "drop"].includes(operation) ? [msg(92)] : [...initial, msg(91)];
    if (operation === "append") expected.push(msg(92));
    exact(open({ segmentMaxBytes: 0 }), expected);
  });
}

for (const operation of ["replace", "reset", "drop", "close"]) {
  test("a delayed file return check cannot write through a concurrent " + operation, async t => {
    const { open, file } = fixture(t);
    const store = open({ segmentMaxBytes: 0 });
    const active = file(".jsonl"), away = file(".held");
    write(store, [msg(1)]);
    const room = store.rooms.get(id);
    const suspended = Promise.withResolvers();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(fs.promises, "lstat", () => suspended.promise);
    fs.renameSync(active, away);
    room._writeFailures = 2;
    write(store, [msg(2)]);
    assert(room._writeConflict);
    fs.renameSync(away, active);
    t.mock.timers.tick(2000);
    assert.equal(store._returnChecks, 1);
    const original = fs.lstatSync(active);
    const other = transcript("other", [msg(9)]);
    if (operation === "replace") {
      fs.renameSync(active, away);
      fs.writeFileSync(active, other);
    } else if (operation === "reset") {
      assert(store.reset(id));
      write(store, [msg(3)]);
    } else if (operation === "drop") {
      assert(store.drop(id));
      write(store, [msg(3)]);
    } else await store.close();
    suspended.resolve(original);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store._returnChecks, 0);
    if (operation === "replace") {
      assert.equal(fs.readFileSync(active, "utf8"), other);
      assert(room._writeConflict && room.buf.length);
      fs.renameSync(away, active);
      store.flushAll();
    }
    assert.equal(room.timer, null);
    await store.close();
    const messages = ["reset", "drop"].includes(operation) ? [msg(3)] : [msg(1), msg(2)];
    exact(open({ segmentMaxBytes: 0 }), messages);
  });
}

test("return checks stay bounded when an entire volume disappears", async t => {
  const { open } = fixture(t);
  const store = open({ segmentMaxBytes: 0 });
  const items = Array.from({ length: 35 }, (_, n) => "broken-" + n);
  const suspended = Promise.withResolvers();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(fs.promises, "lstat", () => suspended.promise);
  for (const key of items) write(store, [msg(1)], key);
  for (const key of items) {
    const room = store.rooms.get(key);
    fs.renameSync(room.file, room.file + ".held");
    room._writeFailures = 2;
    store.record(key, { type: "message_end", message: msg(2) });
    store._flush(room, { force: true });
  }
  t.mock.timers.tick(2000);
  assert.equal(store._returnChecks, 8);
  assert.equal(store.retryingRooms, items.length);
  for (const room of store.rooms.values()) fs.renameSync(room.file + ".held", room.file);
  await store.close();
  suspended.reject(Object.assign(new Error("unmounted"), { code: "ENOENT" }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store._returnChecks, 0);
  assert.equal(store.retryingRooms, 0);
  assert.equal(store._retryBytes, 0);
  const reader = open({ segmentMaxBytes: 0 });
  for (const key of items) assert.deepEqual(reader.recent(key).messages, [msg(1), msg(2)]);
});
