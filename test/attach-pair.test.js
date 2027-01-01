"use strict";
const { issuePairing } = require("./helpers/device-admin.cjs");
/**
 * Integration test: attach --pair with a real relay.
 * Viewer generates pairing code -> deploy/attach.cjs pairMain connects to real local port -> pair_result saved to disk
 * -> authenticate via challenge-signature using the saved key file, confirming the relay accepts it (Phase 1: key devices no longer receive tokens).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const attach = require("../deploy/attach.cjs");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const ADMIN_TOKEN = "test-admin-token-4d9c2e";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pair-"));
}

function boot() {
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
  });
}

function client(port, url) {
  const ws = new WebSocket(url || `ws://127.0.0.1:${port}/`);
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

/** Admin creates a one-time pairing code on viewer (same path as "Add device" in the web UI) */
async function createPairCode(relay, name) {
  const c = client(relay.viewerPort);
  try {
    await c.opened;
    c.send({ type: "auth", role: "viewer", proto: 5, token: VIEWER_TOKEN });
    assert.equal((await c.type("auth_result")).ok, true);
    c.send(issuePairing(relay, "pc-e2e", ADMIN_TOKEN, { name }));
    const ack = await c.type("result", (f) => f.id === "pc-e2e");
    assert.equal(ack.ok, true, JSON.stringify(ack));
    assert.equal(typeof ack.data.code, "string");
    return ack.data.code;
  } finally {
    c.close();
  }
}

test("attach --pair with real relay: key pairing persists to disk and key file passes challenge-signature auth", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const relayUrl = `ws://127.0.0.1:${relay.localPort}`;
  const code = await createPairCode(relay, "pair-e2e");

  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, ".env");
  const logs = [];
  const errs = [];
  const rc = await attach.pairMain({ pair: code, relay: relayUrl }, envPath, {
    env: {}, // Do not inherit local PI_REMOTE_* environment variables
    platform: "darwin",
    WebSocketImpl: WebSocket,
    writeOut: (line) => logs.push(line),
    writeErr: (line) => errs.push(line),
    timeoutMs: 3000,
  });
  assert.equal(rc, 0, errs.join("\n"));
  assert.deepEqual(errs, []);

  const cfg = attach.loadConfig(envPath, {});
  assert.equal(cfg.relay, relayUrl);
  assert.match(cfg.deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  // Phase 1: after verifying pop, relay registers the public key and stops issuing tokens -- .env has no device token, only the key file path
  assert.equal(cfg.deviceToken, "", "key-based devices no longer receive a device token");
  const vars = attach.parseEnv(fs.readFileSync(envPath, "utf8"));
  const keyFile = path.join(dir, "pi-remote-device.key.json");
  assert.equal(vars.PI_REMOTE_DEVICE_KEY_FILE, keyFile);
  const keys = attach.loadDeviceKeys(keyFile);
  assert.equal(keys.deviceId, cfg.deviceId, "key file records the deviceId issued by the relay");
  const ackValues = Object.values(keys.contentKeys || {});
  assert.equal(ackValues.length, 1, "first key device generates an ACK for this account and holds it locally");
  assert.equal(Buffer.from(ackValues[0], "base64").length, 32);
  assert.match(logs.join("\n"), /Paired:/);
  assert.equal(logs.join("\n").includes(keys.sign.priv), false, "private key must not be printed");
  assert.equal(logs.join("\n").includes(ackValues[0]), false, "ACK must not be printed");
  if (process.platform !== "win32") assert.equal((fs.statSync(envPath).mode & 0o777).toString(8), "600");
  if (process.platform !== "win32") assert.equal((fs.statSync(keyFile).mode & 0o777).toString(8), "600");

  // Real relay accepts the saved key: full §3.3 challenge-signature flow (auth with keyFp -> auth_challenge -> auth_response)
  const local = client(relay.localPort);
  t.after(() => local.close());
  await local.opened;
  const clientNonce = crypto.randomBytes(16);
  local.send({
    type: "auth",
    role: "local",
    proto: 5,
    caps: ["crypto.auth"],
    client: { kind: "attach-test", version: "test" },
    deviceId: cfg.deviceId,
    keyFp: attach.keyFingerprint(keys.sign.pub),
    clientNonce: clientNonce.toString("base64"),
  });
  const challenge = await local.type("auth_challenge");
  const payload = Buffer.concat([Buffer.from("pi-remote-auth-v1", "utf8"), Buffer.from(cfg.deviceId, "utf8"), Buffer.from(challenge.nonce, "base64"), clientNonce]);
  const priv = crypto.createPrivateKey({ key: Buffer.from(keys.sign.priv, "base64"), format: "der", type: "pkcs8" });
  local.send({ type: "auth_response", sig: crypto.sign(null, payload, priv).toString("base64") });
  const auth = await local.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  assert.equal(auth.auth, "key");
  assert.equal(auth.deviceId, cfg.deviceId);
});

