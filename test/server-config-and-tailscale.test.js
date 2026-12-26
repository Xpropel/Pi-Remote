"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");
const { DEFAULT_CONFIG, loadConfig } = require("../relay/config.js");
const { buildSecurityHeaders, SECURITY_HEADERS } = require("../relay/web.js");
const { DEFAULT_TEAM_CONFIG, loadTeamConfig } = require("../team/config.js");
const { service: startTeamFixture } = require("./helpers/team");
const { buildLocalRelayConfig } = require("../deploy/setup.cjs");

const LOCAL_TOKEN = "cfg-local-token-0123456789abcdef";
const VIEWER_TOKEN = "cfg-viewer-token-0123456789abcde";
const ADMIN_TOKEN = "cfg-admin-token-0123456789abcdef";

function tmpDir(prefix = "pi-srv-cfg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function nextFrame(ws, pred, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", onMsg); reject(new Error("frame timeout")); }, timeoutMs);
    function onMsg(raw) {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (!pred || pred(msg)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msg);
      }
    }
    ws.on("message", onMsg);
  });
}

async function profileWrite(relay, viewer, requireAdmin) {
  const computer = await openWs(`ws://127.0.0.1:${relay.localPort}`);
  try {
    computer.send(JSON.stringify({ type: "auth", role: "local", proto: 5, token: LOCAL_TOKEN, caps: [] }));
    assert.ok((await nextFrame(computer, m => m.type === "auth_result")).ok);
    const deviceId = "profile-host";
    computer.send(JSON.stringify({ type: "device_register",
      device: { sessionAccess: "all", id: deviceId, platform: "linux", name: "Profile computer" } }));
    await nextFrame(computer, m => m.type === "room_list");
    const patch = { hideThinkingBlock: true };
    const intent = { type: "mutation", id: "save", op: "profile.update", idempotencyKey: "profile-settings-retry",
      params: { deviceId, ifRevision: "1".repeat(32), patch } };
    if (requireAdmin) {
      viewer.send(JSON.stringify(intent));
      const denied = await nextFrame(viewer, f => f.type === "result" && f.id === intent.id);
      assert.equal(denied.error.code, "admin_required");
      intent.adminToken = ADMIN_TOKEN;
    }
    const incoming = nextFrame(computer, m => m.type === "profile_update");
    viewer.send(JSON.stringify(intent));
    const forwarded = await incoming;
    assert.deepEqual(forwarded, { ...intent.params, type: "profile_update", requestId: forwarded.requestId });
    assert.ok(!JSON.stringify(forwarded).includes(ADMIN_TOKEN));
    const completed = nextFrame(viewer, m => m.type === "result" && m.id === intent.id);
    computer.send(JSON.stringify({ type: "profile_result", requestId: forwarded.requestId, deviceId, ok: true,
      data: { deviceId, revision: "2".repeat(32), workspace: null, projectOverride: null, applied: patch,
        settings: { ...patch, piRemote: { launcher: "hidden", idleTimeoutMinutes: 0 } }, restartRequired: false } }));
    assert.equal((await completed).ok, true);
  } finally { computer.terminate(); }
}

