import { authenticated } from "./helpers/attach-v5.cjs";
// Extension attach-window gating, room_register device fields, session change notifications and snapshots.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const logFile = path.join(os.tmpdir(), "pi-remote-local-device-test.log");
process.env.PI_REMOTE_LOG = logFile;
process.env.PI_REMOTE_TOKEN = "";
delete process.env.PI_REMOTE_DEVICE_ID;
delete process.env.PI_REMOTE_ACCOUNT;
delete process.env.PI_REMOTE_DEVICE_NAME;
delete process.env.PI_REMOTE_PROJECTS;
delete process.env.PI_REMOTE_ALWAYS_ONLINE;
delete process.env.PI_REMOTE_ATTACH_FILE;

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);

function fakeWs(sent) {
  return {
    bufferedAmount: 0,
    send(s) {
      sent.push(JSON.parse(s));
    },
    close() {},
  };
}

function silence(bridge) {
  clearTimeout(bridge.sessionChange?.timer);
  bridge.sessionChange = null;
  for (const key of ["syncTimer", "probeTimer", "reconnectTimer", "coalesceTimer"]) {
    if (bridge[key]) clearTimeout(bridge[key]);
    bridge[key] = null;
  }
}

test("deviceIdentity: account defaults to admin; deviceId included only when set", () => {
  delete process.env.PI_REMOTE_ACCOUNT;
  delete process.env.PI_REMOTE_DEVICE_ID;
  delete process.env.PI_REMOTE_DEVICE_NAME;
  const bare = ext.deviceIdentity(process.env, "win32");
  assert.equal(bare.accountId, "admin");
  assert.equal(bare.deviceId, "");
  assert.equal(bare.deviceName, "Windows");
  assert.equal(bare.platform, "windows");
  assert.deepEqual(
    [ext.deviceIdentity(process.env, "darwin"), ext.deviceIdentity(process.env, "linux")].map((idn) => [idn.platform, idn.deviceName]),
    [["macos", "Mac"], ["linux", "Linux"]],
  );
  process.env.PI_REMOTE_ACCOUNT = "";
  process.env.PI_REMOTE_DEVICE_ID = "dev-9";
  process.env.PI_REMOTE_DEVICE_NAME = "Desktop";
  const named = ext.deviceIdentity(process.env, "darwin");
  assert.equal(named.accountId, "admin");
  assert.equal(named.deviceId, "dev-9");
  assert.equal(named.deviceName, "Desktop");
  assert.equal(named.platform, "macos");
  delete process.env.PI_REMOTE_DEVICE_ID;
  delete process.env.PI_REMOTE_DEVICE_NAME;
});

test("platform identifier matches attach device_register; path case rules follow platform", async () => {
  const require = (await import("node:module")).createRequire(import.meta.url);
  const attach = require("../deploy/attach.cjs");
  for (const platform of ["win32", "darwin", "linux", "freebsd"]) {
    assert.equal(ext.platformId(platform), attach.platformId(platform), platform);
    assert.equal(ext.defaultDeviceName(platform), attach.defaultDeviceName(platform), platform);
  }
  assert.equal(ext.samePath("D:\\Work\\a.jsonl", "d:/work/a.jsonl", "win32"), true);
  assert.equal(ext.samePath("/Users/user/s.jsonl", "/users/user/s.jsonl", "darwin"), true);
  assert.equal(ext.samePath("/home/A/s.jsonl", "/home/a/s.jsonl", "linux"), false);
});

test("evaluateAttachWindow: missing/bad JSON/expired/device mismatch close gate; ALWAYS_ONLINE bypasses", () => {
  const env = { PI_REMOTE_DEVICE_ID: "dev-1" };
  const now = 5_000;
  assert.deepEqual(ext.evaluateAttachWindow(null, env, now), { ok: false, reason: "missing" });
  assert.equal(ext.evaluateAttachWindow("{", env, now).reason, "parse");
  assert.equal(ext.evaluateAttachWindow(JSON.stringify({ deviceId: "dev-1", expiresAt: now - 1 }), env, now).reason, "expired");
  assert.equal(ext.evaluateAttachWindow(JSON.stringify({ deviceId: "other", expiresAt: now + 10 }), env, now).reason, "device");
  assert.equal(ext.evaluateAttachWindow(JSON.stringify({ deviceId: "dev-1", expiresAt: now + 10 }), { PI_REMOTE_DEVICE_ID: "" }, now).reason, "device");
  const open = ext.evaluateAttachWindow(JSON.stringify({ deviceId: "dev-1", expiresAt: now }), env, now);
  assert.equal(open.ok, true);
  assert.equal(open.reason, "open");
  assert.equal(ext.evaluateAttachWindow(null, { PI_REMOTE_ALWAYS_ONLINE: "1" }, now).ok, true);
});

