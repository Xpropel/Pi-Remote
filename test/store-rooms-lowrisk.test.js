"use strict";
/**
 * Regression tests for low-severity relay store/room fixes (items 1/2/3/4/6/8/15/16/17
 * of the 61 low-severity findings owned by this module).
 *
 * Each case targets a silent-degradation, durability-gap, or subscriber-hang failure path:
 *   1. A single directory fsync failure permanently marks dirSynced=true -> no future durability retries;
 *   2. A partially loaded index (corrupt file / scan error) is served as a normal room without error;
 *   3. After an oversized archive is rejected, the stale version stays -> later viewers replay old content;
 *   4. Orphaned checkpoint temp files are never cleaned up + room files have no size limit;
 *   6. Resend fallback reverts to rev:null when snapshot reading fails (the anti-pattern warned against in comments);
 *   8. Stale busy flag on an offline room leaks into room_list (snapshot uses online && busy);
 *  15. When snapshot assembly throws after resend is cancelled -> subscribers wait forever for the first frame;
 *  16. Index rewrite rename does not fsync parent dir -> deleted session rows can resurrect after power loss;
 *  17. Full-file rewrites for roster/token writes block the message-thread write return.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RoomStore } = require("../relay/store.js");
const { storeSessionArchive, ARCHIVE_MAX_BYTES } = require("../relay/sessionArchive.js");
const { Rooms, resendFallbackBody } = require("../relay/rooms.js");
const { AccountIndex, safeKey } = require("../relay/index.js");
const { loadConfig } = require("../relay/config.js");
const { startRelay } = require("../relay/server.js");
const { snapshotBodyFrom } = require("../relay/wire.js");

function tmpDir(prefix = "pi-remote-lowrisk-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const user = (text, ts = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const asst = (text, ts = 2) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ts, stopReason: "stop" });
const end = (message) => ({ type: "message_end", message });
const sessionFile = (dir, account = "admin", device = "dev-1") =>
  path.join(dir, safeKey(account), "sessions", safeKey(device) + ".jsonl");

/* ---------------- Low-risk 1: dir fsync failure no longer permanently marks synced ---------------- */

test("low-risk 1: dir fsync failure stays unsynced and retries with backoff until success", () => {
  const dir = tmpDir();
  let clock = 1_000;
  const s = new RoomStore(dir, { persist: true, prewarm: false, now: () => clock });
  const realFsyncDir = process.platform === "win32" ? () => true : s._fsyncDir.bind(s);
  let calls = 0;
  let fail = true;
  s._fsyncDir = () => {
    calls += 1;
    return fail ? false : realFsyncDir();
  };

  s.record("r1", end(user("a")));
  s.flushAll();
  const r = s.rooms.get("r1");
  assert.equal(r.dirSynced, false, "first dir fsync failure must never mark dirSynced=true (otherwise durability stops)");
  assert.equal(calls, 1);

  s.record("r1", end(asst("b", 2)));
  s.flushAll();
  assert.equal(calls, 1, "do not repeat syscall during backoff window (platforms without dir fsync must not spam every flush)");
  assert.equal(r.dirSynced, false);

  fail = false;
  clock += 60_000;
  s.record("r1", end(asst("c", 3)));
  s.flushAll();
  assert.equal(calls, 2, "dir fsync must retry after backoff expires");
  assert.equal(r.dirSynced, true, "mark dirSynced=true only after retry succeeds");

  // reset also attempts dir fsync: failure must likewise keep dirSynced=false so later flushes retry
  fail = true;
  clock += 60_000;
  assert.equal(s.reset("r1"), true);
  assert.equal(s.rooms.get("r1").dirSynced, false, "reset dir fsync failure must not mark dirSynced=true");
  fail = false;
  clock += 60_000;
  s.record("r1", end(user("after-reset", 4)));
  s.flushAll();
  assert.equal(s.rooms.get("r1").dirSynced, true);
});

/* ---------------- Low-risk 2: incomplete index is no longer served as a normal room ---------------- */

