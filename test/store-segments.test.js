"use strict";
/** Storage layout overhaul tests (directory grouping + segmentation + manifest index).
 *  Contract in relay/store.js header item 8: single file by default, seal active segment once it reaches segmentMaxBytes,
 *  manifest state reuses checkpoint payload shape, cold open scans only active segment, corrupt manifest falls back to rescan + rebuild. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { temporaryDirectories } = require("./helpers/temp-dirs.js");
const path = require("node:path");
const { RoomStore, encodeCwdSegment } = require("../relay/store");

const tmpDir = temporaryDirectories("pi-remote-seg-");
function openStore(dir, opts = {}) {
  return new RoomStore(dir, { persist: true, prewarm: false, ...opts });
}
const user = (text, ts) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const end = (message) => ({ type: "message_end", message });
// ~230-byte body -> ~300 bytes per persisted line.
const msg = (i, pad = 230) => end(user(`m${i}-` + "x".repeat(pad), i + 1));
const LIMITS = { limit: 100000, maxBytes: 64 * 1024 * 1024 };

/** Flush N entries in batches (simulates real 200ms/200-entry cadence where sealing happens between batches). */
function recordMany(s, n, { flushEvery = 5, pad = 230 } = {}) {
  for (let i = 0; i < n; i++) {
    s.record("r1", msg(i, pad));
    if ((i + 1) % flushEvery === 0) s.flushAll();
  }
  s.flushAll();
}

function roomFiles(dir, id) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.startsWith(id)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

function conversation(store, id) {
  return store.snapshot(id, LIMITS)?.items?.map(row => JSON.parse(row).content[0].text.split(":")[0]) ?? [];
}

function writeSeries(store, id, total) {
  for (let i = 0; i < total; i++) {
    store.record(id, end(user(id + "/" + i + ":" + "x".repeat(300), i + 1)));
    if (i % 3 === 2) store.flushAll();
  }
  store.flushAll();
  return Array.from({ length: total }, (_, n) => id + "/" + n);
}

for (const grouped of [false, true]) {
  test("numbered room IDs stay independent of sealed segments through reload and removal " + (grouped ? "grouped" : "flat"), async t => {
    const dir = tmpDir();
    const open = () => {
      const s = openStore(dir, { segmentMaxBytes: 2048 });
      if (grouped) s.setLocator(() => ({ deviceId: "desk", cwd: "/work" }));
      return s;
    };
    let s = open();
    t.after(() => s.close());
    const long = writeSeries(s, "topic.0001", 13);
    const child = writeSeries(s, "topic.0001.0001", 1);
    const short = writeSeries(s, "topic", 13);
    const alternate = writeSeries(s, "topic.0000", 2);
    await s.close();
    s = open();
    for (const [id, rows] of [["topic", short], ["topic.0001", long], ["topic.0001.0001", child], ["topic.0000", alternate]]) {
      assert.deepEqual(conversation(s, id), rows);
    }
    assert.ok(s.drop("topic.0001"));
    assert.equal(s.roomFileExists("topic.0001"), false);
    await s.close();
    s = open();
    assert.equal(s.exists("topic.0001"), false);
    assert.deepEqual(conversation(s, "topic"), short);
    assert.deepEqual(conversation(s, "topic.0001.0001"), child);
    assert.ok(s.drop("topic"));
    await s.close();
    s = open();
    assert.equal(s.exists("topic"), false);
    assert.deepEqual(conversation(s, "topic.0000"), alternate);
    assert.deepEqual(conversation(s, "topic.0001.0001"), child);
  });
}