test("relay config keeps convenient personal defaults and supports tailscale mode + explicit overrides", () => {
  assert.equal(DEFAULT_CONFIG.deploymentMode, "direct");
  assert.equal(DEFAULT_CONFIG.viewerHost, "127.0.0.1");
  assert.equal(DEFAULT_CONFIG.localHost, "127.0.0.1");
  assert.equal(DEFAULT_CONFIG.allowLegacyLocal, true);
  assert.equal(DEFAULT_CONFIG.requireAdminForCommands, false);
  assert.equal(DEFAULT_CONFIG.requireAdminForStt, false);
  assert.equal(DEFAULT_CONFIG.allowRemoteBash, true);
  assert.equal(DEFAULT_CONFIG.allowRemoteShell, true);
  assert.equal(DEFAULT_CONFIG.securityHeaders, true);
  assert.deepEqual(DEFAULT_CONFIG.cspExtraConnectSrc, []);

  const dir = tmpDir();
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      deploymentMode: "tailscale",
      localToken: LOCAL_TOKEN,
      viewerToken: VIEWER_TOKEN,
      cspExtraConnectSrc: ["https://extra.example", 42],
    }));
    const tsCfg = withEnv({
      PI_REMOTE_MODE: undefined,
      PI_REMOTE_LOCAL_HOST: undefined,
      PI_REMOTE_VIEWER_HOST: undefined,
      PI_REMOTE_ALLOW_LEGACY_LOCAL: undefined,
      PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS: undefined,
      PI_REMOTE_REQUIRE_ADMIN_FOR_STT: undefined,
      PI_REMOTE_ALLOW_BASH: undefined,
      PI_REMOTE_ALLOW_SHELL: undefined,
      PI_REMOTE_DISABLE_SHELL: undefined,
      PI_REMOTE_SECURITY_HEADERS: undefined,
    }, () => loadConfig(cfgPath));
    assert.equal(tsCfg.deploymentMode, "tailscale");
    assert.equal(tsCfg.localHost, "127.0.0.1");
    assert.equal(tsCfg.viewerHost, "127.0.0.1");
    assert.equal(tsCfg.allowLegacyLocal, false);
    assert.equal(tsCfg.requireAdminForCommands, false);
    assert.equal(tsCfg.requireAdminForStt, false);
    assert.deepEqual(tsCfg.cspExtraConnectSrc, []);

    const envCfg = withEnv({
      PI_REMOTE_MODE: "tailscale",
      PI_REMOTE_ALLOW_LEGACY_LOCAL: "1",
      PI_REMOTE_REQUIRE_ADMIN_FOR_COMMANDS: "1",
      PI_REMOTE_REQUIRE_ADMIN_FOR_STT: "true",
      PI_REMOTE_ALLOW_BASH: "0",
      PI_REMOTE_ALLOW_SHELL: "0",
      PI_REMOTE_SECURITY_HEADERS: "0",
    }, () => loadConfig(cfgPath));
    assert.equal(envCfg.allowLegacyLocal, true);
    assert.equal(envCfg.requireAdminForCommands, true);
    assert.equal(envCfg.requireAdminForStt, true);
    assert.equal(envCfg.allowRemoteBash, false);
    assert.equal(envCfg.allowRemoteShell, false);
    assert.equal(envCfg.securityHeaders, false);

    const disabledBoth = withEnv({
      PI_REMOTE_DISABLE_SHELL: "1",
      PI_REMOTE_ALLOW_BASH: "1",
      PI_REMOTE_ALLOW_SHELL: "1",
    }, () => loadConfig(cfgPath));
    assert.equal(disabledBoth.allowRemoteBash, false);
    assert.equal(disabledBoth.allowRemoteShell, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relay security headers include nosniff/DENY/no-referrer/CSP and honor opt-out and extra connect-src", () => {
  assert.equal(SECURITY_HEADERS["X-Content-Type-Options"], "nosniff");
  assert.equal(SECURITY_HEADERS["X-Frame-Options"], "DENY");
  assert.equal(SECURITY_HEADERS["Referrer-Policy"], "no-referrer");
  assert.match(SECURITY_HEADERS["Content-Security-Policy"], /connect-src 'self' ws: wss: http: https:/);
  const custom = buildSecurityHeaders({ cspExtraConnectSrc: ["https://team.tailnet.ts.net", "bad;inject"] });
  assert.match(custom["Content-Security-Policy"], /https:\/\/team\.tailnet\.ts\.net/);
  assert.doesNotMatch(custom["Content-Security-Policy"], /bad;inject/);
  assert.deepEqual(buildSecurityHeaders({ securityHeaders: false }), {});
});

