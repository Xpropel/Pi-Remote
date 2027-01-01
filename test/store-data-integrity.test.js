"use strict";
/**
 * Relay data integrity regressions (review report: relay High-1 / High-2 / Med-1 / Med-2 / Med-3 / Med-5).
 *
 * Each case targets a failure path that silently corrupts history:
 *   - fallback alignment for truncated snapshots matched on a single hash -> merges divergent branches;
 *   - retrying an entire batch after a partial disk write -> duplicates + torn line glued to next record;
 *   - dropping the meta line while trimming buffer after persistent write failures -> rev drift on restart;
 *   - gap detection counting total records instead of distinct seq -> missing + duplicate looks "complete";
 *   - unbounded superseded set -> checkpoint eventually exceeds limit and is rejected permanently;
 *   - silent reset truncation failure -> seeds new generation into old file, mixing generations on restart.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RoomStore, hashOf } = require("../relay/store.js");

const LIMITS = { limit: 10000, maxBytes: 64 * 1024 * 1024 };
const FAST = { persist: true, prewarm: false, ckptMinBytes: 1024 * 1024 * 1024, ckptIntervalBytes: 1024 * 1024 * 1024 };

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-store-integrity-"));
}
const user = (text, ts = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const asst = (text, ts = 2) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ts, stopReason: "stop" });
const custom = (text, ts) => ({ role: "custom", customType: "remote-bash", content: `Ran \`${text}\``, timestamp: ts });
const end = (message) => ({ type: "message_end", message });
const texts = (snap) => snap.items.map((s) => {
  const m = JSON.parse(s);
  return `${m.role}:${typeof m.content === "string" ? m.content : m.content[0].text}`;
});
const readLines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
const parseLines = (file) => readLines(file).map((line) => JSON.parse(line));

/* ---------------- High-1: minimum overlap for truncated snapshot fallback alignment ---------------- */

test("High-1 truncated snapshot fallback alignment: 1-item overlap or missing timestamp anchor preserves the original", () => {
  // Single-item overlap: last in-memory item matches first snapshot item (custom hash ignores timestamp);
  // old code treated it as aligned and appended the rest of the snapshot onto the old branch.
  const s = new RoomStore(tmpDir(), { persist: false });
  s.seedOrMerge("r1", [user("u", 1), asst("a", 2), custom("ls", 3)]);
  const sameContent = custom("ls", 99);
  assert.equal(hashOf(sameContent), hashOf(custom("ls", 3)), "custom hash must ignore timestamp (precondition)");
  const one = s.seedOrMerge("r1", [sameContent], { truncated: true });
  assert.equal(one.reset, false, "a fragment cannot authorize a reset");
  assert.equal(one.reason, "history_conflict");
  assert.equal(one.seeded, 0);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:u", "assistant:a", "custom:Ran `ls`"]);

  // Two overlapping custom items with no timestamp anchor: still insufficient to prove alignment.
  const s2 = new RoomStore(tmpDir(), { persist: false });
  s2.seedOrMerge("r1", [custom("a", 1), custom("b", 2), custom("c", 3)]);
  const two = s2.seedOrMerge("r1", [custom("b", 4), custom("c", 5)], { truncated: true });
  assert.equal(two.reset, false);
  assert.equal(two.reason, "history_conflict");
  assert.deepEqual(texts(s2.snapshot("r1", LIMITS)), ["custom:Ran `a`", "custom:Ran `b`", "custom:Ran `c`"]);

  // Threshold met: 3 overlapping items including a timestamped assistant -> align suffix to prefix without reset.
  const s3 = new RoomStore(tmpDir(), { persist: false });
  s3.seedOrMerge("r1", [user("u", 10), asst("a", 11), custom("c", 12), custom("d", 13)]);
  const aligned = s3.seedOrMerge("r1", [asst("a", 11), custom("c", 12), custom("d", 13)], { truncated: true });
  assert.equal(aligned.reset, false, "overlap >=3 with timestamp anchor aligns without reset");
  assert.equal(aligned.merged, 0, "entire snapshot is already in memory");
  assert.deepEqual(
    texts(s3.snapshot("r1", LIMITS)),
    ["user:u", "assistant:a", "custom:Ran `c`", "custom:Ran `d`"],
    "truncated head stays in memory",
  );
});

/* ---------------- High-2: partial flush / checkpoint torn lines and retries ---------------- */

/** Wrap fs.writeSync so the first call writes only part of the buffer and throws (simulates ENOSPC/IO error). */
function withPartialWrite(mode, fn) {
  const orig = fs.writeSync;
  let armed = true;
  const raw = (fd, buf, off, len) => orig.call(fs, fd, buf, off, len);
  fs.writeSync = function (fd, buf, off, len) {
    if (!armed) return raw(fd, buf, off, len);
    armed = false;
    let n;
    if (mode === "first-line") {
      const idx = buf.subarray(off, off + len).indexOf(0x0a);
      n = idx >= 0 ? idx + 1 : Math.max(1, len >> 1);
    } else {
      n = Math.max(1, Math.floor(len / 2));
    }
    raw(fd, buf, off, n);
    throw new Error("ENOSPC (simulated partial write failure)");
  };
  try {
    return fn();
  } finally {
    fs.writeSync = orig;
  }
}

function assertCleanJsonl(file, seqs) {
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.endsWith("\n"), "file must end with newline (no torn tail)");
  const recs = parseLines(file);
  const got = recs.filter((rec) => rec.k === "msg").map((rec) => rec.seq);
  if (seqs) assert.deepEqual(got, seqs, "retry must leave no duplicates or gaps");
  return recs;
}

