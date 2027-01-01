"use strict";
const { issuePairing, revokeRegistration } = require("./helpers/device-admin.cjs");
const { publisher } = require("./helpers/catalog.cjs");
const { observeRoster, rosterQuery } = require("./helpers/observe-roster.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const crypto = require("node:crypto");
const { startRelay, loadConfig, commandTimeoutMs, normalizePlatform, normPath, cwdAllowed, cleanProjects, requestSource } = require("../relay/server.js");
const { buildDeviceList, deviceCounts, UNREGISTERED_DEVICE } = require("../relay/devices.js");
const { safeKey, AccountIndex } = require("../relay/index.js");
const PROTOCOL = require("../relay/protocol.json");

const DEV = "dev-1";
const ROOM = "sess-a";
// Pairing/revocation now requires a separate admin token; keep test fixture distinct from viewer token.
const ADMIN_TOKEN = "test-admin-token-8b1f4c";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-dev-"));
}

function boot(extra = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: "lt",
    viewerToken: "vt",
    adminToken: ADMIN_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: false,
    ...extra,
  });
}

function client(port, opts) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, opts);
  const frames = [];
  const waiters = [];
  const observe = observeRoster()
  ws.on("message", (data) => {
    const msg = observe(JSON.parse(data.toString()));
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      Object.defineProperty(msg, "__taken", { value: true, writable: true });
      const idx = waiters.indexOf(w);
      if (idx >= 0) waiters.splice(idx, 1);
      w.settled = true;
      clearTimeout(w.timer);
      w.resolve(msg);
      break;
    }
  });
  ws.on("error", () => {});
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
        Object.defineProperty(hit, "__taken", { value: true, writable: true });
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          settled: false,
          timer: setTimeout(() => {
            if (w.settled) return;
            const idx = waiters.indexOf(w);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type + (f.command ? ":" + f.command : "")).join(",")}`));
          }, ms),
        };
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() {
      ws.terminate();
    },
  };
  return api;
}

async function authedLocal(relay) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", proto: 5, role: "local", token: "lt" });
  const auth = await c.type("auth_result");
  assert.equal(auth.ok, true);
  c.auth = auth;
  c.next = predicate => c.wait(predicate);
  return c;
}

async function grantFor(v, deviceId) {
  const query = rosterQuery();
  v.send(query);
  const refresh = await v.type("roster", frame => frame.id === query.id);
  return refresh.devices.find(d => d.id === deviceId)?.accessRevision ?? "0".repeat(32);
}

async function sessions(v, id, deviceId) {
  const accessRevision = await grantFor(v, deviceId);
  v.send({ type: "query", op: "sessions.list", id, params: { deviceId, accessRevision } });
  const response = await v.type("result", frame => frame.id === id);
  assert.equal(response.op, "sessions.list");
  return response.ok ? response.data : response.error;
}

async function authedViewer(relay) {
  const v = client(relay.viewerPort);
  await v.opened;
  v.send({ type: "auth", proto: 5, role: "viewer", token: "vt" });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  return v;
}

function registerDevice(c, extra = {}) {
  c.send({
    type: "device_register",
    accountId: extra.accountId,
    device: {
      sessionAccess: "all",
      id: extra.id || DEV,
      name: extra.name || "Windows",
      requiresSealedContent: false,
      platform: extra.platform || "windows",
      projects: extra.projects || ["D:\\work"],
      windowExpiresAt: extra.windowExpiresAt || 1791437613000,
    },
  });
}

/** Web creates pairing code -> local exchanges it via initial pair frame for device token */
let pairSeq = 0;
async function pairDevice(relay, v, device = {}, deviceToken = "") {
  const id = "pc-" + ++pairSeq;
  v.send(issuePairing(relay, id, ADMIN_TOKEN));
  const ack = await v.type("result", (f) => f.id === id);
  assert.equal(ack.ok, true);
  const p = client(relay.localPort);
  await p.opened;
  const closed = new Promise((resolve) => p.ws.once("close", (code) => resolve(code)));
  const frame = { type: "pair", proto: 5, code: ack.data.code, device: { name: "Mac", platform: "macos", ...device } };
  if (deviceToken) frame.deviceToken = deviceToken;
  p.send(frame);
  const result = await p.type("pair_result");
  return { code: ack.data.code, expiresAt: ack.data.expiresAt, result, closed };
}

/** Log in to local channel with a device token */
async function tokenLocal(relay, deviceId, deviceToken) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", proto: 5, caps: ["device.token"], deviceId, deviceToken });
  const auth = await c.type("auth_result");
  return { c, auth };
}

test("pairing: web generates pairing code, local pair frame exchanges it for device token; single-use, hash-only storage", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const before = Date.now();
  const { code, expiresAt, result, closed } = await pairDevice(relay, v);
  assert.match(code, /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/, "8 chars XXXX-XXXX without 0/O/1/I");
  assert.ok(expiresAt >= before + PROTOCOL.limits.pairCodeTtlMs && expiresAt <= Date.now() + PROTOCOL.limits.pairCodeTtlMs);
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "admin");
  assert.match(result.deviceId, /^[0-9a-f-]{36}$/, "relay generates uuid when id is omitted");
  assert.equal(Buffer.from(result.deviceToken, "base64url").length, PROTOCOL.limits.deviceTokenBytes);
  assert.equal(await closed, 1000, "closes socket after replying pair_result");

  const text = fs.readFileSync(path.join(relay.cfg.accountsDir, safeKey("admin"), "device-tokens.jsonl"), "utf8");
  assert.equal(text.includes(result.deviceToken), false, "plaintext token must not touch disk");
  assert.ok(text.includes(crypto.createHash("sha256").update(result.deviceToken).digest("hex")));

  // Reusing the same code (lowercase, no dash) fails as already consumed
  const again = client(relay.localPort);
  t.after(() => again.close());
  await again.opened;
  again.send({ type: "pair", proto: 5, code: code.replace("-", "").toLowerCase(), device: { name: "Mac", platform: "macos" } });
  const reused = await again.type("pair_result");
  assert.equal(reused.ok, false);
  assert.equal(reused.code, "pair_invalid");

  // Enters roster immediately after pairing: paired=true, auth=null until connected
  v.send(rosterQuery());
  const list = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === result.deviceId));
  const row = list.devices.find((d) => d.id === result.deviceId);
  assert.equal(row.paired, true);
  assert.equal(row.auth, null);
  assert.equal(row.name, "Mac");
  assert.equal(row.platform, "macos");
});

test("device token auth: auth_result returns auth=token and deviceId; other ids return device_mismatch", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const { result } = await pairDevice(relay, v, { id: DEV, name: "Windows", platform: "windows" });
  assert.equal(result.deviceId, DEV, "preserves supplied id so existing roster and manifests are kept");

  const { c, auth } = await tokenLocal(relay, DEV, result.deviceToken);
  t.after(() => c.close());
  assert.equal(auth.ok, true);
  assert.equal(auth.auth, "token");
  assert.equal(auth.deviceId, DEV);

  registerDevice(c, { id: "dev-other" });
  assert.match((await c.type("error", (f) => f.code === "device_mismatch")).message, /device_register/);
  c.send({ type: "room_register", room: { id: ROOM, label: "A", cwd: "D:\\work", deviceId: "dev-other" } });
  await c.type("error", (f) => f.code === "device_mismatch" && /room_register/.test(f.message));
  c.send({ type: "session_manifest", deviceId: "dev-other", full: true, updatedAt: Date.now(), sessions: [] });
  await c.type("error", (f) => f.code === "device_mismatch" && /registered computer/.test(f.message));
  assert.equal(relay.devices.has("dev-other"), false, "spoofed registration frame is dropped");
  assert.equal(relay.rooms.peek(ROOM), null);

  registerDevice(c);
  const list = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online));
  const row = list.devices.find((d) => d.id === DEV);
  assert.equal(row.auth, "token");
  assert.equal(row.paired, true);
  assert.equal(row.windowExpiresAt, 1791437613000, "window expiry is broadcast so settings UI can show remaining time");
});

test("legacy shared token cannot impersonate a paired device even after revoking tokens", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const paired = (await pairDevice(relay, v, { id: DEV, name: "Mac", platform: "macos" })).result;
  assert.equal(paired.ok, true);

  const legacy = (() => {
    const c = client(relay.localPort);
    return c;
  })();
  await legacy.opened;
  legacy.send({ type: "auth", proto: 5, role: "local", token: "lt" });
  const auth = await legacy.type("auth_result");
  assert.equal(auth.auth, "shared");
  t.after(() => legacy.close());

  legacy.send({ type: "device_register", device: { sessionAccess: "all", id: DEV, name: "EVIL", platform: "linux", projects: ["/"] } });
  const regErr = await legacy.type("error", (f) => f.code === "device_mismatch");
  assert.match(regErr.message, /already paired/, "legacy token cannot replace a paired device");
  assert.equal(relay.devices.has(DEV), false, "rejected registration must not enter memory roster");

  legacy.send({ type: "room_register", room: { id: "evil-room", label: "EVIL", cwd: "/", deviceId: DEV } });
  await legacy.type("error", (f) => f.code === "device_mismatch" && /room_register/.test(f.message));
  assert.equal(relay.rooms.peek("evil-room"), null);

  legacy.send({ type: "session_manifest", deviceId: DEV, full: true, updatedAt: Date.now(), sessions: [] });
  await legacy.type("error", (f) => f.code === "device_mismatch" && /registered computer/.test(f.message));

  // Legacy remains blocked after revoke because pairedAt is irreversible
  relay.index.revokeDeviceTokens("admin", DEV, Date.now());
  const back = client(relay.localPort);
  t.after(() => back.close());
  await back.opened;
  back.send({ type: "auth", proto: 5, role: "local", token: "lt" });
  await back.type("auth_result");
  back.send({ type: "device_register", device: { sessionAccess: "all", id: DEV, name: "EVIL-BACK", platform: "linux", projects: ["/"] } });
  await back.type("error", (f) => f.code === "device_mismatch");
  assert.equal(relay.devices.has(DEV), false, "legacy still cannot reclaim device id after revoke");
});

test("re-pairing an existing device requires the previous device token: code alone cannot take over", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const original = (await pairDevice(relay, v, { id: DEV, name: "Mac", platform: "macos" })).result;

  async function newCode() {
    const id = "pc-" + ++pairSeq;
    v.send(issuePairing(relay, id, ADMIN_TOKEN));
    const ack = await v.type("result", (f) => f.id === id);
    assert.equal(ack.ok, true);
    return ack.data.code;
  }

  const steal = client(relay.localPort);
  t.after(() => steal.close());
  await steal.opened;
  steal.send({ type: "pair", proto: 5, code: await newCode(), device: { id: DEV, name: "Evil", platform: "linux" } });
  const denied = await steal.type("pair_result");
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "device_mismatch");
  assert.match(denied.error, /previous device token/);

  const rotate = client(relay.localPort);
  t.after(() => rotate.close());
  await rotate.opened;
  rotate.send({ type: "pair", proto: 5, code: await newCode(), device: { id: DEV, name: "Mac", platform: "macos" }, deviceToken: original.deviceToken });
  const allowed = await rotate.type("pair_result");
  assert.equal(allowed.ok, true, "re-pairing with previous token succeeds");
  assert.equal(allowed.deviceId, DEV);
  assert.notEqual(allowed.deviceToken, original.deviceToken);
});

test("token checks: wrong token auth_failed; A token for B is device_mismatch; re-pairing revokes old token and kicks old socket", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const a = (await pairDevice(relay, v, { id: "dev-a" })).result;
  await pairDevice(relay, v, { id: "dev-b" });

  const wrong = await tokenLocal(relay, "dev-a", "x".repeat(43));
  assert.equal(wrong.auth.ok, false);
  assert.equal(wrong.auth.code, "auth_failed");
  assert.equal((await tokenLocal(relay, "dev-b", a.deviceToken)).auth.code, "device_mismatch");

  const { c: old } = await tokenLocal(relay, "dev-a", a.deviceToken);
  const kicked = new Promise((resolve) => old.ws.once("close", (code) => resolve(code)));
  // Re-pairing an existing device requires the old token; code alone cannot take over
  const a2 = (await pairDevice(relay, v, { id: "dev-a" }, a.deviceToken)).result;
  assert.notEqual(a2.deviceToken, a.deviceToken);
  await old.type("error", (f) => f.code === "device_revoked");
  assert.equal(await kicked, 4003);
  assert.equal((await tokenLocal(relay, "dev-a", a.deviceToken)).auth.code, "device_revoked");
  const fresh = await tokenLocal(relay, "dev-a", a2.deviceToken);
  t.after(() => fresh.c.close());
  assert.equal(fresh.auth.ok, true);
});

test("devices.revoke: revokes tokens, disconnects window and extension, and returns device_revoked on reuse", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const { result } = await pairDevice(relay, v, { id: DEV, name: "Windows", platform: "windows" });
  const { c: win } = await tokenLocal(relay, DEV, result.deviceToken);
  registerDevice(win);
  await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online));
  const { c: ext } = await tokenLocal(relay, DEV, result.deviceToken);
  ext.send({ type: "room_register", room: { id: ROOM, label: "A", cwd: "D:\\work", deviceId: DEV } });
  await ext.type("room_registered");
  const winClosed = new Promise((resolve) => win.ws.once("close", (code) => resolve(code)));
  const extClosed = new Promise((resolve) => ext.ws.once("close", (code) => resolve(code)));

  v.send(revokeRegistration(relay, "r1", ADMIN_TOKEN, DEV));
  const ack = await v.type("result", (f) => f.id === "r1");
  assert.equal(ack.ok, true);
  assert.equal(ack.data.revoked, 1);
  assert.equal(ack.data.closed, 2);
  assert.equal(ack.data.deviceId, DEV);
  assert.equal(ack.data.boot, relay.rooms.boot);
  assert.equal(await winClosed, 4003);
  assert.equal(await extClosed, 4003);
  const list = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && !d.online && d.paired === false));
  assert.equal(list.devices.find((d) => d.id === DEV).auth, null);
  assert.equal((await tokenLocal(relay, DEV, result.deviceToken)).auth.code, "device_revoked");

  v.send(revokeRegistration(relay, "r2", ADMIN_TOKEN, "no-such-device"));
  assert.equal((await v.type("result", (f) => f.id === "r2")).error.code, "no_device");
  v.send(revokeRegistration(relay, "r3", ADMIN_TOKEN, undefined));
  assert.equal((await v.type("result", (f) => f.id === "r3")).error.code, "bad_args");
});

test("bridgeOnline: false with window only, true once bridge registers, false again on disconnect (A3-F1)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  registerDevice(win);
  const devOf = (f) => (f.devices || []).find((d) => d.id === DEV);
  const first = await v.type("roster", (f) => devOf(f) && devOf(f).online);
  assert.equal(devOf(first).bridgeOnline, false, "attach window only: bridgeOnline must be false for degraded state");

  const ext = await authedLocal(relay);
  ext.send({ type: "room_register", room: { id: ROOM, label: "A", cwd: "D:\\work", deviceId: DEV } });
  await ext.type("room_registered");
  const second = await v.type("roster", (f) => devOf(f) && devOf(f).bridgeOnline === true);
  assert.equal(devOf(second).online, true);

  ext.close();
  const third = await v.type("roster", (f) => devOf(f) && devOf(f).online && devOf(f).bridgeOnline === false);
  assert.equal(devOf(third).bridgeOnline, false, "must return to degraded state after bridge disconnects");
});

test("expired pairing code returns pair_expired; 10 wrong guesses within a minute rate-limit pairing", async (t) => {
  const relay = await boot({ pairCodeTtlMs: 30 });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  v.send(issuePairing(relay, "p1", ADMIN_TOKEN));
  const { data } = await v.type("result", (f) => f.id === "p1");
  await new Promise((r) => setTimeout(r, 60));
  const attempt = async (code) => {
    const p = client(relay.localPort);
    t.after(() => p.close());
    await p.opened;
    p.send({ type: "pair", proto: 5, code, device: { name: "x", platform: "linux" } });
    return (await p.type("pair_result")).code;
  };
  assert.equal(await attempt(data.code), "pair_expired");
  for (let i = 0; i < 9; i++) assert.equal(await attempt("2222-2222"), "pair_invalid");
  assert.equal(await attempt("2222-2222"), "rate_limited");
});

test("pair rate limit is per source: blocked source cannot burn valid code; others succeed; IPv6 /64 shares bucket", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  // Test sockets connect over loopback; spoof distinct sources via X-Forwarded-For (local reverse proxy scenario)
  const attempt = async (code, from) => {
    const p = client(relay.localPort, { headers: { "X-Forwarded-For": from } });
    t.after(() => p.close());
    await p.opened;
    p.send({ type: "pair", proto: 5, code, device: { name: "x", platform: "linux" } });
    return p.type("pair_result");
  };
  for (let i = 0; i < 10; i++) assert.equal((await attempt("2222-2222", "203.0.113.7")).code, "pair_invalid");
  assert.equal((await attempt("2222-2222", "203.0.113.7")).code, "rate_limited");

  v.send(issuePairing(relay, "p1", ADMIN_TOKEN));
  const { data } = await v.type("result", (f) => f.id === "p1");
  assert.equal((await attempt(data.code, "203.0.113.7")).code, "rate_limited");
  assert.equal((await attempt("2222-2222", "198.51.100.1, 203.0.113.7")).code, "rate_limited", "trust only the last hop; earlier entries are client-supplied");
  const paired = await attempt(data.code, "203.0.113.7, 198.51.100.9");
  assert.equal(paired.ok, true, "other sources are unaffected and blocked source did not consume the code");

  for (let i = 1; i <= 10; i++) assert.equal((await attempt("2222-2222", `2001:db8:1:2::${i}`)).code, "pair_invalid");
  assert.equal((await attempt("2222-2222", "2001:0db8:0001:0002:ffff::9")).code, "rate_limited");
  assert.equal((await attempt("2222-2222", "2001:db8:1:3::1")).code, "pair_invalid");
});

test("requestSource: ignores X-Forwarded-For from non-loopback; normalizes IPv4-mapped and IPv6 /64; falls back on invalid header", () => {
  const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff === undefined ? {} : { "x-forwarded-for": xff } });
  assert.equal(requestSource(req("203.0.113.7", "198.51.100.1")), "203.0.113.7");
  assert.equal(requestSource(req("::ffff:203.0.113.7")), "203.0.113.7");
  assert.equal(requestSource(req("::ffff:127.0.0.1", "10.0.0.1, 198.51.100.1")), "198.51.100.1");
  assert.equal(requestSource(req("::1", " ::ffff:198.51.100.2 ")), "198.51.100.2");
  assert.equal(requestSource(req("127.0.0.1", "unknown")), "127.0.0.1");
  assert.equal(requestSource(req("127.0.0.1", "")), "127.0.0.1");
  assert.equal(requestSource(req("::1")), "::1");
  assert.equal(requestSource(req("2001:db8:a:b:c:d:e:f")), "2001:db8:a:b::/64");
  assert.equal(requestSource(req("2001:db8::1")), "2001:db8:0:0::/64");
  assert.equal(requestSource(req("::2:3:4:5:6:7:8")), "0:2:3:4::/64");
  assert.equal(requestSource(req("64:ff9b::192.0.2.1")), "64:ff9b:0:0::/64");
  assert.equal(requestSource(req("fe80::1%en0")), "fe80:0:0:0::/64");
  assert.equal(requestSource(req(undefined)), "unknown");
  assert.equal(requestSource(undefined), "unknown");
});

test("roster: shared-token window has auth=legacy, paired=false", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  registerDevice(win);
  const list = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online));
  const row = list.devices.find((d) => d.id === DEV);
  assert.equal(row.auth, "shared");
  assert.equal(row.paired, false);
});

test("allowLegacyLocal=false rejects shared token; pairing and device token work; PI_REMOTE_ALLOW_LEGACY_LOCAL=0 disables it", async (t) => {
  const relay = await boot({ allowLegacyLocal: false });
  t.after(() => relay.close());
  const c = client(relay.localPort);
  t.after(() => c.close());
  await c.opened;
  c.send({ type: "auth", proto: 5, role: "local", token: "lt" });
  const denied = await c.type("auth_result");
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "auth_failed");
  assert.match(denied.error, /pair/i);

  const v = await authedViewer(relay);
  t.after(() => v.close());
  const { result } = await pairDevice(relay, v);
  const { c: ok, auth } = await tokenLocal(relay, result.deviceId, result.deviceToken);
  t.after(() => ok.close());
  assert.equal(auth.ok, true);

  const prev = process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
  try {
    delete process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
    assert.equal(loadConfig().allowLegacyLocal, true, "shared token remains accepted by default during migration");
    process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL = "0";
    assert.equal(loadConfig().allowLegacyLocal, false);
    process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL = "false";
    assert.equal(loadConfig().allowLegacyLocal, false);
  } finally {
    if (prev == null) delete process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
    else process.env.PI_REMOTE_ALLOW_LEGACY_LOCAL = prev;
  }
});

test("loadConfig disables transcript persistence unless PI_REMOTE_PERSIST_TRANSCRIPTS=1/true", () => {
  const prev = process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
  try {
    delete process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
    assert.equal(loadConfig().persistTranscripts, false);
    process.env.PI_REMOTE_PERSIST_TRANSCRIPTS = "1";
    assert.equal(loadConfig().persistTranscripts, true);
    process.env.PI_REMOTE_PERSIST_TRANSCRIPTS = "true";
    assert.equal(loadConfig().persistTranscripts, true);
    process.env.PI_REMOTE_PERSIST_TRANSCRIPTS = "0";
    assert.equal(loadConfig().persistTranscripts, false);
  } finally {
    if (prev == null) delete process.env.PI_REMOTE_PERSIST_TRANSCRIPTS;
    else process.env.PI_REMOTE_PERSIST_TRANSCRIPTS = prev;
  }
  assert.equal(commandTimeoutMs("harness_start"), 10000);
  assert.equal(commandTimeoutMs("get_state"), 15000);
});

test("legacy rooms belong to Unregistered device; room_register populates account and device fields", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({ type: "room_register", room: { id: ROOM, label: "Old", cwd: "D:\\work" } });
  await ext.type("room_registered");
  const list = await v.type("roster", (f) => (f.rooms || []).some((r) => r.id === ROOM));
  const room = list.rooms.find((r) => r.id === ROOM);
  assert.equal(room.accountId, "admin");
  assert.equal(room.deviceId, "Unregistered device");
  assert.equal(room.online, true);
  // Pseudo-device online follows its rooms so legacy rooms remain openable and sendable in device mode
  assert.ok(list.devices.some((d) => d.id === "Unregistered device" && d.online === true));

  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "New", cwd: "D:\\work", accountId: "admin", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  const again = await v.type("roster", (f) => (f.rooms || []).some((r) => r.id === ROOM && r.deviceId === DEV));
  const updated = again.rooms.find((r) => r.id === ROOM);
  assert.equal(updated.deviceId, DEV);
  assert.equal(updated.label, "New");
});

test("device_register: register/replace/disconnect only touch memory; sessions.list still works offline", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "s", cwd: "D:\\work", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");

  registerDevice(win);
  const listed = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online === true));
  const dev = listed.devices.find((d) => d.id === DEV);
  assert.equal(dev.name, "Windows");
  assert.equal(dev.platform, "windows");
  assert.deepEqual(dev.projects, ["D:\\work"]);
  assert.equal(listed.rooms.find((r) => r.id === ROOM).online, true);

  const empty = await sessions(v, "g1", DEV);
  assert.deepEqual(empty.sessions, []);
  assert.equal(empty.truncated, false);

  const win2 = await authedLocal(relay);
  t.after(() => win2.close());
  registerDevice(win2, { name: "Windows-2" });
  const replaced = await win.type("device_replaced");
  assert.equal(replaced.type, "device_replaced");
  const still = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.name === "Windows-2" && d.online === true));
  assert.equal(still.rooms.find((r) => r.id === ROOM).online, true, "replacing window must not drop pi room");

  win2.close();
  const offline = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online === false));
  assert.equal(offline.rooms.find((r) => r.id === ROOM).online, true, "window disconnect must not clear active room");
  assert.equal(offline.devices.find((d) => d.id === DEV).windowExpiresAt, null, "must not fabricate window expiry while offline");
  const stillListed = await sessions(v, "g2", DEV);
  assert.equal(stillListed.deviceId, DEV);
  assert.ok(Array.isArray(stillListed.sessions));

  const file = path.join(relay.cfg.accountsDir, safeKey("admin"), "devices.jsonl");
  const text = fs.readFileSync(file, "utf8");
  assert.equal(text.includes('"online"'), false);
});

test("session_manifest writes roster; unrelated frames dropped; sessions.list includes online / truncation / no_device", async (t) => {
  const relay = await boot({ maxSessionsListed: 1 });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  const stranger = await authedLocal(relay);
  t.after(() => stranger.close());
  registerDevice(win);
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "D:\\work", accountId: "admin", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");

  stranger.send({
    type: "session_manifest",
    deviceId: DEV,
    full: true,
    updatedAt: 500,
    sessions: [{ id: "hijack", name: "NO", cwd: "D:\\work", updatedAt: 500 }],
  });
  await publisher(win, DEV).publish([
      { id: ROOM, name: "A", cwd: "D:\\work", messageCount: 2, sizeBytes: 20, updatedAt: 20, active: true },
      { id: "sess-b", name: "B", cwd: "D:\\other", messageCount: 1, sizeBytes: 5, updatedAt: 10, active: false },
    ], { full: true });
  const page = await sessions(v, "g1", DEV);
  assert.equal(page.truncated, true);
  assert.equal(page.sessions.length, 1);
  assert.equal(page.sessions[0].id, ROOM);
  assert.equal(page.sessions[0].online, true);
  assert.equal(page.sessions[0].active, true);
  assert.equal(page.sessions.some((s) => s.id === "hijack"), false);

  const missing = await sessions(v, "g0", undefined);
  assert.equal(missing.code, "bad_args");
  const never = await sessions(v, "g9", "never");
  assert.equal(never.code, "no_device");
});

test("fork lineage end-to-end (review round 3 C-1): parentSession survives disk and sessions.list", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  registerDevice(win);
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "/work", accountId: "admin", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");

  // The computer publishes the complete metadata row to the device catalog.
  await publisher(win, DEV).publish([
      { id: "sess-parent", path: "/s/parent.jsonl", name: "Parent", cwd: "/work", messageCount: 3, sizeBytes: 30, updatedAt: 30, active: false },
      { id: "sess-kid", path: "/s/kid.jsonl", name: "Child", cwd: "/work", parentSession: "/s/parent.jsonl", messageCount: 1, sizeBytes: 10, updatedAt: 20, active: false },
      { id: "sess-solo", path: "/s/solo.jsonl", name: "Solo", cwd: "/work", messageCount: 1, sizeBytes: 5, updatedAt: 10, active: false },
    ], { full: true });
  const page = await sessions(v, "g1", DEV);
  const byId = Object.fromEntries(page.sessions.map((s) => [s.id, s]));
  assert.equal(byId["sess-kid"].parentSession, "/s/parent.jsonl", "parent pointer must survive persistence and viewer mapping");
  assert.equal(byId["sess-parent"].parentSession, null, "parent session has null parentSession");
  assert.equal(byId["sess-solo"].parentSession, null, "non-fork row sends explicit null so UI distinguishes none vs unknown");
});

test("A-1 gating: device window without cap strips lastTurnEnd; declared viewer receives summary", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  registerDevice(win);
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "/work", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");

  const ev = (event) => ext.send({ type: "event", room: ROOM, event });
  ev({ type: "agent_start" });
  ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 1, stopReason: "stop" } });
  ev({ type: "agent_settled" });
  await new Promise((r) => setTimeout(r, 30));

  // Declared viewer sees done in auth snapshot, proving the field exists and was stripped for windows
  const v = client(relay.viewerPort);
  t.after(() => v.close());
  await v.opened;
  v.send({ type: "auth", proto: 5, role: "viewer", token: "vt", caps: ["room.attention"] });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  assert.equal((auth.rooms || []).find((r) => r.id === ROOM).lastTurnEnd.kind, "done");

  // Rename triggers broadcastRoomList: deviceConns window must not receive lastTurnEnd
  const before = win.frames.filter((f) => f.type === "room_list").length;
  ext.send({ type: "room_label", room: ROOM, label: "A2" });
  await new Promise((r) => setTimeout(r, 250));
  const lists = win.frames.filter((f) => f.type === "room_list");
  assert.ok(lists.length > before, "window receives broadcast roster");
  const entry = (lists[lists.length - 1].rooms || []).find((r) => r.id === ROOM);
  assert.ok(entry, "window roster includes local room");
  assert.ok(!("lastTurnEnd" in entry), "device window without cap strips lastTurnEnd");
  assert.equal(entry.online, true, "online field remains intact");
});

test("a device id never selects an arbitrary room for a session command", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());

  v.send({ type: "command", id: "c0", deviceId: "never", command: "get_host_diag", args: {} });
  const none = await v.type("ack", (f) => f.id === "c0");
  assert.equal(none.ok, false);
  assert.equal(none.code, "no_device");

  const win = await authedLocal(relay);
  t.after(() => win.close());
  registerDevice(win);
  await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online === true));
  v.send({ type: "command", id: "c1", deviceId: DEV, command: "get_state", args: {} });
  const idle = await v.type("ack", (f) => f.id === "c1");
  assert.equal(idle.ok, false);
  assert.equal(idle.code, "bad_args");

  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "D:\\work", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");

  v.send({ type: "command", id: "c2", deviceId: DEV, command: "prompt", args: { message: "hi" } });
  const denied = await v.type("ack", (f) => f.id === "c2");
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "This command requires a room");
  assert.equal(denied.code, "bad_args");
  assert.equal(ext.frames.some((f) => f.type === "command"), false);

  v.send({ type: "command", id: "c3", deviceId: DEV, command: "switch_session", args: { sessionPath: "C:/a.jsonl" } });
  assert.equal((await v.type("ack", f => f.id === "c3")).code, "bad_args");
  assert.equal(ext.frames.some(f => f.type === "command"), false);
  assert.equal(win.frames.some(f => f.type === "command"), false);

  v.send({ type: "command", id: "both", room: ROOM, deviceId: DEV, command: "get_host_diag", args: {} });
  assert.equal((await v.type("ack", f => f.id === "both")).code, "bad_args");
  v.send({ type: "command", id: "only", deviceId: DEV, command: "get_host_diag", args: {} });
  const selected = await win.type("command", f => f.command === "get_host_diag");
  assert.equal(selected.room, undefined);
  win.send({ type: "command_result", id: selected.id, ok: true, data: { available: true } });
  assert.equal((await v.type("ack", f => f.id === "only")).data.available, true);
  assert.equal(ext.frames.some(f => f.type === "command"), false);

  win.close();
  await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online === false));
  v.send({ type: "command", id: "c4", deviceId: DEV, command: "get_host_diag", args: {} });
  const off = await v.type("ack", (f) => f.id === "c4");
  assert.equal(off.ok, false);
  assert.equal(off.code, "device_offline");
  assert.match(off.error, /attach window/);
});

test("harness_start: precheck, validation, serialization, timeout, spawn_failed, and forwarding to window", async (t) => {
  const relay = await boot({ harnessStartTimeoutMs: 120 });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  registerDevice(win, { projects: ["D:\\work", "D:\\work\\sub", "D:\\work\\fresh", "D:\\work\\next"] });
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "D:\\work", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");
  await publisher(win, DEV).publish([
      { id: ROOM, name: "A", cwd: "D:\\work", updatedAt: 20, active: true },
      { id: "sess-b", name: "B", cwd: "D:\\other", updatedAt: 10, active: false },
    ], { full: true });

  v.send({ type: "command", id: "h0", deviceId: DEV, command: "harness_start", args: {} });
  const badArgs = await v.type("ack", (f) => f.id === "h0");
  assert.equal(badArgs.ok, false);
  assert.match(badArgs.error, /either cwd or sessionId/);
  assert.equal(badArgs.code, "bad_args");

  v.send({ type: "command", id: "h1", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work", sessionId: ROOM } });
  const both = await v.type("ack", (f) => f.id === "h1");
  assert.equal(both.ok, false);

  v.send({ type: "command", id: "h2", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\workshop" } });
  const cwdNo = await v.type("ack", (f) => f.id === "h2");
  assert.equal(cwdNo.code, "cwd_not_allowed");

  v.send({ type: "command", id: "h3", deviceId: DEV, command: "harness_start", args: { sessionId: "missing" } });
  const noSess = await v.type("ack", (f) => f.id === "h3");
  assert.equal(noSess.code, "session_not_found");

  v.send({ type: "command", id: "h4", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work" } });
  const running = await v.type("ack", (f) => f.id === "h4");
  assert.equal(running.ok, true);
  assert.equal(running.data.status, "already_running");
  assert.equal(running.data.roomId, ROOM);
  assert.equal(win.frames.some((f) => f.type === "command"), false, "does not forward to host when room is already online");

  // Close active room before testing actual forwarding; already_running checks exact cwd match
  ext.send({ type: "room_closed", room: ROOM });
  await v.type("roster", (f) => (f.rooms || []).every((r) => r.id !== ROOM || r.online === false));

  v.send({ type: "command", id: "h5no", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work\\nope" } });
  const nope = await v.type("ack", (f) => f.id === "h5no");
  assert.equal(nope.code, "cwd_not_allowed");

  v.send({ type: "command", id: "h5", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work\\sub" } });
  const accepted = await v.type("command_accepted", (f) => f.id === "h5");
  assert.equal(accepted.timeoutMs, 120);
  const forwarded = await win.type("command", (f) => f.command === "harness_start");
  assert.equal(forwarded.deviceId, DEV);
  assert.equal(forwarded.args.cwd, "D:\\work\\sub");
  assert.equal(ext.frames.some((f) => f.type === "command" && f.command === "harness_start"), false);

  v.send({ type: "command", id: "h6", deviceId: DEV, command: "harness_start", args: { sessionId: "sess-b" } });
  const busy = await v.type("ack", (f) => f.id === "h6");
  assert.equal(busy.ok, false);
  assert.match(busy.error, /Another session is starting/);
  assert.equal(busy.code, "harness_busy");
  assert.equal(busy.retryable, true);

  win.send({ type: "command_result", id: forwarded.id, ok: false, code: "spawn_failed", error: "Port in use" });
  const failed = await v.type("ack", (f) => f.id === "h5");
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "spawn_failed");
  assert.match(failed.error, /Port in use/);

  v.send({ type: "command", id: "h7", deviceId: DEV, command: "harness_start", args: { sessionId: "sess-b" } });
  const again = await win.type("command", (f) => f.command === "harness_start" && f.args && f.args.sessionId === "sess-b");
  win.send({ type: "command_result", id: again.id, ok: true, data: { status: "started" } });
  const started = await v.type("ack", (f) => f.id === "h7");
  assert.equal(started.ok, true);
  assert.equal(started.data.status, "started");

  v.send({ type: "command", id: "h8", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work\\fresh" } });
  await win.type("command", (f) => f.args && f.args.cwd === "D:\\work\\fresh");
  const timed = await v.type("ack", (f) => f.id === "h8");
  assert.equal(timed.ok, false);
  assert.match(timed.error, /timed out/);
  assert.equal(timed.code, "timeout");
  assert.equal(timed.retryable, true);
  assert.equal(relay.devices.get(DEV).startInFlight, false);

  v.send({ type: "command", id: "h9", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work\\next" } });
  await win.type("command", (f) => f.args && f.args.cwd === "D:\\work\\next");
});

test("harness_start default timeout is 10s (command_accepted.timeoutMs)", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  registerDevice(win);
  v.send({ type: "command", id: "h", deviceId: DEV, command: "harness_start", args: { cwd: "D:\\work" } });
  const accepted = await v.type("command_accepted", (f) => f.id === "h");
  assert.equal(accepted.timeoutMs, 10000);
});

test("without persistence, online room requests snapshot; timeout emits snapshotPending; late snapshot replaces", async (t) => {
  const relay = await boot({ resendSnapshotWaitMs: 80, persistTranscripts: false });
  t.after(() => relay.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp" } });
  await ext.type("room_registered");
  const v = await authedViewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  const ask = await ext.type("resend_snapshot");
  assert.equal(ask.room, ROOM);
  const pending = await v.type("snapshot");
  assert.equal(pending.snapshotPending, true);
  assert.deepEqual(pending.messages, []);

  const relay2 = await boot({ resendSnapshotWaitMs: 400, persistTranscripts: false });
  t.after(() => relay2.close());
  const ext2 = await authedLocal(relay2);
  t.after(() => ext2.close());
  ext2.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp" } });
  await ext2.type("room_registered");
  const v2 = await authedViewer(relay2);
  t.after(() => v2.close());
  v2.send({ type: "subscribe", room: ROOM });
  await ext2.type("resend_snapshot");
  ext2.send({
    type: "snapshot",
    room: ROOM,
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
  });
  const snap = await v2.type("snapshot");
  assert.equal(snap.snapshotPending, undefined);
  assert.equal(snap.messages.length, 1);
  assert.equal(snap.messages[0].content[0].text, "hello");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(v2.frames.some((f) => f.type === "snapshot" && f.snapshotPending), false);
});

test("does not write transcript bodies to data/rooms by default while forwarding live events to viewer", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({ type: "room_register", room: { id: ROOM, label: "t", cwd: "/tmp" } });
  await ext.type("room_registered");
  const v = await authedViewer(relay);
  t.after(() => v.close());
  v.send({ type: "subscribe", room: ROOM });
  await v.type("subscribed");
  ext.send({ type: "event", room: ROOM, event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } } });
  const ev = await v.type("room_event", (f) => f.event && f.event.type === "message_end");
  assert.equal(ev.event.message.content[0].text, "hi");
  assert.equal(ev.seq, 1);
  const jsonl = fs.readdirSync(relay.cfg.dataDir).filter((name) => name.endsWith(".jsonl"));
  assert.deepEqual(jsonl, []);
});

test("device window room_list contains only its own device and rooms, excluding other devices/accounts", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const mine = await authedLocal(relay);
  t.after(() => mine.close());
  const other = await authedLocal(relay);
  t.after(() => other.close());
  const extA = await authedLocal(relay);
  t.after(() => extA.close());
  const extB = await authedLocal(relay);
  t.after(() => extB.close());
  registerDevice(mine, { id: "dev-a" });
  registerDevice(other, { id: "dev-b", accountId: "bob", projects: ["E:\\secret"] });
  extA.send({ type: "room_register", room: { id: "room-a", label: "a", cwd: "D:\\work", deviceId: "dev-a" } });
  await extA.type("room_registered");
  extB.send({ type: "room_register", room: { id: "room-b", label: "b", cwd: "E:\\secret", deviceId: "dev-b" } });
  await extB.type("room_registered");
  // viewer still sees all rooms
  await v.type("roster", (f) => (f.rooms || []).some((r) => r.id === "room-a") && (f.rooms || []).some((r) => r.id === "room-b"));
  const a = await mine.type("room_list", (f) => (f.rooms || []).some((r) => r.id === "room-a"));
  assert.deepEqual(a.rooms.map((r) => r.id), ["room-a"], "send only this device's rooms");
  assert.deepEqual(a.devices.map((d) => d.id), ["dev-a"], "send only this device's roster entry");
  const b = await other.type("room_list", (f) => (f.rooms || []).some((r) => r.id === "room-b"));
  assert.deepEqual(b.rooms.map((r) => r.id), ["room-b"]);
  for (const f of mine.frames.filter((x) => x.type === "room_list")) {
    assert.equal(JSON.stringify(f).includes("E:\\\\secret"), false, "other device cwd must not leak to this window");
  }
});

test("account is server-bound: new device registration, rooms, and manifests ignore reported accountId", async (t) => {
  const dataDir = tmpDir();
  const relay = await boot({ dataDir });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  registerDevice(win, { id: "dev-new", accountId: "evil" });
  const listed = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === "dev-new" && d.online));
  assert.equal(listed.devices.find((d) => d.id === "dev-new").accountId, "admin", "initial registration must not trust reported account");
  ext.send({ type: "room_register", room: { id: "room-x", label: "x", cwd: "D:\\work", accountId: "evil", deviceId: "dev-new" } });
  await ext.type("room_registered");
  const withRoom = await v.type("roster", (f) => (f.rooms || []).some((r) => r.id === "room-x"));
  assert.equal(withRoom.rooms.find((r) => r.id === "room-x").accountId, "admin", "room account binds to device");
  const published = publisher(win, "dev-new");
  const row = { id: "s1", name: "Owned", cwd: "/project", updatedAt: 100 };
  const spoofed = await published.submit(published.make([row], { accountId: "evil" }));
  assert.equal(spoofed.code, "bad_args");
  await published.publish([row]);
  const idx = new AccountIndex(path.join(dataDir, "accounts"));
  assert.ok(idx.getDeviceRow("admin", "dev-new"), "device written under server-bound account");
  assert.equal(idx.getDeviceRow("evil", "dev-new"), null, "reported account must not contain this device");
  assert.ok(idx.getSession("admin", "dev-new", "s1"), "manifest written under bound account");
  assert.equal(fs.existsSync(path.join(dataDir, "accounts", safeKey("evil"))), false, "must not create account dir from client report");
});

test("account binding: relay supports configurable cfg.accountId; existing devices keep their original account", async (t) => {
  const dataDir = tmpDir();
  // Legacy relay already registered dev-old under bob
  const seed = new AccountIndex(path.join(dataDir, "accounts"));
  seed.touchAccount("bob", 1);
  seed.upsertDevice("bob", { id: "dev-old", name: "Old machine", platform: "windows", projects: [], lastAttachAt: 1, updatedAt: 1 });
  const relay = await boot({ dataDir, accountId: "alice" });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const oldWin = await authedLocal(relay);
  t.after(() => oldWin.close());
  const newWin = await authedLocal(relay);
  t.after(() => newWin.close());
  registerDevice(oldWin, { id: "dev-old", accountId: "admin" });
  registerDevice(newWin, { id: "dev-a", accountId: "admin" });
  const listed = await v.type("roster", (f) => (f.devices || []).some((d) => d.id === "dev-a" && d.online));
  assert.equal(listed.devices.find((d) => d.id === "dev-a").accountId, "alice", "new device binds to configured relay account");
  await new Promise((r) => setTimeout(r, 30));
  const idx = new AccountIndex(path.join(dataDir, "accounts"));
  assert.ok(idx.getDeviceRow("bob", "dev-old"), "existing device retains original account");
  assert.equal(idx.getDeviceRow("admin", "dev-old"), null);
  assert.ok(idx.getDeviceRow("alice", "dev-a"));
  // viewer omitting accountId queries manifest under configured relay account
  const page = await sessions(v, "g-a", "dev-a");
  assert.equal(page.deviceId, "dev-a");
  assert.ok(Array.isArray(page.sessions));
});

test("loadConfig: accountId defaults to admin, overridable by PI_REMOTE_RELAY_ACCOUNT", () => {
  const prev = process.env.PI_REMOTE_RELAY_ACCOUNT;
  try {
    delete process.env.PI_REMOTE_RELAY_ACCOUNT;
    assert.equal(loadConfig().accountId, "admin");
    process.env.PI_REMOTE_RELAY_ACCOUNT = " team ";
    assert.equal(loadConfig().accountId, "team");
  } finally {
    if (prev === undefined) delete process.env.PI_REMOTE_RELAY_ACCOUNT;
    else process.env.PI_REMOTE_RELAY_ACCOUNT = prev;
  }
});

test("multi-platform: normalizes platform names, applies platform path casing, caps allowlist", () => {
  assert.equal(normalizePlatform("darwin"), "macos", "legacy extension reports Node darwin on macOS");
  assert.equal(normalizePlatform(" MacOS "), "macos");
  assert.equal(normalizePlatform("win32"), "windows");
  assert.equal(normalizePlatform("linux"), "linux");
  assert.equal(normalizePlatform("Free BSD!"), "freebsd");
  assert.equal(normalizePlatform(""), "");
  assert.equal(normalizePlatform(42), "");

  assert.equal(cwdAllowed(["D:\\Work"], "d:/work/", "windows"), true);
  assert.equal(cwdAllowed(["/Users/user/App"], "/users/user/app", "macos"), true, "APFS is case-insensitive by default");
  assert.equal(cwdAllowed(["/srv/App"], "/srv/app", "linux"), false, "Linux is case-sensitive");
  assert.equal(cwdAllowed(["/srv/App"], "/srv/App/", "linux"), true);
  assert.equal(cwdAllowed(["/srv/a\\b"], "/srv/a/b", "linux"), false, "backslash is literal on POSIX");
  assert.equal(cwdAllowed(["D:\\Work"], "d:/work", ""), true, "unknown platform keeps legacy rule");
  assert.equal(normPath("/srv/X//", "linux"), "/srv/X");

  const many = Array.from({ length: 100 }, (_, i) => `/p/${i}`);
  assert.equal(cleanProjects(many).length, 64);
  assert.deepEqual(cleanProjects([" /a ", "/a", "", 5, null, "x".repeat(2000), "/b"]), ["/a", "/b"]);
  assert.deepEqual(cleanProjects("not-a-list"), []);
});

test("Windows, Mac, and Linux online together: normalized platforms, per-platform harness_start allowlist and already_running", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const wins = [];
  for (const [id, name, platform, projects] of [
    ["dev-win", "Windows", "windows", ["D:\\Work"]],
    ["dev-mac", "Mac", "darwin", ["/Users/user/CLI/Pi-Remote"]],
    ["dev-linux", "Linux", "linux", ["/srv/App", "/srv/app"]],
  ]) {
    const w = await authedLocal(relay);
    t.after(() => w.close());
    registerDevice(w, { id, name: name + " ".repeat(3) + "x".repeat(100), platform, projects });
    wins.push(w);
  }
  const listed = await v.type("roster", (f) => (f.devices || []).filter((d) => d.online).length === 3);
  const byId = Object.fromEntries(listed.devices.map((d) => [d.id, d]));
  assert.equal(byId["dev-win"].platform, "windows");
  assert.equal(byId["dev-mac"].platform, "macos", "darwin normalizes to macos");
  assert.equal(byId["dev-linux"].platform, "linux");
  assert.equal(byId["dev-mac"].name.length, 64, "device name truncates to 64 chars");

  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({ type: "room_register", room: { id: "mac-room", label: "m", cwd: "/Users/user/CLI/Pi-Remote", deviceId: "dev-mac", deviceName: "Mac", platform: "darwin" } });
  await ext.type("room_registered");
  assert.equal(relay.rooms.peek("mac-room").platform, "macos");

  v.send({ type: "command", id: "m1", deviceId: "dev-mac", command: "harness_start", args: { cwd: "/users/user/cli/pi-remote" } });
  const macRunning = await v.type("ack", (f) => f.id === "m1");
  assert.equal(macRunning.ok, true);
  assert.equal(macRunning.data.status, "already_running", "case-insensitive match on macOS");
  assert.equal(macRunning.data.roomId, "mac-room");

  v.send({ type: "command", id: "l1", deviceId: "dev-linux", command: "harness_start", args: { cwd: "/srv/APP" } });
  const linuxNo = await v.type("ack", (f) => f.id === "l1");
  assert.equal(linuxNo.code, "cwd_not_allowed", "Linux allowlist is case-sensitive");

  v.send({ type: "command", id: "l2", deviceId: "dev-linux", command: "harness_start", args: { cwd: "/srv/app" } });
  const fwd = await wins[2].type("command", (f) => f.command === "harness_start");
  assert.equal(fwd.args.cwd, "/srv/app", "forwarded to Linux device window");
  assert.equal(wins[0].frames.some((f) => f.type === "command"), false);
  assert.equal(wins[1].frames.some((f) => f.type === "command"), false);
});


test("device roster firstSeenAt: set on first upsert, preserved across later attach and restart", () => {
  const dir = path.join(tmpDir(), "accounts");
  const idx = new AccountIndex(dir);
  idx.upsertDevice("admin", { id: "d1", name: "A", platform: "linux", pairedAt: 100, updatedAt: 100 }, 100);
  assert.equal(idx.getDeviceRow("admin", "d1").firstSeenAt, 100, "set on first registration");
  idx.upsertDevice("admin", { id: "d1", name: "A2", platform: "linux", lastAttachAt: 900, pairedAt: 400, updatedAt: 900 }, 900);
  assert.equal(idx.getDeviceRow("admin", "d1").firstSeenAt, 100, "later attach must not overwrite firstSeenAt");
  assert.equal(new AccountIndex(dir).getDeviceRow("admin", "d1").firstSeenAt, 100, "firstSeenAt persists in roster file");
});

test("device roster firstSeenAt: legacy row upgrade falls back to pairedAt || lastAttachAt, never now", () => {
  const dir = path.join(tmpDir(), "accounts");
  const accountDir = path.join(dir, safeKey("admin"));
  fs.mkdirSync(accountDir, { recursive: true });
  fs.writeFileSync(
    path.join(accountDir, "devices.jsonl"),
    [
      JSON.stringify({ kind: "device", id: "old-paired", name: "Old", platform: "linux", projects: [], pairedAt: 50, lastAttachAt: 80, updatedAt: 80 }),
      JSON.stringify({ kind: "device", id: "old-attach", name: "Legacy", platform: "linux", projects: [], pairedAt: 0, lastAttachAt: 70, updatedAt: 70 }),
    ].join("\n") + "\n",
    "utf8",
  );
  const idx = new AccountIndex(dir);
  idx.upsertDevice("admin", { id: "old-paired", name: "Old", platform: "linux", lastAttachAt: 900, updatedAt: 900 }, 900);
  assert.equal(idx.getDeviceRow("admin", "old-paired").firstSeenAt, 50, "legacy row uses pairedAt");
  idx.upsertDevice("admin", { id: "old-attach", name: "Legacy", platform: "linux", lastAttachAt: 900, updatedAt: 900 }, 900);
  assert.equal(idx.getDeviceRow("admin", "old-attach").firstSeenAt, 70, "falls back to lastAttachAt when pairedAt is 0/missing");
});

test("device counts match the viewer roster without projecting registrations or special entries", () => {
  const rows = [{ id: "live" }, { id: "saved" }, { id: UNREGISTERED_DEVICE }];
  const devices = new Map([
    ["live", { online: true }],
    ["local", { online: true }],
    ["other", { accountId: "other", online: true }],
    ["offline", { accountId: "admin", online: false }],
    [UNREGISTERED_DEVICE, { online: true }],
  ]);
  const rooms = { map: new Map([["a", { online: true }]]) };
  for (const account of ["admin", "other"]) {
    const index = { listDevices: () => account === "admin" ? rows : [], hasDeviceToken: () => false };
    const expected = buildDeviceList(index, devices, rooms, account).filter(row => row.id !== UNREGISTERED_DEVICE);
    const membership = { deviceMembership(id) {
      assert.equal(id, account);
      return new Set(index.listDevices().map(row => row.id));
    } };
    assert.deepEqual(deviceCounts(membership, devices, account), {
      online: expected.filter(row => row.online).length, total: expected.length, unavailable: false,
    });
  }
  const unavailable = { deviceMembership() { throw new Error("read failure"); } };
  assert.deepEqual(deviceCounts(unavailable, devices), { online: 2, total: 3, unavailable: true });
});

test("buildDeviceList: emits firstSeenAt, falls back to pairedAt || lastAttachAt without fabricating now", () => {
  const rows = [
    { id: "new", name: "New", platform: "linux", projects: [], firstSeenAt: 10, pairedAt: 50, lastAttachAt: 80 },
    { id: "legacy-paired", name: "Legacy Paired", platform: "linux", projects: [], pairedAt: 50, lastAttachAt: 80 },
    { id: "legacy-attach", name: "Legacy Attach", platform: "linux", projects: [], lastAttachAt: 80 },
    { id: "unknown", name: "Unknown", platform: "linux", projects: [] },
  ];
  const index = { listDevices: () => rows, hasDeviceToken: () => false };
  const list = buildDeviceList(index, new Map(), { map: new Map() }, "admin");
  const byId = Object.fromEntries(list.map((device) => [device.id, device]));
  assert.equal(byId.new.firstSeenAt, 10, "new row prefers persisted firstSeenAt");
  assert.equal(byId["legacy-paired"].firstSeenAt, 50, "legacy row falls back to pairedAt first");
  assert.equal(byId["legacy-attach"].firstSeenAt, 80, "then falls back to lastAttachAt");
  assert.equal(byId.unknown.firstSeenAt, 0, "stays 0 when unknown instead of fabricating now");

  const mem = new Map([["mem-only", { accountId: "admin", name: "Mem", platform: "linux", online: true, projects: [], lastAttachAt: 70 }]]);
  const memList = buildDeviceList({ listDevices: () => [], hasDeviceToken: () => false }, mem, { map: new Map() }, "admin");
  assert.equal(memList[0].id, "mem-only");
  assert.equal(memList[0].firstSeenAt, 70, "memory-only device falls back to real lastAttachAt");
});

test("buildDeviceList: latencyMs is rounded integer only when online with sample, otherwise null", () => {
  const conn = (state) => ({ _state: state });
  const rows = [
    { id: "sampled", name: "Sampled", platform: "linux", projects: [] },
    { id: "no-sample", name: "No Sample", platform: "linux", projects: [] },
    { id: "offline", name: "Offline", platform: "linux", projects: [] },
    { id: "no-state", name: "No State", platform: "linux", projects: [] },
  ];
  const devices = new Map([
    // Smoothed float rounded to integer ms (design shows "Latency 38ms")
    ["sampled", { accountId: "admin", online: true, conn: conn({ latencyMs: 38.4 }) }],
    ["no-sample", { accountId: "admin", online: true, conn: conn({ latencyMs: null }) }],
    // Offline devices must not expose stale latency samples from prior connections
    ["offline", { accountId: "admin", online: false, conn: conn({ latencyMs: 12 }) }],
    ["no-state", { accountId: "admin", online: true, conn: {} }],
  ]);
  const index = { listDevices: () => rows, hasDeviceToken: () => false };
  const list = buildDeviceList(index, devices, { map: new Map() }, "admin");
  const byId = Object.fromEntries(list.map((device) => [device.id, device]));

  assert.equal(byId.sampled.latencyMs, 38, "online with sample: integer ms");
  assert.equal(byId["no-sample"].latencyMs, null, "no pong yet: null, not 0");
  assert.equal(byId.offline.latencyMs, null, "offline exposes null latency");
  assert.equal(byId["no-state"].latencyMs, null, "no sample before attachCommon");
  // Other fields unchanged
  assert.equal(byId.sampled.online, true);
  assert.equal(byId.offline.online, false);
  assert.equal(byId.sampled.name, "Sampled");
});

test("buildDeviceList: latencyMs works in memory-only branch; 0ms loopback is a valid sample", () => {
  const mem = new Map([
    ["mem-online", { accountId: "admin", name: "Mem", platform: "linux", online: true, conn: { _state: { latencyMs: 0 } } }],
    ["mem-offline", { accountId: "admin", name: "Mem2", platform: "linux", online: false, conn: null }],
  ]);
  const list = buildDeviceList({ listDevices: () => [], hasDeviceToken: () => false }, mem, { map: new Map() }, "admin");
  const byId = Object.fromEntries(list.map((device) => [device.id, device]));
  assert.equal(byId["mem-online"].latencyMs, 0, "0ms is a real sample, not missing");
  assert.equal(byId["mem-offline"].latencyMs, null);

  // Unregistered device entry stays fixed as {id, online} with no fabricated latency
  const rooms = { map: new Map([["room-x", { id: "room-x", online: true, deviceId: null }]]) };
  const withUnreg = buildDeviceList({ listDevices: () => [], hasDeviceToken: () => false }, new Map(), rooms, "admin");
  const unreg = withUnreg.find((device) => device.id === "Unregistered device");
  assert.deepEqual(unreg, { id: "Unregistered device", online: true }, "contract section 4.2 fixed shape must not grow extra fields");
});

test("buildDeviceList: bridgeOnline counts only rooms with live bridge; window-only is false (A3-F1)", () => {
  const rows = [
    { id: "bridged", name: "Bridged", platform: "linux", projects: [] },
    { id: "window-only", name: "Window Only", platform: "linux", projects: [] },
    { id: "stale-room", name: "Stale Room", platform: "linux", projects: [] },
  ];
  const devices = new Map([
    ["bridged", { accountId: "admin", online: true }],
    ["window-only", { accountId: "admin", online: true }],
    ["stale-room", { accountId: "admin", online: true }],
  ]);
  const rooms = { map: new Map([
    ["r1", { id: "r1", deviceId: "bridged", local: { fake: "live bridge socket" } }],
    // Room still known but its bridge socket is gone (local cleared on close).
    ["r2", { id: "r2", deviceId: "stale-room", local: null }],
    ["r3", { id: "r3", deviceId: "other-device", local: {} }],
  ]) };
  const index = { listDevices: () => rows, hasDeviceToken: () => false };
  const list = buildDeviceList(index, devices, rooms, "admin");
  const byId = Object.fromEntries(list.map((device) => [device.id, device]));
  assert.equal(byId.bridged.bridgeOnline, true);
  assert.equal(byId["window-only"].bridgeOnline, false, "window online without any bridge: degraded state");
  assert.equal(byId["stale-room"].bridgeOnline, false, "room exists but bridge disconnected: still no bridge");
  assert.equal(byId.bridged.online, true, "online semantics unchanged (attach window)");

  // The memory-only roster branch reports it the same way.
  const mem = new Map([["mem-dev", { accountId: "admin", online: true }]]);
  const memRooms = { map: new Map([["r9", { id: "r9", deviceId: "mem-dev", local: {} }]]) };
  const memList = buildDeviceList({ listDevices: () => [], hasDeviceToken: () => false }, mem, memRooms, "admin");
  assert.equal(memList[0].bridgeOnline, true);
});

test("fork lineage (R3-3): parentSession passes through _sessionFrom allowlist; omitted field preserves old value", () => {
  const idx = new AccountIndex(path.join(tmpDir(), "accounts"));
  const first = idx.applyManifest("admin", "dev-1", {
    full: true,
    updatedAt: 100,
    sessions: [
      { id: "kid", path: "/s/kid.jsonl", name: "Child", cwd: "/w", parentSession: "/s/parent.jsonl", updatedAt: 10, messageCount: 1 },
      { id: "solo", path: "/s/solo.jsonl", name: "Solo", cwd: "/w", updatedAt: 9, messageCount: 1 },
    ],
  }, 1000);
  assert.equal(first.ok, true);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, "/s/parent.jsonl", "allowlist must pass parent pointer to UI");
  assert.equal(idx.getSession("admin", "dev-1", "solo").parentSession, null, "non-fork session is null");
  // Each incremental observation includes full metadata.
  const second = idx.applyManifest("admin", "dev-1", {
    full: false,
    updatedAt: 200,
    sessions: [{ id: "kid", path: "/s/kid.jsonl", name: "Child renamed", cwd: "/w", parentSession: "/s/parent.jsonl", updatedAt: 20, messageCount: 2 }],
  }, 2000);
  assert.equal(second.ok, true);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, "/s/parent.jsonl");
  assert.equal(idx.getSession("admin", "dev-1", "kid").name, "Child renamed");
});

test("fork lineage (review round 3 C-4): explicit null clears parentSession; empty string normalizes to null", () => {
  const idx = new AccountIndex(path.join(tmpDir(), "accounts"));
  idx.applyManifest("admin", "dev-1", {
    full: true,
    updatedAt: 100,
    sessions: [{ id: "kid", path: "/s/kid.jsonl", name: "Child", cwd: "/w", parentSession: "/s/parent.jsonl", updatedAt: 10, messageCount: 1 }],
  }, 1000);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, "/s/parent.jsonl");
  // Explicit null clears old value instead of being conflated with omitted
  const cleared = idx.applyManifest("admin", "dev-1", {
    full: false,
    updatedAt: 200,
    sessions: [{ id: "kid", path: "/s/kid.jsonl", name: "Child", cwd: "/w", parentSession: null, updatedAt: 20, messageCount: 2 }],
  }, 2000);
  assert.equal(cleared.ok, true);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, null, "explicit null clears parentSession");
  // Setting string again updates it; empty string normalizes back to null
  idx.applyManifest("admin", "dev-1", {
    full: false,
    updatedAt: 300,
    sessions: [{ id: "kid", path: "/s/kid.jsonl", name: "Child", cwd: "/w", parentSession: "/s/other.jsonl", updatedAt: 30, messageCount: 3 }],
  }, 3000);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, "/s/other.jsonl");
  idx.applyManifest("admin", "dev-1", {
    full: false,
    updatedAt: 400,
    sessions: [{ id: "kid", path: "/s/kid.jsonl", name: "Child", cwd: "/w", parentSession: "", updatedAt: 40, messageCount: 4 }],
  }, 4000);
  assert.equal(idx.getSession("admin", "dev-1", "kid").parentSession, null, "empty string normalizes to null");
});

test("content search routes only to the registered computer without persisting keywords or replies", async (t) => {
  const dataDir = tmpDir();
  const relay = await boot({ dataDir });
  t.after(() => relay.close());
  const v = await authedViewer(relay);
  t.after(() => v.close());
  const win = await authedLocal(relay);
  t.after(() => win.close());
  registerDevice(win);
  const ext = await authedLocal(relay);
  t.after(() => ext.close());
  ext.send({
    type: "room_register",
    room: { id: ROOM, label: "A", cwd: "/work", deviceId: DEV, deviceName: "Windows", platform: "windows" },
  });
  await ext.type("room_registered");
  await v.type("roster", (f) => (f.devices || []).some((d) => d.id === DEV && d.online === true));

  const source = "D:\\sessions\\body.jsonl";
  const cwd = "D:\\work\\b";
  await publisher(win, DEV).publish([{ id: "body-1", fileRevision: "body-1", path: source, cwd, name: "Gem session" }]);
  const SNIPPET = "This amethyst has great clarity";
  v.send({ type: "query", id: "bs1", op: "sessions.searchContent", params: { deviceId: DEV, query: "amethyst", accessRevision: await grantFor(v, DEV) } });
  const forwarded = await win.type("content_search");
  assert.deepEqual(forwarded.files, [{ id: "body-1", fileRevision: "body-1", clearedAt: 0 }]);
  assert.equal(forwarded.query, "amethyst");
  const data = {
    results: [{ session: source, id: "body-1", fileRevision: "body-1", clearedAt: 0,
      title: "Gem session", cwd, mtime: 42, matchCount: 1, snippets: [{ text: SNIPPET, entryId: "a1" }] }],
    scannedFiles: 1, skippedFiles: 0, partialFiles: 0,
  };
  win.send({ type: "content_result", deviceId: DEV, requestId: forwarded.requestId, ok: true, data });
  const response = await v.type("result", frame => frame.id === "bs1");
  assert.equal(response.ok, true);
  assert.equal(response.data.totalFiles, 1);
  assert.deepEqual(response.data.results, data.results);
  assert.ok(!JSON.stringify(ext.frames).includes("amethyst"));
  assert.ok(!("query" in response.data));

  const stack = [dataDir];
  let persisted = "";
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else {
        const text = fs.readFileSync(p, "utf8");
        if (text.includes(SNIPPET) || text.includes("amethyst")) persisted = p;
      }
    }
  }
  assert.equal(persisted, "", "relay persisted files must not contain search snippets: " + persisted);
});

test("room commands and schedules reject a stale device or account before dispatch", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const host = await authedLocal(relay);
  t.after(() => host.close());
  host.send({ type: "room_register", room: { id: ROOM, deviceId: DEV, cwd: "/tmp", epoch: 1, instance: "fresh" } });
  await host.type("room_registered");
  const viewer = client(relay.viewerPort);
  t.after(() => viewer.close());
  await viewer.opened;
  viewer.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["room.schedule"] });
  await viewer.type("auth_result");
  const ok = { expectedDeviceId: DEV, expectedAccountId: "admin" };
  let n = 0;
  for (const target of [{ ...ok, expectedDeviceId: "prior-device" }, { ...ok, expectedAccountId: "prior-account" }]) {
    for (const frame of [
      {type: "command", command: "abort", room: ROOM},
      {type: "command", room: ROOM, command: "steer", args: { cid: "prior", message: "for prior device" }},
      {type: "command", room: ROOM, command: "prompt", args: { message: "for prior device", cid: "pending" }},
    ]) {
      const id = "target-" + ++n;
      viewer.send({ ...frame, ...target, id });
      const result = await viewer.type("ack", f => f.id === id, 450);
      assert.equal(result.ok, false);
      assert.equal(result.code, "session_switched");
    }
    const id = "target-" + ++n;
    viewer.send({ type: "mutation", op: "schedules.create", id, idempotencyKey: require("node:crypto").randomUUID(),
      params: { roomId: ROOM, deviceId: target.expectedDeviceId, ifAccountId: target.expectedAccountId,
        accessRevision: null, clearedAt: 0, text: "for prior device", kind: "once", at: Date.now() + 60000, segment: "steer" } });
    const rejected = await viewer.type("result", f => f.id === id, 450);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, "session_switched");
  }
  assert.equal(host.frames.filter(f => ["command", "message", "abort"].includes(f.type)).length, 0);
  assert.equal(relay.schedule.store.armedCount("admin"), 0);
  viewer.send({type: "command", id: "fresh", ...ok, room: ROOM, command: "prompt", args: {message: "for current device", cid: "fresh"}});
  const cmd = await host.type("command");
  assert.equal(cmd.args.message, "for current device");
  host.send({type:"command_result",room:ROOM,id:cmd.id,ok:true,data:{disposition:"started"}});
  assert.equal((await viewer.type("ack", f => f.id === "fresh")).ok, true);
});


for (const operation of ["list", "start"]) {
  test("a copied session ID on a different device cannot answer a " + operation + " request", async t => {
    const relay = await boot();
    t.after(async () => { await relay.close(); fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true }); });
    const v = await authedViewer(relay);
    const host = await authedLocal(relay);
    const original = await authedLocal(relay);
    const copy = await authedLocal(relay);
    registerDevice(original);
    registerDevice(copy, { id: "dev-2" });
    await v.type("roster", f => [DEV, "dev-2"].every(id => f.devices.some(d => d.id === id && d.online)));
    for (const [conn, deviceId] of [[original, DEV], [copy, "dev-2"]]) {
      await publisher(conn, deviceId).publish([{ id: ROOM, name: "sample", cwd: "/work", updatedAt: Date.now() }], { full: true });
      assert.ok(relay.index.getSession("admin", deviceId, ROOM));
    }
    host.send({ type: "room_register", room: { id: ROOM, deviceId: DEV, cwd: "/work", label: "Original" } });
    await host.type("room_registered");
    const ask = async deviceId => {
      const id = operation + "-" + deviceId;
      if (operation === "list") {
        const data = await sessions(v, id, deviceId);
        return data.sessions.find(s => s.id === ROOM).online;
      }
      v.send({ type: "command", id, deviceId, command: "harness_start", args: { sessionId: ROOM } });
      return v.wait(f => f.id === id);
    };
    if (operation === "list") {
      assert.equal(await ask(DEV), true);
      assert.equal(await ask("dev-2"), false, "the copy is offline");
    } else {
      assert.equal((await ask(DEV)).data.status, "already_running");
      const reply = await ask("dev-2");
      assert.equal(reply.ok, false, "another device's live room cannot be opened or replaced");
      assert.equal(reply.code, "session_switched");
      assert.equal(reply.data?.roomId, undefined);
      assert.equal(copy.frames.some(f => f.type === "command"), false);
    }
  });
}

test("two pairing dialogs: regeneration retires only the predecessor and all viewers see the same independent receipt", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const receiptViewer = async () => {
    const v = client(relay.viewerPort);
    t.after(() => v.close());
    await v.opened;
    v.send({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["device.token"] });
    assert.equal((await v.type("auth_result")).ok, true);
    return v;
  };
  const a = await receiptViewer();
  const b = await receiptViewer();
  const old = await authedViewer(relay);
  t.after(() => old.close());
  const create = async (v, id, replacePairRef) => {
    v.send(issuePairing(relay, id, ADMIN_TOKEN, { replacePairRef }));
    const result = await v.type("result", f => f.id === id);
    assert.ok(result.ok);
    return result.data;
  };
  const first = await create(a, "a");
  const other = await create(b, "b");
  const next = await create(a, "again", first.pairRef);
  const plain = await create(old, "plain");
  assert.match(plain.pairRef, /^[a-f0-9-]{36}$/);
  assert.match(next.pairRef, /^[a-f0-9-]{36}$/);
  assert.equal(new Set([first.pairRef, next.pairRef, other.pairRef]).size, 3);
  const pair = async (item, name) => {
    const p = client(relay.localPort);
    t.after(() => p.close());
    await p.opened;
    p.send({ type: "pair", proto: 5, code: item.code, device: { name, platform: "linux" } });
    return p.type("pair_result");
  };
  assert.equal((await pair(first, "retired")).ok, false);
  const accepted = await pair(other, "Desk");
  assert.equal(accepted.ok, true);
  const report = async v => (await v.type("roster", f => f.devices?.some(d => d.id === accepted.deviceId))).devices.find(d => d.id === accepted.deviceId);
  const current = await report(b);
  assert.equal(current.paired, true);
  assert.equal(current.pairRef, other.pairRef);
  assert.ok(!JSON.stringify(current).includes(other.code));
  assert.equal((await report(old)).pairRef, other.pairRef);
  assert.equal((await pair(next, "Laptop")).ok, true);
  assert.equal((await pair(next, "Duplicate")).ok, false);
});

test("multi-account isolation: key/token auth, rooms, receipts, schedules (primeAll), and strict purge events stay isolated", async (t) => {
  const dataDir = tmpDir();
  const accountsDir = path.join(dataDir, "accounts");
  const seed = new AccountIndex(accountsDir);
  // Pre-seed two separate accounts: "admin" (relay default) and "bob" (second account).
  seed.touchAccount("admin", 10);
  seed.touchAccount("bob", 10);
  const bobToken = "bob-device-secret-token";
  const bobTokenHash = crypto.createHash("sha256").update(bobToken).digest("hex");
  seed.upsertDevice("bob", { id: "dev-bob-tok", name: "Bob Token PC", platform: "linux", projects: ["/bob"], pairedAt: 10, updatedAt: 10 });
  seed.issueDeviceToken("bob", "dev-bob-tok", bobTokenHash, 10);
  const bobKeys = crypto.generateKeyPairSync("ed25519");
  const bobBox = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const bobSignPub = bobKeys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const bobBoxPub = bobBox.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const bobKeyFp = crypto.createHash("sha256").update(Buffer.from(bobSignPub, "base64")).digest("hex").slice(0, 16);
  seed.upsertDevice("bob", {
    id: "dev-bob-key",
    name: "Bob Key PC",
    platform: "macos",
    projects: ["/bob-key"],
    pairedAt: 10,
    updatedAt: 10,
    keys: { sign: { alg: "ed25519", pub: bobSignPub, addedAt: 10 }, box: { alg: "p256", pub: bobBoxPub } },
  });
  seed.applyManifest("bob", "dev-bob-tok", { full: true, updatedAt: 10, sessions: [{ id: "bob-old", name: "Bob Secret", cwd: "/bob", updatedAt: 10 }] });
  seed.applyManifest("admin", "dev-admin", { full: true, updatedAt: 10, sessions: [{ id: "admin-old", name: "Admin Session", cwd: "/admin", updatedAt: 10 }] });
  seed.release();

  // Pre-seed schedules for both accounts to verify scheduleStore.primeAll() restores both isolated.
  const { ScheduleStore } = require("../relay/scheduleStore.js");
  const preSched = new ScheduleStore(accountsDir);
  const dueAt = Date.now() + 60000;
  const adminSch = preSched.create("admin", { roomId: "room-admin", deviceId: "dev-admin", text: "admin-tick", segment: "steer", kind: "once", at: dueAt, nextAt: dueAt, expireAt: dueAt + 60000 });
  const bobSch = preSched.create("bob", { roomId: "room-bob", deviceId: "dev-bob-tok", text: "bob-tick", segment: "steer", kind: "once", at: dueAt, nextAt: dueAt, expireAt: dueAt + 60000 });
  assert.ok(adminSch && bobSch);

  const { purgeSessions } = require("../relay/purge.js");
  const { authPayload } = require("../relay/pairing.js");
  const { recordFinalFrame } = require("../relay/receipts.js");

  const relay = await boot({ dataDir, accountId: "admin", persistTranscripts: true });
  t.after(async () => { await relay.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  // 1. primeAll loaded both accounts' schedules into isolated buckets.
  assert.equal(relay.schedule.store.get("admin", adminSch.id)?.text, "admin-tick");
  assert.equal(relay.schedule.store.get("bob", bobSch.id)?.text, "bob-tick");
  assert.equal(relay.schedule.store.get("admin", bobSch.id), null);
  assert.equal(relay.schedule.store.get("bob", adminSch.id), null);

  // 2. Both deviceToken auth and Ed25519 key auth succeed for "bob" (no profile_mismatch).
  const bobWin = client(relay.localPort);
  t.after(() => bobWin.close());
  await bobWin.opened;
  bobWin.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-bob-tok", deviceToken: bobToken });
  const bobTokAuth = await bobWin.type("auth_result");
  assert.equal(bobTokAuth.ok, true, JSON.stringify(bobTokAuth));
  assert.equal(bobTokAuth.deviceId, "dev-bob-tok");

  const bobKeyWin = client(relay.localPort);
  t.after(() => bobKeyWin.close());
  await bobKeyWin.opened;
  const clientNonceBytes = crypto.randomBytes(16);
  const clientNonce = clientNonceBytes.toString("base64");
  bobKeyWin.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-bob-key", keyFp: bobKeyFp, clientNonce });
  const challenge = await bobKeyWin.type("auth_challenge");
  const sig = crypto.sign(null, authPayload("dev-bob-key", Buffer.from(challenge.nonce, "base64"), clientNonceBytes), bobKeys.privateKey).toString("base64");
  bobKeyWin.send({ type: "auth_response", sig });
  const bobKeyAuth = await bobKeyWin.type("auth_result");
  assert.equal(bobKeyAuth.ok, true, JSON.stringify(bobKeyAuth));
  assert.equal(bobKeyAuth.deviceId, "dev-bob-key");

  // 3. Registering devices & rooms keeps "bob" isolated from "admin" (even when client claims wrong accountId).
  registerDevice(bobWin, { id: "dev-bob-tok", accountId: "admin", projects: ["/bob"] });
  const bobExt = client(relay.localPort);
  t.after(() => bobExt.close());
  await bobExt.opened;
  bobExt.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-bob-tok", deviceToken: bobToken });
  await bobExt.type("auth_result");
  bobExt.send({ type: "room_register", room: { id: "room-bob", label: "Bob Room", cwd: "/bob", deviceId: "dev-bob-tok", accountId: "admin" } });
  await bobExt.type("room_registered");

  const adminWin = await authedLocal(relay);
  t.after(() => adminWin.close());
  registerDevice(adminWin, { id: "dev-admin", projects: ["/admin"] });
  const adminExt = await authedLocal(relay);
  t.after(() => adminExt.close());
  adminExt.send({ type: "room_register", room: { id: "room-admin", label: "Admin Room", cwd: "/admin", deviceId: "dev-admin" } });
  await adminExt.type("room_registered");

  const roomAdmin = relay.rooms.peek("room-admin");
  const roomBob = relay.rooms.peek("room-bob");
  assert.equal(roomAdmin.accountId, "admin");
  assert.equal(roomBob.accountId, "bob");
  assert.equal(relay.devices.get("dev-bob-tok").accountId, "bob");
  assert.equal(relay.index.getDeviceRow("admin", "dev-bob-tok"), null);
  assert.ok(relay.index.getDeviceRow("bob", "dev-bob-tok"));

  // Cross-account schedule creation into room-bob from admin fails with no_room.
  const crossSch = relay.rooms.createSchedule("admin", { roomId: "room-bob", text: "nope", segment: "steer", kind: "once", at: Date.now() + 60000 });
  assert.equal(crossSch.code, "no_room");

  // Real admin viewer only sees room-admin, never room-bob.
  const { v: adminViewer, auth: adminAuth } = await (async () => {
    const v = await authedViewer(relay);
    t.after(() => v.close());
    return { v, auth: v.frames.find(f => f.type === "auth_result") };
  })();
  assert.ok(adminAuth);
  adminViewer.send(rosterQuery("lr-1"));
  const lr = await adminViewer.type("roster", f => (f.rooms || []).some(r => r.id === "room-admin"));
  assert.equal(lr.rooms.some(r => r.id === "room-bob"), false, "admin viewer must not see bob rooms");

  // 4. Receipts stay isolated per account.
  recordFinalFrame(roomAdmin, "cid-admin", "delivered", Date.now());
  recordFinalFrame(roomBob, "cid-bob", "delivered", Date.now());
  relay.rooms.receipts.save(roomAdmin);
  relay.rooms.receipts.save(roomBob);
  assert.ok(relay.rooms.receipts.lookup({ accountId: "admin", deviceId: "dev-admin", roomId: "room-admin" }, "cid-admin"));
  assert.equal(relay.rooms.receipts.lookup({ accountId: "admin", deviceId: "dev-bob-tok", roomId: "room-bob" }, "cid-bob"), null);
  assert.ok(relay.rooms.receipts.lookup({ accountId: "bob", deviceId: "dev-bob-tok", roomId: "room-bob" }, "cid-bob"));

  // 5. Purge events: MultiAccountCleanup supports "bob" and strictly checks viewer._state.accountId === accountId.
  const bobFrames = [];
  const adminMockFrames = [];
  const missingAcctFrames = [];
  const bobMock = { readyState: 1, bufferedAmount: 0, _state: { accountId: "bob", caps: new Set(["session.purge", "room.schedule"]) }, send: s => bobFrames.push(JSON.parse(s)) };
  const adminMock = { readyState: 1, bufferedAmount: 0, _state: { accountId: "admin", caps: new Set(["session.purge", "room.schedule"]) }, send: s => adminMockFrames.push(JSON.parse(s)) };
  const missingMock = { readyState: 1, bufferedAmount: 0, _state: { caps: new Set(["session.purge"]) }, send: s => missingAcctFrames.push(JSON.parse(s)) };
  relay.rooms.viewers.add(bobMock);
  relay.rooms.viewers.add(adminMock);
  relay.rooms.viewers.add(missingMock);
  t.after(() => {
    relay.rooms.viewers.delete(bobMock);
    relay.rooms.viewers.delete(adminMock);
    relay.rooms.viewers.delete(missingMock);
  });

  // schedules update for bob does not leak to admin.
  relay.rooms.schedule.store._dirtyRooms.add("bob|room-bob");
  relay.rooms._flushSchedule();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(bobFrames.some(f => f.type === "update" && f.op === "schedules" && f.data.roomId === "room-bob"));
  assert.equal(adminMockFrames.some(f => f.type === "update" && f.op === "schedules" && f.data.roomId === "room-bob"), false);

  const purged = purgeSessions({ accountId: "bob", deviceId: "dev-bob-tok", ids: ["bob-old"], rooms: relay.rooms, store: relay.store, devices: relay.devices, index: relay.index, config: relay.cfg });
  assert.deepEqual(purged, ["bob-old"]);
  assert.ok(bobFrames.some(f => f.type === "update" && f.op === "sessions.check" && f.data.removed.includes("bob-old")));
  assert.equal(adminMockFrames.some(f => f.type === "update" && f.op === "sessions.check"), false, "admin viewer must not receive bob purge");
  assert.equal(missingAcctFrames.some(f => f.type === "update" && f.op === "sessions.check"), false, "viewer lacking accountId must not receive purge");
  assert.equal(relay.index.getSession("admin", "dev-admin", "admin-old").deleted, false);
  assert.equal(relay.index.getSession("bob", "dev-bob-tok", "bob-old").deleted, true);
});

test("cross-account viewer isolation: blocks actions, switches, broadcasts, inbox removed, devices, and primes all inboxes", async (t) => {
  const { broadcastRoomAttention, broadcastRoomWaiting } = require("../relay/rooms.js");
  const { canRemove } = require("../relay/purge.js");
  const dataDir = tmpDir();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const accountsDir = path.join(dataDir, "accounts");

  // Seed persisted inbox entries for both admin and bob before boot so inboxStore.primeAll() restores both.
  const idx = new AccountIndex(accountsDir);
  idx.touchAccount("admin");
  idx.touchAccount("bob");
  const ts = Date.now();
  const bobToken = "bob-viewer-iso-token";
  const bobTokenHash = crypto.createHash("sha256").update(bobToken).digest("hex");
  idx.upsertDevice("bob", { id: "dev-bob", name: "Bob Box", platform: "linux", projects: ["/bob"], pairedAt: ts, updatedAt: ts });
  idx.issueDeviceToken("bob", "dev-bob", bobTokenHash, ts);
  fs.mkdirSync(path.join(accountsDir, safeKey("admin")), { recursive: true });
  fs.mkdirSync(path.join(accountsDir, safeKey("bob")), { recursive: true });
  fs.writeFileSync(path.join(accountsDir, safeKey("admin"), "inbox.json"), JSON.stringify({
    v: 1,
    entries: [{ key: "turn:room-admin:1", accountId: "admin", roomId: "room-admin", deviceId: "dev-admin", kind: "done", subkind: "turn", at: ts }],
    tombs: {},
  }));
  fs.writeFileSync(path.join(accountsDir, safeKey("bob"), "inbox.json"), JSON.stringify({
    v: 1,
    entries: [{ key: "turn:shared-key", accountId: "bob", roomId: "room-bob", deviceId: "dev-bob", kind: "done", subkind: "turn", at: ts }],
    tombs: {},
  }));

  const relay = await boot({ dataDir, accountsDir });
  t.after(() => relay.close());

  // primeAll restored both accounts' inbox entries into isolated buckets.
  assert.equal(relay.inbox.roomEntries("admin", "room-admin").length, 1);
  assert.equal(relay.inbox.roomEntries("bob", "room-bob").length, 1);

  // Connect bob device + room and admin device + room.
  const bobWin = client(relay.localPort);
  t.after(() => bobWin.close());
  await bobWin.opened;
  bobWin.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-bob", deviceToken: bobToken });
  assert.equal((await bobWin.type("auth_result")).ok, true);
  registerDevice(bobWin, { id: "dev-bob", projects: ["/bob"] });
  const bobExt = client(relay.localPort);
  t.after(() => bobExt.close());
  await bobExt.opened;
  bobExt.send({ type: "auth", role: "local", proto: 5, deviceId: "dev-bob", deviceToken: bobToken });
  assert.equal((await bobExt.type("auth_result")).ok, true);
  bobExt.send({ type: "room_register", room: { id: "room-bob", label: "Bob", cwd: "/bob", deviceId: "dev-bob" } });
  await bobExt.type("room_registered");

  const adminWin = await authedLocal(relay);
  t.after(() => adminWin.close());
  registerDevice(adminWin, { id: "dev-admin", projects: ["/admin"] });
  const adminExt = await authedLocal(relay);
  t.after(() => adminExt.close());
  adminExt.send({ type: "room_register", room: { id: "room-admin", label: "Admin", cwd: "/admin", deviceId: "dev-admin" } });
  await adminExt.type("room_registered");

  const roomBob = relay.rooms.peek("room-bob");
  const roomAdmin = relay.rooms.peek("room-admin");
  roomBob.dialogs = { "dlg-1": { dialogId: "dlg-1", kind: "multiselect", title: "Bob secret", startedAt: ts, answerable: true } };

  // Connect admin viewer declaring all relevant caps.
  const v = client(relay.viewerPort);
  t.after(() => v.close());
  await v.opened;
  v.send({
    type: "auth", role: "viewer", token: "vt", proto: 5,
    caps: ["room.attention", "room.dialogs", "dialog.respond", "dialog.multiselect", "room.inbox", "room.schedule", "session.purge"],
  });
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  assert.equal(auth.devices.some(d => d.id === "dev-bob"), false, "auth_result must exclude bob devices");
  assert.equal(auth.inbox.some(e => e.accountId === "bob"), false, "auth_result must exclude bob inbox");
  assert.equal(auth.inbox.some(e => e.accountId === "admin"), true, "auth_result includes primed admin inbox");

  // deviceSnapshot strictly scopes by accountId and fails closed on empty string.
  assert.equal(relay.rooms.deviceSnapshot("admin").some(d => d.id === "dev-bob"), false);
  assert.equal(relay.rooms.deviceSnapshot("bob").some(d => d.id === "dev-admin"), false);
  assert.deepEqual(relay.rooms.deviceSnapshot(""), []);

  // All room-addressed viewer operations into room-bob fail with no_room.
  v.send({ type: "subscribe", id: "sub-bob", room: "room-bob" });
  const subErr = await v.type("error", f => f.id === "sub-bob");
  assert.equal(subErr.code, "no_room");

  for (const [id, frame] of [
    ["m-bob", { type: "command", command: "prompt", id: "m-bob", room: "room-bob", args: { message: "hi", cid: "m-bob" } }],
    ["c-bob", { type: "command", id: "c-bob", room: "room-bob", command: "get_state" }],
    ["d-bob", { type: "dialog_answer", id: "d-bob", room: "room-bob", dialogId: "dlg-1", action: "allow" }],
    ["a-bob", { type: "command", command: "abort", id: "a-bob", room: "room-bob" }],
    ["s1-bob", { type: "dialog_answer_switch", id: "s1-bob", room: "room-bob", enabled: true }],
    ["s2-bob", { type: "ask_user_switch", id: "s2-bob", room: "room-bob", enabled: true }],
    ["s3-bob", { type: "approval_gate_switch", id: "s3-bob", room: "room-bob", enabled: true, tier: "list" }],
  ]) {
    v.send(frame);
    const ack = await v.type("ack", f => f.id === id);
    assert.equal(ack.ok, false, id);
    assert.equal(ack.code, "no_room", id);
  }

  // Admin switches on room-admin must not push to room-bob or mutate shared accountSwitches.
  for (const [id, frame] of [
    ["s1-adm", { type: "dialog_answer_switch", id: "s1-adm", room: "room-admin", enabled: true }],
    ["s2-adm", { type: "ask_user_switch", id: "s2-adm", room: "room-admin", enabled: true }],
    ["s3-adm", { type: "approval_gate_switch", id: "s3-adm", room: "room-admin", enabled: true, tier: "high-risk" }],
  ]) {
    v.send(frame);
    const ack = await v.type("ack", f => f.id === id);
    assert.equal(ack.ok, true, id);
  }
  assert.equal(roomAdmin.dialogRemoteAnswer, true);
  assert.equal(roomAdmin.askUserEnabled, true);
  assert.equal((await adminExt.type("approval_gate_switch")).enabled, true);
  assert.equal(roomAdmin.approvalGateSwitch, undefined);
  assert.equal(roomBob.dialogRemoteAnswer, undefined);
  assert.equal(roomBob.askUserEnabled, undefined);
  assert.equal(roomBob.approvalGateSwitch, undefined);
  assert.equal(relay.rooms.accountSwitches.dialogRemoteAnswer, undefined);
  assert.equal(relay.rooms.accountSwitches.askUserEnabled, undefined);
  assert.equal(relay.rooms.accountSwitches.approvalGateSwitch, undefined);
  assert.equal(relay.rooms.accountSwitchesFor("admin").dialogRemoteAnswer, true);
  assert.equal(relay.rooms.accountSwitchesFor("bob").dialogRemoteAnswer, undefined);

  // Add mock viewers for bob, admin, and missing-accountId to inspect broadcasts.
  const bobFrames = [];
  const adminFrames = [];
  const missingFrames = [];
  const caps = new Set(["room.attention", "room.dialogs", "dialog.respond", "dialog.multiselect", "room.inbox"]);
  const bobMock = { readyState: 1, bufferedAmount: 0, _state: { accountId: "bob", caps }, send: s => bobFrames.push(JSON.parse(s)) };
  const adminMock = { readyState: 1, bufferedAmount: 0, _state: { accountId: "admin", caps }, send: s => adminFrames.push(JSON.parse(s)) };
  const missingMock = { readyState: 1, bufferedAmount: 0, _state: { caps }, send: s => missingFrames.push(JSON.parse(s)) };
  relay.rooms.viewers.add(bobMock);
  relay.rooms.viewers.add(adminMock);
  relay.rooms.viewers.add(missingMock);
  t.after(() => {
    relay.rooms.viewers.delete(bobMock);
    relay.rooms.viewers.delete(adminMock);
    relay.rooms.viewers.delete(missingMock);
  });

  // broadcastRoomAttention and broadcastRoomWaiting stay strictly scoped to bob.
  roomBob.lastTurnEnd = { kind: "done", at: ts + 10 };
  broadcastRoomAttention(relay.rooms, roomBob, relay.cfg);
  broadcastRoomWaiting(relay.rooms, roomBob, relay.cfg);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.ok(bobFrames.some(f => f.type === "room_attention" && f.room === "room-bob"));
  assert.ok(bobFrames.some(f => f.type === "room_waiting" && f.room === "room-bob"));
  assert.equal(adminFrames.some(f => f.type === "room_attention" && f.room === "room-bob"), false);
  assert.equal(adminFrames.some(f => f.type === "room_waiting" && f.room === "room-bob"), false);
  assert.equal(missingFrames.some(f => f.type === "room_attention" || f.type === "room_waiting"), false);

  // syncInboxDialogs uses only bob viewers for answerable/canMulti.
  relay.rooms.viewers.delete(bobMock);
  relay.rooms.syncInboxDialogs(roomBob);
  const bobDlg = relay.inbox.roomEntries("bob", "room-bob").find(e => e.key === "dialog:room-bob:dlg-1");
  assert.equal(bobDlg.answerable, false, "admin dialog.respond cap must not grant answerable on bob inbox entry");
  relay.rooms.viewers.add(bobMock);

  // inbox_update removed keys stay strictly scoped per accountId even when both accounts share a key.
  relay.inbox.upsert({ key: "turn:shared-key", accountId: "admin", roomId: "room-admin", deviceId: "dev-admin", kind: "done", subkind: "turn", at: ts + 15 });
  relay.inbox.upsert({ key: "turn:shared-key", accountId: "bob", roomId: "room-bob", deviceId: "dev-bob", kind: "done", subkind: "turn", at: ts + 15 });
  relay.rooms._flushInbox();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  adminFrames.length = 0;
  bobFrames.length = 0;
  missingFrames.length = 0;
  relay.inbox.remove("bob", "turn:shared-key", "resolved", ts + 20);
  relay.rooms._flushInbox();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const roster = f => f.type === "update" && f.op === "roster";
  const dropped = f => roster(f) && (f.data.kind === "snapshot"
    ? !f.data.inbox.some(e => e.key === "turn:shared-key")
    : f.data.inbox?.removed.includes("turn:shared-key"));
  assert.ok(bobFrames.some(dropped));
  assert.equal(adminFrames.some(dropped), false);
  assert.equal(missingFrames.some(roster), false);
  assert.equal(relay.inbox.roomEntries("admin", "room-admin").some(e => e.key === "turn:shared-key"), true);

  // restoreScheduledRoom, schedule.create, and canRemove fail closed on missing/mismatched accountId.
  assert.equal(relay.rooms.restoreScheduledRoom({ roomId: "room-bob", deviceId: "dev-bob", accountId: "" }), null);
  assert.equal(relay.rooms.restoreScheduledRoom({ roomId: "room-bob", deviceId: "dev-bob", accountId: "admin" }), null);
  assert.equal(relay.schedule.create("", { roomId: "room-bob", text: "x", segment: "steer", kind: "once", at: ts + 60000 }).code, "no_room");
  assert.equal(canRemove(relay.rooms, "admin", "dev-bob", "room-bob"), false);
  roomBob.online = false;
  assert.equal(canRemove(relay.rooms, "admin", "dev-bob", "room-bob"), false);
  assert.equal(canRemove(relay.rooms, "", "dev-bob", "room-bob"), false);
  roomBob.accountId = "";
  assert.equal(canRemove(relay.rooms, "admin", "dev-bob", "room-bob"), false);
  assert.equal(relay.schedule.create("admin", { roomId: "room-bob", text: "x", segment: "steer", kind: "once", at: ts + 60000 }).code, "no_room");
  assert.equal(bobExt.frames.some(f => f.type === "message" || f.type === "command" || f.type === "dialog_answer" || f.type === "abort"), false);
});

test("an unavailable device registry pauses token login and rotation without erasing the pairing", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const admin = await authedViewer(relay);
  t.after(() => admin.close());
  const { result } = await pairDevice(relay, admin, { id: DEV });
  assert.ok(result.ok);
  const reviewed = revokeRegistration(relay, "locked", ADMIN_TOKEN, DEV);
  assert.ok(reviewed.params.ifPairRef);
  const source = relay.index._tokensFile("admin");
  const valid = fs.readFileSync(source);
  fs.appendFileSync(source, '{"private":"unavailable"}\n');
  const damaged = fs.readFileSync(source);
  const pending = await tokenLocal(relay, DEV, result.deviceToken);
  assert.equal(pending.auth.ok, false);
  assert.equal(pending.auth.code, "server_error");
  assert.equal(pending.auth.retryable, true);
  assert.equal(JSON.stringify(pending.auth).includes("private"), false);
  assert.ok(relay.index.credentials.readPending);
  admin.send(reviewed);
  assert.equal((await admin.type("result", f => f.id === "locked")).error.code, "server_error");
  assert.deepEqual(fs.readFileSync(source), damaged);
  fs.writeFileSync(source, valid);
  const restored = await tokenLocal(relay, DEV, result.deviceToken);
  t.after(() => restored.c.close());
  assert.ok(restored.auth.ok);
  assert.equal(relay.index.credentials.readPending, false);
});

for (const registry of ["account", "device"]) {
  test("a running relay recovers " + registry + " registrations on the same paired login after a storage error", async t => {
    const relay = await boot();
    t.after(async () => {
      await relay.close();
      fs.rmSync(relay.cfg.dataDir, { recursive: true, force: true });
    });
    const viewer = await authedViewer(relay);
    t.after(() => viewer.close());
    const { result } = await pairDevice(relay, viewer, { id: DEV });
    assert.equal(result.ok, true);
    const online = await tokenLocal(relay, DEV, result.deviceToken);
    t.after(() => online.c.close());
    assert.ok(online.auth.ok);
    registerDevice(online.c, { id: DEV });
    await online.c.type("room_list", msg => msg.devices.some(d => d.id === DEV && d.online));
    const file = registry === "device" ? relay.index._devicesFile("admin") : path.join(relay.index.dir, "index.jsonl");
    const good = fs.readFileSync(file);
    const marker = "LOCAL_SAMPLE_DO_NOT_DISCLOSE";
    fs.appendFileSync(file, JSON.stringify({ kind: registry, name: marker }) + "\n");
    const broken = fs.readFileSync(file);
    const retry = await tokenLocal(relay, DEV, result.deviceToken);
    t.after(() => retry.c.close());
    assert.equal(retry.auth.ok, false);
    assert.equal(retry.auth.code, "server_error");
    assert.equal(retry.auth.retryable, true);
    assert.equal(JSON.stringify(retry.auth).includes(marker), false);
    assert.ok(relay.index.credentials.readPending);
    assert.deepEqual(fs.readFileSync(file), broken);
    fs.writeFileSync(file, good);
    const same = await tokenLocal(relay, DEV, result.deviceToken);
    t.after(() => same.c.close());
    assert.ok(same.auth.ok);
    assert.equal(relay.index.credentials.readPending, false);
    assert.equal(relay.index.sessionPolicy("admin", DEV).mode, "all");
    assert.deepEqual(fs.readFileSync(file), good);
  });
}

test("a lost code reply, concurrent replacement and explicit cancellation leave no orphan pairing codes", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(() => relay.close());
  const a = await authedViewer(relay), b = await authedViewer(relay);
  t.after(() => { a.close(); b.close(); });
  const request = (viewer, frame) => {
    viewer.send(frame);
    return viewer.type("result", message => message.id === frame.id);
  };
  const code = issuePairing(relay, "first", ADMIN_TOKEN, { name: "One" });
  const first = (await request(a, code)).data;
  assert.ok(first.serverTime < first.expiresAt);
  assert.equal(first.accountId, "admin");
  assert.equal(first.boot, relay.rooms.boot);
  const retry = (await request(b, { ...code, id: "recover" })).data;
  assert.equal(retry.pairRef, first.pairRef);
  assert.equal(retry.code, first.code);
  assert.equal(retry.expiresAt, first.expiresAt);
  for (const [id, change, expected] of [
    ["denied", { adminToken: undefined }, "admin_required"],
    ["different", { params: { ...code.params, name: "Two" } }, "idempotency_conflict"],
    ["restart", { params: { ...code.params, ifBoot: "other" } }, "stale_generation"],
    ["other", { params: { ...code.params, ifAccountId: "other" } }, "session_switched"],
    ["malformed", { params: { ...code.params, code: "unused" } }, "bad_args"],
  ]) {
    const rejected = await request(b, { ...code, id, ...change });
    assert.equal(rejected.error.code, expected);
    assert.equal(JSON.stringify(rejected).includes(first.code), false);
  }
  const replacement = { replacePairRef: first.pairRef };
  const results = await Promise.all([
    request(a, issuePairing(relay, "r1", ADMIN_TOKEN, replacement)),
    request(b, issuePairing(relay, "r2", ADMIN_TOKEN, replacement)),
  ]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.find(r => !r.ok).error.code, "pair_invalid");
  const next = results.find(r => r.ok).data;
  assert.notEqual(next.code, first.code);
  assert.equal((await request(a, { ...code, id: "no_reissue" })).error.code, "already_applied");
  const cancel = { ...issuePairing(relay, "cancel", ADMIN_TOKEN, { pairRef: next.pairRef }), op: "pairings.cancel" };
  assert.equal((await request(b, { ...cancel, adminToken: undefined, id: "no_proof" })).error.code, "admin_required");
  const ended = await request(a, cancel);
  assert.deepEqual(ended.data, { accountId: "admin", boot: relay.rooms.boot, pairRef: next.pairRef, cancelled: true });
  assert.deepEqual((await request(b, { ...cancel, id: "retry_cancel" })).data, ended.data);
  for (const old of [first, next]) {
    const clientSocket = client(relay.localPort);
    t.after(() => clientSocket.close());
    await clientSocket.opened;
    clientSocket.send({ type: "pair", proto: 5, code: old.code, device: { name: "Unused", platform: "linux" } });
    const result = await clientSocket.type("pair_result");
    assert.equal(result.ok, false);
    assert.equal(result.code, "pair_invalid");
  }
  for (const viewer of [a,b]) {
    const broadcasts = viewer.frames.filter(f => f.type !== "result");
    for (const offer of [first, next]) {
      assert.equal(JSON.stringify(broadcasts).includes(offer.code), false);
      assert.equal(JSON.stringify(broadcasts).includes(offer.code.replace("-", "")), false);
    }
  }
});

test("a delayed revocation cannot disconnect a newer pairing of the same computer, even with the original request key", async t => {
  const relay = await boot();
  const viewer = await authedViewer(relay);
  t.after(() => viewer.close());
  t.after(() => relay.close());
  const register = async token => {
    const { result } = await pairDevice(relay, viewer, { id: DEV, name: "Office PC" }, token);
    assert.equal(result.ok, true);
    return result.deviceToken;
  };
  const previous = await register();
  const stale = revokeRegistration(relay, "earlier", ADMIN_TOKEN, DEV);
  assert.ok(stale.params.ifPairRef);
  const fresh = await register(previous);
  const current = revokeRegistration(relay, "current", ADMIN_TOKEN, DEV);
  assert.notEqual(current.params.ifPairRef, stale.params.ifPairRef);
  viewer.send(stale);
  assert.equal((await viewer.type("result", f => f.id === stale.id)).error.code, "access_changed");
  const live = await tokenLocal(relay, DEV, fresh);
  t.after(() => live.c.close());
  assert.equal(live.auth.ok, true);
  viewer.send(current);
  const result = await viewer.type("result", f => f.id === current.id);
  assert.equal(result.ok, true);
  assert.equal(result.data.pairRef, current.params.ifPairRef);
  assert.equal(result.data.revoked, 1);
  const restored = await register();
  viewer.send({ ...current, id: "retry" });
  assert.deepEqual((await viewer.type("result", f => f.id === "retry")).data, result.data);
  const verified = await tokenLocal(relay, DEV, restored);
  t.after(() => verified.c.close());
  assert.equal(verified.auth.ok, true);
});

test("retired pairing and device commands have no write path", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const viewer = await authedViewer(relay);
  t.after(() => viewer.close());
  for (const type of ["pair_create", "device_revoke"]) {
    viewer.send({ type, id: type, deviceId: DEV, adminToken: ADMIN_TOKEN });
    assert.equal((await viewer.type("error", f => f.id === type)).code, "unknown_type");
  }
});

test("device status reflects one account's own windows, bridges and unregistered sessions in one room pass", () => {
  const index = {
    listDevices: accountId => [{ id: "shared", name: accountId + " saved", projects: ["/saved"] }],
    deviceMembership: () => new Set(["shared"]),
    hasDeviceToken: () => false,
  };
  const devices = new Map([["shared", { accountId: "secondary", name: "Online", online: true, projects: ["/active"] }]]);
  let visits = 0;
  const rooms = { map: { *values() {
    visits++;
    yield { id: "owned", accountId: "secondary", deviceId: "shared", local: {}, online: true };
    yield { id: "fallback", accountId: "secondary", online: true };
  } } };
  const first = buildDeviceList(index, devices, rooms, "admin");
  assert.equal(first.length, 1);
  assert.equal(visits, 1);
  assert.equal(first[0].name, "admin saved");
  assert.equal(first[0].accountId, "admin");
  assert.equal(first[0].online, false);
  assert.equal(first[0].bridgeOnline, false);
  assert.deepEqual(first[0].projects, ["/saved"]);
  assert.deepEqual(deviceCounts(index, devices, "admin"), { online: 0, total: 1, unavailable: false });
  const second = buildDeviceList(index, devices, rooms, "secondary");
  assert.equal(visits, 2);
  assert.equal(second.length, 2);
  assert.equal(second[0].name, "Online");
  assert.equal(second[0].bridgeOnline, true);
  assert.equal(second[0].online, true);
  assert.deepEqual(second[1], { id: UNREGISTERED_DEVICE, online: true });
  assert.deepEqual(deviceCounts(index, devices, "secondary"), { online: 1, total: 1, unavailable: false });
});
