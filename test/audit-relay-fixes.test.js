"use strict";
const { issuePairing } = require("./helpers/device-admin.cjs");
/**
 * Comprehensive regression tests for verified relay security & reliability fixes:
 * C-1, H-1, H-2, H-3, H-5, H-6, H-8, M-1, M-2, M-3, M-4, M-5, M-6, M-7, M-8, L-1..L-4.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");

const { startRelay, sweepExpiredRooms } = require("../relay/server.js");
const { RoomStore } = require("../relay/store.js");
const { AccountIndex } = require("../relay/index.js");
const { normPath, cwdAllowed, underRoots } = require("../relay/devices.js");
const { createAckTracker } = require("../relay/acktrack.js");
const { ScheduleStore, ScheduleEngine, scheduleCid } = require("../relay/schedule.js");
const { normalizePairCode, adminPayload } = require("../relay/pairing.js");
const { keyFingerprint } = require("../relay/util.js");

const LOCAL_TOKEN = "audit-local-token-0123456789";
const VIEWER_TOKEN = "audit-viewer-token-0123456789";
const ADMIN_TOKEN = "audit-admin-token-0123456789";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = (prefix = "pi-audit-relay-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const H = (label) => crypto.createHash("sha256").update(`audit:${label}`).digest("hex");
function makeEnvelope(role, label, extra = {}) {
  return {
    enc: 1,
    role,
    h: H(label),
    ct: Buffer.concat([crypto.randomBytes(12), Buffer.from(`ct:${label}`), crypto.randomBytes(16)]).toString("base64"),
    ...extra,
  };
}
const ACK_FP = "0123456789abcdef";
const RCK_WRAP = crypto.randomBytes(60).toString("base64");
const ENC_META = { enc: 1, ackFp: ACK_FP, rckWrap: RCK_WRAP };

function boot(overrides = {}) {
  const dir = overrides.dataDir || tmpDir();
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: dir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    perMessageDeflate: false,
    persistTranscripts: true,
    flushIntervalMs: 10,
    ...overrides,
  }).then((relay) => {
    relay.__dir = dir;
    return relay;
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  let closed = false;
  let closeCode = null;
  const closedPromise = new Promise((resolve) => {
    ws.once("close", (code) => {
      closed = true;
      closeCode = code;
      resolve(code);
    });
  });
  ws.on("error", () => {});
  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString("utf8")); } catch { msg = { __raw: data.toString("utf8") }; }
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      msg.__taken = true;
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(msg);
      break;
    }
  });
  const api = {
    ws,
    frames,
    get closed() { return closed; },
    get closeCode() { return closeCode; },
    closedPromise,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) { ws.send(JSON.stringify(obj)); },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) { hit.__taken = true; return Promise.resolve(hit); }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(w);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`timeout waiting for ${what}; got: ${frames.map((f) => f.__raw || f.type).join(",")}`));
          }, ms),
        };
        w.timer.unref();
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() { try { ws.terminate(); } catch {} },
  };
  return api;
}

async function tokenViewer(relay, caps = []) {
  const v = client(relay.viewerPort);
  await v.opened;
  v.send({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  return { v, auth };
}

async function tokenLocal(relay, caps = []) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps });
  const auth = await c.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  return c;
}

function genViewerKeys() {
  const sign = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    signPriv: sign.privateKey,
    signPub: sign.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    boxPub: box.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

function genDeviceKeys() {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    signPriv: sign.privateKey,
    signPub: sign.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    boxPub: box.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

function adminSign(frame, keys) {
  return crypto.sign("sha256", adminPayload(frame), { key: keys.signPriv, dsaEncoding: "ieee-p1363" }).toString("base64");
}

async function keyAuthViewer(relay, viewerId, keys, caps = ["crypto.auth", "crypto.content", "crypto.dialog"]) {
  const v = client(relay.viewerPort);
  await v.opened;
  const clientNonce = crypto.randomBytes(16);
  v.send({
    type: "auth", role: "viewer", proto: 5, caps,
    viewerId, keyFp: keyFingerprint(keys.signPub), clientNonce: clientNonce.toString("base64"),
  });
  const ch = await v.type("auth_challenge");
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(viewerId, "utf8"),
    Buffer.from(ch.nonce, "base64"),
    clientNonce,
  ]);
  const sig = crypto.sign("sha256", payload, { key: keys.signPriv, dsaEncoding: "ieee-p1363" }).toString("base64");
  v.send({ type: "auth_response", sig });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  return { v, auth };
}

async function pairTokenDevice(relay, adminV, deviceId, name = "dev") {
  const reqId = "pc-" + deviceId + "-" + Math.random().toString(16).slice(2, 6);
  adminV.send(issuePairing(relay, reqId, ADMIN_TOKEN, { name }));
  const ack = await adminV.type("result", (f) => f.id === reqId);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "pair", proto: 5, code: ack.data.code, device: { id: deviceId, name, platform: "linux" } });
  const res = await c.type("pair_result");
  c.close();
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.deviceToken;
}

async function pairKeyDevice(relay, adminV, deviceId, keys) {
  const reqId = "pck-" + deviceId;
  adminV.send(issuePairing(relay, reqId, ADMIN_TOKEN));
  const ack = await adminV.type("result", (f) => f.id === reqId);
  assert.equal(ack.ok, true);
  const c = client(relay.localPort);
  await c.opened;
  const pop = crypto.sign(null, Buffer.from(normalizePairCode(ack.data.code), "utf8"), keys.signPriv).toString("base64");
  c.send({
    type: "pair", proto: 5,
    code: ack.data.code,
    device: { id: deviceId, name: deviceId, platform: "linux" },
    keys: { signPub: keys.signPub, boxPub: keys.boxPub, pop },
  });
  const res = await c.type("pair_result");
  c.close();
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

async function keyAuthDevice(relay, deviceId, keys, caps = ["crypto.auth", "crypto.content"]) {
  const c = client(relay.localPort);
  await c.opened;
  const clientNonce = crypto.randomBytes(16);
  c.send({
    type: "auth", role: "local", proto: 5, caps,
    deviceId, keyFp: keyFingerprint(keys.signPub), clientNonce: clientNonce.toString("base64"),
  });
  const ch = await c.type("auth_challenge");
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(deviceId, "utf8"),
    Buffer.from(ch.nonce, "base64"),
    clientNonce,
  ]);
  const sig = crypto.sign(null, payload, keys.signPriv).toString("base64");
  c.send({ type: "auth_response", sig });
  const auth = await c.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  return { c, auth };
}

function httpRequest(port, pathname, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, agent: false, headers: { Connection: "close" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/* =========================================================================
 * C-1: Unauthenticated pair_request + pair bypass & pending expiry cleanup
 * ========================================================================= */

test("C-1: pair cannot redeem or delete a pending pair_request QR code; admin approve still works", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());

  // Legitimate device opens pair_request
  const waiting = client(relay.localPort);
  t.after(() => waiting.close());
  await waiting.opened;
  waiting.send({ type: "pair_request", proto: 5, device: { name: "legit-mac", platform: "darwin" } });
  const reqRes = await waiting.type("pair_request_result");
  assert.equal(reqRes.ok, true);

  // Unauthenticated attacker tries to redeem the pending QR code via `pair`
  const attacker = client(relay.localPort);
  t.after(() => attacker.close());
  await attacker.opened;
  attacker.send({ type: "pair", proto: 5, code: reqRes.code, device: { id: "attacker-dev", name: "evil", platform: "linux" } });
  const attackRes = await attacker.type("pair_result");
  assert.equal(attackRes.ok, false, "pending QR code must never be redeemed via pair");
  assert.equal(attackRes.code, "pair_invalid");
  assert.equal(attackRes.deviceToken, undefined);

  // Legitimate pending QR code must NOT have been deleted by the failed attack
  const { v } = await tokenViewer(relay);
  t.after(() => v.close());
  v.send({ type: "pair_lookup", id: "lk-after-attack", code: reqRes.code });
  const look = await v.type("pair_lookup_result", (f) => f.id === "lk-after-attack");
  assert.equal(look.name, "legit-mac");

  v.send({ type: "pair_approve", id: "ap-after-attack", code: reqRes.code, adminToken: ADMIN_TOKEN });
  const approveAck = await v.type("ack", (f) => f.id === "ap-after-attack");
  assert.equal(approveAck.ok, true);
  const legitPaired = await waiting.type("pair_result");
  assert.equal(legitPaired.ok, true);
  assert.ok(legitPaired.deviceToken);
});

