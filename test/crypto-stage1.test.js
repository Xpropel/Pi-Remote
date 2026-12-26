"use strict";
const { issuePairing, revokeRegistration } = require("./helpers/device-admin.cjs");
/**
 * Crypto foundation phase 1 · device identity (design A §3/§8 phase 1) end-to-end:
 *   key pairing (manual code pop + registration + token disabled / QR self-supplied code + SAS v2 + grant passthrough),
 *   challenge-signature auth (no tokens), token downgrade rejection, key_update rotation, device_revoke key revocation,
 *   content_key_request/grant routing & stamping. Signature payloads are built byte-for-byte per spec rather than
 *   importing relay's authPayload/keyUpdatePayload so any contract drift fails immediately.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const { normalizePairCode, pairCheckDigits, pairCheckDigitsV2, newPairCode } = require("../relay/pairing.js");
const { keyFingerprint } = require("../relay/util.js");

const LOCAL_TOKEN = "stage1-local-token";
const VIEWER_TOKEN = "stage1-viewer-token";
const ADMIN_TOKEN = "stage1-admin-token";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-crypto1-"));
}

function boot(overrides = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    perMessageDeflate: false,
    ...overrides,
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  ws.on("error", () => {});
  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      msg = { __raw: data.toString("utf8") };
    }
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
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) {
        hit.__taken = true;
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.__raw || f.type).join(",")}`));
          }, ms),
        };
        w.timer.unref();
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() {
      try {
        ws.terminate();
      } catch {}
    },
  };
  return api;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Generate test device key pair matching deploy key files (Ed25519 signing + P-256 box, spki der base64). */
function genKeys() {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    signPriv: sign.privateKey,
    boxPriv: box.privateKey,
    signPub: sign.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    boxPub: box.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

const popFor = (keys, code) => crypto.sign(null, Buffer.from(normalizePairCode(code), "utf8"), keys.signPriv).toString("base64");

async function authedViewer(relay, caps) {
  const v = client(relay.viewerPort);
  await v.opened;
  const frame = { type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5 };
  if (caps) frame.caps = caps;
  v.send(frame);
  const res = await v.type("auth_result");
  assert.equal(res.ok, true);
  return { conn: v, authResult: res };
}

/** Admin creates a manual pairing code on viewer channel and returns the raw code. */
async function adminPairCode(relay, v, id) {
  v.send(issuePairing(relay, id, ADMIN_TOKEN));
  const ack = await v.type("result", (f) => f.id === id);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  return ack.data.code;
}

/** Manual pairing (optionally with keys/pop or previous deviceToken); returns pair_result and closes socket. */
async function pairWithCode(relay, { code, device, keys, pop, deviceToken }) {
  const c = client(relay.localPort);
  await c.opened;
  const frame = { type: "pair", proto: 5, code, device };
  if (keys) frame.keys = { signPub: keys.signPub, boxPub: keys.boxPub, pop };
  if (deviceToken) frame.deviceToken = deviceToken;
  c.send(frame);
  const res = await c.type("pair_result");
  c.close();
  return res;
}

/**
 * Challenge-signature auth: builds payload per cross-client contract —
 * utf8("pi-remote-auth-v1") || utf8(deviceId) || raw relayNonce || raw clientNonce.
 * Returns {conn, result}; on rejection, result is the failed auth_result.
 */
async function keyAuth(relay, deviceId, keys, { signWith = null, keyFp = null } = {}) {
  const c = client(relay.localPort);
  await c.opened;
  const clientNonce = crypto.randomBytes(16);
  c.send({
    type: "auth",
    role: "local",
    proto: 5,
    caps: ["crypto.auth"],
    deviceId,
    keyFp: keyFp || keyFingerprint(keys.signPub),
    clientNonce: clientNonce.toString("base64"),
  });
  const first = await c.wait((f) => f.type === "auth_challenge" || f.type === "auth_result", 3000, "auth_challenge/auth_result");
  if (first.type === "auth_result") return { conn: c, result: first };
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(deviceId, "utf8"),
    Buffer.from(first.nonce, "base64"),
    clientNonce,
  ]);
  const sig = crypto.sign(null, payload, (signWith || keys).signPriv).toString("base64");
  c.send({ type: "auth_response", sig });
  const result = await c.type("auth_result");
  return { conn: c, result, challenge: first };
}