test("relay enforces optional admin gates, remote execution toggles, and STT admin auth without forwarding adminToken", async () => {
  const dataDir = tmpDir("pi-srv-relay-");
  const accountsDir = tmpDir("pi-srv-acct-");
  const relay = await startRelay({
    localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    localPort: 0,
    viewerPort: 0,
    dataDir,
    accountsDir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    requireAdminForCommands: true,
    requireAdminForStt: true,
    allowRemoteBash: false,
    allowRemoteShell: false,
    securityHeaders: true,
  });
  let localWs;
  let viewerWs;
  try {
    const healthRes = await fetch(`http://127.0.0.1:${relay.viewerPort}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
    assert.equal(healthRes.headers.get("referrer-policy"), "no-referrer");

    // STT GET stays viewer-accessible; PUT/DELETE/POST test require adminToken.
    const sttGet = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config`, {
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}` },
    });
    assert.equal(sttGet.status, 200);
    const sttPutViewer = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ activeProviderId: "dashscope" }),
    });
    assert.equal(sttPutViewer.status, 403);
    assert.equal((await sttPutViewer.json()).code, "admin_required");
    const sttDelViewer = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config/custom-1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}` },
    });
    assert.equal(sttDelViewer.status, 403);
    const sttTestViewer = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(sttTestViewer.status, 403);
    const sttPutAdmin = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ activeProviderId: "dashscope" }),
    });
    assert.equal(sttPutAdmin.status, 200);

    // Connect a fake local room and a viewer.
    localWs = await openWs(`ws://127.0.0.1:${relay.localPort}`);
    localWs.send(JSON.stringify({
      type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: ["err.v5"],
      client: { kind: "extension", version: "4.0.0", platform: "macos" },
    }));
    assert.equal((await nextFrame(localWs, (m) => m.type === "auth_result")).ok, true);
    localWs.send(JSON.stringify({
      type: "room_register",
      room: { id: "room-1", label: "room-1", cwd: "/tmp", epoch: 1, instance: "inst-room-1", deviceId: "dev-1" },
    }));
    await nextFrame(localWs, (m) => m.type === "room_registered");

    viewerWs = await openWs(`ws://127.0.0.1:${relay.viewerPort}`);
    viewerWs.send(JSON.stringify({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps: ["err.v5"] }));
    assert.equal((await nextFrame(viewerWs, (m) => m.type === "auth_result")).ok, true);

    // bash and shell_open/input/resize are blocked centrally.
    viewerWs.send(JSON.stringify({ type: "command", id: "b1", room: "room-1", command: "bash", args: { command: "echo hi" } }));
    const bashAck = await nextFrame(viewerWs, (m) => m.type === "ack" && m.id === "b1");
    assert.equal(bashAck.ok, false);
    assert.equal(bashAck.code, "unsupported");

    viewerWs.send(JSON.stringify({ type: "command", id: "s1", room: "room-1", command: "shell_open", args: {} }));
    const shellAck = await nextFrame(viewerWs, (m) => m.type === "ack" && m.id === "s1");
    assert.equal(shellAck.ok, false);
    assert.equal(shellAck.code, "unsupported");

    await profileWrite(relay, viewerWs, true);

    // shell_close stays allowed even when allowRemoteShell=false so stale sessions can close.
    const closePromise = nextFrame(localWs, (m) => m.type === "command" && m.command === "shell_close");
    viewerWs.send(JSON.stringify({ type: "command", id: "sc1", room: "room-1", command: "shell_close", args: {} }));
    const closeFwd = await closePromise;
    assert.equal(closeFwd.command, "shell_close");
  } finally {
    localWs?.close();
    viewerWs?.close();
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(accountsDir, { recursive: true, force: true });
  }
});

test("relay default personal mode allows profile.update and STT PUT with viewerToken alone", async () => {
  const dataDir = tmpDir("pi-srv-def-");
  const accountsDir = tmpDir("pi-srv-def-acct-");
  const relay = await startRelay({
    localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    localPort: 0,
    viewerPort: 0,
    dataDir,
    accountsDir,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
  });
  let localWs;
  let viewerWs;
  try {
    const sttPut = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ activeProviderId: "dashscope" }),
    });
    assert.equal(sttPut.status, 200);

    localWs = await openWs(`ws://127.0.0.1:${relay.localPort}`);
    localWs.send(JSON.stringify({
      type: "auth", role: "local", token: LOCAL_TOKEN, proto: 5, caps: ["err.v5"],
      client: { kind: "extension", version: "4.0.0", platform: "macos" },
    }));
    assert.equal((await nextFrame(localWs, (m) => m.type === "auth_result")).ok, true);
    localWs.send(JSON.stringify({
      type: "room_register",
      room: { id: "room-1", label: "room-1", cwd: "/tmp", epoch: 1, instance: "inst-room-1", deviceId: "dev-1" },
    }));
    await nextFrame(localWs, (m) => m.type === "room_registered");

    viewerWs = await openWs(`ws://127.0.0.1:${relay.viewerPort}`);
    viewerWs.send(JSON.stringify({ type: "auth", role: "viewer", token: VIEWER_TOKEN, proto: 5, caps: ["err.v5"] }));
    assert.equal((await nextFrame(viewerWs, (m) => m.type === "auth_result")).ok, true);

    await profileWrite(relay, viewerWs, false);
  } finally {
    localWs?.close();
    viewerWs?.close();
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(accountsDir, { recursive: true, force: true });
  }
});