test("normalizeSessionEntry converts SessionManager.list Date timestamps to ms instead of 0", () => {
  // pi's SessionManager.list returns { created: Date, modified: Date }. Previously toEpoch handled only
  // number/string, turning real timestamps into 0 and breaking sorting.
  const row = ext.normalizeSessionEntry(
    {
      id: "abc",
      path: "/tmp/does-not-exist/abc.jsonl",
      cwd: "/Users/user/work",
      created: new Date("2026-10-21T13:42:33.417Z"),
      modified: new Date("2026-10-21T13:43:36.025Z"),
      messageCount: 3,
    },
    "/Users/user/work",
  );
  assert.equal(row.createdAt, Date.parse("2026-10-21T13:42:33.417Z"));
  assert.equal(row.updatedAt, Date.parse("2026-10-21T13:43:36.025Z"));
  // Legacy string and epoch-seconds paths must not regress
  assert.equal(ext.normalizeSessionEntry({ id: "s", created: "2026-10-21T00:00:00Z" }, "/x").createdAt, Date.parse("2026-10-21T00:00:00Z"));
  assert.equal(ext.normalizeSessionEntry({ id: "n", updatedAt: 1792590000 }, "/x").updatedAt, 1792590000000);
});

test("fork lineage (R3-3): normalizeSessionEntry forwards parentSession from both field names", () => {
  // SessionManager.list field: parentSessionPath
  const fromList = ext.normalizeSessionEntry(
    { id: "kid", path: "/tmp/x/kid.jsonl", cwd: "/w", parentSessionPath: "C:\\s\\parent.jsonl", messageCount: 1 },
    "/w",
  );
  assert.equal(fromList.parentSession, "C:/s/parent.jsonl");
  // Header/manifest field: parentSession
  const fromHeader = ext.normalizeSessionEntry(
    { id: "kid2", path: "/tmp/x/kid2.jsonl", cwd: "/w", parentSession: "/s/parent.jsonl", messageCount: 1 },
    "/w",
  );
  assert.equal(fromHeader.parentSession, "/s/parent.jsonl");
  // Non-fork session stays null
  assert.equal(ext.normalizeSessionEntry({ id: "solo", path: "/tmp/x/s.jsonl" }, "/w").parentSession, null);
});

test("sessionId reads from file header and falls back to trailing underscore segment of filename", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sid-"));
  const file = path.join(dir, "2026-01-01T00-00-00-000Z_01a11921-ca94-71eb-acbb-d943e7096fd1.jsonl");
  fs.writeFileSync(file, '{"type":"session","id":"01a11921-ca94-71eb-acbb-d943e7096fd1","cwd":"D:\\\\work"}\n{"type":"message"}\n', "utf8");
  assert.equal(ext.sessionIdFromFile(file), "01a11921-ca94-71eb-acbb-d943e7096fd1");
  assert.equal(ext.sessionIdFromPath(file), "01a11921-ca94-71eb-acbb-d943e7096fd1");
  assert.equal(ext.sessionIdFromPath("C:/sessions/plain.jsonl"), "plain");
});

