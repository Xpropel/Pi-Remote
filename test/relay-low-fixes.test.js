"use strict";
/**
 * Minimal regression tests for relay low-5/9/10/12/13/14/19/20/21/22/23/24/25/26.
 * (low-18 static read errors/streaming live in test/web-static.test.js.)
 *
 * Unit tests plus minimal real startRelay topology, no UI/e2e.
 * Also covers findings/relay.md R-3 (room state cache entry/byte caps),
 * R-5 (sessions.list binds to socket accountId and rejects viewer-supplied accountId),
 * and serverless mode §2.3 (warnMissingWebRoot warns without blocking startup).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const WebSocket = require("ws");

const { startRelay, warnMissingWebRoot } = require("../relay/server.js");
const { helloVersionError } = require("../relay/wire.js");
const { dedupeKeyOf, armWaiter, COMMAND_RECONCILE_GRACE_MS } = require("../relay/commands.js");
const { normPath, cwdAllowed, underRoots } = require("../relay/devices.js");
const { PrefsStore } = require("../relay/prefs.js");
const { createNotifier } = require("../relay/notify.js");
const { UsageBroker, validateUsageSnapshot } = require("../relay/usage.js");
const { HostRequests } = require("../relay/api/host.js");
const PROTOCOL = require("../relay/protocol.json");

const LOCAL_TOKEN = "test-local-token-lowfix-01";
const VIEWER_TOKEN = "test-viewer-token-lowfix-02";
const ADMIN_TOKEN = "test-admin-token-lowfix-03";

function tmpDir(prefix = "pi-relay-low-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
    flushIntervalMs: 10,
    perMessageDeflate: false,
    ...overrides,
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    const frames = [];
    const waiters = [];
    const closed = new Promise((r) => ws.once("close", (code) => r(code)));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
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
    ws.once("error", reject);
    ws.once("open", () => resolve({
      ws,
      frames,
      closed,
      send(obj) { ws.send(JSON.stringify(obj)); },
      wait(pred, ms = 3000, what = "frame") {
        const hit = frames.find((f) => !f.__taken && pred(f));
        if (hit) { hit.__taken = true; return Promise.resolve(hit); }
        return new Promise((res, rej) => {
          const w = { pred };
          w.timer = setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            rej(new Error(`Timed out waiting for ${what}; received ${frames.map((f) => f.type).join(",")}`));
          }, ms);
          w.resolve = (m) => { m.__taken = true; res(m); };
          waiters.push(w);
        });
      },
      type(t, pred = () => true, ms) { return this.wait((f) => f.type === t && pred(f), ms, t); },
      close() { try { ws.terminate(); } catch {} },
    }));
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return port;
}

/* ---------------- low-5: dataDir process lock ---------------- */

test("low-5: second relay on same dataDir is rejected; restart works after close releases lock", async (t) => {
  const dir = tmpDir("pi-low5-");
  const relay = await boot({ dataDir: dir });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(fs.existsSync(path.join(dir, ".relay.lock")), true, "lock file created on start");
  await assert.rejects(boot({ dataDir: dir }), /Data directory.*already in use/i, "duplicate start on same dataDir must fail");

  await relay.close();
  assert.equal(fs.existsSync(path.join(dir, ".relay.lock")), false, "close removes lock file");
  const again = await boot({ dataDir: dir });
  await again.close();
});

