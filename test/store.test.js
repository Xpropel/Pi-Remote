"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { temporaryDirectories } = require("./helpers/temp-dirs.js");
const path = require("node:path");
const { RoomStore, hashOf, cleanCid } = require("../relay/store.js");
const { Rooms } = require("../relay/rooms.js");

const LIMITS = { limit: 10000, maxBytes: 64 * 1024 * 1024 };

const tmpDir = temporaryDirectories("pi-remote-store-");
/** These tests assert transcript content on disk; persistence is off by default, so enable it explicitly here. */
function openStore(dir = tmpDir()) {
  return new RoomStore(dir, { persist: true });
}
const user = (text, ts = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const asst = (text, ts = 2) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: ts, stopReason: "stop" });
const end = (message) => ({ type: "message_end", message });
const toolEnd = (toolCallId, extra = {}) => ({
  type: "tool_execution_end",
  toolCallId,
  toolName: "bash",
  isError: true,
  exit_code: 2,
  wall_time_seconds: 1.5,
  termStatus: "timeout",
  ...extra,
});
const texts = (snap) => snap.items.map((s) => {
  const m = JSON.parse(s);
  return `${m.role}${m.remote ? "(remote)" : ""}:${m.content[0].text}`;
});

test("record assigns incrementing seq to persisted records and returns 0 for non-persisted events", () => {
  const s = openStore();
  assert.equal(s.record("r1", end(user("hi", 1))), 1);
  assert.equal(s.record("r1", end(asst("yo", 2))), 2);
  assert.equal(s.record("r1", { type: "message_update" }), 0);
  assert.equal(s.record("r1", end({ role: "system", content: "sys" })), 0);
  assert.equal(s.record("r1", { type: "remote_message", text: "x" }), 3);
});

test("snapshot: full carries rev/seq; matching since rev delivers only later records", () => {
  const s = openStore();
  s.record("r1", end(user("a", 1)));
  s.record("r1", end(asst("b", 2)));
  s.record("r1", end(user("c", 3)));
  const full = s.snapshot("r1", LIMITS);
  assert.equal(full.delta, false);
  assert.equal(full.seq, 3);
  assert.deepEqual(texts(full), ["user:a", "assistant:b", "user:c"]);

  const delta = s.snapshot("r1", { ...LIMITS, since: { rev: full.rev, seq: 1 } });
  assert.equal(delta.delta, true);
  assert.equal(delta.baseSeq, 1);
  assert.deepEqual(texts(delta), ["assistant:b", "user:c"]);

  const empty = s.snapshot("r1", { ...LIMITS, since: { rev: full.rev, seq: 3 } });
  assert.equal(empty.delta, true);
  assert.equal(empty.items.length, 0);

  const stale = s.snapshot("r1", { ...LIMITS, since: { rev: "other", seq: 1 } });
  assert.equal(stale.delta, false, "mismatched rev must fall back to full snapshot");
  const ahead = s.snapshot("r1", { ...LIMITS, since: { rev: full.rev, seq: 99 } });
  assert.equal(ahead.delta, false, "seq ahead of store must fall back to full snapshot");
});

test("rev and seq persist: delta reconnect still hits after reopening store", () => {
  const dir = tmpDir();
  const a = openStore(dir);
  a.record("r1", end(user("a", 1)));
  a.record("r1", end(asst("b", 2)));
  a.flushAll();
  const before = a.info("r1");

  const b = openStore(dir);
  const after = b.info("r1");
  assert.equal(after.rev, before.rev);
  assert.equal(after.seq, 2);
  assert.equal(after.msgCount, 2);
  assert.equal(after.lastHash, hashOf(asst("b", 2)));
  const delta = b.snapshot("r1", { ...LIMITS, since: { rev: before.rev, seq: 1 } });
  assert.equal(delta.delta, true);
  assert.deepEqual(texts(delta), ["assistant:b"]);
});

test("message_end image entryId/blockIndex are persisted verbatim and preserved after snapshot and reopen", () => {
  const dir = tmpDir();
  const message = {
    role: "user",
    content: [
      { type: "text", text: "See image" },
      { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 3, entryId: "e1", blockIndex: 1 },
    ],
    timestamp: 1,
  };
  const s = openStore(dir);
  s.record("r1", end(message));
  s.flushAll();
  const one = JSON.parse(s.snapshot("r1", LIMITS).items[0]);
  assert.deepEqual([one.content[1].entryId, one.content[1].blockIndex], ["e1", 1], "snapshot preserves image address");
  const again = JSON.parse(openStore(dir).snapshot("r1", LIMITS).items[0]);
  assert.deepEqual([again.content[1].entryId, again.content[1].blockIndex], ["e1", 1], "replay after reopen preserves image address");
  assert.equal(again.content[1].data, "", "raw image data must not be restored into history");
});

test("reset rotates rev and resets seq to 0; old disk records do not resurrect after reopen", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", end(user("old", 1)));
  s.flushAll();
  const rev = s.info("r1").rev;
  s.reset("r1");
  const info = s.info("r1");
  assert.notEqual(info.rev, rev);
  assert.equal(info.seq, 0);
  assert.equal(info.msgCount, 0);
  s.record("r1", end(user("new", 2)));
  s.flushAll();
  assert.deepEqual(texts(openStore(dir).snapshot("r1", LIMITS)), ["user:new"]);
});

test("remote echo is superseded by matching user message; failed echo is dropped from replay (persists across reopen)", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", { type: "remote_message", text: "hello" });
  s.record("r1", end(user("hello", 5)));
  s.record("r1", { type: "remote_message", text: "lost" });
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:hello", "user(remote):lost"]);
  assert.equal(s.markRemoteFailed("r1", "lost"), true);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:hello"]);
  s.flushAll();
  assert.deepEqual(texts(openStore(dir).snapshot("r1", LIMITS)), ["user:hello"]);
});

test("seedOrMerge: seeds empty store; appends continuation; resets and reseeds on head anchor mismatch", () => {
  const s = openStore();
  const u1 = user("u1", 1), a1 = asst("a1", 2), u2 = user("u2", 3);
  assert.equal(s.seedOrMerge("r1", [u1, a1]).seeded, 2);
  const merged = s.seedOrMerge("r1", [u1, a1, u2]);
  assert.equal(merged.merged, 1);
  assert.equal(merged.baseSeq, 2);
  assert.equal(merged.items.length, 1);
  const rev = s.info("r1").rev;
  const other = s.seedOrMerge("r1", [user("x", 9), asst("y", 10)]);
  assert.equal(other.reset, true);
  assert.notEqual(s.info("r1").rev, rev);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:x", "assistant:y"]);
});

test("appendMessages: appends only when anchor matches; skips live messages already recorded by hash", () => {
  const s = openStore();
  const u1 = user("u1", 1), a1 = asst("a1", 2), u2 = user("u2", 3), a2 = asst("a2", 4), u3 = user("u3", 5);
  s.seedOrMerge("r1", [u1, a1]);
  assert.equal(s.appendMessages("r1", { rev: s.info("r1").rev, count: 2, hash: "nope" }, [u2]).ok, false);
  assert.equal(s.appendMessages("r1", { rev: s.info("r1").rev, count: 3, hash: hashOf(a1) }, [u2]).ok, false, "count exceeds stored messages");
  const ok = s.appendMessages("r1", { rev: s.info("r1").rev, count: 2, hash: hashOf(a1) }, [u2]);
  assert.equal(ok.ok, true);
  assert.equal(ok.merged, 1);
  // a2 arrived live after the extension queried count=3: uploaded [a2, u3] skips existing a2 and appends only u3
  s.record("r1", end(a2));
  const stale = s.appendMessages("r1", { rev: "different", count: 3, hash: hashOf(u2) }, [a2, u3]);
  assert.deepEqual(stale, { ok: false, reason: "history_conflict" });
  const wrongBase = s.appendMessages("r1", { rev: s.info("r1").rev, count: 3, hash: hashOf(u1) }, [a2, u3]);
  assert.equal(wrongBase.ok, false, "the overlapping records do not prove the previous boundary");
  const overlap = s.appendMessages("r1", { rev: s.info("r1").rev, count: 3, hash: hashOf(u2) }, [a2, u3]);
  assert.equal(overlap.ok, true);
  assert.equal(overlap.merged, 1);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:u1", "assistant:a1", "user:u2", "assistant:a2", "user:u3"]);
});

test("truncated snapshot aligns by tail window: duplicate custom content does not skip intermediate messages", () => {
  const s = openStore();
  const bash = (ts) => ({ role: "custom", customType: "remote-bash", content: "Ran `ls`", timestamp: ts });
  const head = user("u", 1);
  const first = bash(2);
  const mid = asst("between", 3);
  const second = bash(4);
  const after = user("after", 5);
  assert.equal(hashOf(first), hashOf(second), "custom hash with same content ignores timestamp");
  s.seedOrMerge("r1", [head, first]);
  const r = s.seedOrMerge("r1", [head, first, mid, second, after], { truncated: true });
  assert.equal(r.reset, false);
  assert.equal(r.merged, 3);
  assert.deepEqual(
    s.snapshot("r1", LIMITS).items.map((x) => JSON.parse(x).role),
    ["user", "custom", "assistant", "custom", "user"],
  );
});

test("remote echo with cid: snapshot preserves cid; failure drops only matching cid (persists across reopen)", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", { type: "remote_message", text: "continue", at: 1, cid: "c-1" });
  s.record("r1", { type: "remote_message", text: "continue", at: 2, cid: "c-2" });
  const cids = (snap) => snap.items.map((x) => JSON.parse(x)).filter((m) => m.remote).map((m) => m.cid);
  assert.deepEqual(cids(s.snapshot("r1", LIMITS)), ["c-1", "c-2"]);
  assert.equal(s.markRemoteFailed("r1", "continue", "c-1"), true, "drops the earlier message matching cid, not the latest");
  assert.deepEqual(cids(s.snapshot("r1", LIMITS)), ["c-2"]);
  assert.equal(s.markRemoteFailed("r1", "continue", "c-9"), false, "mismatched cid drops nothing");
  assert.deepEqual(cids(s.snapshot("r1", LIMITS)), ["c-2"]);
  s.flushAll();
  assert.deepEqual(cids(openStore(dir).snapshot("r1", LIMITS)), ["c-2"], "both cid and drop record persist on disk");
});

