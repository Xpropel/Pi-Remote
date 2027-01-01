"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { temporaryDirectories } = require("./helpers/temp-dirs.js");
const { RoomStore } = require("../relay/store.js");
const { inspectPage, mayRead } = require("../relay/store/searchPrivacy");

const tmpDir = temporaryDirectories("pi-store-directory-");
const target = { accountId: "admin", deviceId: "desk", cwd: "/work", project: "/work", platform: "linux" };
const device = { id: target.deviceId, platform: target.platform };
const header = JSON.stringify({ k: "meta", seq: 0, rev: "123456789abc" }) + "\n";
const keyMeta = (wrap) => ({ enc: 1, ackFp: "b".repeat(16), rckWrap: wrap });
const meta = (wrap) => JSON.stringify({ k: "meta", seq: 2, rev: "123456789abc", ...keyMeta(wrap) }) + "\n";

function open(t, root = tmpDir(), opts = {}) {
  const store = new RoomStore(root, { persist: true, prewarm: false, maxRoomFileBytes: 256, ...opts });
  t.after(() => store.close());
  const dir = store._ownedDir(target);
  fs.mkdirSync(dir, { recursive: true });
  const file = (id, suffix = "jsonl") => join(dir, id + "." + suffix);
  const scope = { store, accountId: target.accountId, rooms: { peek() { return null; } } };
  const check = async (...ids) => {
    const rows = ids.map(id => ({ id, cwd: target.cwd }));
    const result = await inspectPage(scope, device, rows, new AbortController().signal);
    return (id) => mayRead(scope, result, id, new Map());
  };
  return { store, dir, file, scope, check };
}

for (const source of ["active", "middle", "manifest"]) {
  test("a cold key probe notices a replacement with equal length and mtime in the " + source, t => {
    const { store, file } = open(t);
    const id = "work";
    store.bindTranscript(id, target);
    const other = source === "middle" ? file(id, "0002.jsonl") :
      source === "manifest" ? file(id, "index.json") : file(id);
    if (source === "middle") {
      fs.writeFileSync(file(id, "0001.jsonl"), header);
      fs.writeFileSync(file(id, "0003.jsonl"), header);
    }
    fs.writeFileSync(file(id), header);
    const when = new Date("2025-01-01T00:00:00Z");
    function replace(wrap) {
      const content = source === "manifest" ? JSON.stringify({ v: 1, room: id, segments: [], ...keyMeta(wrap) }) : meta(wrap);
      fs.writeFileSync(other + ".new", content);
      fs.utimesSync(other + ".new", when, when);
      fs.renameSync(other + ".new", other);
    }
    replace("A");
    const old = fs.statSync(other);
    assert.deepEqual(store.encInfo(id), keyMeta("A"));
    replace("B");
    assert.equal(fs.statSync(other).mtimeMs, old.mtimeMs);
    assert.equal(fs.statSync(other).size, old.size);
    assert.deepEqual(store.encInfo(id), keyMeta("B"));
    assert.equal(store.rooms.size, 0);
  });
}

test("roster, archive, and first opens reuse names and recheck each selected file", async t => {
  const { store, dir, file, check } = open(t);
  const ids = Array.from({ length: 64 }, (_, i) => "work-" + i);
  for (const id of ids) {
    store.bindTranscript(id, target);
    fs.writeFileSync(file(id), header);
  }
  await store.prewarmReady();
  let calls = 0;
  for (const [obj, op] of [[fs, "readdirSync"], [fs.promises, "readdir"]]) {
    const real = obj[op];
    t.mock.method(obj, op, function (root, ...args) {
      if (root === dir) calls++;
      return real.call(this, root, ...args);
    });
  }
  for (const id of ids) {
    assert.equal(store.encInfo(id), null);
    assert.equal(store.capInfo(id), null);
    assert.equal(store.hasTranscript(id, target), true);
    assert.ok(store.lastActivityOf(id));
  }
  const ok = await check(...ids);
  assert.ok(ids.every(ok));
  fs.appendFileSync(file(ids[0]), meta("updated"));
  assert.equal(ok(ids[0]), false);
  assert.equal((await check(ids[0]))(ids[0]), false);
  assert.deepEqual(store.encInfo(ids[0]), keyMeta("updated"));
  fs.appendFileSync(file(ids[0]), " ".repeat(256));
  assert.equal(store.capInfo(ids[0]).capped, true);
  assert.equal(store.rooms.size, 0);
  for (const id of ids.slice(1)) assert.equal(store.info(id).exists, true);
  assert.equal(calls, 1);
});