test("the numbered room and parent each write an independent first batch in either order", async t => {
  for (const order of [["note", "note.0001"], ["note.0001", "note"]]) {
    const root = tmpDir();
    const writer = openStore(root, { segmentMaxBytes: 2048 });
    const first = writeSeries(writer, order[0], order[0] === "note" ? 15 : 1);
    assert.equal(writer.exists(order[1]), false);
    const second = writeSeries(writer, order[1], order[1] === "note" ? 15 : 1);
    await writer.close();
    const restored = openStore(root, { prewarm: true, prewarmMinBytes: 1 });
    t.after(() => restored.close());
    await restored.prewarmReady();
    assert.deepEqual(conversation(restored, order[0]), first);
    assert.deepEqual(conversation(restored, order[1]), second);
  }
});

test("clearing an empty parent never reaps the only numbered room, including after flat migration", async t => {
  const root = tmpDir();
  const writer = openStore(root);
  const expected = writeSeries(writer, "topic.0001", 1);
  await writer.close();
  const restored = openStore(root);
  t.after(() => restored.close());
  restored.setLocator(id => ({ deviceId: "desk", cwd: id === "topic.0001" ? "/long" : "/short" }));
  assert.ok(restored.drop("topic"));
  assert.deepEqual(conversation(restored, "topic.0001"), expected);
  assert.ok(restored._file("topic.0001").includes("--long--"));
  assert.ok(restored.drop("topic.0001"));
  assert.deepEqual(roomFiles(root, "topic"), []);
});

for (const requested of ["first", "first.0001"]) {
  test("a lone unmarked numbered file stays intact when asked to remove " + requested, async t => {
    const root = tmpDir();
    const writer = openStore(root);
    writeSeries(writer, "first.0001", 1);
    const before = writer._file("first.0001");
    await writer.close();
    const legacy = path.join(root, "first.0001.jsonl");
    fs.renameSync(before, legacy);
    const bytes = fs.readFileSync(legacy);
    const reopened = openStore(root);
    t.after(() => reopened.close());
    assert.equal(reopened.drop(requested), false);
    assert.deepEqual(fs.readFileSync(legacy), bytes);
    assert.deepEqual(fs.readdirSync(root), ["first.0001.jsonl"]);
  });
}

for (const action of ["move", "reset", "seed"]) {
  test("unmarked standalone history survives a cold " + action + " of its shorter name", async t => {
    const root = tmpDir();
    const legacy = path.join(root, "topic.0001.jsonl");
    const text = [JSON.stringify({ k: "meta", seq: 0, rev: "older" }),
      JSON.stringify({ k: "msg", seq: 1, m: user("original", 10) })].join("\n") + "\n";
    fs.writeFileSync(legacy, text);
    const store = openStore(root);
    t.after(() => store.close());
    if (action === "move") {
      store.setLocator(id => ({ deviceId: "desk", cwd: "/" + id }));
    } else if (action === "reset") {
      assert.equal(store.reset("topic"), false);
    } else {
      store.seedOrMerge("topic", [user("new", 20)]);
      store.flushAll();
    }
    assert.equal(fs.readFileSync(legacy, "utf8"), text);
    assert.equal(fs.existsSync(path.join(root, "topic.index.json")), false);
  });
}

test("cold reads and prewarm do not adopt an unclaimed standalone numbered file as a shorter room", async t => {
  const root = tmpDir();
  const legacy = path.join(root, "topic.0001.jsonl");
  const bytes = [JSON.stringify({ k: "meta", seq: 0, rev: "older" }),
    JSON.stringify({ k: "msg", seq: 1, m: user("original", 10) })].join("\n") + "\n";
  fs.writeFileSync(legacy, bytes);
  const store = openStore(root, { prewarm: true, prewarmMinBytes: 1 });
  t.after(() => store.close());
  await store.prewarmReady();
  assert.deepEqual(conversation(store, "topic"), []);
  assert.ok(store.info("topic").historyIncomplete);
  assert.equal(fs.readFileSync(legacy, "utf8"), bytes);
  assert.equal(fs.existsSync(path.join(root, "topic.index.json")), false);
});