test("an explicit match survives a missing drop line and old unkeyed records still settle", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", { type: "remote_message", text: "ok", at: 1, cid: "a" });
  s.record("r1", { type: "remote_message", text: "ok", at: 2, cid: "b" });
  s.record("r1", { ...end(user("ok", 3)), cid: "a" });
  const remotes = (snap) => snap.items.map((x) => JSON.parse(x)).filter((m) => m.remote).map((m) => m.cid);
  assert.deepEqual(remotes(s.snapshot("r1", LIMITS)), ["b"], "earlier a entered pi while queued b stays");
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const noDrops = fs.readFileSync(file, "utf8").split("\n").filter((line) => line && !line.includes('"k":"drop"'));
  fs.writeFileSync(file, noDrops.join("\n") + "\n");
  assert.deepEqual(remotes(openStore(dir).snapshot("r1", LIMITS)), ["b"]);

  const s2 = openStore();
  s2.record("r2", { type: "remote_message", text: "x", at: 1 });
  s2.record("r2", { type: "remote_message", text: "x", at: 2 });
  assert.equal(s2.markRemoteFailed("r2", "x"), true);
  assert.deepEqual(s2.snapshot("r2", LIMITS).items.map((j) => JSON.parse(j).timestamp), [1], "legacy failure without cid drops latest");
});

test("cleanCid matches protocol cidMax: charset [A-Za-z0-9_-], max length cidMax", () => {
  const { cidMax } = require("../relay/protocol.json").limits;
  assert.equal(cleanCid("a".repeat(cidMax)), "a".repeat(cidMax));
  assert.equal(cleanCid("a".repeat(cidMax + 1)), null);
  assert.equal(cleanCid("abc_DEF-123"), "abc_DEF-123");
  for (const bad of ["", "a b", "a/b", "\u4e2d\u6587", 12, null, undefined]) assert.equal(cleanCid(bad), null, String(bad));
});

test("remote echo separated past old 200-item window is still superseded by matching user message after reopen", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", { type: "remote_message", text: "late", at: 1 });
  for (let i = 0; i < 250; i++) s.record("r1", end(asst("x" + i, 1000 + i)));
  s.record("r1", end(user("late", 9000)));
  const remoteCount = (snap) => snap.items.map((x) => JSON.parse(x)).filter((m) => m.remote).length;
  assert.equal(remoteCount(s.snapshot("r1", LIMITS)), 0);
  s.flushAll();
  assert.equal(remoteCount(openStore(dir).snapshot("r1", LIMITS)), 0);
});

test("user message with image hint supersedes remote echo; longer plain text does not", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  const hinted = "ok\n\n[Image: original 10x10, displayed at 5x5.]";
  s.record("r1", { type: "remote_message", text: "ok", at: 1 });
  s.record("r1", end(user("ok, I will handle it", 2)));
  assert.equal(texts(s.snapshot("r1", LIMITS)).some((t) => t.includes("(remote)")), true, "longer plain text must not supersede");
  s.record("r1", end(user(hinted, 3)));
  assert.equal(texts(s.snapshot("r1", LIMITS)).some((t) => t.includes("(remote)")), false);
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const kept = fs.readFileSync(file, "utf8").split("\n").filter((line) => line && !line.includes('"k":"drop"'));
  fs.writeFileSync(file, kept.join("\n") + "\n");
  assert.equal(texts(openStore(dir).snapshot("r1", LIMITS)).some((t) => t.includes("(remote)")), false, "reopening without drop lines must still recognize image hint");
});

test("appendMessages verifies full tail-window overlap, not just the last hash", () => {
  const s = openStore();
  const u1 = user("u1", 1);
  const c1 = { role: "custom", customType: "remote-bash", content: [{ type: "text", text: "Ran `ls`" }], timestamp: 2 };
  const u2 = user("u2", 3);
  const cWrong = { role: "custom", customType: "remote-bash", content: [{ type: "text", text: "Ran `pwd`" }], timestamp: 4 };
  const u3 = user("u3", 5);
  s.seedOrMerge("r1", [u1, c1, u2]);
  const bad = s.appendMessages("r1", { rev: s.info("r1").rev, count: 1, hash: hashOf(u1) }, [cWrong, u2, u3]);
  assert.equal(bad.ok, false);
  const good = s.appendMessages("r1", { rev: s.info("r1").rev, count: 1, hash: hashOf(u1) }, [c1, u2, u3]);
  assert.equal(good.ok, true);
  assert.equal(good.merged, 1);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:u1", "custom:Ran `ls`", "user:u2", "user:u3"]);
});

test("tailHashes returns recent message hashes and skips remote echoes", () => {
  const s = openStore();
  const u1 = user("u1", 1);
  const a1 = asst("a1", 2);
  s.record("r1", end(u1));
  s.record("r1", { type: "remote_message", text: "x", at: 3 });
  s.record("r1", end(a1));
  assert.deepEqual(s.tailHashes("r1"), [hashOf(u1), hashOf(a1)]);
  assert.deepEqual(s.tailHashes("missing"), []);
});

test("does not write transcripts to disk by default; still readable from memory in-process", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir);
  assert.equal(s.record("r1", end(user("hi", 1))), 1);
  assert.equal(fs.existsSync(path.join(dir, "r1.jsonl")), false);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:hi"]);
  assert.equal(new RoomStore(dir).snapshot("r1", LIMITS), null);
});

test("hashOf: custom/summary messages ignore timestamp; user/assistant depend on it", () => {
  const c = (ts) => ({ role: "custom", customType: "x", content: "abc", timestamp: ts });
  assert.equal(hashOf(c(1)), hashOf(c(2)));
  const cs = (ts) => ({ role: "compactionSummary", summary: "S", timestamp: ts });
  assert.equal(hashOf(cs(1)), hashOf(cs(2)));
  assert.notEqual(hashOf(cs(1)), hashOf({ role: "compactionSummary", summary: "T", timestamp: 1 }));
  assert.notEqual(hashOf(user("a", 1)), hashOf(user("a", 2)));
  const long = "x".repeat(5000);
  assert.equal(hashOf(user(long, 1)), hashOf(user(long + "tail", 1)), "hashes only the first 2048 chars");
});

// ---------- Default persist=false (production does not persist transcripts by default) ----------

test("persist=false: record/snapshot/seedOrMerge stay in memory only; data dir stays empty after flush", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, { persist: false });
  assert.equal(s.record("r1", end(user("a", 1))), 1);
  assert.equal(s.record("r1", end(asst("b", 2))), 2);
  s.record("r1", { type: "remote_message", text: "remote" });
  s.seedOrMerge("r2", [user("x", 1), asst("y", 2)]);
  s.flushAll();
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:a", "assistant:b", "user(remote):remote"]);
  assert.deepEqual(texts(s.snapshot("r2", LIMITS)), ["user:x", "assistant:y"]);
  assert.equal(s.exists("r1"), true, "exists while present in memory");
  assert.deepEqual(fs.readdirSync(dir), [], "non-persistent mode must not create any files in data dir");
});

test("persist=false: legacy disk transcript is not loaded, room ceases to exist after drop, and reset truncates old file", () => {
  const dir = tmpDir();
  const old = openStore(dir);
  old.record("r1", end(user("old body", 1)));
  old.flushAll();
  const file = path.join(dir, "r1.jsonl");
  assert.ok(fs.statSync(file).size > 0);

  const s = new RoomStore(dir, { persist: false });
  assert.equal(s.exists("r1"), false, "disk-only file does not exist in non-persistent mode (avoids phantom rooms)");
  assert.equal(s.snapshot("r1", LIMITS), null, "must not load old disk transcript");
  s.record("r1", end(user("new", 2)));
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:new"]);
  s.reset("r1");
  assert.equal(fs.statSync(file).size, 0, "reset must truncate old file so enabling persistence later cannot resurrect old branch");
  s.drop("r1");
  assert.equal(s.exists("r1"), false, "no longer exists after dropping from memory");
});

test("flushAll fsyncs data and directory entry after append: acknowledged tail reaches stable storage on shutdown", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, { persist: true, prewarm: false });
  s.record("r1", end(user("durable", 1)));
  s.record("r1", { type: "remote_message", text: "echo", at: 2 });
  const orig = fs.fsyncSync;
  const seen = [];
  fs.fsyncSync = function (fd) {
    // fsync must happen after append: both records should already be visible in the file
    const text = fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8");
    seen.push({ dir: fs.fstatSync(fd).isDirectory(), appended: text.includes('"durable"') && text.includes("echo") });
    return orig.call(fs, fd);
  };
  try {
    s.flushAll();
  } finally {
    fs.fsyncSync = orig;
  }
  assert.deepEqual(seen[0], { dir: false, appended: true }, "flushAll must fsync appended data first");
  assert.ok(seen.every((c) => c.appended), "every fsync must see appended records on disk");
  if (process.platform !== "win32") {
    assert.ok(seen.some((c) => c.dir), "new room file creation must fsync data dir (directory entry)");
  }
  assert.deepEqual(texts(openStore(dir).snapshot("r1", LIMITS)), ["user:durable", "user(remote):echo"]);
});

test("fsync failure only warns: appended records are not duplicated and buffer does not retry forever", () => {
  const dir = tmpDir();
  const s = openStore(dir);
  s.record("r1", end(user("once", 1)));
  // Write a checkpoint first: on fsync failure neither messages nor the checkpoint pointer may be rewritten/advanced
  assert.equal(s._writeCheckpoint(s.rooms.get("r1")), true);
  const orig = fs.fsyncSync;
  fs.fsyncSync = () => {
    throw new Error("EIO");
  };
  try {
    s.record("r1", end(user("after-ckpt", 2)));
    assert.doesNotThrow(() => s.flushAll(), "fsync failure must not abort shutdown");
    assert.doesNotThrow(() => s.flushAll(), "buffer is drained so retrying flush does not duplicate writes");
  } finally {
    fs.fsyncSync = orig;
  }
  const records = fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((rec) => rec.k !== "ckpt"); // ckpt lines are not messages and must not count against no-duplicate check
  assert.deepEqual(records.map((rec) => rec.k), ["meta", "msg", "msg"], "meta + two msgs, no duplicates");
  assert.deepEqual(records.filter((rec) => rec.k === "msg").map((rec) => rec.seq), [1, 2]);
});

