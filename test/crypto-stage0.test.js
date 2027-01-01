"use strict";
/**
 * Encryption foundation phase 0 (Design A §8): foundation only, zero behavior change.
 * This file pins four things:
 *  1) Protocol registry: caps crypto.auth/crypto.content, error codes crypto_required/key_mismatch,
 *     and six crypto limits are in protocol/v5.json; RELAY_CAPS tracks implementation phases:
 *     phase 0 declares neither; after phase 1 device identity lands, crypto.auth is included,
 *     and crypto.content (phase 3 content encryption) is included once implemented.
 *  2) Roster: device row keys/prevKeyFps round-trip intact (write, plain upsert inherits, reload
 *     from disk, read hand-written file); legacy device rows without these two keys keep identical
 *     persisted shape byte-for-byte. viewers.jsonl has the same read/write preservation.
 *  3) Store: unknown meta-line fields (including enc/ackFp/rckWrap shapes) survive reload and
 *     reset generation rollover (both sync scan and async index load paths); plain room meta
 *     line shape matches legacy format byte-for-byte.
 *  4) Fingerprint functions: first 8 bytes of public key SHA-256 hex + grouped display
 *     (Design §2.2); Buffer and base64 inputs produce the same result.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const proto = require("../protocol/v5.json");
const { RELAY_CAPS } = require("../relay/wire.js");
const { AccountIndex, safeKey } = require("../relay/index.js");
const { RoomStore } = require("../relay/store.js");
const { keyFingerprint, formatFingerprint } = require("../relay/util.js");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const KEYS = {
  sign: { alg: "ed25519", pub: "c2lnbi1wdWJsaWMta2V5LWJ5dGVzLWZvci10ZXN0cw", addedAt: 111 },
  box: { alg: "p256", pub: "Ym94LXB1YmxpYy1rZXktYnl0ZXMtZm9yLXRlc3Rz" },
};
const PREV_FPS = ["0123456789abcdef"];

/* ---------- 1) Protocol registration ---------- */

test("Protocol registration: caps / error codes / limits complete; RELAY_CAPS matches implemented phases", () => {
  assert.equal(typeof proto.caps["crypto.auth"], "string");
  assert.ok(proto.caps["crypto.auth"].length > 0);
  assert.equal(typeof proto.caps["crypto.content"], "string");
  assert.ok(proto.caps["crypto.content"].length > 0);
  assert.deepEqual(proto.errors.crypto_required.retryable, false);
  assert.ok(proto.errors.crypto_required.message.length > 0);
  assert.deepEqual(proto.errors.key_mismatch.retryable, true);
  assert.ok(proto.errors.key_mismatch.message.length > 0);
  assert.equal(proto.limits.signPubKeyBytes, 44);
  assert.equal(proto.limits.boxPubKeyBytes, 128);
  assert.equal(proto.limits.signatureMaxBytes, 128);
  assert.equal(proto.limits.wrappedKeyMaxBytes, 512);
  assert.equal(proto.limits.authNonceBytes, 32);
  assert.equal(proto.limits.contentKeyFpChars, 16);
  // Phase 1 implemented device identity (pairing key registration / challenge auth / key_update / grant passthrough):
  // crypto.auth belongs in RELAY_CAPS. Phase 3 implemented content encryption (envelope persistence / version gate / migration):
  // crypto.content also belongs in RELAY_CAPS (updated as phases landed; see git history for earlier stages).
  assert.ok(RELAY_CAPS.includes("crypto.auth"));
  assert.ok(RELAY_CAPS.includes("crypto.content"));
});

/* ---------- 2) Device roster keys round-trip ---------- */

test("Device row keys/prevKeyFps: preserved on write, inherited on plain upsert, survive reload", () => {
  const dir = tmpDir("pi-crypto0-dev-");
  const idx = new AccountIndex(dir);
  const r1 = idx.upsertDevice("admin", { id: "dev1", name: "Mac", platform: "darwin", keys: KEYS, prevKeyFps: PREV_FPS }, 1000);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.row.keys, KEYS);
  assert.deepEqual(r1.row.prevKeyFps, PREV_FPS);

  // Plain upsert without keys (routine attach registration) must never wipe public keys
  const r2 = idx.upsertDevice("admin", { id: "dev1", name: "Mac", platform: "darwin", lastAttachAt: 2000 }, 2000);
  assert.deepEqual(r2.row.keys, KEYS, "keys must be preserved verbatim after plain upsert");
  assert.deepEqual(r2.row.prevKeyFps, PREV_FPS);

  // Present directly in the persisted line on disk
  const file = path.join(dir, safeKey("admin"), "devices.jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines[lines.length - 1].keys, KEYS);

  // Still present after reopening in a fresh instance
  const idx2 = new AccountIndex(dir);
  const row = idx2.getDeviceRow("admin", "dev1");
  assert.deepEqual(row.keys, KEYS);
  assert.deepEqual(row.prevKeyFps, PREV_FPS);
});