test("room registration and switching send only a current-session invalidation", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.platform = "win32";
  bridge.connected = bridge.authed = true;
  bridge.ws = fakeWs(sent);
  t.after(() => { silence(bridge); delete process.env.PI_REMOTE_DEVICE_ID; });
  const bind = sessionId => bridge.bindSession({
    cwd: "/work/app", sessionManager: { sessionId, getSessionName: () => "List name", getBranch: () => [] },
  });
  bind("B");
  const reg = sent.find(frame => frame.type === "room_register");
  assert.equal(reg.room.accountId, "admin");
  assert.equal(reg.room.deviceId, "dev-1");
  assert.equal(reg.room.deviceName, "Windows");
  assert.equal(reg.room.platform, "windows");
  assert.equal(reg.room.id, "B");
  assert.equal(reg.room.sessionName, "List name");
  bind("C");
  t.mock.timers.tick(50);
  const hints = () => sent.filter(frame => frame.type === "session_changed");
  assert.deepEqual(hints(), [{ type: "session_changed", deviceId: "dev-1", sessionId: "C" }]);
  assert.ok(!sent.some(frame => frame.type === "session_manifest"));
  for (let i = 0; i < 100; i++) bridge.sessionChanged();
  t.mock.timers.tick(50);
  assert.equal(hints().length, 2, "a burst is coalesced without a long throttle");
  bridge.sessionChanged();
  bridge.gen++;
  t.mock.timers.tick(50);
  assert.equal(hints().length, 2, "an obsolete branch cannot send an invalidation");
  const next = [];
  bridge.sessionChanged();
  bridge.ws = fakeWs(next);
  t.mock.timers.tick(50);
  assert.deepEqual(next, []);
});

test("the extension cannot enumerate a device library or send content in a change notification", t => {
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.connected = bridge.authed = true;
  bridge.roomId = "mounted";
  bridge.cwd = "/private/marker";
  bridge.sessionName = "marker";
  bridge.ctx = { sessionManager: { getEntries: () => { throw new Error("unexpected catalog read"); } } };
  bridge.ws = fakeWs(sent);
  t.after(() => { silence(bridge); delete process.env.PI_REMOTE_DEVICE_ID; });
  delete process.env.PI_REMOTE_DEVICE_ID;
  bridge.sessionChanged(true);
  assert.deepEqual(sent, [], "a standalone room can sync without a registered device");
  process.env.PI_REMOTE_DEVICE_ID = "station";
  bridge.sessionChanged(true);
  assert.deepEqual(sent, [{ type: "session_changed", deviceId: "station", sessionId: "mounted" }]);
  assert.equal(bridge.indexCache, undefined);
  assert.equal(bridge.collectSessions, undefined);
  assert.equal(ext.buildSessionManifest, undefined);
});

test("resend_snapshot immediately pushes current room snapshot and ignores other rooms", () => {
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.roomId = "room-1";
  bridge.connected = true;
  bridge.authed = true;
  bridge.ws = fakeWs(sent);
  bridge.ctx = {
    sessionManager: {
      getBranch() {
        return [{ type: "message", message: { role: "user", content: "hi", timestamp: 1 } }];
      },
    },
  };
  bridge.handle({ type: "resend_snapshot", room: "room-1" });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, "snapshot");
  assert.equal(sent[0].room, "room-1");
  assert.equal(sent[0].messages.length, 1);
  // P1 §6: also emit remote_queue_state so new viewers recover after relay restart/cache miss
  assert.equal(sent[1].type, "event");
  assert.equal(sent[1].event.type, "remote_queue_state");
  assert.deepEqual(sent[1].event.items, []);
  bridge.handle({ type: "resend_snapshot", room: "other" });
  assert.equal(sent.length, 2);
});

test("room_register without deviceId omits deviceId and defaults account to admin", () => {
  delete process.env.PI_REMOTE_DEVICE_ID;
  delete process.env.PI_REMOTE_ACCOUNT;
  const bridge = new ext.Bridge();
  bridge.platform = "win32";
  bridge.roomId = "abc";
  bridge.cwd = "D:\\work\\app";
  const room = bridge.roomPayload();
  assert.equal(room.accountId, "admin");
  assert.equal(room.platform, "windows");
  assert.equal(room.deviceName, "Windows");
  assert.equal("deviceId" in room, false);
  bridge.platform = "darwin";
  bridge.cwd = "/Users/user/CLI/Pi-Remote";
  const mac = bridge.roomPayload();
  assert.equal(mac.platform, "macos");
  assert.equal(mac.deviceName, "Mac");
  assert.equal(mac.label, "Pi-Remote", "uses directory name when unnamed; PI_REMOTE_LABEL never enters room label");
  assert.equal(mac.sessionName, null, "unnamed session explicitly sets sessionName: null");
});

