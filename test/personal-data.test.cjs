"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { configure } = require("../deploy/personal.cjs");
const { AccountIndex, safeKey } = require("../relay/index.js");
const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock.js");
const { observation } = require("./helpers/catalog.cjs");
const { ADMIN_TOKEN, genDeviceKeys, pairDeviceWithKeys, deviceKeyAuth, genViewerKeys,
  registerViewer, viewerKeyAuth } = require("./helpers/key-room.cjs");

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "private-data-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = join(home, "app"), backup = join(home, "private copy 记录"), out = join(home, "new data");
  const data = join(root, "data"), accounts = join(data, "accounts"), rooms = join(data, "rooms");
  for (const dir of [accounts, rooms, join(root, "relay"), join(root, "web")]) fs.mkdirSync(dir, { recursive: true });
  const marker = "local-only-" + randomUUID();
  fs.writeFileSync(join(root, "relay", "config.json"), JSON.stringify({ adminToken: marker }));
  fs.writeFileSync(join(root, ".env"), "NAME=" + marker);
  const env = {};
  const logs = [];
  const run = (...args) => configure({ root, args, env, run() { assert.fail("unexpected install"); }, write: line => logs.push(line) });
  return { home, root, data, accounts, rooms, backup, out, env, logs, marker, run };
}

function inventory(dir) {
  const state = [];
  function walk(folder, relative) {
    for (const entry of fs.readdirSync(folder).sort()) {
      const file = join(folder, entry);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file, relative + "/" + entry);
      else state.push([relative + "/" + entry, Math.round(stat.mtimeMs), stat.size, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]);
    }
  }
  walk(dir, "");
  return state;
}

test("an offline personal copy restores viewer and computer identities, sharing, SQLite catalogs and history in a second relay", async t => {
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const { root, rooms, accounts, backup, data, out, run, logs, marker } = fixture(t);
  const config = { dataDir: rooms, accountsDir: accounts, adminToken: ADMIN_TOKEN, viewerToken: randomUUID(),
    localToken: randomUUID(), persistTranscripts: true };
  const app = await openDataRelay(config);
  const { index, store } = app.relay;
  const deviceId = "work-computer", viewerId = "owner";
  const deviceKeys = genDeviceKeys(), viewerKeys = genViewerKeys();
  try {
    const peer = await app.connect();
    assert.equal(peer.auth.transcriptPersistence, true);
    const admin = { frames: [peer.auth], send: peer.send, type: (type, match) => peer.next(m => m.type === type && match(m)) };
    await pairDeviceWithKeys(app.relay, admin, deviceId, deviceKeys);
    assert.ok((await registerViewer(admin, { keys: viewerKeys, viewerId, id: "viewer1", admin: true })).ok);
    index.upsertDevice("admin", { id: deviceId, sessionAccess: "projects", platform: "linux", projects: ["/work"] });
    const publish = index.applyManifest("admin", deviceId, {
      updatedAt: 17, sessions: [observation({ id: "file-one", name: "Demo", cwd: "/work" })],
    }, Date.now(), { root: "/sessions", coverage: "listed", platform: "linux" });
    assert.ok(publish.ok, publish.reason);
    const owner = { accountId: "admin", deviceId, platform: "linux", cwd: "/work", project: "/work" };
    assert.ok(store.bindTranscript("file-one", owner));
    store.seedOrMerge("file-one", [{ role: "user", content: "A private test conversation" }]);
    store.flushAll();
    assert.throws(() => run("--backup", backup), { code: "running" });
    assert.ok(!fs.existsSync(backup));
  } finally { await app.close(); }
  const source = inventory(data);
  assert.ok(source.some(([name]) => name.endsWith(".sqlite")));
  assert.ok(source.some(([name]) => name.endsWith(".pi-remote-profile.json")));
  const created = run("--backup=" + backup, "--json");
  assert.equal(created.ok, true);
  assert.equal(created.catalogs, 1);
  assert.ok(created.registries >= 3);
  assert.equal(created.files, source.length);
  assert.match(created.sha256, /^[a-f0-9]{64}$/);
  const archived = inventory(join(backup, "data"));
  assert.equal(archived[0][0], "/.pi-remote-offline-backup");
  assert.deepEqual(archived.slice(1), source);
  const contents = inventory(backup);
  await assert.rejects(async () => {
    const accidental = await openDataRelay({ ...config, dataDir: join(backup, "data/rooms"),
      accountsDir: join(backup, "data/accounts") });
    await accidental.close();
  }, { code: "BACKUP_DIRECTORY" });
  assert.throws(() => run("--backup", join(root, "copy-again"), "--data", join(backup, "data")), { code: "backup_source" });
  const verified = run("--verify-backup", backup, "--expect=" + created.sha256);
  assert.equal(verified.sha256, created.sha256);
  assert.equal(verified.files, source.length);
  const restored = run("--restore-backup", backup, "--out", out, "--expect", created.sha256);
  assert.equal(restored.sha256, created.sha256);
  assert.deepEqual(inventory(backup), contents);
  assert.deepEqual(inventory(out), source);
  assert.deepEqual(inventory(data), source);
  assert.ok(fs.existsSync(join(root, ".env")));
  const publicReport = logs.join("\n") + fs.readFileSync(join(backup, "manifest.json"), "utf8");
  for (const text of [root, marker, viewerId, deviceId, config.viewerToken, "private test conversation"]) {
    assert.equal(publicReport.includes(text), false);
  }
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(backup).mode & 0o077, 0);
    for (const [name] of contents) assert.equal(fs.statSync(join(backup, name)).mode & 0o077, 0);
  }
  const reopened = await openDataRelay({ ...config, dataDir: join(out, "rooms"), accountsDir: join(out, "accounts") });
  try {
    const login = await viewerKeyAuth(reopened.relay, viewerId, viewerKeys);
    assert.equal(login.result.viewerAdmin, true);
    assert.equal(login.result.transcriptPersistence, true);
    login.conn.close();
    const host = await deviceKeyAuth(reopened.relay, deviceId, deviceKeys);
    assert.equal(host.result.deviceId, deviceId);
    host.conn.close();
    const viewer = await reopened.connect();
    const list = await viewer.call("sessions.list", { deviceId });
    assert.equal(list.total, 1);
    assert.equal(list.sessions[0].name, "Demo");
    assert.deepEqual(reopened.relay.index.sessionPolicy("admin", deviceId).projects, ["/work"]);
    assert.equal(reopened.relay.store.recent("file-one").messages[0].content, "A private test conversation");
  } finally { await reopened.close(); }
  assert.deepEqual(inventory(data), source, "using the restored directory never changes the original");
});

