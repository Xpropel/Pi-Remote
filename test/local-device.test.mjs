// Extension attach-window gating, room_register device fields, session_manifest, and resend_snapshot.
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
  for (const key of ["syncTimer", "manifestTimer", "probeTimer", "reconnectTimer", "coalesceTimer"]) {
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

test("fork lineage (R3-3): normalizeSessionEntry forwards parentSession from both fields and manifest carries it", () => {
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
  // Manifest frame rows carry parentSession
  const frame = ext.buildSessionManifest({
    deviceId: "dev-1",
    sessions: [
      { id: "kid", path: "/tmp/x/kid.jsonl", cwd: "/w", parentSession: "/s/parent.jsonl", updatedAt: 2, messageCount: 1 },
      { id: "solo", path: "/tmp/x/s.jsonl", cwd: "/w", updatedAt: 1, messageCount: 1 },
    ],
    activeId: "",
    full: true,
    now: 3,
  });
  assert.equal(frame.sessions.find((s) => s.id === "kid").parentSession, "/s/parent.jsonl");
  assert.equal(frame.sessions.find((s) => s.id === "solo").parentSession, null);
});

test("buildSessionManifest: sorts full list by updatedAt desc, truncates above 200, marks only activeId", () => {
  const sessions = Array.from({ length: 201 }, (_, i) => ({
    id: "s" + i,
    path: "C:/s/" + i + ".jsonl",
    name: i === 200 ? "Current" : null,
    cwd: "D:/work/app",
    firstMessage: "hello",
    messageCount: i,
    sizeBytes: 8,
    createdAt: 1,
    updatedAt: i + 1,
  }));
  const frame = ext.buildSessionManifest({
    accountId: "",
    deviceId: "dev-1",
    sessions,
    activeId: "s200",
    full: true,
    removed: ["gone"],
    now: 50,
    maxBatch: ext.MAX_MANIFEST_BATCH,
  });
  assert.equal(frame.accountId, "admin");
  assert.equal(frame.deviceId, "dev-1");
  assert.equal(frame.full, true);
  assert.equal(frame.updatedAt, 50);
  assert.equal(frame.truncated, true);
  assert.equal(frame.sessions.length, 200);
  assert.equal(frame.sessions[0].id, "s200");
  assert.equal(frame.sessions[0].active, true);
  assert.equal(frame.sessions[1].active, false);
  assert.equal(frame.sessions[199].id, "s1");
  assert.deepEqual(frame.removed, ["gone"]);
  const body = "body ".repeat(200);
  const preview = ext.buildSessionManifest({
    deviceId: "dev-1",
    sessions: [{ id: "s", firstMessage: body, updatedAt: 2, messageCount: 9 }],
    activeId: "s",
    full: true,
    now: 3,
  });
  assert.equal(preview.sessions[0].firstMessage.length, 200);
  assert.equal(preview.sessions[0].firstMessage, body.slice(0, 200));
  assert.equal(JSON.stringify(preview).includes(body), false);
  const exact = ext.buildSessionManifest({
    deviceId: "dev-1",
    sessions: sessions.slice(1),
    activeId: "s200",
    full: true,
    now: 1,
  });
  assert.equal(exact.truncated, undefined);
  assert.equal(exact.sessions.length, 200);
});

test("sessionId reads from file header and falls back to trailing underscore segment of filename", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sid-"));
  const file = path.join(dir, "2026-01-01T00-00-00-000Z_01a11921-ca94-71eb-acbb-d943e7096fd1.jsonl");
  fs.writeFileSync(file, '{"type":"session","id":"01a11921-ca94-71eb-acbb-d943e7096fd1","cwd":"D:\\\\work"}\n{"type":"message"}\n', "utf8");
  assert.equal(ext.sessionIdFromFile(file), "01a11921-ca94-71eb-acbb-d943e7096fd1");
  assert.equal(ext.sessionIdFromPath(file), "01a11921-ca94-71eb-acbb-d943e7096fd1");
  assert.equal(ext.sessionIdFromPath("C:/sessions/plain.jsonl"), "plain");
});