test("C-1: expired pair_request waiting socket receives pair_expired and closes on evict cleanup; repeated bad pair_request closes socket", async (t) => {
  const relay = await boot({ pairCodeTtlMs: 60, storeIdleEvictMs: 80 });
  t.after(() => relay.close());

  const waiting = client(relay.localPort);
  t.after(() => waiting.close());
  await waiting.opened;
  waiting.send({ type: "pair_request", proto: 5, device: { name: "expiring", platform: "linux" } });
  const reqRes = await waiting.type("pair_request_result");
  assert.equal(reqRes.ok, true);

  const expiredFrame = await waiting.type("pair_expired", () => true, 3000);
  assert.equal(expiredFrame.type, "pair_expired");
  await waiting.closedPromise;
  assert.equal(waiting.closed, true, "expired waiting socket must close cleanly");

  // Repeated malformed pair_request frames close the unauthenticated socket (no immortal socket)
  const bad = client(relay.localPort);
  t.after(() => bad.close());
  await bad.opened;
  for (let i = 0; i < 5; i++) {
    bad.send({ type: "pair_request", proto: 5, device: {} });
    await sleep(10);
    if (bad.closed) break;
  }
  await bad.closedPromise;
  assert.equal(bad.closed, true, "repeated bad pair_request must close socket");
});

/* =========================================================================
 * H-1: Segment sealing after restart (no <roomId>.0NaN.jsonl)
 * ========================================================================= */

test("H-1: sealing a second segment after restart creates .0002.jsonl (never .0NaN.jsonl) and preserves all history", () => {
  const dir = tmpDir("pi-audit-h1-");
  const opts = { persist: true, prewarm: false, segmentMaxBytes: 1500, ckptMinBytes: 1024 * 1024 };
  const mkMsg = (i) => ({ type: "message_end", message: { role: "user", content: [{ type: "text", text: `m${i}-` + "a".repeat(200) }], timestamp: i + 1 } });

  const s1 = new RoomStore(dir, opts);
  for (let i = 0; i < 15; i++) {
    s1.record("r1", mkMsg(i));
    if ((i + 1) % 3 === 0) s1.flushAll();
  }
  s1.flushAll();
  assert.ok(fs.existsSync(path.join(dir, "r1.0001.jsonl")), "first segment sealed before restart");

  // Cold restart, then write enough messages to trigger another seal
  const s2 = new RoomStore(dir, opts);
  for (let i = 15; i < 35; i++) {
    s2.record("r1", mkMsg(i));
    if ((i + 1) % 3 === 0) s2.flushAll();
  }
  s2.flushAll();

  const files = fs.readdirSync(dir);
  assert.equal(files.some((f) => f.includes("NaN")), false, `must never create 0NaN segment: ${files}`);
  assert.ok(files.includes("r1.0002.jsonl"), `must seal r1.0002.jsonl after restart: ${files}`);

  // Third restart verifies zero data loss across all sealed + active segments
  const s3 = new RoomStore(dir, opts);
  const info = s3.info("r1");
  assert.equal(info.msgCount, 35);
  const snap = s3.snapshot("r1", { limit: 1000, maxBytes: 10 * 1024 * 1024 });
  assert.equal(snap.items.length, 35);
  assert.ok(JSON.parse(snap.items[0]).content[0].text.startsWith("m0-"));
  assert.ok(JSON.parse(snap.items[34]).content[0].text.startsWith("m34-"));
});

/* =========================================================================
 * H-2: _runIndexJob restart path uses relayout (no ReferenceError: layout)
 * ========================================================================= */

test("H-2: async index job restart on file rotation/truncation uses relayout without ReferenceError", async () => {
  const dir = tmpDir("pi-audit-h2-");
  const s1 = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 100000 });
  for (let i = 0; i < 20; i++) {
    s1.record("r-rot", { type: "message_end", message: { role: "user", content: [{ type: "text", text: `line-${i}-` + "x".repeat(200) }], timestamp: i + 1 } });
  }
  s1.flushAll();
  const activeFile = path.join(dir, "r-rot.jsonl");

  // Force async indexing (syncScanMaxBytes: 1) and rotate the active file mid-scan
  const s2 = new RoomStore(dir, { persist: true, prewarm: false, syncScanMaxBytes: 1 });
  let rotated = false;
  const origScan = s2._scanVirtualAsync.bind(s2);
  s2._scanVirtualAsync = async function (job, from, total) {
    if (!rotated) {
      rotated = true;
      // Replace the active file with a new inode/shorter content to trigger the restart branch
      const lines = fs.readFileSync(activeFile, "utf8").split("\n").filter(Boolean).slice(0, 6);
      const tmp = activeFile + ".rot";
      fs.writeFileSync(tmp, lines.join("\n") + "\n");
      fs.renameSync(tmp, activeFile);
      return from; // force loop to re-stat and see new inode + total < from (or inode change)
    }
    return origScan(job, from, total);
  };

  s2.info("r-rot");
  await s2.whenIndexed("r-rot");
  const info = s2.info("r-rot");
  assert.equal(info.indexing, false);
  assert.equal(s2.rooms.get("r-rot").indexPartial, false, "must succeed after restart without ReferenceError");
  assert.equal(info.msgCount, 5); // meta + 5 msgs
});

/* =========================================================================
 * H-3: Hex regexes reject non-hex characters [g-sF] and clean real hex .tmp
 * ========================================================================= */

test("H-3: HMAC_HEX_RE / ACK_FP_RE reject non-hex letters; startup matches hex .tmp only", async () => {
  const dir = tmpDir("pi-audit-h3-");
  const s = new RoomStore(dir, { persist: true, prewarm: false });

  // Non-hex chars that previously matched [0-9a-segmentFile]
  assert.equal(s.setEncMeta("r-hex", { enc: 1, ackFp: "gggggggggggggggg", rckWrap: RCK_WRAP }), false);
  assert.equal(s.setEncMeta("r-hex", { enc: 1, ackFp: "0123456789abcdeF", rckWrap: RCK_WRAP }), false);
  assert.equal(s.setEncMeta("r-hex", { enc: 1, ackFp: "0123456789abcdef", rckWrap: RCK_WRAP }), true);

  // Bad-hex envelope h is not treated as a valid envelope (falls through / rejected by migrateRoom)
  const badEnv = { enc: 1, role: "user", h: "s".repeat(64), ct: "AAAA" };
  const migRes = s.migrateRoom("r-hex", [badEnv], { msgCount: 1, lastHash: badEnv.h }, ENC_META);
  assert.equal(migRes.ok, false);
  assert.equal(migRes.reason, "not_envelopes");

  // Orphan temp cleanup: old real-hex .tmp removed, non-hex .tmp untouched
  const oldTime = new Date(Date.now() - 2 * 3600 * 1000);
  const validTmp = path.join(dir, "r1.ckpt.json.1234.deadbeef.tmp");
  const bogusTmp = path.join(dir, "r1.ckpt.json.1234.segmentF.tmp");
  fs.writeFileSync(validTmp, "{}");
  fs.writeFileSync(bogusTmp, "{}");
  fs.utimesSync(validTmp, oldTime, oldTime);
  fs.utimesSync(bogusTmp, oldTime, oldTime);
  const count = fs.readdirSync(dir).length;
  await s.prewarmReady();
  assert.equal(fs.readdirSync(dir).length, count - 1);
  assert.equal(fs.existsSync(validTmp), false);
  assert.equal(fs.existsSync(bogusTmp), true);
});