test("Device row without keys keeps persisted shape byte-for-byte (no extra keys added)", () => {
  const dir = tmpDir("pi-crypto0-plain-");
  const idx = new AccountIndex(dir);
  const { row } = idx.upsertDevice("admin", { id: "dev-old", name: "Old", platform: "linux" }, 1000);
  assert.ok(!("keys" in row), "keyless device row must not contain keys field");
  assert.ok(!("prevKeyFps" in row), "keyless device row must not contain prevKeyFps field");
  assert.deepEqual(
    Object.keys(row),
    ["kind", "id", "name", "platform", "projects", "lastAttachAt", "pairedAt", "firstSeenAt", "updatedAt"],
  );
});

test("Device row keys: hand-written file loads cleanly without loss or error", () => {
  const dir = tmpDir("pi-crypto0-hand-");
  const accDir = path.join(dir, safeKey("admin"));
  fs.mkdirSync(accDir, { recursive: true });
  const hand = {
    kind: "device", id: "dev-hand", name: "Hand", platform: "darwin", projects: [],
    lastAttachAt: 5, pairedAt: 5, firstSeenAt: 5, updatedAt: 5,
    keys: KEYS, prevKeyFps: PREV_FPS, futureField: { x: 1 },
  };
  fs.writeFileSync(path.join(accDir, "devices.jsonl"), JSON.stringify(hand) + "\n");
  const idx = new AccountIndex(dir);
  const row = idx.getDeviceRow("admin", "dev-hand");
  assert.deepEqual(row.keys, KEYS);
  assert.deepEqual(row.prevKeyFps, PREV_FPS);
  assert.deepEqual(row.futureField, { x: 1 });
});

/* ---------- 2b) viewers.jsonl read/write ---------- */

test("viewers.jsonl: upsert/list/reload round-trip preserves fields and inherits omitted ones", () => {
  const dir = tmpDir("pi-crypto0-viewer-");
  const idx = new AccountIndex(dir);
  const v = {
    viewerId: "view1", name: "Phone", signPub: "c2lnbi1wdWI", boxPub: "Ym94LXB1Yg",
    admin: true, futureField: "keep-me",
  };
  const r1 = idx.upsertViewer("admin", v, 1000);
  assert.equal(r1.ok, true);
  assert.equal(r1.row.kind, "viewer");
  assert.equal(r1.row.id, "view1");
  assert.equal(r1.row.createdAt, 1000, "server stamps createdAt on first insert");

  // Second upsert only changes name: public keys, admin flag, and unknown fields must be inherited
  const r2 = idx.upsertViewer("admin", { viewerId: "view1", name: "Tablet" }, 2000);
  assert.equal(r2.row.name, "Tablet");
  assert.equal(r2.row.signPub, "c2lnbi1wdWI");
  assert.equal(r2.row.boxPub, "Ym94LXB1Yg");
  assert.equal(r2.row.admin, true);
  assert.equal(r2.row.futureField, "keep-me");
  assert.equal(r2.row.createdAt, 1000);

  // File location and reload
  const file = path.join(dir, safeKey("admin"), "viewers.jsonl");
  assert.ok(fs.existsSync(file), "viewers.jsonl should live under the account directory");
  const idx2 = new AccountIndex(dir);
  const rows = idx2.listViewers("admin");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].viewerId, "view1");
  assert.equal(rows[0].signPub, "c2lnbi1wdWI");
  assert.equal(idx2.getViewerRow("admin", "view1").name, "Tablet");
  assert.equal(idx2.getViewerRow("admin", "nobody"), null);

  // Missing id is rejected
  assert.equal(idx.upsertViewer("admin", { name: "x" }).ok, false);
  assert.equal(idx.upsertViewer("admin", null).ok, false);
});

/* ---------- 3) store meta unknown fields round-trip ---------- */

const LIMITS = { limit: 10000, maxBytes: 64 * 1024 * 1024 };
const NO_CKPT = { ckptMinBytes: 1024 * 1024 * 1024, ckptIntervalBytes: 1024 * 1024 * 1024 }; // disable checkpoints so load scans meta line
const user = (text, ts = 1) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
const end = (message) => ({ type: "message_end", message });

