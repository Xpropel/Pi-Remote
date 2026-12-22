"use strict";
/**
 * deploy/cloudflared.cjs: argument safety rules (tunnel only viewer port; refuse localPort),
 * URL extraction, binary resolution order (env > PATH > cache > download) and checksum mismatch
 * failure paths (fully mocked, no network), and startTunnel lifecycle (fake child + fake /ready probe).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const cf = require("../deploy/cloudflared.cjs");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-cf-test-"));
}

async function until(fn, what, ms = 4000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("Timed out waiting for: " + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

test("buildTunnelArgs: pins a single loopback viewer origin with --no-autoupdate and dedicated metrics", () => {
  const args = cf.buildTunnelArgs({ viewerPort: 7002, localPort: 7001, metricsPort: 20241 });
  assert.deepEqual(args, ["tunnel", "--url", "http://127.0.0.1:7002", "--no-autoupdate", "--metrics", "127.0.0.1:20241"]);
  assert.equal(args.filter((a) => a === "--url").length, 1);
});

test("buildTunnelArgs: throws when viewerPort matches localPort (never tunnel local channel)", () => {
  assert.throws(() => cf.buildTunnelArgs({ viewerPort: 7001, localPort: 7001, metricsPort: 20241 }), /refusing to expose the local channel over a tunnel/);
  assert.throws(() => cf.buildTunnelArgs({ viewerPort: 0, localPort: 7001, metricsPort: 20241 }), /viewerPort/);
  assert.throws(() => cf.buildTunnelArgs({ viewerPort: 7002, localPort: 7001, metricsPort: 70000 }), /metricsPort/);
});

test("verifyTunnelArgsSafe: accepts valid args; explains why localPort / external / multi-origin fail", () => {
  const good = cf.buildTunnelArgs({ viewerPort: 7002, localPort: 7001, metricsPort: 20241 });
  assert.equal(cf.verifyTunnelArgsSafe(good, { viewerPort: 7002, localPort: 7001 }), "");
  assert.match(cf.verifyTunnelArgsSafe(["tunnel", "--url", "http://127.0.0.1:7001"], { viewerPort: 7002, localPort: 7001 }), /not viewer port|local channel/);
  assert.match(cf.verifyTunnelArgsSafe(["tunnel", "--url", "http://192.168.1.10:7002"], { viewerPort: 7002, localPort: 7001 }), /not a loopback address/);
  assert.match(cf.verifyTunnelArgsSafe(["tunnel", "--url", "http://127.0.0.1:7002", "--url", "http://127.0.0.1:7002"], { viewerPort: 7002, localPort: 7001 }), /exactly one/);
  assert.match(cf.verifyTunnelArgsSafe(["tunnel", "--url", "http://127.0.0.1:7002", "https://evil.example.com"], { viewerPort: 7002, localPort: 7001 }), /Unexpected URL/);
  assert.match(cf.verifyTunnelArgsSafe(["run", "--url", "http://127.0.0.1:7002"], { viewerPort: 7002, localPort: 7001 }), /tunnel subcommand/);
});

test("extractTunnelUrl: parses URL from banner line; ignores unrelated text and other domains", () => {
  const banner = "2026-10-28T00:00:00Z INF |  https://brave-fox-123.trycloudflare.com  |";
  assert.equal(cf.extractTunnelUrl(banner), "https://brave-fox-123.trycloudflare.com");
  assert.equal(cf.extractTunnelUrl("Your quick Tunnel has been created! Visit it at https://a-b-c.trycloudflare.com/"), "https://a-b-c.trycloudflare.com");
  assert.equal(cf.extractTunnelUrl("https://example.com/trycloudflare.com"), null);
  assert.equal(cf.extractTunnelUrl("http://x-y.trycloudflare.com"), null);
  assert.equal(cf.extractTunnelUrl("no url yet"), null);
  assert.equal(cf.extractTunnelUrl(""), null);
});

test("pinned checksum table: all platforms define asset names and sha256 hashes pointing at pinned version", () => {
  for (const key of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64"]) {
    const asset = cf.releaseAsset(...key.split(/-(?=[^-]*$)/));
    assert.ok(asset, key);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(asset.file.includes("cloudflared"), asset.file);
  }
  const asset = cf.releaseAsset("linux", "x64");
  assert.equal(cf.releaseDownloadUrl(asset), `https://github.com/cloudflare/cloudflared/releases/download/${cf.CLOUDFLARED_VERSION}/cloudflared-linux-amd64`);
  assert.equal(cf.releaseAsset("freebsd", "x64"), null);
});

/** Fake --version spawnSync returning a known version string. */
function fakeVersionSpawn() {
  return (bin, args) => {
    if (Array.isArray(args) && args[0] === "--version") return { status: 0, stdout: "cloudflared version 2026.10.4 (built 2026-10-26)" };
    return { status: 1, stdout: "" };
  };
}