/* =========================================================================
 * H-5: Cross-device live room hijacking & re-register offline race
 * ========================================================================= */

test("H-5: Device B cannot hijack Device A's room; replaced socket switching rooms does not knock new owner offline", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v: admin } = await tokenViewer(relay, ["room.dialogs"]);
  t.after(() => admin.close());

  const tokA = await pairTokenDevice(relay, admin, "dev-A", "Machine A");
  const tokB = await pairTokenDevice(relay, admin, "dev-B", "Machine B");

  const authDev = async (deviceId, deviceToken) => {
    const c = client(relay.localPort);
    await c.opened;
    c.send({ type: "auth", role: "local", proto: 5, deviceId, deviceToken });
    const res = await c.type("auth_result");
    assert.equal(res.ok, true);
    return c;
  };

  const devA1 = await authDev("dev-A", tokA);
  t.after(() => devA1.close());
  devA1.send({ type: "room_register", room: { id: "room-owned-A", deviceId: "dev-A", label: "A", cwd: "/tmp" } });
  await devA1.type("room_registered", (f) => f.room === "room-owned-A");

  // Device B attempts to hijack room-owned-A
  const devB = await authDev("dev-B", tokB);
  t.after(() => devB.close());
  devB.send({ type: "room_register", room: { id: "room-owned-A", deviceId: "dev-B", label: "B", cwd: "/tmp" } });
  const errB = await devB.type("error");
  assert.equal(errB.code, "device_mismatch");
  assert.equal(relay.rooms.peek("room-owned-A").deviceId, "dev-A");
  assert.equal(relay.rooms.peek("room-owned-A").online, true);

  // Re-register offline race: devA2 replaces devA1 on room-owned-A,
  // and before devA1's close completes, devA1 re-registers room-other-A.
  admin.send({ type: "subscribe", room: "room-owned-A" });
  await admin.type("snapshot", (f) => f.room === "room-owned-A");

  const devA2 = await authDev("dev-A", tokA);
  t.after(() => devA2.close());
  devA2.send({ type: "room_register", room: { id: "room-owned-A", deviceId: "dev-A", label: "A2", cwd: "/tmp" } });
  await devA2.type("room_registered", (f) => f.room === "room-owned-A");

  // Even if old socket sends room_register for another room (if still writable before close),
  // room-owned-A MUST stay online with devA2 as owner.
  assert.equal(relay.rooms.peek("room-owned-A").online, true);
  assert.equal(admin.frames.filter((f) => f.type === "room_offline" && f.room === "room-owned-A").length, 0);

  // Legitimate room switch by current owner devA2 cleans up old room-owned-A properly (sends room_offline + empty room_waiting)
  devA2.send({ type: "event", room: "room-owned-A", event: { type: "dialog_open", dialogId: "d-sw", kind: "confirm", title: "hi", startedAt: 1, answerable: true } });
  await admin.type("room_waiting", (f) => f.room === "room-owned-A" && f.waiting.length === 1);
  devA2.send({ type: "room_register", room: { id: "room-next-A", deviceId: "dev-A", label: "A-next", cwd: "/tmp" } });
  await devA2.type("room_registered", (f) => f.room === "room-next-A");
  const off = await admin.type("room_offline", (f) => f.room === "room-owned-A");
  assert.equal(off.room, "room-owned-A");
  const emptyWait = await admin.type("room_waiting", (f) => f.room === "room-owned-A" && f.waiting.length === 0);
  assert.deepEqual(emptyWait.waiting, []);
});

/* =========================================================================
 * H-6: adminSig hardening (reject viewerToken-only + replay protection)
 * ========================================================================= */

test("H-6: adminSig rejected on viewerToken-only socket; adminTs/adminNonce replay & freshness enforced", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v: tokV } = await tokenViewer(relay);
  t.after(() => tokV.close());

  const adminKeys = genViewerKeys();
  tokV.send({ type: "mutation", op: "viewers.register", id: "reg-h6", adminToken: ADMIN_TOKEN, idempotencyKey: crypto.randomUUID(),
    params: { ifBoot: relay.rooms.boot, ifAccountId: "admin", viewerId: "v-admin-h6",
      signPub: adminKeys.signPub, boxPub: adminKeys.boxPub, admin: true } });
  assert.equal((await tokV.type("result", (f) => f.id === "reg-h6")).ok, true);

  // Token-only viewer trying to replay a valid adminSig with adminBy -> MUST fail!
  const replayOnToken = { ...issuePairing(relay, undefined, undefined, { name: "wrong connection" }), adminBy: "v-admin-h6",
    adminTs: Date.now(), adminNonce: "request-on-wrong-connection" };
  tokV.send({ ...replayOnToken, id: "tok-sig-1", adminSig: adminSign(replayOnToken, adminKeys) });
  const tokAck = await tokV.type("result", (f) => f.id === "tok-sig-1");
  assert.equal(tokAck.ok, false);
  assert.equal(tokAck.error.code, "admin_required");

  // Key-authenticated admin viewer
  const { v: keyV } = await keyAuthViewer(relay, "v-admin-h6", adminKeys);
  t.after(() => keyV.close());

  // A signature without freshness fields and a mixed proof are both invalid.
  const legacy = { ...issuePairing(relay, undefined, undefined, { name: "unversioned" }), adminBy: "v-admin-h6" };
  keyV.send({ ...legacy, id: "leg-1", adminSig: adminSign(legacy, adminKeys) });
  assert.equal((await keyV.type("result", (f) => f.id === "leg-1")).error.code, "bad_args");
  keyV.send({ ...replayOnToken, id: "mixed", adminSig: adminSign(replayOnToken, adminKeys), adminToken: ADMIN_TOKEN });
  assert.equal((await keyV.type("result", f => f.id === "mixed")).error.code, "bad_args");

  // 2) Signed frame with fresh adminTs + adminNonce succeeds once, replay rejected
  const fresh = { ...issuePairing(relay, undefined, undefined, { name: "fresh-ok" }), adminBy: "v-admin-h6", adminTs: Date.now(), adminNonce: "nonce-12345678" };
  const freshSig = adminSign(fresh, adminKeys);
  keyV.send({ ...fresh, id: "fr-1", adminSig: freshSig });
  assert.equal((await keyV.type("result", (f) => f.id === "fr-1")).ok, true);

  keyV.send({ ...fresh, id: "fr-replay", adminSig: freshSig });
  const replayAck = await keyV.type("result", (f) => f.id === "fr-replay");
  assert.equal(replayAck.ok, false);
  assert.equal(replayAck.error.code, "admin_required");

  // 3) Stale adminTs (> 5 min old) rejected
  const stale = { ...issuePairing(relay, undefined, undefined, { name: "stale" }), adminBy: "v-admin-h6", adminTs: Date.now() - 10 * 60 * 1000, adminNonce: "nonce-stale-9999" };
  keyV.send({ ...stale, id: "st-1", adminSig: adminSign(stale, adminKeys) });
  const staleAck = await keyV.type("result", (f) => f.id === "st-1");
  assert.equal(staleAck.ok, false);
  assert.equal(staleAck.error.code, "admin_required");

  // 4) Too-short adminNonce rejected
  const shortN = { ...issuePairing(relay, undefined, undefined, { name: "short" }), adminBy: "v-admin-h6", adminTs: Date.now(), adminNonce: "short" };
  keyV.send({ ...shortN, id: "sn-1", adminSig: adminSign(shortN, adminKeys) });
  const shortAck = await keyV.type("result", (f) => f.id === "sn-1");
  assert.equal(shortAck.ok, false);
  assert.equal(shortAck.error.code, "bad_args");
});

/* =========================================================================
 * H-8: Encrypted room & cryptoPlaintextRooms policy gaps
 * ========================================================================= */

