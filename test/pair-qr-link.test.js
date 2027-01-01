"use strict";
const { reviewLink, lookupLink, approveLink, issuePairing, revokeRegistration } = require("./helpers/device-admin.cjs");
/**
 * QR device linking (device.qr-link) + regression tests for three reviewed bugs:
 *   pair_request (local pre-auth) -> pairings.lookup (viewer) -> pairings.approve (admin gate + shared issuance)
 *   -> pair_result on the waiting socket, run end-to-end against a real relay.
 *   Also covers: approve denied without adminToken, code expiry, socket close deleting code,
 *   re-pair old-token check, lookup rate limit, R-1 (empty viewerToken guard),
 *   R-2 (purge skips broadcast when forgetSession returns false), and R-6 (broadcast JSON fallback).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const { normalizePairCode, pairCheckDigits } = require("../relay/pairing.js");
const { purgeSessions } = require("../relay/purge.js");
const { broadcast } = require("../relay/wire.js");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";
const ADMIN_TOKEN = "test-admin-token-4d9c2e";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-pair-qr-"));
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

async function authedViewer(relay) {
  const v = client(relay.viewerPort);
  await v.opened;
  v.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN });
  assert.equal((await v.type("auth_result")).ok, true);
  return v;
}

/** pi host sends pair_request to obtain a link code; returns {conn, result} (socket stays open awaiting approval) */
async function requestLink(relay, device, deviceToken) {
  const c = client(relay.localPort);
  await c.opened;
  const frame = { type: "pair_request", proto: 5, device };
  if (deviceToken) frame.deviceToken = deviceToken;
  c.send(frame);
  const result = await c.type("pair_request_result");
  assert.equal(result.ok, true, JSON.stringify(result));
  return { conn: c, result };
}

test("pairCheckDigits: 2 digits, deterministic for the same code (single relay implementation)", () => {
  const d = pairCheckDigits("ABCD2345");
  assert.match(d, /^\d{2}$/);
  assert.equal(pairCheckDigits("ABCD2345"), d);
});

test("QR link end-to-end: request -> lookup -> approve -> pair_result, token works and code is consumed", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());

  const { conn, result } = await requestLink(relay, { name: "Workstation", platform: "darwin" });
  t.after(() => conn.close());
  assert.match(result.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/, "returned code uses XXXX-XXXX display form");
  assert.ok(result.expiresAt > Date.now(), "expiresAt is in the future");
  // Check digits derived from the raw code align with pairing's single implementation
  assert.equal(result.checkDigits, pairCheckDigits(normalizePairCode(result.code)));

  const v = await authedViewer(relay);
  t.after(() => v.close());
  const look = await reviewLink(relay, v, "lk-1", result.code);
  assert.equal(look.name, "Workstation");
  assert.equal(look.platform, "macos", "platform passes through normalizePlatform like handlePair (darwin -> macos)");
  assert.equal(look.expiresAt, result.expiresAt);
  assert.equal(look.checkDigits, result.checkDigits, "both ends display the same check digits");

  v.send(approveLink(relay, "ap-1", ADMIN_TOKEN, look));
  const ack = await v.type("result", (f) => f.id === "ap-1");
  assert.equal(ack.ok, true, JSON.stringify(ack));

  const paired = await conn.type("pair_result");
  assert.equal(paired.ok, true, JSON.stringify(paired));
  assert.equal(ack.data.deviceId, paired.deviceId);
  assert.equal(typeof paired.deviceToken, "string");
  assert.ok(paired.deviceToken.length >= 20);

  // Issued device token authenticates on the local port like manually entered pairing codes
  const local = client(relay.localPort);
  t.after(() => local.close());
  await local.opened;
  local.send({ type: "auth", proto: 5, role: "local", deviceId: paired.deviceId, deviceToken: paired.deviceToken });
  const auth = await local.type("auth_result");
  assert.equal(auth.ok, true, JSON.stringify(auth));
  assert.equal(auth.auth, "token");

  // Single-use code: approving it again yields pair_invalid
  v.send(approveLink(relay, "ap-2", ADMIN_TOKEN, look));
  const ack2 = await v.type("result", (f) => f.id === "ap-2");
  assert.equal(ack2.ok, false);
  assert.equal(ack2.error.code, "pair_invalid");
});

