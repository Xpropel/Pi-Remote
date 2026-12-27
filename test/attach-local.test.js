"use strict";
/**
 * Serverless (local) mode: mode detection, lanOrigin ranking, currentViewerOrigin 3-level priority,
 * LocalKeeper lifecycle (driven by a stub relay script: waits for readiness, ignores foreign healthy relay,
 * restarts crashed relay, reaps orphan relay), setup --local outputs, --link tunnel origin swap,
 * --share dual-origin display, and doctor local rows.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { EventEmitter, once } = require("node:events");
const { spawn } = require("node:child_process");
const attach = require("../deploy/attach.cjs");
const setup = require("../deploy/setup.cjs");

function tmpDir(prefix = "pi-attach-local-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function until(fn, what, ms = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("Timed out waiting for: " + what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- lanOrigin / ranking / origins ---------------- */

const IFACES = {
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, mac: "00:00:00:00:00:00" }],
  eth0: [{ address: "192.168.1.10", family: "IPv4", internal: false, mac: "aa" }],
  wlan0: [{ address: "192.168.1.11", family: "IPv4", internal: false, mac: "bb" }],
  utun3: [{ address: "10.8.0.2", family: "IPv4", internal: false, mac: "cc" }],
  docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false, mac: "dd" }],
  eth9: [{ address: "169.254.4.5", family: "IPv4", internal: false, mac: "ee" }],
  v6only: [{ address: "fe80::1", family: "IPv6", internal: false, mac: "ff" }],
};

test("rankLanCandidates drops loopback/IPv6/link-local, puts default route first, penalizes virtual NICs", () => {
  const ranked = attach.rankLanCandidates(IFACES, "192.168.1.10");
  assert.equal(ranked[0].address, "192.168.1.10");
  const names = ranked.map((c) => c.address);
  assert.ok(!names.includes("127.0.0.1"), "loopback excluded");
  assert.ok(!names.includes("169.254.4.5"), "link-local excluded");
  assert.ok(!names.includes("fe80::1"), "IPv6 excluded");
  const noRoute = attach.rankLanCandidates(IFACES, "");
  const idx = (addr) => noRoute.findIndex((c) => c.address === addr);
  assert.ok(idx("192.168.1.10") < idx("10.8.0.2"), "physical NIC ranks before utun");
  assert.ok(idx("192.168.1.10") < idx("172.17.0.1"), "physical NIC ranks before docker");
});

test("lanOrigin uses default route as primary, includes alternatives, honors port, empty when no address", async () => {
  const lan = await attach.lanOrigin(7002, { defaultRouteAddress: "192.168.1.10", networkInterfaces: () => IFACES });
  assert.equal(lan.address, "192.168.1.10");
  assert.equal(lan.origin, "http://192.168.1.10:7002/");
  assert.ok(lan.candidates.length >= 3);
  assert.ok(!lan.alternatives.includes("http://192.168.1.10:7002/"));
  assert.ok(lan.alternatives.includes("http://192.168.1.11:7002/"));
  const lan8080 = await attach.lanOrigin(8080, { defaultRouteAddress: "192.168.1.10", networkInterfaces: () => IFACES });
  assert.equal(lan8080.origin, "http://192.168.1.10:8080/");
  const none = await attach.lanOrigin(7002, { defaultRouteAddress: "", networkInterfaces: () => ({}) });
  assert.equal(none.origin, "");
});

test("currentViewerOrigin priority: tunnel > LAN (for loopback relay) > derived; server mode unchanged", () => {
  const base = { relay: "ws://127.0.0.1:7001", viewerPort: 7002, lan: "http://192.168.1.10:7002/" };
  assert.equal(attach.currentViewerOrigin({ ...base, tunnelUrl: "https://a-b.trycloudflare.com" }), "https://a-b.trycloudflare.com/");
  assert.equal(attach.currentViewerOrigin(base), "http://192.168.1.10:7002/");
  assert.equal(attach.currentViewerOrigin({ ...base, lan: "" }), "http://127.0.0.1:7002/");
  // Server mode ignores LAN and derives origin from relay URL
  assert.equal(attach.currentViewerOrigin({ relay: "wss://example.com:7001", viewerPort: 7002, lan: "http://192.168.1.10:7002/" }), "https://example.com:7002/");
  assert.equal(attach.currentViewerOrigin({ relay: "ws://1.2.3.4:7001", viewerPort: 7002 }), "http://1.2.3.4:7002/");
});

/* ---------------- mode detection ---------------- */