test("key pairing (manual code): verifies pop -> keyRegistered, no token issued, roster includes keyFp gated by cap", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const code = await adminPairCode(relay, v, "pc-key-1");
  const keys = genKeys();
  const device = { id: "dev-key-1", name: "Keyed Device", platform: "linux" };
  const res = await pairWithCode(relay, { code, device, keys, pop: popFor(keys, code) });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.keyRegistered, true);
  assert.equal(res.hasKeyHolder, false, "first keyed device in account: no other key holder existed yet");
  assert.equal(res.deviceToken, undefined, "keyed device must not receive a deviceToken");
  assert.equal(res.deviceId, "dev-key-1");

  // Roster: viewers declaring crypto.auth see keyFp/keyAddedAt; viewers without it do not
  const { conn: v2, authResult: withCap } = await authedViewer(relay, ["crypto.auth"]);
  t.after(() => v2.close());
  const entry = withCap.devices.find((d) => d.id === "dev-key-1");
  assert.ok(entry, "device should appear in roster");
  assert.equal(entry.keyFp, keyFingerprint(keys.signPub));
  assert.ok(Number(entry.keyAddedAt) > 0);
  const { authResult: noCap } = await authedViewer(relay);
  const bare = noCap.devices.find((d) => d.id === "dev-key-1");
  assert.ok(bare);
  assert.ok(!("keyFp" in bare) && !("keyAddedAt" in bare), "must not send keyFp/keyAddedAt without crypto.auth");

  // Tokenless challenge-signature login
  const { conn, result } = await keyAuth(relay, "dev-key-1", keys);
  t.after(() => conn.close());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.auth, "key");
  assert.equal(result.deviceId, "dev-key-1");
});

test("forged pop (other public key + own signature) is rejected and not registered", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const code = await adminPairCode(relay, v, "pc-key-2");
  const victim = genKeys();
  const attacker = genKeys();
  // Register victim's pubkey with attacker's signature: rejected
  const res = await pairWithCode(relay, {
    code,
    device: { id: "dev-key-2", name: "Impersonated Device", platform: "linux" },
    keys: victim,
    pop: popFor(attacker, code),
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "auth_failed");
  // Not registered: keyAuth is rejected before issuing a challenge
  const { conn, result } = await keyAuth(relay, "dev-key-2", victim);
  t.after(() => conn.close());
  assert.equal(result.ok, false);
  assert.equal(result.code, "device_mismatch");
});

test("challenge auth failure codes: wrong sig -> auth_failed; id/key mismatch -> device_mismatch; unsolicited auth_response -> auth_failed", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const code = await adminPairCode(relay, v, "pc-key-3");
  const keys = genKeys();
  const other = genKeys();
  await pairWithCode(relay, { code, device: { id: "dev-key-3", name: "Verifier Device", platform: "linux" }, keys, pop: popFor(keys, code) });

  // Wrong signature (signed by another private key)
  const bad = await keyAuth(relay, "dev-key-3", keys, { signWith: other });
  t.after(() => bad.conn.close());
  assert.equal(bad.result.ok, false);
  assert.equal(bad.result.code, "auth_failed");

  // ID/key mismatch: present another device's fingerprint
  const mm = await keyAuth(relay, "dev-key-3", keys, { keyFp: keyFingerprint(other.signPub) });
  t.after(() => mm.conn.close());
  assert.equal(mm.result.ok, false);
  assert.equal(mm.result.code, "device_mismatch");

  // Unsolicited auth_response with no prior challenge
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth_response", sig: Buffer.alloc(64).toString("base64") });
  const res = await c.type("auth_result");
  assert.equal(res.ok, false);
  assert.equal(res.code, "auth_failed");
});