test("a new migration, first append or segment is discovered after a warmed lookup", async t => {
  const { store, dir, file, check } = open(t);
  const nextFsTick = () => process.platform === "win32" ? new Promise(resolve => setTimeout(resolve, 30)) : Promise.resolve();
  const id = "work.0";
  const rev = "abbacedde123";
  store.bindTranscript(id, target);
  fs.writeFileSync(file(id), header);
  const ok = await check(id);
  assert.equal(ok(id), true);
  const old = fs.statSync(dir);
  await nextFsTick();
  const stage = join(dir, `.migrate!${id}!${rev}!new.tmp`);
  const retired = join(dir, `.migrate!${id}!${rev}!0001.jsonl.tmp`);
  const partial = join(dir, `.append!${id}!${rev}.tmp`);
  const page = join(dir, `.incoming!${id}!${rev}.tmp`);
  for (const f of [stage, partial, page]) fs.writeFileSync(f, "not committed");
  fs.writeFileSync(retired, meta("kept"));
  fs.utimesSync(dir, old.atime, old.mtime);
  assert.equal(ok(id), false);
  assert.equal((await check(id))(id), false);
  assert.deepEqual(store.encInfo(id), keyMeta("kept"));
  for (const f of [retired, stage, partial, page]) assert.ok(!fs.existsSync(f));
  assert.equal(fs.readFileSync(file(id, "0001.jsonl"), "utf8"), meta("kept"));
  await nextFsTick();
  fs.unlinkSync(file(id, "0001.jsonl"));
  assert.equal(store.encInfo(id), null);
  await nextFsTick();
  fs.writeFileSync(file(id, "0002.jsonl"), meta("new"));
  assert.deepEqual(store.encInfo(id), keyMeta("new"));
  assert.equal((await check(id))(id), false);
});

test("a numbered active transcript also belongs to the shorter id as a segment", async t => {
  const { store, file, check } = open(t);
  const ids = ["a", "a.9999", "a.99", "a.99990", "a.9999.0001", "b.0000", "b"];
  for (const id of ids) {
    store.bindTranscript(id, target);
    fs.writeFileSync(file(id), header);
  }
  for (const id of ["a.9999", "b.0000"]) fs.appendFileSync(file(id), meta("sealed"));
  const result = await check(...ids);
  assert.deepEqual(ids.map(result), [false, false, true, true, true, false, false]);
  for (const id of ids) assert.equal(!!store.encInfo(id), !result(id));
});


test("startup lists each workspace once, skips private account records, and reuses names for the first viewer", async t => {
  const root = tmpDir();
  const { store: writer, dir, file } = open(t, root);
  await writer.close();
  const account = join(root, "private", "settings");
  fs.mkdirSync(account, { recursive: true });
  const old = join(account, "identity.ckpt.json.123.bad.tmp");
  const orphan = join(dir, "work.ckpt.json.123.bad.tmp");
  for (const name of [old, orphan]) {
    fs.writeFileSync(name, "old");
    fs.utimesSync(name, 1, 1);
  }
  for (let i = 0; i < 260; i++) fs.writeFileSync(file("a" + i), header);
  const visited = [];
  const orig = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", function (folder, ...rest) {
    visited.push(folder);
    return orig.call(this, folder, ...rest);
  });
  const { store } = open(t, root, { prewarm: true, accountsDir: join(root, "private") });
  await store.prewarmReady();
  assert.equal(visited.filter(item => item === dir).length, 1);
  assert.ok(!visited.includes(account));
  assert.ok(fs.existsSync(old));
  assert.ok(!fs.existsSync(orphan));
  assert.equal(store._roomDirs.size, 0);
  const { store: fresh } = open(t, root, { prewarm: true, accountsDir: join(root, "private") });
  await fresh.prewarmReady();
  const original = fs.readdirSync;
  let repeated = 0;
  t.mock.method(fs, "readdirSync", function (folder, ...rest) {
    if (folder === dir) repeated++;
    return original.call(this, folder, ...rest);
  });
  for (const id of ["a259", "a2", "a9", "a10"]) {
    assert.ok(fresh.bindTranscript(id, target));
    assert.ok(fresh.exists(id));
  }
  assert.equal(repeated, 0);
});