test("High-2 partial flush: truncates torn tail and resumes from committed offset without duplicates", () => {
  for (const mode of ["half-line", "first-line"]) {
    const dir = tmpDir();
    const s = new RoomStore(dir, FAST);
    for (let i = 1; i <= 5; i++) s.record("r1", end(user(`u${i}`, i)));
    s.flushAll();
    const file = path.join(dir, "r1.jsonl");
    const before = fs.readFileSync(file, "utf8");

    for (let i = 6; i <= 9; i++) s.record("r1", end(user(`u${i}`, i)));
    const r = s.rooms.get("r1");
    withPartialWrite(mode, () => s._flush(r));

    const afterFail = fs.readFileSync(file, "utf8");
    assert.ok(afterFail.startsWith(before), "failure must not alter previously committed history");
    assert.ok(afterFail.endsWith("\n"), `${mode}: torn line must be truncated immediately after failure`);
    for (const line of afterFail.split("\n").filter(Boolean)) JSON.parse(line);

    s.flushAll();
    assertCleanJsonl(file, [1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const reopened = new RoomStore(dir, FAST);
    assert.deepEqual(
      texts(reopened.snapshot("r1", LIMITS)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `user:u${i}`),
      `${mode}: reopen must show no duplicate messages`,
    );
    assert.equal(reopened.info("r1").dropped, 0, "successful retry must not count as dropped");
  }
});

test("High-2 torn tail left by crash: truncated before next append so records never glue together", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, FAST);
  s.record("r1", end(user("u1", 1)));
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  fs.appendFileSync(file, '{"k":"msg","seq":2,"m":{"role":"user"'); // torn line left by prior crash
  s.record("r1", end(user("u2", 2)));
  s.flushAll();
  const recs = assertCleanJsonl(file, [1, 2]);
  assert.equal(recs.filter((rec) => rec.k === "meta").length, 1, "meta line must not be duplicated");
  assert.deepEqual(texts(new RoomStore(dir, FAST).snapshot("r1", LIMITS)), ["user:u1", "user:u2"]);
});

test("High-2 partial checkpoint write: leaves no partial ckpt line or pointer; next checkpoint succeeds", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, FAST);
  s.record("r1", end(user("u1", 1)));
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const ptrFile = path.join(dir, "r1.ckpt.json");
  const r = s.rooms.get("r1");

  let ok;
  withPartialWrite("half-line", () => { ok = s._writeCheckpoint(r); });
  assert.equal(ok, false, "partial checkpoint write must report false");
  assert.equal(fs.existsSync(ptrFile), false, "must not write pointer on failure");
  assert.ok(fs.readFileSync(file, "utf8").endsWith("\n"));
  assert.equal(parseLines(file).filter((rec) => rec.k === "ckpt").length, 0, "torn ckpt line must be truncated");

  assert.equal(s._writeCheckpoint(r), true, "subsequent checkpoint must succeed");
  const recs = parseLines(file);
  assert.equal(recs.filter((rec) => rec.k === "ckpt").length, 1);
  assert.deepEqual(texts(new RoomStore(dir, FAST).snapshot("r1", LIMITS)), ["user:u1"]);
});

/* ---------------- Med-1: buffer trim must keep meta line pinned ---------------- */

test("Med-1 buffer trim on persistent write failure pins meta line: rev stays intact and dropped is exposed", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, FAST);
  // Pause auto-flush solely to fill the buffer before triggering a simulated failure on the real write path.
  const origSchedule = s._scheduleFlush;
  s._scheduleFlush = () => {};
  try {
    for (let i = 1; i <= 5100; i++) s.record("r1", end(user(`m${i}`, i)));
  } finally {
    s._scheduleFlush = origSchedule;
  }
  const r = s.rooms.get("r1");
  const before = s.info("r1");
  assert.equal(r.buf.length, 5101, "meta + 5100 messages buffered");

  const origWrite = fs.writeSync;
  fs.writeSync = () => { throw new Error("ENOSPC (simulated persistent failure)"); };
  const origWarn = console.warn;
  const origErr = console.error;
  console.warn = () => {};
  console.error = () => {};
  try {
    s._flush(r);
  } finally {
    fs.writeSync = origWrite;
    console.warn = origWarn;
    console.error = origErr;
  }

  assert.ok(r.metaLine, "meta line must stay pinned in buffer");
  assert.equal(r.buf[0], r.metaLine, "meta line must stay at buffer index 0");
  assert.ok(r.buf.length <= 5001, `buffer must be bounded after trim (${r.buf.length})`);
  assert.ok(r.dropped > 0, "trim must increment dropped count");
  assert.equal(s.info("r1").dropped, r.dropped, "dropped count exposed via info()");
  assert.equal(s.info("r1").rev, before.rev);

  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  assert.equal(parseLines(file)[0].k, "meta", "first line on disk must be meta");
  const reopened = new RoomStore(dir, FAST);
  assert.equal(reopened.info("r1").rev, before.rev, "reopened rev must match memory (meta preserved)");
  assert.equal(reopened.info("r1").dropped, 0, "fresh process starts with dropped=0");
});

/* ---------------- Med-2: gap detection counts distinct seq ---------------- */

