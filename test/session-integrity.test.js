"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SessionCleanup, MultiAccountCleanup } = require("../relay/sessionCleanup.js");
const { DeliveryReceipts } = require("../relay/receipts.js");
const { AccountIndex } = require("../relay/index.js");
const { RoomStore } = require("../relay/store.js");
const { purgeSessions } = require("../relay/purge.js");
const { acceptPreview, stopPreview } = require("../relay/previewRequests.js");
const { requestPreview, ArchiveCache, refreshPreviews, sanitizeArchive, ARCHIVE_MAX_BYTES } = require("../relay/sessionArchive.js");
const { locateForRemoval, deleteLikePi, archiveWireBody } = require("../deploy/lib/attach-launch.cjs");
const library = require("../deploy/session-library.cjs");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const entry = (id, title) => ({ id, name: title, cwd: "/demo", path: "/sessions/d/100_" + id + ".jsonl" });

test("pending removal is account-scoped, validated as a whole and survives a new instance", t => {
  const root = fixture(t);
  const pending = new SessionCleanup(root, "personal");
  assert.equal(pending.begin("other", "pc", ["x"]), false);
  assert.equal(pending.begin("personal", "pc", ["x", ""]), false);
  assert.equal(pending.pending.size, 0);
  assert.ok(pending.begin("personal", "pc", ["x", "my_notes"]));
  const saved = new SessionCleanup(root, "personal");
  assert.deepEqual(Object.keys(saved.pending.values().next().value).sort(), ["at", "deviceId", "id"]);
  assert.ok(saved.has("personal", "pc", "my_notes"));
  assert.ok(!saved.has("personal", "secondary", "my_notes"));
  assert.ok(!saved.has("other", "pc", "my_notes"));
  assert.ok(saved.finish("pc", ["my_notes"]));
  assert.equal(saved.holdsRoom("my_notes"), false);
  assert.equal(saved.has("personal", "pc", "my_notes"), false);
  assert.deepEqual(saved.pendingIds("personal", "pc"), ["x"]);
  const work = [];
  new SessionCleanup(root, "personal").retry((...args) => work.push(args));
  assert.deepEqual(work, [["personal", "pc", ["x"]]]);
  assert.ok(saved.finish("pc", ["x"]));
  assert.ok(!fs.existsSync(saved.file));
});

test("a malformed cleanup file is preserved until it can be read safely", t => {
  const root = fixture(t);
  const file = new SessionCleanup(root, "admin").file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = '{"v":1,"accountId":"other","entries":[]}';
  fs.writeFileSync(file, raw);
  const cleanup = new SessionCleanup(root, "admin");
  assert.ok(cleanup.unavailable);
  assert.equal(cleanup.begin("admin", "pc", ["x"]), false);
  cleanup.retry(() => assert.fail());
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  fs.writeFileSync(file, JSON.stringify({ v: 1, accountId: "admin", entries: [{ id: "notes", deviceId: "pc", at: 100 }] }));
  const resumed = [];
  cleanup.retry((...args) => resumed.push(args));
  assert.deepEqual(resumed, [["admin", "pc", ["notes"]]]);
});

test("invalid UTF-8 cannot redirect pending cleanup to a replacement character", t => {
  const root = fixture(t);
  const original = new SessionCleanup(root, "personal");
  assert.ok(original.begin("personal", "desk-办公室", ["notes"]));
  const valid = fs.readFileSync(original.file);
  const bytes = Buffer.from(valid);
  bytes[bytes.indexOf("办公室")] = 0xfe;
  fs.writeFileSync(original.file, bytes);
  const restoring = new SessionCleanup(root, "personal");
  assert.equal(restoring.unavailable, true);
  restoring.retry(() => assert.fail("cannot clean an unverified device"));
  assert.equal(restoring.begin("personal", "others", ["notes"]), false);
  assert.ok(fs.readFileSync(original.file).equals(bytes));
  fs.writeFileSync(original.file, valid);
  const resumed = [];
  restoring.retry((...args) => resumed.push(args));
  assert.deepEqual(resumed, [["personal", "desk-办公室", ["notes"]]]);
});

test("a missing cleanup read between two successful file checks is retried as unavailable", t => {
  const root = fixture(t);
  const original = new SessionCleanup(root, "personal");
  assert.ok(original.begin("personal", "desk", ["notes"]));
  const read = fs.readFileSync;
  const fault = t.mock.method(fs, "readFileSync", (file, ...options) => {
    if (file === original.file) throw Object.assign(new Error("Transient read"), { code: "ENOENT" });
    return read(file, ...options);
  });
  const restoring = new SessionCleanup(root, "personal");
  fault.mock.restore();
  assert.equal(restoring.unavailable, true);
  assert.equal(restoring.begin("personal", "desk", ["other"]), false);
  const work = [];
  restoring.retry((...args) => work.push(args));
  assert.deepEqual(work, [["personal", "desk", ["notes"]]]);
  assert.equal(restoring.unavailable, false);
});