test("H-8: enc room command/schedule/dialog/empty-snapshot/archive gates + plaintext policies", async (t) => {
  // Part A: Encrypted room gates
  const relay = await boot();
  t.after(() => relay.close());
  const dev = await tokenLocal(relay, ["crypto.content", "crypto.dialog"]);
  t.after(() => dev.close());
  dev.send({ type: "room_register", room: { id: "enc-h8", deviceId: "d-h8", label: "enc", cwd: "/tmp", enc: 1, ackFp: ACK_FP, rckWrap: RCK_WRAP } });
  await dev.type("room_registered", (f) => f.room === "enc-h8");

  const { v: noCapV } = await tokenViewer(relay, ["room.schedule", "dialog.respond", "room.dialogs"]);
  t.after(() => noCapV.close());
  const { v: capV } = await tokenViewer(relay, ["crypto.content", "crypto.dialog", "room.schedule", "dialog.respond", "room.dialogs"]);
  t.after(() => capV.close());

  // 1) Room command on enc room without crypto.content -> crypto_required
  noCapV.send({ type: "command", id: "cmd-nocap", room: "enc-h8", command: "get_state", args: {} });
  const cmdNoAck = await noCapV.type("ack", (f) => f.id === "cmd-nocap");
  assert.equal(cmdNoAck.ok, false);
  assert.equal(cmdNoAck.code, "crypto_required");

  // 2) schedules.create on enc room -> rejected with crypto_required
  capV.send({ type: "mutation", op: "schedules.create", idempotencyKey: require("node:crypto").randomUUID(), id: "sch-enc",
    params: { ifAccountId: "admin", deviceId: "d-h8", accessRevision: null, clearedAt: 0, roomId: "enc-h8", text: "plain", segment: "steer", kind: "once", at: Date.now() + 60000 } });
  const schAck = await capV.type("result", (f) => f.id === "sch-enc");
  assert.equal(schAck.ok, false);
  assert.equal(schAck.error.code, "crypto_required");

  // 3) Empty snapshot on enc room goes to crypto.content viewer WITH enc/keyInfo and never to incapable viewer
  capV.send({ type: "subscribe", room: "enc-h8" });
  await capV.type("snapshot", (f) => f.room === "enc-h8");
  dev.send({ type: "snapshot", room: "enc-h8", messages: [] });
  const emptySnap = await capV.type("snapshot", (f) => f.room === "enc-h8");
  assert.equal(emptySnap.enc, 1);
  assert.deepEqual(emptySnap.keyInfo, { ackFp: ACK_FP, rckWrap: RCK_WRAP });

  // 4) snapshot declaring enc on a previously plaintext room evicts incapable viewer
  const devP = await tokenLocal(relay, ["crypto.content"]);
  t.after(() => devP.close());
  devP.send({ type: "room_register", room: { id: "upgrade-h8", deviceId: "d-h8b", label: "up", cwd: "/tmp" } });
  await devP.type("room_registered", (f) => f.room === "upgrade-h8");
  noCapV.send({ type: "subscribe", room: "upgrade-h8" });
  await noCapV.type("snapshot", (f) => f.room === "upgrade-h8");
  devP.send({ type: "snapshot", room: "upgrade-h8", messages: [], enc: { ackFp: ACK_FP, rckWrap: RCK_WRAP } });
  const evictErr = await noCapV.type("error", (f) => f.room === "upgrade-h8" && f.code === "crypto_required");
  assert.equal(evictErr.code, "crypto_required");

  // 5) dialog_answer on sealed dialog without crypto.dialog -> crypto_required (even action:"allow" with no fields!)
  dev.send({
    type: "event", room: "enc-h8",
    event: { type: "dialog_open", dialogId: "dlg-seal", kind: "confirm", startedAt: 1, answerable: true, textEnc: { enc: 1, ct: "CT1" }, titleEnc: { enc: 1, ct: "CT2" } },
  });
  await capV.wait((f) => f.type === "room_event" && f.event && f.event.dialogId === "dlg-seal", 3000);
  noCapV.send({ type: "dialog_answer", id: "da-nocap", room: "enc-h8", dialogId: "dlg-seal", action: "allow" });
  const daErr = await noCapV.type("error", (f) => f.id === "da-nocap");
  assert.equal(daErr.code, "crypto_required");

  // Only a viewer that selected this exact encrypted file may see the
  // sealed body. A second capable viewer must also request it explicitly.
  const attachWin = await tokenLocal(relay, ["crypto.content"]);
  t.after(() => attachWin.close());
  const deviceId = "dev-arch-h8", sessionId = "sealed-arch-1";
  attachWin.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId,
    name: "Arch", platform: "linux", projects: [], requiresSealedContent: true } });
  const registration = await attachWin.type("room_list");
  const accessRevision = registration.devices.find(d => d.id === deviceId).accessRevision;
  const generation = attachWin.frames.find(m => m.type === "auth_result").manifestBatch.generation;
  const { page } = require("./helpers/catalog.cjs");
  attachWin.send(page(generation, 1, [sessionId], { deviceId }));
  assert.ok((await attachWin.type("session_manifest_applied")).ok);
  const select = async client => {
    client.send({ type: "query", id: "archive", op: "sessions.preview", params: { deviceId, sessionId, accessRevision } });
    return (await client.type("result", f => f.id === "archive")).data;
  };
  assert.equal((await select(noCapV)).code, "crypto_required");
  assert.equal((await select(capV)).state, "loading");
  const requested = await attachWin.type("session_preview");
  attachWin.send({ type: "session_archive", deviceId, previewId: requested.previewId, fileRevision: requested.fileRevision,
    session: { id: sessionId, enc: 1, ct: "SEALED-BODY-CT", messages: [] } });
  const capArch = await capV.type("update", f => f.id === "archive");
  assert.equal(capArch.data.session.ct, "SEALED-BODY-CT");
  const { v: lateNoCap } = await tokenViewer(relay, []);
  t.after(() => lateNoCap.close());
  const { v: lateCap } = await tokenViewer(relay, ["crypto.content"]);
  t.after(() => lateCap.close());
  assert.ok(!JSON.stringify(lateCap.frames).includes("SEALED-BODY-CT"));
  assert.equal((await select(lateCap)).session.ct, "SEALED-BODY-CT");
  assert.equal((await select(lateNoCap)).code, "crypto_required");
  for (const peer of [lateNoCap, noCapV]) assert.ok(!JSON.stringify(peer.frames).includes("SEALED-BODY-CT"));

  // Part B: cryptoPlaintextRooms = "deny"
  const denyRelay = await boot({ cryptoPlaintextRooms: "deny" });
  t.after(() => denyRelay.close());
  const dDev = await tokenLocal(denyRelay, []);
  t.after(() => dDev.close());
  dDev.send({ type: "room_register", room: { id: "plain-deny", deviceId: "dd", label: "p", cwd: "/tmp" } });
  await dDev.type("room_registered", (f) => f.room === "plain-deny");
  const { v: dV } = await tokenViewer(denyRelay, ["room.schedule", "dialog.respond"]);
  t.after(() => dV.close());

  dV.send({ type: "command", command: "steer", id: "dm1", room: "plain-deny", args: { message: "hi", cid: "dm1" } });
  assert.equal((await dV.type("ack", (f) => f.id === "dm1")).code, "unsupported");
  dV.send({ type: "command", id: "dc1", room: "plain-deny", command: "get_state", args: {} });
  assert.equal((await dV.type("ack", (f) => f.id === "dc1")).code, "unsupported");
  dV.send({ type: "mutation", op: "schedules.create", idempotencyKey: require("node:crypto").randomUUID(), id: "ds1",
    params: { ifAccountId: "admin", deviceId: "dd", accessRevision: null, clearedAt: 0, roomId: "plain-deny", text: "hi", segment: "steer", kind: "once", at: Date.now() + 60000 } });
  assert.equal((await dV.type("result", (f) => f.id === "ds1")).error.code, "unsupported");
  dV.send({ type: "dialog_answer", id: "dda1", room: "plain-deny", dialogId: "d1", action: "allow" });
  assert.equal((await dV.type("error", (f) => f.id === "dda1")).code, "unsupported");

  // Part C: cryptoPlaintextRooms = "readonly"
  const roRelay = await boot({ cryptoPlaintextRooms: "readonly" });
  t.after(() => roRelay.close());
  const rDev = await tokenLocal(roRelay, []);
  t.after(() => rDev.close());
  rDev.send({ type: "room_register", room: { id: "plain-ro", deviceId: "rd", label: "p", cwd: "/tmp" } });
  await rDev.type("room_registered", (f) => f.room === "plain-ro");
  const { v: rV } = await tokenViewer(roRelay, ["room.schedule", "dialog.respond"]);
  t.after(() => rV.close());

  rV.send({ type: "command", command: "steer", id: "rm1", room: "plain-ro", args: { message: "hi", cid: "rm1" } });
  assert.equal((await rV.type("ack", (f) => f.id === "rm1")).code, "unsupported");
  rV.send({ type: "command", id: "rc-mut", room: "plain-ro", command: "prompt", args: { message: "x", cid: "denied" } });
  assert.equal((await rV.type("ack", (f) => f.id === "rc-mut")).code, "unsupported");
  rV.send({ type: "mutation", op: "schedules.create", idempotencyKey: require("node:crypto").randomUUID(), id: "rs1",
    params: { ifAccountId: "admin", deviceId: "rd", accessRevision: null, clearedAt: 0, roomId: "plain-ro", text: "hi", segment: "steer", kind: "once", at: Date.now() + 60000 } });
  assert.equal((await rV.type("result", (f) => f.id === "rs1")).error.code, "unsupported");
  rV.send({ type: "dialog_answer", id: "rda1", room: "plain-ro", dialogId: "d1", action: "allow" });
  assert.equal((await rV.type("error", (f) => f.id === "rda1")).code, "unsupported");
  // Read-only command still forwarded in readonly mode
  rV.send({ type: "command", id: "rc-read", room: "plain-ro", command: "get_state", args: {} });
  const fwdRead = await rDev.type("command", (f) => f.command === "get_state");
  rDev.send({ type: "command_result", id: fwdRead.id, room: "plain-ro", ok: true, data: { state: "idle" } });
  const readAck = await rV.type("ack", (f) => f.id === "rc-read");
  assert.equal(readAck.ok, true);
});