test("prewarm uses all segments, resolves ambiguous paths normally and skips unsupported layouts", async t => {
  const root = tmpDir();
  const { store: writer, dir, file } = open(t, root);
  await writer.close();
  fs.writeFileSync(file("segmented"), header);
  fs.writeFileSync(file("segmented", "0001.jsonl"), header);
  fs.writeFileSync(file("duplicate"), header + header);
  fs.writeFileSync(join(root, "duplicate.jsonl"), header);
  fs.writeFileSync(join(dir, "..", "skipped.jsonl"), header + header);
  fs.mkdirSync(join(dir, "fake.jsonl"));
  const { store } = open(t, root, { prewarm: true, prewarmMinBytes: Buffer.byteLength(header) + 1 });
  const original = store._prewarmCandidates;
  let found;
  t.mock.method(store, "_prewarmCandidates", async function () {
    found = await original.call(this);
    return [];
  });
  await store.prewarmReady();
  assert.equal(found.length, 2);
  assert.equal(found.find(r => r.id === "duplicate").dir, null);
  const segmented = found.find(r => r.id === "segmented");
  assert.equal(segmented.dir, dir);
  assert.equal(segmented.size, 2 * Buffer.byteLength(header));
});

test("shutdown drains a directory read but performs no subsequent cleanup or speculative open", async t => {
  const root = tmpDir();
  const { store: initial, dir } = open(t, root);
  await initial.close();
  const orphan = join(dir, "work.index.json.123.abcdef.tmp");
  fs.writeFileSync(orphan, "pending");
  fs.utimesSync(orphan, 1, 1);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = fs.promises.readdir;
  t.mock.method(fs.promises, "readdir", async function (folder, ...rest) {
    if (folder === dir) {
      started.resolve();
      await release.promise;
    }
    return original.call(this, folder, ...rest);
  });
  const { store } = open(t, root, { prewarm: true });
  await Promise.race([started.promise, store.prewarmReady().then(() => {
    if (!store._closing) throw new Error("startup did not enter the workspace");
  })]);
  let closed = false;
  const closing = store.close().then(() => { closed = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
  } finally { release.resolve(); }
  await closing;
  assert.equal(fs.readFileSync(orphan, "utf8"), "pending");
  assert.equal(store.rooms.size, 0);
});

test("an in-flight directory scan is shared only while an authorized consumer still waits", async t => {
  const { store, dir, file, scope } = open(t);
  await store.prewarmReady();
  fs.writeFileSync(file("a"), header);
  fs.writeFileSync(file("b"), meta("B"));
  const origin = fs.promises.readdir;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  t.mock.method(fs.promises, "readdir", async function (folder, ...rest) {
    if (folder === dir) {
      calls++;
      started.resolve();
      await release.promise;
    }
    return origin.call(this, folder, ...rest);
  });
  const first = new AbortController(), second = new AbortController();
  const run = (id, controller) => inspectPage(scope, device, [{ id, cwd: target.cwd }], controller.signal);
  const a = run("a", first);
  await started.promise;
  const b = run("b", second);
  release.resolve();
  const [ca, cb] = await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.equal(mayRead(scope, ca, "a", new Map()), true);
  assert.equal(mayRead(scope, cb, "b", new Map()), false);
  assert.equal(mayRead(scope, ca, "b", new Map()), false);
});

test("pending disk operations remain charged after the first cancelled worker stops", async t => {
  const { store, file, scope } = open(t);
  await store.prewarmReady();
  fs.writeFileSync(file("slow"), header);
  fs.writeFileSync(file("fast"), header);
  const gate = Promise.withResolvers();
  const firstDone = Promise.withResolvers();
  const read = fs.promises.open;
  const controller = new AbortController();
  let arrived = 0;
  const both = Promise.withResolvers();
  t.mock.method(fs.promises, "open", async function (name, ...rest) {
    if (name === file("slow") || name === file("fast")) {
      if (++arrived === 2) both.resolve();
      await both.promise;
      if (name === file("slow")) await gate.promise;
      else {
        controller.abort();
        firstDone.resolve();
        throw new Error("cancelled");
      }
    }
    return read.call(this, name, ...rest);
  });
  let settled = false;
  const result = inspectPage(scope, device, ["slow", "fast"].map(id => ({ id, cwd: target.cwd })),
    controller.signal).then(() => "unexpected", error => error.name).finally(() => { settled = true; });
  try {
    await Promise.race([firstDone.promise, result]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
  } finally { gate.resolve(); }
  assert.equal(await result, "AbortError");
});

function retentionFixture(t) {
  const { dir, store, file } = open(t);
  const rooms = { map: new Map(), peek(id) { return this.map.get(id); } };
  const options = { dataDir: store.dir, rooms, store, retentionDays: 30 };
  const old = (id, suffix) => {
    const name = file(id, suffix);
    fs.writeFileSync(name, header);
    fs.utimesSync(name, 1, 1);
    return name;
  };
  return { dir, file, store, options, rooms, old };
}

test("retention preserves an older sealed prefix when a current active file appears during the walk", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { store, file, old, options } = retentionFixture(t);
  await store.prewarmReady();
  const first = old("a", "0001.jsonl");
  for (let i = 0; i < 240; i++) fs.writeFileSync(file("z" + i), header);
  const stat = fs.statSync;
  const lstat = fs.lstatSync;
  let restored = false;
  function stageRestore(fn, name, rest) {
    const version = fn(name, ...rest);
    if (name === first && !restored) {
      restored = true;
      queueMicrotask(() => fs.writeFileSync(file("a"), meta("new")));
    }
    return version;
  }
  t.mock.method(fs, "statSync", (name, ...rest) => stageRestore(stat, name, rest));
  t.mock.method(fs, "lstatSync", (name, ...rest) => stageRestore(lstat, name, rest));
  assert.equal(await sweepInBackground(options), 0);
  assert.equal(restored, true);
  assert.equal(fs.readFileSync(file("a"), "utf8"), meta("new"));
  assert.equal(fs.readFileSync(first, "utf8"), header);
});

test("retention never separates a migration from its active generation or expires an active numbered room", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { dir, store, options, old, rooms } = retentionFixture(t);
  await store.prewarmReady();
  const protectedFiles = [];
  for (const [i, kind] of ["migrate", "incoming", "append"].entries()) {
    const id = "editing-" + i;
    protectedFiles.push(old(id));
    const marker = join(dir, "." + kind + "!" + id + "!aabbccddeeff" + (i ? "" : "!new") + ".tmp");
    fs.writeFileSync(marker, "pending");
    protectedFiles.push(marker);
  }
  protectedFiles.push(old("current.0001"));
  rooms.map.set("current.0001", { online: true, viewers: new Set() });
  const unrelated = old("archived");
  assert.equal(await sweepInBackground(options), 1);
  assert.equal(fs.existsSync(unrelated), false);
  for (const name of protectedFiles) assert.equal(fs.existsSync(name), true);
});