test("a mismatched segment index cannot authorize deletion and does not block unrelated cleanup", async t => {
  const root = tmpDir();
  const writer = openStore(root, { segmentMaxBytes: 2048 });
  writeSeries(writer, "topic", 19);
  writeSeries(writer, "other", 1);
  await writer.close();
  const index = path.join(root, "topic.index.json");
  const saved = fs.readFileSync(index);
  const segment = path.join(root, "topic.0001.jsonl");
  const data = fs.readFileSync(segment);
  const store = openStore(root);
  t.after(() => store.close());
  const doc = JSON.parse(saved);
  fs.writeFileSync(index, JSON.stringify({ ...doc, room: "other" }));
  assert.deepEqual([...store.dropMany(["topic", "other"])], ["other"]);
  assert.deepEqual(fs.readFileSync(segment), data);
  doc.segments[0].bytes++;
  fs.writeFileSync(index, JSON.stringify(doc));
  assert.equal(store.drop("topic"), false);
  assert.deepEqual(fs.readFileSync(segment), data);
  fs.writeFileSync(index, saved);
  assert.ok(store.drop("topic"));
});

test("an interrupted segment unlink preserves the index for a later verified retry", async t => {
  const root = tmpDir();
  const writer = openStore(root, { segmentMaxBytes: 2048 });
  writeSeries(writer, "recovery", 19);
  await writer.close();
  const index = path.join(root, "recovery.index.json");
  const saved = fs.readFileSync(index);
  const segment = path.join(root, "recovery.0001.jsonl");
  const unlink = fs.unlinkSync;
  const store = openStore(root);
  const fault = t.mock.method(fs, "unlinkSync", file => {
    if (file === segment) throw Object.assign(new Error("unavailable"), { code: "EIO" });
    return unlink(file);
  });
  try { assert.equal(store.drop("recovery"), false); }
  finally { fault.mock.restore(); }
  assert.ok(fs.existsSync(segment));
  assert.deepEqual(fs.readFileSync(index), saved);
  await store.close();
  const retry = openStore(root);
  t.after(() => retry.close());
  assert.ok(retry.drop("recovery", { recovering: true }));
  assert.deepEqual(roomFiles(root, "recovery"), []);
});

test("small files stay unsegmented: only <id>.jsonl with no sealed segments or manifest", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 4096 });
  for (let i = 0; i < 5; i++) s.record("r1", msg(i));
  s.flushAll();
  assert.deepEqual(fs.readdirSync(dir), ["r1.jsonl"]);
  assert.equal(s.info("r1").seq, 5);
});

test("seals when full: 0001/0002 increment, new active continues, seq stays contiguous, snapshot spans segments", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 });
  const N = 60;
  recordMany(s, N);
  const names = fs.readdirSync(dir).sort();
  assert.ok(names.includes("r1.0001.jsonl"), `expected first sealed segment: ${names}`);
  assert.ok(names.includes("r1.0002.jsonl"), `expected second sealed segment: ${names}`);
  assert.ok(names.includes("r1.jsonl"), "active segment stays");
  assert.ok(names.includes("r1.index.json"), "manifest created after sealing");
  // Sealed segments stay within threshold + one batch slack.
  for (const n of names.filter((x) => /\.\d{4}\.jsonl/.test(x))) {
    assert.ok(fs.statSync(path.join(dir, n)).size <= 2048 + 2000, `${n} should not greatly exceed threshold + one batch`);
  }
  assert.equal(s.info("r1").seq, N);
  const snap = s.snapshot("r1", LIMITS);
  assert.equal(snap.truncated, false);
  assert.equal(snap.items.length, N, "snapshot stitches across segments");
  const texts = snap.items.map((j) => JSON.parse(j).content[0].text);
  for (let i = 0; i < N; i++) assert.ok(texts[i].startsWith(`m${i}-`), `entry ${i} order matches`);
  // Manifest entries match segment files 1:1 with checkpoint payload state.
  const man = JSON.parse(fs.readFileSync(path.join(dir, "r1.index.json"), "utf8"));
  assert.equal(man.v, 1);
  assert.equal(man.room, "r1");
  assert.equal(man.segments.length, names.filter((x) => /\.\d{4}\.jsonl/.test(x)).length);
  const e0 = man.segments[0];
  assert.equal(e0.file, "r1.0001.jsonl");
  assert.equal(e0.bytes, fs.statSync(path.join(dir, "r1.0001.jsonl")).size);
  assert.ok(e0.events > 0 && e0.firstSeq === 1 && e0.lastSeq > 0, "first segment stats: " + JSON.stringify(e0));
  assert.equal(e0.state.k, "ckpt");
  assert.equal(e0.state.v, 2);
  assert.equal(e0.state.maxSeq, e0.lastSeq, "state covers exactly to end of segment");
  // Cold open with a fresh store sees full cross-segment data.
  const s2 = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 });
  assert.equal(s2.info("r1").seq, N);
  assert.equal(s2.snapshot("r1", LIMITS).items.length, N);
});