test("low-5: stale lock reclaimed when pid is dead; rejected when live process holds lock", async (t) => {
  const dir = tmpDir("pi-low5-stale-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".relay.lock"), JSON.stringify({ pid: 99999999, at: 1 }) + "\n");
  const relay = await boot({ dataDir: dir });
  assert.equal(relay.localPort > 0, true, "stale lock reclaimed");
  await relay.close();

  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  try {
    await sleep(30);
    assert.ok(child.pid > 0);
    fs.writeFileSync(path.join(dir, ".relay.lock"), JSON.stringify({ pid: child.pid, at: Date.now() }) + "\n");
    await assert.rejects(boot({ dataDir: dir }), new RegExp("pid " + child.pid), "live pid lock must reject and report holder pid");
  } finally {
    try { child.kill(); } catch {}
    await new Promise((r) => { child.once("exit", r); setTimeout(r, 500); });
  }
});

test("relay CLI releases its own data lock on SIGTERM and SIGINT before exiting", {
  skip: process.platform === "win32" && "Windows terminates child processes without POSIX signal delivery",
  timeout: 20000,
}, async (t) => {
  const dir = tmpDir("pi-relay-signal-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Keep user config, tokens, accounts and ports out of the subprocess.
  fs.cpSync(path.join(__dirname, "../relay"), path.join(dir, "relay"), {
    recursive: true, filter: (file) => path.basename(file) !== "config.json",
  });
  const localPort = await freePort();
  let viewerPort = await freePort();
  while (viewerPort === localPort) viewerPort = await freePort();
  const env = {
    NODE_PATH: path.join(__dirname, "../node_modules"),
    PI_REMOTE_LOCAL_HOST: "127.0.0.1", PI_REMOTE_VIEWER_HOST: "127.0.0.1",
    PI_REMOTE_LOCAL_PORT: String(localPort), PI_REMOTE_VIEWER_PORT: String(viewerPort),
    PI_REMOTE_LOCAL_TOKEN: LOCAL_TOKEN, PI_REMOTE_VIEWER_TOKEN: VIEWER_TOKEN, PI_REMOTE_ADMIN_TOKEN: ADMIN_TOKEN,
  };
  const lock = path.join(dir, "data", "rooms", ".relay.lock");
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const child = spawn(process.execPath, ["relay/server.js"], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    const exited = require("node:events").once(child, "exit");
    try {
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      for (let i = 0; i < 250 && child.exitCode === null && !output.includes("relay started"); i++) await sleep(20);
      assert.match(output, /relay started/);
      assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).pid, child.pid);
      const viewer = await wsClient(viewerPort);
      child.kill(signal);
      assert.deepEqual(await exited, [0, null]);
      await viewer.closed;
      assert.equal(fs.existsSync(lock), false, signal + " left a stale lock");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }
});

/* ---------------- low-9: protocol doc sync/dedupe contract ---------------- */

test("low-9: protocol/relay-sync.md documents sync.v3, dedupeKey, version handshake, and prefs/usage arbitration", () => {
  const doc = fs.readFileSync(path.join(__dirname, "..", "protocol", "relay-sync.md"), "utf8");
  for (const word of ["sync.v3", "dedupeKey", "command_accepted", "COMMAND_RECONCILE_GRACE_MS", "minProto", "baseRev", "requestId"]) {
    assert.ok(doc.includes(word), "protocol doc missing " + word);
  }
  assert.match(doc, /merges fields/, "prefs section documents per-field merge");
});

/* ---------------- low-10: dedupe key binds command + args ---------------- */

test("low-10 (verified): dedupe key binds scope/command/args hash/client key", () => {
  assert.notEqual(
    dedupeKeyOf("room-1", "get_state", {}, "k"),
    dedupeKeyOf("room-1", "get_sessions", {}, "k"),
    "different commands must not collide",
  );
  assert.notEqual(
    dedupeKeyOf("room-1", "get_state", { a: 1 }, "k"),
    dedupeKeyOf("room-1", "get_state", { a: 2 }, "k"),
    "different args must not collide",
  );
  assert.notEqual(dedupeKeyOf("room-1", "get_state", {}, "k"), dedupeKeyOf("room-2", "get_state", {}, "k"), "scope enters key");
  assert.equal(
    dedupeKeyOf("room-1", "prompt", { text: "hi", cid: "c1" }, "k"),
    dedupeKeyOf("room-1", "prompt", { cid: "c1", text: "hi" }, "k"),
    "arg key order does not affect hash",
  );
});

/* ---------------- low-12: reject explicit proto < minProto ---------------- */

test("low-12: both ports and both pairing entries require the exact numeric protocol", async t => {
  assert.equal(helloVersionError({ proto: PROTOCOL.proto }), null);
  const relay = await boot();
  t.after(() => relay.close());
  for (const proto of [undefined, null, PROTOCOL.proto - 1, PROTOCOL.proto + 1, "5", true, {}]) {
    assert.equal(helloVersionError({ proto }).code, "unsupported_protocol");
    for (const [port, role, type] of [
      [relay.viewerPort, "viewer", "auth"], [relay.localPort, "local", "auth"],
      [relay.localPort, "local", "pair"], [relay.localPort, "local", "pair_request"],
    ]) {
      const client = await wsClient(port);
      client.send({ type, role, token: role === "viewer" ? VIEWER_TOKEN : LOCAL_TOKEN, proto });
      const rejected = await client.type(type + "_result");
      assert.deepEqual([rejected.ok, rejected.code, rejected.proto], [false, "unsupported_protocol", 5]);
      assert.equal(await client.closed, 4003);
    }
  }
});

/* ---------------- low-13: duplicate port guard ---------------- */

test("low-13: equal localPort and viewerPort rejected before listen", async (t) => {
  const dir = tmpDir("pi-low13-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  await assert.rejects(
    boot({ dataDir: dir, localPort: port, viewerPort: port }),
    /cannot use the same port/i,
    "must report config error before listen rather than EADDRINUSE",
  );
});

/* ---------------- low-14: keep-alive HTTP must not stall close ---------------- */

test("low-14: relay.close() completes promptly even with half-open HTTP keep-alive socket", async (t) => {
  const dir = tmpDir("pi-low14-");
  const relay = await boot({ dataDir: dir });
  const sock = net.connect(relay.viewerPort, "127.0.0.1");
  t.after(() => { try { sock.destroy(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });
  // Partial request leaves server considering socket open
  sock.write("GET / HTTP/1.1\r\nHost: test\r\n");
  await sleep(50);
  const started = Date.now();
  await Promise.race([
    relay.close(),
    sleep(1500).then(() => { throw new Error("relay.close() stalled on HTTP keep-alive"); }),
  ]);
  assert.ok(Date.now() - started < 1200, "close should finish within grace window, took " + (Date.now() - started) + "ms");
});

/* ---------------- low-20: post-timeout reconcile window ---------------- */

test("low-20: timed-out command stays in reconcile window until timer fires", async () => {
  const frames = [];
  const ws = { readyState: 1, bufferedAmount: 0, send(data) { frames.push(JSON.parse(data)); } };
  const rooms = { commandWaiters: new Map(), dedupe: new Map() };
  let settled = 0;
  const entry = {
    wireId: "w-low20", room: { id: "r-low20" }, command: "delete_session",
    timeoutMs: 25, waiters: [{ ws, origId: "q-low20", timer: null }],
    done: false, result: null, key: null, at: Date.now(),
    onSettle() { settled++; },
  };
  rooms.commandWaiters.set(entry.wireId, entry);
  armWaiter(rooms, entry, entry.waiters[0], {});
  await sleep(80);

  assert.equal(frames.length, 1);
  assert.equal(frames[0].code, "timeout");
  assert.equal(settled, 1, "onSettle still fires on timeout");
  assert.equal(entry._timedOut, true);
  assert.equal(entry._settled, true);
  assert.equal(rooms.commandWaiters.get(entry.wireId), entry, "entry retained for late results");
  assert.ok(entry._reconcileTimer, "reconcile timer armed");
  assert.ok(COMMAND_RECONCILE_GRACE_MS >= 1000);

  clearTimeout(entry._reconcileTimer);
  rooms.commandWaiters.delete(entry.wireId);
});

/* ---------------- usage: low-21 / 22 / 23 ---------------- */

function usageSnapshot(overrides = {}) {
  const day = "2026-10-20";
  return {
    v: "usage.activity.v1",
    deviceId: "usage",
    generatedAt: Date.parse(day + "T04:00:00Z"),
    timezone: { id: "Asia/Shanghai", offsetMinutes: 480 },
    range: { firstDay: day, lastDay: day, days: 1 },
    days: [{
      date: day,
      tokens: { total: 10, input: 8, output: 2, cacheRead: 0, cacheWrite: 0 },
      messages: { user: 1, assistant: 1 },
      sessions: 1,
    }],
    summary: {
      totals: { tokens: 10, messagesUser: 1, messagesAssistant: 1, sessions: 1, activeDays: 1 },
      streaks: { current: 1, longest: 1 },
      peaks: { tokens: { date: day, value: 10 }, messages: { date: day, value: 1 } },
      models: [],
      modelsWindowDays: 30,
    },
    coverage: { files: 1, parsedFiles: 1, cacheHitFiles: 0, skippedFiles: 0, truncated: false, errors: 0, scanMs: 1, source: "pi-sessions" },
    cache: { hit: false, generatedFrom: "full" },
    ...overrides,
  };
}

const usageGrant = "e".repeat(32);
function usageHarness() {
  const dir = tmpDir("pi-low-usage-");
  const index = { dir, getDeviceRow() { return { id: "usage" }; } };
  const devices = new Map();
  const host = new HostRequests({ config: {}, devices, index });
  const broker = new UsageBroker({ index, devices, host });
  const frames = [];
  const computer = {
    readyState: 1, _state: { accountId: "admin", connId: "one" }, _deviceId: "usage",
    send(text) { frames.push(JSON.parse(text)); },
  };
  devices.set("usage", { id: "usage", accountId: "admin", conn: computer, online: true });
  const read = force => {
    const replies = [];
    const reader = { replies, reply: data => replies.push(data), fail: code => replies.push({ code }) };
    broker.read("admin", { deviceId: "usage", force, accessRevision: usageGrant }, reader);
    return reader;
  };
  const reply = (requestId, socket = computer) => host.receive(socket, {
    type: "usage_snapshot", deviceId: "usage", ok: true, requestId, snapshot: usageSnapshot(),
  });
  return { dir, broker, host, frames, read, computer, reply };
}

test("low-21: usage reports are fresh only on the computer connection that produced them", t => {
  const { dir, broker, read, computer, frames, reply } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = read(false);
  reply(frames[0].requestId);
  assert.equal(first.replies[0].stale, false);
  assert.equal(read(false).replies[0].stale, false);
  assert.equal(frames.length, 1);
  computer.readyState = 3;
  assert.equal(read(false).replies[0].stale, true);
  computer.readyState = 1;
  computer._state.connId = "new";
  assert.equal(read(false).replies.length, 0);
  assert.equal(frames.length, 2);
});

test("low-22: only the correct refresh from the current registered computer resolves a reader", t => {
  const { dir, broker, computer, frames, read, reply } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { replies } = read(true);
  assert.equal(frames.length, 1);
  const requestId = frames[0].requestId;
  reply(undefined);
  reply("wrong");
  reply(requestId, { ...computer });
  assert.equal(replies.length, 0);
  assert.equal(broker.pending.size, 1);
  reply(requestId);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].stale, false);
  assert.equal(broker.pending.size, 0);
});

test("low-23: rejects usage summary inconsistent with days (types/totals/peaks/streaks)", () => {
  const base = usageSnapshot();
  assert.equal(validateUsageSnapshot(base).ok, true, "valid snapshot passes");

  const tooBig = JSON.parse(JSON.stringify(base));
  tooBig.summary.totals.tokens = 999;
  const big = validateUsageSnapshot(tooBig);
  assert.equal(big.ok, false);
  assert.ok(big.errors.some((e) => e.includes("inconsistent with days")), big.errors.join(";"));

  const badType = JSON.parse(JSON.stringify(base));
  badType.summary.totals.tokens = "10";
  const typed = validateUsageSnapshot(badType);
  assert.equal(typed.ok, false);
  assert.ok(typed.errors.some((e) => e.includes("invalid usage snapshot")), typed.errors.join(";"));

  const badStreak = JSON.parse(JSON.stringify(base));
  badStreak.summary.streaks = { current: 5, longest: 1 };
  assert.equal(validateUsageSnapshot(badStreak).ok, false, "current > longest is invalid");

  const badPeak = JSON.parse(JSON.stringify(base));
  badPeak.summary.peaks.tokens = { date: "2020-01-01", value: 1 };
  const peak = validateUsageSnapshot(badPeak);
  assert.equal(peak.ok, false);
  assert.ok(peak.errors.some((e) => e.includes("date not in days")), peak.errors.join(";"));

  const badPeakValue = JSON.parse(JSON.stringify(base));
  badPeakValue.summary.peaks.tokens.value = 999;
  const peakValue = validateUsageSnapshot(badPeakValue);
  assert.equal(peakValue.ok, false);
  assert.ok(peakValue.errors.some((e) => e.includes("inconsistent with days")), peakValue.errors.join(";"));
});

/* ---------------- low-24: no fake turn_done with zero messages ---------------- */

test("low-24: agent_settled without an assistant result sends nothing", () => {
  const calls = [];
  const notifier = createNotifier(
    { notifyWebhookUrl: "http://127.0.0.1:9/lowfix-topic", notifyEvents: { turn_done: true, turn_error: true, dialog_waiting: true } },
    {
      log: () => {},
      fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
    },
  );
  const room = { id: "room-low24", label: "Test" };
  notifier.observe(room, { type: "agent_start" });
  notifier.observe(room, { type: "agent_settled" });
  assert.equal(calls.length, 0, "no messages observed means no fake turn_done");

  // Seeing a question does not show that the user received an answer.
  notifier.observe(room, { type: "agent_start" });
  notifier.observe(room, { type: "message_end", message: { role: "user" } });
  notifier.observe(room, { type: "agent_settled" });
  assert.equal(calls.length, 0, "user-only runs have no confirmed result");
  notifier.observe(room, { type: "agent_start" });
  notifier.observe(room, { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
  notifier.observe(room, { type: "agent_settled" });
  assert.deepEqual(calls.map((c) => c.kind), ["turn_done"]);
});

/* ---------------- low-25: partial prefs subset merges fields ---------------- */

test("low-25: prefs partial subset merges fields without clearing existing values; stale baseRev uses arrival order", () => {
  const dir = tmpDir("pi-low25-");
  try {
    const store = new PrefsStore(dir);
    const base = { theme: "sea", chrome: "codex", font: "inter", size: 14, mono: "system" };
    assert.equal(store.set("admin", { ...base }, 1000, 0).rev, 1);
    const r2 = store.set("admin", { mobileNav: "drawer" }, 2000, 1);
    assert.equal(r2.rev, 2);
    assert.deepEqual(r2.subset, { ...base, mobileNav: "drawer" }, "sending mobileNav keeps existing 5 fields");

    const r3 = store.set("admin", { size: 16 }, 3000, 1); // stale baseRev (current is 2)
    assert.equal(r3.rev, 3);
    assert.equal(r3.subset.theme, "sea", "theme preserved");
    assert.equal(r3.subset.size, 16, "updated field applied");
    assert.equal(r3.subset.mobileNav, "drawer", "other fields preserved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- low-26: root path / normalization ---------------- */

test("low-26: root path / matches project/browse root instead of normalizing to empty string", () => {
  assert.equal(normPath("/", "linux"), "/");
  assert.equal(normPath("///", "linux"), "/");
  assert.equal(normPath("", "linux"), "", "empty remains empty");
  assert.equal(normPath("/srv/X//", "linux"), "/srv/X", "strips trailing slashes as before");
  assert.equal(cwdAllowed(["/"], "/", "linux"), true, "root / allowed when project root is /");
  assert.equal(cwdAllowed(["/"], "/srv", "linux"), false, "cwdAllowed stays exact match");
  assert.equal(underRoots(["/"], "/tmp/anywhere", "linux"), true, "any path allowed under /");
  assert.equal(underRoots(["/"], "/", "linux"), true);
});

/* ---------------- low-19: failed room switch preserves original subscription ---------------- */

test("low-19: failed room switch (room_full) keeps original subscription; successful switch unsubscribes old room", async (t) => {
  const relay = await boot({ maxViewersPerRoom: 1 });
  const a = await wsClient(relay.viewerPort);
  const b = await wsClient(relay.viewerPort);
  t.after(async () => {
    a.close();
    b.close();
    await relay.close();
  });

  const roomA = relay.rooms.get("low19-a");
  const roomB = relay.rooms.get("low19-b");
  const roomC = relay.rooms.get("low19-c");

  for (const client of [a, b]) {
    client.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN });
    assert.equal((await client.type("auth_result")).ok, true);
  }

  b.send({ type: "subscribe", room: roomB.id });
  await b.type("subscribed");
  a.send({ type: "subscribe", room: roomA.id });
  await a.type("subscribed");
  const aServer = [...roomA.viewers][0];
  assert.ok(aServer, "A joined roomA");
  assert.equal(roomA.viewers.size, 1);
  assert.equal(roomB.viewers.size, 1);
  roomA.resendWaiters = [aServer];

  a.send({ type: "subscribe", room: roomB.id });
  const err = await a.type("error");
  assert.equal(err.code, "room_full");
  assert.equal(roomA.viewers.has(aServer), true, "failed switch retains viewer in roomA");
  assert.equal(roomA.viewers.size, 1);
  assert.deepEqual(roomA.resendWaiters, [aServer], "failed switch retains resendWaiters");
  assert.equal(roomB.viewers.size, 1, "failed switch does not enter roomB");

  // Successful switch removes old subscription
  a.send({ type: "subscribe", room: roomC.id });
  await a.type("subscribed");
  assert.equal(roomA.viewers.size, 0);
  assert.equal(roomC.viewers.size, 1);
  assert.equal(roomB.viewers.size, 1);
});

/* ---------------- R-3: room state cache caps ---------------- */

async function localWithRoom(relay, roomId) {
  const c = await wsClient(relay.localPort);
  c.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOKEN });
  assert.equal((await c.type("auth_result")).ok, true);
  c.send({ type: "room_register", room: { id: roomId, label: "t", cwd: "/tmp", epoch: 1, instance: "inst-a" } });
  await c.type("room_registered");
  return c;
}

/** Poll until assertion succeeds (subsequent ordered frames serve as processing probes). */
async function until(fn, ms = 3000) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start <= ms) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      await sleep(20);
    }
  }
  throw lastErr;
}

