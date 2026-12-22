"use strict";
/**
 * cloudflared manager -- public quick tunnel (Cloudflare quick tunnel) for serverless (local) mode.
 *
 * Responsibilities (3 total): find/download the cloudflared binary, launch the quick tunnel with
 * hardcoded safe arguments, extract the generated *.trycloudflare.com URL for the caller to display,
 * and reap the process (group) on exit.
 *
 * Security invariants (design §3/§5, enforced here):
 *   - Tunnel target is hardcoded to http://127.0.0.1:<viewerPort> (the single allowed origin).
 *     The local channel port (localPort) is never tunneled -- buildTunnelArgs throws if
 *     viewerPort === localPort, and verifyTunnelArgsSafe lets doctor re-verify recorded args.
 *   - Binary resolution order: explicit PI_REMOTE_CLOUDFLARED_BIN > system PATH > local cache >
 *     pinned official GitHub Release download. Both downloaded and cached binaries must pass
 *     SHA256 verification (table below); mismatches are deleted and rejected without executing.
 *   - Child runs with an isolated HOME: if ~/.cloudflared has a named tunnel config.yaml,
 *     quick tunnel refuses to run (known upstream behavior); isolation avoids conflicts.
 *   - Quick tunnel URLs change on every start; callers must display the new URL each time.
 *
 * Pinned version and checksum table source: https://github.com/cloudflare/cloudflared/releases/tag/2026.10.4
 *   (Released 2026-10-26; sha256 values taken from the GitHub Release API asset digest field,
 *    verified 2026-10-28, with linux-amd64 re-checked after download. Update the whole table when upgrading.)
 * macOS releases ship as .tgz (containing a single cloudflared binary): the archive hash is verified,
 * and extraction uses the system tar binary.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

const HOST_PLATFORM = process.platform;

const CLOUDFLARED_VERSION = "2026.10.4";
const RELEASE_BASE = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`;

/** Platform-arch -> official asset map. Key: `${platform}-${arch}` (Node process.platform / process.arch). */
const RELEASE_ASSETS = {
  "linux-x64": { file: "cloudflared-linux-amd64", sha256: "ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42" },
  "linux-arm64": { file: "cloudflared-linux-arm64", sha256: "2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6" },
  "linux-arm": { file: "cloudflared-linux-arm", sha256: "f29b44e97ec18dd2971dfdd9bad0c6d460aaa78223b91b186219f02135c08d8c" },
  "linux-ia32": { file: "cloudflared-linux-386", sha256: "a759230628a894c9262cfc0535926ba1e0cc54260e0b35a6e6cf3833919c67f2" },
  "darwin-x64": { file: "cloudflared-darwin-amd64.tgz", sha256: "f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d", archive: "tgz" },
  "darwin-arm64": { file: "cloudflared-darwin-arm64.tgz", sha256: "68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f", archive: "tgz" },
  "win32-x64": { file: "cloudflared-windows-amd64.exe", sha256: "411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8" },
  "win32-ia32": { file: "cloudflared-windows-386.exe", sha256: "6d38146a071184959adde89c299e87132d89777ee5318dcb066e6fac861ec63c" },
};

/* ---------------- Pure helpers: asset / args / URL parsing ---------------- */

function releaseAsset(platform = HOST_PLATFORM, arch = process.arch, table = RELEASE_ASSETS) {
  return table[`${platform}-${arch}`] || null;
}

function releaseDownloadUrl(asset) {
  return `${RELEASE_BASE}/${asset.file}`;
}