test("Med-2 gap detection counts distinct seq: missing + duplicate still reports truncated (cache and disk)", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, FAST);
  for (let i = 1; i <= 5; i++) s.record("r1", end(user(`u${i}`, i)));
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const recs = parseLines(file);
  const seq2 = recs.find((rec) => rec.k === "msg" && rec.seq === 2);
  const corrupted = recs
    .filter((rec) => !(rec.k === "msg" && rec.seq === 3)) // drop seq 3
    .flatMap((rec) => (rec === seq2 ? [rec, { ...seq2 }] : [rec])); // duplicate seq 2 so line count stays 5
  fs.writeFileSync(file, corrupted.map((rec) => JSON.stringify(rec)).join("\n") + "\n");
  assert.equal(corrupted.length, recs.length, "total record count unchanged (old code missed the gap)");

  const cached = new RoomStore(dir, FAST).snapshot("r1", LIMITS);
  assert.equal(cached.truncated, true, "hot-cache path must flag gap using distinct seq");

  // Tiny cacheSize forces disk backfill path; must also detect gap using distinct seq.
  const disk = new RoomStore(dir, { ...FAST, cacheSize: 2 }).snapshot("r1", LIMITS);
  assert.equal(disk.truncated, true, "disk-backfill path must flag gap using distinct seq");
});

/* ---------------- Med-3: bounded superseded set ---------------- */

test("Med-3 superseded set is bounded: evicts oldest seqs instead of growing linearly", () => {
  const s = new RoomStore(tmpDir(), { persist: false, supersededMax: 8 });
  for (let i = 0; i < 40; i++) {
    s.record("r1", { type: "remote_message", text: `r${i}`, at: i });
    s.record("r1", end(user(`r${i}`, 100 + i)));
  }
  const r = s.rooms.get("r1");
  assert.ok(r.superseded.size <= 10, `set must stay bounded near limit (actual ${r.superseded.size})`);
  assert.ok(r.superseded.has(79), "most recently superseded echo seq must remain");
  assert.equal(r.superseded.has(1), false, "oldest superseded seq should be evicted");
});

/* ---------------- Med-5: reset truncation failure ---------------- */

test("Med-5 reset truncation failure returns false and aborts seed; retry rotates cleanly without resurrecting old branch", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, FAST);
  s.seedOrMerge("r1", [user("old-1", 1), asst("old-2", 2)]);
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const oldText = fs.readFileSync(file, "utf8");
  const oldInfo = s.info("r1");

  const origOpen = fs.openSync;
  const arm = () => {
    fs.openSync = function (p, flags, ...rest) {
      if ((p === file && flags === "w") || (typeof p === "string" && p.endsWith("!new.tmp") && flags === "wx")) {
        throw new Error("EACCES (simulated generation replacement failure)");
      }
      return origOpen.call(fs, p, flags, ...rest);
    };
  };
  const disarm = () => { fs.openSync = origOpen; };

  arm();
  let ok;
  try { ok = s.reset("r1"); } finally { disarm(); }
  assert.equal(ok, false, "reset must report truncation failure");
  assert.equal(s.info("r1").rev, oldInfo.rev, "failed reset must not bump rev");
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:old-1", "assistant:old-2"]);

  // Divergent snapshot hits reset inside seedOrMerge: failure must abort seed without writing new generation.
  arm();
  let seeded;
  try {
    seeded = s.seedOrMerge("r1", [user("new-1", 9), asst("new-2", 10)]);
  } finally { disarm(); }
  assert.equal(seeded.resetFailed, true, "seed must report resetFailed");
  assert.equal(seeded.seeded, 0, "must not seed when reset fails");
  assert.equal(fs.readFileSync(file, "utf8"), oldText, "must not write new generation into old file");
  assert.equal(s.info("r1").seq, oldInfo.seq, "in-memory state must not rotate");

  // Retry after recovery: rotates cleanly and old branch stays gone after reopen.
  const retry = s.seedOrMerge("r1", [user("new-1", 9), asst("new-2", 10)]);
  assert.equal(retry.reset, true);
  assert.equal(retry.resetFailed, undefined);
  assert.equal(retry.seeded, 2);
  s.flushAll();
  assert.deepEqual(
    texts(new RoomStore(dir, FAST).snapshot("r1", LIMITS)),
    ["user:new-1", "assistant:new-2"],
    "old branch must never resurrect",
  );
});

/* ---------------- Encrypted generation publication ---------------- */

function migrate(store, messages) {
  const trailer = { msgCount: messages.length, lastHash: messages.at(-1).h };
  return store.migrateRoom("r1", messages, trailer, { ackFp: "f".repeat(16), rckWrap: "test-wrap" });
}

function envelopes(count, size) {
  return Array.from({ length: count }, (_, i) => ({
    enc: 1, role: "assistant", h: i.toString(16).padStart(64, "0"), ct: "x".repeat(size),
  }));
}

test("migration: cap rejection leaves the old generation intact; successful retry survives async reopen", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, maxRoomFileBytes: 1024 * 1024 });
  const original = Array.from({ length: 150 }, (_, i) => ({ role: "assistant", timestamp: i + 1, content: "a".repeat(6000) }));
  store.seedOrMerge("r1", original);
  const oldInfo = store.info("r1");
  const file = path.join(dir, "r1.jsonl");
  const before = fs.readFileSync(file);
  const incoming = envelopes(150, 8000);
  assert.deepEqual(migrate(store, incoming), { ok: false, reason: "file_cap" });
  assert.deepEqual(store.info("r1"), oldInfo);
  assert.deepEqual(fs.readFileSync(file), before);

  const retry = new RoomStore(dir, FAST);
  assert.deepEqual(retry.recent("r1").messages, original);
  assert.equal(migrate(retry, incoming).ok, true);
  const reopened = new RoomStore(dir, FAST);
  assert.equal(reopened.info("r1").indexing, true);
  await reopened.whenIndexed("r1");
  assert.equal(reopened.info("r1").rev, retry.info("r1").rev);
  assert.deepEqual(reopened.recent("r1").messages, incoming);
});

