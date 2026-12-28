/**
 * System operations helpers: pi binary & package discovery, npm global install
 * classification/planning, GitHub release SHA-256 verification/extraction,
 * TCP probing, and operation status helpers for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const net = require("node:net");
const https = require("node:https");
const { pipeline } = require("node:stream/promises");
const { spawnSync } = require("node:child_process");

const {
  HOST_PLATFORM,
  pathApi,
  caseInsensitivePaths,
  nvmNodeBins,
} = require("./attach-env.cjs");

/* ---------------- System operations (device-level restart / update) ----------------
 * The settings page drives these through device commands that reach attach
 * directly (no active session required). Mutating operations are
 * fire-and-track: the command replies { accepted: true, operationId } once
 * validated, the work runs inside attach, and progress is observed through
 * the operationStatus block in the get_host_diag reply.
 * Safety rails: restart only ever touches pi processes in this window's own
 * launch ledger; the pi update runs one fixed npm command built from
 * constants (never from request input); component updates verify the
 * release package against SHA256SUMS.txt before any file is swapped.
 */

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
/** The pi update is exactly this fixed install spec; request input never reaches the command line. */
const PI_UPDATE_SPEC = "@earendil-works/pi-coding-agent@latest";
/** Exit code that asks a supervising launcher (deploy/linux/device.sh loop mode) to relaunch attach. */
const OPS_RESTART_EXIT_CODE = 75;
/** How long the cached "latest pi version" registry answer stays fresh. */
const PI_UPDATE_CACHE_MS = 10 * 60 * 1000;
/** SIGTERM grace before a launched pi is SIGKILLed during a restart. */
const OPS_STOP_GRACE_MS = 5000;
/** Per-process wait for the room to re-register after a relaunch. */
const OPS_ROOM_WAIT_MS = 30000;
/** Delay between the accepted reply and the supervised self-restart exit, so the reply can flush. */
const OPS_EXIT_FLUSH_MS = 250;
/** npm install may legitimately take minutes on a slow link; the cap only guards against a hung installer. */
const OPS_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_NPM_REGISTRY_BASE = "https://registry.npmjs.org";
const DEFAULT_RELEASE_API_URL = "https://api.github.com/repos/Xpropel/Pi-Remote/releases/latest";

/** The idle operationStatus shape; also the base every transition starts from. */
function emptyOperationStatus() {
  return { state: "idle", kind: null, phase: null, startedAt: null, finishedAt: null, detail: null, error: null };
}

/**
 * Walk up from a pi entrypoint path looking for the pi package's own
 * package.json (same search the extension's readPiVersion performs).
 * Returns { packageDir, version } or null when the package is not on disk
 * (single-file pi builds have no package tree to find).
 */
function findPiPackageDir(startPath, _platform = HOST_PLATFORM) {
  // This walks the host filesystem directly, so always use the host path API
  // even if a caller passes a different platform label (e.g. Windows running a linux-mode test).
  const pa = path;
  let start = String(startPath || "").trim();
  if (!start) return null;
  try {
    start = fs.realpathSync(start);
  } catch {}
  let dir = start;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = pa.dirname(dir);
  } catch {
    dir = pa.dirname(dir);
  }
  for (let depth = 0; depth < 12 && dir; depth++) {
    const pkgFile = pa.join(dir, "package.json");
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
      if (pkg && pkg.name === PI_PACKAGE_NAME) {
        // Pi currently declares a single inclusive lower bound. Ignore
        // unrecognized ranges instead of guessing or printing manifest text.
        const minimumNode = typeof pkg.engines?.node === "string"
          ? /^>=\s*(\d{1,5}\.\d{1,5}\.\d{1,5})$/.exec(pkg.engines.node.trim())?.[1] : null;
        return { packageDir: dir, version: typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : null,
          ...(minimumNode ? { minimumNode } : {}) };
      }
    } catch {}
    const parent = pa.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Loose prefix dir owning packageDir under the npm shim math: the directory
 * above node_modules, stepping over a "lib" segment when one is present.
 * Null when packageDir is not a scoped package inside a node_modules dir.
 * Pure path math shared by the shim lookup and the install plan.
 */