test("low-risk 2: malformed room file (no trailing newline) is flagged truncated with info.indexFailed", () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, "bad.jsonl"),
    JSON.stringify({ k: "msg", seq: 1, m: { role: "user", content: [{ type: "text", text: "hi" }] } }),
    "utf8",
  );
  const s = new RoomStore(dir, { persist: true, prewarm: false });
  const snap = s.snapshot("bad", {});
  assert.equal(snap.truncated, true, "must report truncated when only an empty/partial index loads (old impl returned false)");
  assert.deepEqual(snap.items, []);
  assert.equal(s.info("bad").indexFailed, true, "info.indexFailed exposes incomplete index to callers/diagnostics");
});

test("low-risk 2: index scan throw flags snapshot truncated and skips delta without affecting healthy rooms", () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, "r2.jsonl"),
    [
      JSON.stringify({ k: "meta", seq: 0, rev: "rev-a" }),
      JSON.stringify({ k: "msg", seq: 1, m: { role: "user", content: [{ type: "text", text: "hi" }] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const s = new RoomStore(dir, { persist: true, prewarm: false });
  s._scanChunksSync = () => {
    throw new Error("EIO simulated");
  };
  const snap = s.snapshot("r2", { since: { rev: "rev-a", seq: 0 } });
  assert.equal(snap.delta, false, "delta is untrustworthy when index failed; must not serve a slice from since");
  assert.equal(snap.truncated, true);
  assert.equal(s.info("r2").indexFailed, true);

  const ok = new RoomStore(tmpDir(), { persist: true, prewarm: false });
  ok.seedOrMerge("fine", [user("hello")]);
  assert.equal(ok.snapshot("fine", {}).truncated, false, "healthy room must not be misflagged");
  assert.equal(ok.info("fine").indexFailed, false);
});

/* ---------------- Low-risk 3: oversized archive rejection drops stale version ---------------- */

test("low-risk 3: rejecting a >200KB archive drops the previous archive for the same id", () => {
  const dev = {};
  const small = storeSessionArchive(dev, { id: "s1", messages: [{ role: "user", text: "old body" }] });
  assert.ok(small, "small archive is cached normally");
  assert.equal(dev.archives.has("s1"), true);

  // A single message is truncated to 8000 chars by sanitize; use multiple messages to exceed the 200KB cap.
  const bigMessages = Array.from({ length: 40 }, (_, i) => ({ role: "user", text: String(i) + "x".repeat(7900) }));
  const big = storeSessionArchive(dev, { id: "s1", messages: bigMessages });
  assert.equal(big, null, "oversized archive is still rejected");
  assert.equal(dev.archives.has("s1"), false, "stale archive must be cleared so later viewers do not replay old content");
  assert.ok(ARCHIVE_MAX_BYTES > 0);

  // Other ids are untouched; invalid session inputs do not throw.
  storeSessionArchive(dev, { id: "s2", messages: [{ role: "user", text: "keep" }] });
  assert.equal(storeSessionArchive(dev, null), null);
  assert.equal(storeSessionArchive(dev, { id: "x".repeat(300) }), null);
  assert.equal(dev.archives.has("s2"), true);
});

/* ---------------- Low-risk 4: orphaned checkpoint temp files + room file size cap ---------------- */

test("low-risk 4a: startup removes checkpoint temp orphans older than 1h; keeps fresh and unrelated files", async () => {
  const dir = tmpDir();
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  const orphan = path.join(dir, "r1.ckpt.json.1234.deadbeef.tmp");
  const fresh = path.join(dir, "r2.ckpt.json.9999.cafebabe.tmp");
  const unrelated = path.join(dir, "notes.tmp");
  fs.writeFileSync(orphan, "{}");
  fs.utimesSync(orphan, old, old);
  fs.writeFileSync(fresh, "{}");
  fs.writeFileSync(unrelated, "x");
  fs.utimesSync(unrelated, old, old);

  const s = new RoomStore(dir, { persist: true, prewarm: false });
  await tick(); // constructor schedules cleanup via setImmediate
  assert.equal(fs.existsSync(orphan), false, "checkpoint temp file from a previous crash should be deleted");
  assert.equal(fs.existsSync(fresh), true, "temp files younger than 1h may be written by another process and must be kept");
  assert.equal(fs.existsSync(unrelated), true, "non-checkpoint temp files are not owned by store");
  assert.equal(s.rooms.size, 0);
});

test("low-risk 4b: room stops persisting at size cap (memory keeps serving); reset re-enables persistence", () => {
  const maxRoomFileBytes = 4096;
  const s = new RoomStore(tmpDir(), { persist: true, prewarm: false, maxRoomFileBytes });
  const file = path.join(s.dir, "r1.jsonl");
  for (let i = 0; i < 40; i++) {
    s.record("r1", end(user(`m${i}-${"x".repeat(60)}`, i + 1)));
    if (i % 4 === 3) s.flushAll(); // flush in small batches so initial data lands before hitting the cap
  }
  s.flushAll();
  const r = s.rooms.get("r1");
  assert.equal(r.fileCapped, true, "room enters fileCapped state after reaching the limit");
  assert.ok(r.dropped > 0, "rejected records are counted in dropped (exposed via info)");
  assert.ok(fs.statSync(file).size <= maxRoomFileBytes, `file must not exceed cap (actual ${fs.statSync(file).size})`);
  assert.ok(fs.statSync(file).size > 0, "capping still keeps everything persisted prior to hitting the limit");
  assert.equal(s.info("r1").dropped, r.dropped);

  // Still readable from memory hot cache after capping (live snapshot does not lose recent messages).
  const snap = s.snapshot("r1", {});
  assert.equal(snap.items.length, 40);

  const sizeBefore = fs.statSync(file).size;
  s.record("r1", end(user("later")));
  s.flushAll();
  assert.equal(fs.statSync(file).size, sizeBefore, "file does not grow after reaching cap");

  // Generation reset clears cap state so newly seeded content persists again.
  assert.equal(s.reset("r1"), true);
  s.seedOrMerge("r1", [user("fresh")]);
  s.flushAll();
  assert.equal(s.rooms.get("r1").fileCapped, false);
  assert.ok(fs.statSync(file).size > 0, "new generation persists again after reset");
});

/* ---------------- Low-risk 6: resend fallback no longer degrades to rev:null ---------------- */

test("low-risk 6: resend fallback retains real rev/seq when snapshot() throws instead of rev:null", () => {
  const room = { id: "r1" };
  const cfg = { maxSnapshotRecords: 100, maxSnapshotBytes: 1024 * 1024 };
  const store = {
    snapshot() {
      throw new Error("boom");
    },
    info() {
      return { rev: "rev-real", seq: 7 };
    },
  };
  const body = resendFallbackBody(cfg, store, room);
  assert.match(body, /"rev":"rev-real"/, "snapshot failure must not also drop anchor to null");
  assert.match(body, /"seq":7/);
  assert.match(body, /"snapshotPending":true/);

  // Both snapshot() and info() fail: keep emitting a valid frame (do not throw), falling back to rev:null.
  const broken = {
    snapshot() {
      throw new Error("boom");
    },
    info() {
      throw new Error("nope");
    },
  };
  let fallback;
  assert.doesNotThrow(() => {
    fallback = resendFallbackBody(cfg, broken, room);
  });
  assert.match(fallback, /"rev":null/);

  // Empty snapshot still emits an anchor frame with rev/seq from info.
  const empty = {
    snapshot() {
      return { rev: "rev-a", seq: 3, truncated: false, items: [] };
    },
    info() {
      return { rev: "rev-a", seq: 3 };
    },
  };
  const emptyBody = resendFallbackBody(cfg, empty, room);
  assert.match(emptyBody, /"rev":"rev-a"/);
  assert.match(emptyBody, /"seq":3/);
});

/* ---------------- Low-risk 8: room_list busy matches snapshot semantics ---------------- */

test("low-risk 8: stale busy on an offline room is hidden in room_list (online && busy)", () => {
  const rooms = new Rooms({ roomIdleEvictMs: 10 * 60_000, snapshotCacheTtlMs: 5_000 });
  const r = rooms.get("a");
  r.busy = true;
  r.online = false;
  r.lastActivity = Date.now();
  assert.equal(rooms.list()[0].busy, false, "offline room must not report busy (matches snapshotFrame online && busy)");

  r.online = true;
  assert.equal(rooms.list()[0].busy, true);

  r.busy = false;
  assert.equal(rooms.list()[0].busy, false);
});

/* ---------------- Low-risk 15: snapshot assembly throw does not leave subscribers hanging ---------------- */

test("low-risk 15: store.snapshot catches internal throw and returns truncated snapshot with real anchor", () => {
  const s = new RoomStore(tmpDir(), { persist: true, prewarm: false });
  s.seedOrMerge("r1", [user("x")]);
  const before = s.info("r1");
  s._collect = () => {
    throw new Error("boom");
  };
  let snap;
  assert.doesNotThrow(() => {
    snap = s.snapshot("r1", {});
  }, "throwing in the snapshot path leaves subscribers whose resend was cancelled waiting forever");
  assert.equal(snap.truncated, true);
  assert.equal(snap.delta, false);
  assert.equal(snap.rev, before.rev);
  assert.equal(snap.seq, before.seq);
  assert.deepEqual(snap.items, []);
});

test("low-risk 15: rooms.snapshotBody catches assembly throw, returns truncated empty snapshot, and does not cache it", () => {
  const rooms = new Rooms({ roomIdleEvictMs: 10 * 60_000, snapshotCacheTtlMs: 5_000 });
  rooms.bindStore({
    info() {
      return { rev: "rev-x", seq: 9 };
    },
  });
  let body;
  assert.doesNotThrow(() => {
    body = rooms.snapshotBody("r1", () => {
      throw new Error("boom");
    });
  }, "assembly throw must not escape to subscribe path or newly joined viewers receive no frames");
  assert.match(body, /"rev":"rev-x"/);
  assert.match(body, /"seq":9/);
  assert.match(body, /"truncated":true/, "signals incomplete snapshot to UI instead of empty complete snapshot");
  assert.equal(rooms.peek("r1").snap, null, "failed snapshot is not cached so the next subscribe retries");

  const ok = rooms.snapshotBody("r1", () => `"rev":"rev-x","seq":9,"truncated":false,"messages":[]`);
  assert.match(ok, /"truncated":false/);
});

/* ---------------- Low-risk 16: fsync parent directory after index rewrite rename ---------------- */

test("low-risk 16: forgetSession fsyncs parent directory after full-file rewrite (deleted rows stay deleted)", () => {
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.applyManifest("admin", "dev-1", { full: true, updatedAt: 1, sessions: [{ id: "s1", path: "/x/s1", updatedAt: 1 }] }, 1);
  const sessionsDir = path.join(dir, safeKey("admin"), "sessions");

  const opened = [];
  const synced = [];
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const origFsync = fs.fsyncSync;
  fs.openSync = function patchedOpen(p, ...args) {
    const fd = origOpen.call(fs, p, ...args);
    if (typeof p === "string") opened.push({ path: p, fd });
    return fd;
  };
  // FDs are reused: remove on close so fsync is not misattributed to a previously closed file.
  fs.closeSync = function patchedClose(fd) {
    for (let i = opened.length - 1; i >= 0; i--) {
      if (opened[i].fd === fd) {
        opened.splice(i, 1);
        break;
      }
    }
    return origClose.call(fs, fd);
  };
  fs.fsyncSync = function patchedFsync(fd) {
    const hit = opened.find((o) => o.fd === fd);
    if (hit) synced.push(hit.path);
    return origFsync.call(fs, fd);
  };
  try {
    assert.equal(idx.forgetSession("admin", "dev-1", "s1", 10), true);
  } finally {
    fs.openSync = origOpen;
    fs.closeSync = origClose;
    fs.fsyncSync = origFsync;
  }
  assert.ok(
    synced.includes(sessionsDir),
    `must fsync parent directory ${sessionsDir} after rename (actual fsyncs: ${synced.join(", ")})`,
  );
});

/* ---------------- Low-risk 17: move full-file rewrites off the write path ---------------- */

test("low-risk 17: index compaction runs after write returns without losing rows appended while queued", async () => {
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.applyManifest("admin", "dev-1", { full: true, updatedAt: 1, sessions: [{ id: "s1", path: "/x/s1", updatedAt: 1 }] }, 1);
  const file = sessionFile(dir);
  // Push file past the 256KB compaction threshold with legacy junk lines (ignored on parse).
  fs.appendFileSync(file, "x".repeat(300 * 1024) + "\n", "utf8");
  const before = fs.statSync(file).size;

  idx.applyManifest("admin", "dev-1", { full: false, updatedAt: 2, sessions: [{ id: "s2", path: "/x/s2", updatedAt: 2 }] }, 2);
  // Appending another row while queued: compaction must read the latest cache rather than a stale snapshot.
  idx.applyManifest("admin", "dev-1", { full: false, updatedAt: 3, sessions: [{ id: "s3", path: "/x/s3", updatedAt: 3 }] }, 3);
  assert.ok(fs.statSync(file).size >= before, "no full-file rewrite before write call returns");

  await tick();
  assert.ok(fs.statSync(file).size < 64 * 1024, "compaction finishes on next turn and shrinks file");
  const fresh = new AccountIndex(dir);
  assert.ok(fresh.getSession("admin", "dev-1", "s1"), "older row is preserved across compaction");
  assert.ok(fresh.getSession("admin", "dev-1", "s2"), "new row that triggered compaction is written");
  assert.ok(fresh.getSession("admin", "dev-1", "s3"), "row appended while queued is not overwritten by stale cache");
});

test("low-risk 17: token append+fsync remains synchronous while full compaction is deferred to next turn", async () => {
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  const now = Date.now();
  idx.issueDeviceToken("admin", "d1", "h1", now);
  const file = path.join(dir, safeKey("admin"), "device-tokens.jsonl");
  fs.appendFileSync(file, ("x".repeat(1024) + "\n").repeat(300), "utf8");
  const before = fs.statSync(file).size;
  assert.ok(before > 256 * 1024);

  idx.issueDeviceToken("admin", "d2", "h2", now);
  assert.ok(fs.statSync(file).size > before, "new token row is appended synchronously (issue/revoke must not defer)");
  assert.equal(idx.hasDeviceToken("admin", "d2"), true, "in-memory table updates immediately");
  assert.ok(fs.statSync(file).size > 256 * 1024, "compaction does not run inline during write");

  await tick();
  assert.ok(fs.statSync(file).size < 64 * 1024, "compaction completes on next turn");
  assert.equal(idx.hasDeviceToken("admin", "d1"), true);
  assert.equal(idx.hasDeviceToken("admin", "d2"), true);
  const reopened = new AccountIndex(dir);
  assert.equal(reopened.hasDeviceToken("admin", "d1"), true);
  assert.equal(reopened.hasDeviceToken("admin", "d2"), true);
});

/* ---------------- 256MB cap handling: configurable + 80% warning + visibility ----------------
 * Implements findings/cap256/MEASUREMENT.md: hard cap value and semantics (reject full batch,
 * never delete old history, keep live stream flowing) stay unchanged; adds config knob,
 * one-shot 80% warning, and fileCapped/fileWarned/dropped projection to info / snapshot / room_list. */

// Capture console.error lines for the duration of fn, restoring afterwards.
function captureErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => { lines.push(args.join(" ")); };
  try { fn(); } finally { console.error = orig; }
  return lines;
}

test("cap handling 1: persistMaxRoomBytes config parsing (valid / invalid falls back / 0 allowed)", () => {
  const dir = tmpDir();
  const write = (obj) => {
    const file = path.join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(obj));
    return file;
  };
  const errors = captureErrors(() => {
    assert.equal(loadConfig(write({ persistMaxRoomBytes: 123456 })).persistMaxRoomBytes, 123456);
    assert.equal(loadConfig(write({ persistMaxRoomBytes: 0 })).persistMaxRoomBytes, 0, "0 disables the cap and is valid");
    assert.equal(loadConfig(write({})).persistMaxRoomBytes, 256 * 1024 * 1024, "default = 256MB");
    assert.equal(loadConfig(write({ persistMaxRoomBytes: "123456" })).persistMaxRoomBytes, 256 * 1024 * 1024, "string is invalid; falls back to default");
    assert.equal(loadConfig(write({ persistMaxRoomBytes: -1 })).persistMaxRoomBytes, 256 * 1024 * 1024, "negative is invalid; falls back to default");
    assert.equal(loadConfig(write({ persistMaxRoomBytes: 1.5 })).persistMaxRoomBytes, 256 * 1024 * 1024, "float is invalid; falls back to default");
  });
  assert.ok(
    errors.some((line) => line.includes("persistMaxRoomBytes") && line.includes("reverted to default")),
    "invalid value must log the fallback rather than fail silently",
  );
});