test("a personal viewer receives the effective current transcript setting, independent of older files", async t => {
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const { rooms, accounts, marker } = fixture(t);
  const previous = await openDataRelay({ dataDir: rooms, accountsDir: accounts, persistTranscripts: true });
  try {
    assert.ok(previous.relay.store.bindTranscript("existing", {
      accountId: "admin", deviceId: "desk", platform: "linux", cwd: "/work", project: "/work",
    }));
    previous.relay.store.seedOrMerge("existing", [{ role: "user", content: marker }]);
    previous.relay.store.flushAll();
  } finally { await previous.close(); }
  const history = inventory(rooms);
  assert.ok(history.some(([name]) => name.endsWith("existing.jsonl")));
  for (const persistTranscripts of [false, true, false]) {
    const app = await openDataRelay({ dataDir: rooms, accountsDir: accounts, persistTranscripts });
    try {
      const viewer = await app.connect(["prefs.sync"]);
      assert.equal(viewer.auth.transcriptPersistence, persistTranscripts);
      assert.equal(JSON.stringify(viewer.auth).includes(marker), false);
      const health = await (await fetch("http://127.0.0.1:" + app.relay.viewerPort + "/healthz")).json();
      assert.equal(Object.hasOwn(health, "transcriptPersistence"), false);
    } finally { await app.close(); }
    assert.deepEqual(inventory(rooms), history);
  }
});

test("backup holds both directory leases, honors configured split paths and leaves setup alone", t => {
  const { home, accounts, rooms, backup, env, run, root } = fixture(t);
  const alternate = join(home, "custom");
  fs.mkdirSync(alternate);
  env.PI_REMOTE_ACCOUNTS_DIR = alternate;
  fs.writeFileSync(join(alternate, ".relay-id"), "e".repeat(32));
  fs.writeFileSync(join(accounts, "not-this-copy"), "other");
  const locks = acquireDataDirLock(alternate);
  try { assert.throws(() => run("--backup", backup), { code: "running" }); }
  finally { releaseDataDirLock(locks); }
  assert.ok(!fs.existsSync(join(rooms, ".relay.lock")));
  assert.ok(!fs.existsSync(backup));
  assert.throws(() => run("--backup", join(rooms, "new")), { code: "destination" });
  assert.throws(() => run("--backup", join(root, "web", "public")), { code: "destination" });
  assert.equal(run("--backup", backup).files, 1);
  assert.ok(fs.existsSync(join(backup, "data/accounts/.relay-id")));
  assert.throws(() => run("--backup", backup), { code: "destination" });
  assert.throws(() => run("--restore-backup", backup, "--out", join(backup, "data/new")), { code: "destination" });
  assert.throws(() => run("--restore-backup", backup, "--out", rooms), { code: "destination" });
  assert.throws(() => run("--restore-backup", backup, "--out", join(rooms, "nested")), { code: "destination" });
  const hosted = join(home, "served");
  fs.mkdirSync(hosted);
  fs.writeFileSync(join(root, "relay", "config.json"), JSON.stringify({ webRoot: hosted }));
  assert.throws(() => run("--restore-backup", backup, "--out", join(hosted, "public")), { code: "destination" });
  assert.ok(!fs.existsSync(join(root, ".personal-setup.lock")));
});

test("verification rejects missing, extra, changed and retimed data without creating restore output", t => {
  const { rooms, backup, out, run } = fixture(t);
  fs.writeFileSync(join(rooms, "kept.jsonl"), Buffer.alloc(2 * 1024 * 1024 + 3, 13));
  const report = run("--backup", backup);
  const target = join(backup, "data", "rooms", "kept.jsonl");
  const before = fs.statSync(target);
  const restore = () => run("--restore-backup", backup, "--out", out);
  assert.throws(() => run("--verify-backup", backup, "--expect", "0".repeat(64)), { code: "integrity" });
  fs.utimesSync(target, 1, 1);
  assert.throws(restore, { code: "integrity" });
  fs.utimesSync(target, before.atime, before.mtime);
  fs.mkdirSync(target + ".extra");
  assert.throws(restore, { code: "integrity" });
  fs.rmdirSync(target + ".extra");
  assert.equal(run("--verify-backup", backup).sha256, report.sha256);
  fs.writeFileSync(target, Buffer.alloc(before.size, 14));
  fs.utimesSync(target, before.atime, before.mtime);
  assert.throws(restore, { code: "integrity" });
  fs.unlinkSync(target);
  assert.throws(restore, { code: "integrity" });
  assert.ok(!fs.existsSync(out));
});