for (const failure of ["missing", "replaced", "truncated"]) {
  test("a cleanup journal " + failure + " after publication cannot confirm a removal", t => {
    const root = fixture(t);
    const cleanup = new SessionCleanup(root, "personal");
    const rename = fs.renameSync;
    const fault = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to !== cleanup.file) return;
      if (failure === "missing") fs.unlinkSync(to);
      if (failure === "replaced") {
        fs.writeFileSync(to + ".other", '{"v":1,"accountId":"personal","entries":[]}');
        rename(to + ".other", to);
      }
      if (failure === "truncated") fs.truncateSync(to, 0);
    });
    const saved = cleanup.begin("personal", "desk", ["notes"]);
    fault.mock.restore();
    assert.equal(saved, false);
    assert.equal(cleanup.dirty, true);
    assert.ok(cleanup.holdsRoom("notes"));
    if (failure !== "missing") {
      const unrelated = fs.readFileSync(cleanup.file);
      cleanup.retry(() => assert.fail("replaced work must never run"));
      assert.deepEqual(fs.readFileSync(cleanup.file), unrelated);
      fs.unlinkSync(cleanup.file);
    }
    const work = [];
    cleanup.retry((...args) => work.push(args));
    assert.deepEqual(work, [["personal", "desk", ["notes"]]]);
    assert.ok(new SessionCleanup(root, "personal").holdsRoom("notes"));
  });
}

test("a replaced cleanup journal blocks retries until the exact work is restored", t => {
  const cleanup = new SessionCleanup(fixture(t), "personal");
  assert.ok(cleanup.begin("personal", "desk", ["notes", "todo"]));
  const expected = fs.readFileSync(cleanup.file, "utf8");
  const other = expected.replace('"notes"', '"other"');
  const replace = data => {
    fs.writeFileSync(cleanup.file + ".next", data);
    fs.renameSync(cleanup.file + ".next", cleanup.file);
  };
  replace(other);
  const work = [];
  cleanup.retry((...args) => work.push(args));
  assert.deepEqual(work, []);
  assert.equal(cleanup.begin("personal", "desk", ["todo"]), false);
  assert.equal(fs.readFileSync(cleanup.file, "utf8"), other);
  assert.ok(cleanup.holdsRoom("notes"));
  replace(expected);
  cleanup.retry((...args) => work.push(args));
  assert.deepEqual(work, [["personal", "desk", ["notes", "todo"]]]);
  assert.equal(cleanup.finish("desk", ["notes", "todo"]), true);
  assert.equal(fs.existsSync(cleanup.file), false);
});

test("an unconfirmed cleanup journal removal keeps the affected rooms pending", t => {
  const cleanup = new SessionCleanup(fixture(t), "personal");
  assert.ok(cleanup.begin("personal", "desk", ["notes"]));
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, "unlinkSync", file => {
    if (file !== cleanup.file) unlink(file);
  });
  const removed = cleanup.finish("desk", ["notes"]);
  fault.mock.restore();
  assert.equal(removed, false);
  assert.ok(cleanup.holdsRoom("notes"));
  const work = [];
  cleanup.retry((...args) => work.push(args));
  assert.deepEqual(work, [["personal", "desk", ["notes"]]]);
  assert.ok(cleanup.finish("desk", ["notes"]));
  assert.equal(fs.existsSync(cleanup.file), false);
});

test("a cleanup completion requires its account even when device and session names match", t => {
  const root = fixture(t);
  const journal = new MultiAccountCleanup(root, "one");
  for (const account of ["one", "two"]) assert.ok(journal.begin(account, "desk", ["notes"]));
  assert.equal(journal.finish("desk", ["notes"]), false);
  assert.equal(journal.pending.size, 2);
  assert.ok(journal.finish("desk", ["notes"], "one"));
  const recovered = new MultiAccountCleanup(root, "one");
  assert.equal(recovered.pending.size, 1);
  assert.ok(recovered.holdsRoom("notes"));
  const work = [];
  recovered.retry((...args) => work.push(args));
  assert.deepEqual(work, [["two", "desk", ["notes"]]]);
  assert.ok(recovered.finish("desk", ["notes"], "two"));
  assert.equal(recovered.holdsRoom("notes"), false);
});

test("a disappearing cleanup read during account discovery keeps the startup scan retryable", t => {
  const root = fixture(t);
  const journal = new SessionCleanup(root, "two");
  assert.ok(journal.begin("two", "desk", ["notes"]));
  const read = fs.readFileSync;
  const fault = t.mock.method(fs, "readFileSync", (file, ...options) => {
    if (file === journal.file) throw Object.assign(new Error("Sync incomplete"), { code: "ENOENT" });
    return read(file, ...options);
  });
  const restoring = new MultiAccountCleanup(root, "one");
  fault.mock.restore();
  assert.equal(restoring.unavailable, true);
  assert.ok(restoring.storageBacklog.reads > 0);
  const work = [];
  restoring.retry((...args) => work.push(args));
  assert.equal(restoring.unavailable, false);
  assert.deepEqual(work, [["two", "desk", ["notes"]]]);
});