test("cap handling 2: startRelay forwards persistMaxRoomBytes to RoomStore (default stays 256MB)", async () => {
  const base = {
    localPort: 0, viewerPort: 0, quiet: true, exitOnListenError: false,
    localToken: "l".repeat(20), viewerToken: "v".repeat(20), adminToken: "a".repeat(20),
    persistTranscripts: true,
  };
  const custom = await startRelay({ ...base, dataDir: tmpDir(), persistMaxRoomBytes: 4096 });
  try {
    assert.equal(custom.store.maxRoomFileBytes, 4096, "configured smaller cap must reach the store");
  } finally { await custom.close(); }
  const dflt = await startRelay({ ...base, dataDir: tmpDir() });
  try {
    assert.equal(dflt.store.maxRoomFileBytes, 256 * 1024 * 1024, "unset keeps existing 256MB default");
  } finally { await dflt.close(); }
});

test("cap handling 3: 80% warning fires once per room (log + observer), then transitions to fileCapped", () => {
  const maxRoomFileBytes = 10000;
  const capEvents = [];
  const s = new RoomStore(tmpDir(), {
    persist: true, prewarm: false, maxRoomFileBytes,
    onCapState: (roomId) => capEvents.push(roomId),
  });
  const file = path.join(s.dir, "r1.jsonl");
  const errors = captureErrors(() => {
    for (let i = 0; i < 80; i++) {
      s.record("r1", end(user(`w${i}-${"x".repeat(600)}`, i + 1)));
      s.flushAll();
      if (s.rooms.get("r1").fileCapped) break;
    }
  });
  const r = s.rooms.get("r1");
  const warnLines = errors.filter((line) => line.includes("80%"));
  assert.equal(warnLines.length, 1, `80% warning log must fire only once (actual ${warnLines.length})`);
  assert.equal(r.capWarned, true, "warning latch must be set");
  assert.equal(r.fileCapped, true, "continued writes eventually hit the cap");
  assert.deepEqual(capEvents, ["r1", "r1"], "observer sees exactly two transitions: warn + cap");
  const info = s.info("r1");
  assert.equal(info.fileWarned, true);
  assert.equal(info.fileCapped, true);
  assert.ok(info.dropped > 0, "records rejected after cap are counted in dropped");
  assert.deepEqual(s.capInfo("r1"), { capped: true, warned: true, dropped: info.dropped });
  assert.ok(fs.statSync(file).size >= 8000, "content written before warning threshold is persisted");
  assert.ok(fs.statSync(file).size <= maxRoomFileBytes, "file never exceeds hard cap");
});