test("cold open scans only active segment: zero bytes read from sealed segments on manifest hit", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024, ckptIntervalBytes: 1024 * 1024 });
  const N = 40;
  recordMany(s, N);
  assert.ok(fs.existsSync(path.join(dir, "r1.0001.jsonl")));

  // Track bytes read via readSync per file path.
  const fdPaths = new Map();
  const readBytes = new Map();
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  fs.openSync = function (p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    fdPaths.set(fd, String(p));
    return fd;
  };
  fs.readSync = function (fd, buf, off, len, pos) {
    const got = origRead.call(fs, fd, buf, off, len, pos);
    const f = fdPaths.get(fd);
    if (f && typeof pos === "number") readBytes.set(f, (readBytes.get(f) || 0) + got);
    return got;
  };
  let info;
  let snap;
  try {
    const s2 = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024, ckptIntervalBytes: 1024 * 1024 });
    info = s2.info("r1");
    snap = s2.snapshot("r1", LIMITS);
  } finally {
    fs.openSync = origOpen;
    fs.readSync = origRead;
  }
  assert.equal(info.seq, N);
  assert.equal(snap.items.length, N);
  for (const [f, bytes] of readBytes) {
    assert.ok(!/\.\d{4}\.jsonl$/.test(f), `sealed segment must not be read: ${f} read ${bytes} bytes`);
  }
});

for (const checkpoint of [false, true]) {
  test("a legacy manifest cannot skip a lost message" + (checkpoint ? " via a later checkpoint" : ""), async t => {
    const dir = tmpDir();
    const opts = { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 };
    const store = openStore(dir, opts);
    const n = 35;
    recordMany(store, n);
    if (checkpoint) assert.ok(store._writeCheckpoint(store.rooms.get("r1")));
    await store.close();

    // Reproduce an old retry: the first queued line was lost, but the
    // cached counts and later checkpoints still include the full batch.
    const file = path.join(dir, "r1.index.json");
    const manifest = JSON.parse(fs.readFileSync(file));
    const segment = manifest.segments[1];
    const target = path.join(dir, segment.file);
    const body = fs.readFileSync(target);
    const cut = body.indexOf(10) + 1;
    const lost = JSON.parse(body.subarray(0, cut));
    assert.equal(lost.seq, segment.firstSeq);
    fs.writeFileSync(target, body.subarray(cut));
    segment.bytes -= cut;
    segment.events--;
    segment.firstSeq++;
    if (checkpoint) {
      // Older states may already have been trimmed by the manifest limit.
      segment.state = null;
      const pointer = path.join(dir, "r1.ckpt.json");
      const stored = JSON.parse(fs.readFileSync(pointer));
      stored.off -= cut;
      fs.writeFileSync(pointer, JSON.stringify(stored));
    }
    fs.writeFileSync(file, JSON.stringify(manifest));
    const inventory = () => roomFiles(dir, "r1").map(name => [name, fs.readFileSync(name)]);
    const original = inventory();
    const expected = Array.from({ length: n }, (_, i) => msg(i).message).filter(m => m.timestamp !== lost.m.timestamp);
    for (const asyncOpen of [false, true]) {
      const reader = openStore(dir, { ...opts, syncScanMaxBytes: asyncOpen ? 0 : 1024 * 1024 });
      try {
        const scan = t.mock.method(reader, asyncOpen ? "_scanRangeAsync" : "_scanChunksSync");
        reader.info("r1");
        await reader.whenIndexed("r1");
        const info = reader.info("r1");
        assert.ok(info.historyIncomplete && info.indexFailed);
        assert.equal(info.msgCount, expected.length);
        assert.equal(scan.mock.calls[0].arguments[1], target, "use the last valid prefix");
        const snap = reader.snapshot("r1", { since: { rev: info.rev, seq: lost.seq } });
        assert.ok(snap.truncated && !snap.delta && snap.historyIncomplete);
        assert.deepEqual(snap.items.map(item => JSON.parse(item)), expected);
        const base = { rev: info.rev, count: info.msgCount, hash: info.lastHash };
        assert.deepEqual(reader.appendMessages("r1", base, [msg(n).message]), { ok: false, reason: "history_incomplete" });
      } finally { await reader.close(); }
      assert.deepEqual(inventory(), original, "reopening must leave the incomplete transcript untouched");
    }
  });
}