test("toolmeta write flushes and fsyncs immediately; fsync failure does not duplicate writes", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, { persist: true, prewarm: false });
  s.record("r1", end(user("u1", 1)));
  s.flushAll();
  const file = path.join(dir, "r1.jsonl");
  const toolRows = () =>
    fs.readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((rec) => rec.k === "toolmeta");

  const orig = fs.fsyncSync;
  const seen = [];
  fs.fsyncSync = function (fd) {
    const text = fs.readFileSync(file, "utf8");
    seen.push({
      dir: fs.fstatSync(fd).isDirectory(),
      toolmeta: text.includes('"k":"toolmeta"') && text.includes('"call_9"'),
    });
    return orig.call(fs, fd);
  };
  try {
    assert.equal(s.record("r1", toolEnd("call_9", { isError: false, exit_code: 0 })), 0);
  } finally {
    fs.fsyncSync = orig;
  }
  const fileCalls = seen.filter((c) => !c.dir);
  assert.equal(fileCalls.length, 1, "toolmeta must flush immediately instead of waiting for 200ms timer");
  assert.equal(fileCalls[0].toolmeta, true, "toolmeta row must already be in file when fsync runs");
  assert.equal(toolRows().length, 1);

  // fsync failure: does not throw or duplicate; record stays in page cache and survives reopen
  fs.fsyncSync = () => {
    throw new Error("EIO");
  };
  try {
    assert.doesNotThrow(() => s.record("r1", toolEnd("call_10")), "fsync failure must not break tool end handling");
  } finally {
    fs.fsyncSync = orig;
  }
  s.flushAll();
  assert.deepEqual(toolRows().map((rec) => rec.toolCallId), ["call_9", "call_10"], "failed fsync must not rewrite/duplicate toolmeta");
  assert.deepEqual(openStore(dir).toolEnds("r1").map((m) => m.toolCallId), ["call_9", "call_10"]);
});

test("checkpoint pointer: temp file fsync -> rename -> dir fsync; pointer is invisible before rename", () => {
  const dir = tmpDir();
  const s = ckptStore(dir);
  s.record("r1", end(user("u1", 1)));
  s.flushAll();
  const ptrFile = path.join(dir, "r1.ckpt.json");
  const origFsync = fs.fsyncSync;
  const origRename = fs.renameSync;
  const events = [];
  fs.fsyncSync = function (fd) {
    events.push({ op: "fsync", dir: fs.fstatSync(fd).isDirectory(), ptr: fs.existsSync(ptrFile) });
    return origFsync.call(fs, fd);
  };
  fs.renameSync = function (from, to) {
    events.push({ op: "rename", ptrBefore: fs.existsSync(to) });
    return origRename.call(fs, from, to);
  };
  try {
    assert.equal(s._writeCheckpoint(s.rooms.get("r1")), true);
  } finally {
    fs.fsyncSync = origFsync;
    fs.renameSync = origRename;
  }
  const renameAt = events.findIndex((e) => e.op === "rename");
  assert.ok(renameAt > 0, "must write and fsync temp pointer file before rename");
  const before = events.slice(0, renameAt).filter((e) => e.op === "fsync");
  assert.ok(before.length >= 2, "must fsync both room ckpt row and temp pointer file before rename");
  assert.equal(before.at(-1).dir, false);
  assert.equal(before.at(-1).ptr, false, "pointer file must not be visible before rename");
  assert.equal(events[renameAt].ptrBefore, false);
  if (process.platform !== "win32") {
    assert.ok(events.slice(renameAt + 1).some((e) => e.op === "fsync" && e.dir), "must fsync directory entry after rename");
  }
  assert.deepEqual(texts(ckptStore(dir).snapshot("r1", LIMITS)), ["user:u1"]);
});

test("checkpoint pointer fsync failure: keeps old pointer, cleans temp file, and preserves full data on fallback", () => {
  const dir = tmpDir();
  const s = ckptStore(dir);
  s.record("r1", end(user("u1", 1)));
  s.record("r1", end(asst("a1", 2)));
  s.flushAll();
  forceCheckpoint(s);
  const ptrFile = path.join(dir, "r1.ckpt.json");
  const oldPtr = fs.readFileSync(ptrFile, "utf8");

  s.record("r1", end(user("u2", 3)));
  s.flushAll();
  const orig = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = function (fd) {
    calls += 1;
    if (calls === 2) throw new Error("EIO"); // 1 = ckpt row, 2 = temp pointer file
    return orig.call(fs, fd);
  };
  let ok;
  try {
    ok = s._writeCheckpoint(s.rooms.get("r1"));
  } finally {
    fs.fsyncSync = orig;
  }
  assert.equal(calls, 2);
  assert.equal(ok, false, "pointer fsync failure must not report checkpoint success");
  assert.equal(fs.readFileSync(ptrFile, "utf8"), oldPtr, "failure must keep old pointer intact");
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "temp pointer file must be cleaned up");
  const ckptRows = fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((rec) => rec.k === "ckpt");
  assert.equal(ckptRows.length, 2, "failed attempt ckpt row may remain in file, but pointer must not reference it");

  // Reopen: old pointer still targets previous checkpoint; trailing lines (including failed ckpt row) are skipped safely
  const resumed = ckptStore(dir);
  assert.deepEqual(texts(resumed.snapshot("r1", LIMITS)), ["user:u1", "assistant:a1", "user:u2"]);
  assert.equal(resumed.info("r1").seq, 3);
  assert.equal(resumed.info("r1").msgCount, 3);
  assert.equal(resumed.rooms.get("r1").ckpt.off, JSON.parse(oldPtr).off, "reopen must keep using old pointer instead of full scan");
});

// ---------- Checkpoints (avoid sync full scan on cold open of long rooms) ----------

const CKPT_OPTS = {
  persist: true,
  prewarm: false,
  ckptMinBytes: 1024 * 1024 * 1024, // default tests use forceCheckpoint to control exact write point
  ckptIntervalBytes: 1024 * 1024 * 1024,
};

function ckptStore(dir = tmpDir(), extra = {}) {
  return new RoomStore(dir, { ...CKPT_OPTS, ...extra });
}

function forceCheckpoint(s, id = "r1") {
  s.flushAll();
  const r = s.rooms.get(id);
  assert.ok(r, "room must already be in memory");
  assert.equal(s._writeCheckpoint(r), true, "forced checkpoint write failed");
  return JSON.parse(fs.readFileSync(path.join(s.dir, `${id}.ckpt.json`), "utf8"));
}

function readPointer(dir, id = "r1") {
  return JSON.parse(fs.readFileSync(path.join(dir, `${id}.ckpt.json`), "utf8"));
}

/** Append one valid ckpt line manually (with offset pointer + sha1) to construct boundary checkpoints without huge logs. */
function writeRawCheckpoint(dir, id, rec) {
  const file = path.join(dir, `${id}.jsonl`);
  const payload = JSON.stringify(rec);
  const line = payload + "\n";
  const off = fs.statSync(file).size;
  fs.appendFileSync(file, line);
  const sum = crypto.createHash("sha1").update(payload).digest("hex");
  fs.writeFileSync(
    path.join(dir, `${id}.ckpt.json`),
    JSON.stringify({ v: 2, room: id, rev: rec.rev, off, len: Buffer.byteLength(line), sum }),
  );
}

/** Copy room file without pointer so another store runs a real full scan as a consistency baseline. */
function copyJsonl(srcDir, id, dstDir = tmpDir()) {
  fs.mkdirSync(dstDir, { recursive: true });
  fs.copyFileSync(path.join(srcDir, `${id}.jsonl`), path.join(dstDir, `${id}.jsonl`));
  return dstDir;
}

function view(s, id = "r1") {
  const info = s.info(id);
  const r = s.rooms.get(id);
  return {
    info,
    snapshot: s.snapshot(id, LIMITS),
    delta: s.snapshot(id, { ...LIMITS, since: { rev: info.rev, seq: Math.max(0, info.seq - 3) } }),
    tail: s.tailHashes(id),
    pending: r ? r.pendingRemotes : null,
  };
}

/** 400 prefix messages + one pending remote + one failed echo (drop), write checkpoint, then append 3 tail items. */
function seedCheckpointRoom(dir, { count = 400 } = {}) {
  const s = ckptStore(dir);
  for (let i = 0; i < count; i++) {
    s.record("r1", end(i % 2 ? asst(`a${i}`, 100 + i) : user(`u${i}`, 100 + i)));
  }
  s.record("r1", { type: "remote_message", text: "pre-r", at: 1, cid: "c1" });
  s.record("r1", { type: "remote_message", text: "pre-drop", at: 3, cid: "cd" });
  assert.equal(s.markRemoteFailed("r1", "pre-drop", "cd"), true);
  s.flushAll();
  const ptr = forceCheckpoint(s);
  s.record("r1", end(user("tail-u", 900)));
  s.record("r1", { type: "remote_message", text: "tail-r", at: 2, cid: "c2" });
  s.record("r1", end(asst("tail-a", 901)));
  s.flushAll();
  return { s, ptr };
}