test("retention leaves a lone legacy numbered file when neither name has an owner", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { store, options, old } = retentionFixture(t);
  await store.prewarmReady();
  const legacy = old("uncertain.0001");
  const other = old("other");
  assert.equal(await sweepInBackground(options), 1);
  assert.equal(fs.readFileSync(legacy, "utf8"), header);
  assert.equal(fs.existsSync(other), false);
});

test("a stale index alone cannot make an orphaned numbered transcript eligible for expiry", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { store, options, old } = retentionFixture(t);
  await store.prewarmReady();
  const legacy = old("uncertain.0001");
  const wrong = old("uncertain", "index.json");
  const raw = JSON.stringify({ v: 1, room: "unrelated", segments: [{ file: "uncertain.0001.jsonl", bytes: Buffer.byteLength(header) }] });
  fs.writeFileSync(wrong, raw);
  assert.equal(await sweepInBackground(options), 0);
  assert.equal(fs.readFileSync(legacy, "utf8"), header);
  assert.equal(fs.readFileSync(wrong, "utf8"), raw);
});

test("aged numbered and regular rooms with independent active files expire separately", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { activeFileName } = require("../relay/store/fileNames");
  const { store, dir, options, old, rooms } = retentionFixture(t);
  await store.prewarmReady();
  const parent = old("topic");
  const part = old("topic", "0001.jsonl");
  const child = join(dir, activeFileName("topic.0001"));
  fs.writeFileSync(child, header);
  fs.utimesSync(child, 1, 1);
  rooms.map.set("topic.0001", { online: true, viewers: new Set() });
  assert.equal(await sweepInBackground(options), 1);
  assert.equal(fs.existsSync(parent), false);
  assert.equal(fs.existsSync(part), false);
  assert.equal(fs.readFileSync(child, "utf8"), header);
  rooms.map.clear();
  assert.equal(await sweepInBackground(options), 1);
  assert.equal(fs.existsSync(child), false);
});

test("a background expiry pass never synchronously lists workspaces or loses later batches to its own changes", async t => {
  const { sweepInBackground } = require("../relay/retention");
  const { dir, store, options, old } = retentionFixture(t);
  await store.prewarmReady();
  for (let i = 0; i < 177; i++) old("r" + i);
  let syncReads = 0;
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", function (folder, ...rest) {
    if (folder === dir) syncReads++;
    return original.call(this, folder, ...rest);
  });
  assert.equal(await sweepInBackground(options), 177);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(syncReads, 0);
});

