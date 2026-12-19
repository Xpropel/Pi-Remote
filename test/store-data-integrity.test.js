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

test("High-1 truncated snapshot fallback alignment: 1-item overlap or missing timestamp anchor always resets", () => {
  // Single-item overlap: last in-memory item matches first snapshot item (custom hash ignores timestamp);
  // old code treated it as aligned and appended the rest of the snapshot onto the old branch.
  const s = new RoomStore(tmpDir(), { persist: false });
  s.seedOrMerge("r1", [user("u", 1), asst("a", 2), custom("ls", 3)]);
  const sameContent = custom("ls", 99);
  assert.equal(hashOf(sameContent), hashOf(custom("ls", 3)), "custom hash must ignore timestamp (precondition)");
  const one = s.seedOrMerge("r1", [sameContent], { truncated: true });
  assert.equal(one.reset, true, "single-item overlap must reset instead of merging divergent branch");
  assert.equal(one.seeded, 1);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["custom:Ran `ls`"], "old branch must be replaced completely");

  // Two overlapping custom items with no timestamp anchor: still insufficient to prove alignment.
  const s2 = new RoomStore(tmpDir(), { persist: false });
  s2.seedOrMerge("r1", [custom("a", 1), custom("b", 2), custom("c", 3)]);
  const two = s2.seedOrMerge("r1", [custom("b", 4), custom("c", 5)], { truncated: true });
  assert.equal(two.reset, true, "2-item overlap without timestamp anchor must reset");
  assert.deepEqual(texts(s2.snapshot("r1", LIMITS)), ["custom:Ran `b`", "custom:Ran `c`"]);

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
      if (p === file && flags === "w") throw new Error("EACCES (simulated truncate failure)");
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