test("a short write, a changed source or an interrupted restore can never publish a verified copy", t => {
  const { rooms, home, backup, out, run } = fixture(t);
  const original = join(rooms, "record.jsonl");
  fs.writeFileSync(original, Buffer.alloc(500000, 4));
  const bad = join(home, "bad");
  const write = fs.writeSync;
  let interrupted = false;
  const fault = t.mock.method(fs, "writeSync", function (fd, buffer, ...args) {
    if (!interrupted && buffer.length === 256 * 1024) {
      interrupted = true;
      return 0;
    }
    return write.call(this, fd, buffer, ...args);
  });
  try { assert.throws(() => run("--backup", bad), { code: "io" }); }
  finally { fault.mock.restore(); }
  assert.ok(interrupted);
  assert.throws(() => run("--verify-backup", bad), { code: "incomplete" });
  assert.equal(fs.statSync(original).size, 500000);
  const unstable = join(home, "unstable");
  const read = fs.readSync;
  let changed = false;
  const editing = t.mock.method(fs, "readSync", function (fd, buf, ...args) {
    const bytes = read.call(this, fd, buf, ...args);
    if (!changed && buf.length === 256 * 1024) {
      changed = true;
      fs.appendFileSync(original, "more");
    }
    return bytes;
  });
  try { assert.throws(() => run("--backup", unstable), { code: "changed" }); }
  finally { editing.mock.restore(); }
  assert.ok(!fs.existsSync(join(unstable, "manifest.json")));
  run("--backup", backup);
  const setTimes = fs.futimesSync;
  const stop = t.mock.method(fs, "futimesSync", (...args) => {
    setTimes(...args);
    throw Object.assign(new Error("simulated I/O error"), { code: "EIO" });
  });
  try { assert.throws(() => run("--restore-backup", backup, "--out", out), { code: "io" }); }
  finally { stop.mock.restore(); }
  assert.ok(fs.existsSync(join(out, ".pi-remote-restore-incomplete")));
  assert.throws(() => acquireDataDirLock(join(out, "accounts")), { code: "RESTORE_INCOMPLETE" });
  assert.throws(() => run("--backup", join(home, "invalid"), "--data", out), { code: "incomplete" });
  assert.throws(() => run("--restore-backup", backup, "--out", out), { code: "destination" });
  if (process.platform !== "win32") {
    const link = join(home, "linked-account");
    fs.symlinkSync(join(out, "accounts"), link);
    assert.throws(() => acquireDataDirLock(link), { code: "RESTORE_INCOMPLETE" });
  }
  assert.ok(run("--verify-backup", backup).ok);
});

test("offline data maintenance refuses linked files, linked folders and incomplete session databases", t => {
  const { rooms, accounts, root, home, backup, run } = fixture(t);
  const external = join(root, ".env"), link = join(rooms, "alias.jsonl");
  fs.linkSync(external, link);
  assert.throws(() => run("--backup", backup), { code: "files" });
  fs.unlinkSync(link);
  if (process.platform !== "win32") {
    fs.symlinkSync(root, link);
    assert.throws(() => run("--backup", join(home, "another")), { code: "files" });
    fs.unlinkSync(link);
  }
  const index = new AccountIndex(accounts);
  index.applyManifest("admin", "desk", { sessions: [observation("one")], updatedAt: 1 });
  index.release();
  const database = join(accounts, safeKey("admin"), "sessions", safeKey("desk") + ".sqlite");
  fs.writeFileSync(database + "-journal", "unsettled");
  assert.throws(() => run("--backup", join(home, "dirty")), { code: "catalog" });
  fs.unlinkSync(database + "-journal");
  fs.truncateSync(database, 25);
  assert.throws(() => run("--backup", join(home, "short")), { code: "catalog" });
  fs.unlinkSync(database);
  fs.writeFileSync(join(accounts, "index.jsonl"), '{"private":"damaged"}\n');
  assert.throws(() => run("--backup", join(home, "damaged")), { code: "credentials" });
});

test("the portable CLI verifies an explicit offline data root with JSON output and no setup or path disclosure", t => {
  const { data, backup, accounts, marker, home, run } = fixture(t);
  fs.writeFileSync(join(accounts, "extra"), marker);
  const source = resolve(__dirname, "../deploy/personal.cjs");
  function invoke(...args) {
    const result = spawnSync(process.execPath, ["--no-experimental-strip-types", source, ...args, "--json"],
      { cwd: home, env: { PATH: process.env.PATH, HOME: home, SystemRoot: process.env.SystemRoot }, encoding: "utf8" });
    assert.ok(!result.stdout.includes(home));
    assert.ok(!result.stdout.includes(marker));
    const reply = JSON.parse(result.stdout);
    assert.equal(result.status, reply.ok ? 0 : 1);
    return reply;
  }
  const created = invoke("--backup", backup, "--data", data);
  assert.ok(created.ok);
  assert.equal(invoke("--verify-backup", backup).sha256, created.sha256);
  assert.equal(invoke("--backup", backup, "--data", data).code, "destination");
  for (const args of [["--backup", backup, "--plan"], ["--backup"], ["--verify-backup", backup, "--out", data],
    ["--verify-backup", backup, "--data", data], ["--restore-backup", backup], ["--backup", backup, "--backup", data]]) {
    assert.throws(() => run(...args), { code: "options" });
  }
});

