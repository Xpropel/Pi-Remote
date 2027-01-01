"use strict";
/**
 * Malformed frames: non-object JSON, empty frames, arrays, binary frames, and frames exceeding maxPayload.
 * Both channels (local 7001 / viewer 7002) follow the current relay/conn.js behavior:
 *   - non-object JSON / empty text frame -> error bad_json, keep connection open;
 *   - array is an object, handled as a business frame before auth -> auth_failed + 4003;
 *   - binary frame (including 0 bytes) -> error binary_not_allowed + 4002;
 *   - exceeding ws maxPayload -> closed at the ws layer with 1009, never enters business logic.
 */
const { observeRoster, rosterQuery } = require("./helpers/observe-roster.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const PROTOCOL = require("../relay/protocol.json");

const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-frames-"));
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
    flushIntervalMs: 10,
    perMessageDeflate: false,
    ...overrides,
  });
}

/** err.v5 codes must exist in the error table; malformed frames are never retryable */
function assertCoded(frame, code) {
  assert.equal(frame.code, code, JSON.stringify(frame));
  assert.ok(PROTOCOL.errors[code], "Missing from error table: " + code);
  assert.equal(typeof (frame.message ?? frame.error), "string", code + " missing message");
  assert.equal(frame.retryable, undefined, code + " must not be retryable");
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for " + what)), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Frame-receiving client: wait returns the first unconsumed frame matching the predicate */
function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on("error", () => {});
  const observe = observeRoster()
  ws.on("message", (data, isBinary) => {
    let msg;
    try {
      msg = observe(JSON.parse(data.toString("utf8")));
    } catch {
      msg = { __raw: data.toString("utf8"), __binary: !!isBinary };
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
    closed,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    sendRaw(data) {
      ws.send(data);
    },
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

function authToken(role) {
  return role === "local" ? LOCAL_TOKEN : VIEWER_TOKEN;
}

test("non-object JSON / empty text frames: bad_json, keep connection open, can still authenticate afterwards (both channels)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  for (const [port, role] of [[relay.localPort, "local"], [relay.viewerPort, "viewer"]]) {
    const c = client(port);
    t.after(() => c.close());
    await c.opened;

    // Valid JSON that isn't an object (null also takes the !msg branch); empty frame throws during parse
    for (const raw of ["42", "\"hello\"", "true", "null", ""]) {
      c.sendRaw(raw);
      const err = await c.wait((f) => f.type === "error", 2000, "bad_json");
      assertCoded(err, "bad_json");
      assert.equal(c.ws.readyState, WebSocket.OPEN, `${role} must stay open after malformed frame ${JSON.stringify(raw)}`);
    }

    c.send({ type: "auth", proto: 5, role, token: authToken(role) });
    const auth = await c.type("auth_result");
    assert.equal(auth.ok, true, role);
  }
});

test("array is an object: handled as business frame before auth, auth_failed + 4003, no business frames returned (both channels)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  for (const [port, role] of [[relay.localPort, "local"], [relay.viewerPort, "viewer"]]) {
    const c = client(port);
    t.after(() => c.close());
    await c.opened;
    c.sendRaw(JSON.stringify([1, 2, 3]));
    const auth = await c.type("auth_result");
    assert.equal(auth.ok, false, role);
    assertCoded(auth, "auth_failed");
    const closed = await withTimeout(c.closed, 3000, role + " close");
    assert.equal(closed.code, 4003, role);
    assert.deepEqual(c.frames.map((f) => f.type), ["auth_result"], role + " unauthenticated frame must not produce business replies");
  }
});

test("binary frames (including 0 bytes): binary_not_allowed + 4002 (both channels)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  for (const [port, role] of [[relay.localPort, "local"], [relay.viewerPort, "viewer"]]) {
    for (const payload of [Buffer.from([1, 2, 3]), Buffer.alloc(0)]) {
      const c = client(port);
      t.after(() => c.close());
      await c.opened;
      c.ws.send(payload);
      const err = await c.type("error");
      assertCoded(err, "binary_not_allowed");
      const closed = await withTimeout(c.closed, 3000, role + " close");
      assert.equal(closed.code, 4002, role + " binary frame must close immediately");
      assert.deepEqual(c.frames.map((f) => f.type), ["error"], role + " binary frame must not enter business layer");
    }
  }
});

test("frames exceeding maxPayload: ws layer closes with 1009, no error/business frames (both channels)", async (t) => {
  // Lower the limit via config to avoid building a 16MB local frame; this tests WebSocketServer.maxPayload
  const relay = await boot({ maxPayloadBytes: 2048, localMaxPayloadBytes: 2048 });
  t.after(() => relay.close());
  const huge = JSON.stringify({ type: "event", room: "r", pad: "x".repeat(8192) });
  for (const [port, role] of [[relay.localPort, "local"], [relay.viewerPort, "viewer"]]) {
    const c = client(port);
    t.after(() => c.close());
    await c.opened;
    c.sendRaw(huge);
    const closed = await withTimeout(c.closed, 3000, role + " oversize close");
    assert.equal(closed.code, 1009, role + " oversize frame must be closed by ws with 1009");
    assert.deepEqual(c.frames, [], role + " oversize frame must not receive bad_json/business frames");
  }
});

test("empty/non-object frames after auth still only return bad_json and keep connection usable (both channels)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const local = client(relay.localPort);
  const viewer = client(relay.viewerPort);
  t.after(() => {
    local.close();
    viewer.close();
  });

  await local.opened;
  local.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  assert.equal((await local.type("auth_result")).ok, true);
  await viewer.opened;
  viewer.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN });
  assert.equal((await viewer.type("auth_result")).ok, true);

  for (const c of [local, viewer]) {
    c.sendRaw("");
    assertCoded(await c.wait((f) => f.type === "error"), "bad_json");
    c.sendRaw("42");
    assertCoded(await c.wait((f) => f.type === "error" && !f.__taken), "bad_json");
    assert.equal(c.ws.readyState, WebSocket.OPEN);
  }

  // Bad frames did not drop the connection: normal authenticated frames still work
  viewer.send(rosterQuery());
  assert.ok(Array.isArray((await viewer.type("roster")).rooms));
  local.send({ type: "room_register", room: { id: "room-after-bad-json", label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a" } });
  assert.equal((await local.type("room_registered")).room, "room-after-bad-json");
});