test("expired attach state file disconnects even while still on disk", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-expire-"));
  const file = path.join(dir, "remote-attach.json");
  process.env.PI_REMOTE_ATTACH_FILE = file;
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  delete process.env.PI_REMOTE_ALWAYS_ONLINE;
  const bridge = new ext.Bridge();
  let connects = 0;
  bridge.connect = () => {
    connects += 1;
    bridge.connected = true;
    bridge.ws = { close() { bridge.connected = false; bridge.ws = null; } };
  };
  const expiresAt = Date.now() + 400;
  try {
    fs.writeFileSync(file, JSON.stringify({ deviceId: "dev-1", accountId: "admin", sessionAccess: "all", expiresAt }));
    bridge.armAttachWatch();
    bridge.evaluateGate("start");
    assert.equal(connects, 1);
    // Deadline 6.5s (widened past the 5s fallback polling interval to avoid timing flakes).
    const deadline = expiresAt + 6500;
    while (bridge.connected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(bridge.connected, false);
    assert.equal(fs.existsSync(file), true);
    assert.equal(connects, 1);
  } finally {
    silence(bridge);
    bridge.stop();
    delete process.env.PI_REMOTE_ATTACH_FILE;
    delete process.env.PI_REMOTE_DEVICE_ID;
  }
});

test("does not send auth if attach window closes before handshake finishes", async () => {
  const orig = globalThis.WebSocket;
  let openGate = true;
  const sent = [];
  let closed = 0;
  globalThis.WebSocket = class {
    constructor() {
      openGate = false;
      queueMicrotask(() => {
        if (typeof this.onopen === "function") this.onopen();
      });
    }
    send(s) {
      sent.push(String(s));
    }
    close() {
      closed += 1;
    }
  };
  const bridge = new ext.Bridge();
  bridge.gateOpen = () => openGate;
  try {
    bridge.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sent.length, 0);
    assert.equal(bridge.connected, false);
    assert.ok(closed >= 1);
  } finally {
    globalThis.WebSocket = orig;
    silence(bridge);
    bridge.stop();
  }
});

test("disconnects and stops reconnecting when gate closes; connects when gate opens", () => {
  const bridge = new ext.Bridge();
  let connects = 0;
  bridge.connect = () => {
    connects += 1;
    bridge.ws = {};
    bridge.connected = true;
  };
  bridge.gateOpen = () => false;
  bridge.evaluateGate("test");
  assert.equal(connects, 0);
  bridge.gateOpen = () => true;
  bridge.connected = false;
  bridge.ws = null;
  bridge.evaluateGate("test");
  assert.equal(connects, 1);
  bridge.evaluateGate("test");
  assert.equal(connects, 1);
  let closed = 0;
  bridge.ws = {
    close() {
      closed += 1;
    },
  };
  bridge.connected = true;
  bridge.gateOpen = () => false;
  bridge.evaluateGate("test");
  assert.equal(closed, 1);
  assert.equal(bridge.connected, false);
  assert.equal(bridge.ws, null);
  bridge.scheduleReconnect();
  assert.equal(bridge.reconnectTimer, null);
});

test("connects only after attach file appears and disconnects immediately on unlink", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-gate-"));
  const file = path.join(dir, "remote-attach.json");
  process.env.PI_REMOTE_ATTACH_FILE = file;
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  delete process.env.PI_REMOTE_ALWAYS_ONLINE;
  const bridge = new ext.Bridge();
  let connects = 0;
  bridge.connect = () => {
    connects += 1;
    bridge.connected = true;
    bridge.ws = {
      close() {
        bridge.connected = false;
      },
    };
  };
  try {
    bridge.armAttachWatch();
    bridge.evaluateGate("start");
    assert.equal(connects, 0);
    fs.writeFileSync(file, JSON.stringify({ deviceId: "dev-1", accountId: "admin", sessionAccess: "all", expiresAt: Date.now() + 60_000 }));
    // fs.watch on loaded macOS can occasionally lag past 2s; keep 6s window to avoid flaky failures
    const opened = Date.now() + 6000;
    while (connects < 1 && Date.now() < opened) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(connects, 1);
    fs.unlinkSync(file);
    const closedAt = Date.now() + 6000;
    while (bridge.connected && Date.now() < closedAt) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(bridge.connected, false);
    assert.equal(connects, 1);
  } finally {
    silence(bridge);
    bridge.stop();
    delete process.env.PI_REMOTE_ATTACH_FILE;
    delete process.env.PI_REMOTE_DEVICE_ID;
  }
});