test("verification covers the creation date and the data files already copied when a later file is read", t => {
  const { rooms, accounts, backup, home, out, run } = fixture(t);
  const early = join(accounts, "a");
  fs.writeFileSync(early, "original");
  fs.writeFileSync(join(rooms, "later"), Buffer.alloc(750000, 7));
  const read = fs.readSync;
  let changed = false;
  const editing = t.mock.method(fs, "readSync", function (fd, buffer, ...args) {
    const size = read.call(this, fd, buffer, ...args);
    if (!changed && buffer.length === 256 * 1024 && size === buffer.length) {
      changed = true;
      fs.writeFileSync(early, "modified");
      fs.utimesSync(early, 2, 2);
    }
    return size;
  });
  const unstable = join(home, "earlier");
  try { assert.throws(() => run("--backup", unstable), { code: "changed" }); }
  finally { editing.mock.restore(); }
  assert.ok(changed);
  assert.ok(!fs.existsSync(join(unstable, "manifest.json")));
  const report = run("--backup", backup);
  changed = false;
  const verifyEditing = t.mock.method(fs, "readSync", function (fd, buffer, ...args) {
    const size = read.call(this, fd, buffer, ...args);
    if (!changed && buffer.length === 256 * 1024 && size === buffer.length) {
      changed = true;
      const first = join(backup, "data/accounts/a");
      fs.writeFileSync(first, "original");
      fs.utimesSync(first, 4, 4);
    }
    return size;
  });
  try { assert.throws(() => run("--verify-backup", backup), { code: "changed" }); }
  finally { verifyEditing.mock.restore(); }
  assert.ok(changed);
  const copy = join(backup, "data/accounts/a");
  fs.writeFileSync(copy, "modified");
  fs.utimesSync(copy, 2, 2);
  assert.equal(run("--verify-backup", backup).sha256, report.sha256);
  const manifest = join(backup, "manifest.json");
  const note = JSON.parse(fs.readFileSync(manifest, "utf8"));
  note.createdAt += 1;
  fs.writeFileSync(manifest, JSON.stringify(note));
  assert.throws(() => run("--verify-backup", backup, "--expect", report.sha256), { code: "integrity" });
  assert.throws(() => run("--restore-backup", backup, "--out", out, "--expect", report.sha256), { code: "integrity" });
  assert.ok(!fs.existsSync(out));
});

function preflight(t) {
  const { home, accounts, rooms, marker, data } = fixture(t);
  const index = new AccountIndex(accounts);
  const account = "private-account", device = "desk-private";
  index.touchAccount(account);
  assert.ok(index.upsertDevice(account, { id: device, platform: "linux", sessionAccess: "projects", projects: ["/work"] }).ok);
  assert.ok(index.applyManifest(account, device, { sessions: [observation({ id: "one", name: marker, cwd: "/work" })],
    updatedAt: 10 }, Date.now(), { root: "/sessions", platform: "linux", coverage: "listed" }).ok);
  index.release();
  const registered = join(accounts, safeKey(account));
  const file = join(registered, "sessions", safeKey(device) + ".sqlite");
  const registry = join(registered, "devices.jsonl");
  const source = resolve(__dirname, "../deploy/docker/pre-upgrade-check.cjs");
  function check(code, expected, ...args) {
    const before = inventory(data);
    const result = spawnSync(process.execPath, ["--no-experimental-strip-types", source, "--data-dir", rooms,
      "--accounts-dir", accounts, ...args], { cwd: home, encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: home, SystemRoot: process.env.SystemRoot,
    } });
    const output = result.stdout + result.stderr;
    for (const secret of [marker, home, account, device, file]) assert.equal(output.includes(secret), false);
    assert.equal(result.status, code, output);
    assert.match(output, expected);
    assert.deepEqual(inventory(data), before);
    if (code === 1) assert.doesNotMatch(output, /verification passed/);
  }
  return { data, accounts, rooms, check, file, registry, marker };
}

function operationFixtures(accounts) {
  const { Operations } = require("../relay/api/operations.js");
  const saved = new Operations(accounts);
  const client = { _state: { accountId: "admin", auth: "token" } };
  const request = () => ({ op: "profile.update", idempotencyKey: randomUUID(),
    params: { deviceId: "pc", ifRevision: "a".repeat(32), patch: { hideThinkingBlock: true } } });
  const edits = [request(), request()];
  try {
    saved.run(client, edits[0], { reply() {}, fail: assert.fail }, done => done.reply({ changed: true }));
    saved.run(client, edits[1], { reply: assert.fail, fail: assert.fail }, () => {});
  } finally { saved.close(); }
  return {
    file: saved.file,
    verify(directory) {
      const receipts = new Operations(directory);
      try {
        const results = [];
        for (const edit of edits) receipts.run(client, edit, {
          reply: assert.fail, fail: code => results.push(code),
        }, () => assert.fail("A stored request was dispatched again"));
        assert.deepEqual(results, ["already_applied", "result_unknown"]);
      } finally { receipts.close(); }
    },
  };
}

test("backup and restore check pending and committed operation receipts before publishing a copy", t => {
  const { data, accounts, home, backup, out, run, logs, marker } = fixture(t);
  const { file, verify } = operationFixtures(accounts);
  const before = inventory(data);
  const note = run("--backup", backup);
  assert.equal(run("--verify-backup", backup).sha256, note.sha256);
  assert.ok(run("--restore-backup", backup, "--out", out).ok);
  verify(join(out, "accounts"));
  assert.deepEqual(inventory(data), before);
  const destination = join(home, "unreadable");
  fs.writeFileSync(file, marker);
  assert.throws(() => run("--backup", destination), { code: "operations" });
  assert.ok(!fs.existsSync(join(destination, "manifest.json")));
  assert.equal(fs.readFileSync(file, "utf8"), marker);
  const retry = join(home, "rehearsal");
  fs.writeFileSync(join(backup, "data", "accounts", "operations.sqlite"), marker);
  assert.throws(() => run("--verify-backup", backup), { code: "operations" });
  assert.throws(() => run("--restore-backup", backup, "--out", retry), { code: "operations" });
  assert.ok(!fs.existsSync(retry));
  assert.ok(!logs.join(" ").includes(marker));
});