test("migration: partial write, fsync and rename failures preserve sealed history, checkpoint and unsaved tail", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, segmentMaxBytes: 300, ckptMinBytes: 1, ckptIntervalBytes: 1 });
  store.setLocator(() => ({ deviceId: "dev1", cwd: "/projects/app" }));
  for (let i = 1; i <= 3; i++) {
    store.record("r1", end(user("old-" + i, i)));
    store.flushAll();
  }
  store.record("r1", end(user("buffered", 4)));
  const room = store.rooms.get("r1");
  assert.ok(room.segs.length && room.ckpt && room.buf.length);
  const contents = () => fs.readdirSync(room.dir).sort().map(name => [name, fs.readFileSync(path.join(room.dir, name))]);
  const before = contents();
  const incoming = envelopes(210, 30); // Must not hit the 200-line auto-flush while preparing the migration.
  const attempt = () => migrate(store, incoming);
  const checkFailure = result => {
    assert.deepEqual(result, { ok: false, reason: "write_failed" });
    assert.deepEqual(contents(), before);
    assert.equal(store.rooms.get("r1"), room);
    assert.ok(room.buf.length);
    assert.equal(store.info("r1").enc, 0);
  };
  checkFailure(withPartialWrite("half-line", attempt));
  const realSync = store._fsyncFile;
  store._fsyncFile = () => false;
  try { checkFailure(attempt()); } finally { store._fsyncFile = realSync; }
  const readdir = fs.readdirSync;
  fs.readdirSync = function (dir, ...args) {
    if (dir === room.dir) throw new Error("simulated directory listing failure");
    return readdir(dir, ...args);
  };
  let failed;
  try { failed = attempt(); } finally { fs.readdirSync = readdir; }
  checkFailure(failed);
  const dirSync = store._fsyncDir;
  let strictSyncs = 0;
  store._fsyncDir = function (dir, opts) {
    if (opts?.strict && ++strictSyncs === 2) throw new Error("simulated directory sync failure");
    return dirSync.call(this, dir, opts);
  };
  try { checkFailure(attempt()); } finally { store._fsyncDir = dirSync; }
  const rename = fs.renameSync;
  fs.renameSync = function (src, dst) {
    if (dst === room.file) throw new Error("simulated failure at publish");
    return rename(src, dst);
  };
  try { checkFailure(attempt()); } finally { fs.renameSync = rename; }
  store.flushAll();
  assert.deepEqual(texts(new RoomStore(dir, FAST).snapshot("r1")), ["user:old-1", "user:old-2", "user:old-3", "user:buffered"]);
  assert.equal(attempt().ok, true);
  assert.deepEqual(fs.readdirSync(room.dir), ["r1.jsonl"]);
  const more = envelopes(211, 30).at(-1);
  store.record("r1", end(more));
  store.flushAll();
  assert.ok(store.rooms.get("r1").segs.length, "next append seals migrated batch");
  const reopened = new RoomStore(dir, FAST);
  assert.equal(reopened.encInfo("r1").rckWrap, "test-wrap");
  assert.deepEqual(reopened.recent("r1").messages, [...incoming, more]);
});

test("migration: a failed rollback blocks only that room's appends until its segments are restored", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { ...FAST, segmentMaxBytes: 512, ckptMinBytes: 1, ckptIntervalBytes: 1 };
  const store = new RoomStore(dir, opts);
  const original = Array.from({ length: 8 }, (_, i) => user("old-" + i + "x".repeat(210), i + 1));
  for (const message of original) {
    store.record("r1", end(message));
    store.flushAll();
  }
  const tail = user("not yet written", 9);
  store.record("r1", end(tail));
  const rename = fs.renameSync;
  try {
    fs.renameSync = function (src, dst) {
      if (path.basename(src).startsWith(".migrate!")) throw new Error("simulated unavailable volume");
      return rename(src, dst);
    };
    assert.equal(migrate(store, envelopes(20, 20)).reason, "write_failed");
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith(".migrate!")));
    store.record("another", end(user("other")));
    store.flushAll();
    assert.ok(store.rooms.get("r1").buf.length, "keep tail buffered until rollback succeeds");
    assert.equal(store.rooms.get("another").buf.length, 0);
  } finally { fs.renameSync = rename; }
  store.flushAll();
  const reopened = new RoomStore(dir, opts);
  assert.deepEqual(reopened.recent("r1").messages, [...original, tail]);
  assert.deepEqual(reopened.recent("another").messages, [user("other")]);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith(".migrate!")));
  assert.equal(migrate(reopened, envelopes(20, 20)).ok, true);
});

test("migration: cold open rolls back or completes interrupted sidecar retirement at the active-file rename", (t) => {
  const dir = tmpDir(), before = tmpDir(), after = tmpDir();
  t.after(() => { for (const d of [dir, before, after]) fs.rmSync(d, { recursive: true, force: true }); });
  const store = new RoomStore(dir, { ...FAST, segmentMaxBytes: 128 });
  store.seedOrMerge("r1", [user("old-1")]);
  store.record("r1", end(asst("old-2")));
  store.flushAll();
  const room = store.rooms.get("r1");
  assert.ok(room.segs.length);
  const incoming = envelopes(3, 50);
  const copy = dst => {
    for (const name of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, name), path.join(dst, name));
  };
  const rename = fs.renameSync;
  fs.renameSync = function (src, dst) {
    if (dst === room.file) copy(before);
    rename(src, dst);
    if (dst === room.file) copy(after);
  };
  try { assert.equal(migrate(store, incoming).ok, true); } finally { fs.renameSync = rename; }
  const oldStore = new RoomStore(before, FAST);
  oldStore.setLocator(() => ({ deviceId: "dev", cwd: "/app" }));
  assert.deepEqual(texts(oldStore.snapshot("r1")), ["user:old-1", "assistant:old-2"]);
  assert.deepEqual(new RoomStore(after, FAST).recent("r1").messages, incoming);
  for (const d of [before, after]) assert.ok(!fs.readdirSync(d).some(name => name.startsWith(".migrate!")));
});

