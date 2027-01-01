"use strict";
/**
 * Unauthenticated frames on the local channel (7001), mirroring viewer pre-auth tests.
 * Except for `pair`, any frame received before auth replies only with auth_result(auth_failed) and closes with 4003;
 * sends each class of business frame and asserts no subscribe/command/message/room/device side effects inside the relay.
 */
const { observeRoster, rosterQuery } = require("./helpers/observe-roster.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");

const ROOM = "room-preauth-local";
const ATTACK_ROOM = "room-created-by-preauth";
const LOCAL_TOKEN = "test-local-token-2f8c1d";
const VIEWER_TOKEN = "test-viewer-token-7a3b9e";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-preauth-"));
}

function boot(dataDir) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    perMessageDeflate: false,
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  ws.on("error", () => {});
  const observe = observeRoster()
  ws.on("message", (data) => {
    let msg;
    try {
      msg = observe(JSON.parse(data.toString("utf8")));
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

/** Send one unauthenticated frame: only auth_failed followed by close 4003 is allowed, with zero business responses */
async function preauthLocalFrame(relay, frame) {
  const c = client(relay.localPort);
  try {
    await c.opened;
    const closed = new Promise((resolve) => c.ws.once("close", (code) => resolve(code)));
    c.send(frame);
    const r = await c.type("auth_result");
    assert.equal(r.ok, false, JSON.stringify(frame));
    assert.equal(r.code, "auth_failed", JSON.stringify(frame));
    assert.equal(await closed, 4003, JSON.stringify(frame));
    assert.deepEqual(c.frames.map((f) => f.type), ["auth_result"], "unauthenticated frame must not elicit any business response");
  } finally {
    c.close();
  }
}

async function registeredLocal(relay) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  const auth = await c.type("auth_result");
  assert.equal(auth.ok, true);
  c.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a" } });
  const reg = await c.type("room_registered");
  assert.equal(reg.room, ROOM);
  return c;
}

test("local unauthenticated business frames: auth_failed + 4003 with no subscribe/command/message/room/device side effects", async (t) => {
  const dataDir = tmpDir();
  const relay = await boot(dataDir);
  t.after(() => relay.close());
  const legit = await registeredLocal(relay);
  t.after(() => legit.close());

  const room = relay.rooms.peek(ROOM);
  assert.ok(room, "register a real room first so attack frames have an explicit target");
  const localConn = room.local;
  assert.ok(localConn, "room should bind the real local connection");
  const framesBefore = legit.frames.length;

  const attacks = [
    { type: "subscribe", room: ROOM },
    { type: "command", id: "pre-cmd", room: ROOM, command: "get_state", args: {} },
    { type: "message", id: "pre-msg", room: ROOM, text: "hi" },
    { type: "abort", id: "pre-abort", room: ROOM },
    { type: "event", room: ROOM, event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "x" }], timestamp: 1 } } },
    { type: "room_register", room: { id: ATTACK_ROOM, label: "evil", cwd: "/tmp", epoch: 1, instance: "inst-evil" } },
    { type: "device_register", device: { sessionAccess: "all", id: "evil-dev", name: "Evil", platform: "linux", projects: ["/"], windowExpiresAt: Date.now() + 3600_000 } },
    { type: "list_rooms" },
  ];
  for (const frame of attacks) await preauthLocalFrame(relay, frame);

  // Wait one more setImmediate turn so any stray broadcast or deferred side effect surfaces here
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(room.viewers.size, 0, "unauthenticated subscribe must not add connection to viewers");
  assert.equal(relay.rooms.viewers.size, 0);
  assert.equal(relay.rooms.peek(ATTACK_ROOM), null, "unauthenticated room_register must not create a room");
  assert.equal(relay.rooms.map.size, 1, "room map should contain only the legitimately registered room");
  assert.equal(relay.store.exists(ATTACK_ROOM), false);
  assert.equal(fs.existsSync(path.join(dataDir, `${ATTACK_ROOM}.jsonl`)), false);
  assert.equal(relay.devices.size, 0, "unauthenticated device_register must not add a device");
  assert.equal(relay.rooms.commandWaiters.size, 0, "unauthenticated command must not be forwarded or pending");
  assert.equal(relay.rooms.dedupe.size, 0);
  assert.equal(relay.rooms.dialogAnswerWaiters.size, 0);

  const info = relay.store.info(ROOM);
  assert.equal(info.seq, 0, "unauthenticated event must not write to store");
  assert.equal(info.msgCount, 0);

  const received = legit.frames.slice(framesBefore);
  for (const type of ["command", "message", "abort", "event"]) {
    assert.equal(received.some((f) => f.type === type), false, `local must not receive unauthenticated ${type}`);
  }
  assert.equal(room.local, localConn, "real local connection must not be displaced by unauthenticated frames");
  assert.equal(room.online, true);

  // Relay remains healthy after the attack: viewer can auth and still sees the real room online
  const viewer = client(relay.viewerPort);
  t.after(() => viewer.close());
  await viewer.opened;
  viewer.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN });
  assert.equal((await viewer.type("auth_result")).ok, true);
  viewer.send(rosterQuery());
  const list = await viewer.type("roster", (f) => f.rooms.some((r) => r.id === ROOM));
  assert.equal(list.rooms.find((r) => r.id === ROOM).online, true);
});