test("offline copies preserve pending relay cleanup and report counts without revealing individual sessions", t => {
  const { accounts, data, backup, out, run, logs, marker } = fixture(t);
  const { SessionCleanup } = require("../relay/sessionCleanup.js");
  const before = new SessionCleanup(accounts, "personal");
  assert.ok(before.begin("personal", "work-pc", [marker, "other-notes"]));
  const files = inventory(data);
  const created = run("--backup", backup, "--json");
  assert.equal(created.pendingRemovals, 2);
  assert.equal(run("--verify-backup", backup).pendingRemovals, 2);
  assert.equal(run("--restore-backup", backup, "--out", out).pendingRemovals, 2);
  assert.deepEqual(inventory(data), files);
  assert.deepEqual(inventory(out), files);
  const info = logs.join(" ") + fs.readFileSync(join(backup, "manifest.json"), "utf8");
  assert.match(info, /pending relay removals/i);
  for (const raw of [marker, "other-notes", "work-pc"]) assert.ok(!info.includes(raw));
  const restored = new SessionCleanup(join(out, "accounts"), "personal");
  assert.deepEqual(restored.pendingIds("personal", "work-pc"), [marker, "other-notes"]);
  const file = join(backup, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...manifest, pendingRemovals: 0 }));
  assert.throws(() => run("--verify-backup", backup), { code: "integrity" });
  // Existing snapshots acquired before this derived count still need
  // the journal contents verified independently.
  delete manifest.pendingRemovals;
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.equal(run("--verify-backup", backup).pendingRemovals, 2);
});

test("a damaged cleanup journal cannot pass backup, verification or restoration", t => {
  const { home, accounts, backup, out, run, logs, marker } = fixture(t);
  const { SessionCleanup } = require("../relay/sessionCleanup.js");
  const ledger = new SessionCleanup(accounts, "personal");
  assert.ok(ledger.begin("personal", "desk", ["notes"]));
  const doc = JSON.parse(fs.readFileSync(ledger.file, "utf8"));
  const destination = join(home, "incomplete");
  fs.writeFileSync(ledger.file, marker);
  assert.throws(() => run("--backup", destination), { code: "cleanup" });
  assert.ok(!fs.existsSync(join(destination, "manifest.json")));
  assert.equal(fs.readFileSync(ledger.file, "utf8"), marker);
  fs.writeFileSync(ledger.file, JSON.stringify(doc));
  assert.ok(run("--backup", backup).ok);
  const archived = join(backup, "data", "accounts", safeKey("personal"), "pending-removals.json");
  for (const invalid of [
    { ...doc, accountId: "other" },
    { ...doc, entries: [doc.entries[0], doc.entries[0]] },
    { ...doc, entries: [{ ...doc.entries[0], at: -1 }] },
  ]) {
    fs.writeFileSync(archived, JSON.stringify(invalid));
    assert.throws(() => run("--verify-backup", backup), { code: "cleanup" });
    assert.throws(() => run("--restore-backup", backup, "--out", out), { code: "cleanup" });
    assert.ok(!fs.existsSync(out));
  }
  assert.ok(!logs.join(" ").includes(marker));
});

test("container preflight counts pending relay removals and refuses a mismatched cleanup journal", t => {
  const { accounts, check, marker } = preflight(t);
  const { SessionCleanup } = require("../relay/sessionCleanup.js");
  const ledger = new SessionCleanup(accounts, "private-account");
  assert.ok(ledger.begin("private-account", "desk-private", [marker]));
  check(0, /pending relay removals[^0-9]*1/i, "--offline");
  const doc = JSON.parse(fs.readFileSync(ledger.file, "utf8"));
  fs.writeFileSync(ledger.file, JSON.stringify({ ...doc, accountId: "another" }));
  check(1, /cleanup journal/i, "--offline");
});

test("offline validation notices a directory in place of a required data file", t => {
  const { accounts, home, rooms, run } = fixture(t);
  const profile = join(accounts, safeKey("admin"));
  for (const [file, code] of [
    [join(accounts, "operations.sqlite"), "operations"],
    [join(profile, "sessions", safeKey("desk") + ".sqlite"), "catalog"],
    [join(profile, "devices.jsonl"), "credentials"],
    [join(profile, "schedules.json"), "schedules"],
    [join(profile, "pending-removals.json"), "cleanup"],
    [join(rooms, ".pi-remote-profile.json"), "owner"],
  ]) {
    fs.mkdirSync(file, { recursive: true });
    const copy = join(home, "copy-" + code);
    assert.throws(() => run("--backup", copy), { code });
    assert.ok(!fs.existsSync(join(copy, "manifest.json")));
    assert.ok(fs.statSync(file).isDirectory());
    fs.rmdirSync(file);
  }
});