test("checkpoint: reading a small conversation preserves its file, age and directory", () => {
  const dir = tmpDir();
  const a = openStore(dir);
  a.record("r1", end(user("old", 1)));
  a.flushAll();
  assert.equal(fs.existsSync(path.join(dir, "r1.ckpt.json")), false, "small live files should not checkpoint every 200ms");

  // An optional restart index could otherwise be larger than this
  // entire conversation and make every read look like new activity.
  const file = path.join(dir, "r1.jsonl");
  const before = fs.readFileSync(file);
  const when = new Date(1750000000000);
  fs.utimesSync(file, when, when);
  const b = openStore(dir);
  assert.equal(b.info("r1").msgCount, 1);
  assert.equal(fs.statSync(file).mtimeMs, +when);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(dir), ["r1.jsonl"]);

  const c = openStore(dir);
  assert.deepEqual(texts(c.snapshot("r1", LIMITS)), ["user:old"]);
  assert.deepEqual(c.info("r1"), b.info("r1"));
});

test("checkpoint: a full synchronous scan still backfills a substantial transcript or an explicit low threshold", () => {
  for (const [bytes, options] of [[128 * 1024, {}], [16, { ckptMinBytes: 1 }]]) {
    const dir = tmpDir();
    const a = openStore(dir);
    const input = user("x".repeat(bytes));
    a.record("r1", end(input));
    a.flushAll();
    const b = new RoomStore(dir, { persist: true, prewarm: false, ...options });
    assert.equal(b.info("r1").msgCount, 1);
    assert.ok(readPointer(dir).off > 0);
    assert.deepEqual(openStore(dir).recent("r1").messages, [input]);
  }
});

test("checkpoint: restart reads only tail; info/snapshot/tailHashes/pendingRemotes match full scan", () => {
  const dir = tmpDir();
  const { s, ptr } = seedCheckpointRoom(dir);
  const live = view(s);

  // Pointerless copy: legacy path running a real full scan (ckpt row still exists and must be ignored)
  const full = ckptStore(copyJsonl(dir, "r1"));
  assert.deepEqual(view(full), live, "checkpoint recovery must match full scan exactly");

  // Record all readSync offsets on restart: must not touch bytes before checkpoint
  const reads = [];
  const orig = fs.readSync;
  fs.readSync = function (fd, buf, off, len, pos) {
    if (typeof pos === "number") reads.push({ pos, len });
    return orig.call(fs, fd, buf, off, len, pos);
  };
  let resumed;
  try {
    resumed = ckptStore(dir);
    assert.equal(resumed.info("r1").seq, live.info.seq);
    assert.equal(resumed.tailHashes("r1").length, 8);
  } finally {
    fs.readSync = orig;
  }
  const total = reads.reduce((n, r) => n + r.len, 0);
  assert.ok(reads.length > 0, "recovery path must read checkpoint line");
  assert.ok(Math.min(...reads.map((r) => r.pos)) >= ptr.off, "restart reads must not touch bytes before checkpoint");
  assert.ok(total < ptr.off, `tail-only read: read ${total} bytes, ${ptr.off} bytes before checkpoint`);

  assert.deepEqual(view(resumed), live, "recovered snapshot/delta/tailHashes/pending must match pre-restart");
  assert.deepEqual(resumed.info("r1"), live.info);
  assert.deepEqual(
    resumed.snapshot("r1", { ...LIMITS, since: { rev: live.info.rev, seq: 7 } }),
    s.snapshot("r1", { ...LIMITS, since: { rev: live.info.rev, seq: 7 } }),
    "disk backfill for since before checkpoint must have no gaps",
  );
});

test("checkpoint: empty file, corrupt lines, and unknown records fall back safely without ghost messages", () => {
  const dir = tmpDir();
  const file = path.join(dir, "r1.jsonl");
  fs.writeFileSync(file, "");
  // Stale pointer beyond EOF: must be rejected and deleted rather than treating empty file as corrupt
  fs.writeFileSync(
    path.join(dir, "r1.ckpt.json"),
    JSON.stringify({ v: 2, room: "r1", rev: "dead", off: 999, len: 5, sum: "0".repeat(40) }),
  );
  const s = ckptStore(dir);
  const info = s.info("r1");
  assert.equal(info.exists, true);
  assert.equal(info.seq, 0);
  assert.equal(info.msgCount, 0);
  assert.equal(typeof info.rev, "string");
  assert.deepEqual(s.snapshot("r1", LIMITS).items, []);
  assert.deepEqual(s.tailHashes("r1"), []);
  assert.equal(fs.existsSync(path.join(dir, "r1.ckpt.json")), false, "invalid pointer should be removed");

  assert.equal(s.record("r1", end(user("after-empty", 1))), 1);
  s.flushAll();
  assert.deepEqual(texts(ckptStore(dir).snapshot("r1", LIMITS)), ["user:after-empty"]);

  // Corrupt line + unknown record: both full scan and checkpoint tail scan must skip without aborting
  const dir2 = tmpDir();
  const { s: a } = seedCheckpointRoom(dir2, { count: 20 });
  fs.appendFileSync(
    path.join(dir2, "r1.jsonl"),
    'not json\n{"k":"msg","seq":"not-a-number"}\n{"k":"future","seq":9000,"x":1}\n',
  );
  const fullView = view(ckptStore(copyJsonl(dir2, "r1")));
  assert.deepEqual(view(ckptStore(dir2)), fullView, "corrupt/unknown lines match on both paths");
});

test("checkpoint: missing/corrupt/checksum-mismatched pointer falls back to full scan and repairs", () => {
  // Missing: ckpt line still exists, must rebuild via full scan
  {
    const dir = tmpDir();
    seedCheckpointRoom(dir);
    fs.unlinkSync(path.join(dir, "r1.ckpt.json"));
    assert.deepEqual(view(ckptStore(dir)), view(ckptStore(copyJsonl(dir, "r1"))));
    assert.ok(readPointer(dir).off > 0, "missing pointer must be backfilled after full scan");
  }

  // Truncated JSON
  {
    const dir = tmpDir();
    seedCheckpointRoom(dir);
    fs.writeFileSync(path.join(dir, "r1.ckpt.json"), "{");
    assert.deepEqual(view(ckptStore(dir)), view(ckptStore(copyJsonl(dir, "r1"))));
    assert.ok(readPointer(dir).off > 0, "corrupt pointer must be rewritten");
  }

  // Valid fields but checksum mismatch (file replaced/edited)
  {
    const dir = tmpDir();
    seedCheckpointRoom(dir);
    const ptr = readPointer(dir);
    fs.writeFileSync(path.join(dir, "r1.ckpt.json"), JSON.stringify({ ...ptr, sum: "f".repeat(40) }));
    assert.deepEqual(view(ckptStore(dir)), view(ckptStore(copyJsonl(dir, "r1"))));
    assert.ok(readPointer(dir).off > 0, "mismatched pointer must be rewritten");
  }
});

test("checkpoint: file truncation (tail or before checkpoint) and rotation fall back to full scan", () => {
  // Truncated into tail after checkpoint: pointer remains valid, repairs partial line and reads tail
  {
    const dir = tmpDir();
    const { ptr } = seedCheckpointRoom(dir);
    const file = path.join(dir, "r1.jsonl");
    const size = fs.statSync(file).size;
    const cut = ptr.off + ptr.len + Math.floor((size - ptr.off - ptr.len) / 2);
    fs.truncateSync(file, cut);
    const a = view(ckptStore(dir));
    const b = view(ckptStore(copyJsonl(dir, "r1")));
    assert.deepEqual(a, b);
  }

  // Truncated before checkpoint row: pointer invalid, full-scans truncated file
  {
    const dir = tmpDir();
    const { ptr } = seedCheckpointRoom(dir);
    const file = path.join(dir, "r1.jsonl");
    fs.truncateSync(file, Math.max(0, ptr.off - 5));
    const a = view(ckptStore(dir));
    const b = view(ckptStore(copyJsonl(dir, "r1")));
    assert.deepEqual(a, b);
    const repaired = readPointer(dir);
    assert.ok(repaired.off > 0 && repaired.off !== ptr.off, "stale pointer after truncation must be replaced");
  }

  // Rotation: same path replaced with a different file; old pointer must not resurrect old history
  {
    const dir = tmpDir();
    seedCheckpointRoom(dir);
    const otherDir = tmpDir();
    const other = ckptStore(otherDir);
    other.record("r1", end(user("rotated", 1)));
    other.record("r1", end(asst("new-era", 2)));
    other.flushAll();
    fs.copyFileSync(path.join(otherDir, "r1.jsonl"), path.join(dir, "r1.jsonl"));

    const s = ckptStore(dir, { ckptMinBytes: 1 }); // allow new checkpoint backfill after full scan
    assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:rotated", "assistant:new-era"]);
    const ptr2 = readPointer(dir);
    assert.ok(ptr2.off > 0);
    assert.deepEqual(texts(ckptStore(dir).snapshot("r1", LIMITS)), ["user:rotated", "assistant:new-era"]);
  }
});

test("checkpoint: superseded range above unpack limit fails validation and falls back to full scan", () => {
  const dir = tmpDir();
  const base = ckptStore(dir);
  base.record("r1", end(user("kept", 1)));
  base.flushAll();
  const kept = user("kept", 1);
  writeRawCheckpoint(dir, "r1", {
    k: "ckpt",
    v: 2,
    seq: 0,
    maxSeq: 2_000_000,
    rev: base.info("r1").rev,
    msgCount: 1,
    firstHash: hashOf(kept),
    lastHash: hashOf(kept),
    headTruncated: false,
    metaWritten: true,
    recent: [],
    pending: [],
    toolMetas: [],
    superseded: [[1, 1_000_001]], // exceeds unpack single-range limit
    at: 1,
  });

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  let s;
  try {
    s = ckptStore(dir);
    assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:kept"], "history must remain intact after full scan fallback");
  } finally {
    console.warn = origWarn;
  }
  assert.ok(
    warns.some((w) => w.includes("invalid or oversized superseded ranges")),
    "oversized range must fail explicitly and fall back instead of silently dropping part of superseded",
  );
  const ptr = readPointer(dir); // valid new checkpoint backfilled after full scan
  assert.ok(ptr.off > 0);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8").split("\n").filter(Boolean).at(-1));
  assert.deepEqual(rec.superseded, [], "new checkpoint must not retain oversized range");
});