function rootWithConfig(t, cfg = { localPort: 7001, viewerPort: 7002 }) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, "relay"), { recursive: true });
  if (cfg) fs.writeFileSync(path.join(root, "relay", "config.json"), JSON.stringify(cfg));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("localModeInfo: loopback + matching port only; remote/mismatch/missing config return false", (t) => {
  const root = rootWithConfig(t);
  assert.equal(attach.localModeInfo("ws://127.0.0.1:7001", root).local, true);
  assert.equal(attach.localModeInfo("ws://localhost:7001", root).local, true);
  assert.equal(attach.localModeInfo("ws://127.0.0.1:17001", root).local, false);
  assert.equal(attach.localModeInfo("wss://example.com:7001", root).local, false);
  const bare = rootWithConfig(t, null);
  const info = attach.localModeInfo("ws://127.0.0.1:7001", bare);
  assert.equal(info.local, false);
  assert.equal(info.configExists, false);
});

/* ---------------- LocalKeeper (stub relay script) ---------------- */

const STUB_RELAY = `"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const marker = process.env.STUB_MARKER || "";
if (marker) fs.appendFileSync(marker, "start\\n");
if (process.env.STUB_STDERR) console.error(process.env.STUB_STDERR);
const delay = Number(process.env.STUB_DELAY_MS || 0);
setTimeout(() => {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); return; }
    res.writeHead(404); res.end();
  });
  server.listen(cfg.viewerPort, "127.0.0.1");
}, delay);
`;

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function keeperFixture(t, stubEnv = {}, out = () => {}) {
  const root = tmpDir();
  const viewerPort = await freePort();
  const localPort = await freePort();
  fs.mkdirSync(path.join(root, "relay"), { recursive: true });
  fs.writeFileSync(path.join(root, "relay", "server.js"), STUB_RELAY);
  const config = { localPort, viewerPort, localToken: "x".repeat(20), viewerToken: "y".repeat(20), adminToken: "z".repeat(20) };
  fs.writeFileSync(path.join(root, "relay", "config.json"), JSON.stringify(config));
  const stateFile = path.join(root, "keeper-state.json");
  const children = [];
  const marker = path.join(root, "marker.log");
  const keeper = attach.createLocalKeeper({
    root,
    config,
    relay: `ws://127.0.0.1:${localPort}`,
    stateFile,
    out,
    spawnImpl(...args) {
      const child = spawn(...args);
      children.push(child);
      return child;
    },
    // This lifecycle fixture intentionally implements only a stub viewer.
    // The strict two-port path is exercised separately with full relays.
    healthz: port => attach.httpHealthz(port, 500),
    env: { ...process.env, STUB_MARKER: marker, ...stubEnv },
    lanDeps: { defaultRouteAddress: "", networkInterfaces: () => ({}) },
  });
  t.after(async () => {
    await keeper.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, config, viewerPort, localPort, stateFile, marker, keeper, children };
}

test("keeper order: ensureRelay waits until relay is ready; state records pid; stop shuts relay down", async (t) => {
  const { keeper, viewerPort, stateFile } = await keeperFixture(t, { STUB_DELAY_MS: "700" });
  const t0 = Date.now();
  const ensured = await keeper.ensureRelay();
  const elapsed = Date.now() - t0;
  assert.equal(ensured.owned, true);
  assert.ok(elapsed >= 600, `should wait for relay readiness (actual ${elapsed}ms)`);
  assert.equal(await attach.httpHealthz(viewerPort, 1000), true);
  const rec = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.ok(rec.relayPid > 0);
  assert.equal(rec.ownerPid, process.pid);
  await keeper.stop();
  assert.equal(await attach.httpHealthz(viewerPort, 800), false);
  assert.equal(fs.existsSync(stateFile), false);
});

test("keeper: reuses healthy external relay without killing it on stop", async (t) => {
  const { root, config, viewerPort, keeper } = await keeperFixture(t);
  const foreign = spawn(process.execPath, [path.join(root, "relay", "server.js")], { cwd: root, stdio: "ignore", env: { ...process.env } });
  t.after(() => {
    try {
      foreign.kill("SIGKILL");
    } catch {}
  });
  await until(() => attach.httpHealthz(viewerPort, 500), "external relay ready");
  const ensured = await keeper.ensureRelay();
  assert.equal(ensured.owned, false);
  await keeper.stop();
  assert.equal(await attach.httpHealthz(viewerPort, 800), true, "stop must not kill external relay");
  foreign.kill("SIGKILL");
  await until(async () => !(await attach.httpHealthz(viewerPort, 400)), "external relay stopped");
  assert.ok(config);
});

test("keeper: restarts crashed owned relay with backoff and recovers health", async (t) => {
  let restored;
  const recovery = new Promise(resolve => { restored = resolve; });
  const { keeper, viewerPort, marker, stateFile, children } = await keeperFixture(t, {}, line => {
    if (line === "Local relay recovered") restored();
  });
  const ensured = await keeper.ensureRelay();
  assert.equal(ensured.owned, true);
  assert.equal(await attach.httpHealthz(viewerPort, 800), true);
  // Start the failure only after readiness was actually observed. A wall
  // clock deadline in the child made the test race slow CI scheduling.
  const first = children[0];
  assert.equal(first.pid, JSON.parse(fs.readFileSync(stateFile, "utf8")).relayPid);
  const exited = once(first, "exit");
  assert.equal(first.kill("SIGKILL"), true);
  await exited;
  await until(async () => !(await attach.httpHealthz(viewerPort, 400)), "first relay crash", 6000);
  // No polling loop should be needed to keep the owner alive between
  // receiving the exit and starting its replacement.
  let deadline;
  const overdue = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error("no relay recovery")), 12000);
    deadline.unref();
  });
  try { await Promise.race([recovery, overdue]); }
  finally { clearTimeout(deadline); }
  assert.ok(await attach.httpHealthz(viewerPort, 600));
  assert.notEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).relayPid, first.pid);
  const starts = fs.readFileSync(marker, "utf8").trim().split("\n").length;
  assert.ok(starts >= 2, `should start at least twice (actual ${starts})`);
  await keeper.stop();
});