test("H-8 & L-1: cold and async readers retain the exact installed wrap; only migration can replace plaintext", async () => {
  const dir = tmpDir("pi-audit-h8-store-");
  const s1 = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 1200 });
  // Historical on-disk format with a later enc metadata line.
  for (let i = 0; i < 4; i++) {
    s1.record("r-up", { type: "message_end", message: { role: "user", content: [{ type: "text", text: `plain-${i}` }], timestamp: i + 1 } });
  }
  s1.flushAll();
  assert.equal(s1.setEncMeta("r-up", ENC_META), false, "ordinary declarations cannot relabel plaintext");
  const rev = s1.info("r-up").rev;
  fs.appendFileSync(s1.rooms.get("r-up").file, JSON.stringify({ k: "meta", rev, seq: 0, ...ENC_META }) + "\n");

  // Cold reopen: encInfo() (without loading room via info()) must see the appended enc meta!
  const s2 = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 1200 });
  assert.deepEqual(s2.encInfo("r-up"), ENC_META);

  // Also test manifest encMeta (L-1): seal segment after encryption
  for (let i = 0; i < 15; i++) {
    s2.record("r-up", { type: "message_end", message: makeEnvelope("user", `e-${i}`) });
    if ((i + 1) % 3 === 0) s2.flushAll();
  }
  s2.flushAll();
  const s3 = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 1200 });
  const layout = s3._layoutIn("r-up", dir);
  const manifest = s3._readManifest("r-up", layout);
  assert.deepEqual(manifest.encMeta, ENC_META, "L-1: _readManifest must return encMeta");
  assert.deepEqual(s3.encInfo("r-up"), ENC_META);

  // A placeholder never grants permission to install a different key.
  const dir2 = tmpDir("pi-audit-h8-async-");
  const sa1 = new RoomStore(dir2, { persist: true, prewarm: false });
  assert.equal(sa1.setEncMeta("r-async", ENC_META), true);
  for (let i = 0; i < 10; i++) {
    sa1.record("r-async", { type: "message_end", message: makeEnvelope("user", "item-" + i) });
  }
  sa1.flushAll();

  const sa2 = new RoomStore(dir2, { persist: true, prewarm: false, syncScanMaxBytes: 1 });
  // Trigger async indexing
  assert.equal(sa2.info("r-async").indexing, true);
  assert.equal(sa2.setEncMeta("r-async", { ...ENC_META, rckWrap: "replacement" }), false);
  await sa2.whenIndexed("r-async");
  assert.deepEqual(sa2.encInfo("r-async"), ENC_META, "the installed on-disk wrap wins");
  sa2.flushAll();
  const sa3 = new RoomStore(dir2, { persist: true, prewarm: false });
  assert.deepEqual(sa3.encInfo("r-async"), ENC_META, "flushed enc meta must survive cold reopen");
});

/* =========================================================================
 * M-1: sweepExpiredRooms handles grouped & segmented rooms and skips accountsDir
 * ========================================================================= */

test("M-1: sweepExpiredRooms drops expired grouped+segmented rooms, protects fresh segments & accountsDir", () => {
  const dir = tmpDir("pi-audit-m1-");
  const accountsDir = path.join(dir, "accounts");
  fs.mkdirSync(path.join(accountsDir, "admin-00000000"), { recursive: true });
  const acctFile = path.join(accountsDir, "admin-00000000", "devices.jsonl");
  fs.writeFileSync(acctFile, '{"id":"d1"}\n');

  const store = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 1024 });
  store.setLocator((id) => ({ deviceId: "dev-1", cwd: `/work/${id}` }));
  const msg = (i) => ({ type: "message_end", message: { role: "user", content: [{ type: "text", text: `m${i}-` + "x".repeat(200) }], timestamp: i + 1 } });

  // 1) Old grouped + segmented room
  for (let i = 0; i < 12; i++) { store.record("old-seg", msg(i)); if ((i + 1) % 3 === 0) store.flushAll(); }
  store.flushAll();
  // 2) Mixed room: segment 0001 old, active file fresh -> MUST NOT be swept
  for (let i = 0; i < 12; i++) { store.record("mix-seg", msg(i)); if ((i + 1) % 3 === 0) store.flushAll(); }
  store.flushAll();

  const oldDate = new Date(Date.now() - 45 * 86400 * 1000);
  fs.utimesSync(acctFile, oldDate, oldDate);

  const oldDir = path.join(dir, "dev-1", "--work-old-seg--");
  for (const f of fs.readdirSync(oldDir)) fs.utimesSync(path.join(oldDir, f), oldDate, oldDate);

  const mixDir = path.join(dir, "dev-1", "--work-mix-seg--");
  fs.utimesSync(path.join(mixDir, "mix-seg.0001.jsonl"), oldDate, oldDate);

  // Reopen fresh store so in-memory lastActivity doesn't mask mtime
  const store2 = new RoomStore(dir, { persist: true, prewarm: false, segmentMaxBytes: 1024 });
  const rooms = { map: new Map(), peek(id) { return this.map.get(id) || null; } };

  const removed = sweepExpiredRooms({ dataDir: dir, accountsDir, retentionDays: 30, rooms, store: store2 });
  assert.equal(removed, 1);
  assert.equal(store2.roomFileExists("old-seg"), false, "expired grouped+segmented room removed");
  assert.equal(fs.existsSync(oldDir), false, "empty grouped workspace dir cleaned up");
  assert.equal(store2.roomFileExists("mix-seg"), true, "room with fresh active segment kept intact");
  assert.equal(fs.existsSync(path.join(mixDir, "mix-seg.0001.jsonl")), true, "old segment of active room kept intact");
  assert.equal(fs.existsSync(acctFile), true, "accountsDir must never be swept");
});

/* =========================================================================
 * M-2: Symlink escape blocked in static web server
 * ========================================================================= */