test("container preflight rejects inconsistent operation storage without opening it for recovery", t => {
  const { accounts, check, marker } = preflight(t);
  const { file } = operationFixtures(accounts);
  check(0, /verification passed/, "--offline");
  fs.writeFileSync(file + "-journal", marker);
  check(1, /operation receipts/i, "--offline");
  fs.unlinkSync(file + "-journal");
  const before = fs.readFileSync(file);
  const { DatabaseSync } = require("node:sqlite");
  for (const sql of [
    "PRAGMA user_version=100",
    "DROP INDEX expiry",
    "UPDATE operations SET ref='short' WHERE outcome='pending'",
    "UPDATE operations SET deadline=0",
    "UPDATE operations SET outcome=''",
  ]) {
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
    check(1, /operation receipts/i, "--offline");
    fs.writeFileSync(file, before);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  check(1, /operation receipts/i, "--offline");
});

test("container preflight checks the original registrations, bindings and file types without editing them", t => {
  const { check, data, rooms, accounts, file, registry, marker } = preflight(t);
  check(0, /2 registration files, 1 session catalogs/);
  check(0, /verification passed/, "--offline");
  const running = acquireDataDirLock(rooms, accounts);
  try {
    check(0, /Preliminary check/);
    check(1, /still holds/, "--offline");
  } finally { releaseDataDirLock(running); }
  const alias = join(rooms, "alias");
  fs.linkSync(file, alias);
  check(1, /link/);
  fs.unlinkSync(alias);
  const incomplete = join(data, ".pi-remote-restore-incomplete");
  fs.writeFileSync(incomplete, marker);
  check(1, /unfinished restore/);
  fs.unlinkSync(incomplete);
  const owner = join(rooms, ".pi-remote-profile.json");
  fs.writeFileSync(owner, JSON.stringify({ v: 1, owner: marker }));
  check(1, /owner binding/);
  fs.unlinkSync(owner);
  fs.appendFileSync(registry, JSON.stringify({ kind: "bad", value: marker }) + "\n");
  check(1, /Registration data/);
});

test("container preflight catches misplaced and inconsistent catalogs including stale search records", t => {
  const { check, file, marker } = preflight(t);
  const { DatabaseSync } = require("node:sqlite");
  const duplicate = file.replace(/[^/\\]+\.sqlite$/, "wrong.sqlite");
  fs.copyFileSync(file, duplicate);
  check(1, /session catalog/);
  fs.unlinkSync(duplicate);
  fs.writeFileSync(file + "-wal", "pending");
  check(1, /session catalog/);
  fs.unlinkSync(file + "-wal");
  const original = fs.readFileSync(file);
  for (const sql of [
    "UPDATE entries SET body='{}'",
    "UPDATE entries SET body=json_set(body,'$.cwd','/wrong')",
    "UPDATE catalog SET total=0",
    "UPDATE terms SET words='missing'",
    "DELETE FROM terms",
  ]) {
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
    check(1, /session catalog/);
    fs.writeFileSync(file, original);
  }
  fs.writeFileSync(file, marker);
  check(1, /session catalog/);
});

test("offline verification and restore keep numbered room IDs distinct from parent segments", async t => {
  const { RoomStore } = require("../relay/store");
  const { rooms, backup, out, run, logs } = fixture(t);
  const writer = new RoomStore(rooms, { persist: true, prewarm: false, segmentMaxBytes: 1400 });
  const names = ["notes", "notes.0001", "notes.0001.0001", "notes.0000"];
  try {
    for (const id of names) {
      for (let i = 0; i < 19; i++) {
        writer.record(id, { type: "message_end", message: { role: "user", content: id + "/" + i + "📒".repeat(90), timestamp: i + 1 } });
        if (i % 3 === 2) writer.flushAll();
      }
      writer.flushAll();
    }
  } finally { await writer.close(); }
  const saved = run("--backup", backup);
  const files = inventory(backup);
  const report = run("--verify-backup", backup, "--check-history", "--expect", saved.sha256);
  assert.equal(report.history.transcripts, names.length);
  assert.equal(report.history.messages, names.length * 19);
  assert.equal(report.history.needsReview, 0);
  assert.ok(!logs.join("").includes("notes.0001"));
  run("--restore-backup", backup, "--out", out);
  assert.deepEqual(inventory(backup), files);
  const restored = new RoomStore(join(out, "rooms"), { persist: true, prewarm: false });
  try {
    for (const id of names) {
      const rows = restored.snapshot(id, { limit: 100, maxBytes: 1000000 }).items;
      assert.deepEqual(rows.map(text => JSON.parse(text).content.split("📒")[0]),
        Array.from({ length: 19 }, (_, i) => id + "/" + i));
    }
  } finally { await restored.close(); }
});

test("optional history checks stream real segments, checkpoints, echoes and sealed messages without changing the backup", async t => {
  const { RoomStore } = require("../relay/store");
  const { data, rooms, backup, run, logs, marker } = fixture(t);
  const store = new RoomStore(rooms, { persist: true, prewarm: false, segmentMaxBytes: 1400,
    ckptMinBytes: 64 * 1024 * 1024, ckptIntervalBytes: 64 * 1024 * 1024 });
  try {
    for (let i = 1; i <= 26; i++) {
      store.record("notes", { type: "message_end", message: { role: "user", content: marker + "📒".repeat(90), timestamp: i } });
      if (i % 3 === 0) store.flushAll();
    }
    store.record("notes", { type: "remote_message", text: marker, at: 28 });
    store.seedOrMerge("sealed", [{ enc: 1, role: "assistant", h: "a".repeat(64), ct: marker }]);
    store.flushAll();
    for (const id of ["notes", "sealed"]) assert.ok(store._writeCheckpoint(store.rooms.get(id)));
  } finally { await store.close(); }
  const initial = inventory(data);
  const created = run("--backup", backup);
  const saved = inventory(backup);
  const basic = run("--verify-backup", backup, "--expect", created.sha256);
  assert.equal("history" in basic, false);
  logs.length = 0;
  const checked = run("--verify-backup", backup, "--check-history", "--expect", created.sha256, "--json");
  assert.deepEqual(JSON.parse(logs.at(-1)), checked);
  assert.equal(checked.ok, true);
  assert.equal(checked.backupVerified, true);
  assert.equal(checked.sha256, created.sha256);
  assert.equal(checked.history.transcripts, 2);
  assert.ok(checked.history.files > 3);
  assert.equal(checked.history.messages, 27);
  assert.ok(checked.history.checkpoints >= 2);
  assert.equal(checked.history.needsReview, 0);
  assert.deepEqual(inventory(backup), saved);
  assert.deepEqual(inventory(data), initial);
  for (const text of [marker, "notes", backup]) assert.ok(!logs.join("").includes(text));
});

test("a byte-perfect backup can still hold a stale transcript count, a missing segment and a partial line", t => {
  const { home, rooms, data, backup, out, run, marker, logs } = fixture(t);
  const encode = rows => rows.map(row => JSON.stringify(row) + "\n").join("");
  const meta = { k: "meta", seq: 0, rev: "demo" };
  const msg = seq => ({ k: "msg", seq, m: { role: "assistant", content: marker } });
  const checkpoint = (n, maxSeq) => ({ k: "ckpt", v: 2, seq: 0, msgCount: n, maxSeq, rev: "demo" });
  fs.writeFileSync(join(rooms, marker + ".jsonl"), encode([meta, msg(1), msg(28), msg(29), msg(30), msg(31), checkpoint(31, 31)]));
  fs.writeFileSync(join(rooms, "split.0001.jsonl"), encode([meta, msg(1)]));
  fs.writeFileSync(join(rooms, "split.0003.jsonl"), encode([msg(4)]));
  fs.writeFileSync(join(rooms, "split.jsonl"), encode([msg(5), checkpoint(5, 5)]) + '{"k":');
  fs.writeFileSync(join(rooms, "line.jsonl"), encode([meta]) + "broken " + marker + "\n");
  const created = run("--backup", backup);
  const before = inventory(backup);
  assert.equal(run("--verify-backup", backup).ok, true);
  const report = run("--verify-backup", backup, "--check-history");
  assert.equal(report.ok, false);
  assert.equal(report.backupVerified, true);
  assert.equal(report.code, "history_needs_review");
  assert.deepEqual(report.history, {
    transcripts: 3, files: 5, messages: 8, checkpoints: 2, needsReview: 3,
    sequenceBreaks: 2, checkpointMismatches: 2, invalidRecords: 1, segmentBreaks: 1,
    oversizedRecords: 0, unfinishedLines: 1,
  });
  assert.ok(logs.some(row => row.includes("Preserve the backup")));
  assert.ok(!logs.join("").includes(marker));
  const proc = spawnSync(process.execPath, [resolve(__dirname, "../deploy/personal.cjs"), "--verify-backup", backup,
    "--check-history", "--expect", created.sha256, "--json"], { cwd: home, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, SystemRoot: process.env.SystemRoot } });
  assert.equal(proc.status, 1);
  assert.deepEqual(JSON.parse(proc.stdout), report);
  for (const text of [home, marker, "split.jsonl"]) assert.ok(!(proc.stdout + proc.stderr).includes(text));
  assert.deepEqual(inventory(backup), before);
  for (const args of [["--check-history"], ["--backup", out, "--check-history", "--data", data],
    ["--restore-backup", backup, "--out", out, "--check-history"], ["--verify-backup", backup, "--check-history=true"],
    ["--verify-backup", backup, "--check-history", "--check-history"]]) assert.throws(() => run(...args), { code: "options" });
  assert.equal(fs.existsSync(out), false);
  fs.appendFileSync(join(backup, "data", "rooms", "line.jsonl"), " ");
  assert.throws(() => run("--verify-backup", backup, "--check-history"), { code: "integrity" });
});