test("keeper: reaps orphan relay left by dead owner after cmdline verification", { skip: process.platform === "win32" }, async (t) => {
  const { root, config, viewerPort, stateFile, keeper } = await keeperFixture(t);
  // Spawn a relay manually as an orphan and write a state record with a dead owner PID
  const orphan = spawn(process.execPath, [path.join(root, "relay", "server.js")], { cwd: root, stdio: "ignore", detached: true, env: { ...process.env } });
  orphan.unref();
  t.after(() => {
    try {
      process.kill(orphan.pid, "SIGKILL");
    } catch {}
  });
  await until(() => attach.httpHealthz(viewerPort, 500), "orphan relay ready");
  fs.writeFileSync(stateFile, JSON.stringify({ ownerPid: 999999, relayPid: orphan.pid, relayOwned: true, tunnelPid: 0, tunnelArgs: [] }));
  const ensured = await keeper.ensureRelay();
  assert.equal(ensured.owned, true, "keeper restarts relay after reaping orphan");
  assert.equal(await attach.httpHealthz(viewerPort, 800), true);
  assert.throws(() => process.kill(orphan.pid, 0), /ESRCH/, "orphan process reaped");
  assert.ok(config);
});

test("keeper: error message includes child output tail when relay fails to start", async (t) => {
  const fx = await keeperFixture(t, { STUB_DELAY_MS: "60000", STUB_STDERR: "boom-marker-123" });
  const k2 = attach.createLocalKeeper({
    root: fx.root,
    config: fx.config,
    relay: `ws://127.0.0.1:${fx.config.localPort}`,
    stateFile: fx.stateFile,
    out: () => {},
    env: { ...process.env, STUB_MARKER: fx.marker, STUB_DELAY_MS: "60000", STUB_STDERR: "boom-marker-123" },
    lanDeps: { defaultRouteAddress: "", networkInterfaces: () => ({}) },
    readyTimeoutMs: 1200,
  });
  t.after(() => k2.stop().catch(() => {}));
  await assert.rejects(() => k2.ensureRelay(), /boom-marker-123/);
});