test("resolveCloudflared: explicit PI_REMOTE_CLOUDFLARED_BIN takes highest priority", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "cloudflared");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const r = await cf.resolveCloudflared({ environ: { PI_REMOTE_CLOUDFLARED_BIN: bin, PATH: "" }, spawnSyncImpl: fakeVersionSpawn(), cacheDir: path.join(dir, "cache") });
  assert.equal(r.source, "env");
  assert.equal(r.bin, bin);
  await assert.rejects(() => cf.resolveCloudflared({ environ: { PI_REMOTE_CLOUDFLARED_BIN: path.join(dir, "nope"), PATH: "" } }), /does not exist or is not executable/);
});

test("resolveCloudflared: falls back to system PATH next", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, "cloudflared"), "#!/bin/sh\n", { mode: 0o755 });
  const r = await cf.resolveCloudflared({ environ: { PATH: binDir }, spawnSyncImpl: fakeVersionSpawn(), cacheDir: path.join(dir, "cache") });
  assert.equal(r.source, "path");
  assert.equal(r.version, "2026.10.4");
});

test("resolveCloudflared: cache hit requires valid checksum; successful download persists executable to cache", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = Buffer.from("fake-cloudflared-binary-bytes");
  const table = { [`${process.platform}-${process.arch}`]: { file: "cloudflared-fake", sha256: sha256(payload) } };
  const cacheDir = path.join(dir, "cache");

  // First resolution: downloadImpl writes fake bytes with matching hash -> source=download
  const r1 = await cf.resolveCloudflared({
    environ: { PATH: "" },
    cacheDir,
    releaseTable: table,
    downloadImpl: async (url, dest) => {
      assert.ok(url.endsWith("/cloudflared-fake"), url);
      fs.writeFileSync(dest, payload);
    },
  });
  assert.equal(r1.source, "download");
  assert.equal(fs.readFileSync(r1.bin).toString(), payload.toString());
  if (process.platform !== "win32") assert.equal(fs.statSync(r1.bin).mode & 0o111, 0o111);

  // Second resolution: cache checksum matches -> source=cache, no re-download
  const r2 = await cf.resolveCloudflared({
    environ: { PATH: "" },
    cacheDir,
    releaseTable: table,
    downloadImpl: async () => {
      throw new Error("should not download again");
    },
  });
  assert.equal(r2.source, "cache");
});