test("R-3: runningTools cache hard-capped at 128 entries, evicting oldest", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await localWithRoom(relay, "room-r3-tools");
  t.after(() => c.close());
  const TOTAL = 140;
  for (let i = 0; i < TOTAL; i++) {
    c.send({ type: "event", room: "room-r3-tools", event: { type: "tool_execution_start", toolCallId: "call_" + i, toolName: "bash", args: { i } } });
  }
  const room = relay.rooms.peek("room-r3-tools");
  await until(() => {
    assert.ok(room.runningTools, "runningTools cache created");
    assert.equal(room.runningTools.length, 128);
  });
  const ids = room.runningTools.map((e) => e.toolCallId);
  assert.equal(ids[0], "call_" + (TOTAL - 128), "oldest entry dropped");
  assert.equal(ids[ids.length - 1], "call_" + (TOTAL - 1), "newest entry retained");
});

test("R-3: oversize tool args/partialResult omitted from cache; normal sizes kept", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await localWithRoom(relay, "room-r3-fields");
  t.after(() => c.close());
  const room = relay.rooms.peek("room-r3-fields");
  const entryOf = (id) => (room.runningTools || []).find((e) => e.toolCallId === id);
  const big = "x".repeat(300 * 1024);

  c.send({ type: "event", room: "room-r3-fields", event: { type: "tool_execution_start", toolCallId: "big1", toolName: "bash", args: { blob: big } } });
  await until(() => {
    const e = entryOf("big1");
    assert.ok(e && typeof e.startedAt === "number", "start frame processed");
  });
  assert.equal(entryOf("big1").toolName, "bash");
  assert.equal(entryOf("big1").args, undefined, "oversize args dropped");

  // Subsequent toolName update acts as ordering probe
  c.send({ type: "event", room: "room-r3-fields", event: { type: "tool_execution_update", toolCallId: "big1", partialResult: big } });
  c.send({ type: "event", room: "room-r3-fields", event: { type: "tool_execution_update", toolCallId: "big1", toolName: "bash2" } });
  await until(() => assert.equal(entryOf("big1").toolName, "bash2"));
  assert.equal(entryOf("big1").partialResult, undefined, "oversize partialResult dropped");

  c.send({ type: "event", room: "room-r3-fields", event: { type: "tool_execution_start", toolCallId: "small1", toolName: "read", args: { command: "ls" } } });
  c.send({ type: "event", room: "room-r3-fields", event: { type: "tool_execution_update", toolCallId: "small1", partialResult: "part" } });
  await until(() => {
    assert.deepEqual(entryOf("small1").args, { command: "ls" });
    assert.equal(entryOf("small1").partialResult, "part");
  });
});