for (const prewarm of [true, false]) {
  test("a foreground privacy check shares the startup walk with prewarming " + (prewarm ? "on" : "off"), async t => {
    const { store, dir, file, check } = open(t, undefined, { prewarm });
    fs.writeFileSync(file("visible"), header);
    fs.writeFileSync(file("private"), meta("private"));
    const started = Promise.withResolvers(), release = Promise.withResolvers(), joined = Promise.withResolvers();
    const read = fs.promises.readdir, stat = fs.promises.lstat;
    let calls = 0;
    t.mock.method(fs.promises, "readdir", async function(folder, ...args) {
      if (folder === dir) {
        calls++;
        started.resolve();
        await release.promise;
      }
      return read.call(this, folder, ...args);
    });
    t.mock.method(fs.promises, "lstat", async function (path, ...args) {
      const result = await stat.call(this, path, ...args);
      // Let the foreground reader inspect the same directory version and
      // start its lookup before the constructor receives the directory.
      if (path === dir && calls) setImmediate(joined.resolve);
      return result;
    });
    await started.promise;
    const inspecting = check("visible", "private");
    try { await joined.promise; } finally { release.resolve(); }
    const maySee = await inspecting;
    await store.prewarmReady();
    assert.equal(calls, 1, "one physical directory read");
    assert.equal(maySee("visible"), true);
    assert.equal(maySee("private"), false);
  });
}

test("single transcripts and absent IDs need only one binary search in a large directory", () => {
  const { selected } = require("../relay/store/roomDirectory");
  const rows = Array.from({ length: 32768 }, (_, i) => "sample-" + String(i).padStart(5, "0") + ".jsonl");
  for (const header of [[], [".DS_Store"], ["--workspace--", ".DS_Store", ".notes"]]) {
    const names = header.concat(rows);
    for (const present of [false, true]) {
      let calls = 0;
      const view = { length: names.length, at(index) { calls++; return names.at(index); } };
      const key = present ? "sample-10562" : "sample-10562-missing";
      assert.deepEqual(selected(view, key), present ? [key + ".jsonl"] : []);
      assert.ok(calls <= 24, "one ordered lookup should suffice, observed " + calls);
    }
  }
});

test("adjacent segments, checkpoint and index reuse the same directory position", () => {
  const { selected } = require("../relay/store/roomDirectory");
  const files = [".jsonl", ".index.json", ".ckpt.json", ".0001.jsonl", ".0002.jsonl"].map(x => "room" + x);
  const names = [...files, ...Array.from({ length: 16384 }, (_, i) => "w-" + i + ".jsonl")].sort();
  let reads = 0;
  const probe = { get length() { return names.length; }, at(index) { reads++; return names.at(index); } };
  assert.deepEqual(selected(probe, "room"), files);
  assert.ok(reads <= 28, "segments and neighboring metadata should take one lookup, observed " + reads);
  // A long run of unrelated IDs with the same prefix should be skipped.
  names.push(...Array.from({ length: 12000 }, (_, i) => "room.extra-" + i + ".jsonl"));
  names.sort();
  reads = 0;
  assert.deepEqual(selected(probe, "room"), files);
  assert.ok(reads <= 50, "sibling names should not force a linear scan");
});

test("metadata, pending markers and numbered files remain distinct in a shared directory", () => {
  const { selected } = require("../relay/store/roomDirectory");
  for (const tag of [".append!", ".migrate!", ".incoming!"]) {
    for (const rest of ["", "!resume.tmp"]) {
      for (const count of [0, 2, 50]) {
        const names = Array.from({ length: count }, (_, i) => ".asset-" + i);
        names.push(".DS_Store", ".note", "index.json", "room.jsonl", "room-long.jsonl",
          "room.ckpt.json", "room.index.json", "room.0000.jsonl", "room.9999.jsonl",
          "room.001.jsonl", "room.00000.jsonl", "room.0001.jsonl.tmp", tag + "room extra", tag + "room" + rest);
        names.sort();
        assert.equal(selected(names, "room"), null);
        assert.deepEqual(selected(names, "room-long"), ["room-long.jsonl"]);
        assert.deepEqual(selected(names, "room.9999"), ["room.9999.jsonl"]);
        names.splice(names.indexOf(tag + "room" + rest), 1);
        assert.deepEqual(selected(names, "room"), [
          "room.jsonl", "room.index.json", "room.ckpt.json", "room.0000.jsonl", "room.9999.jsonl",
        ]);
      }
    }
  }
});
