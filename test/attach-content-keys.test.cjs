"use strict";
const { issuePairing, revokeRegistration } = require("./helpers/device-admin.cjs");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const WS = require("ws");
const attach = require("../deploy/attach.cjs");
const deviceKeys = require("../deploy/lib/attach-keys.cjs");
const contentKeys = require("../deploy/lib/account-keys.cjs");

function directory(parent, name) {
  const result = path.join(parent, name);
  fs.mkdirSync(result, { mode: 0o700 });
  return result;
}

async function until(ready, description) {
  const deadline = Date.now() + 4000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + description);
    await delay(10);
  }
}

// A ping orders traffic on a single socket. Waiting for both directions
// avoids relying on arbitrary sleep intervals for reports and grants.
async function fence(socket) {
  const response = once(socket, "pong", { signal: AbortSignal.timeout(3000) });
  socket.ping();
  await response;
  await new Promise(resolve => setImmediate(resolve));
}

function identity(doc, file) {
  return {
    filePath: file, deviceId: doc.deviceId, keyFp: deviceKeys.keyFingerprint(doc.sign.pub),
    signPubB64: doc.sign.pub, boxPubB64: doc.box.pub,
    boxPriv: deviceKeys.deviceKeyObjects(doc).boxPriv, contentKeys: doc.contentKeys, contentKeysPrev: doc.contentKeysPrev,
  };
}

function grant(source, target, value, prior) {
  const options = prior ? { purpose: "rotation", supersedes: contentKeys.contentKeyFingerprint(prior) } : {};
  const body = contentKeys.wrapAckGrant(source, "admin", value, target.keyFp, target.boxPubB64, options);
  assert.ok(body);
  return { type: "content_key_grant", ...body };
}

function authorized(source, delivery) {
  return { ...delivery, accountId: "admin", from: source.keyFp, fromBoxPub: source.boxPubB64 };
}