function validPort(port) {
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Build cloudflared args (pure function for unit tests): target is hardcoded to the loopback viewer port;
 * viewerPort === localPort is a misconfiguration (would expose the local channel), so throw immediately.
 * --metrics uses a separate loopback port so callers can poll /ready instead of guessing from logs.
 */
function buildTunnelArgs({ viewerPort, localPort, metricsPort } = {}) {
  const viewerPortNumber = Number(viewerPort);
  const localPortNumber = Number(localPort);
  const metricsPortNumber = Number(metricsPort);
  if (!validPort(viewerPortNumber)) throw new Error("buildTunnelArgs: viewerPort is not a valid port: " + viewerPort);
  if (!validPort(localPortNumber)) throw new Error("buildTunnelArgs: localPort is not a valid port: " + localPort);
  if (!validPort(metricsPortNumber)) throw new Error("buildTunnelArgs: metricsPort is not a valid port: " + metricsPort);
  if (viewerPortNumber === localPortNumber) {
    throw new Error(`Tunnel target port (${viewerPortNumber}) matches the local channel port; refusing to expose the local channel over a tunnel`);
  }
  return ["tunnel", "--url", `http://127.0.0.1:${viewerPortNumber}`, "--no-autoupdate", "--metrics", `127.0.0.1:${metricsPortNumber}`];
}

/**
 * Verify that an argument list matches the safe shape produced by this module
 * (used by doctor §5.3 to double-check recorded tunnel args). Returns "" if safe, or a reason string.
 */
function verifyTunnelArgsSafe(tunnelArgs, { viewerPort, localPort } = {}) {
  const list = Array.isArray(tunnelArgs) ? tunnelArgs.map(String) : [];
  const viewerPortNumber = Number(viewerPort);
  const localPortNumber = Number(localPort);
  if (!validPort(viewerPortNumber) || !validPort(localPortNumber)) return "Invalid port configuration; unable to verify tunnel arguments";
  if (viewerPortNumber === localPortNumber) return `viewer port matches local channel port (${viewerPortNumber}), which is an unsafe configuration`;
  if (list[0] !== "tunnel") return "Arguments do not start with the tunnel subcommand";
  const urlIndexes = [];
  for (let index = 0; index < list.length; index++) {
    if (list[index] === "--url") urlIndexes.push(index);
    if (/^https?:\/\//i.test(list[index]) && list[index - 1] !== "--url") return `Unexpected URL outside --url argument: ${list[index]}`;
  }
  if (urlIndexes.length !== 1) return `Expected exactly one --url argument, got ${urlIndexes.length}`;
  const target = list[urlIndexes[0] + 1] || "";
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return `Unable to parse --url target: ${target}`;
  }
  if (parsed.protocol !== "http:") return `--url target protocol is not http: ${target}`;
  if (parsed.hostname !== "127.0.0.1") return `--url target is not a loopback address: ${target} (tunnel must only target localhost)`;
  if (Number(parsed.port) !== viewerPortNumber) return `--url target port is ${parsed.port || "(default)"}, not viewer port ${viewerPortNumber}`;
  if (Number(parsed.port) === localPortNumber) return `--url target is the local channel port ${localPortNumber}; refusing to tunnel the local channel`;
  return "";
}

/** Extract the quick tunnel URL from cloudflared output text (pure). Returns null if not found. */
function extractTunnelUrl(text) {
  const match = String(text == null ? "" : text).match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i);
  return match ? match[0] : null;
}

/* ---------------- Binary resolution: env > PATH > cache > download ---------------- */

function defaultCacheDir(environ = process.env) {
  const fromEnv = String((environ && environ.PI_REMOTE_CLOUDFLARED_DIR) || "").trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".pi-remote", "cloudflared");
}

function cachedBinaryPath(cacheDir, platform = HOST_PLATFORM, version = CLOUDFLARED_VERSION) {
  return path.join(cacheDir, version, platform === "win32" ? "cloudflared.exe" : "cloudflared");
}