test("cap handling 4: snapshot carries fileCapped/fileWarned/dropped (omitted when uncapped)", () => {
  const s = new RoomStore(tmpDir(), { persist: true, prewarm: false, maxRoomFileBytes: 4096 });
  const early = captureErrors(() => {
    s.record("r1", end(user("small")));
    s.flushAll();
  });
  assert.equal(early.length, 0);
  const snapClean = s.snapshot("r1", {});
  assert.equal("fileCapped" in snapClean, false, "below warning threshold: snapshot omits cap fields");
  assert.ok(!snapshotBodyFrom(snapClean).includes("fileCapped"), "frame body also omits cap fields");

  captureErrors(() => {
    for (let i = 0; i < 40; i++) {
      s.record("r1", end(user(`m${i}-${"x".repeat(120)}`, i + 1)));
      if (i % 4 === 3) s.flushAll();
    }
    s.flushAll();
  });
  assert.equal(s.rooms.get("r1").fileCapped, true);
  const snap = s.snapshot("r1", {});
  assert.equal(snap.fileCapped, true, "snapshot includes fileCapped");
  assert.equal(snap.fileWarned, true, "snapshot includes fileWarned (passed 80% before capping)");
  assert.ok(snap.dropped > 0, "snapshot includes dropped count");
  const body = snapshotBodyFrom(snap);
  assert.ok(body.includes(`"fileCapped":true`), "serialized frame body includes fileCapped");
  assert.ok(body.includes(`"dropped":${snap.dropped}`), "serialized frame body includes dropped");
});