function npmPrefixDirLoose(packageDir, platform = HOST_PLATFORM) {
  const pa = pathApi(platform);
  if (!packageDir) return null;
  if (pa.basename(packageDir) !== "pi-coding-agent") return null;
  if (pa.basename(pa.dirname(packageDir)) !== "@earendil-works") return null;
  const nodeModulesDir = pa.dirname(pa.dirname(packageDir));
  if (pa.basename(nodeModulesDir) !== "node_modules") return null;
  let prefixDir = pa.dirname(nodeModulesDir);
  if (pa.basename(prefixDir) === "lib") prefixDir = pa.dirname(prefixDir);
  return prefixDir;
}

/**
 * Path of the npm shim that belongs to the npm prefix owning packageDir, or
 * null when packageDir does not sit in an npm prefix layout
 * (<prefix>/lib/node_modules/<pkg> on POSIX, <prefix>/node_modules/<pkg> on
 * Windows). Pure path math; the caller checks existence.
 */
function npmShimPathForPackageDir(packageDir, platform = HOST_PLATFORM) {
  const pa = pathApi(platform);
  const prefixDir = npmPrefixDirLoose(packageDir, platform);
  if (!prefixDir) return null;
  return platform === "win32" ? pa.join(prefixDir, "npm.cmd") : pa.join(prefixDir, "bin", "npm");
}

/**
 * The npm prefix when packageDir sits in the strict global-install layout:
 * <prefix>/lib/node_modules/<pkg> on POSIX, <prefix>/node_modules/<pkg> on
 * Windows. Null otherwise — on POSIX a bare node_modules dir under an
 * arbitrary directory is a project-local install, not an npm prefix.
 */
function npmPrefixForPackageDir(packageDir, platform = HOST_PLATFORM) {
  const pa = pathApi(platform);
  if (!packageDir) return null;
  if (pa.basename(packageDir) !== "pi-coding-agent") return null;
  if (pa.basename(pa.dirname(packageDir)) !== "@earendil-works") return null;
  const nodeModulesDir = pa.dirname(pa.dirname(packageDir));
  if (pa.basename(nodeModulesDir) !== "node_modules") return null;
  const parentDir = pa.dirname(nodeModulesDir);
  if (platform === "win32") return parentDir;
  if (pa.basename(parentDir) !== "lib") return null;
  return pa.dirname(parentDir);
}

/**
 * Install plan for the pi package on disk (pure):
 *   installMethod "npm-global"  the package lives in the npm global root, in
 *                 a strict npm prefix layout, or in a prefix layout whose own
 *                 npm shim is present;
 *   installMethod "other"       a pi package was found but it is not an npm
 *                 global install (single-file build, local project install);
 *   installMethod "unknown"     no pi package found on disk at all.
 * updatePrefix is the on-disk-probed prefix the update command must target
 * with --prefix, or null when a plain `npm install -g` (the PATH npm's own
 * prefix) already lands in the same place. It only ever comes from the local
 * file system layout, never from request input. The prefix-layout branch
 * matters because `npm i -g --prefix <dir>` installs drop no npm shim into
 * <dir> and need not match the PATH npm's global root at all (e.g. a pi
 * installed with --prefix ~/.local while `npm root -g` is /usr/lib/node_modules):
 * without targeting that prefix, the update would install into the wrong one.
 */
function piInstallPlan({ packageDir = null, npmGlobalRoot = null, npmShimExists = false, platform = HOST_PLATFORM } = {}) {
  if (!packageDir) return { installMethod: "unknown", updatePrefix: null };
  const pa = pathApi(platform);
  const fold = (value) => (caseInsensitivePaths(platform) ? String(value).toLowerCase() : String(value));
  if (npmGlobalRoot) {
    const expected = pa.join(String(npmGlobalRoot), "@earendil-works", "pi-coding-agent");
    if (fold(expected) === fold(packageDir)) return { installMethod: "npm-global", updatePrefix: null };
  }
  // Null the prefix out when it is exactly the prefix the PATH npm already
  // targets (its implied global root equals the probed one): a plain global
  // install is equivalent there, so no --prefix is needed.
  const targetedPrefix = (prefixDir) => {
    if (!prefixDir) return null;
    if (npmGlobalRoot) {
      const impliedRoot = platform === "win32" ? pa.join(prefixDir, "node_modules") : pa.join(prefixDir, "lib", "node_modules");
      if (fold(impliedRoot) === fold(String(npmGlobalRoot))) return null;
    }
    return prefixDir;
  };
  const layoutPrefix = npmPrefixForPackageDir(packageDir, platform);
  if (layoutPrefix) return { installMethod: "npm-global", updatePrefix: targetedPrefix(layoutPrefix) };
  if (npmShimPathForPackageDir(packageDir, platform) && npmShimExists) {
    return { installMethod: "npm-global", updatePrefix: targetedPrefix(npmPrefixDirLoose(packageDir, platform)) };
  }
  return { installMethod: "other", updatePrefix: null };
}