function doctorMetaLine(dir, roomId, extra) {
  const file = path.join(dir, roomId + ".jsonl");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const meta = JSON.parse(lines[0]);
  assert.equal(meta.k, "meta");
  lines[0] = JSON.stringify({ ...meta, ...extra });
  fs.writeFileSync(file, lines.join("\n"));
  return file;
}

function readMetaLine(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
}

test("store meta: plain room meta line shape matches legacy byte-for-byte (no extra keys)", () => {
  const dir = tmpDir("pi-crypto0-meta-plain-");
  const s = new RoomStore(dir, { persist: true, ...NO_CKPT });
  s.record("r1", end(user("hi", 1)));
  s.flushAll();
  const raw = fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8").split("\n")[0];
  const meta = JSON.parse(raw);
  assert.deepEqual(Object.keys(meta), ["k", "seq", "rev"]);
  assert.equal(raw, JSON.stringify({ k: "meta", seq: 0, rev: meta.rev }), "meta line must not contain a single extra byte");
});

test("store meta: enc/ackFp/rckWrap and unknown fields survive reload + reset rollover (sync scan path)", () => {
  const dir = tmpDir("pi-crypto0-meta-enc-");
  const s = new RoomStore(dir, { persist: true, ...NO_CKPT });
  s.record("r1", end(user("secret history", 1)));
  s.flushAll();
  const extra = { enc: 1, ackFp: "0123456789abcdef", rckWrap: "d3JhcHBlZC1yY2stYmxvYg", zzFuture: { x: 1 } };
  const file = doctorMetaLine(dir, "r1", extra);

  const s2 = new RoomStore(dir, { persist: true, ...NO_CKPT });
  // Load first (scan reads meta line), then reset: the new generation's meta line must keep these fields (Design §5 forbids clearing via reset)
  assert.equal(s2.snapshot("r1", LIMITS).items.length, 1);
  assert.equal(s2.reset("r1"), true);
  s2.record("r1", end(user("new gen", 2)));
  s2.flushAll();
  const meta = readMetaLine(file);
  assert.equal(meta.k, "meta");
  assert.equal(meta.enc, 1);
  assert.equal(meta.ackFp, "0123456789abcdef");
  assert.equal(meta.rckWrap, "d3JhcHBlZC1yY2stYmxvYg");
  assert.deepEqual(meta.zzFuture, { x: 1 });
});

test("store meta: unknown fields survive async index load (large room cold open) and reset rollover", { timeout: 60000 }, async () => {
  const dir = tmpDir("pi-crypto0-meta-async-");
  const s = new RoomStore(dir, { persist: true, ...NO_CKPT });
  const big = end(user("y".repeat(4096), 1));
  for (let i = 0; i < 300; i++) { // ~1.2MB > SYNC_SCAN_MAX_BYTES(1MB) -> async index
    big.message.timestamp = i + 1;
    s.record("r1", big);
  }
  s.flushAll();
  const extra = { enc: 1, ackFp: "fedcba9876543210", rckWrap: "d3JhcHBlZA" };
  const file = doctorMetaLine(dir, "r1", extra);

  const s2 = new RoomStore(dir, { persist: true, ...NO_CKPT });
  assert.equal(s2.info("r1").indexing, true, "large room should use async indexing");
  await s2.whenIndexed("r1");
  assert.equal(s2.reset("r1"), true);
  s2.record("r1", end(user("after", 9999)));
  s2.flushAll();
  const meta = readMetaLine(file);
  assert.equal(meta.enc, 1, "async load (staging->live transfer) must not drop unknown meta fields");
  assert.equal(meta.ackFp, "fedcba9876543210");
  assert.equal(meta.rckWrap, "d3JhcHBlZA");
});

/* ---------- 4) Fingerprint functions ---------- */

test("Fingerprint: first 8 bytes of public key SHA-256 hex; Buffer/base64 match; grouped display", () => {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const expect = crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
  assert.equal(keyFingerprint(der), expect);
  assert.equal(keyFingerprint(der.toString("base64")), expect);
  assert.equal(keyFingerprint(der).length, 16);

  const p256 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der2 = p256.publicKey.export({ type: "spki", format: "der" });
  assert.equal(keyFingerprint(der2), crypto.createHash("sha256").update(der2).digest("hex").slice(0, 16));

  assert.equal(formatFingerprint("3f9ac41de5f60789"), "3f9a c41d e5f6 0789");
  assert.equal(formatFingerprint(keyFingerprint(der)), expect.replace(/(.{4})(?=.)/g, "$1 "));
});
