"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AccountIndex } = require("../relay/index.js");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-index-"));
}

function open() {
  return new AccountIndex(path.join(tmpDir(), "accounts"));
}

/** Full-file compaction runs after the current turn: yield one event loop tick before asserting file size or contents. */
const compactTick = () => new Promise((resolve) => setImmediate(resolve));

const sess = (id, extra = {}) => ({
  id,
  path: `C:/s/${id}.jsonl`,
  name: id,
  cwd: "D:\\work",
  firstMessage: "hi",
  messageCount: 1,
  sizeBytes: 10,
  createdAt: 1,
  updatedAt: 1,
  active: false,
  ...extra,
});

test("touchAccount defaults to admin and preserves firstSeenAt on repeated touches", () => {
  const idx = open();
  const a = idx.touchAccount(undefined, 10);
  assert.equal(a.id, "admin");
  assert.equal(a.firstSeenAt, 10);
  const b = idx.touchAccount("admin", 20);
  assert.equal(b.firstSeenAt, 10);
  assert.equal(b.lastSeenAt, 20);
  const rows = idx.listDevices("admin");
  assert.deepEqual(rows, []);
});

test("path traversal characters in account and device IDs cannot escape the index directory", () => {
  const root = tmpDir();
  const dir = path.join(root, "accounts");
  const idx = new AccountIndex(dir);
  idx.touchAccount("..\\..\\outside", 1);
  idx.upsertDevice("..\\..\\outside", { id: "..\\..\\dev", name: "n", platform: "windows", projects: [], updatedAt: 1, lastAttachAt: 1 });
  assert.deepEqual(fs.readdirSync(root), ["accounts"]);
  const nested = fs.readdirSync(dir).filter((n) => n !== "index.jsonl");
  assert.equal(nested.length, 1);
  assert.equal(nested[0].includes(".."), false);
  assert.ok(idx.getDeviceRow("..\\..\\outside", "..\\..\\dev"));
});

test("device upsert: later write wins, older updatedAt row is dropped", () => {
  const idx = open();
  idx.upsertDevice("admin", { id: "d1", name: "A", platform: "windows", projects: ["D:\\a"], lastAttachAt: 5, updatedAt: 5 });
  idx.upsertDevice("admin", { id: "d1", name: "B", platform: "windows", projects: ["D:\\b"], lastAttachAt: 9, updatedAt: 9 });
  const stale = idx.upsertDevice("admin", { id: "d1", name: "OLD", platform: "windows", projects: [], lastAttachAt: 1, updatedAt: 1 });
  assert.equal(stale.stale, true);
  const row = idx.getDeviceRow("admin", "d1");
  assert.equal(row.name, "B");
  assert.deepEqual(row.projects, ["D:\\b"]);
  assert.equal(row.online, undefined);
  idx.upsertDevice("admin", { id: "d2", name: "C", platform: "windows", projects: [], lastAttachAt: 3, updatedAt: 3 });
  assert.deepEqual(idx.listDevices("admin").map((d) => d.id), ["d1", "d2"]);
});

test("upsertDevice: future updatedAt is clamped to server now, invalid values fall back to now", () => {
  const idx = open();
  const now = 1_800_000_000_000;
  const future = now + 10 * 365 * 86400_000;
  idx.upsertDevice("admin", { id: "d1", name: "A", platform: "macos", projects: [], lastAttachAt: future, updatedAt: future }, now);
  const row = idx.getDeviceRow("admin", "d1");
  assert.equal(row.updatedAt, now, "future updatedAt must not be persisted");
  assert.equal(row.lastAttachAt, now, "time fields in the same row must clamp consistently");

  // After clamping a future timestamp, a real registration at or after now must not be marked stale.
  const real = idx.upsertDevice("admin", { id: "d1", name: "B", platform: "macos", projects: [], updatedAt: now + 1 }, now + 1);
  assert.equal(real.stale, false);
  assert.equal(real.row.name, "B");

  // Non-numeric / NaN values fall back to server now.
  idx.upsertDevice("admin", { id: "d2", name: "C", platform: "linux", projects: [], updatedAt: "nope" }, now + 2);
  assert.equal(idx.getDeviceRow("admin", "d2").updatedAt, now + 2);
  idx.upsertDevice("admin", { id: "d3", name: "D", platform: "linux", projects: [], updatedAt: Number.NaN }, now + 3);
  assert.equal(idx.getDeviceRow("admin", "d3").updatedAt, now + 3);
});

test("upsertDevice: pairedAt is sticky once set; later updates omitting it cannot clear it", () => {
  const idx = open();
  idx.upsertDevice("admin", { id: "d1", name: "Mac", platform: "macos", pairedAt: 100, updatedAt: 100 });
  idx.upsertDevice("admin", { id: "d1", name: "Mac", platform: "macos", updatedAt: 200 });
  assert.equal(idx.getDeviceRow("admin", "d1").pairedAt, 100);
  idx.upsertDevice("admin", { id: "d1", name: "Mac", platform: "macos", pairedAt: 300, updatedAt: 300 });
  assert.equal(idx.getDeviceRow("admin", "d1").pairedAt, 300);
});

test("applyManifest: future updatedAt is clamped to now so the index cannot stall permanently", () => {
  const idx = open();
  const now = 1_800_000_000_000;
  const future = now + 10 * 365 * 86400_000;
  const poisoned = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: future,
    sessions: [sess("pwn", { updatedAt: future, active: true })],
  }, now);
  assert.equal(poisoned.ok, true);
  assert.equal(idx.getSession("admin", "d1", "pwn").updatedAt, now, "future row timestamp must clamp to server now");

  // Immediate real frame at now must not be rejected as stale.
  const real = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: now,
    sessions: [sess("real", { updatedAt: now, active: true })],
  }, now);
  assert.equal(real.stale, false);
  assert.equal(idx.getSession("admin", "d1", "real").active, true);
  assert.equal(idx.getSession("admin", "d1", "pwn").active, false, "full reconciliation must clear active flag for absent rows");
});