test("R-3: taskList cache capped at 120 items; oversize snapshot does not overwrite prior cache", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await localWithRoom(relay, "room-r3-tasks");
  t.after(() => c.close());
  const room = relay.rooms.peek("room-r3-tasks");

  const many = Array.from({ length: 200 }, (_, i) => ({ id: String(i), content: "t" + i, status: "pending" }));
  c.send({ type: "event", room: "room-r3-tasks", event: { type: "task_list_state", tasks: many, source: "todo" } });
  await until(() => {
    assert.ok(room.taskList, "taskList cache created");
    assert.equal(room.taskList.tasks.length, 120);
  });
  assert.equal(room.taskList.tasks[0].id, "0");
  assert.deepEqual(room.taskList.progress, { total: 200, completed: 0 });
  assert.equal(room.taskList.tasks[119].id, "119");

  c.send({ type: "event", room: "room-r3-tasks", event: { type: "task_list_state", tasks: [{ id: "keep", content: "x", status: "pending" }], source: "todo" } });
  await until(() => assert.equal(room.taskList.tasks.length, 1));

  // 300KB task list ignored; agent_state frame serves as ordering probe
  c.send({ type: "event", room: "room-r3-tasks", event: { type: "task_list_state", tasks: [{ id: "huge", content: "x".repeat(300 * 1024), status: "pending" }], source: "todo" } });
  c.send({ type: "event", room: "room-r3-tasks", event: { type: "agent_state", agents: [{ id: "probe", status: "running" }] } });
  await until(() => assert.ok(room.agentState, "probe frame processed"));
  assert.equal(room.taskListUnavailable, true, "kept cache cannot be replayed while stale");
  assert.deepEqual(room.taskList.tasks.map((x) => x.id), ["keep"], "oversize list does not overwrite cache");
});