/* ---------------- UTF-8 budgets ---------------- */

test("UTF-8: cache and full/delta snapshots count message bytes and commas exactly, including disk backfill", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const content of ["ab", "中文", "🙂"]) { // All three use two UTF-16 code units.
    const messages = [user(content, 1), asst(content, 2)];
    const json = messages.map(m => JSON.stringify(m));
    const lengths = json.map(s => Buffer.byteLength(s));
    const cacheTotal = lengths[0] + lengths[1];
    const maxBytes = cacheTotal + 1;
    const memory = new RoomStore(dir, { cacheMaxBytes: cacheTotal });
    memory.seedOrMerge("r1", messages);
    assert.equal(memory.rooms.get("r1").recentBytes, cacheTotal);
    const tight = new RoomStore(dir, { cacheMaxBytes: cacheTotal - 1 });
    tight.seedOrMerge("r1", messages);
    assert.equal(tight.rooms.get("r1").recentBytes, lengths[1]);
    assert.deepEqual(tight.snapshot("r1").items, json.slice(1));

    const disk = new RoomStore(path.join(dir, String(cacheTotal)), { ...FAST, cacheSize: 1 });
    disk.seedOrMerge("r1", messages);
    assert.equal(disk.rooms.get("r1").recent.length, 1);
    for (const store of [memory, disk]) {
      const full = store.snapshot("r1", { maxBytes });
      assert.deepEqual(full.items, json);
      assert.equal(full.truncated, false);
      const shorter = store.snapshot("r1", { maxBytes: maxBytes - 1 });
      assert.deepEqual(shorter.items, json.slice(1));
      assert.equal(shorter.truncated, true);
      const since = { rev: full.rev, seq: 1 };
      const delta = store.snapshot("r1", { maxBytes: lengths[1], since });
      assert.equal(delta.delta, true);
      assert.deepEqual(delta.items, json.slice(1));
      const over = store.snapshot("r1", { maxBytes: lengths[1] - 1, since });
      assert.equal(over.truncated, true);
      assert.deepEqual(over.items, []);
    }
  }
});

test("UTF-8: checkpoint cache slice and restored byte count use serialized message bytes", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, ckptMinBytes: 1 });
  for (const [room, text, retained] of [["english", "ab", 10], ["chinese", "中文", 8]]) {
    const messages = Array.from({ length: 10 }, (_, n) => user(text.repeat(10000), n + 1));
    store.seedOrMerge(room, messages);
    const reopened = new RoomStore(dir, FAST);
    assert.equal(reopened.info(room).msgCount, messages.length);
    const restored = reopened.rooms.get(room);
    assert.equal(restored.recent.length, retained);
    assert.equal(restored.recentBytes, messages.slice(-retained).reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)), 0));
    assert.deepEqual(reopened.recent(room).messages, messages);
  }
});

test("UTF-8: failed append trim reserves the pinned metadata line and all JSONL newlines", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, FAST);
  const metaLine = '{"k":"meta","seq":0,"rev":"original"}';
  const lines = [metaLine, JSON.stringify(user("中文")), JSON.stringify(asst("🙂"))];
  const room = { id: "r1", buf: [...lines], metaLine };
  const bytes = Buffer.byteLength(lines.join("\n") + "\n");
  store._trimBuffer(room, bytes);
  assert.deepEqual(room.buf, lines);
  store._trimBuffer(room, bytes - 1);
  assert.deepEqual(room.buf, [metaLine, lines[2]]);
  assert.equal(room.dropped, 1);
});

test("a rejected prewarm releases waiters and leaves on-demand storage usable", async t => {
  const dir = tmpDir();
  const store = new RoomStore(dir, FAST);
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const attempt = t.mock.method(store, "_prewarmAll", async () => { throw new Error("volume unavailable"); });
  await Promise.all([store.prewarmReady(), store.prewarmReady()]);
  assert.equal(attempt.mock.callCount(), 1);
  store.record("opened", end(user("hello")));
  store.flushAll();
  assert.equal(store.hasPendingWrites("opened"), false);
  assertCleanJsonl(store._file("opened"), [1]);
});

test("storage outage: shutdown cannot confirm an unsynced replay when only fsync fails", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, FAST);
  store.record("pending", end(user("write before close")));
  store.flushAll({ sync: false });
  const room = store.rooms.get("pending");
  assert.equal(room.buf.length, 0);
  assert.equal(room._unsynced, true);
  assert.equal(store.hasPendingWrites("pending"), true);
  const before = fs.readFileSync(room.file);
  const failure = t.mock.method(store, "_fsyncFile", () => false);
  await assert.rejects(store.close(), { code: "STORE_UNFLUSHED" });
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(store.retryingRooms, 1);
  assert.equal(room.timer, null);
  assert.equal(store.rooms.get("pending"), room);
  assert.deepEqual(fs.readFileSync(room.file), before);
});

test("storage outage: retry budget accepts only positive safe integer byte limits", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const value of [undefined, null, 0, -1, 12.5, "16", Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, 4096]) {
    const store = new RoomStore(dir, { ...FAST, retryMaxBytes: value });
    assert.equal(store._retryMaxBytes, value === 4096 ? 4096 : 128 * 1024 * 1024);
    await store.close();
  }
});