test("applyManifest: upsert, tombstones, frame/row updatedAt, full reconciliation, and truncation safety", () => {
  const idx = open();
  const bad = idx.applyManifest("", "d1", { sessions: [] });
  assert.equal(bad.ok, false);
  assert.equal(idx.applyManifest("admin", "d1", { sessions: "nope" }).ok, false);

  const first = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 100,
    sessions: [sess("a", { name: "A", updatedAt: 10, active: true }), sess("b", { name: "B", updatedAt: 20 })],
  });
  assert.equal(first.ok, true);
  let listed = idx.listSessions("admin", "d1", { limit: 10 });
  assert.equal(listed.truncated, false);
  assert.deepEqual(listed.sessions.map((s) => s.id), ["b", "a"]);
  assert.equal(listed.sessions.find((s) => s.id === "a").active, true);

  // Newer frame containing an older row timestamp: drop the row.
  idx.applyManifest("admin", "d1", {
    full: false,
    updatedAt: 110,
    sessions: [sess("a", { name: "STALE", updatedAt: 5, active: false })],
  });
  assert.equal(idx.getSession("admin", "d1", "a").name, "A");

  // Equal updatedAt overwrites (not older).
  idx.applyManifest("admin", "d1", {
    full: false,
    updatedAt: 120,
    sessions: [sess("a", { name: "A2", updatedAt: 10, active: true })],
  });
  assert.equal(idx.getSession("admin", "d1", "a").name, "A2");

  // Older frame updatedAt drops the whole frame, including tombstones.
  const stale = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 50,
    sessions: [sess("a", { name: "NO", updatedAt: 999 })],
    removed: ["b"],
  });
  assert.equal(stale.stale, true);
  assert.equal(idx.getSession("admin", "d1", "a").name, "A2");
  assert.equal(idx.getSession("admin", "d1", "b").deleted, false);

  // full: active sessions missing from the frame become inactive while rows remain.
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 200,
    sessions: [sess("b", { name: "B2", updatedAt: 30, active: true })],
  });
  const a = idx.getSession("admin", "d1", "a");
  assert.equal(a.deleted, false);
  assert.equal(a.active, false);
  assert.equal(a.name, "A2");
  assert.equal(a.updatedAt, 10, "reconciliation must not overwrite session updatedAt with frame time");
  assert.equal(idx.getSession("admin", "d1", "b").active, true);

  // Truncated full frame must not mark missing rows inactive.
  idx.applyManifest("admin", "d1", {
    full: true,
    truncated: true,
    updatedAt: 210,
    sessions: [sess("b", { name: "B3", updatedAt: 40, active: true })],
  });
  // a remains inactive (cleared earlier); adding active c omitted from a truncated frame must stay active.
  idx.applyManifest("admin", "d1", {
    full: false,
    updatedAt: 220,
    sessions: [sess("c", { name: "C", updatedAt: 50, active: true })],
  });
  idx.applyManifest("admin", "d1", {
    full: true,
    truncated: true,
    updatedAt: 230,
    sessions: [sess("b", { name: "B4", updatedAt: 60 })],
  });
  assert.equal(idx.getSession("admin", "d1", "c").active, true, "truncated frame must not deactivate omitted sessions");

  // Tombstones are hidden from list; older upserts cannot resurrect them, newer ones can.
  idx.applyManifest("admin", "d1", { full: false, updatedAt: 300, sessions: [], removed: ["b"] });
  assert.equal(idx.getSession("admin", "d1", "b").deleted, true);
  assert.equal(idx.listSessions("admin", "d1").sessions.some((s) => s.id === "b"), false);
  idx.applyManifest("admin", "d1", {
    full: false,
    updatedAt: 310,
    sessions: [sess("b", { name: "BACK-TOO-OLD", updatedAt: 10 })],
  });
  assert.equal(idx.getSession("admin", "d1", "b").deleted, true);
  idx.applyManifest("admin", "d1", {
    full: false,
    updatedAt: 320,
    sessions: [sess("b", { name: "BACK", updatedAt: 400, active: false })],
  });
  assert.equal(idx.getSession("admin", "d1", "b").deleted, false);
  assert.equal(idx.getSession("admin", "d1", "b").name, "BACK");

  const limited = idx.listSessions("admin", "d1", { limit: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.sessions[0].id, "b");
});

test("active flag cleared by full reconciliation can be restored by a later full frame with the same updatedAt", () => {
  const idx = open();
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 100,
    sessions: [sess("a", { name: "A", updatedAt: 10, active: true }), sess("b", { name: "B", updatedAt: 20 })],
  });
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 200,
    sessions: [sess("b", { name: "B2", updatedAt: 30, active: true })],
  });
  const hidden = idx.getSession("admin", "d1", "a");
  assert.equal(hidden.deleted, false);
  assert.equal(hidden.active, false);
  assert.equal(hidden.updatedAt, 10);
  assert.ok(idx.listSessions("admin", "d1").sessions.some((s) => s.id === "a"));

  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 300,
    sessions: [
      sess("a", { name: "A2", updatedAt: 10, active: true }),
      sess("b", { name: "B2", updatedAt: 30, active: true }),
    ],
  });
  const back = idx.getSession("admin", "d1", "a");
  assert.equal(back.name, "A2");
  assert.equal(back.active, true);
  assert.equal(back.deleted, false);
  assert.equal(back.updatedAt, 10);
  assert.equal(idx.getSession("admin", "d1", "b").deleted, false);
});

test("listSessions returns empty when device is registered without a manifest file", () => {
  const idx = open();
  idx.upsertDevice("admin", { id: "d1", name: "A", platform: "windows", projects: [], updatedAt: 1, lastAttachAt: 1 });
  assert.equal(idx.getDeviceRow("admin", "missing"), null);
  const listed = idx.listSessions("admin", "d1");
  assert.deepEqual(listed.sessions, []);
  assert.equal(listed.truncated, false);
});