test("keeper: tunnel startup failure reports once with reason; exit after ready reports once", async (t) => {
  const root = rootWithConfig(t);
  const stateFile = path.join(root, "keeper-state.json");
  const notes = [];
  let captured = null;
  let readyControl = null;
  const keeper = attach.createLocalKeeper({
    root,
    config: { localPort: 7001, viewerPort: 7002 },
    relay: "ws://127.0.0.1:7001",
    stateFile,
    out: () => {},
    onTunnel: (info) => notes.push(info),
    resolveCloudflared: async () => ({ bin: "/fake/cloudflared", source: "path", version: "2026.10.4" }),
    tunnelStartImpl: (o) => {
      captured = o;
      const ready = new Promise((resolve, reject) => {
        readyControl = { resolve, reject };
      });
      ready.catch(() => {});
      return { args: ["tunnel"], child: () => null, ready, stop: async () => {} };
    },
  });
  t.after(() => keeper.stop().catch(() => {}));

  // Exit during startup: onExit stays quiet, ready rejection reports once with reason
  await keeper.startTunnel();
  captured.onExit({ code: 1, signal: null });
  assert.equal(notes.filter((n) => n.status === "failed").length, 0, "startup onExit must not preempt ready error");
  readyControl.reject(new Error("cloudflared exited before tunnel became ready (code 1): boom"));
  await sleep(20);
  const failed1 = notes.filter((n) => n.status === "failed");
  assert.equal(failed1.length, 1);
  assert.match(failed1[0].error, /boom/);
  await keeper.stop();

  // Exit after ready: onExit reports failed once and origin falls back to loopback
  notes.length = 0;
  const keeper2 = attach.createLocalKeeper({
    root,
    config: { localPort: 7001, viewerPort: 7002 },
    relay: "ws://127.0.0.1:7001",
    stateFile,
    out: () => {},
    onTunnel: (info) => notes.push(info),
    resolveCloudflared: async () => ({ bin: "/fake/cloudflared", source: "path", version: "2026.10.4" }),
    tunnelStartImpl: (o) => {
      captured = o;
      return {
        args: ["tunnel"],
        child: () => null,
        ready: Promise.resolve({ url: "https://a-b.trycloudflare.com" }),
        stop: async () => {},
      };
    },
  });
  t.after(() => keeper2.stop().catch(() => {}));
  await keeper2.startTunnel();
  captured.onUrl("https://a-b.trycloudflare.com");
  captured.onReady("https://a-b.trycloudflare.com");
  assert.equal(keeper2.tunnelState().status, "ready");
  captured.onExit({ code: 0, signal: null });
  const failed2 = notes.filter((n) => n.status === "failed");
  assert.equal(failed2.length, 1);
  assert.match(failed2[0].error, /exited/);
  assert.equal(keeper2.origin(), "http://127.0.0.1:7002/", "origin falls back after tunnel exit");
  await keeper2.stop();
});

/* ---------------- setup --local ---------------- */

function setupFixture(t) {
  const root = tmpDir("pi-setup-local-");
  fs.copyFileSync(path.join(__dirname, "..", ".env.example"), path.join(root, ".env.example"));
  fs.mkdirSync(path.join(root, "relay"), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("setup --local: 0600 config.json, 3 distinct tokens, loopback .env matching token, never echoes tokens", (t) => {
  const root = setupFixture(t);
  const lines = [];
  const r = setup.setupLocal({ root, hostname: "test-host", writeOut: (l) => lines.push(l), writeErr: (l) => lines.push(l) });
  assert.equal(r.code, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "relay", "config.json"), "utf8"));
  assert.equal(cfg.localPort, 7001);
  assert.equal(cfg.viewerPort, 7002);
  assert.equal(cfg.localHost, "127.0.0.1");
  assert.equal(cfg.viewerHost, "127.0.0.1");
  assert.equal(cfg.serverName, "test-host");
  assert.equal(cfg.tunnel.mode, "quick");
  const tokens = [cfg.localToken, cfg.viewerToken, cfg.adminToken];
  assert.equal(new Set(tokens).size, 3, "three tokens must be distinct");
  for (const tok of tokens) assert.ok(tok.length >= 40, "32-byte base64url token");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(root, "relay", "config.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, ".env")).mode & 0o777, 0o600);
  }
  const envText = fs.readFileSync(path.join(root, ".env"), "utf8");
  assert.match(envText, /^PI_REMOTE_RELAY=ws:\/\/127\.0\.0\.1:7001$/m);
  const tokenLine = envText.match(/^PI_REMOTE_TOKEN=(.*)$/m);
  assert.equal(tokenLine[1], cfg.localToken);
  const printed = lines.join("\n");
  for (const tok of tokens) assert.ok(!printed.includes(tok), "terminal output must not echo tokens");
  assert.match(printed, /attach.*--link/);
});