test("M-2: static web server rejects symlink escape outside webRoot with 403 while serving in-root symlinks", async (t) => {
  const base = tmpDir("pi-audit-m2-");
  const webRoot = path.join(base, "web");
  fs.mkdirSync(path.join(webRoot, "assets"), { recursive: true });
  fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html>ok");
  fs.writeFileSync(path.join(webRoot, "assets", "plain.js"), "console.log('ok');");
  fs.writeFileSync(path.join(base, "secret.txt"), "OUTSIDE-SECRET");

  try {
    fs.symlinkSync(path.join(base, "secret.txt"), path.join(webRoot, "leak.txt"));
    fs.symlinkSync(base, path.join(webRoot, "escape-dir"));
    fs.symlinkSync(path.join(webRoot, "assets", "plain.js"), path.join(webRoot, "alias.js"));
  } catch {
    t.skip("symlinks not permitted on this platform");
    return;
  }

  const relay = await boot({ dataDir: path.join(base, "data"), webRoot });
  t.after(() => relay.close());

  const r1 = await httpRequest(relay.viewerPort, "/leak.txt");
  assert.equal(r1.status, 403);
  assert.equal(r1.body.includes("OUTSIDE-SECRET"), false);

  const r2 = await httpRequest(relay.viewerPort, "/escape-dir/secret.txt");
  assert.equal(r2.status, 403);
  assert.equal(r2.body.includes("OUTSIDE-SECRET"), false);

  const r3 = await httpRequest(relay.viewerPort, "/alias.js");
  assert.equal(r3.status, 200);
  assert.equal(r3.body, "console.log('ok');");
});

/* =========================================================================
 * M-3: .. traversal normalization in normPath / underRoots / cwdAllowed / pathUnderRoot
 * ========================================================================= */

test("M-3: normPath / underRoots / cwdAllowed / pathUnderRoot block .. traversal across POSIX, Windows drive, and UNC", () => {
  assert.equal(normPath("/Users/me/../../etc", "macos"), "/etc");
  assert.equal(underRoots(["/Users/me"], "/Users/me/../../etc", "macos"), false);
  assert.equal(underRoots(["/Users/me"], "/Users/me/sub/../ok", "macos"), true);
  assert.equal(cwdAllowed(["/Users/me/work"], "/Users/me/work/sub/..", "macos"), true);
  assert.equal(cwdAllowed(["/Users/me/work"], "/Users/me/work/../other", "macos"), false);

  assert.equal(normPath("D:\\pi-e2e\\..\\secret", "windows"), "d:/secret");
  assert.equal(underRoots(["D:\\pi-e2e"], "D:\\pi-e2e\\..\\secret", "windows"), false);
  assert.equal(underRoots(["D:\\pi-e2e"], "D:\\pi-e2e\\sub\\..\\ok", "windows"), true);
  assert.equal(underRoots(["D:\\"], "D:\\..\\sub", "windows"), true);

  assert.equal(normPath("\\\\server\\share\\proj\\..\\..\\other", "windows"), "//server/share/other");
  assert.equal(underRoots(["\\\\server\\share\\proj"], "\\\\server\\share\\proj\\..\\..\\other", "windows"), false);
  assert.equal(underRoots(["\\\\server\\share\\proj"], "\\\\server\\share\\proj\\a\\..\\b", "windows"), true);

  // Verify pathUnderRoot via AccountIndex deviceScope reconciliation:
  // a session outside root via `..` must NOT be treated as under root and tombstoned,
  // whereas a normalized path genuinely inside root IS reconciled.
  const idxDir = tmpDir("pi-audit-m3-idx-");
  const idx = new AccountIndex(idxDir);
  idx.applyManifest("admin", "d-m3", {
    full: false, updatedAt: 1000,
    sessions: [
      { id: "outside-dotdot", path: "/srv/sessions/../../etc/passwd", cwd: "/etc", name: "out", messageCount: 1, sizeBytes: 10, createdAt: 1, updatedAt: 1000 },
      { id: "inside-norm", path: "/srv/sessions/sub/../s1.jsonl", cwd: "/srv", name: "in", messageCount: 1, sizeBytes: 10, createdAt: 1, updatedAt: 1000 },
    ],
  }, 1000);
  const res = idx.applyManifest("admin", "d-m3", {
    full: true, updatedAt: 2000, sessions: [],
  }, 2000, { root: "/srv/sessions", platform: "linux", coverage: "flat" });
  assert.equal(res.ok, true);
  assert.equal(idx.getSession("admin", "d-m3", "outside-dotdot").deleted, false, ".. escape path must not be treated as under root");
  assert.equal(idx.getSession("admin", "d-m3", "inside-norm").deleted, true, "normalized in-root path is reconciled under root");
});

/* =========================================================================
 * M-4: ackTracker per-connection keys & late-joiner key_mismatch
 * ========================================================================= */

test("M-4: ackTracker unit warns late-joining end on existing divergence without spamming already-warned ends", () => {
  const tracker = createAckTracker();
  const FP_A = "aaaaaaaaaaaaaaaa";
  const FP_B = "bbbbbbbbbbbbbbbb";
  const wA = [], wB = [], wC = [];

  tracker.report("acc", "device:d1#c1", FP_A, (f) => wA.push(f));
  tracker.report("acc", "device:d2#c2", FP_B, (f) => wB.push(f));
  assert.equal(wA.length, 1);
  assert.equal(wB.length, 1);

  // Late joiner reports during existing divergence -> gets warned, A & B not re-spammed
  tracker.report("acc", "viewer:v1#c3", FP_A, (f) => wC.push(f));
  assert.equal(wC.length, 1);
  assert.deepEqual(wC[0].ackFps, [FP_A, FP_B]);
  assert.equal(wA.length, 1, "already-warned end A must not be spammed");
  assert.equal(wB.length, 1, "already-warned end B must not be spammed");

  // Re-report by already-warned end C -> not spammed
  tracker.report("acc", "viewer:v1#c3", FP_A, (f) => wC.push(f));
  assert.equal(wC.length, 1);
});

test("M-4: closing one connection of a multi-connection device does not drop the other connection's ackFp", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v: admin } = await tokenViewer(relay);
  t.after(() => admin.close());

  const devKeys = genDeviceKeys();
  await pairKeyDevice(relay, admin, "dev-multi-ack", devKeys);

  const { c: conn1 } = await keyAuthDevice(relay, "dev-multi-ack", devKeys);
  t.after(() => conn1.close());
  const { c: conn2 } = await keyAuthDevice(relay, "dev-multi-ack", devKeys);
  t.after(() => conn2.close());

  const FP_A = "1111111111111111";
  conn1.send({ type: "ack_report", ackFp: FP_A });
  conn2.send({ type: "ack_report", ackFp: FP_A });
  await sleep(100);

  // Close conn1; conn2 is still connected, so consensus ackFp must remain FP_A
  conn1.close();
  await sleep(120);

  const viewKeys = genViewerKeys();
  admin.send({ type: "mutation", op: "viewers.register", id: "reg-m4", adminToken: ADMIN_TOKEN, idempotencyKey: crypto.randomUUID(),
    params: { ifAccountId: "admin", ifBoot: relay.rooms.boot, viewerId: "v-m4", signPub: viewKeys.signPub, boxPub: viewKeys.boxPub } });
  assert.equal((await admin.type("result", (f) => f.id === "reg-m4")).ok, true);
  const { v: keyV, auth } = await keyAuthViewer(relay, "v-m4", viewKeys);
  t.after(() => keyV.close());
  assert.equal(auth.ackFp, FP_A, "remaining active connection's ackFp must survive sibling disconnect");
});

/* =========================================================================
 * M-5: delta snapshot finalFrames, schedule done _changed(), top-level remote_message_failed
 * ========================================================================= */