test("redactDeep masks accessKey / signingKey / passphrase without touching numeric limits", () => {
  const out = ext.redactDeep({
    accessKey: "ak-1",
    accessKeyId: "akid-2",
    signingKey: "sk-3",
    passphrase: "pp-4",
    maxTokens: 100,
    keepRecentTokens: 5,
    nested: { apiKey: "k", reserveTokens: 7 },
  });
  assert.equal(out.accessKey, "***");
  assert.equal(out.accessKeyId, "***");
  assert.equal(out.signingKey, "***");
  assert.equal(out.passphrase, "***");
  assert.equal(out.maxTokens, 100);
  assert.equal(out.keepRecentTokens, 5);
  assert.equal(out.nested.apiKey, "***");
  assert.equal(out.nested.reserveTokens, 7);
});

test("bashCwdAllowed permits only session cwd / registered projects (and subdirectories)", () => {
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  process.env.PI_REMOTE_PROJECTS = "D:\\work\\other";
  const bridge = new ext.Bridge();
  bridge.platform = "win32";
  bridge.cwd = "D:\\work\\app";
  silence(bridge);
  assert.equal(bridge.bashCwdAllowed("D:\\work\\app"), true);
  assert.equal(bridge.bashCwdAllowed("d:/work/app/"), true, "case and trailing slash ignored");
  assert.equal(bridge.bashCwdAllowed("D:\\work\\app\\src"), true, "subdirectory allowed");
  assert.equal(bridge.bashCwdAllowed("D:\\work\\other"), true);
  assert.equal(bridge.bashCwdAllowed("D:\\work\\elsewhere"), false);
  assert.equal(bridge.bashCwdAllowed("D:\\work\\application"), false, "same-prefix sibling is not a subdirectory");
  assert.equal(bridge.bashCwdAllowed(""), false);

  process.env.PI_REMOTE_PROJECTS = "/srv/Other";
  bridge.platform = "linux";
  bridge.cwd = "/srv/App";
  assert.equal(bridge.bashCwdAllowed("/srv/App/src"), true);
  assert.equal(bridge.bashCwdAllowed("/srv/app"), false, "Linux is case-sensitive");
  assert.equal(bridge.bashCwdAllowed("/srv/Other/"), true);
  bridge.platform = "darwin";
  assert.equal(bridge.bashCwdAllowed("/srv/app/src"), true, "macOS is case-insensitive");
  delete process.env.PI_REMOTE_PROJECTS;
});

test("bashCwdAllowed compares real paths on POSIX so outward symlinks cannot escape", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-bashcwd-")));
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(project, "escape"));
  fs.symlinkSync(project, path.join(root, "alias"));
  delete process.env.PI_REMOTE_PROJECTS;
  const bridge = new ext.Bridge();
  bridge.cwd = project;
  silence(bridge);
  assert.equal(bridge.bashCwdAllowed(path.join(project, "escape")), false, "symlink points outside project");
  assert.equal(bridge.bashCwdAllowed(path.join(root, "alias")), true, "symlink resolves back into project");
  assert.equal(bridge.bashCwdAllowed(project), true);
});

test("jailSessionPath accepts drive-letter/case variation and rejects out-of-bounds paths", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-jail-")));
  const file = path.join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "abc", cwd: dir }) + "\n", "utf8");
  const bridge = new ext.Bridge();
  bridge.ctx = { cwd: dir, sessionManager: { getSessionDir: () => dir } };
  assert.equal(bridge.jailSessionPath(file), file);
  if (process.platform === "win32") {
    const lower = file.charAt(0).toLowerCase() + file.slice(1);
    assert.equal(bridge.jailSessionPath(lower), lower, "lowercase drive letter resolves to same path");
  }
  assert.throws(() => bridge.jailSessionPath(path.join(fs.realpathSync.native(os.tmpdir()), "nope.jsonl")), /out of bounds|not found/);
});

/** Fake global WebSocket that records outgoing frames and fires onopen on next microtask */
function fakeSocketClass(sockets) {
  return class {
    constructor() {
      this.sent = [];
      this.closed = 0;
      this.bufferedAmount = 0;
      sockets.push(this);
      queueMicrotask(() => {
        if (typeof this.onopen === "function") this.onopen();
      });
    }
    send(s) {
      this.sent.push(JSON.parse(s));
    }
    close() {
      this.closed += 1;
    }
    deliver(obj) {
      if (typeof this.onmessage === "function") this.onmessage({ data: JSON.stringify(obj) });
    }
  };
}