test("cap handling 5: room_list projects fileCapped/fileWarned/dropped (omitted for uncapped rooms)", () => {
  const s = new RoomStore(tmpDir(), { persist: true, prewarm: false, maxRoomFileBytes: 4096 });
  const rooms = new Rooms({ roomIdleEvictMs: 6 * 3600 * 1000, snapshotCacheTtlMs: 1500, cryptoOrphanDays: 30 });
  rooms.bindStore(s);
  rooms.get("r1");
  rooms.get("r2");
  captureErrors(() => {
    for (let i = 0; i < 40; i++) {
      s.record("r1", end(user(`m${i}-${"x".repeat(120)}`, i + 1)));
      if (i % 4 === 3) s.flushAll();
    }
    s.flushAll();
    s.record("r2", end(user("small")));
    s.flushAll();
  });
  assert.equal(s.rooms.get("r1").fileCapped, true);
  const list = rooms.list();
  const e1 = list.find((e) => e.id === "r1");
  assert.ok(e1, "capped room appears in room_list");
  assert.equal(e1.fileCapped, true);
  assert.equal(e1.fileWarned, true);
  assert.ok(e1.dropped > 0);
  const e2 = list.find((e) => e.id === "r2");
  assert.ok(e2, "normal room appears in room_list");
  assert.equal("fileCapped" in e2, false, "uncapped room omits fileCapped (preserves prior entry shape)");
  assert.equal("fileWarned" in e2, false);
  assert.equal("dropped" in e2, false);
});