/** Install-method classification (pure); see piInstallPlan for the full semantics. */
function classifyPiInstallMethod(args = {}) {
  return piInstallPlan(args).installMethod;
}

/** Parse a SHA256SUMS.txt body into a Map of file name -> lowercase sha256 hex. */
function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of String(text == null ? "" : text).split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match) sums.set(match[2].trim(), match[1].toLowerCase());
  }
  return sums;
}

/** Find a release asset whose name matches the pattern; returns the asset object or null. */
function pickReleaseAsset(assets, namePattern) {
  if (!Array.isArray(assets)) return null;
  for (const asset of assets) {
    if (asset && typeof asset.name === "string" && namePattern.test(asset.name) && typeof asset.browser_download_url === "string") return asset;
  }
  return null;
}

// Device kits are also installed without the optional tunnel module.
// Do not include release URLs or response bodies in operator messages.
async function releaseResponse(url, accept, deadlineMs) {
  let current = String(url);
  const signal = AbortSignal.timeout(deadlineMs);
  for (let redirects = 0; redirects <= 5; redirects++) {
    let response;
    try {
      const dest = new URL(current);
      if (dest.protocol !== "https:" || dest.username || dest.password) throw new Error();
      response = await new Promise((resolve, reject) => {
        const request = https.get(dest, { signal, headers: { "User-Agent": "pi-remote-attach", Accept: accept } }, resolve);
        request.once("error", reject);
      });
    } catch {
      throw new Error(signal.aborted ? "The update request timed out." : "Could not open the HTTPS update source.");
    }
    const code = response.statusCode || 0;
    if (code === 200) return response;
    response.destroy();
    if (code >= 300 && code < 400 && response.headers.location) {
      try { current = new URL(response.headers.location, current).href; }
      catch { throw new Error("Invalid update redirect."); }
      continue;
    }
    throw new Error("The update source returned HTTP " + code + ".");
  }
  throw new Error("Too many update redirects.");
}

async function* limitedBody(response, limit) {
  let bytes = 0;
  try {
    if (Number(response.headers["content-length"]) > limit) throw new Error();
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error();
      yield chunk;
    }
    if (!response.complete || !bytes) throw new Error();
  } catch {
    throw new Error("The update response was interrupted or exceeded its size limit.");
  } finally { response.destroy(); }
}

async function httpsGetJson(url) {
  const response = await releaseResponse(url, "application/json", 12000);
  const chunks = [];
  for await (const chunk of limitedBody(response, 2 * 1024 * 1024)) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("The update source returned invalid JSON."); }
}

async function downloadDeviceAsset(url, file) {
  const response = await releaseResponse(url, "application/octet-stream", 120000);
  const limit = (path.extname(file) === ".zip" ? 32 : 1) * 1024 * 1024;
  await pipeline(limitedBody(response, limit), fs.createWriteStream(file, { flags: "wx", mode: 0o600 }));
}