test("storage outage: an fsync retry runs without another message and never appends the batch twice", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, FAST);
  let syncs = 0;
  const original = store._fsyncFile.bind(store);
  store._fsyncFile = file => ++syncs > 1 && original(file);
  store.record("r1", end(user("only once")));
  store.flushAll();
  const room = store.rooms.get("r1");
  const before = store.capInfo("r1");
  assert.equal(store.retryingRooms, 1);
  room.lastActivity = 0;
  const evicted = store.evictIdle(10);
  for (let i = 0; i < 80 && syncs < 2; i++) await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(evicted, 0);
  assert.equal(before?.writePending, true);
  assert.equal(syncs, 2);
  assert.equal(store.retryingRooms, 0);
  assert.equal(store.capInfo("r1"), null);
  assertCleanJsonl(room.file, [1]);
  await store.close();
});

test("storage outage: reads and new writes obey backoff, explicit flush and reset cancel it", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, maxRoomFileBytes: 0 });
  const append = store._appendBatch;
  let attempts = 0;
  store._appendBatch = () => { attempts++; return { ok: false, writtenLines: 0, error: new Error("full") }; };
  store.record("r1", end(user("first")));
  store.flushAll();
  for (let i = 0; i < 40; i++) {
    store.record("r1", end(asst("later", i)));
    store.record("r1", { type: "tool_execution_end", toolCallId: "t" + i, isError: true });
    store.snapshot("r1");
  }
  const room = store.rooms.get("r1");
  assert.equal(attempts, 1);
  assert.equal(store.capInfo("r1").writePending, true);
  assert.equal(store.snapshot("r1").writePending, true);
  assert.equal(store.evictIdle(-5), 0);
  store._appendBatch = append;
  store.flushAll();
  assert.equal(store.capInfo("r1"), null);
  assert.equal(room.timer, null);
  assertCleanJsonl(room.file, Array.from({ length: 41 }, (_, i) => i + 1));
  assert.equal(parseLines(room.file).filter(r => r.k === "toolmeta").length, 40);
  store._appendBatch = () => ({ ok: false, writtenLines: 0 });
  store.record("r1", end(user("discard on reset")));
  store.flushAll();
  assert.equal(store.retryingRooms, 1);
  assert.equal(store.reset("r1"), true);
  assert.equal(store.retryingRooms, 0);
  assert.equal(room.timer, null);
  assert.equal(store.capInfo("r1"), null);
  assert.equal(store._retryBytes, 0);
  await store.close();
});

test("storage outage: bound failed batches across rooms, preserve generation and expose gaps", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, retryMaxBytes: 4096 });
  const append = store._appendBatch;
  store._appendBatch = () => ({ ok: false, writtenLines: 0 });
  const revs = new Map();
  for (const id of ["a", "b", "c", "d"]) {
    store.record(id, end(user("a")));
    store._flush(store.rooms.get(id));
    revs.set(id, store.info(id).rev);
  }
  for (let i = 0; i < 120; i++) {
    for (const id of revs.keys()) store.record(id, end(user("🙂 中文" + i)));
  }
  const buffered = [...store.rooms.values()].reduce((sum, room) => sum + Buffer.byteLength(room.buf.join("\n") + "\n"), 0);
  assert.ok(buffered <= 4096);
  assert.equal(store._retryBytes, buffered);
  for (const id of revs.keys()) {
    assert.ok(store.info(id).dropped > 0);
    assert.ok(store.snapshot(id).dropped > 0);
  }
  store._appendBatch = append;
  store.flushAll();
  assert.equal(store._retryBytes, 0);
  await store.close();
  const reopened = new RoomStore(dir, FAST);
  for (const [id, rev] of revs) {
    assert.equal(reopened.info(id).rev, rev);
    assert.equal(reopened.snapshot(id).truncated, true);
  }
  await reopened.close();
});

test("storage outage: a retry cannot advance the last good checkpoint over discarded records", async t => {
  const dir = tmpDir();
  const opts = { ...FAST, segmentMaxBytes: 0, retryMaxBytes: 4800, ckptMinBytes: 1, ckptIntervalBytes: 1 };
  const store = new RoomStore(dir, opts);
  const ids = Array.from({ length: 8 }, (_, i) => "r" + i);
  const pointer = id => fs.readFileSync(path.join(dir, id + ".ckpt.json"));
  const message = n => user("row-" + n + "x".repeat(96), n + 1);
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const id of ids) store.seedOrMerge(id, [message(0)]);
  const saved = new Map(ids.map(id => [id, pointer(id)]));
  const failed = t.mock.method(store, "_appendBatch", () => ({ ok: false, writtenLines: 0 }));
  for (const id of ids) store.record(id, end(message(1)));
  store.flushAll();
  for (let i = 2; i <= 30; i++) for (const id of ids) store.record(id, end(message(i)));
  failed.mock.restore();
  store.flushAll();
  assert.equal(store.retryingRooms, 0);
  assert.equal(store._retryBytes, 0);
  const counts = new Map();
  for (const id of ids) {
    const room = store.rooms.get(id);
    const count = assertCleanJsonl(room.file).filter(r => r.k === "msg").length;
    assert.ok(room.dropped > 0 && count > 1);
    assert.equal(count + room.dropped, 31);
    assert.equal(store.snapshot(id).items.length, 31, "keep the live copy usable");
    assert.deepEqual(pointer(id), saved.get(id));
    assert.equal(store._writeCheckpoint(room), false);
    counts.set(id, count);
  }
  // The next generation can checkpoint normally.
  const reset = ids.pop();
  assert.ok(store.reset(reset));
  store.seedOrMerge(reset, [message(42)]);
  assert.notDeepEqual(pointer(reset), saved.get(reset));
  await store.close();

  const reopened = new RoomStore(dir, opts);
  try {
    assert.deepEqual(reopened.recent(reset).messages, [message(42)]);
    for (const id of ids) {
      const info = reopened.info(id);
      assert.ok(info.historyIncomplete && info.indexFailed);
      assert.equal(info.msgCount, counts.get(id));
      const snap = reopened.snapshot(id, { since: { rev: info.rev, seq: 1 } });
      assert.ok(snap.truncated && !snap.delta && snap.historyIncomplete);
      const base = { rev: info.rev, count: info.msgCount, hash: info.lastHash };
      assert.deepEqual(reopened.appendMessages(id, base, [message(31)]), { ok: false, reason: "history_incomplete" });
      assert.deepEqual(pointer(id), saved.get(id));
    }
  } finally { await reopened.close(); }
});