test("checkpoint: reset/drop delete pointer; new messages after generation change do not expose old history", () => {
  const dir = tmpDir();
  const { s } = seedCheckpointRoom(dir);
  s.reset("r1");
  assert.equal(fs.existsSync(path.join(dir, "r1.ckpt.json")), false, "reset must delete checkpoint pointer");
  s.record("r1", end(user("new-era", 1)));
  s.flushAll();
  assert.deepEqual(texts(ckptStore(dir).snapshot("r1", LIMITS)), ["user:new-era"]);

  const { s: s2 } = seedCheckpointRoom(tmpDir());
  s2.drop("r1");
  assert.equal(fs.existsSync(path.join(s2.dir, "r1.ckpt.json")), false, "drop must delete checkpoint pointer");
});

test("checkpoint too large: skips retries/log spam for 60s cooldown, then resumes writing", () => {
  const dir = tmpDir();
  let now = 1_000_000;
  const s = new RoomStore(dir, {
    ...CKPT_OPTS,
    ckptPayloadMaxBytes: 512, // injectable limit for test speed; production default stays 16MB
    now: () => now,
  });
  s.record("r1", end(user("x".repeat(1200), 1)));
  s.flushAll();
  const r = s.rooms.get("r1");
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  const rejectWarns = () => warns.filter((w) => w.includes("checkpoint too large")).length;
  try {
    assert.equal(s._writeCheckpoint(r), false);
    assert.ok(r._ckptReject, "rejection must record timestamp and size");
    assert.equal(r._ckptReject.at, now);
    assert.ok(r._ckptReject.bytes > 512);
    assert.equal(rejectWarns(), 1);
    assert.equal(fs.existsSync(path.join(dir, "r1.ckpt.json")), false);

    // Busy room calls _maybeCheckpoint on every new message: cooldown must skip without re-serializing or spamming logs
    for (let i = 0; i < 5; i++) {
      now += 1000;
      s.record("r1", end(user(`small-${i}`, 10 + i)));
      assert.equal(s._maybeCheckpoint(r, { minBytes: 0 }), false);
    }
    assert.equal(rejectWarns(), 1, "must not spam a warning per message during cooldown");

    // Even if payload shrinks, cooldown still blocks writes by time, not size
    r.recent = [{ k: "msg", seq: r.seq, json: JSON.stringify(user("small-final", 99)) }];
    r.recentBytes = r.recent[0].json.length;
    assert.equal(s._writeCheckpoint(r), false);
    assert.equal(fs.existsSync(path.join(dir, "r1.ckpt.json")), false);

    now += 60 * 1000;
    assert.equal(s._maybeCheckpoint(r, { minBytes: 0 }), true, "should resume checkpointing after cooldown (even for same seq)");
    assert.equal(r._ckptReject, null);
    assert.ok(fs.existsSync(path.join(dir, "r1.ckpt.json")));
    assert.equal(rejectWarns(), 1, "resuming must not emit old warning again");
  } finally {
    console.warn = origWarn;
  }
});

test("ckpt row is transparent to legacy scanner: seq is numeric 0, unknown k, no m, not counted as corrupt or message", () => {
  const dir = tmpDir();
  seedCheckpointRoom(dir, { count: 20 });
  const file = path.join(dir, "r1.jsonl");
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const ckpt = lines.map((line) => JSON.parse(line)).find((rec) => rec.k === "ckpt");
  assert.ok(ckpt, "file must contain ckpt row");
  assert.equal(typeof ckpt.seq, "number");
  assert.equal(ckpt.seq, 0);
  assert.equal("m" in ckpt, false);

  // Mirror legacy _indexFile record branching: only missing numeric seq counts as corrupt; recognizes meta/drop/msg/remote
  let seq = 0;
  let msgCount = 0;
  let skipped = 0;
  let seenCkpt = 0;
  for (const line of lines) {
    const rec = JSON.parse(line);
    if (!rec || typeof rec.seq !== "number") { skipped++; continue; }
    if (rec.k === "ckpt") { seenCkpt++; continue; } // legacy fell through to no-op else branch
    if (rec.k === "meta" || rec.k === "drop") continue;
    if (rec.seq > seq) seq = rec.seq;
    if (rec.k === "msg" && rec.m && rec.m.role !== "system") msgCount++;
  }
  const info = ckptStore(dir).info("r1");
  assert.equal(seenCkpt, 1);
  assert.equal(skipped, 0, "legacy scanner must not count ckpt row as corrupt");
  assert.equal(seq, info.seq);
  assert.equal(msgCount, info.msgCount);
});

/* ---------------- ended-tool metadata (terminal capsule history rebuild) ---------------- */

test("toolmeta: end metadata persists separately without consuming seq or entering snapshot; tail-only recovery restores it", () => {
  const dir = tmpDir();
  const s = ckptStore(dir);
  s.record("r1", end(user("u1", 1)));
  const before = Date.now();
  assert.equal(s.record("r1", toolEnd("call_1")), 0, "metadata does not consume seq");
  assert.equal(s.info("r1").seq, 1);
  assert.equal(s.info("r1").msgCount, 1);
  const snap = s.snapshot("r1", LIMITS);
  assert.equal(snap.items.length, 1, "toolmeta must not appear in message snapshots");
  assert.equal(JSON.parse(snap.items[0]).role, "user");

  const first = s.toolEnds("r1");
  assert.equal(first.length, 1);
  assert.equal(first[0].toolCallId, "call_1");
  assert.equal(first[0].isError, true);
  assert.equal(first[0].exit_code, 2);
  assert.equal(first[0].wall_time_seconds, 1.5);
  assert.equal(first[0].termStatus, "timeout");
  assert.ok(first[0].endedAt >= before, "uses relay receipt time when endedAt is omitted");

  // Duplicate end is idempotent: no new entry, preserves first endedAt, missing fields do not erase existing ones
  const dup = s.recordToolEnd("r1", toolEnd("call_1"));
  assert.equal(dup.changed, false);
  assert.deepEqual(s.toolEnds("r1"), first);
  const older = s.recordToolEnd("r1", { type: "tool_execution_end", toolCallId: "call_1", exit_code: 9, endedAt: first[0].endedAt - 1000 });
  assert.equal(older.changed, true, "new fields can still be merged");
  const merged = s.toolEnds("r1")[0];
  assert.equal(merged.exit_code, 9);
  assert.equal(merged.endedAt, first[0].endedAt, "out-of-order older endedAt must not move end time earlier");
  assert.equal(merged.termStatus, "timeout", "missing field must not erase existing termStatus");

  // Second entry appended after checkpoint: tail-only recovery still returns both
  forceCheckpoint(s);
  s.record("r1", toolEnd("call_2", { isError: false, exit_code: 0, termStatus: undefined }));
  s.flushAll();

  const resumed = ckptStore(dir);
  assert.equal(resumed.info("r1").seq, 1, "metadata does not affect message seq");
  assert.deepEqual(resumed.toolEnds("r1").map((m) => m.toolCallId), ["call_1", "call_2"]);
  assert.equal(resumed.toolEnds("r1")[1].exit_code, 0);

  // Full scan must match checkpoint recovery
  const full = ckptStore(copyJsonl(dir, "r1"));
  assert.deepEqual(full.toolEnds("r1"), resumed.toolEnds("r1"));
});

test("toolmeta: per-room cap trims oldest without affecting message index; persists across reopen", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, { ...CKPT_OPTS, toolMetaMax: 2 });
  s.record("r1", end(user("u1", 1)));
  s.record("r1", toolEnd("call_1", { exit_code: 1 }));
  s.record("r1", toolEnd("call_2", { exit_code: 2 }));
  s.record("r1", toolEnd("call_3", { exit_code: 3 }));
  s.record("r1", end(asst("a1", 2)));
  assert.deepEqual(s.toolEnds("r1").map((m) => m.toolCallId), ["call_2", "call_3"], "drops oldest past cap");
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:u1", "assistant:a1"], "trimming must not affect messages/seq");
  assert.equal(s.info("r1").seq, 2);

  forceCheckpoint(s);
  s.flushAll();
  const resumed = new RoomStore(dir, { ...CKPT_OPTS, toolMetaMax: 2 });
  assert.deepEqual(resumed.toolEnds("r1").map((m) => m.toolCallId), ["call_2", "call_3"]);
  assert.deepEqual(texts(resumed.snapshot("r1", LIMITS)), ["user:u1", "assistant:a1"]);

  // Full scan also trims to cap (three rows remain on disk; oldest is dropped)
  const full = new RoomStore(copyJsonl(dir, "r1"), { ...CKPT_OPTS, toolMetaMax: 2 });
  assert.deepEqual(full.toolEnds("r1").map((m) => m.toolCallId), ["call_2", "call_3"]);
  assert.deepEqual(texts(full.snapshot("r1", LIMITS)), ["user:u1", "assistant:a1"]);
});

test("toolmeta: default cap is at least 2000 so long sessions do not evict early history like the old 200 cap", () => {
  const dir = tmpDir();
  const s = new RoomStore(dir, { ...CKPT_OPTS });
  assert.ok(s.toolMetaMax >= 2000, "default per-room cap is at least 2000");
  s.record("r1", end(user("u1", 1)));
  for (let i = 1; i <= 205; i += 1) s.recordToolEnd("r1", toolEnd(`call_${i}`, { exit_code: i, termStatus: undefined }));
  const live = s.toolEnds("r1");
  assert.equal(live.length, 205, "all 205 kept (old 200 cap would drop first 5)");
  assert.equal(live[0].toolCallId, "call_1");
  assert.equal(live.at(-1).toolCallId, "call_205");

  forceCheckpoint(s);
  s.flushAll();
  const ptr = readPointer(dir);
  assert.ok(ptr.len < 2 * 1024 * 1024, `checkpoint size stays bounded (${ptr.len} bytes)`);
  const resumed = new RoomStore(dir, { ...CKPT_OPTS });
  assert.equal(resumed.toolEnds("r1").length, 205, "checkpoint recovery retains all 205");
  assert.equal(resumed.toolEnds("r1")[0].toolCallId, "call_1");
  assert.deepEqual(texts(resumed.snapshot("r1", LIMITS)), ["user:u1"], "toolmeta does not consume seq");

  // Full scan matches checkpoint recovery
  const full = new RoomStore(copyJsonl(dir, "r1"), { ...CKPT_OPTS });
  assert.equal(full.toolEnds("r1").length, 205);
  assert.equal(full.toolEnds("r1")[0].toolCallId, "call_1");
});