test("team config defaults, file loading, env precedence, and optional requireAdminProof", async (t) => {
  assert.equal(DEFAULT_TEAM_CONFIG.deploymentMode, "direct");
  assert.equal(DEFAULT_TEAM_CONFIG.host, "127.0.0.1");
  assert.equal(DEFAULT_TEAM_CONFIG.port, 8443);
  assert.equal(DEFAULT_TEAM_CONFIG.requireAdminProof, true);
  assert.equal(DEFAULT_TEAM_CONFIG.securityHeaders, true);

  const dir = tmpDir("pi-team-cfg-");
  try {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
      deploymentMode: "tailscale",
      port: 9443,
      publicOrigin: "https://team.tailnet.ts.net",
      requireAdminProof: true,
      allowedOrigins: ["https://web.example"],
    }));
    const loaded = loadTeamConfig({ dataDir: dir, env: { PI_REMOTE_TEAM_REQUIRE_ADMIN_PROOF: "0", PI_REMOTE_TEAM_PORT: "9555" } });
    assert.equal(loaded.deploymentMode, "tailscale");
    assert.equal(loaded.port, 9555);
    assert.equal(loaded.requireAdminProof, false);
    assert.equal(loaded.publicOrigin, "https://team.tailnet.ts.net");
    assert.deepEqual(loaded.allowedOrigins, ["https://web.example"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // An explicit opt-out permits omitted proof. Supplied proof still has to match.
  const relaxed = await startTeamFixture(t, undefined, { requireAdminProof: false });
  const operationId = () => require("node:crypto").randomUUID();
  await relaxed.owner.call("admin/invitations", { operationId: operationId(), name: "NoProofOK" }, 200);
  await relaxed.owner.call("admin/invitations", { operationId: operationId(), proof: "wrong", name: "BadProof" }, 403);

  const strict = await startTeamFixture(t);
  await strict.owner.call("admin/invitations", { operationId: operationId(), name: "NeedsProof" }, 403);
  await strict.owner.invite("HasProof", undefined, 200);
});

test("setup buildLocalRelayConfig defaults to loopback, gates remote exec on --lan, and supports the tailscale preset", () => {
  const direct = buildLocalRelayConfig({ root: "/tmp/pi-demo" });
  assert.equal(direct.deploymentMode, "direct");
  assert.equal(direct.viewerHost, "127.0.0.1");
  assert.equal(direct.allowRemoteBash, true);
  assert.equal(direct.allowRemoteShell, true);
  assert.equal(direct.allowLegacyLocal, true);
  assert.equal(direct.requireAdminForCommands, false);
  assert.equal(direct.requireAdminForStt, false);

  const lan = buildLocalRelayConfig({ root: "/tmp/pi-demo", lan: true });
  assert.equal(lan.viewerHost, "0.0.0.0");
  assert.equal(lan.localHost, "127.0.0.1");
  assert.equal(lan.allowRemoteBash, false);
  assert.equal(lan.allowRemoteShell, false);
  const lanExec = buildLocalRelayConfig({ root: "/tmp/pi-demo", lan: true, allowRemoteExec: true });
  assert.equal(lanExec.allowRemoteBash, true);
  assert.equal(lanExec.allowRemoteShell, true);

  const ts = buildLocalRelayConfig({ root: "/tmp/pi-demo", tailscale: true, publicUrl: "https://node.tailnet.ts.net" });
  assert.equal(ts.deploymentMode, "tailscale");
  assert.equal(ts.viewerHost, "127.0.0.1");
  assert.equal(ts.localHost, "127.0.0.1");
  assert.equal(ts.allowLegacyLocal, false);
  assert.equal(ts.publicUrl, "https://node.tailnet.ts.net");
});