test("safeKey format migration automatically moves legacy files without losing accounts, devices, or sessions", () => {
  const dir = path.join(tmpDir(), "accounts");
  fs.mkdirSync(dir, { recursive: true });
  // Legacy on-disk name: sanitized and truncated to 64 chars without hash suffix.
  const legacyAccountDir = path.join(dir, "admin");
  fs.mkdirSync(path.join(legacyAccountDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.jsonl"), JSON.stringify({ kind: "account", id: "admin", firstSeenAt: 1, lastSeenAt: 2 }) + "\n", "utf8");
  fs.writeFileSync(path.join(legacyAccountDir, "devices.jsonl"), JSON.stringify({ kind: "device", id: "dev-1", name: "PC", platform: "windows", projects: [], lastAttachAt: 5, updatedAt: 5 }) + "\n", "utf8");
  fs.writeFileSync(path.join(legacyAccountDir, "sessions", "dev-1.jsonl"), JSON.stringify({ kind: "session", id: "s1", path: "C:/s1.jsonl", updatedAt: 9 }) + "\n", "utf8");

  const { AccountIndex, safeKey } = require("../relay/index.js");
  const idx = new AccountIndex(dir);
  const newAccountDir = path.join(dir, safeKey("admin"));
  assert.ok(fs.existsSync(newAccountDir), "account dir should migrate to safeKey name");
  assert.ok(!fs.existsSync(legacyAccountDir), "legacy name should not remain");
  assert.ok(fs.existsSync(path.join(newAccountDir, "sessions", safeKey("dev-1") + ".jsonl")), "session file should migrate too");
  assert.equal(idx.getDeviceRow("admin", "dev-1").name, "PC");
  assert.equal(idx.getSession("admin", "dev-1", "s1").id, "s1");
});

test("coexisting legacy and new account dirs merge by updatedAt and archive the legacy dir instead of skipping it", () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.jsonl"), JSON.stringify({ kind: "account", id: "admin", firstSeenAt: 1, lastSeenAt: 2 }) + "\n", "utf8");
  const newDir = path.join(dir, safeKey("admin"));
  const legacyDir = path.join(dir, "admin");
  // New dir: older dev-1 name, newer s1.
  fs.mkdirSync(path.join(newDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(newDir, "devices.jsonl"), JSON.stringify({ kind: "device", id: "dev-1", name: "Old Name", updatedAt: 5 }) + "\n", "utf8");
  fs.writeFileSync(path.join(newDir, "sessions", safeKey("dev-1") + ".jsonl"), JSON.stringify({ kind: "session", id: "s1", path: "C:/s1.jsonl", name: "From new dir", updatedAt: 20 }) + "\n", "utf8");
  // Legacy dir (written during rollback): newer dev-1 rename, new dev-2; older s1 (must not overwrite), new s2.
  fs.mkdirSync(path.join(legacyDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "devices.jsonl"),
    [
      JSON.stringify({ kind: "device", id: "dev-1", name: "New Name", updatedAt: 9 }),
      JSON.stringify({ kind: "device", id: "dev-2", name: "Laptop", updatedAt: 9 }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(legacyDir, "sessions", "dev-1.jsonl"),
    [
      JSON.stringify({ kind: "session", id: "s1", path: "C:/s1.jsonl", name: "From legacy dir", updatedAt: 10 }),
      JSON.stringify({ kind: "session", id: "s2", path: "C:/s2.jsonl", updatedAt: 11 }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(legacyDir, "sessions", "dev-2.jsonl"), JSON.stringify({ kind: "session", id: "s3", path: "C:/s3.jsonl", updatedAt: 12 }) + "\n", "utf8");

  const idx = new AccountIndex(dir);
  assert.equal(fs.existsSync(legacyDir), false, "legacy dir must not remain under its old name");
  const archived = fs.readdirSync(dir).filter((n) => n.startsWith("admin.migrated-"));
  assert.equal(archived.length, 1, "legacy dir is archived by rename, not deleted");
  assert.equal(idx.getDeviceRow("admin", "dev-1").name, "New Name", "newer device row from legacy dir merges in");
  assert.equal(idx.getDeviceRow("admin", "dev-2").name, "Laptop");
  assert.equal(idx.getSession("admin", "dev-1", "s1").name, "From new dir", "older row must not overwrite newer dir");
  assert.equal(idx.getSession("admin", "dev-1", "s2").id, "s2", "session added in legacy dir merges in");
  assert.equal(idx.getSession("admin", "dev-2", "s3").id, "s3", "missing session file moves over intact");
  // Reopening does not merge again.
  const again = new AccountIndex(dir);
  assert.equal(again.getDeviceRow("admin", "dev-1").name, "New Name");
});

test("findDevice resolves which account owns a deviceId", () => {
  const idx = open();
  idx.touchAccount("admin", 1);
  idx.upsertDevice("admin", { id: "dev-9", name: "PC", platform: "windows", updatedAt: 5 });
  const hit = idx.findDevice("dev-9");
  assert.equal(hit.accountId, "admin");
  assert.equal(hit.row.name, "PC");
  assert.equal(idx.findDevice("nope"), null);
});

test("tombstones older than 7 days are dropped during compaction", async () => {
  const dir = path.join(tmpDir(), "accounts");
  fs.mkdirSync(dir, { recursive: true });
  const { AccountIndex } = require("../relay/index.js");
  const idx = new AccountIndex(dir);
  idx.applyManifest("admin", "dev-1", { full: true, updatedAt: 100, sessions: [] }, 100);
  idx.applyManifest("admin", "dev-1", { full: false, updatedAt: 200, sessions: [], removed: ["gone"] }, 200);
  const file = path.join(dir, require("../relay/index.js").safeKey("admin"), "sessions", require("../relay/index.js").safeKey("dev-1") + ".jsonl");
  // Write a very old tombstone plus a large padding line to trigger compaction.
  const old = Date.now() - 30 * 24 * 3600 * 1000;
  fs.appendFileSync(file, JSON.stringify({ kind: "session", id: "ancient", deleted: true, updatedAt: old }) + "\n", "utf8");
  fs.appendFileSync(file, "x".repeat(300 * 1024) + "\n", "utf8");
  idx.applyManifest("admin", "dev-1", { full: false, updatedAt: 300, sessions: [] }, 300);
  await compactTick();
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("ancient"), "30-day-old tombstone should be dropped during compaction");
  assert.ok(fs.statSync(file).size < 300 * 1024, "file size should shrink after compaction");
});

test("legacy account dir missing from index.jsonl is not guessed at construction time; lazily migrated on first access", () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  fs.mkdirSync(dir, { recursive: true });
  // Legacy upsertDevice/applyManifest created the account dir without writing an account row.
  fs.writeFileSync(path.join(dir, "index.jsonl"), "", "utf8");
  const legacyDir = path.join(dir, "admin");
  fs.mkdirSync(path.join(legacyDir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "devices.jsonl"), JSON.stringify({ kind: "device", id: "dev-1", name: "PC", platform: "windows", projects: [], lastAttachAt: 5, updatedAt: 5 }) + "\n", "utf8");
  fs.writeFileSync(path.join(legacyDir, "sessions", "dev-1.jsonl"), JSON.stringify({ kind: "session", id: "s1", path: "C:/s1.jsonl", updatedAt: 9 }) + "\n", "utf8");

  const idx = new AccountIndex(dir);
  const newDir = path.join(dir, safeKey("admin"));
  assert.equal(fs.existsSync(newDir), false, "constructor cannot know the account exists without an index row");
  assert.equal(fs.existsSync(legacyDir), true);

  // Single read triggers lazy migration: getDeviceRow -> _devicesFile -> _accountDir.
  assert.equal(idx.getDeviceRow("admin", "dev-1").name, "PC");
  // Target dir did not exist: renamed directly without creating a .migrated- archive.
  assert.equal(fs.existsSync(legacyDir), false, "legacy dir should not remain under its old name");
  assert.equal(fs.existsSync(path.join(newDir, "devices.jsonl")), true, "roster moves to new dir");
  assert.equal(idx.getSession("admin", "dev-1", "s1").id, "s1");
  // Subsequent writes target the new dir and never recreate the legacy dir.
  idx.upsertDevice("admin", { id: "dev-2", name: "Second", platform: "windows", projects: [], updatedAt: 7 });
  assert.ok(fs.existsSync(newDir), "new dir should exist");
  assert.equal(idx.getDeviceRow("admin", "dev-2").name, "Second");
});

test("findDevice continues searching other accounts when one account roster is unreadable", () => {
  const dir = path.join(tmpDir(), "accounts");
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const idx = new AccountIndex(dir);
  idx.touchAccount("broken", 1);
  idx.upsertDevice("broken", { id: "dev-x", name: "Broken Account", platform: "windows", updatedAt: 5 });
  idx.touchAccount("good", 1);
  idx.upsertDevice("good", { id: "dev-9", name: "PC", platform: "windows", updatedAt: 5 });
  // Replace broken account's devices.jsonl with a directory so reading throws EISDIR on a fresh instance.
  const brokenFile = path.join(dir, safeKey("broken"), "devices.jsonl");
  fs.rmSync(brokenFile);
  fs.mkdirSync(brokenFile);
  const fresh = new AccountIndex(dir);
  const hit = fresh.findDevice("dev-9");
  assert.equal(hit.accountId, "good");
  assert.equal(hit.row.name, "PC");
  assert.equal(fresh.findDevice("dev-x"), null, "device in unreadable account returns null without throwing");
});

test("roster/manifest cache serves reads without touching disk; writes through so new instances see the same state", () => {
  const { AccountIndex } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.touchAccount("admin", 1);
  idx.upsertDevice("admin", { id: "d1", name: "PC", platform: "windows", updatedAt: 1 });
  idx.applyManifest("admin", "d1", { full: true, updatedAt: 2, sessions: [sess("s1")] }, 2);
  const reads = [];
  const orig = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    reads.push(String(file));
    return orig.call(this, file, ...rest);
  };
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal(idx.listDevices("admin").length, 1);
      assert.equal(idx.findDevice("d1").accountId, "admin");
      assert.equal(idx.listSessions("admin", "d1").sessions.length, 1);
      assert.equal(idx.getSession("admin", "d1", "s1").id, "s1");
    }
    idx.upsertDevice("admin", { id: "d1", name: "PC-2", platform: "windows", updatedAt: 3 });
    idx.applyManifest("admin", "d1", { full: false, updatedAt: 4, sessions: [], removed: ["s1"] }, 4);
    assert.equal(idx.getDeviceRow("admin", "d1").name, "PC-2");
    assert.equal(idx.listSessions("admin", "d1").sessions.length, 0);
  } finally {
    fs.readFileSync = orig;
  }
  assert.deepEqual(reads, [], "cache hits must not read disk");
  const fresh = new AccountIndex(dir);
  assert.equal(fresh.getDeviceRow("admin", "d1").name, "PC-2", "write-through: fresh instance reads same state");
  assert.equal(fresh.listSessions("admin", "d1").sessions.length, 0);
  assert.equal(fresh.getSession("admin", "d1", "s1").deleted, true);
});

test("device tokens: reissuing revokes previous token, revoking unpairs device, reopen matches, mode is 0600", () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.issueDeviceToken("admin", "d1", "h1", 1);
  idx.issueDeviceToken("admin", "d2", "h2", 2);
  assert.equal(idx.hasDeviceToken("admin", "d1"), true);
  assert.deepEqual(idx.issueDeviceToken("admin", "d1", "h3", 3), { revoked: 1 });
  const rows = new Map(idx.deviceTokens("admin").map((r) => [r.hash, r]));
  assert.equal(rows.get("h1").revokedAt, 3);
  assert.equal(rows.get("h3").revokedAt, undefined);
  assert.equal(idx.revokeDeviceTokens("admin", "d1", 4), 1);
  assert.equal(idx.hasDeviceToken("admin", "d1"), false);
  assert.equal(idx.hasDeviceToken("admin", "d2"), true, "revocation affects only this device");

  const reopened = new AccountIndex(dir);
  assert.equal(reopened.hasDeviceToken("admin", "d1"), false);
  assert.equal(reopened.hasDeviceToken("admin", "d2"), true);
  assert.equal(reopened.deviceTokens("admin").length, 3);
  if (process.platform !== "win32") {
    const mode = fs.statSync(path.join(dir, safeKey("admin"), "device-tokens.jsonl")).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test("readMap picks newest by updatedAt: older trailing row cannot overwrite newer row", () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  const file = path.join(dir, safeKey("admin"), "devices.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const base = { kind: "device", id: "d1", platform: "windows", projects: [] };
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ ...base, name: "NEW", lastAttachAt: 20, updatedAt: 20 }),
      JSON.stringify({ ...base, name: "OLD", lastAttachAt: 10, updatedAt: 10 }),
    ].join("\n") + "\n",
    "utf8",
  );
  assert.equal(idx.getDeviceRow("admin", "d1").name, "NEW", "older trailing row must not overwrite newer row");

  // Equal timestamps (and account rows without updatedAt) still follow append order: last wins.
  fs.appendFileSync(file, JSON.stringify({ ...base, name: "EQ", lastAttachAt: 20, updatedAt: 20 }) + "\n", "utf8");
  assert.equal(new AccountIndex(dir).getDeviceRow("admin", "d1").name, "EQ");
});

