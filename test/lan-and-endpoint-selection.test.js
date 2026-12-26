"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  normalizeRemoteIp,
  isLoopbackIp,
  ipv6Prefix64,
  isLinkLocalIpv6,
  isUlaIpv6,
  isTailscaleIpv6,
  lanIpv6Candidates,
  isAllowedPrivateSource,
} = require("../relay/access.js");
const { loadConfig } = require("../relay/config.js");
const { resolveDeploymentAccess, detectIpv6LanUrls } = require("../relay/controllers.js");
const { startRelay } = require("../relay/server.js");
const { diagnose } = require("../deploy/lib/personal-diagnostics.cjs");

const LOCAL_TOKEN = "lan-local-token-0123456789abcdef";
const VIEWER_TOKEN = "lan-viewer-token-0123456789abcde";

function tmpDir(prefix = "pi-lan-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test("access helpers classify loopback, RFC1918, Tailscale, link-local, ULA, and same-/64 IPv6 sources", () => {
  const fakeIfaces = () => ({
    en0: [
      { address: "10.20.30.40", family: "IPv4", internal: false },
      { address: "fe80::1234", family: "IPv6", internal: false },
      { address: "2001:db8:0:1f:ff0:e7d2:e72a:331", family: "IPv6", internal: false, temporary: true },
      { address: "fd12:3456:789a::1", family: "IPv6", internal: false, temporary: false },
    ],
    utun5: [
      { address: "100.124.98.14", family: "IPv4", internal: false },
      { address: "fd7a:115c:a1e0::d801:62d4", family: "IPv6", internal: false },
    ],
  });

  assert.equal(normalizeRemoteIp("::ffff:192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeRemoteIp("fe80::1%en0"), "fe80::1");
  assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
  assert.equal(ipv6Prefix64("2001:db8:0:1f:ffe:5499:a1f2:ce5d"), "2001:db8:0:1f::/64");
  assert.equal(isLinkLocalIpv6("fe80::1"), true);
  assert.equal(isUlaIpv6("fd12:3456::1"), true);
  assert.equal(isTailscaleIpv6("fd7a:115c:a1e0::d801:62d4"), true);

  const v6Candidates = lanIpv6Candidates(fakeIfaces);
  assert.equal(v6Candidates.some((c) => c.address.startsWith("fe80:")), false);
  assert.equal(v6Candidates.some((c) => c.address.startsWith("fd7a:115c:a1e0:")), false);
  assert.equal(v6Candidates[0].address, "fd12:3456:789a::1"); // ULA + stable ranks ahead of global temporary IPv6

  // Default (allowIpv6Lan=false): loopback, RFC1918, Tailscale allowed; public IPv4 & IPv6 blocked.
  assert.equal(isAllowedPrivateSource("127.0.0.1", { getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("::ffff:192.168.1.10", { getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("100.64.0.10", { getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("fd7a:115c:a1e0::1", { getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("8.8.8.8", { getInterfaces: fakeIfaces }), false);
  assert.equal(isAllowedPrivateSource("2001:db8:0:1f:ffe:5499:a1f2:ce5d", { getInterfaces: fakeIfaces }), false);

  // Opt-in allowIpv6Lan=true: same-/64 prefix, link-local, and ULA allowed; other global IPv6 blocked.
  assert.equal(isAllowedPrivateSource("2001:db8:0:1f:ffe:5499:a1f2:ce5d", { allowIpv6Lan: true, getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("fe80::2", { allowIpv6Lan: true, getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("fd12:3456:789a::2", { allowIpv6Lan: true, getInterfaces: fakeIfaces }), true);
  assert.equal(isAllowedPrivateSource("2001:db8::1", { allowIpv6Lan: true, getInterfaces: fakeIfaces }), false);
});

test("relay config supports lanPolicy, allowLanLocal, allowIpv6Lan and controllers expose Tailscale Serve alongside personalAccess", () => {
  const dir = tmpDir("pi-lan-cfg-");
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      localToken: LOCAL_TOKEN,
      viewerToken: VIEWER_TOKEN,
      lanPolicy: "private-subnet",
      allowLanLocal: true,
      allowIpv6Lan: true,
    }));
    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.lanPolicy, "private-subnet");
    assert.equal(cfg.allowLanLocal, true);
    assert.equal(cfg.allowIpv6Lan, true);
    assert.equal(cfg.viewerHost, "::");
    assert.equal(cfg.localHost, "::");

    const fakeIfaces = () => ({
      en0: [
        { address: "192.168.1.50", family: "IPv4", internal: false },
        { address: "2001:db8:0:1f:ff0:e7d2:e72a:331", family: "IPv6", internal: false },
      ],
      utun5: [{ address: "100.124.98.14", family: "IPv4", internal: false }],
    });
    const access = resolveDeploymentAccess(
      { viewerPort: 7002, viewerHost: "::", lanPolicy: "private-subnet", allowIpv6Lan: true },
      { viewerPort: 7002, tailscaleServeUrl: "https://mac.tailnet.ts.net" },
      { networkInterfaces: fakeIfaces },
    );
    assert.equal(access.tailscaleUrl, "https://mac.tailnet.ts.net/");
    assert.deepEqual(access.tailscaleUrls, ["http://100.124.98.14:7002/"]);
    assert.deepEqual(access.lanUrls, ["http://192.168.1.50:7002/"]);
    assert.deepEqual(access.ipv6Urls, ["http://[2001:db8:0:1f:ff0:e7d2:e72a:331]:7002/"]);
    assert.equal(detectIpv6LanUrls(7002, { networkInterfaces: fakeIfaces }).length, 1);

    // Pinned personalAccess hides raw tailscaleUrls (not listening on 100.x) while keeping HTTPS tailscaleUrl from serve.
    const pinnedAccess = resolveDeploymentAccess(
      { viewerPort: 7002, viewerHost: "127.0.0.1", localHost: "127.0.0.1", personalAccess: "192.168.1.50" },
      { viewerPort: 7002, lanAddress: "192.168.1.50", tailscaleServeUrl: "https://mac.tailnet.ts.net" },
      { networkInterfaces: fakeIfaces },
    );
    assert.equal(pinnedAccess.tailscaleUrl, "https://mac.tailnet.ts.net/");
    assert.equal(pinnedAccess.tailscaleUrls, undefined);
    assert.deepEqual(pinnedAccess.lanUrls, ["http://192.168.1.50:7002/"]);
    assert.equal(pinnedAccess.ipv6Urls, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("relay persists stable non-secret relayId across restarts and exposes it on /healthz", async () => {
  const dataDir = tmpDir("pi-rid-d-");
  const accountsDir = tmpDir("pi-rid-a-");
  try {
    const r1 = await startRelay({
      localPort: 0, viewerPort: 0, dataDir, accountsDir, quiet: true, exitOnListenError: false,
      localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN,
    });
    let id1 = "";
    try {
      const res = await fetch(`http://127.0.0.1:${r1.viewerPort}/healthz`);
      const body = await res.json();
      assert.match(body.relayId, /^[a-f0-9]{32}$/);
      id1 = body.relayId;
    } finally {
      await r1.close();
    }

    const r2 = await startRelay({
      localPort: 0, viewerPort: 0, dataDir, accountsDir, quiet: true, exitOnListenError: false,
      localToken: LOCAL_TOKEN, viewerToken: VIEWER_TOKEN,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${r2.viewerPort}/healthz`);
      const body = await res.json();
      assert.equal(body.relayId, id1);
    } finally {
      await r2.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(accountsDir, { recursive: true, force: true });
  }
});

test("UI multi-endpoint probing prefers LAN > IPv6 > Tailscale > Public, enforces relayId match, and skips ws:// on https:// pages", async () => {
  const ep = await import("../ui/src/relay/relayEndpoint.ts");
  const ctrl = await import("../ui/src/relay/controllers.ts");
  assert.equal(ep.classifyEndpointTier("ws://192.168.1.10:7002/"), 0);
  assert.equal(ep.classifyEndpointTier("ws://[fd12:3456::1]:7002/"), 0);
  assert.equal(ep.classifyEndpointTier("ws://[2001:db8:0:1f::1]:7002/"), 1);
  assert.equal(ep.classifyEndpointTier("wss://mac.tailnet.ts.net/"), 2);
  assert.equal(ep.classifyEndpointTier("ws://100.64.0.10:7002/"), 2);
  assert.equal(ep.classifyEndpointTier("wss://relay.example.com/"), 3);

  const storage = makeMemoryStorage();
  const relayId = "0123456789abcdef0123456789abcdef";
  ep.saveServerProfile({ url: "wss://relay.example.com/", name: "Main", token: "tok" }, storage);
  ep.updateServerProfileCandidates("wss://relay.example.com/", {
    relayId,
    fallbackUrls: ["ws://127.0.0.1:7002/", "ws://192.168.1.10:7002/", "wss://mac.tailnet.ts.net/"],
  }, storage);
  const loaded = ep.loadSavedServers(storage)[0];
  assert.equal(loaded.relayId, relayId);
  assert.deepEqual(loaded.fallbackUrls, ["ws://192.168.1.10:7002/", "wss://mac.tailnet.ts.net/"]);

  // LAN wins when relayId matches; mismatched relayId on LAN is rejected in favor of matching Tailscale.
  const pickedMatch = await ep.probeFastestRelayEndpoint({
    primaryUrl: "wss://relay.example.com/",
    candidates: ["ws://192.168.1.10:7002/", "wss://mac.tailnet.ts.net/"],
    expectedRelayId: relayId,
    pageProtocol: "capacitor:",
    fetchImpl: async (url) => {
      if (url.startsWith("http://192.168.1.10")) return new Response(JSON.stringify({ ok: true, relayId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, relayId }), { status: 200 });
    },
  });
  assert.equal(pickedMatch.url, "wss://mac.tailnet.ts.net/");

  // HTTPS browser page skips insecure ws:// LAN candidates automatically (avoids mixed-content errors).
  const probedUrls = [];
  const pickedHttps = await ep.probeFastestRelayEndpoint({
    primaryUrl: "wss://relay.example.com/",
    candidates: ["ws://192.168.1.10:7002/", "wss://mac.tailnet.ts.net/"],
    expectedRelayId: relayId,
    pageProtocol: "https:",
    fetchImpl: async (url) => {
      probedUrls.push(url);
      return new Response(JSON.stringify({ ok: true, relayId }), { status: 200 });
    },
  });
  assert.equal(probedUrls.some((u) => u.startsWith("http://192.168.1.10")), false);
  assert.equal(pickedHttps.url, "wss://mac.tailnet.ts.net/");

  // buildControllerAccessOptions surfaces tailscaleUrl, tailscaleUrls, and ipv6Urls distinctly.
  const opts = ctrl.buildControllerAccessOptions({
    publicUrl: "",
    lanUrls: ["http://192.168.1.10:7002/"],
    tailscaleUrl: "https://mac.tailnet.ts.net/",
    tailscaleUrls: ["http://100.124.98.14:7002/"],
    ipv6Urls: ["http://[2001:db8:0:1f::1]:7002/"],
    viewerPort: 7002,
    serverName: "Mac",
  }, { native: true });
  assert.ok(opts.some((o) => o.kind === "tailscale" && o.url === "https://mac.tailnet.ts.net/"));
  assert.ok(opts.some((o) => o.kind === "ipv6" && o.url === "http://[2001:db8:0:1f::1]:7002/"));
});

test("personal diagnostics flags Windows Public firewall profile without leaking adapter names or IPs", async () => {
  const root = tmpDir("pi-fw-root-");
  const agentDir = tmpDir("pi-fw-agent-");
  try {
    const report = await diagnose({
      root,
      env: { PI_CODING_AGENT_DIR: agentDir },
      nodeReady: true,
      inspectPi: () => ({ ok: true, version: "1.10.0" }),
      inspect: async () => ({ state: "offline" }),
      probeTailscale: () => ({ installed: false, running: false, dnsName: "", ips: [], serveUrl: "", funnelEnabled: false }),
      probeFirewall: () => ({ hasPublicProfile: true }),
    });
    assert.ok(report.checks.some((c) => c.id === "firewall" && c.status === "warn" && c.code === "public_profile"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("PR #6 follow-up optimizations: tailscale+private-subnet warning, local verifyClient, viewer 403 headers, pre-auth fallback reset", () => {
  const { loadConfig } = require("../relay/config.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lan-opt-"));
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const cfgPath = path.join(dir, "config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
      deploymentMode: "tailscale",
      lanPolicy: "private-subnet",
      localToken: "opt-local-token-0123456789abcdef",
      viewerToken: "opt-viewer-token-0123456789abcde",
    }));
    const prevViewer = process.env.PI_REMOTE_VIEWER_HOST;
    const prevMode = process.env.PI_REMOTE_MODE;
    const prevLan = process.env.PI_REMOTE_LAN_POLICY;
    delete process.env.PI_REMOTE_VIEWER_HOST;
    delete process.env.PI_REMOTE_MODE;
    delete process.env.PI_REMOTE_LAN_POLICY;
    try {
      const cfg = loadConfig(cfgPath);
      assert.equal(cfg.viewerHost, "0.0.0.0");
      assert.ok(warnings.some((w) => w.includes('lanPolicy="private-subnet"') && w.includes('deploymentMode="tailscale"')));
    } finally {
      if (prevViewer !== undefined) process.env.PI_REMOTE_VIEWER_HOST = prevViewer;
      if (prevMode !== undefined) process.env.PI_REMOTE_MODE = prevMode;
      if (prevLan !== undefined) process.env.PI_REMOTE_LAN_POLICY = prevLan;
    }
  } finally {
    console.warn = origWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const localSrc = fs.readFileSync(path.join(__dirname, "..", "relay", "local.js"), "utf8");
  assert.match(localSrc, /verifyClient:\s*\(info,\s*done\)\s*=>\s*\(localSourceAllowed\(info\.req\)\s*\?\s*done\(true\)\s*:\s*done\(false,\s*403,\s*"Private network only"\)\)/);

  const viewerSrc = fs.readFileSync(path.join(__dirname, "..", "relay", "viewer.js"), "utf8");
  assert.match(viewerSrc, /Access restricted to private network sources/);
  assert.match(viewerSrc, /const sec = config\.securityHeaders === false \? \{\} : \{[\s\S]*?"X-Content-Type-Options": "nosniff"/);

  const useRelaySrc = fs.readFileSync(path.join(__dirname, "..", "ui", "src", "relay", "useRelay.ts"), "utf8");
  assert.match(useRelaySrc, /currentSocket\.readyState === WebSocket\.CONNECTING/);

  assert.match(useRelaySrc, /endpointRotation\.current\.authenticated\(activeWsUrl\)/);
  assert.ok(useRelaySrc.split(/\r?\n/).length <= 5100, "useRelay.ts stays within modularization line guard");
});

test("pre-auth network failure rotates the endpoint while login verification and registry outages retain it", async () => {
  const { RelayEndpointRotation } = await import("../ui/src/relay/relayEndpoint.ts");
  const idle = { signedIn: false, authUnavailable: false, verifying: false };
  for (const pending of [{ verifying: true }, { authUnavailable: true }, { signedIn: true }]) {
    const routes = new RelayEndpointRotation();
    routes.next("home");
    routes.probed(["home", "lan", "remote"]);
    routes.disconnected("home", idle);
    assert.equal(routes.next("home"), "lan");
    routes.disconnected("lan", { ...idle, ...pending });
    assert.equal(routes.next("home"), "lan");
    routes.disconnected("lan", idle);
    assert.equal(routes.next("home"), "remote");
  }
});

test("an authenticated advertisement replaces old alternate URLs including the last withdrawn address", async t => {
  const ep = await import("../ui/src/relay/relayEndpoint.ts");
  const storage = makeMemoryStorage();
  const primary = "wss://relay.example.invalid/";
  const relayId = "a".repeat(32);
  ep.saveServerProfile({ url: primary, name: "Primary", token: "local-credential" }, storage);
  const writes = t.mock.method(storage, "setItem");
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("a profile update must not trigger a probe"); });
  const publish = options => ep.recordDiscoveredRelayEndpoints(primary, {
    relayId, accountId: "admin",
    access: { publicUrl: "", viewerPort: 7002, serverName: "Primary", lanUrls: [], ...options },
  }, storage);
  publish({ publicUrl: "https://temporary.example.invalid/", lanUrls: ["http://192.168.1.10:7002/"] });
  const current = () => ep.loadSavedServers(storage)[0];
  assert.equal(current().relayId, relayId);
  assert.deepEqual(current().fallbackUrls, ["ws://192.168.1.10:7002/", "wss://temporary.example.invalid/"]);
  publish({ publicUrl: "https://temporary.example.invalid/", lanUrls: ["http://192.168.1.10:7002/"] });
  assert.equal(writes.mock.callCount(), 1, "unchanged metadata does not rewrite credential storage");
  publish({ tailscaleUrl: "https://home.example.invalid/" });
  assert.deepEqual(current().fallbackUrls, ["wss://home.example.invalid/"]);
  publish({});
  assert.equal(current().fallbackUrls, undefined);
  assert.equal(current().token, "local-credential");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 3);
});