test("unknown legacy event counts do not force reads of healthy sealed segments", async t => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 };
  const store = openStore(dir, opts);
  recordMany(store, 35);
  await store.close();
  const file = path.join(dir, "r1.index.json");
  const manifest = JSON.parse(fs.readFileSync(file));
  delete manifest.segments[1].events;
  manifest.segments[2].events = 0;
  fs.writeFileSync(file, JSON.stringify(manifest));
  const reader = openStore(dir, opts);
  try {
    const scan = t.mock.method(reader, "_scanChunksSync");
    assert.equal(reader.info("r1").msgCount, 35);
    assert.deepEqual(scan.mock.calls.map(call => call.arguments[1]), [path.join(dir, "r1.jsonl")]);
  } finally { await reader.close(); }
});

test("corrupt manifest degrades to full rescan without losing data and rebuilds manifest", () => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 * 1024, ckptIntervalBytes: 1024 * 1024 * 1024 };
  const s = openStore(dir, opts);
  const N = 40;
  recordMany(s, N);
  const manFile = path.join(dir, "r1.index.json");
  assert.ok(fs.existsSync(manFile));
  fs.writeFileSync(manFile, "{ not json !!!");

  const s2 = openStore(dir, opts);
  const snap = s2.snapshot("r1", LIMITS);
  assert.equal(snap.items.length, N, "corrupt manifest must not lose data");
  assert.equal(s2.info("r1").seq, N);
  const rebuilt = JSON.parse(fs.readFileSync(manFile, "utf8"));
  assert.equal(rebuilt.v, 1);
  assert.ok(rebuilt.segments.length >= 1);
  assert.ok(rebuilt.segments.every((e) => e.state && e.state.k === "ckpt"), "rebuilt manifest includes state");
});

test("mismatched manifest segment byte size triggers rescan of that segment without losing data", () => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 * 1024, ckptIntervalBytes: 1024 * 1024 * 1024 };
  const s = openStore(dir, opts);
  const N = 40;
  recordMany(s, N);
  // Tamper with first segment byte count to simulate external modification / stale manifest.
  const manFile = path.join(dir, "r1.index.json");
  const man = JSON.parse(fs.readFileSync(manFile, "utf8"));
  man.segments[0].bytes += 1;
  fs.writeFileSync(manFile, JSON.stringify(man));
  const s2 = openStore(dir, opts);
  assert.equal(s2.snapshot("r1", LIMITS).items.length, N);
  assert.equal(s2.info("r1").seq, N);
});