async function livenessBridge(sockets) {
  const bridge = new ext.Bridge();
  bridge.gateOpen = () => true;
  bridge.connect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const ws = sockets[sockets.length - 1];
  ws.deliver(authenticated({ proto: 5, caps: ["sync.v3", "room.label"] }));
  return { bridge, ws };
}

test("extension liveness: timer delayed >30s implies sleep wake, drops old socket and reconnects immediately", async () => {
  const origWS = globalThis.WebSocket;
  const realNow = Date.now;
  const sockets = [];
  let now = realNow.call(Date);
  globalThis.WebSocket = fakeSocketClass(sockets);
  Date.now = () => now;
  const { bridge, ws } = await livenessBridge(sockets);
  try {
    bridge.lastTick = now;
    now += 10_000;
    assert.equal(bridge.checkLiveness(), "ok");
    now += 45_000;
    assert.equal(bridge.checkLiveness(), "wake");
    assert.equal(ws.closed, 1, "old connection closed");
    assert.equal(ws.onmessage, null, "detaches old socket callbacks so late frames/close are ignored");
    assert.equal(ws.onclose, null);
    assert.equal(sockets.length, 2, "reconnects immediately without waiting for backoff");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(bridge.ws, sockets[1]);
    assert.equal(bridge.connected, true);
    assert.equal(sockets[1].sent[0].type, "auth");
  } finally {
    Date.now = realNow;
    globalThis.WebSocket = origWS;
    silence(bridge);
    bridge.stop();
  }
});

test("extension liveness: sends sync probe after 60s idle, reconnects if no reply in 20s; skips when unconfirmed/busy", async () => {
  const origWS = globalThis.WebSocket;
  const realNow = Date.now;
  const sockets = [];
  let now = realNow.call(Date);
  globalThis.WebSocket = fakeSocketClass(sockets);
  Date.now = () => now;
  const { bridge, ws } = await livenessBridge(sockets);
  const tick = (ms) => {
    now += ms;
    return bridge.checkLiveness();
  };
  try {
    bridge.lastTick = now;
    bridge.roomId = "r1";
    for (let i = 0; i < 7; i++) assert.equal(tick(10_000), "ok", "must not probe before relay confirms room ownership");

    ws.deliver({ type: "room_registered", room: "r1", msgCount: 0 });
    assert.equal(bridge.confirmedRoom, "r1");
    bridge.busy = true;
    for (let i = 0; i < 7; i++) assert.equal(tick(10_000), "ok", "must not probe while busy");
    bridge.busy = false;
    assert.equal(tick(10_000), "probe", "probes once idle past 60s since last relay frame");
    assert.deepEqual(ws.sent[ws.sent.length - 1], { type: "sync", room: "r1" });
    assert.equal(tick(10_000), "probing");
    ws.deliver({ type: "room_registered", room: "r1", msgCount: 0 });
    assert.equal(tick(10_000), "ok", "reply confirms connection is alive");

    for (let i = 0; i < 4; i++) assert.equal(tick(10_000), "ok");
    assert.equal(tick(10_000), "probe", "probes again after another 60s idle");
    assert.equal(tick(10_000), "probing");
    assert.equal(tick(10_000), "dead");
    assert.equal(ws.closed, 1);
    assert.equal(sockets.length, 2, "reconnects immediately once declared dead");
    assert.equal(bridge.confirmedRoom, null, "new connection must re-confirm room");
  } finally {
    Date.now = realNow;
    globalThis.WebSocket = origWS;
    silence(bridge);
    bridge.stop();
  }
});

test("a v4 or incomplete relay cannot receive room data after an apparent auth success", () => {
  for (const reply of [
    { proto: 4 }, { proto: undefined }, { boot: undefined }, { boot: "invalid" }, { accountId: "wrong" },
    { caps: undefined }, { ok: "true" },
  ]) {
    const bridge = new ext.Bridge();
    const sent = [];
    bridge.ws = fakeWs(sent);
    bridge.roomId = "r1";
    bridge.connected = true;
    bridge.handle(authenticated(reply));
    assert.equal(bridge.authed, false);
    assert.equal(bridge.authFailed, true);
    assert.deepEqual(sent, []);
    silence(bridge);
  }
});