test("setup --local: refuses to overwrite existing files; --force rebuilds and rotates all tokens", (t) => {
  const root = setupFixture(t);
  const quiet = { writeOut: () => {}, writeErr: () => {} };
  const r1 = setup.setupLocal({ root, hostname: "h", ...quiet });
  assert.equal(r1.code, 0);
  const cfgBefore = fs.readFileSync(path.join(root, "relay", "config.json"), "utf8");
  const envBefore = fs.readFileSync(path.join(root, ".env"), "utf8");
  const r2 = setup.setupLocal({ root, hostname: "h", ...quiet });
  assert.equal(r2.code, 1);
  assert.equal(fs.readFileSync(path.join(root, "relay", "config.json"), "utf8"), cfgBefore);
  assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), envBefore);
  const errs = [];
  const r3 = setup.setupLocal({ root, hostname: "h", force: true, writeOut: () => {}, writeErr: (l) => errs.push(l) });
  assert.equal(r3.code, 0);
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(root, "relay", "config.json"), "utf8"));
  const before = JSON.parse(cfgBefore);
  assert.notEqual(cfgAfter.localToken, before.localToken);
  assert.notEqual(cfgAfter.viewerToken, before.viewerToken);
  assert.notEqual(cfgAfter.adminToken, before.adminToken);
  assert.match(errs.join("\n"), /rotates/i);
});

/* ---------------- --link origin swap ---------------- */

class FakeWS extends EventEmitter {
  static instances = [];
  static reset() {
    FakeWS.instances = [];
  }
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    this.closed = false;
    FakeWS.instances.push(this);
    queueMicrotask(() => this.emit("open"));
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit("close"));
  }
  push(obj) {
    this.emit("message", JSON.stringify(obj));
  }
}

for (const first of ["pairing code", "tunnel"]) {
  test("--link: uses the latest address for one pairing code, first event is " + first, async (t) => {
    FakeWS.reset();
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:17001\nPI_REMOTE_DEVICE_NAME=Test Machine\n", { mode: 0o600 });
    const outLines = [];
    let originCb = null, tunnelStarted = false;
    const fakeKeeper = {
      _origin: "http://192.168.1.10:7002/",
      async ensureRelay() {
        return { owned: true, healthy: true };
      },
      origin() {
        return this._origin;
      },
      setOnOriginChange(fn) {
        originCb = fn;
      },
      async startTunnel() {
        tunnelStarted = true;
        return { status: "starting", url: "" };
      },
      async stop() {},
    };
    const args = attach.parseArgs(["--link", "--tunnel"]);
    const linkPromise = attach.linkMain(args, envPath, {
      env: {},
      platform: "darwin",
      WebSocketImpl: FakeWS,
      writeOut: (l) => outLines.push(l),
      writeErr: (l) => outLines.push(l),
      timeoutMs: 3000,
      bindSignals: false,
      linkWindow: false,
      doneLingerMs: 0,
      regenGraceMs: 0,
      terminalWidth: 200,
      keeperFactory: () => fakeKeeper,
      root: dir,
    });
    const ws = await until(() => FakeWS.instances[0], "link WS opened");
    // Either result can arrive first. Drive the callbacks explicitly so
    // slow CI machines do not decide which path the test covers.
    const publishTunnel = () => {
      assert.ok(tunnelStarted && originCb);
      fakeKeeper._origin = "https://abc-def.trycloudflare.com/";
      originCb();
    };
    const showsLan = () => outLines.some(l => l.includes("http://192.168.1.10:7002/#pair=" + ws.sent.find(f => f.type === "pair_request").code));
    const showsTunnel = () => outLines.some(l => l.includes("https://abc-def.trycloudflare.com/#pair=" + ws.sent.find(f => f.type === "pair_request").code));
    try {
      await until(() => ws.sent.find(f => f.type === "pair_request"), "pair_request sent");
      if (first === "tunnel") publishTunnel();
      ws.push({ type: "pair_request_result", proto: 5, ok: true, serverTime: Date.now(), code: ws.sent.find(f => f.type === "pair_request").code, expiresAt: Date.now() + 600000, checkDigits: "42" });
      assert.equal(showsLan(), first === "pairing code");
      assert.equal(showsTunnel(), first === "tunnel");
      if (first === "pairing code") publishTunnel();
      assert.ok(showsTunnel(), "the tunnel address must use the same code");
      assert.equal(ws.sent.filter(f => f.type === "pair_request").length, 1);
      ws.push({ type: "pair_result", proto: 5, accountId: "admin", ok: true, deviceId: "dev-1", keyRegistered: true });
      assert.equal(await linkPromise, 0);
      const envText = fs.readFileSync(envPath, "utf8");
      assert.match(envText, /PI_REMOTE_DEVICE_ID=dev-1/);
      assert.match(envText, /PI_REMOTE_DEVICE_KEY_FILE=/);
    } finally {
      // A failed assertion must not leave a ten-minute link attempt alive.
      ws.close();
      await linkPromise;
    }
  });
}

/* ---------------- --share ---------------- */