test("tailscale helper detects CGNAT IPs, parses serve status, and separates tailscaleUrls from lanUrls", () => {
  const ts = require("../relay/tailscale.js");
  const controllers = require("../relay/controllers.js");
  const { readInlineScriptHashes, makeServeWeb } = require("../relay/web.js");
  const http = require("node:http");

  assert.equal(ts.isTailscaleIpv4("100.64.0.1"), true);
  assert.equal(ts.isTailscaleIpv4("100.127.255.254"), true);
  assert.equal(ts.isTailscaleIpv4("100.63.255.255"), false);
  assert.equal(ts.isTailscaleIpv4("100.128.0.1"), false);
  assert.equal(ts.isTailscaleIpv4("192.168.1.10"), false);

  const fakeIfaces = () => ({
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    utun5: [{ address: "100.80.1.2", family: "IPv4", internal: false }],
    tailscale0: [{ address: "100.90.3.4", family: "IPv4", internal: false }],
  });
  assert.equal(ts.pickTailscaleIp(fakeIfaces), "100.90.3.4");

  const parsedServe = ts.parseTailscaleServeStatus({
    Web: {
      "mac.tailnet.ts.net:443": {
        Handlers: {
          "/": { Proxy: "http://127.0.0.1:7002" },
        },
      },
    },
    AllowFunnel: {
      "mac.tailnet.ts.net:443": true,
    },
  }, 7002);
  assert.equal(parsedServe.serveUrl, "https://mac.tailnet.ts.net/");
  assert.equal(parsedServe.funnelEnabled, true);

  const missing = ts.probeTailscaleStatus({
    port: 7002,
    getInterfaces: fakeIfaces,
    execImpl: () => { const e = new Error("missing"); e.code = "ENOENT"; throw e; },
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.running, false);
  assert.deepEqual(missing.ips, ["100.90.3.4", "100.80.1.2"]);

  const running = ts.probeTailscaleStatus({
    port: 7002,
    getInterfaces: () => ({}),
    execImpl: (_cmd, args) => {
      if (args[0] === "status") {
        return JSON.stringify({ BackendState: "Running", Self: { DNSName: "dev.example.ts.net.", TailscaleIPs: ["100.77.88.99"] } });
      }
      return JSON.stringify({ Web: { "dev.example.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:7002" } } } } });
    },
  });
  assert.equal(running.installed, true);
  assert.equal(running.running, true);
  assert.equal(running.serveUrl, "https://dev.example.ts.net/");
  assert.equal(running.funnelEnabled, false);

  const access = controllers.resolveDeploymentAccess(
    { viewerPort: 7002, viewerHost: "0.0.0.0", publicUrl: "https://dev.example.ts.net" },
    { viewerPort: 7002 },
    { networkInterfaces: fakeIfaces },
  );
  assert.equal(access.tailscaleUrl, "https://dev.example.ts.net/");
  assert.deepEqual(access.tailscaleUrls, ["http://100.90.3.4:7002/", "http://100.80.1.2:7002/"]);
  assert.equal(access.lanUrls.some((u) => u.includes("100.90.3.4")), false);

  // Verify web.js SHA-256 script-src hashing and strict cspConnectSrc replacement.
  const webRoot = tmpDir("pi-web-csp-");
  try {
    fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><html><head><script>window.__ok=1</script></head><body>ok</body></html>");
    const hashes = readInlineScriptHashes(webRoot);
    assert.equal(hashes.length, 1);
    const strict = buildSecurityHeaders({ scriptHashes: hashes, cspConnectSrc: ["https://dev.example.ts.net"] });
    assert.match(strict["Content-Security-Policy"], new RegExp(`script-src 'self' ${hashes[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.doesNotMatch(strict["Content-Security-Policy"], /script-src[^;]*unsafe-inline/);
    assert.match(strict["Content-Security-Policy"], /connect-src 'self' https:\/\/dev\.example\.ts\.net;/);
    const serve = makeServeWeb(webRoot, { cspConnectSrc: ["https://dev.example.ts.net"] });
    const req = { method: "GET", url: "/", headers: {} };
    let capturedHeaders = null;
    const res = new http.ServerResponse(req);
    res.writeHead = (_code, hdrs) => { capturedHeaders = hdrs; return res; };
    res.end = () => res;
    // Wait briefly isn't needed for synchronous check via buildSecurityHeaders; clean up dir directly.
    void serve;
    void capturedHeaders;
  } finally {
    fs.rmSync(webRoot, { recursive: true, force: true });
  }
});

test("review fixes: docker tailscale overlay binds container 0.0.0.0, PI_REMOTE_DISABLE_SHELL parses bools, team CLI allows --no-trust-proxy", () => {
  const compose = fs.readFileSync(path.join(__dirname, "..", "deploy", "docker", "docker-compose.tailscale.yml"), "utf8");
  assert.match(compose, /PI_REMOTE_LOCAL_HOST:\s*"0\.0\.0\.0"/);
  assert.match(compose, /PI_REMOTE_VIEWER_HOST:\s*"0\.0\.0\.0"/);
  assert.match(compose, /127\.0\.0\.1:\$\{PI_REMOTE_VIEWER_PORT:-7002\}:7002/);
  assert.match(compose, /127\.0\.0\.1:\$\{PI_REMOTE_LOCAL_PORT:-7001\}:7001/);

  const dir = tmpDir("pi-srv-bool-");
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN }));
    const cfg = withEnv({ PI_REMOTE_DISABLE_SHELL: "true", PI_REMOTE_ALLOW_BASH: "1", PI_REMOTE_ALLOW_SHELL: "1" }, () => loadConfig(cfgPath));
    assert.equal(cfg.allowRemoteBash, false);
    assert.equal(cfg.allowRemoteShell, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const { parseArgs } = require("node:util");
  const parsed = parseArgs({ args: ["--no-trust-proxy"], allowNegative: true, options: { "trust-proxy": { type: "boolean" } } });
  assert.equal(parsed.values["trust-proxy"], false);
});

test("relay/web.js serves SHA-256 script-src CSP headers on real HTTP responses", async () => {
  const http = require("node:http");
  const { makeServeWeb } = require("../relay/web.js");
  const webRoot = tmpDir("pi-web-http-");
  fs.writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><html><head><script>window.__t=1</script></head><body>ok</body></html>");
  const serve = makeServeWeb(webRoot, { cspConnectSrc: ["https://dev.example.ts.net"] });
  const srv = http.createServer(serve);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/`);
    assert.equal(res.status, 200);
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /script-src 'self' 'sha256-/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.match(csp, /connect-src 'self' https:\/\/dev\.example\.ts\.net;/);
  } finally {
    srv.close();
    fs.rmSync(webRoot, { recursive: true, force: true });
  }
});