async function deviceAssetChecksum(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Default zip extraction for the component update: try the platform's usual
 * tools in order (unzip, tar, python3 zipfile). Synchronous like the other
 * probe helpers; returns true on success, throws with the last error.
 */
function extractZipArchive(zipPath, destDir, options = {}) {
  const platform = options.platform || HOST_PLATFORM;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  fs.mkdirSync(destDir, { recursive: true });
  const attempts =
    platform === "win32"
      ? [["tar", ["-xf", zipPath, "-C", destDir]]]
      : [
          ["unzip", ["-q", "-o", zipPath, "-d", destDir]],
          ["tar", ["-xf", zipPath, "-C", destDir]],
          ["python3", ["-m", "zipfile", "-e", zipPath, destDir]],
        ];
  let lastError = "";
  for (const [file, args] of attempts) {
    let result;
    try {
      result = spawnSyncImpl(file, args, { encoding: "utf8", timeout: 120000 });
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      continue;
    }
    if (result && !result.error && result.status === 0) return true;
    lastError = (result && (result.stderr || (result.error && result.error.message))) || `${file} exited with code ${result && result.status}`;
  }
  throw new Error("could not extract the device package: " + lastError);
}

/** TCP reachability probe: proves only that the port is reachable; does not authenticate or register the device. */
function tcpProbe(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(String(url));
    } catch {
      resolve({ ok: false, error: "Invalid URL format" });
      return;
    }
    const port = Number(target.port) || (target.protocol === "wss:" || target.protocol === "https:" ? 443 : 80);
    const socket = net.connect({ host: target.hostname, port });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ ok: true }));
    socket.once("timeout", () => finish({ ok: false, error: `Did not connect within ${timeoutMs}ms` }));
    socket.once("error", (e) => finish({ ok: false, error: e.code || e.message }));
  });
}

/** File exists, is not a directory, and is executable (POSIX checks X_OK; Windows callers check extensions). */
function isExecutableFile(file, platform = HOST_PLATFORM) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Search PATH by filename (on Windows node binaries are .cmd shims; spawn("pi") may fail, so doctor checks explicitly). */
function findOnPath(names, platform, environ = process.env) {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return "";
}

/**
 * pi binary executability check (used by doctor; pure function for unit tests):
 *   ""                                         -> OK
 *   "Path does not exist: ..."                 -> PI_REMOTE_PI_BIN is wrong or uninstalled
 *   "Not an executable file: ..." / no +x bit  -> directory, or script missing chmod +x
 *   "On Windows, must point to .exe / .cmd ..."-> npm installs pi as pi.cmd, not .ps1 or extensionless
 * P13 deploy low-6: previously doctor skipped this check and printed checkmarks for broken paths.
 */
function piBinaryProblem(file, platform = HOST_PLATFORM) {
  const p = String(file || "").trim();
  if (!p) return "PI_REMOTE_PI_BIN is empty";
  if (p === "pi") return ""; // findPiInfo PATH sentinel: spawn("pi", --version) already succeeded
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return `Path does not exist: ${p}`;
  }
  if (!st.isFile()) return `Not an executable file: ${p}`;
  if (platform === "win32") {
    const ext = path.extname(p).toLowerCase();
    if (![".exe", ".cmd", ".bat", ".com"].includes(ext)) return `On Windows, must point to .exe / .cmd / .bat / .com: ${p}`;
    return "";
  }
  try {
    fs.accessSync(p, fs.constants.X_OK);
  } catch {
    return `Missing execute permission: ${p}`;
  }
  return "";
}

/**
 * Locate pi: PI_REMOTE_PI_BIN > PATH > common install locations (same order as start-pi.sh).
 * Returns { path, from }: when matched via PATH, path is the sentinel "pi" (already verified via spawn),
 * allowing doctor to distinguish an explicit path (must verify existence + execute bit) from a PATH command.
 * @param {(file: string, args: string[], options: import("node:child_process").SpawnSyncOptionsWithStringEncoding) =>
 *   Pick<import("node:child_process").SpawnSyncReturns<string>, "status" | "error">} [spawnSyncImpl]
 * @param {NodeJS.ProcessEnv} [environ] @param {NodeJS.Platform} [platform]
 */
function findPiInfo(spawnSyncImpl = spawnSync, environ = process.env, platform = HOST_PLATFORM) {
  const fromEnv = String((environ && environ.PI_REMOTE_PI_BIN) || "").trim();
  if (fromEnv) return { path: fromEnv, from: "env" };
  if (platform === "win32") {
    // npm global install creates pi.cmd; CreateProcess cannot run batch scripts directly, so spawn("pi") often returns EINVAL.
    const onPath = findOnPath(["pi.exe", "pi.cmd", "pi.bat", "pi"], platform, environ);
    if (onPath) return { path: onPath, from: "PATH" };
  }
  try {
    const r = spawnSyncImpl("pi", ["--version"], { encoding: "utf8", timeout: 4000, windowsHide: true });
    if (r && !r.error && r.status === 0) return { path: "pi", from: "PATH" };
  } catch {}
  const home = String((environ && (environ.HOME || environ.USERPROFILE)) || os.homedir());
  const candidates = [
    // Under minimal PATH (launchd / cron), nvm-installed pi is missing from PATH: search node versions newest-first.
    ...nvmNodeBins(home, environ).map((dir) => path.join(dir, "pi")),
    "/opt/homebrew/bin/pi",
    "/usr/local/bin/pi",
    path.join(home, ".npm-global", "bin", "pi"),
    path.join(home, ".local", "bin", "pi"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return { path: candidate, from: "common location" };
    } catch {}
  }
  return null;
}