test("R-3: agentState cache capped at 120 items; oversize snapshot does not overwrite prior cache", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await localWithRoom(relay, "room-r3-agents");
  t.after(() => c.close());
  const room = relay.rooms.peek("room-r3-agents");

  const many = Array.from({ length: 200 }, (_, i) => ({ id: "a" + i, status: "running" }));
  c.send({ type: "event", room: "room-r3-agents", event: { type: "agent_state", agents: many } });
  await until(() => {
    assert.ok(room.agentState, "agentState cache created");
    assert.equal(room.agentState.agents.length, 120);
  });
  assert.equal(room.agentState.agents[0].id, "a0");
  assert.equal(room.agentState.agents[119].id, "a119");

  c.send({ type: "event", room: "room-r3-agents", event: { type: "agent_state", agents: [{ id: "keep", status: "succeeded" }] } });
  await until(() => assert.equal(room.agentState.agents.length, 1));

  // 300KB agent field ignored; queue_update serves as ordering probe
  c.send({ type: "event", room: "room-r3-agents", event: { type: "agent_state", agents: [{ id: "huge", status: "running", label: "x".repeat(300 * 1024) }] } });
  c.send({ type: "event", room: "room-r3-agents", event: { type: "queue_update", steering: ["probe"], followUp: [] } });
  await until(() => assert.ok(room.queue, "probe frame processed"));
  assert.deepEqual(room.agentState.agents.map((x) => x.id), ["keep"], "oversize snapshot does not overwrite cache");
});