test("--share: shows dual origins (LAN + tunnel); Ctrl-C stops keeper and exits 130", async (t) => {
  const root = rootWithConfig(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_NAME=Test Machine\n", { mode: 0o600 });
  const outLines = [];
  let stopped = false;
  const signalSource = new EventEmitter();
  const fakeKeeper = {
    async ensureRelay() {
      return { owned: true, healthy: true };
    },
    lanInfo() {
      return { origin: "http://192.168.1.10:7002/", alternatives: ["http://10.0.0.5:7002/"], candidates: [] };
    },
    async startTunnel() {
      this._opts.onTunnel({ status: "ready", url: "https://abc-def.trycloudflare.com" });
      return { status: "ready", url: "https://abc-def.trycloudflare.com" };
    },
    async stop() {
      stopped = true;
    },
  };
  const sharePromise = attach.shareMain(attach.parseArgs(["--share"]), envPath, {
    env: {},
    platform: "linux",
    root,
    writeOut: (l) => outLines.push(l),
    writeErr: (l) => outLines.push(l),
    shareWindow: false,
    signalSource,
    terminalWidth: 200,
    keeperFactory: (o) => {
      fakeKeeper._opts = o;
      return fakeKeeper;
    },
  });
  await until(() => outLines.some((l) => l.includes("https://abc-def.trycloudflare.com")), "tunnel URL shown");
  assert.ok(outLines.some((l) => l.includes("http://192.168.1.10:7002/")), "LAN URL shown");
  assert.ok(outLines.some((l) => l.includes("http://10.0.0.5:7002/")), "alternative URL shown");
  signalSource.emit("SIGINT");
  const code = await sharePromise;
  assert.equal(code, 130);
  assert.equal(stopped, true);
});

test("--share rejects non-local mode and points to setup --local", async (t) => {
  const root = rootWithConfig(t, null);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=wss://example.com:7001\n", { mode: 0o600 });
  const errs = [];
  const code = await attach.shareMain(attach.parseArgs(["--share"]), envPath, {
    env: {},
    root,
    writeOut: () => {},
    writeErr: (l) => errs.push(l),
    shareWindow: false,
    bindSignals: false,
  });
  assert.equal(code, 1);
  assert.match(errs.join("\n"), /setup\.cjs --local/);
});

test("share window state includes dual origins, tunnel status, and QR SVGs", async (t) => {
  const state = {
    deviceName: "Test Machine",
    platformLabel: "Linux",
    lanUrl: "http://192.168.1.10:7002/",
    lanCandidates: [],
    tunnel: { status: "ready", url: "https://abc-def.trycloudflare.com", error: "" },
  };
  const json = attach.shareWindowStateJson(state);
  assert.equal(json.tunnelStatus, "ready");
  assert.equal(json.tunnelUrl, "https://abc-def.trycloudflare.com");
  assert.match(json.tunnelQrSvg, /<svg/);
  assert.match(json.lanQrSvg, /<svg/);
  const win = await attach.startShareWindowServer(state);
  t.after(() => win && win.close());
  assert.ok(win);
  const html = await new Promise((resolve, reject) => {
    http.get(win.url, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(body));
    }).on("error", reject);
  });
  assert.match(html, /Share Access URL/);
  assert.match(html, /Public URL/);
  assert.match(html, /LAN URL/);
});

/* ---------------- doctor local rows ---------------- */

test("doctor reports serverless mode and flags tunnel targeting the local channel port", async (t) => {
  const root = rootWithConfig(t);
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    ["PI_REMOTE_RELAY=ws://127.0.0.1:7001", "PI_REMOTE_DEVICE_ID=dev-1", "PI_REMOTE_TOKEN=" + "t".repeat(20), ""].join("\n"),
    { mode: 0o600 },
  );
  const attachFile = path.join(dir, "remote-attach.json");
  const doctorEnv = { PI_REMOTE_ATTACH_FILE: attachFile, PI_CODING_AGENT_DIR: path.join(dir, "agent") };
  // Keeper record holding bad tunnel args targeting local channel port 7001
  fs.writeFileSync(
    path.join(dir, "pi-remote-local.json"),
    JSON.stringify({ ownerPid: 999999, relayPid: 0, tunnelPid: 0, tunnelUrl: "https://a-b.trycloudflare.com", tunnelArgs: ["tunnel", "--url", "http://127.0.0.1:7001", "--no-autoupdate", "--metrics", "127.0.0.1:20241"] }),
  );
  const rows = [];
  await attach.doctorMain(attach.parseArgs(["--doctor"]), envPath, {
    env: doctorEnv,
    root,
    platform: "linux",
    writeOut: (l) => rows.push(l),
    inspectRelay: async (config, options) => {
      assert.equal(options.root, root);
      assert.equal(config.localPort, 7001);
      assert.equal(config.viewerPort, 7002);
      return { local: "verified", viewer: "verified", state: "ready", webReady: true, lanReady: false,
        storage: { state: "pending", reads: 0, writes: 2, transcripts: 1, observedSeconds: 10 } };
    },
    resolveCloudflared: async () => {
      throw new Error("not installed");
    },
    spawnSyncImpl: () => ({ status: 1, stdout: "", error: new Error("nope") }),
    probe: async () => ({ ok: true }),
  });
  const text = rows.join("\n");
  assert.match(text, /Serverless mode/);
  assert.match(text, /Local relay.*Device and viewer listeners verified/);
  assert.match(text, /Relay storage.*2 metadata writes, 1 transcript\..*before restarting/);
  assert.match(text, /cloudflared/);
  assert.match(text, /Tunnel target anomaly/);
});