for (const remaining of [true, false]) {
  test("directory sync after cleanup " + (remaining ? "rewrite" : "unlink") + " retains pending work on failure", t => {
    const root = fixture(t);
    const journal = new SessionCleanup(root, "one");
    const ids = remaining ? ["earlier", "later"] : ["earlier"];
    assert.ok(journal.begin("one", "desk", ids));
    const open = fs.openSync;
    const failed = t.mock.method(fs, "openSync", (file, ...args) => {
      if (file === path.dirname(journal.file)) throw Object.assign(new Error("No directory sync"), { code: "EIO" });
      return open(file, ...args);
    });
    assert.equal(journal.finish("desk", ["earlier"]), false);
    assert.equal(journal.dirty, true);
    assert.equal(journal.pending.size, ids.length);
    assert.ok(journal.holdsRoom("earlier"));
    journal.retry(() => assert.fail("the directory is unavailable"));
    failed.mock.restore();
    const work = [];
    journal.retry((...args) => work.push(args));
    assert.equal(journal.dirty, false);
    assert.deepEqual(work, [["one", "desk", ids]]);
    const recovered = new SessionCleanup(root, "one");
    assert.deepEqual(recovered.pendingIds("one", "desk"), ids);
    assert.ok(recovered.finish("desk", ids));
    assert.equal(new SessionCleanup(root, "one").pending.size, 0);
  });
}

test("cleanup recovery reads each account once and keeps untouched devices out of the retry group", t => {
  const root = fixture(t);
  const seed = new MultiAccountCleanup(root, "one");
  for (const account of ["one", "two"]) {
    assert.ok(seed.begin(account, "desk", ["notes", "todo"]));
    assert.ok(seed.begin(account, "laptop", ["notes"]));
  }
  const read = fs.readFileSync;
  let reads = 0;
  const counted = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (String(file).endsWith("pending-removals.json")) reads++;
    return read(file, ...args);
  });
  const restored = new MultiAccountCleanup(root, "one");
  assert.equal(reads, 2);
  const pending = restored.pending;
  assert.equal(pending.size, 6);
  const first = restored.pendingIds("one", "desk");
  first.length = 0;
  assert.deepEqual(restored.pendingIds("one", "desk"), ["notes", "todo"]);
  assert.ok(restored.finish("desk", ["todo"], "one"));
  assert.deepEqual(restored.pendingIds("one", "desk"), ["notes"]);
  assert.deepEqual(restored.pendingIds("two", "desk"), ["notes", "todo"]);
  const work = [];
  restored.retry((account, device, ids) => {
    work.push([account, device, ids.slice()]);
    if (device === "laptop") assert.ok(restored.finish(device, ids, account));
    ids.length = 0;
  });
  assert.equal(work.length, 4);
  assert.equal(pending.size, 3);
  assert.deepEqual(restored.pendingIds("one", "laptop"), []);
  assert.deepEqual(restored.pendingIds("two", "desk"), ["notes", "todo"]);
  assert.equal(reads, 2, "a verified unchanged journal uses its existing file identity");
  counted.mock.restore();
  for (const account of ["one", "two"]) assert.ok(restored.finish("desk", ["notes", "todo"], account));
  const stat = t.mock.method(fs, "lstatSync");
  for (let i = 0; i < 20; i++) restored.retry(() => assert.fail("no work remains"));
  assert.equal(stat.mock.callCount(), 0, "no journal lookup while idle");
  stat.mock.restore();
});

test("cleanup waits for the complete original journal if a partial rewrite is interrupted", t => {
  const root = fixture(t);
  const journal = new SessionCleanup(root, "one");
  assert.ok(journal.begin("one", "desk", ["left", "right"]));
  const prior = fs.readFileSync(journal.file);
  const rename = fs.renameSync;
  const blocked = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === journal.file) throw Object.assign(new Error("No space"), { code: "ENOSPC" });
    return rename(from, to);
  });
  assert.equal(journal.begin("one", "laptop", ["later"]), false);
  blocked.mock.restore();
  fs.writeFileSync(journal.file, Buffer.from("incomplete"));
  journal.retry(() => assert.fail());
  assert.ok(journal.unavailable);
  assert.equal(fs.readFileSync(journal.file, "utf8"), "incomplete");
  fs.writeFileSync(journal.file, prior);
  const work = [];
  journal.retry((...args) => work.push(args));
  assert.deepEqual(work, [["one", "desk", ["left", "right"]], ["one", "laptop", ["later"]]]);
  assert.equal(journal.unavailable || journal.dirty, false);
  const restored = new MultiAccountCleanup(root, "one");
  assert.equal(restored.pending.size, 3);
});

function removalFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-integrity-"));
  const accounts = path.join(root, "accounts"), data = path.join(root, "rooms");
  const accountId = "personal", deviceId = "desk";
  const commits = [], frames = [];
  const viewer = { readyState: 1, bufferedAmount: 0, send: text => frames.push(JSON.parse(text)), _state: { accountId } };
  const rooms = {
    sessionPolicy: () => ({ revision: "e".repeat(32) }),
    cleanup: new SessionCleanup(accounts, accountId), viewers: new Set([viewer]),
    peek: () => null, broadcastRoomList() {}, purgeSessionState() { return true; },
  };
  const index = { forgetSessions(_account, _device, ids) { commits.push([...ids]); return true; } };
  const store = new RoomStore(data, { prewarm: false });
  const request = { accountId, deviceId, store, index, rooms, devices: new Map(), config: {} };
  t.after(async () => {
    await request.store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const drop = (ids, recovering = false) => purgeSessions({ ...request, ids, recovering });
  const restart = async () => {
    await request.store.close();
    request.store = new RoomStore(data, { prewarm: false });
    rooms.cleanup = new SessionCleanup(accounts, accountId);
  };
  return { data, accountId, deviceId, commits, frames, rooms, request, restart, drop };
}

for (const layout of ["flat", "grouped"]) {
  test("recovery verifies the now empty " + layout + " transcript directory before confirming cleanup", async t => {
    const { data, deviceId, commits, frames, rooms, request, restart, drop } = removalFixture(t);
    const folder = layout === "flat" ? data : path.join(data, deviceId, "--example--");
    fs.mkdirSync(folder, { recursive: true });
    const transcript = path.join(folder, "notes.jsonl");
    fs.writeFileSync(transcript, "last file");
    let blocked = true;
    const sync = (dir, options) => {
      assert.equal(options.strict, true);
      if (blocked && dir === folder) throw Object.assign(new Error("directory unavailable"), { code: "EIO" });
      return true;
    };
    request.store._fsyncDir = sync;
    assert.deepEqual(drop(["notes"]), []);
    assert.ok(!fs.existsSync(transcript));
    await restart();
    request.store._fsyncDir = sync;
    assert.deepEqual(drop(["notes"], true), []);
    assert.ok(rooms.cleanup.holdsRoom("notes"));
    assert.deepEqual(commits, []);
    assert.deepEqual(frames, []);
    blocked = false;
    assert.deepEqual(drop(["notes"], true), ["notes"]);
    assert.equal(rooms.cleanup.holdsRoom("notes"), false);
    assert.deepEqual(commits, [["notes"]]);
    assert.deepEqual(frames.map(f => f.data.removed), [["notes"]]);
  });
}

test("a missing-directory error during sync cannot confirm deletion in a folder that is still present", t => {
  const { data, rooms, request, drop } = removalFixture(t);
  fs.writeFileSync(path.join(data, "first.jsonl"), "first");
  const fail = t.mock.method(request.store, "_fsyncDir", () => {
    throw Object.assign(new Error("retry"), { code: "ENOENT" });
  });
  try { assert.deepEqual(drop(["first"]), []); }
  finally { fail.mock.restore(); }
  assert.equal(rooms.cleanup.holdsRoom("first"), true);
  assert.deepEqual(drop(["first"], true), ["first"]);
});

test("a prior failed directory sync cannot narrow the set of recovered removals", t => {
  const { data, rooms, request, drop } = removalFixture(t);
  fs.writeFileSync(path.join(data, "one.jsonl"), "last");
  const fail = t.mock.method(request.store, "_fsyncDir", () => {
    throw Object.assign(new Error("retry"), { code: "EIO" });
  });
  try {
    assert.deepEqual(drop(["one"]), []);
    assert.deepEqual(drop(["one", "two"], true), []);
  } finally { fail.mock.restore(); }
  assert.equal(rooms.cleanup.holdsRoom("one"), true);
  assert.equal(rooms.cleanup.holdsRoom("two"), true);
  assert.deepEqual(drop(["one", "two"], true), ["one", "two"]);
});

test("a temporary missing-directory result cannot confirm removal of an existing transcript", async t => {
  const { data, commits, frames, rooms, drop } = removalFixture(t);
  const transcript = path.join(data, "notes.jsonl");
  fs.writeFileSync(transcript, "original");
  const read = fs.readdirSync;
  const unavailable = t.mock.method(fs, "readdirSync", (name, ...options) => {
    if (name === data) throw Object.assign(new Error("retry"), { code: "ENOENT" });
    return read(name, ...options);
  });
  try { assert.deepEqual(drop(["notes"]), []); }
  finally { unavailable.mock.restore(); }
  assert.equal(fs.readFileSync(transcript, "utf8"), "original");
  assert.ok(rooms.cleanup.holdsRoom("notes"));
  assert.equal(commits.length + frames.length, 0);
  assert.deepEqual(drop(["notes"], true), ["notes"]);
  assert.equal(fs.existsSync(transcript), false);
});

test("a failed batch stays pending until a retry can confirm the complete result", async t => {
  const { data, commits, frames, rooms, request, drop } = removalFixture(t);
  const ids = ["one", "two"];
  const files = ids.map(id => path.join(data, id + ".jsonl"));
  for (const file of files) fs.writeFileSync(file, "original");
  const interrupt = t.mock.method(request.store, "dropMany", () => {
    fs.unlinkSync(files[0]);
    throw Object.assign(new Error("interrupted"), { code: "EIO" });
  });
  try { assert.deepEqual(drop(ids), []); } finally { interrupt.mock.restore(); }
  for (const id of ids) assert.ok(rooms.cleanup.holdsRoom(id));
  assert.ok(fs.existsSync(files[1]));
  assert.equal(commits.length + frames.length, 0);
  assert.deepEqual(drop(ids, true), ids);
  assert.deepEqual(commits, [ids]);
  assert.deepEqual(frames.map(f => f.data.removed), [ids]);
});

test("a failed volume retains one shared recovery set across repeated directory syncs", t => {
  const { data, deviceId, request } = removalFixture(t);
  const ids = Array.from({ length: 200 }, (_, i) => "record-" + i);
  const folders = Array.from({ length: 20 }, (_, i) => path.join(data, deviceId, "project-" + i));
  for (const dir of folders) fs.mkdirSync(dir, { recursive: true });
  const store = request.store;
  const pending = store._pendingDropDirs;
  const fail = t.mock.method(store, "_fsyncDir", () => {
    throw Object.assign(new Error("retry"), { code: "EIO" });
  });
  try {
    for (const batch of [ids, [...ids], ["another"], ids]) {
      assert.equal(store.dropMany(batch, { deviceId, recovering: true }).size, 0);
      assert.equal(pending.size, folders.length + 1);
      assert.equal(new Set(pending.values()).size, 1);
    }
    assert.equal(pending.get(folders[0]).size, ids.length + 1);
    assert.ok(pending.get(folders[0]).has("another"));
    // An independent write failure in one folder must not alias the
    // shared recovery set held by the rest of the volume.
    fs.writeFileSync(path.join(folders[1], "local.jsonl"), "pending");
    assert.equal(store.dropMany(["local", ids[0]], { deviceId }).size, 0);
    assert.ok(pending.get(folders[1]).has("local"));
    assert.ok(!pending.get(folders[0]).has("local"));
  } finally { fail.mock.restore(); }
  assert.equal(store.dropMany(ids, { deviceId, recovering: true }).size, ids.length);
  assert.equal(pending.size, 0);
});

test("one confirmed removal uses the store discovery and verification passes once each", t => {
  const { data, deviceId, drop } = removalFixture(t);
  const folder = path.join(data, deviceId, "--example--");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "notes.jsonl"), "original");
  const read = fs.readdirSync;
  let scans = 0;
  const observer = t.mock.method(fs, "readdirSync", (name, ...options) => {
    if (name === folder) scans++;
    return read(name, ...options);
  });
  try { assert.deepEqual(drop(["notes"]), ["notes"]); } finally { observer.mock.restore(); }
  assert.equal(scans, 2);
});