test("cap handling 6: capped room remains readable after restart and re-latches on next write without rotating", () => {
  const dir = tmpDir();
  const a = new RoomStore(dir, { persist: true, prewarm: false, maxRoomFileBytes: 4096 });
  captureErrors(() => {
    for (let i = 0; i < 40; i++) {
      a.record("r1", end(user(`m${i}-${"x".repeat(120)}`, i + 1)));
      if (i % 4 === 3) a.flushAll();
    }
    a.flushAll();
  });
  assert.equal(a.rooms.get("r1").fileCapped, true);
  const file = path.join(dir, "r1.jsonl");
  const sizeBefore = fs.statSync(file).size;

  // Fresh store over the same directory: history comes back from disk.
  const b = new RoomStore(dir, { persist: true, prewarm: false, maxRoomFileBytes: 4096 });
  const snap = b.snapshot("r1", {});
  assert.ok(snap.items.length >= 5, `older history must load from disk (actual ${snap.items.length} entries)`);
  const texts = snap.items.map((json) => JSON.parse(json));
  assert.ok(texts.some((m) => JSON.stringify(m).includes("m0-")), "earliest persisted message is still present");

  // The next write re-latches the cap instead of growing or rotating the file.
  // (The write is deliberately larger than any headroom the cap can leave.)
  captureErrors(() => {
    b.record("r1", end(user(`one more-${"x".repeat(1500)}`)));
    b.flushAll();
  });
  assert.equal(b.rooms.get("r1").fileCapped, true, "first flush after restart re-latches cap based on file size");
  assert.equal(fs.statSync(file).size, sizeBefore, "file neither grows nor rotates; old data stays intact");
});