test("lazy migration merge updates cache write path so compaction cannot erase newly merged history", async () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.jsonl"), "", "utf8");
  const newDir = path.join(dir, safeKey("admin"));
  fs.mkdirSync(newDir, { recursive: true });
  const newDevices = path.join(newDir, "devices.jsonl");
  // New dir starts above compaction threshold: 600 duplicate id rows that compact down to one.
  const targetRows = [];
  for (let i = 0; i < 600; i++) {
    targetRows.push(JSON.stringify({ kind: "device", id: "d-pad", name: `pad-${i}-${"y".repeat(600)}`, platform: "windows", projects: [], lastAttachAt: 10 + i, updatedAt: 10 + i }));
  }
  targetRows.push(JSON.stringify({ kind: "device", id: "d-new", name: "target", platform: "windows", projects: [], lastAttachAt: 20, updatedAt: 20 }));
  fs.writeFileSync(newDevices, targetRows.join("\n") + "\n", "utf8");
  assert.ok(fs.statSync(newDevices).size > 256 * 1024);

  const idx = new AccountIndex(dir);
  assert.equal(idx.getDeviceRow("admin", "d-pad").name.startsWith("pad-599-"), true);
  assert.equal(idx.getDeviceRow("admin", "d-new").name, "target", "warm target fileCache");

  // Legacy dir: one legacy-only device plus a newer d-new.
  const legacyDir = path.join(dir, "admin");
  fs.mkdirSync(path.join(legacyDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "devices.jsonl"),
    [
      JSON.stringify({ kind: "device", id: "d-old", name: "legacy-only", platform: "windows", projects: [], lastAttachAt: 30, updatedAt: 30 }),
      JSON.stringify({ kind: "device", id: "d-new", name: "legacy-newer", platform: "windows", projects: [], lastAttachAt: 31, updatedAt: 31 }),
    ].join("\n") + "\n",
    "utf8",
  );

  // Same merge entry used by constructor/lazy migration (target dir exists -> merge by updatedAt).
  idx._migrateAccountDir("admin", Date.now());
  await compactTick();

  assert.equal(idx.getDeviceRow("admin", "d-old").name, "legacy-only", "merged cache must include legacy-only device");
  assert.equal(idx.getDeviceRow("admin", "d-new").name, "legacy-newer", "newer legacy row overwrites older target row");
  assert.ok(fs.statSync(newDevices).size < 64 * 1024, "compaction collapses 600 duplicate rows");

  // Another write goes through _append -> compactIfLarge; stale cache would drop d-old.
  idx.upsertDevice("admin", { id: "d-new", name: "final", platform: "windows", projects: [], lastAttachAt: 40, updatedAt: 40 }, 40);
  await compactTick();
  const fresh = new AccountIndex(dir);
  assert.equal(fresh.getDeviceRow("admin", "d-old").name, "legacy-only", "compaction must not lose merged history");
  assert.equal(fresh.getDeviceRow("admin", "d-new").name, "final");
});

test("upsertDevice clamps client future lastAttachAt to server now so it cannot stay pinned on top", () => {
  const idx = open();
  const now = 1_800_000_000_000;
  idx.upsertDevice("admin", { id: "future", name: "F", platform: "macos", lastAttachAt: now + 10 * 365 * 86400_000, updatedAt: now }, now);
  assert.equal(idx.getDeviceRow("admin", "future").lastAttachAt, now, "future timestamp clamps to server now");
  idx.upsertDevice("admin", { id: "real", name: "R", platform: "macos", lastAttachAt: now + 10, updatedAt: now + 10 }, now + 10);
  assert.equal(idx.getDeviceRow("admin", "real").lastAttachAt, now + 10);
  assert.deepEqual(idx.listDevices("admin").map((d) => d.id), ["real", "future"], "real subsequent attach sorts ahead of clamped future timestamp");

  // Omitting lastAttachAt on update keeps old value without pushing it forward.
  idx.upsertDevice("admin", { id: "future", name: "F2", platform: "macos", updatedAt: now + 20 }, now + 20);
  assert.equal(idx.getDeviceRow("admin", "future").lastAttachAt, now);
});