test("token migration and downgrade rejection: re-pairing with key revokes old token and issues no new token", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const device = { id: "dev-mig-1", name: "Migrating Device", platform: "darwin" };

  const code1 = await adminPairCode(relay, v, "pc-mig-1");
  const r1 = await pairWithCode(relay, { code: code1, device });
  assert.equal(r1.ok, true);
  assert.ok(typeof r1.deviceToken === "string" && r1.deviceToken.length > 0, "legacy path still issues token");
  assert.ok(!("hasKeyHolder" in r1), "token pair_result omits hasKeyHolder");

  // Upgrade: re-pair with keys (must present old deviceToken)
  const keys = genKeys();
  const code2 = await adminPairCode(relay, v, "pc-mig-2");
  const r2 = await pairWithCode(relay, { code: code2, device, keys, pop: popFor(keys, code2), deviceToken: r1.deviceToken });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.keyRegistered, true);
  assert.equal(r2.hasKeyHolder, false, "self re-pairing does not count as another key holder");
  assert.equal(r2.deviceToken, undefined);

  // Old token login must fail (revoked row + downgrade guard)
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-mig-1", deviceToken: r1.deviceToken });
  const res = await c.type("auth_result");
  assert.equal(res.ok, false, "keyed device must reject legacy token login");

  // Key auth succeeds
  const { conn, result } = await keyAuth(relay, "dev-mig-1", keys);
  t.after(() => conn.close());
  assert.equal(result.ok, true);
  assert.equal(result.auth, "key");
});

test("hasKeyHolder: second keyed device in same account gets true (prevents ACK fork)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());

  const code1 = await adminPairCode(relay, v, "pc-hkh-1");
  const keysA = genKeys();
  const r1 = await pairWithCode(relay, { code: code1, device: { id: "dev-hkh-a", name: "First Keyed Device", platform: "linux" }, keys: keysA, pop: popFor(keysA, code1) });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.hasKeyHolder, false, "first device: no prior key holder");

  const code2 = await adminPairCode(relay, v, "pc-hkh-2");
  const keysB = genKeys();
  const r2 = await pairWithCode(relay, { code: code2, device: { id: "dev-hkh-b", name: "Second Keyed Device", platform: "darwin" }, keys: keysB, pop: popFor(keysB, code2) });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.keyRegistered, true);
  assert.equal(r2.hasKeyHolder, true, "second device: prior key holder already registered");
  assert.equal(r2.deviceToken, undefined);
});

test("QR approval verifies a grant sender independently of approval authority and preserves the code on failure", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const keys = genKeys();
  const proposed = newPairCode(new Map());
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({
    type: "pair_request", proto: 5,
    device: { id: "dev-qr-1", name: "QR Device", platform: "win32" },
    code: proposed,
    keys: { signPub: keys.signPub, boxPub: keys.boxPub, pop: popFor(keys, proposed) },
  });
  const rr = await c.type("pair_request_result");
  assert.equal(rr.ok, true, JSON.stringify(rr));
  assert.equal(normalizePairCode(rr.code), proposed);
  assert.equal(rr.checkDigits, pairCheckDigitsV2(proposed, keys.signPub, keys.boxPub), "keyed request check digits must use SAS v2");

  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  v.send({ type: "pair_lookup", id: "lk-q1", code: rr.code });
  const look = await v.type("pair_lookup_result", (f) => f.id === "lk-q1");
  assert.equal(look.checkDigits, rr.checkDigits, "both sides show matching SAS v2 digits");
  assert.equal(look.keyFp, keyFingerprint(keys.signPub));

  const grant = { to: keyFingerprint(keys.signPub), nonce: Buffer.alloc(12, 7).toString("base64"), ct: Buffer.alloc(48, 9).toString("base64") };
  v.send({ type: "pair_approve", id: "ap-q1", code: rr.code, adminToken: ADMIN_TOKEN, contentKeyGrant: grant });
  assert.equal((await v.type("ack", f => f.id === "ap-q1")).code, "crypto_required");
  v.send({ type: "pair_approve", id: "without-grant", code: rr.code, adminToken: ADMIN_TOKEN });
  const ack = await v.type("ack", (f) => f.id === "without-grant");
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const pr = await c.type("pair_result");
  assert.equal(pr.ok, true);
  assert.equal(pr.keyRegistered, true);
  assert.equal(pr.hasKeyHolder, false, "QR approval path matches: first keyed device has hasKeyHolder=false");
  assert.equal(pr.deviceToken, undefined);
  assert.equal(pr.contentKeyGrant, undefined);

  // Legacy keyless request keeps v1 check digits
  const c2 = client(relay.localPort);
  t.after(() => c2.close());
  await c2.opened;
  c2.send({ type: "pair_request", proto: 5, device: { name: "Legacy Device", platform: "linux" } });
  const rr2 = await c2.type("pair_request_result");
  assert.equal(rr2.ok, true);
  assert.equal(rr2.checkDigits, pairCheckDigits(normalizePairCode(rr2.code)));
});