test("checkpoint inside a sealed segment still recovers via virtual offset pointer", () => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 4096, ckptMinBytes: 1024, ckptIntervalBytes: 1024 };
  const s = openStore(dir, opts);
  for (let i = 0; i < 10; i++) s.record("r1", msg(i));
  s.flushAll();
  const ptrFile = path.join(dir, "r1.ckpt.json");
  assert.ok(fs.existsSync(ptrFile), "checkpoint should have been written");
  const ptr = JSON.parse(fs.readFileSync(ptrFile, "utf8"));
  // Keep writing until the checkpointed segment is sealed into 0001.
  for (let i = 10; i < 40; i++) s.record("r1", msg(i));
  s.flushAll();
  assert.ok(fs.existsSync(path.join(dir, "r1.0001.jsonl")), "should have sealed");
  const tailBefore = s.tailHashes("r1");
  const s2 = openStore(dir, opts);
  const info2 = s2.info("r1");
  assert.equal(info2.seq, 40);
  assert.equal(info2.msgCount, 40);
  assert.equal(s2.snapshot("r1", LIMITS).items.length, 40);
  assert.deepEqual(s2.tailHashes("r1"), tailBefore, "checkpoint-restored tailHashes match live store");
  assert.ok(ptr.off > 0);
});

test("checkpoint advancing past sealed bytes reopens reading only the tail with intact data", () => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 4096, ckptMinBytes: 1024, ckptIntervalBytes: 1024 };
  const s = openStore(dir, opts);
  for (let i = 0; i < 50; i++) s.record("r1", msg(i));
  s.flushAll();
  const man = JSON.parse(fs.readFileSync(path.join(dir, "r1.index.json"), "utf8"));
  const sealedBytes = man.segments.reduce((n, e) => n + e.bytes, 0);
  assert.ok(sealedBytes > 0);
  const ptr = JSON.parse(fs.readFileSync(path.join(dir, "r1.ckpt.json"), "utf8"));
  assert.ok(ptr.off >= sealedBytes, `late checkpoint should sit past sealed bytes: off=${ptr.off} sealed=${sealedBytes}`);
  const s2 = openStore(dir, opts);
  assert.equal(s2.info("r1").seq, 50);
  assert.equal(s2.snapshot("r1", LIMITS).items.length, 50);
});

test("flat legacy file startup migration: located -> grouped dir; unlocated -> _\u672a\u5206\u7c7b", () => {
  // (a) located
  const dir = tmpDir();
  const lines = [
    JSON.stringify({ k: "meta", seq: 0, rev: "rev-mig" }),
    JSON.stringify({ k: "msg", seq: 1, m: user("hello", 1) }),
    JSON.stringify({ k: "msg", seq: 2, m: user("world", 2) }),
  ];
  fs.writeFileSync(path.join(dir, "r1.jsonl"), lines.join("\n") + "\n");
  const s = openStore(dir);
  s.setLocator(() => ({ deviceId: "dev-1", cwd: "/Users/a/proj" }));
  const grouped = path.join(dir, "dev-1", "--Users-a-proj--", "r1.jsonl");
  assert.equal(fs.existsSync(path.join(dir, "r1.jsonl")), false, "legacy flat file should be moved");
  assert.equal(fs.existsSync(grouped), true, "should move into grouped dir");
  assert.equal(s.snapshot("r1", LIMITS).items.length, 2, "opens cleanly after migration");
  assert.equal(s.info("r1").rev, "rev-mig");
  // Idempotent: calling setLocator again is a no-op.
  s.setLocator(() => ({ deviceId: "dev-1", cwd: "/Users/a/proj" }));
  assert.equal(fs.existsSync(grouped), true);

  // (b) unlocated
  const dir2 = tmpDir();
  fs.writeFileSync(path.join(dir2, "r9.jsonl"), lines.join("\n") + "\n");
  const s2 = openStore(dir2);
  s2.setLocator(() => null);
  const fallback = path.join(dir2, "_\u672a\u5206\u7c7b", "_\u672a\u5206\u7c7b", "r9.jsonl");
  assert.equal(fs.existsSync(fallback), true, "unlocated room falls back to _\u672a\u5206\u7c7b");
  assert.equal(s2.snapshot("r9", LIMITS).items.length, 2, "uncategorized room data stays intact");
});