test("backoff resets only after auth succeeds: onopen and gate poll leave it intact; early close doubles", async () => {
  const origWS = globalThis.WebSocket;
  const origAttach = process.env.PI_REMOTE_ATTACH_FILE;
  const sockets = [];
  globalThis.WebSocket = fakeSocketClass(sockets);
  process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-backoff-missing-${process.pid}.json`);
  const bridge = new ext.Bridge();
  bridge.gateOpen = () => true;
  try {
    bridge.backoff = 16000;
    bridge.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sockets.length, 1);
    assert.equal(bridge.backoff, 16000, "onopen is not authenticated yet; must not reset backoff");
    assert.equal(bridge.connected, true);

    // Peer closes right after handshake without returning auth_result
    assert.equal(typeof sockets[0].onclose, "function");
    sockets[0].onclose();
    assert.equal(bridge.connected, false);
    assert.equal(bridge.backoff, 20000, "doubles from 16s to 20s cap instead of resetting to 1s");
    const timer = bridge.reconnectTimer;
    assert.ok(timer, "reconnect timer scheduled");

    // 5s gate poll must not clear or reset pending backoff
    bridge.evaluateGate("expiry");
    assert.equal(bridge.reconnectTimer, timer);
    assert.equal(bridge.backoff, 20000);

    // Resets only after auth_result ok
    clearTimeout(bridge.reconnectTimer);
    bridge.reconnectTimer = null;
    bridge.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sockets.length, 2);
    sockets[1].deliver(authenticated({ proto: 5, caps: ["sync.v3"] }));
    assert.equal(bridge.backoff, 1000);
    assert.equal(bridge.authed, true);
  } finally {
    globalThis.WebSocket = origWS;
    if (origAttach === undefined) delete process.env.PI_REMOTE_ATTACH_FILE;
    else process.env.PI_REMOTE_ATTACH_FILE = origAttach;
    silence(bridge);
    bridge.stop();
  }
});

test("clock change: Pi's in-flight probe has a bounded lifetime after a backward clock correction", async () => {
  const origWS = globalThis.WebSocket;
  const realNow = Date.now;
  const sockets = [];
  let now = realNow();
  globalThis.WebSocket = fakeSocketClass(sockets);
  Date.now = () => now;
  const { bridge, ws } = await livenessBridge(sockets);
  try {
    bridge.roomId = "r1";
    ws.deliver({ type: "room_registered", room: "r1", msgCount: 0 });
    bridge.lastTick = now;
    bridge.lastInbound = now - 65000;
    assert.equal(bridge.checkLiveness(), "probe");
    now -= 3600000;
    assert.equal(bridge.checkLiveness(), "probing");
    now += 10000;
    assert.equal(bridge.checkLiveness(), "probing");
    now += 10000;
    assert.equal(bridge.checkLiveness(), "dead");
    assert.equal(ws.closed, 1);
    assert.equal(sockets.length, 2);
  } finally {
    Date.now = realNow;
    globalThis.WebSocket = origWS;
    silence(bridge);
    bridge.stop();
  }
});

test("model selections, branch changes and renames wake the sole catalog writer", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  process.env.PI_REMOTE_DEVICE_ID = "desktop";
  const bridge = new ext.Bridge(), sent = [];
  t.after(() => { silence(bridge); delete process.env.PI_REMOTE_DEVICE_ID; });
  bridge.ws = fakeWs(sent);
  bridge.connected = bridge.authed = true;
  bridge.roomId = "room";
  const events = [
    { type: "model_select", model: { id: "picked", provider: "fixture" } },
    { type: "thinking_level_select", level: "low" },
    { type: "session_tree" },
    { type: "session_info_changed", name: "Edited" },
  ];
  for (const event of events) {
    sent.length = 0;
    bridge.forward(event);
    t.mock.timers.tick(50);
    assert.deepEqual(sent.filter(f => f.type === "session_changed"),
      [{ type: "session_changed", deviceId: "desktop", sessionId: "room" }], event.type);
    assert.ok(!sent.some(f => f.type === "session_manifest"));
  }
});

function liveCatalog(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  process.env.PI_REMOTE_DEVICE_ID = "desktop";
  const bridge = new ext.Bridge(), sent = [];
  t.after(() => { silence(bridge); delete process.env.PI_REMOTE_DEVICE_ID; });
  const context = id => {
    let seq = 0;
    return {
      cwd: "/tmp/demo", append() { seq++; },
      sessionManager: {
        getSessionId: () => id, getSessionFile: () => "/tmp/demo/" + id + ".jsonl",
        getLeafId: () => seq ? "m" + seq : null, getBranch: () => [],
      },
    };
  };
  bridge.ws = fakeWs(sent);
  bridge.connected = bridge.authed = true;
  bridge.roomId = "live";
  bridge.ctx = context(bridge.roomId);
  const hints = () => sent.filter(frame => frame.type === "session_changed");
  const end = (role, write = true) => {
    bridge.forward({ type: "message_end", message: { role, timestamp: Date.now(), content: "local message" } });
    // Pi 1.10 broadcasts the hook before appending the new entry.
    if (write) bridge.ctx.append();
  };
  return { bridge, sent, hints, end, context, tick: ms => t.mock.timers.tick(ms) };
}

test("a slow first response makes the persisted question discoverable without waiting for the reply", t => {
  const { bridge, hints, end, tick } = liveCatalog(t);
  end("user");
  tick(249);
  assert.equal(hints().length, 0);
  tick(1);
  assert.deepEqual(hints(), [{ type: "session_changed", deviceId: "desktop", sessionId: "live" }]);
  end("assistant");
  bridge.sessionChanged(); // agent_settled
  tick(40);
  assert.equal(hints().length, 2);
  tick(10000);
  assert.equal(hints().length, 2);
});

test("a late first append waits for Pi to advance without polling or announcing an empty file", t => {
  const { bridge, hints, end, tick } = liveCatalog(t);
  bridge.sessionChanged(); // registration is still pending
  end("user", false);
  tick(5000);
  assert.deepEqual(hints(), []);
  assert.equal(bridge.sessionChange.waiting, true);
  bridge.ctx.append();
  bridge.forward({ type: "context", messages: [] });
  tick(40);
  assert.equal(hints().length, 1);
  assert.equal(bridge.sessionChange, null);
});

test("quick turns use one hint and a sustained sequence of tool rounds stays bounded", t => {
  const { bridge, hints, end, tick } = liveCatalog(t);
  end("user");
  end("assistant");
  bridge.sessionChanged();
  tick(40);
  assert.equal(hints().length, 1);
  for (let i = 0; i < 160; i++) {
    end("assistant");
    end("toolResult");
    tick(50);
  }
  assert.equal(hints().length, 3, "two intermediate hints cover eight seconds of tool activity");
  bridge.sessionChanged();
  tick(40);
  assert.equal(hints().length, 4);
  tick(10000);
  assert.equal(hints().length, 4);
});

test("switching rooms flushes only the pending write before binding and never reuses a stale callback", t => {
  const { bridge, sent, hints, context, end, tick } = liveCatalog(t);
  const prior = bridge.ctx;
  end("user");
  const next = context("other");
  bridge.bindSession(next);
  const first = sent.findIndex(frame => frame.type === "session_changed" && frame.sessionId === "live");
  assert.ok(first >= 0 && first < sent.findIndex(frame => frame.type === "room_register" && frame.room.id === "other"));
  tick(50);
  assert.deepEqual(hints().map(f => f.sessionId), ["live", "other"]);
  bridge.ctx = prior;
  bridge.sessionChanged(false, "assistant");
  tick(5000);
  assert.equal(hints().length, 2);
  bridge.ctx = next;
  end("user");
  const again = [];
  bridge.ws = fakeWs(again);
  tick(5000);
  assert.equal(hints().length, 2);
  assert.deepEqual(again.filter(f => f.type === "session_changed"), []);
});

test("the most recent append in a burst can finish late and in-memory sessions need no disk hint", t => {
  const { bridge, hints, end, tick } = liveCatalog(t);
  end("assistant");
  tick(50);
  end("user", false);
  tick(500);
  assert.deepEqual(hints(), []);
  bridge.ctx.append();
  bridge.forward({ type: "context", messages: [] });
  tick(40);
  assert.equal(hints().length, 1);
  bridge.ctx.sessionManager.getSessionFile = () => undefined;
  end("user");
  tick(5000);
  assert.equal(hints().length, 1);
});