test("room_register carries account/device; first bind sends full manifest and switching sends delta", async () => {
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  delete process.env.PI_REMOTE_ACCOUNT;
  delete process.env.PI_REMOTE_DEVICE_NAME;
  delete process.env.PI_REMOTE_PROJECTS;
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.platform = "win32";
  bridge.connected = true;
  bridge.authed = true; // sends are gated on auth_result ok; simulate an authenticated connection
  bridge.ws = fakeWs(sent);
  bridge.sessionLister = async () => [
    { id: "B", path: "C:/B.jsonl", name: "Old name", firstMessage: "a", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-02T00:00:00.000Z", messageCount: 2, size: 11, deleted: false },
    { id: "C", path: "C:/C.jsonl", name: "New", firstMessage: "b", created: "2026-01-01T00:00:00.000Z", modified: "2026-01-03T00:00:00.000Z", messageCount: 5, sizeBytes: 22 },
    { id: "gone", path: "C:/gone.jsonl", modified: Date.now(), deleted: true, messageCount: 1 },
  ];
  try {
    bridge.bindSession({
      cwd: "D:\\work\\app",
      sessionManager: {
        sessionId: "B",
        cwd: "D:\\work\\app",
        getSessionName() {
          return "List name";
        },
        getBranch() {
          return [];
        },
      },
    });
    silence(bridge);
    await bridge.flushManifest();
    const reg = sent.find((frame) => frame.type === "room_register");
    assert.equal(reg.room.accountId, "admin");
    assert.equal(reg.room.deviceId, "dev-1");
    assert.equal(reg.room.deviceName, "Windows");
    assert.equal(reg.room.platform, "windows");
    assert.equal(reg.room.id, "B");
    const full = sent.find((frame) => frame.type === "session_manifest");
    assert.equal(full.full, true);
    assert.equal(full.accountId, "admin");
    assert.equal(full.deviceId, "dev-1");
    assert.deepEqual(full.sessions.map((row) => row.id), ["C", "B"]);
    assert.equal(full.sessions.find((row) => row.id === "B").active, true);
    assert.equal(full.sessions.find((row) => row.id === "B").name, "List name");
    assert.equal(full.sessions.find((row) => row.id === "C").active, false);
    assert.equal(full.sessions.find((row) => row.id === "B").messageCount, 2);
    assert.equal(full.sessions.find((row) => row.id === "B").sizeBytes, 11);
    assert.equal(full.sessions.find((row) => row.id === "B").createdAt, Date.parse("2026-01-01T00:00:00.000Z"));
    assert.equal(full.sessions.some((row) => row.id === "gone"), false);

    sent.length = 0;
    bridge.bindSession({
      cwd: "D:\\work\\app",
      sessionManager: {
        sessionId: "C",
        cwd: "D:\\work\\app",
        getSessionName() {
          return "New";
        },
        getBranch() {
          return [];
        },
      },
    });
    silence(bridge);
    await bridge.flushManifest();
    const delta = sent.find((frame) => frame.type === "session_manifest");
    assert.equal(delta.full, false);
    assert.equal(delta.sessions.find((row) => row.id === "C").active, true);
    assert.equal(delta.sessions.find((row) => row.id === "B").active, false);
    assert.ok(delta.sessions.find((row) => row.id === "C").updatedAt >= Date.parse("2026-01-03T00:00:00.000Z"));
    assert.ok(delta.sessions.find((row) => row.id === "B").updatedAt >= Date.parse("2026-01-02T00:00:00.000Z"));
  } finally {
    silence(bridge);
    delete process.env.PI_REMOTE_DEVICE_ID;
  }
});

test("delete emits tombstone; agent_settled throttles activity manifest for 60s", async () => {
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  const sent = [];
  const bridge = new ext.Bridge();
  bridge.connected = true;
  bridge.authed = true;
  bridge.roomId = "live";
  bridge.cwd = "D:\\work\\app";
  bridge.ws = fakeWs(sent);
  bridge.sessionLister = async () => [];
  bridge.manifestArmed = true;
  try {
    bridge.enqueueManifest({ removed: ["dead-session"] });
    silence(bridge);
    await bridge.flushManifest();
    const tomb = sent.find((frame) => frame.type === "session_manifest");
    assert.equal(tomb.full, false);
    assert.deepEqual(tomb.removed, ["dead-session"]);

    sent.length = 0;
    bridge.noteManifestActivity();
    assert.equal(bridge.pendingManifest.activity, true);
    const stamped = bridge.lastActivityManifestAt;
    bridge.noteManifestActivity();
    assert.equal(bridge.lastActivityManifestAt, stamped);
    silence(bridge);
    bridge.lastActivityManifestAt = Date.now() - ext.MANIFEST_THROTTLE_MS - 5;
    bridge.noteManifestActivity();
    assert.ok(bridge.lastActivityManifestAt >= Date.now() - 1000);
    assert.equal(bridge.pendingManifest.activity, true);
  } finally {
    silence(bridge);
    delete process.env.PI_REMOTE_DEVICE_ID;
  }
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
    fs.writeFileSync(file, JSON.stringify({ deviceId: "dev-1", accountId: "admin", expiresAt }));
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
    fs.writeFileSync(file, JSON.stringify({ deviceId: "dev-1", accountId: "admin", expiresAt: Date.now() + 60_000 }));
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

test("buildSessionManifest preserves active session even when older than top 200", () => {
  const sessions = Array.from({ length: 201 }, (_, i) => ({
    id: "s" + i,
    cwd: "D:/work/app",
    messageCount: i,
    sizeBytes: 8,
    createdAt: 1,
    updatedAt: i + 1,
  }));
  // s0 is oldest (updatedAt=1) and would normally be truncated past 200; activeId must retain it
  const frame = ext.buildSessionManifest({
    deviceId: "dev-1",
    sessions,
    activeId: "s0",
    full: true,
    now: 50,
    maxBatch: ext.MAX_MANIFEST_BATCH,
  });
  assert.equal(frame.truncated, true);
  assert.equal(frame.sessions.length, 200);
  assert.equal(frame.sessions.filter((row) => row.id === "s0").length, 1, "active session must not be truncated");
  assert.equal(frame.sessions.find((row) => row.id === "s0").active, true);
  assert.equal(frame.sessions[0].id, "s200", "descending order preserved");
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

test("syntheticSession returns null for unknown inactive sessions and builds row for active session", () => {
  process.env.PI_REMOTE_DEVICE_ID = "dev-1";
  delete process.env.PI_REMOTE_PROJECTS;
  const bridge = new ext.Bridge();
  bridge.roomId = "live";
  bridge.cwd = "D:\\work\\app";
  bridge.sessionName = "Current";
  bridge.ctx = { sessionManager: { getSessionFile: () => "D:\\work\\live.jsonl", getBranch: () => [] } };
  silence(bridge);
  assert.equal(bridge.syntheticSession("unknown"), null, "must not fabricate messageCount:0 row for missing/deleted session");
  const live = bridge.syntheticSession("live");
  assert.equal(live.id, "live");
  assert.equal(live.name, "Current");
  assert.equal(live.path, "D:/work/live.jsonl");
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-jail-"));
  const file = path.join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl");
  fs.writeFileSync(file, "{}\n", "utf8");
  const bridge = new ext.Bridge();
  bridge.ctx = { sessionManager: { getSessionDir: () => dir } };
  assert.equal(bridge.jailSessionPath(file), file);
  if (process.platform === "win32") {
    const lower = file.charAt(0).toLowerCase() + file.slice(1);
    assert.equal(bridge.jailSessionPath(lower), lower, "lowercase drive letter resolves to same path");
  }
  assert.throws(() => bridge.jailSessionPath(path.join(os.tmpdir(), "nope.jsonl")), /out of bounds|not found/);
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
  ws.deliver({ type: "auth_result", ok: true, proto: 4, caps: ["sync.v3", "room.label"] });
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

test("extension liveness: idle when disconnected; legacy relay without sync.v3 only runs wake check", async () => {
  const origWS = globalThis.WebSocket;
  const realNow = Date.now;
  const sockets = [];
  let now = realNow.call(Date);
  globalThis.WebSocket = fakeSocketClass(sockets);
  Date.now = () => now;
  const bridge = new ext.Bridge();
  try {
    bridge.lastTick = now;
    now += 120_000;
    assert.equal(bridge.checkLiveness(), "idle", "no active connection");
    bridge.gateOpen = () => true;
    bridge.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ws = sockets[0];
    ws.deliver({ type: "auth_result", ok: true });
    bridge.roomId = "r1";
    bridge.confirmedRoom = "r1";
    bridge.lastTick = now;
    for (let i = 0; i < 12; i++) {
      now += 10_000;
      assert.equal(bridge.checkLiveness(), "ok", "legacy relay without sync.v3 must not send sync");
    }
    assert.equal(ws.sent.some((f) => f.type === "sync"), false);
  } finally {
    Date.now = realNow;
    globalThis.WebSocket = origWS;
    silence(bridge);
    bridge.stop();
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
    sockets[1].deliver({ type: "auth_result", ok: true, proto: 4, caps: ["sync.v3"] });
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

test("a live activity update uses Pi entries and bounds retained history to delivered rows", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "local-manifest-"));
  const env = { PI_REMOTE_DEVICE_ID: "manifest-device", PI_CODING_AGENT_DIR: home };
  const bridge = new ext.Bridge();
  for (const [key, value] of Object.entries(env)) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved == null) delete process.env[key]; else process.env[key] = saved; });
  }
  t.after(() => { silence(bridge); fs.rmSync(home, { recursive: true, force: true }); });
  bridge.connected = bridge.authed = true;
  const sent = [];
  bridge.ws = fakeWs(sent);
  bridge.cwd = home;
  bridge.roomId = "live";
  let reads = 0;
  bridge.collectSessions = async () => {
    reads++;
    return Array.from({ length: 800 }, (_, i) => ({ id: i ? "closed-" + i : "live", cwd: home, updatedAt: i + 1, messageCount: 1 }));
  };
  const flush = change => {
    bridge.enqueueManifest(change);
    silence(bridge);
    return bridge.flushManifest();
  };
  await flush({ full: true });
  assert.equal(bridge.indexCache.size, 200);
  assert.equal(bridge.sentStamp.size, 200);
  assert.ok(bridge.indexCache.has("live"), "retain active session outside the most recent page");
  bridge.ctx = { sessionManager: {
    getHeader: () => ({ type: "session", id: "live", cwd: home }),
    getEntries: () => [
      { type: "message", message: { role: "user", content: "First question" } },
      { type: "model_change", modelId: "test" },
      { type: "message", message: { role: "assistant", content: "Answer" } },
    ],
  } };
  await flush({ ids: ["live"], activity: true });
  const live = sent.at(-1).sessions[0];
  assert.equal(live.messageCount, 2);
  assert.equal(live.firstMessage, "First question");
  await flush({ removed: ["closed-799"] });
  assert.equal(bridge.indexCache.has("closed-799"), false);
  assert.equal(bridge.sentStamp.has("closed-799"), false);
  assert.equal(reads, 1);
});

test("a pending full list cannot reverse a later deletion or rename", async t => {
  const saved = process.env.PI_REMOTE_DEVICE_ID;
  process.env.PI_REMOTE_DEVICE_ID = "manifest-owner";
  t.after(() => { if (saved == null) delete process.env.PI_REMOTE_DEVICE_ID; else process.env.PI_REMOTE_DEVICE_ID = saved; });
  const bridge = new ext.Bridge(), sent = [];
  bridge.connected = bridge.authed = true;
  bridge.ws = fakeWs(sent);
  bridge.roomId = "current";
  const stale = ["gone", "updated"].map(id => ({ id, name: "old name", path: "", cwd: "/project" }));
  let release;
  bridge.collectSessions = () => new Promise(done => { release = done; });
  bridge.enqueueManifest({ full: true });
  silence(bridge);
  const first = bridge.flushManifest();
  bridge.enqueueManifest({ ids: ["updated"], rows: [{ ...stale[1], name: "new name" }], removed: ["gone"] });
  silence(bridge);
  const second = bridge.flushManifest();
  release(stale);
  await Promise.all([first, second]);
  assert.deepEqual(sent.flatMap(frame => frame.sessions.map(r => r.name)), ["new name"]);
  assert.deepEqual(sent.flatMap(frame => frame.removed || []), ["gone"]);
  assert.equal(bridge.indexCache.has("gone"), false);
  assert.equal(bridge.indexCache.get("updated").name, "new name");
});

test("negotiated manifest uploads cover older sessions, keep previews sealed and fence the final repair receipt", async t => {
  const saved = process.env.PI_REMOTE_DEVICE_ID;
  process.env.PI_REMOTE_DEVICE_ID = "batch-owner";
  t.after(() => { if (saved == null) delete process.env.PI_REMOTE_DEVICE_ID; else process.env.PI_REMOTE_DEVICE_ID = saved; });
  const bridge = new ext.Bridge(), sent = [];
  t.after(() => silence(bridge));
  bridge.connected = bridge.authed = true;
  bridge.ws = fakeWs(sent);
  bridge.roomId = "entry-0";
  bridge.collectSessions = async () => Array.from({ length: 803 }, (_, i) => ({
    id: "entry-" + i, path: "/work/" + i + ".jsonl", cwd: "/work",
    firstMessage: "sealed text 你好 " + i, updatedAt: i + 1000, messageCount: i,
  }));
  const key = Buffer.alloc(32, 41);
  bridge.contentReady = () => true;
  bridge.accountAck = () => key;
  const resyncId = "ac".repeat(16);
  const publish = () => {
    bridge.enqueueManifest({ full: true, resyncId });
    silence(bridge);
    return bridge.flushManifest();
  };
  bridge.applyRelayCaps({ caps: ["session.batch", "session.resync"], manifestBatch: { pageBytes: 32 * 1024 } });
  await publish();
  const all = sent.flatMap(frame => frame.sessions);
  assert.equal(all.length, 803);
  assert.equal(new Set(all.map(row => row.id)).size, 803);
  assert.ok(sent.length > 4);
  assert.ok(sent.every(frame => frame.full && frame.truncated && frame.sessions.length <= ext.MAX_MANIFEST_BATCH));
  assert.ok(sent.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 32 * 1024));
  assert.equal(sent.at(-1).resyncId, resyncId);
  assert.equal(sent.filter(frame => frame.resyncId).length, 1);
  assert.equal(bridge.indexCache.size, 200);
  assert.equal(bridge.sentStamp.size, 200);
  assert.ok(bridge.indexCache.has("entry-0"));
  for (const row of all) {
    assert.equal(row.firstMessage, null);
    assert.equal(ext.decryptAckText(key, row.firstMessageEnc), "sealed text 你好 " + row.id.slice(6));
  }
  assert.ok(!JSON.stringify(sent).includes("sealed text"));
  sent.length = 0;
  const replacement = [];
  bridge.ws = { ...fakeWs(sent), send(raw) {
    sent.push(JSON.parse(raw));
    bridge.ws = fakeWs(replacement);
  } };
  await publish();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].resyncId, undefined);
  assert.deepEqual(replacement, []);
  bridge.applyRelayCaps({ caps: ["session.resync"] });
  await publish();
  assert.equal(replacement.length, 1);
  assert.equal(replacement[0].sessions.length, 200);
  assert.ok(replacement[0].sessions.some(row => row.id === "entry-0"));
});