test("storage outage: rotation after a lost batch keeps segment offsets without hiding a gap", async t => {
  const dir = tmpDir();
  const opts = { ...FAST, cacheSize: 2, segmentMaxBytes: 700, retryMaxBytes: 550 };
  const store = new RoomStore(dir, opts);
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const put = n => store.record("notes", end(asst("y".repeat(120), n + 1)));
  for (let i = 0; i < 6; i++) { put(i); store.flushAll(); }
  const room = store.rooms.get("notes");
  const prefix = room.segs.length;
  assert.ok(prefix > 0);
  const failed = t.mock.method(store, "_appendBatch", () => ({ ok: false, writtenLines: 0 }));
  put(6);
  store.flushAll();
  for (let i = 7; i < 16; i++) put(i);
  failed.mock.restore();
  const rebuild = t.mock.method(store, "_rebuildSegState");
  store.flushAll();
  for (let i = 16; i < 24; i++) { put(i); store.flushAll(); }
  assert.ok(room.dropped > 0 && room.segs.length > prefix + 1);
  assert.equal(rebuild.mock.callCount(), 0, "a full rescan cannot restore the discarded records");
  const { segments } = JSON.parse(fs.readFileSync(path.join(dir, "notes.index.json")));
  assert.equal(segments.length, room.segs.length);
  assert.ok(segments[prefix - 1].state, "the previous valid prefix is still usable");
  assert.ok(segments.slice(prefix).every(e => e.bytes && e.events && e.state === null));
  const expected = room.msgCount - room.dropped;
  await store.close();
  const reopened = new RoomStore(dir, { ...opts, syncScanMaxBytes: 0 });
  try {
    assert.ok(reopened.info("notes").indexing);
    await reopened.whenIndexed("notes");
    const result = reopened.info("notes");
    assert.ok(result.historyIncomplete && result.indexFailed);
    assert.equal(result.msgCount, expected);
    assert.equal(reopened.snapshot("notes").items.length, expected);
  } finally { await reopened.close(); }
});

test("aggregate cache: complete retries without segmentation become evictable after fsync", async t => {
  const dir = tmpDir();
  const store = new RoomStore(dir, { ...FAST, segmentMaxBytes: 0, cacheTotalMaxBytes: 16 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ids = Array.from({ length: 12 }, (_, i) => "job" + i);
  const failed = t.mock.method(store, "_appendBatch", () => ({ ok: false, writtenLines: 0 }));
  for (const id of ids) store.record(id, end(user(id)));
  store.flushAll();
  await store.settleCache();
  assert.equal(store.retryingRooms, ids.length);
  assert.equal(store.rooms.size, ids.length);
  failed.mock.restore();
  store.flushAll();
  await store.settleCache();
  assert.equal(store.retryingRooms, 0);
  assert.equal(store.cacheStats().evicted, ids.length);
  assert.equal(store.cacheStats().residentBytes, 0);
  for (const id of ids) assert.deepEqual(store.recent(id).messages, [user(id)]);
});

test("storage outage: large individual messages force a byte-bounded batch before the record threshold", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RoomStore(dir, { ...FAST, flushIntervalMs: 10000 });
  const payload = "大".repeat(180000);
  for (let i = 1; i <= 18; i++) store.record("big", end(user(payload, i)));
  const room = store.rooms.get("big");
  const flushed = fs.existsSync(room.file) && fs.statSync(room.file).size > 0;
  await store.close();
  assert.ok(flushed, "multi-megabyte batches must flush before 200 lines or a timer");
  const files = [...room.segs.map(segment => segment.file), room.file];
  const rows = files.flatMap(file => assertCleanJsonl(file)).filter(record => record.k === "msg");
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 18 }, (_, n) => n + 1));
  const reopened = new RoomStore(dir, { ...FAST, syncScanMaxBytes: 0 });
  reopened.info("big");
  await reopened.whenIndexed("big");
  const snapshot = reopened.snapshot("big", LIMITS);
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.items.length, 18);
  assert.ok(snapshot.items.every(item => JSON.parse(item).content[0].text === payload));
  await reopened.close();
});