test("toolmeta: v1 checkpoint upgrade falls back once to full scan and restores legacy metadata", () => {
  const dir = tmpDir();
  const id = "r1";
  const file = path.join(dir, `${id}.jsonl`);
  const m = user("old", 1);
  const meta = { toolCallId: "t-old", isError: true, exit_code: 124, wall_time_seconds: 30, termStatus: "timeout", endedAt: 12345 };
  const lines = [
    JSON.stringify({ k: "meta", seq: 0, rev: "oldrev" }),
    `{"k":"msg","seq":1,"m":${JSON.stringify(m)}}`,
    JSON.stringify({ k: "toolmeta", seq: 0, ...meta }),
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");
  const rec = {
    k: "ckpt",
    v: 1, // legacy checkpoint: unaware of toolMetas
    seq: 0,
    maxSeq: 1,
    rev: "oldrev",
    msgCount: 1,
    firstHash: hashOf(m),
    lastHash: hashOf(m),
    headTruncated: false,
    metaWritten: true,
    recent: [],
    pending: [],
    superseded: [],
    at: 1,
  };
  const payload = JSON.stringify(rec);
  fs.appendFileSync(file, payload + "\n");
  const off = fs.statSync(file).size - Buffer.byteLength(payload + "\n");
  fs.writeFileSync(
    path.join(dir, `${id}.ckpt.json`),
    JSON.stringify({ v: 1, room: id, rev: "oldrev", off, len: Buffer.byteLength(payload + "\n"), sum: crypto.createHash("sha1").update(payload).digest("hex") }),
  );

  const s = ckptStore(dir);
  assert.deepEqual(s.toolEnds(id), [meta], "v1 pointer invalid -> full scan loads toolmeta");
  assert.deepEqual(texts(s.snapshot(id, LIMITS)), ["user:old"]);
  const ptr = readPointer(dir, id);
  assert.equal(ptr.v, 2, "backfills v2 checkpoint after fallback");
  assert.ok(ptr.off > 0);
  assert.deepEqual(ckptStore(dir).toolEnds(id), [meta], "new checkpoint includes toolMetas for tail-only recovery");
});

test("toolmeta: corrupt metadata rows are skipped; invalid checkpoint toolMetas falls back to full scan", () => {
  const dir = tmpDir();
  const base = ckptStore(dir);
  base.record("r1", end(user("kept", 1)));
  base.record("r1", toolEnd("t-keep"));
  base.flushAll();
  fs.appendFileSync(path.join(dir, "r1.jsonl"), '{"k":"toolmeta","seq":0}\n{"k":"toolmeta","seq":0,"toolCallId":""}\n');
  assert.deepEqual(ckptStore(dir).toolEnds("r1").map((m) => m.toolCallId), ["t-keep"], "corrupt rows must not break index");

  // Manual v2 checkpoint with malformed toolMetas entry: must reject and full-scan valid metadata
  writeRawCheckpoint(dir, "r1", {
    k: "ckpt",
    v: 2,
    seq: 0,
    maxSeq: 2,
    rev: base.info("r1").rev,
    msgCount: 1,
    firstHash: hashOf(user("kept", 1)),
    lastHash: hashOf(user("kept", 1)),
    headTruncated: false,
    metaWritten: true,
    recent: [],
    pending: [],
    toolMetas: [{}],
    superseded: [],
    at: 1,
  });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  let s;
  let ends;
  try {
    s = ckptStore(dir);
    // Read API is synchronous: first room access loads checkpoint/full scan, so warning occurs here
    ends = s.toolEnds("r1");
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warns.some((w) => w.includes("invalid toolMetas entry")), "corrupt checkpoint must explicitly fall back");
  assert.deepEqual(ends.map((m) => m.toolCallId), ["t-keep"]);
  assert.deepEqual(texts(s.snapshot("r1", LIMITS)), ["user:kept"]);
});

test("toolmeta: reset clears generation; persist=false keeps entries in memory only", () => {
  const dir = tmpDir();
  const s = ckptStore(dir);
  s.record("r1", toolEnd("call_1"));
  assert.equal(s.toolEnds("r1").length, 1);
  s.reset("r1");
  assert.deepEqual(s.toolEnds("r1"), [], "old end metadata must not resurrect after reset");

  const memDir = tmpDir();
  const mem = new RoomStore(memDir, { persist: false });
  mem.record("r1", toolEnd("call_mem"));
  assert.deepEqual(mem.toolEnds("r1").map((m) => m.toolCallId), ["call_mem"]);
  assert.equal(fs.existsSync(path.join(memDir, "r1.jsonl")), false, "persist=false writes nothing to disk");
});

function writeBigRoom(dir, count, id = "big") {  const file = path.join(dir, `${id}.jsonl`);
  const fd = fs.openSync(file, "w");
  try {
    fs.writeSync(fd, JSON.stringify({ k: "meta", seq: 0, rev: "rev-big" }) + "\n");
    const text = "z".repeat(400);
    let batch = [];
    for (let i = 1; i <= count; i++) {
      const m = { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: `${text}${i}` }], timestamp: i };
      batch.push(`{"k":"msg","seq":${i},"m":${JSON.stringify(m)}}`);
      if (batch.length >= 2000) {
        fs.writeSync(fd, batch.join("\n") + "\n");
        batch = [];
      }
    }
    if (batch.length) fs.writeSync(fd, batch.join("\n") + "\n");
  } finally {
    fs.closeSync(fd);
  }
  return fs.statSync(file).size;
}

test("prewarm index: caps to the N most recently active rooms; others scan synchronously on first open", async () => {
  const dir = tmpDir();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [i, id] of ["a", "b", "c"].entries()) {
    writeBigRoom(dir, 800, id);
    const t = nowSec - (3 - i) * 10; // a oldest, c newest
    fs.utimesSync(path.join(dir, `${id}.jsonl`), t, t);
  }
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: true,
    prewarmMinBytes: 1,
    prewarmMaxRooms: 2,
    prewarmTtlMs: 60_000,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  await s.prewarmReady();
  assert.deepEqual([...s._prewarmed.keys()], ["c", "b"], "prewarms only the two newest rooms by mtime");
  assert.equal(s.info("a").seq, 800, "unwarmed room past cap still scans synchronously on first open");
  assert.equal(s.info("b").seq, 800);
  assert.equal(s.info("c").seq, 800);
});

test("prewarm index: drops unused entry on TTL expiry and falls back to sync scan on first open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tmpDir();
  writeBigRoom(dir, 800, "big");
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: true,
    prewarmMinBytes: 1,
    prewarmMaxRooms: 8,
    prewarmTtlMs: 25,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  await s.prewarmReady();
  assert.equal(s._prewarmed.size, 1);
  t.mock.timers.tick(30);
  assert.equal(s._prewarmed.size, 0, "releases entry if not opened before TTL");
  assert.equal(s.info("big").seq, 800, "falls back to sync scan after eviction");
});

test("checkpoint: constructor prewarms large file asynchronously without blocking event loop; restart reads tail only", { timeout: 120000 }, async () => {
  const dir = tmpDir();
  const count = 20000;
  const size = writeBigRoom(dir, count);
  assert.ok(size > 5 * 1024 * 1024, "test file must exceed 5MB");
  const opts = {
    persist: true,
    prewarmMinBytes: 1024 * 1024,
    ckptMinBytes: 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024,
  };

  // 5ms heartbeat: sync full scan stalls it; chunked prewarm keeps it firing
  let ticks = 0;
  let maxGap = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap > maxGap) maxGap = gap;
    ticks++;
  }, 5);
  const t0 = Date.now();
  const s = new RoomStore(dir, opts);
  await s.prewarmReady();
  const prewarmMs = Date.now() - t0;
  clearInterval(timer);

  assert.ok(ticks >= 3, `event loop should tick during prewarm (ticks=${ticks})`);
  assert.ok(maxGap < 250, `single prewarm chunk must not block event loop (maxGap=${maxGap}ms)`);

  // First open after prewarm must do zero disk reads
  const orig = fs.readSync;
  let info;
  let tail;
  try {
    fs.readSync = () => {
      throw new Error("first open after prewarm must not read from disk");
    };
    info = s.info("big");
    tail = s.tailHashes("big");
  } finally {
    fs.readSync = orig;
  }
  assert.equal(info.seq, count);
  assert.equal(info.msgCount, count);
  assert.equal(tail.length, 8);
  const ptr = readPointer(dir, "big");
  assert.ok(ptr.off > 0, "should backfill checkpoint after prewarm");

  // Reopen again: read only checkpoint row + tail; never touch sealed segments or bytes before checkpoint
  const sealedBytes = fs.readdirSync(dir)
    .filter((n) => /^big\.\d{4}\.jsonl$/.test(n))
    .reduce((n, name) => n + fs.statSync(path.join(dir, name)).size, 0);
  const ckptLocalOff = ptr.off - sealedBytes;
  const fdPaths = new Map();
  const origOpen = fs.openSync;
  fs.openSync = function (p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    fdPaths.set(fd, String(p));
    return fd;
  };
  const reads = [];
  fs.readSync = function (fd, buf, off, len, pos) {
    if (typeof pos === "number") reads.push({ pos, len, file: fdPaths.get(fd) || "" });
    return orig.call(fs, fd, buf, off, len, pos);
  };
  let s2;
  let info2;
  let tail2;
  const reopenStart = Date.now();
  try {
    s2 = new RoomStore(dir, opts);
    info2 = s2.info("big");
    tail2 = s2.tailHashes("big");
  } finally {
    fs.readSync = orig;
    fs.openSync = origOpen;
  }
  const reopenMs = Date.now() - reopenStart;
  const totalBytes = reads.reduce((n, r) => n + r.len, 0);
  assert.equal(info2.seq, count);
  assert.equal(info2.msgCount, count);
  assert.deepEqual(tail2, tail);
  assert.ok(!reads.some((r) => /\.\d{4}\.jsonl$/.test(r.file)), "reopen must not read sealed segments");
  const activeReads = reads.filter((r) => r.file.endsWith("big.jsonl"));
  assert.ok(activeReads.length && Math.min(...activeReads.map((r) => r.pos)) >= ckptLocalOff, "reopen must not read before checkpoint");
  assert.ok(totalBytes < size / 2, `reopen reads tail only (read ${totalBytes}/${size} bytes)`);
  assert.ok(reopenMs < 500, `reopen must not block for long (${reopenMs}ms)`);

  // Large files with a valid checkpoint and small files skip prewarm
  const s3 = new RoomStore(dir, opts);
  await s3.prewarmReady();
  assert.equal(s3._prewarmed.size, 0, "checkpointed large file must not prewarm again");
  const smallDir = tmpDir();
  const small = ckptStore(smallDir);
  small.record("s1", end(user("small", 1)));
  small.flushAll();
  const s4 = new RoomStore(smallDir, { ...opts, prewarm: true });
  await s4.prewarmReady();
  assert.equal(s4._prewarmed.size, 0, "small file must not prewarm");

  console.log(
    `[perf] size=${(size / 1048576).toFixed(1)}MB prewarm=${prewarmMs}ms ticks=${ticks} maxGap=${maxGap}ms ` +
      `reopen=${reopenMs}ms read=${totalBytes}B (${((totalBytes / size) * 100).toFixed(2)}%)`,
  );
});