async function setup(t) {
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const adminToken = crypto.randomUUID();
  const app = await openDataRelay({ adminToken });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attach-grants-"));
  const controllers = new Set();
  t.after(async () => {
    for (const ctl of controllers) ctl.shutdown();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const viewer = await app.connect(["err.v5"]);
  const { relay } = app;
  const url = "ws://127.0.0.1:" + relay.localPort;
  async function manage(frame) {
    const id = crypto.randomUUID();
    viewer.send({ ...frame, adminToken, id });
    const result = await viewer.next(value => value.id === id);
    assert.equal(result.ok, true, frame.type + " " + (result.code || ""));
    return result.data;
  }
  async function pair(name) {
    const home = directory(root, name);
    const project = directory(home, "project");
    const profile = directory(home, "agent");
    const env = {
      HOME: home, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
      TMPDIR: directory(home, "tmp"), LANG: "C.UTF-8",
    };
    const envFile = path.join(home, ".env");
    const code = (await manage(issuePairing(relay, undefined, adminToken, { name }))).code;
    const result = await attach.pairMain({ relay: url, pair: code }, envFile, {
      env, WebSocketImpl: WS, timeoutMs: 4000, writeOut() {}, writeErr() {},
    });
    assert.equal(result, 0);
    const config = attach.loadConfig(envFile, env);
    const file = path.join(home, deviceKeys.DEVICE_KEY_FILE_NAME);
    const read = () => deviceKeys.loadDeviceKeys(file);
    const current = () => contentKeys.heldContentKey(read(), "admin");
    const previous = () => contentKeys.heldPrevContentKey(read(), "admin");
    const key = () => identity(read(), file);
    const socket = () => relay.devices.get(config.deviceId)?.conn;
    async function connect(beforeConnect) {
      const sent = [];
      const received = [];
      const notices = [];
      class Observed extends WS {
        constructor(...args) {
          super(...args);
          this.on("message", raw => {
            const msg = JSON.parse(raw);
            received.push(msg.type === "error" ? msg.code : msg.type);
          });
        }
        send(raw, ...args) {
          sent.push(JSON.parse(raw).type);
          return super.send(raw, ...args);
        }
      }
      const ctl = new attach.AttachController({
        env, relay: url, accountId: config.accountId, deviceId: config.deviceId, deviceName: name,
        deviceKeys: read(), keyFilePath: file, agentDir: profile, projects: [project], sessionAccess: "projects",
        attachFile: path.join(profile, "window.json"), exitHome: home, status: false, exit() {},
        writeOut: text => notices.push(String(text)), WebSocketImpl: Observed,
      });
      controllers.add(ctl);
      beforeConnect?.(ctl);
      ctl.connect();
      await until(() => ctl.authed && socket()?._state.auth === "key", "registered attach");
      await fence(ctl.ws);
      const close = async () => {
        ctl.shutdown();
        await until(() => !socket() || socket().closed, "attach disconnect");
      };
      return {
        ctl, notices, received, close,
        sent: type => sent.filter(name => name === type).length,
        sync: () => fence(ctl.ws),
      };
    }
    return { file, read, current, previous, key, socket, connect, deviceId: config.deviceId };
  }
  return { pair, manage, relay };
}

test("only attach online: one pending request wakes on a trusted holder, persists before reporting and reconnects without asking", async t => {
  const { pair, relay } = await setup(t);
  const owner = await pair("office");
  const target = await pair("travel");
  assert.ok(owner.current());
  assert.equal(target.current(), null);
  const waiting = await target.connect();
  await until(() => waiting.received.includes("offline"), "offline indication");
  for (let i = 0; i < 40; i++) waiting.ctl.checkLiveness();
  assert.equal(waiting.sent("content_key_request"), 1);
  assert.equal(waiting.sent("ack_report"), 0);
  assert.equal(!!target.socket()._state.ackFp, false);
  const holder = await owner.connect();
  await until(() => !!target.socket()?._state.ackFp, "durable key receipt");
  assert.ok(target.current()?.equals(owner.current()));
  assert.equal(target.previous(), null);
  assert.equal(waiting.sent("ack_report"), 1);
  assert.equal(holder.sent("content_key_grant"), 1);
  assert.equal(holder.sent("content_key_request"), 0);
  assert.equal(relay.rooms.map.size, 0);
  assert.ok(!waiting.notices.join(" ").includes(target.current().toString("base64")));
  await waiting.close();
  assert.equal(waiting.ctl.reportedAckFp, "");
  assert.equal(waiting.ctl.stopKeyWatch, null);
  const back = await target.connect();
  assert.equal(back.sent("content_key_request"), 0);
  assert.equal(back.sent("ack_report"), 1);
  await holder.sync();
  assert.equal(holder.sent("content_key_grant"), 1);
});

async function holdFirstListing(target) {
  let release;
  const waiting = await target.connect(ctl => {
    const deliver = ctl.handleMessage.bind(ctl);
    ctl.handleMessage = frame => {
      if (release || frame.type !== "session_manifest_applied") return deliver(frame);
      release = () => deliver(frame);
    };
  });
  await until(() => release, "the first catalog receipt");
  const initial = waiting.ctl.libraryScan.promise;
  return { waiting, async release() { release(); await initial; } };
}

test("an empty startup listing needs no extra connection after the active device reports an update", async t => {
  const { pair } = await setup(t);
  const owner = await pair("desk");
  const { waiting, release } = await holdFirstListing(owner);
  const socket = owner.socket();
  const previous = socket._state.ackFp;
  assert.ok(previous);
  assert.equal(waiting.ctl.libraryScan.seen.size, 0);
  deviceKeys.storeAccountAck(owner.file, "admin", crypto.randomBytes(32).toString("base64"));
  await until(() => !!owner.socket()?._state.ackFp && owner.socket()._state.ackFp !== previous, "updated device report");
  await release();
  assert.ok(waiting.ctl.authed && owner.socket() === socket);
  await until(() => waiting.ctl.librarySequence === 3, "updated catalog receipt");
  await waiting.sync();
  assert.equal(waiting.sent("ack_report"), 2);
  assert.equal(waiting.sent("device_register"), 1);
  assert.equal(waiting.ctl.catalogBaseline, null);
});

test("a late first catalog receipt after a grant keeps the registered connection and refreshes once", async t => {
  const { pair } = await setup(t);
  const owner = await pair("office");
  const target = await pair("travel");
  const { waiting, release } = await holdFirstListing(target);
  const socket = target.socket();
  await owner.connect();
  await until(() => !!target.socket()?._state.ackFp, "durable key receipt");
  await release();
  assert.ok(waiting.ctl.authed);
  await until(() => waiting.ctl.librarySequence === 3, "refreshed catalog receipt");
  await waiting.sync();
  assert.ok(target.socket() === socket);
  assert.equal(waiting.sent("session_manifest"), 2);
  assert.equal(waiting.sent("ack_report"), 1);
  assert.equal(waiting.sent("device_register"), 1);
  assert.equal(waiting.sent("content_key_request"), 1);
});

test("a contended first grant retains an independent Pi room write and never reports an unsaved key", async t => {
  const { pair } = await setup(t);
  const owner = await pair("owner");
  const target = await pair("receiver");
  const waiting = await target.connect();
  const lock = target.file + ".lock";
  const sibling = target.key();
  const wrap = crypto.randomBytes(60).toString("base64");
  fs.mkdirSync(lock, { mode: 0o700 });
  const holder = await owner.connect();
  await until(() => !!waiting.ctl.grantRetry, "retry after an identity lock");
  assert.equal(waiting.sent("ack_report"), 0);
  assert.equal(target.current(), null);
  fs.rmdirSync(lock);
  assert.ok(contentKeys.storeRoomKeyInKeyFile(sibling, "other-room", wrap));
  await until(() => !!target.socket()?._state.ackFp, "saved account key");
  assert.ok(target.read().roomKeys["other-room"] === wrap);
  assert.ok(target.current()?.equals(owner.current()));
  assert.equal(waiting.sent("ack_report"), 1);
  assert.equal(holder.sent("content_key_grant"), 1);
  assert.equal(waiting.ctl.grantRetry, null);
});

test("a live rotation authenticates the predecessor, keeps the prior slot and makes ordinary grants harmless", async t => {
  const { pair } = await setup(t);
  const owner = await pair("desk");
  const holder = await owner.connect();
  const target = await pair("mobile");
  const receiver = await target.connect();
  await until(() => !!target.socket()?._state.ackFp, "first install");
  const prior = owner.current();
  const replacement = crypto.randomBytes(32);
  const initial = grant(owner.key(), target.key(), replacement);
  // An initial envelope must not authorize replacement even with a forged
  // rotation label. A changed predecessor also invalidates a real rotation.
  const rotation = grant(owner.key(), target.key(), replacement, prior);
  const invalid = [
    initial, { ...initial, purpose: "rotation", supersedes: rotation.supersedes },
    { ...rotation, supersedes: "0".repeat(16) },
  ];
  for (const frame of invalid) holder.ctl.send(frame);
  await holder.sync();
  await receiver.sync();
  assert.ok(target.current()?.equals(prior));
  assert.equal(target.previous(), null);
  deviceKeys.storeAccountAck(owner.file, "admin", replacement.toString("base64"));
  const newest = contentKeys.contentKeyFingerprint(replacement);
  await until(() => owner.socket()?._state.ackFp === newest, "the changed identity's report");
  holder.ctl.send(rotation);
  await until(() => target.socket()?._state.ackFp === newest, "rotation receipt");
  assert.ok(target.current()?.equals(replacement));
  assert.ok(target.previous()?.equals(prior));
  const snapshot = fs.readFileSync(target.file);
  holder.ctl.send(rotation);
  holder.ctl.send(grant(owner.key(), target.key(), prior));
  await holder.sync();
  await receiver.sync();
  assert.equal(receiver.sent("ack_report"), 2);
  assert.ok(fs.readFileSync(target.file).equals(snapshot), "duplicate and conflicting grants cannot rewrite either slot");
});

test("missing or replaced identity stops authorization, and revocation never turns an offline requester into a holder", async t => {
  const { pair, manage, relay } = await setup(t);
  const owner = await pair("source");
  const target = await pair("revoked");
  const controller = await target.connect();
  await until(() => controller.received.includes("offline"), "first request");
  await manage(revokeRegistration(relay, undefined, undefined, target.deviceId));
  await until(() => !target.socket() || !target.socket()._state?.ackFp, "revocation");
  const holder = await owner.connect();
  await holder.sync();
  assert.equal(holder.sent("content_key_grant"), 0);
  assert.equal(target.current(), null);
  deviceKeys.writeDeviceKeyFile(owner.file, deviceKeys.generateDeviceKeys(owner.deviceId));
  assert.equal(holder.ctl.refreshKeyReport(), false);
  assert.equal(holder.ctl.closing, true);
  assert.equal(holder.ctl.reportedAckFp, "");
  assert.equal(holder.ctl.archiveAckKey(), null);
});

test("QR approval only accepts a current account grant bound to this device and cannot fall back to minting", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "attach-approval-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "identity.json");
  const target = deviceKeys.generateDeviceKeys("receiver");
  deviceKeys.writeDeviceKeyFile(file, target);
  const source = identity(deviceKeys.generateDeviceKeys("holder"));
  const context = { keys: target, file };
  const expected = crypto.randomBytes(32);
  const delivery = authorized(source, grant(source, identity(target, file), expected));
  const attempt = contentKeyGrant => deviceKeys.finalizePairKeys(context, { accountId: "admin", hasKeyHolder: false, contentKeyGrant });
  for (const frame of [
    { ...delivery, accountId: "other" }, { ...delivery, to: source.keyFp },
    { ...delivery, from: "0".repeat(16) }, { ...delivery, purpose: "rotation", supersedes: "1".repeat(16) },
    { ...delivery, ct: "invalid" },
  ]) {
    attempt(frame);
    assert.equal(!!deviceKeys.loadDeviceKeys(file).contentKeys, false);
  }
  attempt(delivery);
  assert.ok(contentKeys.heldContentKey(deviceKeys.loadDeviceKeys(file), "admin")?.equals(expected));
  assert.ok(contentKeys.heldContentKey(context.keys, "admin")?.equals(expected));
});