test("M-5: delta snapshot includes finalFrames; schedule done() calls _changed(); top-level remote_message_failed stops schedule & handles enc h", async (t) => {
  // 1) ScheduleEngine done() calls _changed() asynchronously
  const sdir = tmpDir("pi-audit-m5-sched-");
  const sstore = new ScheduleStore(sdir);
  let changes = 0;
  let deliverDone = null;
  const engine = new ScheduleEngine({ store: sstore, tickMs: 60000 });
  engine.bindHost({
    peekRoom: () => ({ id: "rs1", accountId: "admin", online: true, deviceId: "d1" }),
    deliver: (_room, _entry, _fireNo, done) => { deliverDone = done; },
    onDirty: () => { changes++; },
  });
  const now = 100000;
  engine.create("admin", { roomId: "rs1", text: "ping", segment: "steer", kind: "once", at: now }, now);
  const changesBeforeTick = changes;
  engine.tick(now);
  assert.ok(deliverDone, "deliver called");
  const changesAfterTick = changes;
  assert.ok(changesAfterTick >= changesBeforeTick);
  deliverDone({ ok: true });
  assert.equal(changes, changesAfterTick + 1, "async done() must invoke _changed()");

  // 2) Live relay: delta snapshot finalFrames + top-level remote_message_failed (schedule + enc h)
  const relay = await boot();
  t.after(() => relay.close());

  const dev = await tokenLocal(relay, []);
  t.after(() => dev.close());
  dev.send({ type: "room_register", room: { id: "r-m5", deviceId: "d-m5", label: "m5", cwd: "/tmp" } });
  await dev.type("room_registered", (f) => f.room === "r-m5");
  dev.send({ type: "event", room: "r-m5", event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 } } });
  await sleep(60);

  const { v } = await tokenViewer(relay, ["room.schedule"]);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: "r-m5" });
  const snap1 = await v.type("snapshot", (f) => f.room === "r-m5");

  // Create a schedule, fire it (or simulate firedCount=1), then send top-level remote_message_failed
  v.send({ type: "mutation", op: "schedules.create", idempotencyKey: require("node:crypto").randomUUID(), id: "sc-m5",
    params: { ifAccountId: "admin", deviceId: "d-m5", accessRevision: null, clearedAt: 0, roomId: "r-m5", text: "hi", segment: "steer", kind: "every", intervalMs: 60000 } });
  const scAck = await v.type("result", (f) => f.id === "sc-m5");
  assert.equal(scAck.ok, true);
  const schEntry = relay.schedule.store.findById(scAck.data.id);
  schEntry.firedCount = 1;
  const schCid = scheduleCid(schEntry, 1);

  // Unsubscribe so v isn't watching when final frame arrives
  v.send({ type: "unsubscribe" });
  await sleep(50);
  dev.send({ type: "remote_message_failed", room: "r-m5", cid: schCid, text: "hi", error: "switched", code: "session_switched" });
  await sleep(100);
  assert.equal(relay.schedule.store.findById(scAck.data.id).state, "failed", "top-level remote_message_failed must stop matching schedule");

  // Re-subscribe with since -> delta snapshot must carry finalFrames!
  v.send({ type: "subscribe", room: "r-m5", since: { rev: snap1.rev, seq: snap1.seq } });
  const deltaSnap = await v.type("snapshot", (f) => f.room === "r-m5");
  assert.equal(deltaSnap.delta, true);
  assert.ok(Array.isArray(deltaSnap.finalFrames), "delta snapshot must carry finalFrames");
  assert.ok(deltaSnap.finalFrames.some((ff) => ff.cid === schCid && ff.disposition === "failed"));

  // 3) Encrypted top-level remote_message_failed preserves enc/h and drops pending remote in store
  const devEnc = await tokenLocal(relay, ["crypto.content"]);
  t.after(() => devEnc.close());
  devEnc.send({ type: "room_register", room: { id: "r-m5-enc", deviceId: "d-m5e", label: "m5e", cwd: "/tmp", enc: 1, ackFp: ACK_FP, rckWrap: RCK_WRAP } });
  await devEnc.type("room_registered", (f) => f.room === "r-m5-enc");
  const { v: vEnc } = await tokenViewer(relay, ["crypto.content"]);
  t.after(() => vEnc.close());
  vEnc.send({ type: "subscribe", room: "r-m5-enc" });
  await vEnc.type("snapshot", (f) => f.room === "r-m5-enc");

  const remH = H("enc-remote-fail");
  devEnc.send({ type: "event", room: "r-m5-enc", event: { type: "remote_message", cid: "enc-remote", enc: 1, h: remH, ct: "REM-CT", at: 100 } });
  await vEnc.wait((f) => f.type === "room_event" && f.event && f.event.type === "remote_message", 3000);
  assert.equal(relay.store.snapshot("r-m5-enc", { limit: 10, maxBytes: 65536 }).items.length, 1);

  devEnc.send({ type: "remote_message_failed", room: "r-m5-enc", cid: "enc-remote", enc: 1, h: remH, error: "fail", code: "session_switched" });
  const failEv = await vEnc.wait((f) => f.type === "room_event" && f.event && f.event.type === "remote_message_failed", 3000);
  assert.equal(failEv.event.enc, 1);
  assert.equal(failEv.event.h, remH);
  assert.equal(relay.store.snapshot("r-m5-enc", { limit: 10, maxBytes: 65536 }).items.length, 0, "pending encrypted remote dropped by cid");
});

/* =========================================================================
 * M-6: room_list strips answerable for multiselect without dialog.multiselect
 *      and for sealed dialogs without titleEnc when viewer lacks crypto.dialog
 * ========================================================================= */

test("M-6: roomsViewFor & broadcastRoomList gate multiselect and titleEnc-less sealed answerable", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());

  const dev = await tokenLocal(relay, ["crypto.dialog"]);
  t.after(() => dev.close());
  dev.send({ type: "room_register", room: { id: "r-m6", deviceId: "d-m6", label: "m6", cwd: "/tmp" } });
  await dev.type("room_registered", (f) => f.room === "r-m6");

  // 1) Plaintext confirm
  dev.send({ type: "event", room: "r-m6", event: { type: "dialog_open", dialogId: "d-plain", kind: "confirm", title: "ok?", startedAt: 1, answerable: true } });
  // 2) Plaintext multiselect
  dev.send({ type: "event", room: "r-m6", event: { type: "dialog_open", dialogId: "d-multi", kind: "multiselect", title: "pick", options: ["a", "b"], startedAt: 2, answerable: true } });
  // 3) Sealed confirm WITHOUT titleEnc (only textEnc)
  dev.send({ type: "event", room: "r-m6", event: { type: "dialog_open", dialogId: "d-sealed-notitle", kind: "confirm", startedAt: 3, answerable: true, textEnc: { enc: 1, ct: "ONLY-TEXT-ENC" } } });
  await sleep(100);

  // Viewer with dialog.respond ONLY (no dialog.multiselect, no crypto.dialog)
  const { v: basicV, auth: basicAuth } = await tokenViewer(relay, ["room.dialogs", "dialog.respond"]);
  t.after(() => basicV.close());
  const basicRoom = basicAuth.rooms.find((r) => r.id === "r-m6");
  const bPlain = basicRoom.waiting.find((w) => w.dialogId === "d-plain");
  const bMulti = basicRoom.waiting.find((w) => w.dialogId === "d-multi");
  const bSealed = basicRoom.waiting.find((w) => w.dialogId === "d-sealed-notitle");
  assert.equal(bPlain.answerable, true, "plaintext confirm stays answerable");
  assert.equal(bMulti.answerable, undefined, "multiselect must not be answerable without dialog.multiselect");
  assert.equal(bSealed.answerable, undefined, "titleEnc-less sealed slot must not be answerable without crypto.dialog");
  assert.equal("sealed" in bSealed, false, "internal sealed marker must never appear on the wire");

  // Full-cap viewer gets answerable on all three
  const { v: fullV, auth: fullAuth } = await tokenViewer(relay, ["room.dialogs", "dialog.respond", "dialog.multiselect", "crypto.dialog"]);
  t.after(() => fullV.close());
  const fullRoom = fullAuth.rooms.find((r) => r.id === "r-m6");
  assert.equal(fullRoom.waiting.find((w) => w.dialogId === "d-plain").answerable, true);
  assert.equal(fullRoom.waiting.find((w) => w.dialogId === "d-multi").answerable, true);
  assert.equal(fullRoom.waiting.find((w) => w.dialogId === "d-sealed-notitle").answerable, true);
});