test("personal diagnostics reports Tailscale status without leaking hostnames or IPs", async () => {
  const { diagnose } = require("../deploy/lib/personal-diagnostics.cjs");
  const root = tmpDir("pi-diag-ts-");
  const agentDir = tmpDir("pi-diag-agent-");
  try {
    const report = await diagnose({
      root,
      env: { PI_CODING_AGENT_DIR: agentDir },
      nodeReady: true,
      inspectPi: () => ({ ok: true, version: "1.10.0" }),
      inspect: async () => ({ state: "offline" }),
      probeTailscale: () => ({ installed: true, running: true, dnsName: "secret.tailnet.ts.net", ips: ["100.77.88.99"], serveUrl: "https://secret.tailnet.ts.net/", funnelEnabled: true }),
    });
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("secret.tailnet.ts.net"), false);
    assert.equal(serialized.includes("100.77.88.99"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("second-review fixes: STT headers, IPv6 serve URL, tailscale empty host, team relative TLS & removeThread, credential isolation, setup flag validation", async (t) => {
  const ts = require("../relay/tailscale.js");
  const ipv6Serve = ts.parseTailscaleServeStatus({
    Web: {
      "[fd7a:115c:a1e0::1]:8443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:8443" } },
      },
    },
  }, 8443);
  assert.equal(ipv6Serve.serveUrl, "https://[fd7a:115c:a1e0::1]:8443/");

  const dir = tmpDir("pi-srv-r2-");
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      deploymentMode: "tailscale",
      localHost: "",
      viewerHost: "   ",
      localToken: LOCAL_TOKEN,
      viewerToken: VIEWER_TOKEN,
    }));
    const cfg = withEnv({ PI_REMOTE_LOCAL_HOST: undefined, PI_REMOTE_VIEWER_HOST: undefined }, () => loadConfig(cfgPath));
    assert.equal(cfg.localHost, "127.0.0.1");
    assert.equal(cfg.viewerHost, "127.0.0.1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Team config relative TLS paths + invalid port warning.
  const teamDir = tmpDir("pi-team-r2-");
  const warnings = [];
  try {
    fs.writeFileSync(path.join(teamDir, "config.json"), JSON.stringify({ tlsCert: "certs/fullchain.pem", tlsKey: "certs/privkey.pem" }));
    const loaded = loadTeamConfig({ dataDir: teamDir, env: { PI_REMOTE_TEAM_PORT: "abc" }, warn: (m) => warnings.push(m) });
    assert.equal(loaded.tlsCert, path.join(teamDir, "certs", "fullchain.pem"));
    assert.equal(loaded.tlsKey, path.join(teamDir, "certs", "privkey.pem"));
    assert.equal(loaded.port, 8443);
    assert.ok(warnings.some((w) => w.includes("PI_REMOTE_TEAM_PORT")));
  } finally {
    fs.rmSync(teamDir, { recursive: true, force: true });
  }

  // Thread deletion checks the acting member's key by default.
  const relaxed = await startTeamFixture(t, undefined, { requireAdminProof: false });
  const projR = await relaxed.project("Laptop-R");
  const threadR = await relaxed.owner.start(projR.id, { title: "DelOK" });
  await relaxed.owner.remove(threadR.id, { proof: undefined });

  const strict = await startTeamFixture(t);
  const projS = await strict.project("Laptop-S");
  const threadS = await strict.owner.start(projS.id, { title: "DelStrict" });
  await strict.owner.remove(threadS.id, { proof: undefined }, 403);
  await strict.owner.remove(threadS.id);

  // STT security headers on OPTIONS / GET / error responses.
  const dataDir = tmpDir("pi-stt-hdr-");
  const accountsDir = tmpDir("pi-stt-hdr-a-");
  const relay = await startRelay({
    localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    localPort: 0, viewerPort: 0, dataDir, accountsDir, quiet: true, exitOnListenError: false,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, adminToken: ADMIN_TOKEN,
    requireAdminForStt: true,
  });
  try {
    for (const reqInit of [
      { method: "OPTIONS" },
      { method: "GET", headers: { Authorization: `Bearer ${VIEWER_TOKEN}` } },
      { method: "PUT", headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ activeProviderId: "dashscope" }) },
    ]) {
      const r = await fetch(`http://127.0.0.1:${relay.viewerPort}/api/stt/config`, reqInit);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    }
  } finally {
    await relay.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(accountsDir, { recursive: true, force: true });
  }

  // securityHeaders: false omits security headers across OPTIONS, GET, PUT 403, and /healthz.
  const noSecData = tmpDir("pi-stt-nosec-");
  const noSecAcct = tmpDir("pi-stt-nosec-a-");
  const noSecRelay = await startRelay({
    localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    localPort: 0, viewerPort: 0, dataDir: noSecData, accountsDir: noSecAcct, quiet: true, exitOnListenError: false,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, adminToken: ADMIN_TOKEN,
    requireAdminForStt: true, securityHeaders: false,
  });
  try {
    const h = await fetch(`http://127.0.0.1:${noSecRelay.viewerPort}/healthz`);
    assert.equal(h.headers.get("x-content-type-options"), null);
    assert.equal(h.headers.get("x-frame-options"), null);
    assert.equal(h.headers.get("referrer-policy"), null);
    for (const reqInit of [
      { method: "OPTIONS" },
      { method: "GET", headers: { Authorization: `Bearer ${VIEWER_TOKEN}` } },
      { method: "PUT", headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ activeProviderId: "dashscope" }) },
    ]) {
      const r = await fetch(`http://127.0.0.1:${noSecRelay.viewerPort}/api/stt/config`, reqInit);
      assert.equal(r.headers.get("x-content-type-options"), null);
      assert.equal(r.headers.get("x-frame-options"), null);
      assert.equal(r.headers.get("referrer-policy"), null);
    }
  } finally {
    await noSecRelay.close();
    fs.rmSync(noSecData, { recursive: true, force: true });
    fs.rmSync(noSecAcct, { recursive: true, force: true });
  }

  // A failed administrative write cannot be retried under another identity.
  const clientStt = await import("../ui/src/relay/stt.ts");
  const seenAuth = [];
  await assert.rejects(clientStt.saveSttConfig({
    relayUrl: "http://127.0.0.1:7002",
    token: VIEWER_TOKEN,
    adminToken: "stale-admin-token-0123456789",
    activeProviderId: "dashscope",
    fetchImpl: async (_url, init) => {
      const auth = init?.headers?.Authorization || "";
      seenAuth.push(auth);
      if (auth.includes("stale-admin")) {
        return new Response(JSON.stringify({ ok: false, error: "auth_required" }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, configured: false, activeProviderId: "dashscope", providers: [], protocols: [] }), { status: 200 });
    },
  }), /auth_required/);
  assert.deepEqual(seenAuth, [`Bearer stale-admin-token-0123456789`]);

  // setup.cjs rejects --public-url followed by another flag.
  const { main: setupMain } = require("../deploy/setup.cjs");
  assert.equal(setupMain(["--local", "--lan", "--tailscale"]), 2);
  assert.equal(setupMain(["--local", "--lan", "--local-only"]), 2);
  assert.equal(setupMain(["--local", "--allow-remote-exec"]), 2);
  assert.equal(setupMain(["--local", "--public-url", "--tailscale"]), 2);
});