test("pairings.lookup success: waiting host receives pair_claimed exactly once", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());

  const { conn, result } = await requestLink(relay, { name: "Workstation", platform: "darwin" });
  t.after(() => conn.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());

  await reviewLink(relay, v, "lk-a", result.code);
  await conn.type("pair_claimed");

  await reviewLink(relay, v, "lk-b", result.code);
  await sleep(150);
  assert.equal(conn.frames.filter((f) => f.type === "pair_claimed").length, 1, "repeated lookup must not resend pair_claimed");
});

test("pairings.approve denied without adminToken keeps entry unconsumed for retry with token", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn, result } = await requestLink(relay, { name: "Laptop", platform: "win32" });
  t.after(() => conn.close());

  const v = await authedViewer(relay);
  t.after(() => v.close());
  const review = await reviewLink(relay, v, "inspect", result.code);
  v.send(approveLink(relay, "ap-noauth", undefined, review));
  const denied = await v.type("result", (f) => f.id === "ap-noauth");
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "admin_required");

  // Entry was not consumed by rejection: lookup still works and approval with token succeeds
  const stillPending = await reviewLink(relay, v, "lk-2", result.code);
  assert.equal(stillPending.name, "Laptop");
  assert.equal(stillPending.pairRef, review.pairRef);
  v.send(approveLink(relay, "ap-ok", ADMIN_TOKEN, stillPending));
  assert.equal((await v.type("result", (f) => f.id === "ap-ok")).ok, true);
  assert.equal((await conn.type("pair_result")).ok, true);
});

test("QR link: expired code returns pair_expired on lookup", async (t) => {
  const relay = await boot({ pairCodeTtlMs: 80 });
  t.after(() => relay.close());
  const { conn, result } = await requestLink(relay, { name: "Expiring", platform: "linux" });
  t.after(() => conn.close());
  assert.ok(result.expiresAt - Date.now() <= 1000, "uses test TTL");

  await sleep(160);
  const v = await authedViewer(relay);
  t.after(() => v.close());
  v.send(lookupLink(relay, "lk-exp", result.code));
  const err = await v.type("result", (f) => f.id === "lk-exp");
  assert.equal(err.error.code, "pair_expired");
});

test("QR link: closing waiting socket deletes code so lookup returns pair_invalid", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn, result } = await requestLink(relay, { name: "Closing", platform: "linux" });
  conn.close();

  const v = await authedViewer(relay);
  t.after(() => v.close());
  // Close handling is async: poll lookup until the entry is deleted
  let err = null;
  for (let i = 0; i < 20 && !err; i++) {
    const id = "lk-gone-" + i;
    v.send(lookupLink(relay, id, result.code));
    const f = await v.type("result", m => m.id === id);
    if (!f.ok) err = f;
    else await sleep(100);
  }
  assert.ok(err, "lookup must fail after disconnect");
  assert.equal(err.error.code, "pair_invalid");
});

test("QR link re-pair: rejected with device_mismatch without old token, rotates token when supplied", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());

  // Pair dev-qr-repair via classic manual code first to obtain old token T1
  v.send(issuePairing(relay, "pc-1", ADMIN_TOKEN, { name: "To Repair" }));
  const created = await v.type("result", (f) => f.id === "pc-1");
  assert.equal(created.ok, true, JSON.stringify(created));
  const classic = client(relay.localPort);
  await classic.opened;
  classic.send({ type: "pair", proto: 5, code: created.data.code, device: { id: "dev-qr-repair", name: "Old Host", platform: "darwin" } });
  const first = await classic.type("pair_result");
  assert.equal(first.ok, true, JSON.stringify(first));
  const t1 = first.deviceToken;
  classic.close();

  // Re-pair same deviceId via QR without old token: both sides receive device_mismatch
  const bad = await requestLink(relay, { id: "dev-qr-repair", name: "New Host", platform: "darwin" });
  t.after(() => bad.conn.close());
  v.send(approveLink(relay, "ap-bad", ADMIN_TOKEN, await reviewLink(relay, v, "review-bad", bad.result.code)));
  const ackBad = await v.type("result", (f) => f.id === "ap-bad");
  assert.equal(ackBad.ok, false);
  assert.equal(ackBad.error.code, "device_mismatch");
  const waitBad = await bad.conn.type("pair_result");
  assert.equal(waitBad.ok, false);
  assert.equal(waitBad.code, "device_mismatch");

  // Re-pair with old token: issues new token and invalidates the old one
  const good = await requestLink(relay, { id: "dev-qr-repair", name: "New Host", platform: "darwin" }, t1);
  t.after(() => good.conn.close());
  v.send(approveLink(relay, "ap-good", ADMIN_TOKEN, await reviewLink(relay, v, "review-good", good.result.code)));
  assert.equal((await v.type("result", (f) => f.id === "ap-good")).ok, true);
  const second = await good.conn.type("pair_result");
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.deviceId, "dev-qr-repair");
  assert.notEqual(second.deviceToken, t1);
});