test("key_update rotation: old key signs new key; old key invalidated, new key logs in; forged signature rejected", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const code = await adminPairCode(relay, v, "pc-rot-1");
  const k1 = genKeys();
  await pairWithCode(relay, { code, device: { id: "dev-rot-1", name: "Rotating Device", platform: "linux" }, keys: k1, pop: popFor(k1, code) });

  const { conn } = await keyAuth(relay, "dev-rot-1", k1);
  t.after(() => conn.close());

  const k2 = genKeys();
  const payloadFor = (a, b) => Buffer.concat([
    Buffer.from("pi-remote-keyupdate-v1", "utf8"),
    Buffer.from("dev-rot-1", "utf8"),
    Buffer.from(a, "utf8"),
    Buffer.from(b, "utf8"),
  ]);
  // Forged: self-signed by new key -> rejected and registration unchanged
  conn.send({
    type: "key_update",
    deviceId: "dev-rot-1",
    newSignPub: k2.signPub,
    newBoxPub: k2.boxPub,
    sig: crypto.sign(null, payloadFor(k2.signPub, k2.boxPub), k2.signPriv).toString("base64"),
  });
  const err = await conn.type("error", (f) => f.code === "auth_failed");
  assert.ok(err);
  const still = await keyAuth(relay, "dev-rot-1", k1);
  t.after(() => still.conn.close());
  assert.equal(still.result.ok, true, "old key still works after forged rotation attempt");

  // Valid rotation: signed by current key
  conn.send({
    type: "key_update",
    deviceId: "dev-rot-1",
    newSignPub: k2.signPub,
    newBoxPub: k2.boxPub,
    sig: crypto.sign(null, payloadFor(k2.signPub, k2.boxPub), k1.signPriv).toString("base64"),
  });
  const updated = await conn.type("key_updated");
  assert.equal(updated.keyFp, keyFingerprint(k2.signPub));
  const fresh = await keyAuth(relay, "dev-rot-1", k2);
  t.after(() => fresh.conn.close());
  assert.equal(fresh.result.ok, true);
  assert.notEqual(conn.ws.readyState, 1, "the retired identity must authenticate again");
  const old = await keyAuth(relay, "dev-rot-1", k1);
  t.after(() => old.conn.close());
  assert.equal(old.result.ok, false);
  assert.equal(old.result.code, "device_mismatch", "old key fingerprint no longer matches roster");
});