test("R-3: queue cache capped at 120 items per side; oversize snapshot does not overwrite prior cache", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const c = await localWithRoom(relay, "room-r3-queue");
  t.after(() => c.close());
  const room = relay.rooms.peek("room-r3-queue");

  const many = Array.from({ length: 200 }, (_, i) => "m" + i);
  c.send({ type: "event", room: "room-r3-queue", event: { type: "queue_update", steering: many, followUp: [] } });
  await until(() => {
    assert.ok(room.queue, "queue cache created");
    assert.equal(room.queue.steering.length, 120);
  });
  assert.equal(room.queue.steering[0], "m0");
  assert.equal(room.queue.steering[119], "m119");

  c.send({ type: "event", room: "room-r3-queue", event: { type: "queue_update", steering: ["keep"], followUp: [] } });
  await until(() => assert.deepEqual(room.queue.steering, ["keep"]));

  // 300KB queued message ignored; task_list_state serves as ordering probe
  c.send({ type: "event", room: "room-r3-queue", event: { type: "queue_update", steering: ["x".repeat(300 * 1024)], followUp: [] } });
  c.send({ type: "event", room: "room-r3-queue", event: { type: "task_list_state", tasks: [{ id: "probe", content: "p", status: "pending" }], source: "todo" } });
  await until(() => assert.ok(room.taskList, "probe frame processed"));
  assert.deepEqual(room.queue.steering, ["keep"], "oversize queue does not overwrite cache");
});

/* ---------------- R-5: sessions.list account scoping ---------------- */

test("R-5: sessions.list rejects viewer-supplied accountId and queries socket account only", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ownAccount = relay.cfg.accountId;
  relay.index.upsertDevice(ownAccount, { sessionAccess: "all", id: "dev-own", name: "Local host", platform: "linux" });
  relay.index.applyManifest(ownAccount, "dev-own", { sessions: [{ id: "sess-own", name: "Own session", path: "/tmp/a.jsonl" }] });
  relay.index.upsertDevice("other-acct", { sessionAccess: "all", id: "dev-other", name: "Other device", platform: "linux" });
  relay.index.applyManifest("other-acct", "dev-other", { sessions: [{ id: "sess-other", name: "Other session", path: "/tmp/b.jsonl" }] });

  const v = await wsClient(relay.viewerPort);
  t.after(() => v.close());
  v.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOKEN });
  assert.equal((await v.type("auth_result")).ok, true);

  const list = async (id, params) => {
    const accessRevision = relay.index.sessionPolicy(ownAccount, "dev-own").revision;
    v.send({ type: "query", op: "sessions.list", id, params: { ...params, accessRevision } });
    return v.type("result", f => f.id === id);
  };
  assert.equal((await list("q1", { deviceId: "dev-other" })).error.code, "no_device");
  assert.equal((await list("q2", { deviceId: "dev-own", accountId: "other-acct" })).error.code, "bad_args");
  const response = await list("q3", { deviceId: "dev-own" });
  assert.deepEqual(response.data.sessions.map(s => s.id), ["sess-own"]);
});

/* ---------------- web asset warning (serverless mode §2.3) ---------------- */

test("web assets: warnMissingWebRoot warns once when index.html is missing and stays silent when present", () => {
  const lines = [];
  const capture = (...a) => lines.push(a.join(" "));
  const root = tmpDir("pi-webroot-");
  assert.equal(warnMissingWebRoot({ webRoot: root }, capture), false, "missing index.html returns false");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /web assets are missing/i);
  assert.match(lines[0], /API and WebSocket remain operational/i, "warning notes API/WS stay up");
  fs.writeFileSync(path.join(root, "index.html"), "<html></html>");
  lines.length = 0;
  assert.equal(warnMissingWebRoot({ webRoot: root }, capture), true, "present index.html returns true");
  assert.equal(lines.length, 0, "no warning when index.html exists");
});

test("web assets: missing index.html does not block startup (healthz 200, / 404)", async (t) => {
  const relay = await boot({ webRoot: tmpDir("pi-webroot-") });
  t.after(() => relay.close());
  const health = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`);
  assert.equal(health.status, 200, "healthz stays 200");
  const page = await fetch(`http://127.0.0.1:${relay.viewerPort}/`);
  assert.equal(page.status, 404, "missing index.html returns 404");
});

test("web assets: main() calls warnMissingWebRoot (source wiring)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "relay", "server.js"), "utf8");
  const mainAt = src.indexOf("async function main()");
  assert.ok(mainAt > 0, "main() must exist");
  assert.match(src.slice(mainAt), /warnMissingWebRoot\(cfg\)/, "main() calls warnMissingWebRoot");
});