function isExecutableFile(file, platform = HOST_PLATFORM) {
  try {
    const fileStat = fs.statSync(file);
    if (!fileStat.isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Search PATH for an executable (same logic as attach.findOnPath, duplicated here to keep this module self-contained). */
function findOnPath(names, platform = HOST_PLATFORM, environ = process.env) {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return "";
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function probeVersion(bin, spawnSyncImpl = spawnSync) {
  try {
    const probeResult = spawnSyncImpl(bin, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (!probeResult || probeResult.error || probeResult.status !== 0) return "";
    const match = String(probeResult.stdout || probeResult.stderr || "").match(/cloudflared version (\S+)/);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

/** Default download helper: HTTPS with redirect following (GitHub Releases 302 to asset host), streamed to dest. */
function downloadHttps(url, dest) {
  return new Promise((resolve, reject) => {
    const attempt = (current, redirectsLeft) => {
      const request = https.get(current, (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          if (redirectsLeft <= 0) {
            reject(new Error("Too many redirects while downloading: " + url));
            return;
          }
          attempt(new URL(response.headers.location, current).toString(), redirectsLeft - 1);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`Download failed (HTTP ${status}): ${url}`));
          return;
        }
        const file = fs.createWriteStream(dest);
        response.pipe(file);
        file.on("finish", () => file.close(() => resolve(dest)));
        file.on("error", reject);
      });
      request.on("error", reject);
      request.setTimeout(120000, () => request.destroy(new Error("Download timed out: " + url)));
    };
    attempt(url, 5);
  });
}

/** Extract a .tgz archive (macOS asset) via system tar and return the extracted cloudflared path. */
function extractTgzBinary(tgzPath, destDir, spawnSyncImpl = spawnSync) {
  fs.mkdirSync(destDir, { recursive: true });
  const tarResult = spawnSyncImpl("tar", ["-xzf", tgzPath, "-C", destDir], { encoding: "utf8", timeout: 60000, windowsHide: true });
  if (!tarResult || tarResult.error || tarResult.status !== 0) {
    throw new Error("Failed to extract cloudflared archive: " + ((tarResult && (tarResult.stderr || tarResult.error)) || "tar unavailable"));
  }
  const bin = path.join(destDir, "cloudflared");
  if (!fs.existsSync(bin)) throw new Error("Archive does not contain a cloudflared binary");
  return bin;
}

/**
 * Resolve the cloudflared binary. Returns { bin, source, version }:
 *   source: "env" (PI_REMOTE_CLOUDFLARED_BIN) | "path" (system install) | "cache" (verified cache) | "download" (freshly downloaded)
 * Throws a clear Error if unavailable, downloads are disallowed, platform is unsupported, or verification fails.
 */
async function resolveCloudflared(options = {}) {
  const platform = options.platform || HOST_PLATFORM;
  const arch = options.arch || process.arch;
  const environ = options.environ || process.env;
  const cacheDir = options.cacheDir || defaultCacheDir(environ);
  const allowDownload = options.allowDownload !== false;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const table = options.releaseTable || RELEASE_ASSETS;
  const version = options.version || CLOUDFLARED_VERSION;
  const log = typeof options.log === "function" ? options.log : () => {};

  const fromEnv = String((environ && environ.PI_REMOTE_CLOUDFLARED_BIN) || "").trim();
  if (fromEnv) {
    if (!isExecutableFile(fromEnv, platform)) throw new Error(`PI_REMOTE_CLOUDFLARED_BIN does not exist or is not executable: ${fromEnv}`);
    return { bin: fromEnv, source: "env", version: probeVersion(fromEnv, spawnSyncImpl) || "unknown" };
  }

  const onPath = findOnPath(platform === "win32" ? ["cloudflared.exe", "cloudflared"] : ["cloudflared"], platform, environ);
  if (onPath) {
    const pathVersion = probeVersion(onPath, spawnSyncImpl);
    if (pathVersion) return { bin: onPath, source: "path", version: pathVersion };
    log(`cloudflared on PATH failed to run (${onPath}); falling back to cache/download`);
  }

  const asset = releaseAsset(platform, arch, table);
  const cached = cachedBinaryPath(cacheDir, platform, version);
  const sidecar = `${cached}.sha256`;
  if (fs.existsSync(cached)) {
    if (!asset) throw new Error(`Cached cloudflared exists, but platform (${platform}-${arch}) is not in the pinned checksum table; refusing to use it`);
    const digest = await sha256File(cached);
    let cacheValid = false;
    if (asset.archive === "tgz") {
      try {
        const meta = JSON.parse(fs.readFileSync(sidecar, "utf8"));
        cacheValid =
          !!meta &&
          meta.archiveSha256 === asset.sha256 &&
          typeof meta.binSha256 === "string" &&
          meta.binSha256 === digest;
      } catch {
        cacheValid = false;
      }
    } else {
      cacheValid = digest === asset.sha256;
    }
    if (cacheValid) {
      if (platform !== "win32") {
        try {
          fs.chmodSync(cached, 0o755);
        } catch {}
      }
      return { bin: cached, source: "cache", version };
    }
    log("Cached cloudflared hash does not match the pinned checksum table; deleting and re-downloading");
    try {
      fs.unlinkSync(cached);
    } catch {}
    try {
      fs.unlinkSync(sidecar);
    } catch {}
  }

  if (!allowDownload) {
    throw new Error("cloudflared is not installed (not found on PATH or in cache) and downloads are disabled");
  }
  if (!asset) {
    throw new Error(`Automatic cloudflared download is not supported on ${platform}-${arch}; install it manually and retry (or set PI_REMOTE_CLOUDFLARED_BIN)`);
  }
  const url = options.downloadBase ? `${options.downloadBase}/${asset.file}` : releaseDownloadUrl(asset);
  const downloadImpl = options.downloadImpl || downloadHttps;
  const extractImpl = options.extractImpl || extractTgzBinary;
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  const tempPath = `${cached}.download-${process.pid}`;
  log(`Downloading cloudflared ${version} (${asset.file}, ~${asset.archive ? "20" : "40"} MB from official GitHub Release)...`);
  try {
    await downloadImpl(url, tempPath);
    const digest = await sha256File(tempPath);
    if (digest !== asset.sha256) {
      throw new Error(`Downloaded cloudflared checksum mismatch (expected ${asset.sha256.slice(0, 12)}..., got ${digest.slice(0, 12)}...); discarded. Check your network and retry`);
    }
    let finalTmp = tempPath;
    if (asset.archive === "tgz") {
      const extractDir = `${cached}.extract-${process.pid}`;
      try {
        finalTmp = extractImpl(tempPath, extractDir, spawnSyncImpl);
      } finally {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
      }
      fs.renameSync(finalTmp, cached);
      try {
        fs.rmdirSync(extractDir);
      } catch {}
      const binSha256 = await sha256File(cached);
      fs.writeFileSync(sidecar, JSON.stringify({ archiveSha256: asset.sha256, binSha256 }) + "\n", "utf8");
    } else {
      fs.renameSync(tempPath, cached);
    }
  } catch (downloadError) {
    try {
      fs.unlinkSync(tempPath);
    } catch {}
    throw downloadError;
  }
  if (platform !== "win32") {
    try {
      fs.chmodSync(cached, 0o755);
    } catch {}
  }
  if (!isExecutableFile(cached, platform)) throw new Error("cloudflared downloaded but is not executable: " + cached);
  return { bin: cached, source: "download", version };
}

/* ---------------- Tunnel lifecycle ---------------- */

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** Default readiness probe: GET /ready returns 200 once the tunnel connection is established. */
function probeReady(metricsPort, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: metricsPort, path: "/ready", timeout: timeoutMs }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
  });
}

function killChildTree(child, signal, options = {}) {
  const platform = options.platform || HOST_PLATFORM;
  const killImpl = options.killImpl || ((pid, sig) => process.kill(pid, sig));
  if (!child || child.pid == null) return;
  if (platform === "win32") {
    try {
      (options.spawnSyncImpl || spawnSync)("taskkill", ["/pid", String(child.pid), "/T", signal === "SIGKILL" ? "/F" : ""].filter(Boolean), { timeout: 5000, windowsHide: true });
    } catch {}
    try {
      child.kill();
    } catch {}
    return;
  }
  // POSIX: startTunnel spawns detached so the child leads its own process group; negative pid kills the group.
  try {
    killImpl(-child.pid, signal);
    return;
  } catch {}
  try {
    child.kill(signal);
  } catch {}
}

function waitChildExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null || child.signalCode != null) {
      resolve(true);
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(false);
      }
    }, timeoutMs);
    child.once("exit", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

/**
 * Start a quick tunnel. Returns a handle:
 *   { args, metricsPort, url(), state(), ready: Promise<{url}>, stop(): Promise<void>, child }
 * state: "starting" -> "ready" | "failed" (unexpected exit/timeout) | "stopped" (after stop).
 * URL discovery (from logs) and readiness (/ready 200) are separate steps: onUrl fires as soon as
 * the URL appears, and ready resolves once the probe succeeds. onExit fires on unexpected exit.
 */
function startTunnel(options = {}) {
  const platform = options.platform || HOST_PLATFORM;
  const spawnImpl = options.spawnImpl || spawn;
  const probe = options.probeReady || probeReady;
  const readyTimeoutMs = options.readyTimeoutMs != null ? Number(options.readyTimeoutMs) : 90000;
  const pollMs = options.pollMs != null ? Number(options.pollMs) : 400;
  const environ = options.environ || process.env;

  let state = "starting";
  let url = "";
  let child = null;
  let stopped = false;
  let stopping = null;
  let exited = false;
  let pollTimer = null;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // Callers may use callbacks without awaiting ready; attach a no-op catch to avoid unhandled rejections.
  ready.catch(() => {});

  const tailLines = [];
  const pushTail = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      tailLines.push(line);
      if (tailLines.length > 40) tailLines.shift();
    }
  };
  const tailText = () => tailLines.slice(-12).join("\n");

  const handle = {
    args: null,
    metricsPort: 0,
    ready,
    url: () => url,
    state: () => state,
    child: () => child,
    stop() { return stopping ??= stopChild(); },
  };

  async function stopChild() {
    stopped = true;
    url = "";
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    const wasStarting = state === "starting";
    if (state === "starting" || state === "ready") state = "stopped";
    if (wasStarting) readyReject(new Error("cloudflared tunnel stopped"));
    if (!child || exited) return;
    killChildTree(child, "SIGTERM", { platform, spawnSyncImpl: options.spawnSyncImpl, killImpl: options.killImpl });
    if (!await waitChildExit(child, 2500)) {
      killChildTree(child, "SIGKILL", { platform, spawnSyncImpl: options.spawnSyncImpl, killImpl: options.killImpl });
      await waitChildExit(child, 1500);
    }
  }

  (async () => {
    try {
      const metricsPort = options.metricsPort != null ? Number(options.metricsPort) : await pickFreePort();
      if (stopped) return;
      const tunnelArgs = buildTunnelArgs({ viewerPort: options.viewerPort, localPort: options.localPort, metricsPort });
      // handle.args is part of the public contract (read by attach/doctor and tests); keep the name `args`.
      handle.args = tunnelArgs;
      handle.metricsPort = metricsPort;
      const home = options.home || path.join(defaultCacheDir(environ), "tunnel-home");
      fs.mkdirSync(home, { recursive: true });
      const env = { ...environ, HOME: home };
      if (platform === "win32") env.USERPROFILE = home;
      if (stopped) return;
      child = spawnImpl(options.bin, tunnelArgs, {
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env,
      });
      if (typeof child.unref === "function") child.unref();
      const onData = (chunk) => {
        if (stopped || state === "failed") return;
        pushTail(chunk);
        if (!url) {
          const found = extractTunnelUrl(tailLines.join("\n"));
          if (found) {
            url = found;
            if (typeof options.onUrl === "function") {
              try {
                options.onUrl(url);
              } catch {}
            }
          }
        }
        if (typeof options.onOutput === "function") {
          try {
            options.onOutput(String(chunk));
          } catch {}
        }
      };
      if (child.stdout && typeof child.stdout.on === "function") child.stdout.on("data", onData);
      if (child.stderr && typeof child.stderr.on === "function") child.stderr.on("data", onData);
      child.on("error", (spawnError) => {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = null;
        if (state === "starting") {
          state = "failed";
          readyReject(new Error("Failed to start cloudflared: " + (spawnError && spawnError.message ? spawnError.message : spawnError)));
        }
      });
      child.on("exit", (code, signal) => {
        exited = true;
        url = "";
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = null;
        if (stopped) return;
        const was = state;
        state = "failed";
        if (was === "starting") {
          readyReject(new Error(`cloudflared exited before the tunnel was ready (code ${code}${signal ? " signal " + signal : ""}):\n${tailText()}`));
        }
        if (typeof options.onExit === "function") {
          try {
            options.onExit({ code, signal });
          } catch {}
        }
      });
      const deadline = Date.now() + readyTimeoutMs;
      let probing = false;
      pollTimer = setInterval(async () => {
        if (stopped || state !== "starting") {
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
        if (probing) return;
        probing = true;
        let ok = false;
        try {
          ok = await probe(metricsPort);
        } catch {
          ok = false;
        } finally {
          probing = false;
        }
        if (stopped || state !== "starting") {
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          return;
        }
        if (ok && url) {
          state = "ready";
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          readyResolve({ url });
          if (typeof options.onReady === "function") {
            try {
              options.onReady(url);
            } catch {}
          }
          return;
        }
        if (Date.now() > deadline && state === "starting") {
          state = "failed";
          if (pollTimer) clearInterval(pollTimer);
          pollTimer = null;
          const why = ok ? "tunnel URL not received yet" : "metrics /ready did not succeed";
          readyReject(new Error(`Tunnel was not ready within ${Math.round(readyTimeoutMs / 1000)}s (${why}):\n${tailText()}`));
          // Reap timed-out tunnels so the caller can fall back to LAN cleanly.
          handle.stop();
        }
      }, pollMs);
      // Do not unref: polling resolves or times out `ready`, so it is required for correctness.
      // Unreffing would let the process exit before the first poll, leaving the tunnel stuck in "starting".
    } catch (spawnError) {
      state = "failed";
      readyReject(spawnError);
    }
  })();

  return handle;
}

module.exports = {
  CLOUDFLARED_VERSION,
  RELEASE_BASE,
  RELEASE_ASSETS,
  releaseAsset,
  releaseDownloadUrl,
  buildTunnelArgs,
  verifyTunnelArgsSafe,
  extractTunnelUrl,
  defaultCacheDir,
  cachedBinaryPath,
  findOnPath,
  isExecutableFile,
  sha256File,
  probeVersion,
  downloadHttps,
  extractTgzBinary,
  resolveCloudflared,
  pickFreePort,
  probeReady,
  killChildTree,
  startTunnel,
};