test("history checks keep profiles separate and survive a multibyte character split across reused buffers", t => {
  const { rooms, run, backup, logs, marker } = fixture(t);
  const other = join(rooms, ".profiles", "second", "rooms", "work", "host");
  fs.mkdirSync(other, { recursive: true });
  const prefix = '{"k":"msg","seq":1,"m":{"role":"assistant","content":"';
  const start = prefix + "x".repeat(256 * 1024 - Buffer.byteLength(prefix) - 2);
  fs.writeFileSync(join(rooms, "notes.jsonl"), start + '📒' + marker + '"}}\r\n');
  const lines = [
    { k: "meta", rev: "other", seq: 0 },
    { k: "msg", seq: 1, m: { role: "system", content: marker } },
    { k: "remote", seq: 2, text: marker },
    { k: "drop", seq: 0, ref: 2 },
    { k: "msg", seq: 3, enc: 1, role: "user", h: "a".repeat(64), ct: marker },
    { k: "toolmeta", seq: 0 },
    { k: "ckpt", seq: 0, maxSeq: 3, msgCount: 1, rev: "other" },
  ];
  fs.writeFileSync(join(other, "notes.jsonl"), lines.map(row => JSON.stringify(row) + "\n").join(""));
  fs.writeFileSync(join(rooms, "report.2026.jsonl"), JSON.stringify(lines[1]) + "\n");
  run("--backup", backup);
  const read = t.mock.method(fs, "readSync");
  const report = run("--verify-backup", backup, "--check-history");
  const chunks = read.mock.calls.filter(call => call.arguments[1]?.length === 256 * 1024);
  read.mock.restore();
  assert.equal(report.ok, true);
  assert.equal(report.history.transcripts, 3);
  assert.equal(report.history.messages, 2);
  assert.equal(report.history.checkpoints, 1);
  assert.equal(chunks.length, 4, "read each transcript only once while hashing the backup");
  assert.ok(!logs.join("").includes(marker));
});