test("usage drops cancelled readers and never hands off private scans to a different room", t => {
  const { dir, broker, computer, frames, read, host, reply } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const left = read(true), live = read(true);
  assert.equal(frames.length, 1);
  left.cancel();
  host.disconnect(computer);
  assert.equal(live.replies[0].reason, "device_offline");
  reply(frames[0].requestId);
  assert.equal(left.replies.length, 0);
  assert.equal(broker.pending.size, 0);
  assert.equal(host.pending.size, 0);
});

test("two relays cannot write the same account data via different transcript roots", async t => {
  const dir = tmpDir("pi-owned-account-");
  const cfg = i => ({ dataDir: path.join(dir, "db-" + i), accountsDir: path.join(dir, "shared") });
  const first = await boot(cfg(1));
  let second;
  try {
    try { second = await boot(cfg(2)); } catch (error) { assert.match(error.message, /already|locked/); }
    assert.ok(!second, "account timers and receipts must have one writer");
    assert.equal(fs.existsSync(path.join(cfg(2).dataDir, ".relay.lock")), false, "release partial locks");
  } finally {
    if (second) await second.close();
    await first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("directory aliases, a fresh incomplete lock and an old close cannot steal a live writer", async t => {
  const dir = tmpDir("pi-owned-alias-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = path.join(dir,"data"), alt = path.join(dir,"alias");
  fs.mkdirSync(live);
  fs.symlinkSync(live, alt, process.platform === "win32" ? "junction" : "dir");
  const original = await boot({ dataDir: live });
  let other;
  try {
    try { other = await boot({ dataDir: alt }); } catch (error) { assert.match(error.message, /already|locked/); }
    assert.ok(!other, "a symbolic link does not create a second database");
  } finally {
    if (other) await other.close();
    await original.close();
  }
  const lock = path.join(live, ".relay.lock");
  fs.writeFileSync(lock, "");
  await assert.rejects(boot({ dataDir: live }), /lock|in use/i);
  fs.unlinkSync(lock);
  const next = await boot({ dataDir: alt });
  try {
    await original.close();
    assert.ok(fs.existsSync(lock), "calling close twice must not unlock the next owner");
  } finally { await next.close(); }
});

test("usage cached from a different computer or a future clock is not fresh", t => {
  const { dir, broker, host, frames, read, computer } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const deviceId = "usage", accountId = "admin";
  broker.writeCache(accountId, deviceId, usageSnapshot(), computer._state.connId, usageGrant);
  const file = broker.cacheFile(accountId, deviceId);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const change = values => fs.writeFileSync(file, JSON.stringify({ ...saved, ...values }));
  broker.cache.clear();
  change({ snapshot: { ...saved.snapshot, deviceId: "other" } });
  assert.equal(broker.readCache(accountId, deviceId, usageGrant), null);
  change({ receivedAt: Date.now() + 3600_000 });
  broker.readCache(accountId, deviceId, usageGrant).owner = computer._state.connId;
  const { replies } = read(false);
  assert.equal(replies.length, 0);
  assert.equal(frames.length, 1);
  host.disconnect(computer);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].deviceId, deviceId);
  assert.equal(replies[0].stale, true);
});

test("usage refresh cannot combine requests from a retired device owner with a different login", t => {
  const { dir, broker, read, reply, host, frames, computer } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = read(true);
  const other = [], replies = [];
  const newHost = { ...computer, _state: { accountId: "new", connId: "new" }, send(text) { other.push(JSON.parse(text)); } };
  host.disconnect(computer);
  broker.devices.set("usage", { id: "usage", accountId: "new", online: true, conn: newHost });
  broker.read("new", { deviceId: "usage", force: true, accessRevision: "d".repeat(32) }, { reply: data => replies.push(data) });
  assert.equal(frames.length, 1);
  assert.equal(other.length, 1);
  reply(frames[0].requestId);
  reply(other[0].requestId);
  assert.equal(replies.length, 0);
  reply(other[0].requestId, newHost);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].available, true);
  assert.equal(first.replies.length, 1);
  assert.equal(first.replies[0].available, false);
  assert.equal(broker.pending.size, 0);
});

test("usage never promotes a partial disk report to a complete offline copy", t => {
  const { dir, broker, computer, frames, read, reply } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = read(false);
  reply(frames[0].requestId);
  assert.ok(first.replies[0].available);
  const file = broker.cacheFile("admin", "usage");
  const full = JSON.parse(fs.readFileSync(file, "utf8"));
  computer.readyState = 3;
  broker.dispose();
  for (const change of [{ truncated: true }, { errors: 1 }, { parsedFiles: 0, skippedFiles: 1 }]) {
    const entry = structuredClone(full);
    Object.assign(entry.snapshot.coverage, change);
    fs.writeFileSync(file, JSON.stringify(entry));
    const [data] = read(false).replies;
    assert.deepEqual(data, { deviceId: "usage", available: false, reason: "device_offline" });
    assert.equal(broker.cache.size, 0);
  }
  fs.writeFileSync(file, JSON.stringify(full));
  const [offline] = read(false).replies;
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.snapshot, full.snapshot);
});