test("failed unlink withholds confirmation, clears timers and invalidates old copies only on the target device", async t => {
  const dir = fixture(t);
  const accountId = "admin", deviceId = "main", id = "report";
  const cfg = path.join(dir, "accounts");
  const root = path.join(dir, "sessions");
  const index = new AccountIndex(cfg);
  const store = new RoomStore(root, { prewarm: false });
  const files = [];
  for (const d of [deviceId, "another"]) {
    const p = path.join(root, d, "--project--", id + ".jsonl");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "example");
    files.push(p);
  }
  index.applyManifest(accountId, deviceId, { full: true, updatedAt: 1, sessions: [entry(id, "Old report")] });
  const archiveCache = new ArchiveCache();
  const device = {}, other = {};
  for (const d of [device, other]) assert.ok(archiveCache.put(d, { id, messages: [] }, "v1"));
  const devices = new Map([[deviceId, device], ["another", other]]);
  const frames = [];
  const socket = { readyState: 1, bufferedAmount: 0, send: raw => frames.push(JSON.parse(raw)), _state: { caps: new Set(["session.purge"]), accountId } };
  let stopped = 0;
  const rooms = {
    sessionPolicy: () => ({ revision: "a".repeat(32) }),
    archiveCache, peek: () => null, cleanup: new SessionCleanup(cfg, accountId), viewers: new Set([socket]), broadcastRoomList() {},
    purgeSessionState() { stopped++; return true; },
  };
  const original = fs.unlinkSync;
  const fail = t.mock.method(fs, "unlinkSync", function (file) {
    if (file === files[0]) throw Object.assign(new Error("test failure"), { code: "EIO" });
    return original.apply(this, arguments);
  });
  const purge = { accountId, deviceId, ids: [id], store, index, rooms, devices, config: {} };
  assert.deepEqual(purgeSessions(purge), []);
  assert.equal(stopped, 1);
  assert.equal(frames.length, 0);
  assert.ok(!device.archives.has(id));
  assert.ok(other.archives.has(id));
  fail.mock.restore();
  rooms.cleanup = new SessionCleanup(cfg, accountId);
  assert.ok(rooms.cleanup.holdsRoom(id));
  rooms.cleanup.retry(() => purgeSessions({ ...purge, recovering: true }));
  assert.ok(!rooms.cleanup.holdsRoom(id));
  assert.ok(!fs.existsSync(files[0]));
  assert.ok(fs.existsSync(files[1]));
  assert.deepEqual(frames, [{ type: "update", op: "sessions.check", data: { deviceId, accessRevision: "a".repeat(32), removed: [id], restored: [], pending: [] } }]);
  const row = index.getSession(accountId, deviceId, id);
  assert.ok(row.deleted);
  assert.equal(fs.readFileSync(index._sessionsFile(accountId, deviceId)).includes("Old report"), false);
  index.release();
  await store.close();
});