test("attach --pair with real relay: invalid pairing code exits 1 without writing .env", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, ".env");
  const errs = [];
  const rc = await attach.pairMain({ pair: "ABCD-EFGH", relay: `ws://127.0.0.1:${relay.localPort}` }, envPath, {
    env: {},
    platform: "darwin",
    WebSocketImpl: WebSocket,
    writeOut: () => {},
    writeErr: (line) => errs.push(line),
    timeoutMs: 3000,
  });
  assert.equal(rc, 1);
  assert.match(errs.join("\n"), /pair_invalid/);
  assert.equal(fs.existsSync(envPath), false, "failed pairing must not write a token file");
});

test("a real paired attach reports its own current key on login, on rotation and on reconnect, then withdraws on loss", async t => {
  const dir = fs.realpathSync.native(tmpDir());
  const relay = await startRelay({
    localHost: "127.0.0.1", viewerHost: "127.0.0.1", localPort: 0, viewerPort: 0,
    dataDir: path.join(dir, "rooms"), accountsDir: path.join(dir, "accounts"), quiet: true,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, adminToken: ADMIN_TOKEN, perMessageDeflate: false,
  });
  let ctl;
  t.after(async () => {
    ctl?.shutdown();
    await relay.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const until = async predicate => {
    const deadline = Date.now() + 3500;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail("The paired host did not acknowledge the current key in time");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const envPath = path.join(dir, ".env");
  const profile = path.join(dir, "profile");
  const project = path.join(dir, "work");
  fs.mkdirSync(profile);
  fs.mkdirSync(project);
  const env = { HOME: dir, PI_CODING_AGENT_DIR: profile };
  const relayUrl = "ws://127.0.0.1:" + relay.localPort;
  const code = await createPairCode(relay, "test host");
  const rc = await attach.pairMain({ pair: code, relay: relayUrl }, envPath, {
    env, WebSocketImpl: WebSocket, writeOut() {}, writeErr() {}, timeoutMs: 3000,
  });
  assert.equal(rc, 0);
  const { deviceId, accountId } = attach.loadConfig(envPath, env);
  const keyFilePath = path.join(dir, "pi-remote-device.key.json");
  const deviceKeys = attach.loadDeviceKeys(keyFilePath);
  const local = () => relay.devices.get(deviceId)?.conn;
  let reports = 0;
  ctl = new attach.AttachController({
    env, accountId, deviceId, relay: relayUrl, projects: [project], sessionAccess: "projects",
    keyFilePath, deviceKeys, agentDir: profile, attachFile: path.join(profile, "window.json"),
    exitHome: dir, status: false, writeOut() {}, exit() {}, WebSocketImpl: WebSocket,
  });
  const send = ctl.send.bind(ctl);
  ctl.send = frame => {
    if (frame.type === "ack_report") {
      reports++;
      assert.equal(ctl.authed && ctl.authMode === "key", true);
      assert.deepEqual(Object.keys(frame).sort(), ["ackFp", "type"]);
    }
    return send(frame);
  };
  const first = attach.keyFingerprint(deviceKeys.contentKeys[accountId]);
  ctl.connect();
  await until(() => local()?._state.ackFp === first);
  const initial = local();
  assert.equal(reports, 1);
  ctl.checkLiveness();
  ctl.checkLiveness();
  assert.equal(reports, 1);
  const fresh = crypto.randomBytes(32);
  const second = attach.keyFingerprint(fresh);
  const next = attach.storeAccountAck(keyFilePath, accountId, fresh.toString("base64"));
  ctl.checkLiveness();
  await until(() => local()?._state.ackFp === second);
  assert.equal(local() === initial, true);
  assert.equal(reports, 2);
  // Reconnect from scratch on the same identity. This must not reuse a
  // previous socket's reported state, even when the ACK has not changed.
  ctl.ws.terminate();
  await until(() => local() && local() !== initial && local()._state.ackFp === second);
  assert.equal(reports, 3);
  const reconnected = local();
  delete next.contentKeys[accountId];
  attach.writeDeviceKeyFile(keyFilePath, next);
  ctl.checkLiveness();
  await until(() => local() && local() !== reconnected && local()._state.auth === "key");
  assert.equal(!!local()._state.ackFp, false);
  assert.equal(ctl.archiveAckKey(), null);
  assert.equal(reports, 3);
  attach.storeAccountAck(keyFilePath, accountId, fresh.toString("base64"));
  ctl.checkLiveness();
  await until(() => local()?._state.ackFp === second);
  assert.equal(reports, 4);
  fs.unlinkSync(keyFilePath);
  ctl.checkLiveness();
  await until(() => !local());
  assert.equal(ctl.closing, true);
  assert.equal(ctl.archiveAckKey(), null);
});