test("device_revoke: invalidates both token and key; challenge auth returns device_revoked", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  assert.equal(relay.rooms.deviceSnapshot().some(d => d.id === "dev-rvk-1"), false);
  const code = await adminPairCode(relay, v, "pc-rvk-1");
  const keys = genKeys();
  await pairWithCode(relay, { code, device: { id: "dev-rvk-1", name: "Revoke Target", platform: "linux" }, keys, pop: popFor(keys, code) });

  assert.equal(relay.index.hasDeviceToken("admin", "dev-rvk-1"), false);
  assert.equal(relay.rooms.deviceSnapshot().find(d => d.id === "dev-rvk-1").paired, true);
  v.send(revokeRegistration(relay, "rv-1", ADMIN_TOKEN, "dev-rvk-1"));
  const ack = await v.type("result", (f) => f.id === "rv-1");
  assert.equal(ack.ok, true, JSON.stringify(ack));

  const off = relay.rooms.deviceSnapshot().find(d => d.id === "dev-rvk-1");
  assert.equal(off.paired, false);
  assert.equal(off.keyFp, undefined);
  const { conn, result } = await keyAuth(relay, "dev-rvk-1", keys);
  t.after(() => conn.close());
  assert.equal(result.ok, false);
  assert.equal(result.code, "device_revoked");
});

test("content_key passthrough: request stamps from+fromBoxPub, grant routes by fingerprint, offline returns error", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());

  const keysA = genKeys();
  const keysB = genKeys();
  const codeA = await adminPairCode(relay, v, "pc-g-a");
  await pairWithCode(relay, { code: codeA, device: { id: "dev-g-a", name: "Device A", platform: "linux" }, keys: keysA, pop: popFor(keysA, codeA) });
  const codeB = await adminPairCode(relay, v, "pc-g-b");
  await pairWithCode(relay, { code: codeB, device: { id: "dev-g-b", name: "Device B", platform: "linux" }, keys: keysB, pop: popFor(keysB, codeB) });

  const a = await keyAuth(relay, "dev-g-a", keysA);
  t.after(() => a.conn.close());
  assert.equal(a.result.ok, true);
  const b = await keyAuth(relay, "dev-g-b", keysB);
  t.after(() => b.conn.close());
  assert.equal(b.result.ok, true);

  a.conn.send({ type: "ack_report", ackFp: "a".repeat(16) });
  // B requests content key: A receives forwarded frame stamped with B's keyFp and box pubkey
  b.conn.send({ type: "content_key_request", want: "admin" });
  const req = await a.conn.type("content_key_request");
  assert.equal(req.from, keyFingerprint(keysB.signPub));
  assert.equal(req.fromBoxPub, keysB.boxPub);

  // A grants B: B receives blob plus relay-stamped from/fromBoxPub
  const blob = { to: keyFingerprint(keysB.signPub), nonce: Buffer.alloc(12, 3).toString("base64"), ct: Buffer.alloc(60, 5).toString("base64") };
  a.conn.send({ type: "content_key_grant", ...blob });
  const got = await b.conn.type("content_key_grant");
  assert.equal(got.to, blob.to);
  assert.equal(got.nonce, blob.nonce);
  assert.equal(got.ct, blob.ct);
  assert.equal(got.from, keyFingerprint(keysA.signPub));
  assert.equal(got.fromBoxPub, keysA.boxPub);

  // Grant to offline fingerprint returns offline error explicitly
  a.conn.send({ type: "content_key_grant", to: "0123456789abcdef", nonce: blob.nonce, ct: blob.ct });
  const off = await a.conn.type("error", (f) => f.code === "offline");
  assert.ok(off);
});

test("content_key_request with no other online key holder returns offline", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: v } = await authedViewer(relay);
  t.after(() => v.close());
  const keys = genKeys();
  const code = await adminPairCode(relay, v, "pc-g-solo");
  await pairWithCode(relay, { code, device: { id: "dev-g-solo", name: "Solo Device", platform: "linux" }, keys, pop: popFor(keys, code) });
  const solo = await keyAuth(relay, "dev-g-solo", keys);
  t.after(() => solo.conn.close());
  assert.equal(solo.result.ok, true, "missing content key does not block connection");
  solo.conn.send({ type: "content_key_request", want: "admin" });
  const off = await solo.conn.type("error", (f) => f.code === "offline");
  assert.ok(off);
});