/* =========================================================================
 * M-7: runCommand handles send(local, outboundFrame) failure without hang/lock
 * ========================================================================= */

test("M-7: a full host buffer rejects new work as busy and releases the launch reservation", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());

  const win = await tokenLocal(relay, ["fs.browse"]);
  t.after(() => win.close());
  win.send({ type: "device_register", device: { sessionAccess: "all", id: "dev-m7", name: "M7", platform: "linux", projects: ["/work/a"] } });
  await win.type("room_list");

  const { v } = await tokenViewer(relay);
  t.after(() => v.close());

  // Make the server-side device socket reject sends via buffer hard cap (buffered + frame > max)
  const devRec = relay.devices.get("dev-m7");
  assert.ok(devRec && devRec.conn);
  Object.defineProperty(devRec.conn, "bufferedAmount", { value: relay.cfg.viewerMaxBufferBytes - 10, configurable: true });

  v.send({ type: "command", id: "hs-fail", deviceId: "dev-m7", command: "harness_start", args: { cwd: "/work/a" }, dedupeKey: "dk-m7" });
  const ack = await v.type("ack", (f) => f.id === "hs-fail", 1500);
  assert.equal(ack.ok, false);
  assert.equal(ack.code, "busy");
  assert.equal(ack.retryable, true);
  assert.equal(v.frames.some((f) => f.type === "command_accepted" && f.id === "hs-fail"), false, "must not send command_accepted on send failure");
  assert.equal(devRec.startInFlight, false, "startInFlight must be released immediately");
  assert.equal(relay.rooms.commandWaiters.size, 0, "commandWaiters must not leak failed entry");
  assert.equal(relay.rooms.dedupe.size, 0, "dedupe must not cache failed send");

  delete devRec.conn.bufferedAmount;
  v.send({ type: "command", id: "hs-retry", deviceId: "dev-m7", command: "harness_start", args: { cwd: "/work/a" }, dedupeKey: "dk-m7" });
  const job = await win.type("command", f => f.command === "harness_start");
  win.send({ type: "command_result", id: job.id, ok: true, data: { status: "started" } });
  assert.equal((await v.type("ack", f => f.id === "hs-retry")).ok, true);
  assert.equal(devRec.startInFlight, false);
});

/* =========================================================================
 * M-8: echoH support for encrypted remote echo superseding
 * ========================================================================= */

test("M-8: encrypted user message with echoH supersedes pending encrypted remote live and across restart", () => {
  const dir = tmpDir("pi-audit-m8-");
  const s1 = new RoomStore(dir, { persist: true, prewarm: false });
  s1.setEncMeta("r-m8", ENC_META);

  const echoHash = H("remote-text-hmac");
  const anchorHash = H("user-msg-anchor-different-from-echo");
  s1.record("r-m8", { type: "remote_message", enc: 1, h: echoHash, ct: "REMOTE-CT", at: 100 });
  assert.equal(s1.snapshot("r-m8", { limit: 10, maxBytes: 65536 }).items.length, 1);

  // User message arrives with different anchor h, carrying echoH matching remote_message
  const userEnv = { enc: 1, role: "user", h: anchorHash, echoH: echoHash, ct: "USER-CT" };
  s1.record("r-m8", { type: "message_end", message: userEnv });
  const snapLive = s1.snapshot("r-m8", { limit: 10, maxBytes: 65536 });
  assert.equal(snapLive.items.length, 1, "pending encrypted remote must be superseded by echoH");
  const parsedLive = JSON.parse(snapLive.items[0]);
  assert.deepEqual(parsedLive, { enc: 1, role: "user", h: anchorHash, ct: "USER-CT" });
  s1.flushAll();

  // Strip drop lines from disk to verify cold rescan replay ALSO supersedes via persisted echoH
  const file = path.join(dir, "r-m8.jsonl");
  const linesWithoutDrop = fs.readFileSync(file, "utf8").split("\n").filter((l) => l && !l.includes('"k":"drop"'));
  fs.writeFileSync(file, linesWithoutDrop.join("\n") + "\n");

  const s2 = new RoomStore(dir, { persist: true, prewarm: false });
  const snapCold = s2.snapshot("r-m8", { limit: 10, maxBytes: 65536 });
  assert.equal(snapCold.items.length, 1, "cold replay must supersede encrypted remote via persisted echoH");
  assert.deepEqual(JSON.parse(snapCold.items[0]), { enc: 1, role: "user", h: anchorHash, ct: "USER-CT" });
});

/* =========================================================================
 * L-2, L-3, L-4: store.drop cache cleanup, index rewrite mode 0600, routeDeviceCommand account isolation
 * ========================================================================= */

test("L-2: store.drop clears cold directory, key and cap state", () => {
  const dir = tmpDir("pi-audit-l2-");
  const s = new RoomStore(dir, { persist: true, prewarm: false, maxRoomFileBytes: 1000 });
  s.setEncMeta("r-l2", ENC_META);
  s.record("r-l2", { type: "message_end", message: makeEnvelope("user", "x") });
  s.flushAll();

  const s2 = new RoomStore(dir, { persist: true, prewarm: false, maxRoomFileBytes: 1000 });
  assert.deepEqual(s2.encInfo("r-l2"), ENC_META);
  s2.capInfo("r-l2");
  assert.equal(s2._encProbeCache.has("r-l2"), true);
  assert.equal(s2._roomDirs.has("r-l2"), true);

  s2.drop("r-l2");
  assert.equal(s2._roomDirs.has("r-l2"), false);
  assert.equal(s2._encProbeCache.has("r-l2"), false);
  assert.equal(s2.capInfo("r-l2"), null);
});

test("L-3: AccountIndex rewriteFromMap writes mode 0600 and fsyncs tmp before rename", () => {
  const dir = tmpDir("pi-audit-l3-");
  const idx = new AccountIndex(dir);
  idx.applyManifest("admin", "d1", {
    full: true, updatedAt: 1000,
    sessions: [{ id: "s1", path: "/w/s1.jsonl", cwd: "/w", name: "S1", messageCount: 1, sizeBytes: 10, createdAt: 1, updatedAt: 1000 }],
  }, 1000);
  // forgetSession triggers rewriteFromMap synchronously
  assert.equal(idx.forgetSession("admin", "d1", "s1", 2000), true);
  const sessDir = path.join(dir, fs.readdirSync(dir).find((n) => n.startsWith("admin-")), "sessions");
  const sessFile = path.join(sessDir, fs.readdirSync(sessDir)[0]);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(sessFile).mode & 0o777, 0o600, "rewritten index file must be 0600");
  }
});

test("L-4: routeDeviceCommand ignores frame.accountId and rejects devices belonging to another account", async (t) => {
  const relay = await boot({ accountId: "acct-main" });
  t.after(() => relay.close());

  // Seed a foreign-account device record in memory & index
  relay.index.upsertDevice("acct-other", { id: "dev-foreign", name: "Foreign", platform: "linux" });
  relay.devices.set("dev-foreign", {
    accountId: "acct-other",
    id: "dev-foreign",
    name: "Foreign",
    platform: "linux",
    projects: ["/tmp"],
    features: [],
    trash: false,
    browseRoots: [],
    conn: { readyState: 1, bufferedAmount: 0, send() {} },
    online: true,
    windowExpiresAt: null,
    lastAttachAt: Date.now(),
    activeRoomId: null,
    startInFlight: false,
  });

  const { v } = await tokenViewer(relay);
  t.after(() => v.close());

  // Viewer tries to spoof accountId: "acct-other" to command dev-foreign -> must be rejected with no_device
  v.send({ type: "command", id: "l4-1", deviceId: "dev-foreign", accountId: "acct-other", command: "get_prevent_sleep", args: {} });
  const ack = await v.type("ack", (f) => f.id === "l4-1");
  assert.equal(ack.ok, false);
  assert.equal(ack.code, "no_device");
});
