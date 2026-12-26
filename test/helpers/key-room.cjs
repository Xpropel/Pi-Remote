"use strict";
const { viewerChange, reviewed } = require("./viewer-admin.cjs");
const { issuePairing } = require("./device-admin.cjs");
// Real disposable key identities and sockets for the personal API tests.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../../relay/server.js");
const { normalizePairCode } = require("../../relay/pairing.js");
const { keyFingerprint } = require("../../relay/util.js");

const LOCAL_TOKEN = "stage2-local-token";
const VIEWER_TOKEN = "stage2-viewer-token";
const ADMIN_TOKEN = "stage2-admin-token";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-crypto2-"));
}

async function boot(overrides = {}) {
  const dir = tmpDir();
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: dir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    perMessageDeflate: false,
    ...overrides,
  });
  relay.__dir = dir;
  return relay;
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const taken = new WeakSet();
  const waiters = [];
  ws.on("error", () => {});
  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      msg = { type: "malformed" };
    }
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      taken.add(msg);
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
      const hit = frames.find((f) => !taken.has(f) && pred(f));
      if (hit) {
        taken.add(hit);
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`timeout waiting for ${what}; got: ${frames.slice(-20).map(f => f.type).join(",")}`));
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

/** Viewer keys: BOTH signing (VIK) and box (VBK) are P-256, spki der base64. */
function genViewerKeys() {
  const sign = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    signPriv: sign.privateKey,
    boxPriv: box.privateKey,
    signPub: sign.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    boxPub: box.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

/** Device keys (Phase 1 material): Ed25519 signing + P-256 box. */
function genDeviceKeys() {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    signPriv: sign.privateKey,
    boxPriv: box.privateKey,
    signPub: sign.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    boxPub: box.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

const signP256 = (keys, payload) =>
  crypto.sign("sha256", payload, { key: keys.signPriv, dsaEncoding: "ieee-p1363" }).toString("base64");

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

/** Register a viewer identity over an admin-authorized connection (adminToken track). */
async function registerViewer(adminConn, { viewerId, keys, admin = false, id }) {
  adminConn.send(viewerChange(adminConn, "viewers.register", id, ADMIN_TOKEN, {
    viewerId, name: "test viewer", signPub: keys.signPub, boxPub: keys.boxPub, admin,
    ifRegistration: reviewed(adminConn, viewerId),
  }));
  return adminConn.type("result", f => f.id === id);
}

/**
 * Viewer challenge-response login with NO token anywhere. The signed payload is the
 * shared auth payload with the viewerId as identity:
 * utf8("pi-remote-auth-v1") || utf8(viewerId) || relayNonce || clientNonce.
 */
async function viewerKeyAuth(relay, viewerId, keys, { signWith = null, keyFp = null } = {}) {
  const c = client(relay.viewerPort);
  await c.opened;
  const clientNonce = crypto.randomBytes(16);
  c.send({
    type: "auth",
    role: "viewer",
    proto: 5,
    caps: ["crypto.auth", "crypto.content"],
    viewerId,
    keyFp: keyFp || keyFingerprint(keys.signPub),
    clientNonce: clientNonce.toString("base64"),
  });
  const first = await c.wait((f) => f.type === "auth_challenge" || f.type === "auth_result", 3000, "auth_challenge/auth_result");
  if (first.type === "auth_result") return { conn: c, result: first };
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(viewerId, "utf8"),
    Buffer.from(first.nonce, "base64"),
    clientNonce,
  ]);
  c.send({ type: "auth_response", sig: signP256(signWith || keys, payload) });
  const result = await c.type("auth_result");
  return { conn: c, result, challenge: first };
}

/** Device pairing with keys via a manual pair code (Phase 1 flow, condensed). */
async function pairDeviceWithKeys(relay, adminConn, deviceId, keys) {
  adminConn.send(issuePairing(relay, `pc-${deviceId}`, ADMIN_TOKEN));
  const ack = await adminConn.type("result", (f) => f.id === `pc-${deviceId}`);
  assert.equal(ack.ok, true, JSON.stringify(ack));
  const code = normalizePairCode(ack.data.code);
  const pop = crypto.sign(null, Buffer.from(code, "utf8"), keys.signPriv).toString("base64");
  const c = client(relay.localPort);
  await c.opened;
  c.send({
    type: "pair", proto: 5,
    code: ack.data.code,
    device: { id: deviceId, name: "key device", platform: "linux" },
    keys: { signPub: keys.signPub, boxPub: keys.boxPub, pop },
  });
  const res = await c.type("pair_result");
  c.close();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.keyRegistered, true);
  return res;
}

/** Device challenge-response login (Phase 1 flow, condensed). */
async function deviceKeyAuth(relay, deviceId, keys) {
  const c = client(relay.localPort);
  await c.opened;
  const clientNonce = crypto.randomBytes(16);
  c.send({
    type: "auth",
    role: "local",
    proto: 5,
    caps: ["crypto.auth", "crypto.content"],
    deviceId,
    keyFp: keyFingerprint(keys.signPub),
    clientNonce: clientNonce.toString("base64"),
  });
  const first = await c.wait((f) => f.type === "auth_challenge" || f.type === "auth_result", 3000, "auth_challenge/auth_result");
  assert.equal(first.type, "auth_challenge", JSON.stringify(first));
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(deviceId, "utf8"),
    Buffer.from(first.nonce, "base64"),
    clientNonce,
  ]);
  const sig = crypto.sign(null, payload, keys.signPriv).toString("base64");
  c.send({ type: "auth_response", sig });
  const result = await c.type("auth_result");
  assert.equal(result.ok, true, JSON.stringify(result));
  return { conn: c, result };
}

async function keyBarrier(socket) {
  const pong = require("node:events").once(socket.ws, "pong");
  socket.ws.ping();
  await pong;
}

async function reportKey(socket, fp) {
  socket.send({ type: "ack_report", ackFp: fp });
  await keyBarrier(socket);
}

async function control(t, relay) {
  const { conn } = await authedViewer(relay);
  t.after(() => conn.close());
  return conn;
}

async function enrollReader(t, relay, admin, viewerId) {
  const keys = genViewerKeys();
  assert.ok((await registerViewer(admin, { viewerId, keys, id: "reg-" + viewerId })).ok);
  const { conn } = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => conn.close());
  return { ...conn, viewerId, keys, fp: keyFingerprint(keys.signPub) };
}

module.exports = { ADMIN_TOKEN, tmpDir, boot, client, sleep, genViewerKeys, genDeviceKeys, signP256, authedViewer, registerViewer, viewerKeyAuth, pairDeviceWithKeys, deviceKeyAuth, keyBarrier, reportKey, control, enrollReader };