test("migration crash recovery is re-entrant when artifacts are split between grouped and flat dirs", () => {
  const dir = tmpDir();
  const groupedDir = path.join(dir, "dev-2", "--home-a-w--");
  fs.mkdirSync(groupedDir, { recursive: true });
  const lines = [JSON.stringify({ k: "meta", seq: 0, rev: "rev-part" }), JSON.stringify({ k: "msg", seq: 1, m: user("x", 1) })];
  fs.writeFileSync(path.join(groupedDir, "r2.jsonl"), lines.join("\n") + "\n"); // transcript already moved
  fs.writeFileSync(path.join(dir, "r2.ckpt.json"), JSON.stringify({ v: 2, room: "r2", rev: "rev-part", off: 0, len: 10, sum: "0".repeat(40), at: 1 }) + "\n"); // pointer still flat
  const s = openStore(dir);
  s.setLocator(() => ({ deviceId: "dev-2", cwd: "/home/a/w" }));
  assert.equal(fs.existsSync(path.join(dir, "r2.ckpt.json")), false, "flat pointer should be moved");
  assert.equal(fs.existsSync(path.join(groupedDir, "r2.ckpt.json")), true);
  assert.equal(s.info("r2").seq, 1);
});

test("grouped storage places new located rooms directly under <device>/<workspace>", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.setLocator((id) => (id === "r1" ? { deviceId: "mac-1", cwd: "/Users/a/CLI/Pi-Remote" } : null));
  s.record("r1", msg(0));
  s.flushAll();
  const file = path.join(dir, "mac-1", "--Users-a-CLI-Pi-Remote--", "r1.jsonl");
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(path.join(dir, "r1.jsonl")), false);
});

test("drop deletes active segment, all sealed segments, manifest, and checkpoint pointer", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024, ckptIntervalBytes: 1024 });
  recordMany(s, 40);
  assert.ok(roomFiles(dir, "r1").length >= 3, "should have sealed segment + active + manifest");
  s.drop("r1");
  assert.deepEqual(roomFiles(dir, "r1"), [], "drop must remove every r1 file");
  assert.equal(s.roomFileExists("r1"), false);
  assert.equal(s.exists("r1"), false);
});

test("reset clears sealed segments and manifest and restarts from an empty active segment", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 2048, ckptMinBytes: 1024 * 1024 });
  recordMany(s, 40);
  assert.ok(fs.existsSync(path.join(dir, "r1.0001.jsonl")));
  assert.equal(s.reset("r1"), true);
  assert.deepEqual(roomFiles(dir, "r1").map((p) => path.basename(p)), ["r1.jsonl"]);
  assert.equal(fs.statSync(path.join(dir, "r1.jsonl")).size, 0);
  s.seedOrMerge("r1", [user("new-gen", 100)]);
  s.flushAll();
  const s2 = openStore(dir, { segmentMaxBytes: 2048 });
  const snap = s2.snapshot("r1", LIMITS);
  assert.equal(snap.items.length, 1);
  assert.equal(JSON.parse(snap.items[0]).content[0].text, "new-gen");
});

test("total size cap sums active plus sealed segments and stops persisting once exceeded", () => {
  const dir = tmpDir();
  const s = openStore(dir, { segmentMaxBytes: 1000, maxRoomFileBytes: 2600, ckptMinBytes: 1024 * 1024 });
  recordMany(s, 100, { flushEvery: 2 });
  const total = roomFiles(dir, "r1").filter((p) => p.endsWith(".jsonl")).reduce((n, p) => n + fs.statSync(p).size, 0);
  assert.ok(total <= 2600, `combined segment size must not exceed cap: ${total}`);
  assert.ok(total > 1000, "should have sealed segment near cap");
  const info = s.info("r1");
  assert.equal(info.seq, 100, "in-memory seq keeps incrementing");
  assert.ok(info.dropped > 0, "dropped persistence writes are counted");
});