// ---------- Room table deletion paths (evictIdle / retention cleanup) ----------

test("rooms: evictIdle and retention map.delete both clear resend/snapshot timers like close", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rooms = new Rooms({ roomIdleEvictMs: 1000, snapshotCacheTtlMs: 1000 });
  function makeRoom(id, { online = false, fired }) {
    const room = rooms.get(id);
    room.lastActivity = 0;
    room.online = online;
    room.resendTimer = setTimeout(() => { fired.resend++; }, 500);
    room.resendTimer.unref();
    room.resendWaiters = [{ ws: id }];
    room.snap = {
      at: 0,
      body: `snapshot-${id}`,
      timer: setTimeout(() => { fired.snap++; }, 500),
    };
    room.snap.timer.unref();
    return room;
  }

  const firedA = { resend: 0, snap: 0 };
  const firedB = { resend: 0, snap: 0 };
  const a = makeRoom("a", { fired: firedA });
  const b = makeRoom("b", { online: true, fired: firedB });

  assert.equal(rooms.evictIdle(), 1, "evicts only offline room a with no viewers");
  assert.equal(rooms.peek("a"), null);
  assert.equal(a.resendTimer, null);
  assert.deepEqual(a.resendWaiters, []);
  assert.equal(a.snap, null);

  // Retention cleanup in server.js calls rooms.map.delete(id) directly: must run the same cleanup
  rooms.map.delete("b");
  assert.equal(rooms.peek("b"), null);
  assert.equal(b.resendTimer, null);
  assert.deepEqual(b.resendWaiters, []);
  assert.equal(b.snap, null);

  t.mock.timers.tick(5_000);
  assert.deepEqual(firedA, { resend: 0, snap: 0 }, "no dangling timer callbacks after evictIdle");
  assert.deepEqual(firedB, { resend: 0, snap: 0 }, "no dangling timer callbacks after retention delete");
});

/* ---------------- R-4: slow cold open (async chunked indexing) ---------------- */

test("R-4: cold opening >=16MB file uses async path (no sync scan) and yields complete snapshot", { timeout: 120000 }, async () => {
  const dir = tmpDir();
  const count = 40000;
  const size = writeBigRoom(dir, count);
  assert.ok(size >= 16 * 1024 * 1024, `test file must be >=16MB (actual ${Math.round(size / 1048576)}MB)`);
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: false,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  let syncCalls = 0;
  const origScan = s._scanChunksSync;
  s._scanChunksSync = (...args) => { syncCalls++; return origScan(...args); };

  // 50ms heartbeat probe: sync scan of ~18MB stalls hundreds of ms; async chunking keeps close to cadence
  let maxGap = 0;
  let last = Date.now();
  const probe = setInterval(() => {
    const now = Date.now();
    if (now - last > maxGap) maxGap = now - last;
    last = now;
  }, 50);

  const info0 = s.info("big"); // trigger first open
  assert.equal(s.indexing("big"), true, "large file first open must enter async indexing");
  assert.equal(info0.indexing, true);
  assert.equal(info0.rev, null, "must not expose rev anchor before indexing finishes");
  assert.equal(info0.seq, 0, "must not expose seq anchor before indexing finishes");
  const snap0 = s.snapshot("big", LIMITS);
  assert.equal(snap0.truncated, true, "snapshot must report truncated while indexing (empty placeholder is not full history)");
  assert.equal(snap0.delta, false, "must never deliver delta while indexing");
  assert.equal(syncCalls, 0, "must not run sync scan on open");

  await s.whenIndexed("big");
  clearInterval(probe);
  assert.equal(s.indexing("big"), false);
  assert.equal(syncCalls, 0, "large file path must never call _scanChunksSync");
  assert.ok(maxGap < 250, `50ms probe max gap during async indexing must be <250ms (actual ${maxGap}ms)`);

  const info = s.info("big");
  assert.equal(info.rev, "rev-big");
  assert.equal(info.seq, count);
  assert.equal(info.msgCount, count);
  assert.equal(info.indexFailed, false);
  const snap = s.snapshot("big", { limit: 100000, maxBytes: 64 * 1024 * 1024 });
  assert.equal(snap.truncated, false);
  assert.equal(snap.seq, count);
  assert.equal(snap.items.length, count, "full snapshot count after indexing must match file");
  assert.equal(JSON.parse(snap.items[0]).content[0].text, "z".repeat(400) + "1");
  assert.ok(JSON.parse(snap.items[snap.items.length - 1]).content[0].text.endsWith(String(count)));
});

test("R-4: concurrent writes during async indexing queue and replay in order without loss", { timeout: 60000 }, async () => {
  const dir = tmpDir();
  const count = 5000; // ~2.3MB: uses small injected threshold to exercise async path
  writeBigRoom(dir, count);
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: false,
    syncScanMaxBytes: 64 * 1024,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  assert.equal(s.info("big").indexing, true, "first open enters async indexing");
  // All writes below happen while indexing is in flight (synchronous turn, job cannot settle yet)
  assert.equal(s.record("big", end(user("live-1", 90001))), 0, "record returns 0 while indexing; seq assigned after replay");
  s.record("big", end(asst("live-2", 90002)));
  s.record("big", { type: "remote_message", text: "live-remote", cid: "cidlive1" });
  s.record("big", { type: "remote_message", text: "will-fail", cid: "cidfail1" });
  s.record("big", { type: "remote_message_failed", text: "will-fail", cid: "cidfail1" });
  s.record("big", toolEnd("call_live"));
  await s.whenIndexed("big");

  const info = s.info("big");
  // File count + live-1 + live-2 + two remotes = count+4 seqs (failed echo takes seq but is not delivered)
  assert.equal(info.seq, count + 4);
  assert.equal(info.msgCount, count + 2, "msgCount counts only msg (not remote)");
  const snap = s.snapshot("big", { limit: 100000, maxBytes: 64 * 1024 * 1024 });
  assert.equal(snap.truncated, false);
  const delivered = texts(snap);
  assert.equal(delivered.length, count + 3, "failed echo excluded, all others delivered");
  assert.deepEqual(delivered.slice(-3), ["user:live-1", "assistant:live-2", "user(remote):live-remote"],
    "events arriving during indexing append after file history in arrival order");
  assert.ok(!delivered.some((t) => t.includes("will-fail")), "failed echo queued during indexing is still dropped after replay");
  assert.deepEqual(s.toolEnds("big").map((m) => m.toolCallId), ["call_live"], "tool end metadata during indexing is preserved");
});

test("R-4: seed/append queue during indexing and replay against real anchor once complete", { timeout: 60000 }, async () => {
  const dir = tmpDir();
  const w = new RoomStore(dir, { persist: true, prewarm: false });
  w.seedOrMerge("s1", [user("m1", 1), asst("m2", 2), user("m3", 3)]);
  w.flushAll();
  const anchor = w.info("s1");
  assert.equal(anchor.msgCount, 3);

  // syncScanMaxBytes: 0 -> any non-empty file enters async path on first open
  const s = new RoomStore(dir, { persist: true, prewarm: false, syncScanMaxBytes: 0 });
  assert.equal(s.info("s1").indexing, true);
  const app = s.appendMessages("s1", { rev: anchor.rev, count: anchor.msgCount, hash: anchor.lastHash }, [asst("m4", 4)]);
  assert.equal(app.ok, true, "append reports ok provisionally while indexing (real anchor check deferred to replay)");
  assert.equal(app.merged, 0, "does not falsely report merged count while indexing");
  const seed = s.seedOrMerge("s1", [user("m1", 1), asst("m2", 2), user("m3", 3), asst("m4", 4)]);
  assert.equal(seed.seeded, 0);
  assert.equal(seed.merged, 0);
  await s.whenIndexed("s1");

  const info = s.info("s1");
  assert.equal(info.msgCount, 4, "append replay takes effect and seed replay aligns without duplicating");
  assert.equal(info.seq, 4);
  assert.deepEqual(texts(s.snapshot("s1", LIMITS)), ["user:m1", "assistant:m2", "user:m3", "assistant:m4"]);
});