test("device-tokens.jsonl compacts safely when oversized: keeps valid tokens and recent revocations, drops old revocations", async () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  const now = Date.now();
  idx.issueDeviceToken("admin", "d1", "validhash", now - 3 * 86400_000);
  idx.issueDeviceToken("admin", "d2", "recentrevoked", now - 2 * 86400_000);
  idx.revokeDeviceTokens("admin", "d2", now - 86400_000);
  idx.issueDeviceToken("admin", "d3", "oldrevoked", now - 90 * 86400_000);
  idx.revokeDeviceTokens("admin", "d3", now - 60 * 86400_000);

  const file = path.join(dir, safeKey("admin"), "device-tokens.jsonl");
  const before = fs.statSync(file).size;
  assert.ok(before > 0);
  // Simulate legacy garbage/duplicate lines bloating the file (skipped during parse).
  fs.appendFileSync(file, ("x".repeat(1024) + "\n").repeat(300), "utf8");
  assert.ok(fs.statSync(file).size > 300 * 1024);

  idx.issueDeviceToken("admin", "d4", "newhash", now);
  await compactTick();

  assert.ok(fs.statSync(file).size < 64 * 1024, "file shrinks significantly after compaction");
  assert.equal(fs.readFileSync(file, "utf8").includes("x".repeat(1024)), false, "garbage lines removed");
  assert.equal(idx.hasDeviceToken("admin", "d1"), true, "valid token preserved");
  assert.equal(idx.hasDeviceToken("admin", "d4"), true);
  assert.equal(idx.hasDeviceToken("admin", "d2"), false, "recent revocation stays ineffective");
  assert.equal(idx.deviceTokens("admin").find((r) => r.hash === "recentrevoked").revokedAt, now - 86400_000, "recent revocation retained");
  assert.equal(idx.deviceTokens("admin").some((r) => r.hash === "oldrevoked"), false, "expired revocation dropped");

  const reopened = new AccountIndex(dir);
  assert.equal(reopened.hasDeviceToken("admin", "d1"), true, "valid token survives reopen");
  assert.equal(reopened.hasDeviceToken("admin", "d2"), false);
  assert.equal(reopened.hasDeviceToken("admin", "d4"), true);
  assert.equal(reopened.deviceTokens("admin").some((r) => r.hash === "oldrevoked"), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "compaction rewrite preserves owner-only mode");
  }
});

test("device token writes/revocations fsync after append so power loss cannot resurrect revoked tokens", () => {
  const { AccountIndex, safeKey } = require("../relay/index.js");
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.issueDeviceToken("admin", "d1", "h1", 1);
  const file = path.join(dir, safeKey("admin"), "device-tokens.jsonl");
  const orig = fs.fsyncSync;
  const seen = [];
  fs.fsyncSync = function (fd) {
    seen.push(fs.readFileSync(file, "utf8").includes('"revokedAt"'));
    return orig.call(fs, fd);
  };
  try {
    idx.revokeDeviceTokens("admin", "d1", 2);
  } finally {
    fs.fsyncSync = orig;
  }
  assert.deepEqual(seen, [true], "fsync must run after appending revocation row");
  assert.equal(idx.hasDeviceToken("admin", "d1"), false);
});

test("room session cleanup clears usage uniformly so new subscribers never see prior session usage", () => {
  const { clearSessionState } = require("../relay/rooms.js");
  const room = {
    id: "r1",
    usage: { contextUsage: { tokens: 123, contextWindow: 200000, percent: 0.1 } },
    queue: { steering: [] },
    compaction: { type: "compaction_start" },
    runningTools: [{ toolCallId: "t1" }],
    autoRetry: { attempt: 1 },
    uiPrompt: { title: "x" },
    assistantDraft: { blocks: [] },
  };
  clearSessionState(room);
  for (const key of ["usage", "queue", "compaction", "runningTools", "autoRetry", "uiPrompt", "assistantDraft"]) {
    assert.equal(room[key], null, `${key} must be cleared`);
  }
  assert.equal(room.id, "r1", "room identity field stays intact");
  assert.doesNotThrow(() => clearSessionState(null));
});

test("in-progress assistant draft text/thinking enforces byte cap (matching tool args), truncating oversized delta/end", () => {
  const { rememberAssistantStart, rememberAssistantDelta } = require("../relay/local.js");
  const cfg = { maxPayloadBytes: 1024 };
  const room = {};
  rememberAssistantStart(room, { message: { role: "assistant", timestamp: 7 } });
  for (let i = 0; i < 20; i++) {
    rememberAssistantDelta(room, { assistantMessageEvent: { type: "text_delta", delta: "x".repeat(100), contentIndex: 0 } }, cfg);
  }
  assert.ok(Buffer.byteLength(room.assistantDraft.blocks[0].text) <= 1024, "cumulative text cannot exceed cap");
  rememberAssistantDelta(room, { assistantMessageEvent: { type: "thinking_delta", delta: "y".repeat(5000), contentIndex: 1 } }, cfg);
  assert.ok(Buffer.byteLength(room.assistantDraft.blocks[1].thinking) <= 1024, "single oversized thinking delta truncates");
  rememberAssistantDelta(room, { assistantMessageEvent: { type: "text_end", content: "z".repeat(5000), contentIndex: 0 } }, cfg);
  assert.ok(Buffer.byteLength(room.assistantDraft.blocks[0].text) <= 1024, "oversized text_end content truncates");
  assert.equal(room.assistantDraft.timestamp, 7);
});

/* ---------------- P9 B: forgetSession / applyManifest deviceScope / tombstoned (spec §4.9) ---------------- */

test("forgetSession replaces old row with minimal tombstone (no name/firstMessage/path/cwd), hides from listSessions, idempotent", () => {
  const idx = open();
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 100,
    sessions: [
      sess("keep", { updatedAt: 10, active: true }),
      sess("gone", { updatedAt: 20, active: true, name: "To delete", path: "C:/s/gone.jsonl", cwd: "C:/proj", firstMessage: "secret" }),
    ],
  });
  assert.deepEqual(idx.listSessions("admin", "d1").sessions.map((s) => s.id).sort(), ["gone", "keep"]);

  assert.equal(idx.forgetSession("admin", "d1", "gone", 300), true);
  // Old row disappears completely from the file: name, path, and firstMessage are gone.
  const raw = fs.readFileSync(idx._sessionsFile("admin", "d1"), "utf8");
  assert.equal(raw.includes("To delete"), false, "session name must not remain in file");
  assert.equal(raw.includes("C:/s/gone.jsonl"), false, "path must not remain in file");
  assert.equal(raw.includes("secret"), false, "firstMessage must not remain in file");
  assert.deepEqual(idx.getSession("admin", "d1", "gone"), { kind: "session", id: "gone", deleted: true, updatedAt: 300 }, "minimal tombstone only");
  assert.equal(idx.getSession("admin", "d1", "keep").name, "keep", "other rows remain untouched");
  assert.deepEqual(idx.listSessions("admin", "d1").sessions.map((s) => s.id), ["keep"], "tombstone hidden from list");

  // Idempotent: repeated call neither moves tombstone backward nor rewrites file.
  const before = fs.readFileSync(idx._sessionsFile("admin", "d1"), "utf8");
  assert.equal(idx.forgetSession("admin", "d1", "gone", 200), true);
  assert.equal(idx.getSession("admin", "d1", "gone").updatedAt, 300);
  assert.equal(fs.readFileSync(idx._sessionsFile("admin", "d1"), "utf8"), before);
  // Incomplete args leave the file untouched.
  assert.equal(idx.forgetSession("admin", "d1", "", 400), false);
});