test("an oversized line is counted once and cannot hide the next complete record", () => {
  const { historyReport, historyFolder } = require("../relay/inspectHistory");
  const { CKPT_PAYLOAD_MAX_BYTES } = require("../relay/store/codec");
  const report = historyReport();
  const scan = historyFolder(report, ["room.jsonl"])("room.jsonl");
  const part = Buffer.alloc(256 * 1024, 65);
  for (let n = 0; n < CKPT_PAYLOAD_MAX_BYTES / part.length + 4; n++) scan.push(part);
  scan.push(Buffer.from('\n{"k":"msg","seq":1,"m":{"role":"assistant"}}\n'));
  scan.push(Buffer.from([0xc3, 0x28, 0x0a]));
  scan.finish();
  assert.equal(report.needsReview, 1);
  assert.equal(report.oversizedRecords, 1);
  assert.equal(report.invalidRecords, 1);
  assert.equal(report.messages, 1);
  assert.equal(report.sequenceBreaks, 0);
});

test("backup checks reject the same undeliverable records as the live transcript reader", () => {
  const { historyFolder, historyReport } = require("../relay/inspectHistory");
  const report = historyReport();
  const log = historyFolder(report, ["message.jsonl"])("message.jsonl");
  const records = [
    { k: "msg", m: { role: "user", content: "first" } },
    { k: "msg", m: null },
    { k: "remote", text: 42 },
    { k: "msg", enc: 1, role: "assistant", ct: "incomplete" },
    { k: "remote", enc: 1, h: "a".repeat(64), ct: "" },
    { k: "msg", m: { role: "assistant", content: "last" } },
    { k: "ckpt", seq: 0, maxSeq: 6, msgCount: 2 },
  ];
  records.forEach((record, i) => log.push(Buffer.from(JSON.stringify({ seq: i + 1, ...record }) + "\n")));
  log.finish();
  assert.equal(report.messages, 2);
  assert.equal(report.invalidRecords, 4);
  assert.equal(report.needsReview, 1);
  assert.equal(report.checkpointMismatches, 0);
  assert.equal(report.sequenceBreaks, 0);
});

test("failure syncing the last restore marker keeps the new copy offline", { skip: process.platform === "win32" }, t => {
  const { rooms, backup, out, run } = fixture(t);
  fs.writeFileSync(join(rooms, "saved.jsonl"), '{"k":"msg","m":{"role":"user"},"seq":1}\n');
  const original = run("--backup", backup);
  const marker = join(out, ".pi-remote-restore-incomplete");
  const unlink = fs.unlinkSync, sync = fs.fsyncSync;
  let armed = false, failed = false;
  const removal = t.mock.method(fs, "unlinkSync", file => {
    unlink(file);
    if (file === marker) armed = true;
  });
  const fault = t.mock.method(fs, "fsyncSync", fd => {
    if (armed && !failed && fs.fstatSync(fd).isDirectory()) {
      failed = true;
      throw Object.assign(new Error("late directory error"), { code: "EIO" });
    }
    return sync(fd);
  });
  try { assert.throws(() => run("--restore-backup", backup, "--out", out), { code: "io" }); }
  finally { removal.mock.restore(); fault.mock.restore(); }
  assert.ok(failed);
  assert.ok(fs.existsSync(marker));
  assert.throws(() => acquireDataDirLock(join(out, "rooms")), { code: "RESTORE_INCOMPLETE" });
  assert.equal(run("--verify-backup", backup).sha256, original.sha256);
  assert.ok(run("--restore-backup", backup, "--out", out + "-again").ok);
});

test("a short manifest write does not announce a backup that the next verification rejects", t => {
  const { backup, run, logs } = fixture(t);
  const target = join(backup, "manifest.json");
  const write = fs.writeFileSync;
  const truncate = t.mock.method(fs, "writeFileSync", (file, body, ...args) => {
    write(file, file === target ? body.slice(0, 12) : body, ...args);
  });
  try { assert.throws(() => run("--backup", backup), { code: "io" }); }
  finally { truncate.mock.restore(); }
  assert.equal(logs.length, 0);
  assert.throws(() => run("--verify-backup", backup), { code: "incomplete" });
});

test("ongoing disk failure after restore publication is reported as uncertain and never retried over the same directory", {
  skip: process.platform === "win32",
}, t => {
  const { backup, out, run, logs, rooms } = fixture(t);
  fs.writeFileSync(join(rooms, "earlier.jsonl"), '{"k":"msg","seq":1,"m":{"role":"user"}}\n');
  const created = run("--backup", backup);
  logs.length = 0;
  const marker = join(out, ".pi-remote-restore-incomplete");
  const unlink = fs.unlinkSync, write = fs.writeFileSync, sync = fs.fsyncSync;
  let refused = false;
  const lost = t.mock.method(fs, "unlinkSync", file => {
    unlink(file);
    if (file === marker) refused = true;
  });
  const full = () => Object.assign(Error("storage offline"), { code: "EIO" });
  const syncFail = t.mock.method(fs, "fsyncSync", fd => {
    if (refused) throw full();
    sync(fd);
  });
  const noMarker = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (refused && file === marker) throw full();
    write(file, ...args);
  });
  try {
    assert.throws(() => run("--restore-backup", backup, "--out", out), {
      code: "restore_uncertain", message: /Do not start it/,
    });
  } finally { lost.mock.restore(); syncFail.mock.restore(); noMarker.mock.restore(); }
  assert.ok(refused);
  assert.deepEqual(logs, []);
  assert.throws(() => run("--restore-backup", backup, "--out", out), { code: "destination" });
  assert.equal(run("--verify-backup", backup, "--check-history").sha256, created.sha256);
});