test("R-4: long checkpoint tail (>1MB) recovers asynchronously with same semantics as sync recovery", { timeout: 60000 }, async () => {
  const dir = tmpDir();
  const w = new RoomStore(dir, {
    persist: true,
    prewarm: false,
    ckptMinBytes: 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024, // write only first checkpoint, rest is tail
  });
  const head = [];
  for (let i = 1; i <= 100; i++) head.push(asst(`head-${i}`, i));
  w.seedOrMerge("big", head);
  w.flushAll();
  const ptr = readPointer(dir, "big");
  assert.ok(ptr && ptr.off > 0, "checkpoint should have been written");
  const tailCount = 15000; // short msgs ~110B each ~1.65MB tail > 1MB sync threshold
  for (let i = 1; i <= tailCount; i++) w.record("big", end(user(`tail-${i}`, 1000 + i)));
  w.flushAll();
  const totalSeq = 100 + tailCount;
  assert.equal(w.info("big").seq, totalSeq);

  const s = new RoomStore(dir, { persist: true, prewarm: false });
  let syncCalls = 0;
  const origScan = s._scanChunksSync;
  s._scanChunksSync = (...args) => { syncCalls++; return origScan(...args); };
  const info0 = s.info("big");
  assert.equal(info0.indexing, true, "first open enters async recovery when checkpoint tail exceeds threshold");
  assert.equal(syncCalls, 0, "long-tail recovery must not run sync tail scan");
  await s.whenIndexed("big");
  assert.equal(syncCalls, 0);
  const info = s.info("big");
  assert.equal(info.seq, totalSeq);
  assert.equal(info.msgCount, totalSeq);
  assert.equal(info.rev, w.info("big").rev, "rev matches writer checkpoint generation");
  assert.equal(info.indexFailed, false);
  const room = s.rooms.get("big");
  assert.ok(room.ckpt && room.ckpt.off === ptr.off, "keeps original checkpoint instead of full rescan");
  const snap = s.snapshot("big", { limit: 100000, maxBytes: 64 * 1024 * 1024 });
  assert.equal(snap.truncated, false);
  assert.equal(snap.items.length, totalSeq);
  const delivered = texts(snap);
  assert.equal(delivered[0], "assistant:head-1");
  assert.equal(delivered[delivered.length - 1], `user:tail-${tailCount}`);
});

test("R-4: adopted prewarmed index is no longer governed by PREWARM_TTL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tmpDir();
  writeBigRoom(dir, 800, "big");
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: true,
    prewarmMinBytes: 1,
    prewarmMaxRooms: 8,
    prewarmTtlMs: 25,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  await s.prewarmReady();
  assert.equal(s._prewarmed.size, 1);
  assert.equal(s.info("big").seq, 800, "first open adopts prewarmed index");
  assert.equal(s._prewarmed.size, 0, "entry leaves _prewarmed on adoption (TTL timer cleared)");
  const adopted = s.rooms.get("big");
  t.mock.timers.tick(60_000); // far past TTL
  assert.equal(s.rooms.get("big"), adopted, "adopted index follows room cache rules and is not evicted by TTL");
  assert.equal(s.info("big").seq, 800);
});

test("R-4: reset during indexing cancels job; queued ops drop with old generation and old history does not resurrect", { timeout: 60000 }, async () => {
  const dir = tmpDir();
  writeBigRoom(dir, 5000, "big");
  const s = new RoomStore(dir, {
    persist: true,
    prewarm: false,
    syncScanMaxBytes: 64 * 1024,
    ckptMinBytes: 1024 * 1024 * 1024,
    ckptIntervalBytes: 1024 * 1024 * 1024,
  });
  assert.equal(s.info("big").indexing, true);
  s.record("big", end(user("old-gen-live", 90001))); // queued under old generation
  assert.equal(s.reset("big"), true);
  assert.equal(s.indexing("big"), false, "placeholder clears immediately on reset");
  // Wait for cancelled job to unwind at chunk boundary
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s._indexJobs.size, 0);
  const info = s.info("big");
  assert.equal(info.seq, 0);
  assert.equal(info.msgCount, 0);
  const seed = s.seedOrMerge("big", [user("new-gen", 1)]);
  assert.equal(seed.seeded, 1);
  assert.deepEqual(texts(s.snapshot("big", LIMITS)), ["user:new-gen"], "old history and queued events must not resurrect");
});

test("evictIdle: store-only room stays 6h by file last activity time and is evicted afterward", () => {
  const dir = tmpDir();
  const writer = openStore(dir);
  writer.record("recent", end(user("two hours old", 1)));
  writer.record("recent", end(asst("reply", 2)));
  writer.record("stale", end(user("seven hours old", 1)));
  writer.record("stale", end(asst("reply", 2)));
  writer.flushAll();
  // The transcript file's mtime is the store's persisted last-activity record.
  const now = Date.now();
  const twoHoursAgo = new Date(now - 2 * 3600_000);
  const sevenHoursAgo = new Date(now - 7 * 3600_000);
  fs.utimesSync(path.join(dir, "recent.jsonl"), twoHoursAgo, twoHoursAgo);
  fs.utimesSync(path.join(dir, "stale.jsonl"), sevenHoursAgo, sevenHoursAgo);

  // Restart: a fresh store over the same directory. The first touch
  // materializes each entry from disk (the path that used to stamp boot time).
  const s = new RoomStore(dir, { persist: true, prewarm: false });
  assert.equal(s.info("recent").seq, 2);
  assert.equal(s.info("stale").seq, 2);
  const recentRoom = s.rooms.get("recent");
  assert.ok(recentRoom, "materialized entry is in the room table");
  assert.ok(
    Math.abs(recentRoom.lastActivity - twoHoursAgo.getTime()) < 10_000,
    "materialized stamp must come from the file mtime, not the process start",
  );

  // The production keep predicate (relay/server.js): no registry room ->
  // fall back to the store's own persisted last activity, keep within 6h.
  const ROOM_IDLE_MS = 6 * 3600_000;
  const keep = (roomId) => {
    const stamp = s.lastActivityOf(roomId);
    return stamp != null && stamp > Date.now() - ROOM_IDLE_MS;
  };
  const evicted = s.evictIdle(30 * 60_000, keep);
  assert.equal(evicted, 1, "only the room past the 6h window is evicted");
  assert.ok(s.rooms.has("recent"), "store-only room active 2h ago survives the 30min sweep");
  assert.equal(s.rooms.has("stale"), false, "store-only room idle for 7h is evicted");
  // Eviction safety premises unchanged: the file stays on disk and a later
  // open rebuilds the index from it.
  assert.equal(s.info("stale").seq, 2, "evicted room reopens from its file");
});

for (const encrypted of [false, true]) {
  test(`${encrypted ? "sealed" : "plain"} identical sends use exact delivery records after restart and cold indexing`, async () => {
    const dir = tmpDir();
    const s = openStore(dir);
    const room = "same";
    const h = "d".repeat(64);
    const fresh = () => crypto.randomBytes(40).toString("base64");
    const semantic = (text, timestamp) => encrypted
      ? { role: "user", enc: 1, h, ct: fresh(), echoH: h } : user(text, timestamp);
    const echo = (cid, at) => s.record(room, { type: "remote_message", at, cid,
      ...(encrypted ? { enc: 1, ct: fresh(), h } : { text: "same text" }) });
    const check = (store, cids, count) => {
      const items = store.snapshot(room, LIMITS).items.map(row => JSON.parse(row));
      assert.deepEqual(items.filter(row => row.remote).map(row => row.cid), cids);
      const messages = items.filter(row => !row.remote);
      assert.equal(messages.length, count);
      for (const msg of messages) {
        for (const key of ["cid", "echoRef", "delivery", "echoH"]) assert.equal(Object.hasOwn(msg, key), false);
      }
    };
    echo("first", 1);
    echo("second", 2);
    echo("third", 3);
    // A local Pi entry and a separate expanded command match the same
    // text or h. Neither was sent from one of those three requests.
    s.record(room, end(semantic("same text", 4)));
    s.record(room, { ...end(semantic("same text", 5)), cid: "command" });
    check(s, ["first", "second", "third"], 2);
    const proof = { enc: 1, ct: fresh() };
    s.record(room, { ...end(semantic("expanded text", 6)), cid: "second", ...(encrypted && { delivery: proof }) });
    check(s, ["first", "third"], 3);
    s.flushAll();
    const disk = fs.readFileSync(path.join(dir, "same.jsonl"), "utf8");
    assert.equal(disk.includes(proof.ct), false);
    const lines = disk.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.filter(row => row.k === "msg").map(row => row.echoRef), [0, 0, 2]);
    // Rebuild without any checkpoint or trailing drop line. The final
    // message line must stand on its own even after a process exit.
    const coldDir = tmpDir();
    fs.writeFileSync(path.join(coldDir, "same.jsonl"),
      lines.filter(row => row.k !== "drop").map(row => JSON.stringify(row)).join("\n") + "\n");
    const cold = new RoomStore(coldDir, { persist: true, prewarm: false, syncScanMaxBytes: 0 });
    cold.snapshot(room, LIMITS);
    await cold.whenIndexed(room);
    check(cold, ["first", "third"], 3);
    for (const type of ["remote_message_canceled", "remote_message_failed", "remote_message_delivered"]) {
      cold.record(room, { type, cid: "second" });
      check(cold, ["first", "third"], 3);
    }
    cold.record(room, { type: "remote_message_canceled", cid: "third" });
    check(cold, ["first"], 3);
    cold.record(room, { type: "remote_message_delivered", cid: "first" });
    check(cold, [], 3);
    cold.flushAll();
    check(openStore(coldDir), [], 3);
  });
}

test("a previously written transcript without echo metadata recovers its original FIFO choice", () => {
  const dir = tmpDir();
  const lines = [
    { k: "meta", seq: 0, rev: "original" },
    { k: "remote", seq: 1, text: "older", cid: "a", at: 1000 },
    { k: "remote", seq: 2, text: "older", cid: "b", at: 2000 },
    { k: "msg", seq: 3, m: user("older", 3000) },
  ];
  fs.writeFileSync(path.join(dir, "old.jsonl"), lines.map(row => JSON.stringify(row)).join("\n") + "\n");
  const snapshot = openStore(dir).snapshot("old", LIMITS).items.map(line => JSON.parse(line));
  assert.deepEqual(snapshot.map(row => row.cid ?? null), ["b", null]);
});