test("applyManifest deviceScope tombstones only rows missing under root and only deactivates rows outside root", () => {
  const idx = open();
  const now = 1_800_000_000_000;
  const ROOT = "/Users/me/.pi/sessions";
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 100,
    sessions: [
      sess("in1", { updatedAt: 10, active: true, path: ROOT + "/--a--/1_in1.jsonl", cwd: "/Users/me/proj" }),
      sess("in2", { updatedAt: 11, active: true, path: ROOT + "/--b--/2_in2.jsonl", cwd: "/Users/me/b" }),
      sess("out", { updatedAt: 12, active: true, path: "/tmp/other-sessions/--x--/3_out.jsonl", cwd: "/tmp/other" }),
    ],
  }, now);

  const res = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 200,
    sessions: [sess("in1", { updatedAt: 10, active: true, path: ROOT + "/--a--/1_in1.jsonl", cwd: "/Users/me/proj" })],
  }, now, { root: ROOT, platform: "macos" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.tombstoned, ["in2"], "only sessions missing under root are tombstoned");
  const in2 = idx.getSession("admin", "d1", "in2");
  assert.equal(in2.deleted, true, "device-deleted session syncs back as tombstone");
  assert.equal(in2.path, undefined, "tombstone drops path");
  const out = idx.getSession("admin", "d1", "out");
  assert.equal(out.deleted, false, "session outside root must not be deleted");
  assert.equal(out.active, false, "session outside root only clears active flag");
  assert.equal(idx.getSession("admin", "d1", "in1").active, true);
  assert.deepEqual(idx.listSessions("admin", "d1").sessions.map((s) => s.id).sort(), ["in1", "out"]);

  // Truncated full frame skips deviceScope reconciliation.
  const res2 = idx.applyManifest("admin", "d1", {
    full: true, truncated: true, updatedAt: 300, sessions: [],
  }, now, { root: ROOT, platform: "macos" });
  assert.deepEqual(res2.tombstoned, []);
  assert.equal(idx.getSession("admin", "d1", "in1").deleted, false);

  // Regular full frame without deviceScope behaves as before (no tombstones).
  const res3 = idx.applyManifest("admin", "d1", {
    full: true, updatedAt: 400, sessions: [],
  }, now);
  assert.deepEqual(res3.tombstoned, []);
  assert.equal(idx.getSession("admin", "d1", "in1").deleted, false);
});

test("applyManifest deviceScope restores a tombstoned session that reappears on device (updatedAt beats tombstone)", () => {
  const idx = open();
  const now = Date.now();
  const ROOT = "/Users/me/.pi/sessions";
  const row = () => sess("s1", { updatedAt: 10, active: true, path: ROOT + "/--a--/1_s1.jsonl", cwd: "/Users/me/p", name: "S" });
  idx.applyManifest("admin", "d1", { full: true, updatedAt: now - 1000, sessions: [row()] }, now);

  const del = idx.applyManifest("admin", "d1", { full: true, updatedAt: now - 500, sessions: [] }, now, { root: ROOT, platform: "macos" });
  assert.deepEqual(del.tombstoned, ["s1"]);
  assert.equal(idx.getSession("admin", "d1", "s1").deleted, true);

  // User restores file from Trash: reappears in device full manifest with older row updatedAt.
  const back = idx.applyManifest("admin", "d1", { full: true, updatedAt: now - 400, sessions: [row()] }, now, { root: ROOT, platform: "macos" });
  assert.equal(back.ok, true);
  const restored = idx.getSession("admin", "d1", "s1");
  assert.equal(restored.deleted, false, "tombstone restored");
  assert.equal(restored.name, "S");
  assert.equal(restored.updatedAt, now - 500 + 1, "restored row timestamp beats tombstone by +1");
  assert.deepEqual(idx.listSessions("admin", "d1").sessions.map((s) => s.id), ["s1"]);
});

test("BUG-2 + R3-1: fallback row with only id+path+updatedAt preserves fields and avoids jumping to frame time", () => {
  const idx = open();
  const now = 2_000_000_000_000;
  const ROOT = "/Users/me/.pi/sessions";
  const file = ROOT + "/--a--/1_s1.jsonl";
  const MTIME = 5000;
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 100,
    sessions: [sess("s1", { updatedAt: MTIME, active: true, path: file, cwd: "/Users/me/proj", name: "My Session", firstMessage: "First message", messageCount: 7, sizeBytes: 1234, createdAt: 5 })],
  }, now);
  // attach fallback row (body temporarily unreadable): id + path + file mtime only.
  // Frame time (7000) is newer than mtime: relay must not overwrite updatedAt with 7000.
  const res = idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: 7000,
    sessions: [{ id: "s1", path: file, updatedAt: MTIME }],
  }, now, { root: ROOT, platform: "macos" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.tombstoned, [], "still on disk, must not tombstone");
  const row = idx.getSession("admin", "d1", "s1");
  assert.equal(row.deleted, false);
  assert.equal(row.updatedAt, MTIME, "keeps file mtime instead of frame time");
  assert.equal(row.name, "My Session", "name preserved");
  assert.equal(row.cwd, "/Users/me/proj", "cwd preserved");
  assert.equal(row.firstMessage, "First message");
  assert.equal(row.messageCount, 7, "messageCount preserved");
  assert.equal(row.sizeBytes, 1234);
  assert.equal(row.createdAt, 5);
});

test("applyManifest tombstoned returns only IDs newly tombstoned by removed (skips already tombstoned)", () => {
  const idx = open();
  const now = Date.now();
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: now - 1000,
    sessions: [sess("r1", { updatedAt: now - 1000, active: true }), sess("r2", { updatedAt: now - 1000, active: true })],
  }, now);
  const res = idx.applyManifest("admin", "d1", { full: false, updatedAt: now - 500, sessions: [], removed: ["r1", "r2", "nope"] }, now);
  assert.deepEqual(res.tombstoned.sort(), ["nope", "r1", "r2"], "all IDs in removed are recorded as tombstones");
  for (const id of ["r1", "r2", "nope"]) assert.equal(idx.getSession("admin", "d1", id).deleted, true);
  const again = idx.applyManifest("admin", "d1", { full: false, updatedAt: now - 400, sessions: [], removed: ["r1"] }, now);
  assert.deepEqual(again.tombstoned, [], "existing tombstones are not returned again");
});