test("resolveCloudflared: download checksum mismatch throws and cleans up; allowDownload=false reports error clearly", async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const table = { [`${process.platform}-${process.arch}`]: { file: "cloudflared-fake", sha256: sha256(Buffer.from("real-bytes")) } };
  const cacheDir = path.join(dir, "cache");
  await assert.rejects(
    () =>
      cf.resolveCloudflared({
        environ: { PATH: "" },
        cacheDir,
        releaseTable: table,
        downloadImpl: async (url, dest) => fs.writeFileSync(dest, "tampered-bytes"),
      }),
    /checksum mismatch/,
  );
  assert.equal(fs.existsSync(cf.cachedBinaryPath(cacheDir)), false);
  await assert.rejects(() => cf.resolveCloudflared({ environ: { PATH: "" }, cacheDir, releaseTable: table, allowDownload: false }), /not installed/);
});

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = [];
  }
  unref() {}
  kill(sig) {
    this.killCalls.push(sig);
    return true;
  }
  exit(code, signal = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

test("startTunnel: fires URL callback, waits for /ready before resolving, and kills process group on stop", async () => {
  const child = new FakeChild(4242);
  const groupKills = [];
  let urlSeen = "";
  let probes = 0;
  const handle = cf.startTunnel({
    platform: "linux",
    bin: "/fake/cloudflared",
    viewerPort: 7002,
    localPort: 7001,
    metricsPort: 20241,
    home: tmpDir(),
    spawnImpl: () => child,
    killImpl: (pid, sig) => groupKills.push([pid, sig]),
    probeReady: async () => ++probes >= 3,
    pollMs: 10,
    onUrl: (u) => {
      urlSeen = u;
    },
  });
  await until(() => handle.args, "args built");
  assert.deepEqual(handle.args, ["tunnel", "--url", "http://127.0.0.1:7002", "--no-autoupdate", "--metrics", "127.0.0.1:20241"]);
  child.stderr.emit("data", "INF |  https://brave-fox-123.trycloudflare.com  |");
  const ready = await handle.ready;
  assert.equal(ready.url, "https://brave-fox-123.trycloudflare.com");
  assert.equal(urlSeen, "https://brave-fox-123.trycloudflare.com");
  assert.equal(handle.state(), "ready");
  assert.equal(handle.url(), "https://brave-fox-123.trycloudflare.com");
  const stopPromise = handle.stop();
  assert.equal(handle.stop(), stopPromise);
  assert.equal(handle.url(), "");
  child.stdout.emit("data", "https://late-address.trycloudflare.com");
  assert.equal(handle.url(), "");
  assert.equal(urlSeen, "https://brave-fox-123.trycloudflare.com");
  // stop sends SIGTERM to the process group and waits for exit; trigger fake child exit here
  await until(() => groupKills.length > 0, "group SIGTERM sent");
  assert.deepEqual(groupKills[0], [-4242, "SIGTERM"]);
  child.exit(0);
  await stopPromise;
  assert.equal(handle.state(), "stopped");
});

test("startTunnel: child exiting before ready rejects ready and invokes onExit", async () => {
  const child = new FakeChild(4243);
  let exitInfo = null;
  const handle = cf.startTunnel({
    platform: "linux",
    bin: "/fake/cloudflared",
    viewerPort: 7002,
    localPort: 7001,
    metricsPort: 20242,
    home: tmpDir(),
    spawnImpl: () => child,
    probeReady: async () => false,
    pollMs: 10,
    onExit: (info) => {
      exitInfo = info;
    },
  });
  await until(() => handle.args, "args built");
  child.stderr.emit("data", "ERR boom");
  child.exit(1);
  await assert.rejects(() => handle.ready, /exited before the tunnel was ready/);
  assert.equal(handle.state(), "failed");
  assert.equal(exitInfo.code, 1);
});

test("startTunnel: rejects during arg assembly when viewerPort equals localPort without spawning", async () => {
  let spawned = false;
  const handle = cf.startTunnel({
    platform: "linux",
    bin: "/fake/cloudflared",
    viewerPort: 7001,
    localPort: 7001,
    metricsPort: 20243,
    home: tmpDir(),
    spawnImpl: () => {
      spawned = true;
      return new FakeChild(4244);
    },
    probeReady: async () => true,
  });
  await assert.rejects(() => handle.ready, /refusing to expose the local channel over a tunnel/);
  assert.equal(spawned, false);
});