/**
 * Invoke a Pi executable or Windows .cmd/.bat shim safely.
 * Keeps the shim path out of the cmd.exe command string via PI_LAUNCHER and
 * accepts only literal flag tokens so metacharacters never expand.
 */
function spawnPiCommand(spawnFn, piPath, args, options = {}, platform = HOST_PLATFORM, env = process.env) {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(piPath)) {
    if (/["\r\n]/.test(piPath)) throw new Error("PI_REMOTE_PI_BIN is not a valid launcher path.");
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || !/^[A-Za-z0-9._-]+$/.test(a))) {
      throw new Error("Unsupported Pi flag argument.");
    }
    const baseEnv = options.env || env;
    return spawnFn(env.ComSpec || env.COMSPEC || "cmd.exe", ["/d", "/v:off", "/s", "/c", '""%PI_LAUNCHER%" ' + args.join(" ") + '"'], {
      ...options,
      env: { ...baseEnv, PI_LAUNCHER: piPath },
      windowsVerbatimArguments: true,
    });
  }
  return spawnFn(piPath, args, options);
}

/** Legacy wrapper: returns only the path string (empty string if not found). */
function findPiBinary(spawnSyncImpl = spawnSync, environ = process.env, platform = HOST_PLATFORM) {
  const info = findPiInfo(spawnSyncImpl, environ, platform);
  return info ? info.path : "";
}

function md5File(file) {
  try {
    return crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
}

/** Fixed npm package, numeric release from the registry only. The viewer
 * can reject an unexpected change, but cannot select a package or version. */
function piRelease(version) {
  if (typeof version !== "string" || version.length > 128) return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return null;
  const core = match.slice(1, 4).map(Number);
  const pre = match[4] ? match[4].split(".") : [];
  if (!core.every(Number.isSafeInteger) || pre.some(item => /^0\d+$/.test(item))) return null;
  return { core, pre };
}

function piUpgradeAvailable(current, latest) {
  const a = piRelease(current);
  const b = piRelease(latest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i];
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length > 0;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn !== yn) return xn;
    if (xn && x.length !== y.length) return x.length < y.length;
    return x < y;
  }
  return a.pre.length < b.pre.length;
}

/** npm output may contain environment values and private registry URLs. */
function piInstallFailure(result) {
  const code = String(result.stderrTail || result.stdoutTail || "").match(/\b(?:EACCES|EPERM|ENOSPC|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|E404|E401|E403|EBADENGINE|EINTEGRITY|ENOENT)\b/)?.[0];
  const status = code || (Number.isInteger(result.code) ? "exit " + result.code : "unknown status");
  return "Pi installation failed (" + status + "). Check npm on this computer. Running Pi sessions were left open.";
}

module.exports = {
  downloadDeviceAsset,
  deviceAssetChecksum,
  piRelease,
  piUpgradeAvailable,
  piInstallFailure,
  PI_PACKAGE_NAME,
  PI_UPDATE_SPEC,
  OPS_RESTART_EXIT_CODE,
  PI_UPDATE_CACHE_MS,
  OPS_STOP_GRACE_MS,
  OPS_ROOM_WAIT_MS,
  OPS_EXIT_FLUSH_MS,
  OPS_INSTALL_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY_BASE,
  DEFAULT_RELEASE_API_URL,
  emptyOperationStatus,
  findPiPackageDir,
  npmPrefixDirLoose,
  npmShimPathForPackageDir,
  npmPrefixForPackageDir,
  piInstallPlan,
  classifyPiInstallMethod,
  parseSha256Sums,
  pickReleaseAsset,
  httpsGetJson,
  extractZipArchive,
  tcpProbe,
  isExecutableFile,
  findOnPath,
  piBinaryProblem,
  findPiInfo,
  findPiBinary,
  spawnPiCommand,
  md5File,
};