test("a pending usage scan never takes ownership of a replacement computer or sharing revision", t => {
  const { dir, broker, computer, host, frames, read, reply } = usageHarness();
  t.after(() => { broker.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const original = read(true);
  const first = frames[0];
  computer._state.connId = "replacement";
  const next = read(true);
  assert.deepEqual(original.replies, [{ deviceId: "usage", available: false, reason: "device_offline" }]);
  assert.equal(frames.filter(m => m.type === "usage_refresh").length, 2);
  const second = frames.at(-1);
  const fresh = [];
  broker.read("admin", { deviceId: "usage", force: true, accessRevision: "b".repeat(32) },
    { reply: data => fresh.push(data), fail: code => fresh.push({ code }) });
  assert.deepEqual(next.replies, [{ code: "access_changed" }]);
  assert.equal(frames.filter(m => m.type === "usage_refresh").length, 3);
  assert.equal(host.pending.size, 1);
  reply(first.requestId);
  reply(second.requestId);
  assert.equal(fresh.length, 0);
  reply(frames.at(-1).requestId);
  assert.equal(fresh.length, 1);
  assert.ok(fresh[0].available);
  assert.equal(broker.pending.size, 0);
  assert.equal(host.pending.size, 0);
});

test("busy and failed host handoffs immediately release the usage reader and the per-host slot", t => {
  const { dir, broker, host, computer, frames, read, reply } = usageHarness();
  t.after(() => { broker.dispose(); host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const device = host.select("admin", "usage");
  const readers = Array.from({ length: 32 }, () => {
    const reader = { fail: assert.fail, reply: assert.fail };
    host.request({ device, type: "profile_read", result: "profile_result", params: {} }, reader, data => data);
    return reader;
  });
  assert.throws(() => read(true), { code: "busy" });
  assert.equal(broker.pending.size, 0);
  assert.equal(host.pending.size, 32);
  readers.pop().cancel();
  const send = computer.send;
  computer.send = () => { throw new Error("connection closed"); };
  assert.throws(() => read(true), { code: "busy" });
  assert.equal(host.pending.size, 31);
  assert.equal(host.byHost.get(computer).size, 31);
  assert.equal(broker.pending.size, 0);
  computer.send = send;
  const current = read(true);
  assert.equal(host.pending.size, 32);
  reply(frames.at(-1).requestId);
  assert.ok(current.replies[0].available);
  for (const reader of readers) reader.cancel();
  assert.equal(host.pending.size, 0);
  assert.equal(host.byHost.size, 0);
});

test("a host completion during dispatch cannot leave an armed timeout or a waiting scan", t => {
  const { dir, broker, computer, host, read, reply } = usageHarness();
  t.after(() => { broker.dispose(); host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeouts = t.mock.method(host, "timeout");
  computer.send = body => reply(JSON.parse(body).requestId);
  const reader = read(true);
  assert.equal(reader.replies.length, 1);
  assert.equal(reader.replies[0].available, true);
  assert.equal(host.pending.size, 0);
  assert.equal(host.byHost.size, 0);
  assert.equal(broker.pending.size, 0);
  t.mock.timers.tick(60000);
  assert.equal(timeouts.mock.callCount(), 0);
});

test("a dispatched write reports an unknown outcome exactly once while a timed out read sends its cancellation", t => {
  const { dir, broker, computer, host, frames } = usageHarness();
  t.after(() => { broker.dispose(); host.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const device = host.select("admin", "usage");
  const results = [];
  const receipt = { fail: code => results.push(code), reply: assert.fail };
  host.request({ device, type: "profile_update", result: "profile_result", params: {}, write: true, timeout: 4 },
    receipt, data => data);
  host.request({ device, type: "models_request", result: "models_result", params: {}, cancel: "models_cancel", timeout: 5 },
    { ...receipt }, data => data);
  t.mock.timers.tick(5);
  assert.deepEqual(results, ["result_unknown", "timeout"]);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[2], { type: "models_cancel", requestId: frames[1].requestId, deviceId: device.id });
  host.receive(computer, { type: "profile_result", deviceId: device.id, requestId: frames[0].requestId, ok: true, data: {} });
  host.disconnect(computer);
  assert.deepEqual(results, ["result_unknown", "timeout"]);
  assert.equal(host.pending.size, 0);
  assert.equal(host.byHost.size, 0);
});

test("data locks stay with the previous owner when the operating system cannot confirm process status", t => {
  const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
  const dir = tmpDir("pi-lock-owner-");
  const file = path.join(dir, ".relay.lock");
  const first = JSON.stringify({ pid: 19999999, at: Date.now() }) + "\n";
  fs.writeFileSync(file, first);
  const probe = t.mock.method(process, "kill", () => { throw Object.assign(Error("probe"), { code: "EINTR" }); });
  let locks;
  t.after(() => { releaseDataDirLock(locks); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.throws(() => { locks = acquireDataDirLock(dir); }, { code: "LOCK_BUSY" });
  assert.equal(fs.readFileSync(file, "utf8"), first);
  probe.mock.mockImplementation(() => { throw Object.assign(Error("no process"), { code: "ESRCH" }); });
  locks = acquireDataDirLock(dir);
  assert.notEqual(fs.readFileSync(file, "utf8"), first);
  releaseDataDirLock(locks);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a failed exclusive process-lock write does not remove someone else's staging file", t => {
  const { withProcessLock } = require("../relay/dirLock");
  const dir = tmpDir("pi-lock-staging-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "install.lock");
  const write = fs.writeFileSync;
  let existing;
  const collision = t.mock.method(fs, "writeFileSync", (target, ...args) => {
    existing = target;
    write(target, "existing");
    return write(target, ...args);
  });
  assert.throws(() => withProcessLock(file, () => assert.fail("already reserved")), { code: "EEXIST" });
  collision.mock.restore();
  assert.equal(fs.readFileSync(existing, "utf8"), "existing");
  assert.equal(fs.existsSync(file), false);
  assert.equal(withProcessLock(file, () => 32), 32);
  assert.equal(fs.existsSync(file), false);
});