test("keeper checks both channels of a real relay, rejects another install and preserves a healthy external service", async t => {
  const { startRelay } = require("../relay/server.js");
  const { inspectRelay } = require("../relay/readiness.js");
  const root = rootWithConfig(t, null);
  const web = path.join(root, "web");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), '<script type="module" src="/assets/app.js"></script>');
  const entry = path.join(web, "assets/app.js");
  fs.writeFileSync(entry, "export default 5;");
  const cfg = { localHost: "127.0.0.1", viewerHost: "127.0.0.1", localPort: 0, viewerPort: 0, personalAccess: "local",
    dataDir: path.join(root, "data/rooms"), accountsDir: path.join(root, "data/accounts"), webRoot: web,
    localToken: "local-check-test-001", viewerToken: "viewer-check-test-001", adminToken: "admin-check-test-001", quiet: true };
  const first = await startRelay(cfg);
  const other = await startRelay({ ...cfg, dataDir: path.join(root, "other"), accountsDir: path.join(root, "other-accounts") });
  const config = { ...cfg, localPort: first.localPort, viewerPort: first.viewerPort };
  let attempts = 0;
  const create = config => attach.createLocalKeeper({ config, root, stateFile: path.join(root, "keeper.json"),
    out() {}, spawnImpl() { attempts++; throw new Error("unexpected spawn"); } });
  try {
    for (const diff of [{ localPort: other.localPort }, { viewerPort: other.viewerPort }, { localToken: "changed-private-local" },
      { viewerToken: "changed-private-viewer" }, { accountId: "another" }, { dataDir: path.join(root, "other") }]) {
      const keeper = create({ ...config, ...diff });
      await assert.rejects(keeper.ensureRelay(), e => e.code === "PORT_CONFLICT" && !/changed-private/.test(e.message));
      await keeper.stop();
    }
    const keeper = create(config);
    const results = await Promise.all(Array.from({ length: 12 }, () => keeper.ensureRelay()));
    assert(results.every(r => r.healthy && r.webReady && !r.owned));
    assert.equal(attempts, 0);

    // A damaged registration is specific to this running installation.
    // The two local checks agree without disclosing any identity or file.
    first.index.issueDeviceToken("admin", "test-private-device", "test-private-record");
    const credential = first.index._tokensFile("admin");
    const original = fs.readFileSync(credential);
    fs.appendFileSync(credential, "{partial");
    assert.throws(() => first.index.deviceTokens("admin"));
    const failed = await inspectRelay(config, { root });
    assert.equal(failed.state, "ready");
    assert.equal(failed.credentialsPending, true);
    assert.equal(failed.metadataPending, true);
    assert.ok(!JSON.stringify(failed).includes("test-private"));
    const health = await (await fetch("http://127.0.0.1:" + config.viewerPort + "/healthz")).json();
    assert.ok(!Object.hasOwn(health, "credentialsPending"));
    fs.writeFileSync(credential, original);
    first.index.credentials.retry();
    assert.equal((await inspectRelay(config, { root })).credentialsPending, undefined);

    fs.writeFileSync(entry, "");
    assert.equal((await inspectRelay(config, { root })).webReady, false);
    fs.rmSync(entry);
    assert.equal((await inspectRelay(config, { root })).webReady, false);
    await keeper.stop();
    assert.equal((await inspectRelay(config, { root })).state, "ready");
    const url = "http://127.0.0.1:" + config.viewerPort + "/.well-known/pi-remote/ready";
    assert.equal((await fetch(url)).status, 404);
    const response = await fetch(url, { headers: { Origin: "http://localhost", "X-Pi-Remote-Check": "1".repeat(40) } });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  } finally { await Promise.all([first.close(), other.close()]); }
  assert.equal((await inspectRelay(config, { root })).state, "offline");
});