test("aggregate cache: compress the only copy without changing anchors, Unicode bytes or incremental reads", async t => {
  const dir = tmpDir();
  const store = new RoomStore(dir, { cacheTotalMaxBytes: 8192 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const text = "hello-音-🙂".repeat(1550);
  const messages = [user(text), asst(text)];
  store.seedOrMerge("r", messages);
  const { rev, seq, lastHash } = store.info("r");
  await store.settleCache();
  assert.equal(store.cacheStats().compressed, 2);
  assert.equal(store.cacheStats().evicted, 0);
  assert.equal(store.cachePressure(), false);
  assert.equal(store.info("r").lastHash, lastHash);
  assert.equal(store.appendMessages("r", { rev: store.info("r").rev, count: 2, hash: lastHash }, [user("follow up", 3)]).merged, 1);
  assert.deepEqual(texts(store.snapshot("r", { since: { rev, seq } })), ["user:follow up"]);
  assert.deepEqual(store.recent("r").messages, [...messages, user("follow up", 3)]);
  assert.equal(fs.readdirSync(dir).length, 0);
  store.reset("r");
  assert.equal(store.cacheStats().residentBytes, 0);
  store.seedOrMerge("r", messages);
  await new Promise(resolve => setImmediate(resolve));
  store.drop("r");
  await store.settleCache();
  assert.equal(store.cacheStats().residentBytes, 0);
});

test("aggregate cache: never evict a dirty or changed durable copy and retry fsync without a duplicate", async t => {
  const dir = tmpDir();
  const store = new RoomStore(dir, { ...FAST, cacheTotalMaxBytes: 1 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sync = store._fsyncFile;
  store._fsyncFile = () => false;
  store.seedOrMerge("job", [user("saved")]);
  await store.settleCache();
  assert.equal(store.rooms.get("job")._syncPending, true);
  assert.equal(store.cachePressure(), true);
  store._fsyncFile = sync;
  store.flushAll();
  await store.settleCache();
  assert.equal(store.rooms.size, 0);
  assert.equal(store.cacheStats().evicted, 1);
  assertCleanJsonl(store._file("job"), [1]);
  for (const id of ["absent", "truncated", "replaced"]) {
    store.seedOrMerge(id, [user("complete")]);
    const file = store._file(id);
    fs.renameSync(file, file + ".original");
    if (id === "truncated") fs.writeFileSync(file, "{}\n");
    if (id === "replaced") fs.copyFileSync(file + ".original", file);
    await store.settleCache();
    assert.ok(store.rooms.has(id), id);
    assert.deepEqual(texts(store.snapshot(id)), ["user:complete"]);
    assert.equal(store.evictIdle(-1), 0);
    fs.rmSync(file, { force: true });
    fs.renameSync(file + ".original", file);
    store.drop(id);
  }
});

test("aggregate cache: opening a room takes priority over a prewarmed copy, disabled budget leaves both intact", async t => {
  for (const enabled of [true, false]) {
    const dir = tmpDir();
    const source = new RoomStore(dir, FAST);
    source.seedOrMerge("cold", [user("c".repeat(1600))]);
    await source.close();
    const store = new RoomStore(dir, { ...FAST, prewarm: true, prewarmMinBytes: 1,
      prewarmTtlMs: 60000, cacheTotalMaxBytes: enabled ? 2400 : 0 });
    t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    await store.prewarmReady();
    assert.ok(store.cacheStats().warmBytes >= 1600);
    const old = store._prewarmed.get("cold");
    store.seedOrMerge("active", [user("h".repeat(1600))]);
    await store.settleCache();
    assert.equal(store._prewarmed.has("cold"), !enabled);
    assert.equal(store.cacheStats().warmBytes, enabled ? 0 : old.room.recentBytes);
    assert.equal(store.cacheStats().evicted, 0);
    assert.equal(store.recent("cold").messages[0].content[0].text.length, 1600);
    assert.equal(store.cacheStats().warmBytes, 0);
    await store.close();
    assert.equal(store.cacheStats().residentBytes, 0);
  }
});

test("aggregate cache: unsupported directory fsync (Windows EPERM/ENOTSUP) still allows eviction once file is durable", async t => {
  const dir = tmpDir();
  const store = new RoomStore(dir, { ...FAST, cacheTotalMaxBytes: 1 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const realOpen = fs.openSync;
  const targetDir = path.resolve(dir);
  t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    if (path.resolve(String(file)) === targetDir && flags === "r") {
      throw Object.assign(new Error("dir fsync unsupported"), { code: "ENOTSUP" });
    }
    return realOpen(file, flags, ...rest);
  });
  const sync = store._fsyncFile;
  store._fsyncFile = () => false;
  store.seedOrMerge("win-job", [user("saved")]);
  await store.settleCache();
  const room = store.rooms.get("win-job");
  assert.equal(room._syncPending, true);
  assert.equal(store.rooms.size, 1, "must not evict before file fsync succeeds");
  store._fsyncFile = sync;
  store.flushAll();
  await store.settleCache();
  assert.equal(store.rooms.size, 0, "must evict once file is synced even when dir fsync is unsupported");
  assert.equal(store.cacheStats().evicted, 1);
  assertCleanJsonl(store._file("win-job"), [1]);
});

test("a missing range in a truncated sync keeps the full JSONL and its revision across restart", async t => {
  const dir = tmpDir();
  let activeStore = null;
  t.after(async () => {
    await activeStore?.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const db = new RoomStore(dir, FAST);
  activeStore = db;
  const records = Array.from({ length: 16 }, (_, i) => user("original " + i, i + 1));
  db.seedOrMerge("important", records);
  db.flushAll();
  const before = db.info("important");
  const file = path.join(dir, "important.jsonl");
  const bytes = fs.readFileSync(file);
  for (const missing of [[], [user("later", 62)], [custom("ls", 40), user("later", 62)]]) {
    const result = db.seedOrMerge("important", missing, { truncated: true, keepLive: true });
    assert.equal(result.reason, "history_conflict");
    assert.equal(result.reset, false);
    assert.equal(result.merged, 0);
    db.flushAll();
    assert.deepEqual(db.info("important"), before);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  await db.close();
  activeStore = null;
  const reopened = new RoomStore(dir, FAST);
  activeStore = reopened;
  assert.equal(reopened.info("important").rev, before.rev);
  assert.deepEqual(reopened.snapshot("important", LIMITS).items.map(item => JSON.parse(item)), records);
  const merged = reopened.seedOrMerge("important", [...records.slice(-4), user("next", 17)], { truncated: true });
  assert.equal(merged.merged, 1);
  assert.equal(reopened.info("important").rev, before.rev);
  assert.equal(reopened.info("important").msgCount, 17);
});