/* ---------------- P9 review round 1 P2-3: removed writes minimal tombstone / forgetSession shape check ---------------- */

test("applyManifest removed writes a minimal tombstone without inheriting name/firstMessage/path/cwd", () => {
  const idx = open();
  const now = Date.now();
  idx.applyManifest("admin", "d1", {
    full: true,
    updatedAt: now - 1000,
    sessions: [sess("s1", { updatedAt: now - 1000, name: "Secret Name", path: "C:/x/s1.jsonl", cwd: "C:/proj", firstMessage: "Secret first", active: true })],
  }, now);
  const res = idx.applyManifest("admin", "d1", { full: false, updatedAt: now - 500, sessions: [], removed: ["s1"] }, now);
  assert.deepEqual(res.tombstoned, ["s1"]);
  assert.deepEqual(idx.getSession("admin", "d1", "s1"), { kind: "session", id: "s1", deleted: true, updatedAt: now - 500 }, "removed writes minimal tombstone directly");
  // Append-only jsonl keeps old rows until compaction; verify the tombstone line itself is minimal.
  const lines = fs.readFileSync(idx._sessionsFile("admin", "d1"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const last = lines[lines.length - 1];
  assert.deepEqual(last, { kind: "session", id: "s1", deleted: true, updatedAt: now - 500 }, "persisted tombstone line is minimal");
  for (const key of ["name", "firstMessage", "path", "cwd"]) assert.equal(key in last, false, "tombstone must not carry " + key);
  assert.deepEqual(idx.listSessions("admin", "d1").sessions, [], "tombstone hidden from list");
});

test("forgetSession rewrites a non-minimal tombstone even at the same millisecond (P2-3)", () => {
  const idx = open();
  const file = idx._sessionsFile("admin", "d1");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Simulate a legacy tombstone carrying old row fields (same millisecond purge calls forgetSession).
  const legacyTombstone = { kind: "session", id: "s1", deleted: true, updatedAt: 500, name: "Secret Name", path: "C:/x/s1.jsonl", cwd: "C:/proj", firstMessage: "Secret first" };
  fs.writeFileSync(file, JSON.stringify(legacyTombstone) + "\n");

  // Same timestamp: old logic returned early leaving the session name on disk; must rewrite now.
  assert.equal(idx.forgetSession("admin", "d1", "s1", 500), true);
  assert.deepEqual(idx.getSession("admin", "d1", "s1"), { kind: "session", id: "s1", deleted: true, updatedAt: 500 });
  assert.equal(fs.readFileSync(file, "utf8").includes("Secret Name"), false, "non-minimal tombstone must be rewritten");
  assert.equal(fs.readFileSync(file, "utf8").includes("C:/x/s1.jsonl"), false);

  // Already minimal and not older: idempotent, no rewrite.
  const before = fs.readFileSync(file, "utf8");
  assert.equal(idx.forgetSession("admin", "d1", "s1", 400), true);
  assert.equal(fs.readFileSync(file, "utf8"), before, "minimal tombstone with older timestamp is not rewritten");
});

test("bulk deletion compacts all previews at the manifest timestamp with one atomic replacement", (t) => {
  const idx = open();
  const rows = Array.from({ length: 401 }, (_, i) => sess("row-" + i, { name: "old-preview-" + i }));
  const ids = rows.map(r => r.id);
  idx.applyManifest("admin", "d1", { sessions: [...rows, sess("keep")], updatedAt: 100 });
  idx.applyManifest("admin", "d1", { sessions: [], removed: ids, updatedAt: 200 });
  const file = idx._sessionsFile("admin", "d1");
  const rename = t.mock.method(fs, "renameSync");
  assert.equal(idx.forgetSessions("admin", "d1", ids, 200), true);
  assert.equal(rename.mock.calls.filter(c => c.arguments[1] === file).length, 1);
  assert.equal(fs.readFileSync(file, "utf8").includes("old-preview-"), false);
  assert.deepEqual(idx.listSessions("admin", "d1").sessions.map(s => s.id), ["keep"]);
  assert.equal(idx.getSession("admin", "d1", ids.at(-1)).deleted, true);
});

test("failed bulk tombstone sync preserves the old index and cache", (t) => {
  const idx = open();
  idx.applyManifest("admin", "d1", { sessions: [sess("one"), sess("two")], updatedAt: 100 });
  const file = idx._sessionsFile("admin", "d1");
  const before = fs.readFileSync(file, "utf8");
  const fail = t.mock.method(fs, "fsyncSync", () => { throw Error("injected write failure"); });
  assert.equal(idx.forgetSessions("admin", "d1", ["one", "two"], 200), false);
  fail.mock.restore();
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(idx.listSessions("admin", "d1").total, 2);
  assert.equal(fs.existsSync(file + ".tmp"), false);
});

test("server-owned device and viewer revocations survive a clock correction; old client reports stay stale", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idx = new AccountIndex(dir);
  const device = { id: "clock", name: "Mac", keys: { sign: { pub: "public-record", addedAt: 3900 } } };
  idx.upsertDevice("admin", device, 3900);
  idx.upsertViewer("admin", { viewerId: "v1", signPub: "public-record" }, 3900);
  idx.upsertDevice("admin", { id: device.id, keys: { sign: { ...device.keys.sign, revokedAt: 2400 } } }, 2400);
  idx.upsertViewer("admin", { viewerId: "v1", revokedAt: 2400 }, 2400);
  assert.equal(idx.upsertDevice("admin", { id: device.id, name: "old", updatedAt: 1500 }, 4000).stale, true);
  for (const store of [idx, new AccountIndex(dir)]) {
    assert.equal(store.getDeviceRow("admin", device.id).name, "Mac");
    assert.equal(store.getDeviceRow("admin", device.id).keys.sign.revokedAt, 2400);
    assert.equal(store.getViewerRow("admin", "v1").revokedAt, 2400);
  }
});

test("credential changes fail on an incomplete write, keep the old binding and allow a durable retry", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idx = new AccountIndex(dir);
  idx.issueDeviceToken("admin", "old", "first");
  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const realClose = fs.closeSync;
  const trackedFds = new Set();
  try {
    fs.openSync = (file, ...args) => {
      const fd = realOpen(file, ...args);
      if (String(file).endsWith("device-tokens.jsonl")) trackedFds.add(fd);
      return fd;
    };
    fs.closeSync = (fd) => {
      trackedFds.delete(fd);
      return realClose(fd);
    };
    fs.writeSync = (fd, buffer, offset = 0, length, position) => {
      if (!trackedFds.has(fd)) return realWrite(fd, buffer, offset, length, position);
      realWrite(fd, buffer, offset, Math.min(10, length), position);
      throw Object.assign(new Error("partial write"), { code: "ENOSPC" });
    };
    assert.throws(() => idx.revokeDeviceTokens("admin", "old"), /partial write/);
  } finally {
    fs.openSync = realOpen;
    fs.writeSync = realWrite;
    fs.closeSync = realClose;
  }
  assert.throws(() => idx.issueDeviceToken("admin", "old", "next", 6100, () => { throw new Error("roster refused"); }), /roster refused/);
  for (const active of [idx, new AccountIndex(dir)]) {
    assert.equal(active.hasDeviceToken("admin", "old"), true);
    assert.deepEqual(active.deviceTokens("admin").map(row => row.hash), ["first"]);
  }
  assert.equal(idx.revokeDeviceTokens("admin", "old"), 1);
  assert.equal(new AccountIndex(dir).hasDeviceToken("admin", "old"), false);
});