test("a partial response, an unrelated HTTP 200 or one occupied port cannot claim the local installation", async t => {
  const root = rootWithConfig(t);
  const received = [];
  const server = http.createServer((req, res) => {
    received.push(JSON.stringify(req.headers));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"ignored":"private-body-value"');
  });
  const port = await freePort();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { localPort: port, viewerPort: server.address().port, localToken: "fixture-local-credential",
    viewerToken: "fixture-viewer-credential", adminToken: "fixture-admin-credential" };
  const keeper = attach.createLocalKeeper({ root, config, stateFile: path.join(root, "keeper.json"), probeTimeoutMs: 120,
    spawnImpl() { assert.fail("no spare listener should start"); } });
  try {
    await assert.rejects(keeper.ensureRelay(), e => e.code === "PORT_CONFLICT" && /timeout/.test(e.message) && !/private-body/.test(e.message));
    assert.equal(received.length, 1);
    assert(!received[0].includes("credential"));
    assert(server.listening);
  } finally { await keeper.stop(); server.closeAllConnections(); server.close(); }
});

test("stale keeper records cannot stop a separately launched process or a similarly named file", {
  skip: process.platform !== "linux",
}, async t => {
  const root = rootWithConfig(t);
  const stateFile = path.join(root, "owner.json");
  const entry = path.join(root, "relay/server.js");
  for (const [suffix, relayOwned, relayBirth] of [[".backup", true, ""], ["", false, ""], ["", true, "stale"]]) {
    fs.writeFileSync(entry + suffix, "console.log('ready'); setInterval(() => {}, 1000);");
    const child = spawn(process.execPath, [entry + suffix], { stdio: ["ignore", "pipe", "ignore"] });
    const exit = new Promise(resolve => child.once("exit", resolve));
    const keeper = attach.createLocalKeeper({ root, config: { localPort: 7001, viewerPort: 7002, viewerHost: "127.0.0.1" },
      stateFile, out() {}, healthz: async () => true });
    try {
      await new Promise(resolve => child.stdout.once("data", resolve));
      fs.writeFileSync(stateFile, JSON.stringify({ root, ownerPid: 2147483637, relayPid: child.pid, relayOwned, relayBirth }));
      await keeper.ensureRelay();
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
    } finally {
      await keeper.stop();
      child.kill("SIGTERM");
      await exit;
    }
  }
});

test("stopping during restart backoff cancels the pending restart and prevents further launches", async t => {
  let observed;
  const backoff = new Promise(resolve => { observed = resolve; });
  const { keeper, children, stateFile, viewerPort } = await keeperFixture(t, {}, line => {
    if (line.includes("restarting in")) observed();
  });
  await keeper.ensureRelay();
  assert.equal(children[0].kill("SIGKILL"), true);
  await backoff;
  const first = keeper.stop();
  assert.equal(keeper.stop(), first);
  await first;
  await assert.rejects(keeper.ensureRelay(), /stopped/);
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(await attach.httpHealthz(viewerPort, 250), false);
  assert.equal(children.length, 1);
});

test("opening and closing a share twice uses one lifecycle and ignores stale callbacks", async t => {
  const root = tmpDir();
  const stateFile = path.join(root, "state.json");
  let lookups = 0, starts = 0, stops = 0, changes = 0, callbacks, finish;
  const keeper = attach.createLocalKeeper({
    root, stateFile, out: () => {}, onOriginChange: () => { changes++; },
    resolveCloudflared: async () => { lookups++; return { bin: "mock" }; },
    tunnelStartImpl(o) {
      starts++;
      callbacks = o;
      return {
        args: [], child: () => null, ready: Promise.resolve(),
        stop: () => { stops++; return new Promise(resolve => { finish = resolve; }); },
      };
    },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await Promise.all([keeper.startTunnel(), keeper.startTunnel()]);
  assert.deepEqual([lookups, starts], [1, 1]);
  const first = keeper.stop();
  assert.equal(keeper.stop(), first);
  await until(() => finish, "shutdown started");
  finish();
  await first;
  callbacks.onUrl("https://fixture.invalid");
  callbacks.onReady("https://fixture.invalid");
  await keeper.startTunnel();
  assert.deepEqual([lookups, starts, stops, changes], [1, 1, 1, 0]);
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(keeper.tunnelUrl(), "");
  assert.equal(keeper.tunnelState().status, "off");
});