test("encodeCwdSegment matches attach/pi directory encoding", () => {
  assert.equal(encodeCwdSegment("/Users/a/CLI/Pi-Remote"), "--Users-a-CLI-Pi-Remote--");
  assert.equal(encodeCwdSegment("/home/u/app"), "--home-u-app--");
  assert.equal(encodeCwdSegment("D:\\work\\app"), "--D--work-app--");
  assert.equal(encodeCwdSegment(""), null);
  assert.equal(encodeCwdSegment("/"), null);
  assert.equal(encodeCwdSegment(null), null);
});

test("async cross-segment scan completes for large rooms and rebuilds manifest", { timeout: 120000 }, async () => {
  const dir = tmpDir();
  const opts = { segmentMaxBytes: 3 * 1024 * 1024, ckptMinBytes: 1024 * 1024 * 1024, ckptIntervalBytes: 1024 * 1024 * 1024 };
  const s = openStore(dir, opts);
  const big = end(user("y".repeat(4096), 1));
  const N = 2600; // ~10.7MB -> 3 sealed segments + active segment
  for (let i = 0; i < N; i++) {
    big.message.timestamp = i + 1;
    s.record("r1", big);
  }
  s.flushAll();
  const names = fs.readdirSync(dir);
  assert.ok(names.filter((n) => /r1\.\d{4}\.jsonl/.test(n)).length >= 3, `expected >= 3 sealed segments: ${names}`);
  // Corrupt manifest so cold open must perform full async scan and rebuild it.
  fs.writeFileSync(path.join(dir, "r1.index.json"), "broken");
  const s2 = openStore(dir, opts);
  const info0 = s2.info("r1");
  assert.equal(info0.indexing, true, "10MB room should index asynchronously");
  await s2.whenIndexed("r1");
  const info = s2.info("r1");
  assert.equal(info.seq, N);
  assert.equal(s2.snapshot("r1", LIMITS).items.length, N);
  const rebuilt = JSON.parse(fs.readFileSync(path.join(dir, "r1.index.json"), "utf8"));
  assert.ok(rebuilt.segments.length >= 3 && rebuilt.segments.every((e) => e.state), "manifest rebuilt cleanly after async scan");
});

test("an active writer can seal packed history, withhold an incomplete segment set, then reload after repair", async t => {
  const dir = tmpDir();
  let online = true;
  const store = openStore(dir, { cacheInUse: () => online, cacheTotalMaxBytes: 64, segmentMaxBytes: 9000 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const expected = [];
  for (let i = 0; i < 10; i++) {
    const message = msg(i, 4300);
    expected.push(message.message.content[0].text);
    store.record("r1", message);
    store.flushAll();
    await store.settleCache();
    assert.equal(store.cacheStats().evicted, 0);
  }
  assert.ok(store.cacheStats().compressed >= 8);
  const file = store.rooms.get("r1").segs[0].file;
  fs.renameSync(file, file + ".away");
  online = false;
  store.releaseCache("r1");
  await store.settleCache();
  assert.equal(store.cacheStats().evicted, 0);
  assert.equal(store.evictIdle(-1), 0);
  fs.renameSync(file + ".away", file);
  store.releaseCache("r1");
  await store.settleCache();
  assert.equal(store.cacheStats().evicted, 1);
  assert.deepEqual(store.snapshot("r1", LIMITS).items.map(item => JSON.parse(item).content[0].text), expected);
  await store.close();
  const again = openStore(dir);
  assert.deepEqual(again.snapshot("r1", LIMITS).items.map(item => JSON.parse(item).content[0].text), expected);
  await again.close();
});