test("verified restore persists its origin across scans and a new account index", t => {
  const root = fixture(t);
  const idx = new AccountIndex(root);
  const account = "admin", device = "pc";
  const now = Date.now();
  const original = { ...entry("x", "Original"), updatedAt: 10 };
  const report = (meta, when, verified = true) => idx.applyManifest(account, device, {
    full: true, sessions: [original], updatedAt: when, allowRestore: () => verified, ...meta,
  }, when, { root: "/sessions", platform: "linux", coverage: "tree" });
  assert.ok(report({}, now - 5).ok);
  assert.deepEqual(report({ sessions: [] }, now - 4).tombstoned, ["x"]);
  assert.equal(report({ truncated: true }, now - 3, false).reason, "restore_unavailable");
  assert.equal(report({ full: false, sessions: [{ ...original, updatedAt: now }] }, now - 2, false).reason,
    "restore_unavailable", "a more recent timestamp does not authorize restoration");
  assert.equal(idx.getSession(account, device, "x").deleted, true);
  assert.deepEqual(report({}, now - 1).restored, ["x"]);
  report({ sessions: [{ ...original, updatedAt: now, clearedAt: 1 }] }, now);
  idx.release();
  const fresh = new AccountIndex(root);
  assert.equal(fresh.getSession(account, device, "x").clearedAt, now - 4);
  fresh.release();
});

test("receipt sync failure leaves the cleanup journal pending until recovery confirms the directory", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-receipt-cleanup-"));
  const accountId = "admin", deviceId = "desk", ids = ["first", "second"];
  const index = new AccountIndex(root);
  t.after(() => {
    index.release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const frames = [];
  const viewer = { readyState: 1, bufferedAmount: 0, _state: { accountId }, send: text => frames.push(JSON.parse(text)) };
  const rooms = {
    sessionPolicy: () => ({ revision: "a".repeat(32) }),
    peek: () => null, viewers: new Set([viewer]), broadcastRoomList() {},
    purgeSessionState: (...args) => rooms.receipts.remove(...args),
  };
  const restart = () => {
    rooms.cleanup = new SessionCleanup(root, accountId);
    rooms.receipts = new DeliveryReceipts(root, { deferSweep: true });
  };
  restart();
  const target = { accountId, deviceId, id: ids[0] };
  rooms.receipts.attach(target);
  assert.equal(rooms.receipts.reserveSend(target, "pending").state, "reserved");
  const directory = path.dirname(rooms.receipts._file(accountId, deviceId, target.id));
  const open = fs.openSync;
  const fail = t.mock.method(fs, "openSync", function (file, ...args) {
    if (file === directory) throw Object.assign(new Error("directory unavailable"), { code: "EIO" });
    return open.call(this, file, ...args);
  });
  const purge = recovering => purgeSessions({
    accountId, deviceId, ids, rooms, index, devices: new Map(), config: {}, recovering,
    store: { dropMany: candidates => new Set(candidates) },
  });
  assert.deepEqual(purge(false), []);
  assert.deepEqual(fs.readdirSync(directory), []);
  restart();
  assert.deepEqual(rooms.cleanup.pendingIds(accountId, deviceId), ids);
  assert.deepEqual(purge(true), []);
  assert.equal(frames.length, 0);
  fail.mock.restore();
  assert.deepEqual(purge(true), ids);
  assert.deepEqual(frames.map(frame => frame.data.removed), [ids]);
  assert.equal(new SessionCleanup(root, accountId).pending.size, 0);
});

test("one host read serves multiple active selections and ignores invalidated completions", () => {
  const frames = [];
  const conn = {
    _deviceId: "pc", readyState: 1, bufferedAmount: 0, _state: { caps: new Set(["session.preview"]) },
    send(raw) { frames.push(JSON.parse(raw)); },
  };
  const row = { ...entry("x", "Old report"), fileRevision: "v1" };
  const index = { getSession: () => row };
  const viewers = [0, 1].map(() => ({
    _state: { caps: new Set(["session.preview"]), accountId: "admin" },
    readyState: 1, bufferedAmount: 0, results: [], send(raw) { this.results.push(JSON.parse(raw)); },
  }));
  const device = { id: "pc", conn, online: true, accountId: "admin" };
  const devices = new Map([[device.id, device]]);
  const rooms = { viewers: new Set(viewers), archiveCache: new ArchiveCache() };
  const input = { id: "p1", params: { deviceId: "pc", sessionId: "x" } };
  for (const v of viewers) requestPreview(v, input, { devices, rooms, index, accountId: "admin", config: {} });
  assert.equal(frames.length, 1);
  row.fileRevision = "v2";
  refreshPreviews(device, rooms, [row], {}, index);
  assert.equal(frames.length, 3);
  assert.equal(frames[1].type, "session_preview_cancel");
  assert.equal(frames[1].previewId, frames[0].previewId);
  assert.equal(acceptPreview(conn, "x", frames[0]), false);
  assert.equal(acceptPreview(conn, "x", frames[2]), true);
  assert.equal(acceptPreview(conn, "x", frames[2]), false);
  for (const v of viewers) {
    assert.deepEqual(v.results.map(x => x.type), ["result", "update"]);
    stopPreview(v, rooms, devices);
  }
  row.fileRevision = "v3";
  refreshPreviews(device, rooms, [row], {}, index);
  assert.equal(frames.length, 3);
});

function piFile(root, name = "a", id = "project_notes") {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "2026-11-09T18-09-07-701Z_" + id + ".jsonl");
  const raw = [
    { type: "session", version: 3, id, cwd: "/example" },
    { type: "message", id: "a", parentId: null, message: { role: "user", content: "First" } },
    { type: "message", id: "b", parentId: "a", message: { role: "assistant", content: "Reply" } },
  ];
  fs.writeFileSync(file, raw.map(row => JSON.stringify(row)).join("\n"), { mode: 0o600 });
  return file;
}