test("credential sync failure never acknowledges issuance or revocation ahead of disk", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idx = new AccountIndex(dir);
  idx.issueDeviceToken("admin", "old", "first");
  idx.upsertViewer("admin", { viewerId: "a", signPub: "public-record" });
  const real = fs.fsyncSync;
  const warn = console.warn;
  try {
    fs.fsyncSync = () => { throw Object.assign(new Error("sync failed"), { code: "EIO" }); };
    console.warn = () => {};
    assert.throws(() => idx.revokeDeviceTokens("admin", "old"), /sync failed/);
    assert.throws(() => idx.upsertViewer("admin", { viewerId: "a", revokedAt: Date.now() }), /sync failed/);
    assert.throws(() => idx.upsertDevice("admin", { id: "new", pairedAt: Date.now() }), /sync failed/);
  } finally {
    fs.fsyncSync = real;
    console.warn = warn;
  }
  for (const store of [idx, new AccountIndex(dir)]) {
    assert.equal(store.hasDeviceToken("admin", "old"), true);
    assert.equal(store.getViewerRow("admin", "a").revokedAt, undefined);
    assert.equal(store.getDeviceRow("admin", "new"), null);
  }
});

test("index eviction preserves durable sessions, tombstones and ordering while bounding misses", async t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const idx = new AccountIndex(dir);
  idx.touchAccount("admin");
  for (let n = 0; n < 128; n++) {
    const device = "host" + n;
    assert.equal(idx.applyManifest("admin", device, { updatedAt: 10, sessions: [sess("a"), sess("b")] }).written, 2);
    idx.forgetSession("admin", device, "b", 12);
  }
  for (let i = 0; i < 512; i++) assert.equal(idx.getSession("admin", "missing" + i, "a"), null);
  assert.ok(idx.fileCache.size <= 65);
  for (let n = 0; n < 128; n++) {
    const device = "host" + n;
    assert.equal(idx.applyManifest("admin", device, { updatedAt: 9, sessions: [] }).stale, true);
    assert.equal(idx.getSession("admin", device, "b").deleted, true);
    assert.deepEqual(idx.listSessions("admin", device).sessions.map(row => row.id), ["a"]);
  }
  await compactTick();
  idx.release();
  for (const cache of [idx.fileCache, idx.hotSessions, idx.lastManifestAt, idx.tokenCache]) assert.equal(cache.size, 0);
});

test("an interrupted line or a missing newline cannot swallow the next device and session rows", t => {
  for (const ending of ["complete", "torn"]) {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const index = new AccountIndex(dir);
    index.touchAccount("first");
    index.upsertDevice("first", { id: "one" });
    index.applyManifest("first", "one", { sessions: [sess("original")], updatedAt: 1 });
    const files = [path.join(dir, "index.jsonl"), index._devicesFile("first"), index._sessionsFile("first", "one")];
    index.release();
    for (const file of files) {
      if (ending === "complete") fs.truncateSync(file, fs.statSync(file).size - 1);
      else fs.appendFileSync(file, Buffer.from('{"name":"会').subarray(0, -1));
    }
    const resumed = new AccountIndex(dir);
    resumed.touchAccount("second");
    resumed.upsertDevice("first", { id: "two" });
    assert(resumed.applyManifest("first", "one", { sessions: [sess("added")], updatedAt: 2 }).ok);
    resumed.release();
    const reopened = new AccountIndex(dir);
    assert.deepEqual(reopened.accountIds(), ["first", "second"]);
    assert(reopened.getDeviceRow("first", "one") && reopened.getDeviceRow("first", "two"));
    assert(reopened.getSession("first", "one", "original") && reopened.getSession("first", "one", "added"));
    reopened.release();
  }
});

test("partial manifest batches roll back before a later successful update becomes visible", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const index = new AccountIndex(dir);
  const apply = (updatedAt, ...ids) => index.applyManifest("admin", "desk", { updatedAt, sessions: ids.map(id => sess(id)) });
  assert(apply(1, "stable").ok);
  const file = index._sessionsFile("admin", "desk");
  const before = fs.readFileSync(file);
  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const realClose = fs.closeSync;
  for (const fault of ["short", "reported", "complete"]) {
    const trackedFds = new Set();
    let shortOnce = false;
    const openHook = t.mock.method(fs, "openSync", (target, ...args) => {
      const fd = realOpen(target, ...args);
      if (target === file) trackedFds.add(fd);
      return fd;
    });
    const closeHook = t.mock.method(fs, "closeSync", (fd) => {
      trackedFds.delete(fd);
      return realClose(fd);
    });
    const hook = t.mock.method(fs, "writeSync", (fd, body, offset = 0, length, position) => {
      if (!trackedFds.has(fd)) return realWrite(fd, body, offset, length, position);
      if (fault === "short") {
        if (shortOnce) return 0;
        shortOnce = true;
        return realWrite(fd, body, offset, Math.min(body.indexOf(10, offset) - offset + 8, length), position);
      }
      const sliceLen = fault === "complete" ? length : Math.min(body.indexOf(10, offset) - offset + 8, length);
      realWrite(fd, body, offset, sliceLen, position);
      throw Object.assign(Error("injected"), { code: "ENOSPC" });
    });
    assert.equal(apply(3, "torn-a", "torn-b").reason, "write_failed");
    hook.mock.restore();
    openHook.mock.restore();
    closeHook.mock.restore();
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(index.listSessions("admin", "desk").total, 1);
  }
  assert(apply(2, "retry").ok, "a failed batch never advances the timestamp guard");
  const reopened = new AccountIndex(dir);
  assert.deepEqual(reopened.listSessions("admin", "desk").sessions.map(row => row.id).sort(), ["retry", "stable"]);
  index.release();
  reopened.release();
});

test("forgetSessions skips pointless rewrite when minimal tombstone is already compacted at same timestamp", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const index = new AccountIndex(dir);
  index.applyManifest("admin", "d1", { sessions: [sess("one", { name: "Secret" })], updatedAt: 100 });
  const file = index._sessionsFile("admin", "d1");
  assert.equal(index.forgetSessions("admin", "d1", ["one"], 200), true);
  assert.equal(fs.readFileSync(file, "utf8").includes("Secret"), false);
  const rename = t.mock.method(fs, "renameSync");
  assert.equal(index.forgetSessions("admin", "d1", ["one"], 200), true);
  assert.equal(rename.mock.calls.filter(c => c.arguments[1] === file).length, 0);
  // Fresh instance loading an already-compacted minimal tombstone also skips rewrite at the same timestamp.
  const reopened = new AccountIndex(dir);
  assert.equal(reopened.forgetSessions("admin", "d1", ["one"], 200), true);
  assert.equal(rename.mock.calls.filter(c => c.arguments[1] === file).length, 0);
  rename.mock.restore();
  index.release();
  reopened.release();
});