test("pairings.lookup failures are rate-limited per source: 11th request returns rate_limited", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  for (let i = 0; i < 10; i++) {
    const id = "lk-bad-" + i;
    v.send(lookupLink(relay, id, "ZZZZZZZZ"));
    const err = await v.type("result", (f) => f.id === id);
    assert.equal(err.error.code, "pair_invalid", `attempt ${i + 1} should return pair_invalid`);
  }
  v.send(lookupLink(relay, "lk-bad-11", "ZZZZZZZZ"));
  const limited = await v.type("result", (f) => f.id === "lk-bad-11");
  assert.equal(limited.error.code, "rate_limited");
});

test("R-1: empty viewer token is rejected when viewerToken is unconfigured (empty string)", async (t) => {
  const relay = await boot({ viewerToken: "" });
  t.after(() => relay.close());
  const v = client(relay.viewerPort);
  t.after(() => v.close());
  await v.opened;
  v.send({ type: "auth", proto: 5, role: "viewer", token: "" });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, false, "two empty strings must not authenticate (matches local legacy non-empty guard)");
});

test("R-2: purge skips sessions.check broadcast when forgetSession returns false, then broadcasts on retry", () => {
  const dir = tmpDir();
  const id = "sess-r2";
  const file = path.join(dir, id + ".jsonl");
  fs.writeFileSync(file, '{"k":"msg","seq":1,"m":{}}\n');
  try {
    const frames = [];
    const viewer = {
      readyState: 1,
      bufferedAmount: 0,
      _state: { accountId: "admin", caps: new Set(["session.purge"]) },
      send(data) { frames.push(JSON.parse(data)); },
    };
    const room = { id, accountId: "admin", online: false, viewers: new Set([viewer]) };
    const rooms = {
      viewers: new Set([viewer]),
      map: new Map([[id, room]]),
      sessionPolicy() { return { revision: "e".repeat(32) }; },
      peek(rid) { return this.map.get(rid) || null; },
      broadcastRoomList() {},
    };
    const store = {
      drop(rid) { try { fs.unlinkSync(path.join(dir, rid + ".jsonl")); } catch {} },
      roomFileExists(rid) { return fs.existsSync(path.join(dir, rid + ".jsonl")); },
    };
    let forgetResult = false;
    let forgetCalls = 0;
    const index = { forgetSession() { forgetCalls++; return forgetResult; } };
    const devices = new Map([["dev-1", { archives: new Map([[id, { id }]]) }]]);
    const args = { accountId: "admin", deviceId: "dev-1", ids: [id], rooms, store, devices, index, config: {} };

    const done1 = purgeSessions(args);
    assert.deepEqual(done1, [], "id without tombstone must not be counted in done");
    assert.equal(forgetCalls, 1);
    assert.equal(frames.some((f) => f.type === "update" && f.op === "sessions.check"), false, "must not broadcast sessions.check");

    forgetResult = true;
    const done2 = purgeSessions(args);
    assert.deepEqual(done2, [id], "counted once forgetSession succeeds on retry");
    assert.ok(frames.some((f) => f.type === "update" && f.op === "sessions.check" && f.data.removed.includes(id)), "broadcasts only after retry succeeds");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R-6: broadcast skips unserializable frames without throwing; normal frames still send", () => {
  const sent = [];
  const fakeWs = { readyState: 1, bufferedAmount: 0, send(data) { sent.push(data); } };
  const circular = { type: "x" };
  circular.self = circular;
  assert.doesNotThrow(() => broadcast([fakeWs], circular, {}));
  assert.equal(sent.length, 0, "bad frame must not be sent");
  broadcast([fakeWs], { type: "ok" }, {});
  assert.deepEqual(sent, ['{"type":"ok"}']);
});

test("a renewed QR request needs fresh review even when the same computer displays the same code", async t => {
  const { genDeviceKeys } = require("./helpers/key-room.cjs");
  const { newPairCode } = require("../relay/pairing.js");
  const { sign } = require("node:crypto");
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  const computer = client(relay.localPort);
  t.after(() => { v.close(); computer.close(); });
  await computer.opened;
  const code = newPairCode(new Map());
  const { signPub, boxPub, signPriv } = genDeviceKeys();
  const keys = { signPub, boxPub, pop: sign(null, Buffer.from(code), signPriv).toString("base64") };
  const request = async name => {
    computer.send({ type: "pair_request", proto: 5, code, keys, device: { id: "pc-qr", name, platform: "linux" } });
    const result = await computer.type("pair_request_result");
    assert.ok(result.ok);
    return reviewLink(relay, v, name, result.code);
  };
  const first = await request("Original");
  const current = await request("Renamed");
  assert.notEqual(first.pairRef, current.pairRef);
  assert.equal(first.checkDigits, current.checkDigits);
  assert.equal(first.keyFp, current.keyFp);
  v.send(approveLink(relay, "late", ADMIN_TOKEN, first));
  assert.equal((await v.type("result", f => f.id === "late")).error.code, "pair_invalid");
  assert.equal(relay.index.getDeviceRow("admin", "pc-qr"), null);
  const accept = approveLink(relay, "approve", ADMIN_TOKEN, current);
  for (const [field, expected] of [["ifBoot", "stale_generation"], ["ifAccountId", "session_switched"]]) {
    v.send({ ...accept, id: field, params: { ...accept.params, [field]: "other" } });
    assert.equal((await v.type("result", f => f.id === field)).error.code, expected);
  }
  v.send(accept);
  const receipt = await v.type("result", f => f.id === accept.id);
  assert.deepEqual(receipt.data, { accountId: "admin", boot: current.boot, deviceId: "pc-qr", name: current.name, pairRef: current.pairRef });
  assert.equal((await computer.type("pair_result")).keyRegistered, true);
  assert.equal(relay.index.getDeviceRow("admin", "pc-qr").pairRef, current.pairRef);
  const next = await authedViewer(relay);
  t.after(() => next.close());
  next.send({ ...accept, id: "receipt" });
  assert.deepEqual((await next.type("result", f => f.id === "receipt")).data, receipt.data);
  next.send({ ...accept, id: "mix", params: { ...accept.params, ifPairRef: first.pairRef } });
  assert.equal((await next.type("result", f => f.id === "mix")).error.code, "idempotency_conflict");
  next.send(revokeRegistration(relay, "withdraw", ADMIN_TOKEN, "pc-qr", current.pairRef));
  assert.ok((await next.type("result", f => f.id === "withdraw")).ok);
  next.send({ ...accept, id: "after-withdraw" });
  assert.equal((await next.type("result", f => f.id === "after-withdraw")).error.code, "access_changed");
});

test("a QR approval will not bind after the waiting computer has closed or the operator changed scope", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(() => relay.close());
  const viewer = await authedViewer(relay);
  t.after(() => viewer.close());
  const { conn, result } = await requestLink(relay, { id: "ended", name: "Ended", platform: "linux" });
  const review = await reviewLink(relay, viewer, "review", result.code);
  const closed = new Promise(resolve => conn.ws.once("close", resolve));
  conn.close();
  await closed;
  const frame = approveLink(relay, "closed", ADMIN_TOKEN, review);
  viewer.send(frame);
  assert.ok(["pair_invalid", "offline"].includes((await viewer.type("result", f => f.id === "closed")).error.code));
  assert.equal(relay.index.getDeviceRow("admin", "ended"), null);
  for (const type of ["pair_lookup", "pair_approve"]) {
    viewer.send({ type, id: type, code: result.code, adminToken: ADMIN_TOKEN });
    assert.equal((await viewer.type("error", f => f.id === type)).code, "unknown_type");
  }
});