test("underscored ids, duplicate files, wrong headers and unavailable folders are never false absences", t => {
  const dir = fixture(t);
  const file = piFile(dir);
  assert.equal(library.sessionIdFromFileName(file), "project_notes");
  assert.equal(library.sessionIdFromFileName("notes_and_links.jsonl"), "notes_and_links");
  assert.equal(locateForRemoval(dir, "project_notes", file).file, fs.realpathSync.native(file));
  assert.equal(locateForRemoval(dir, "notes", "").ok, false);
  assert.equal(locateForRemoval(path.join(dir, "missing"), "notes", "").ok, false);
  assert.deepEqual(locateForRemoval(dir, "absent", ""), { ok: true, file: null });
  const twin = piFile(dir, "b");
  assert.equal(locateForRemoval(dir, "project_notes", file).ok, false);
  fs.unlinkSync(twin);
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "elsewhere" }) + "\n");
  assert.equal(locateForRemoval(dir, "project_notes", file).ok, false);
  assert.ok(fs.existsSync(file));
});

test("a required Trash that vanished cannot become an unlink", t => {
  const dir = fixture(t);
  const file = piFile(dir);
  const before = fs.readFileSync(file);
  assert.equal(deleteLikePi(file, process.platform, { PATH: path.join(dir, "no-bin") }, true).ok, false);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("short rename and failed fork sync preserve the original file and do not publish partial results", async t => {
  const dir = fixture(t);
  const file = piFile(dir);
  const before = fs.readFileSync(file);
  const original = fs.writeSync;
  const short = t.mock.method(fs, "writeSync", function (fd, bytes, offset) {
    return original.call(this, fd, bytes, offset, 5);
  });
  assert.throws(() => library.renameSessionFileOnDisk(file, "New title"));
  short.mock.restore();
  assert.deepEqual(fs.readFileSync(file), before);
  const sync = t.mock.method(fs, "fsyncSync", () => { throw new Error("no space"); });
  await assert.rejects(library.forkSessionFileAsync(file), /no space/);
  sync.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.deepEqual(fs.readFileSync(file), before);
  const renamed = await library.renameSessionFileAsync(file, "Renamed 🧭");
  assert.equal(renamed.archive.name, "Renamed 🧭");
  assert.equal(renamed.archive.messageCount, 2);
});

test("short rename falls back to non-append r+ handle when ftruncateSync fails on O_APPEND fd", t => {
  const dir = fixture(t);
  const file = piFile(dir);
  const before = fs.readFileSync(file);
  const origOpen = fs.openSync;
  const origWrite = fs.writeSync;
  const origTrunc = fs.ftruncateSync;
  const origClose = fs.closeSync;
  const openFlags = new Map();
  const openFds = new Set();
  let truncateCalls = 0;

  t.mock.method(fs, "openSync", function (target, flags, mode) {
    const fd = origOpen.call(this, target, flags, mode);
    if (target === file) {
      openFlags.set(fd, flags);
      openFds.add(fd);
    }
    return fd;
  });
  t.mock.method(fs, "writeSync", function (fd, bytes, offset) {
    return origWrite.call(this, fd, bytes, offset, 5);
  });
  t.mock.method(fs, "ftruncateSync", function (fd, len) {
    truncateCalls += 1;
    const flags = openFlags.get(fd);
    if (typeof flags === "number" && (flags & fs.constants.O_APPEND) !== 0) {
      throw Object.assign(new Error("EACCES: cannot truncate O_APPEND fd"), { code: "EACCES" });
    }
    return origTrunc.call(this, fd, len);
  });
  t.mock.method(fs, "closeSync", function (fd) {
    openFds.delete(fd);
    return origClose.call(this, fd);
  });

  assert.throws(() => library.renameSessionFileOnDisk(file, "Fallback title"), /Incomplete session name write/);
  assert.equal(truncateCalls, 2, "must retry ftruncateSync on a non-append handle");
  assert.equal(openFds.size, 0, "all file descriptors must be closed");
  assert.deepEqual(fs.readFileSync(file), before, "original bytes must be restored identically");
});

test("large tree scan, rename and branch copy use offsets and preserve only the chosen branch", async t => {
  const file = piFile(fixture(t));
  const rows = [];
  for (let i = 0; i < 32; i++) {
    rows.push({
      type: "message", parentId: i ? "block" + (i - 1) : "a", id: "block" + i,
      message: { role: "toolResult", content: "x".repeat(70000) },
    });
  }
  rows.push({ type: "message", id: "last", parentId: "block31", message: { role: "assistant", content: "New reply" } });
  fs.appendFileSync(file, "\r\n" + rows.map(row => JSON.stringify(row)).join("\r\n"));
  const read = fs.readFileSync;
  const watch = t.mock.method(fs, "readFileSync", function (target) {
    if (target === file) throw Error("Unexpected whole-file read");
    return read.apply(this, arguments);
  });
  const archive = await library.readLibraryPreview(file);
  assert.deepEqual(archive.messages.map(row => row.text), ["First", "New reply"]);
  assert.equal((await library.renameSessionFileAsync(file, "Large")).name, "Large");
  const fork = await library.forkSessionFileAsync(file);
  watch.mock.restore();
  assert.equal(fork.name, "Large");
  assert.equal(fork.archive.parentSession, file);
  assert.deepEqual(fork.archive.messages.map(row => row.text), ["First", "New reply"]);
});

test("UTF-8 and quoted previews stay within the relay budget in both wire formats", () => {
  const messages = Array.from({ length: 28 }, (_, i) => ({
    id: "m" + i, role: "assistant", text: '记录 "📦"\n'.repeat(780),
  }));
  for (const key of [undefined, Buffer.alloc(32, 23)]) {
    const wire = archiveWireBody({ id: "x", messageCount: messages.length, messages }, key);
    assert.ok(sanitizeArchive(wire));
    assert.ok(Buffer.byteLength(JSON.stringify(wire)) <= ARCHIVE_MAX_BYTES);
    assert.ok(wire.truncated && wire.omitted > 0 && wire.omitted < messages.length);
    if (key) assert.deepEqual(wire.messages, []);
    else assert.equal(wire.messages.at(-1).id, "m27");
  }
});

test("session status broadcasts skip unused restoration lookups and serialize each shared frame once", t => {
  const { announce } = require("../relay/api/lifecycle");
  const { isUpdateFrame } = require("../relay/api/contract.mjs");
  const account = "private", device = "desk";
  const events = Array.from({ length: 215 }, (_, i) => ["id-" + i, i + 1]);
  const viewer = (accountId, list) => ({
    _state: { accountId }, readyState: 1, bufferedAmount: 0, send: text => list.push(text),
  });
  const first = [], second = [], excluded = [];
  const rooms = { viewers: new Set([viewer("other", excluded)]), sessionPolicy: () => ({ revision: "a".repeat(32) }) };
  const ids = events.map(([key]) => key);
  const stored = new Map(events.map(([key, clearedAt]) => [key, { deleted: false, clearedAt }]));
  const reads = [];
  const index = { sessionCatalog(accountId, deviceId) {
    assert.equal(accountId, account);
    assert.equal(deviceId, device);
    return { readStates(keys) {
      reads.push(keys.length);
      return new Map(keys.map(key => [key, stored.get(key)]));
    } };
  } };
  announce(rooms, {}, account, device, "restored", ids, index);
  assert.deepEqual(reads, []);
  rooms.viewers.add(viewer(account, first));
  rooms.viewers.add(viewer(account, second));
  let encoded = 0;
  const stringify = JSON.stringify;
  const tracker = t.mock.method(JSON, "stringify", (value, ...options) => {
    if (value?.op === "sessions.check") encoded++;
    return stringify(value, ...options);
  });
  announce(rooms, {}, account, device, "restored", ids, index);
  tracker.mock.restore();
  assert.deepEqual(reads, [200, 15]);
  assert.equal(first.length, 2);
  assert.equal(encoded, first.length);
  assert.deepEqual(second, first);
  assert.deepEqual(excluded, []);
  const frames = first.map(text => JSON.parse(text));
  assert.ok(frames.every(isUpdateFrame));
  assert.deepEqual(frames.flatMap(frame => frame.data.restored), events);
  first.length = 0;
  second.length = 0;
  announce(rooms, { viewerMaxBufferBytes: 500 }, account, device, "removed", ids, index);
  assert.ok(first.length > 2 && first.every(data => Buffer.byteLength(data) <= 500));
  assert.deepEqual(second, first);
  assert.deepEqual(first.flatMap(data => JSON.parse(data).data.removed), ids);
  assert.deepEqual(reads, [200, 15]);

  first.length = 0;
  second.length = 0;
  rooms.sessionPolicy = () => ({ revision: "b".repeat(32), fenced: true });
  stored.set(ids[20], { deleted: true, updatedAt: 30 });
  stored.delete(ids[201]);
  announce(rooms, {}, account, device, "removed", ids, index);
  assert.deepEqual(reads, [200, 15, 200, 15]);
  assert.equal(first.length, 1);
  assert.deepEqual(JSON.parse(first[0]).data.removed, [ids[20]]);
  assert.deepEqual(second, first);
  assert.deepEqual(excluded, []);
});