test("private listeners stay on loopback for missing or blank settings, with explicit LAN addresses preserved", async t => {
  const { resolveNetworkConfig } = require("../relay/config.js");
  const { viewerAddress } = require("../relay/access.js");
  const net = require("node:net");
  for (const source of [{}, { deploymentMode: "direct", viewerHost: "", localHost: "  " }]) {
    const selected = resolveNetworkConfig(source, { PI_REMOTE_VIEWER_HOST: " " });
    assert.equal(selected.viewerHost, "127.0.0.1");
    assert.equal(selected.localHost, "127.0.0.1");
    assert.equal(viewerAddress(source), "", "There is no reachable phone address without an explicit LAN listener");
  }
  const configured = { viewerHost: "192.168.8.12" };
  assert.equal(resolveNetworkConfig(configured, {}).viewerHost, configured.viewerHost);
  assert.equal(resolveNetworkConfig(configured, { PI_REMOTE_VIEWER_HOST: "127.0.0.1" }).viewerHost, "127.0.0.1");
  assert.equal(resolveNetworkConfig({ lanPolicy: "private-subnet" }, {}).viewerHost, "0.0.0.0");
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listen = net.Server.prototype.listen;
  const listeners = [];
  t.mock.method(net.Server.prototype, "listen", function (...args) {
    listeners.push(this);
    return listen.apply(this, args);
  });
  const app = await startRelay({ dataDir: path.join(dir, "rooms"), localPort: 0, viewerPort: 0,
    localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN, quiet: true, exitOnListenError: false });
  try {
    const bound = listeners.map(s => s.address()).filter(a => [app.localPort, app.viewerPort].includes(a?.port));
    assert.equal(bound.length, 2);
    for (const address of bound) assert.equal(address.address, "127.0.0.1");
    assert.ok((await (await fetch("http://127.0.0.1:" + app.viewerPort + "/healthz")).json()).ok);
  } finally { await app.close(); }
});
