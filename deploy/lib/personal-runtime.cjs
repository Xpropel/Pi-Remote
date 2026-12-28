"use strict";
// This module is also loaded on a clean checkout with no dependencies.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findPiInfo, findOnPath, findPiPackageDir, piBinaryProblem, piUpgradeAvailable, spawnPiCommand } = require("./attach-sysops.cjs");

/**
 * @typedef {import("node:child_process").SpawnSyncOptionsWithStringEncoding} ProbeOptions
 * @typedef {Pick<import("node:child_process").SpawnSyncReturns<string>, "status" | "stdout" | "error">} ProbeResult
 * @typedef {(file: string, args: string[], options: ProbeOptions) => ProbeResult} Probe
 * @typedef {(line: string) => void} Output
 */

/** @param {NodeJS.ProcessEnv} env @param {Probe} [spawn] @param {NodeJS.Platform} [platform] */
function probePi(env, spawn = spawnSync, platform = process.platform) {
  return inspectRuntime(env, spawn, platform).version;
}

/** @param {NodeJS.ProcessEnv} env @param {Probe} [spawn] @param {NodeJS.Platform} [platform] */
function inspectRuntime(env, spawn = spawnSync, platform = process.platform) {
  // Even --offline --no-extensions --help initializes auth.json and the
  // model cache in Pi 1.10. Probe outside the user's profile and project.
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pi-probe-"));
  try {
    return probeIsolated(env, spawn, platform, dir);
  } finally {
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
}

/** @param {NodeJS.ProcessEnv} env @param {Probe} spawn @param {NodeJS.Platform} platform @param {string} dir */
function probeIsolated(env, spawn, platform, dir) {
  /** @type {NodeJS.ProcessEnv} */
  const probeEnv = { PI_CODING_AGENT_DIR: path.join(dir, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", DO_NOT_TRACK: "1" };
  // The selected launcher only needs an OS environment, not the user's
  // model/provider credentials or relay settings.
  for (const key of Object.keys(env)) {
    if (/^(?:PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|ComSpec|TEMP|TMP|TMPDIR|LANG|LC_ALL|NVM_DIR|VOLTA_HOME)$/i.test(key)) {
      probeEnv[key] = env[key];
    }
  }
  /** @type {ProbeOptions} */
  const options = { env: probeEnv, cwd: dir, timeout: 7000, encoding: "utf8", windowsHide: true, maxBuffer: 512 * 1024 };
  /** @type {ProbeResult | undefined} */
  let pathVersion;
  const pi = findPiInfo((file, args) => (pathVersion = spawn(file, args, options)), env, platform);
  if (!pi || piBinaryProblem(pi.path, platform)) {
    throw new Error("Pi is unavailable. Install it with npm install -g @earendil-works/pi-coding-agent and check PI_REMOTE_PI_BIN or PATH.");
  }
  if (pi.path !== "pi" && !path.isAbsolute(pi.path)) pi.path = path.resolve(pi.path);
  /** @param {string[]} args @returns {ProbeResult} */
  const run = args => spawnPiCommand(spawn, pi.path, args, options, platform, env);
  const result = pi.path === "pi" && pathVersion ? pathVersion : run(["--version"]);
  const version = result?.status === 0 && !result.error &&
    String(result.stdout || "").trim().match(/^(?:pi\s+)?v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/i)?.[1];
  const help = version && run(["--offline", "--no-extensions", "--help"]);
  if (!version || !help || help.error || help.status !== 0 ||
      !["--extension", "--mode", "--model"].every(flag => String(help.stdout).includes(flag))) {
    // stderr can include paths or arbitrary configuration values.
    throw new Error("The selected executable cannot run Pi with extensions. Check pi --version, the Node version required by Pi and PI_REMOTE_PI_BIN.");
  }
  const entry = pi.path === "pi" ? findOnPath(platform === "win32" ? ["pi.exe", "pi.cmd", "pi.bat", "pi"] : ["pi"], platform, env) : pi.path;
  const release = findPiPackageDir(entry, platform);
  const minimum = release?.version === version ? release.minimumNode : null;
  const warning = minimum && piUpgradeAvailable(process.versions.node, minimum)
    ? "Pi " + version.split(/[-+]/)[0] + " requires Node.js " + minimum + " or newer. Setup is running on Node.js " + process.versions.node + "."
    : null;
  return { version: version.split(/[-+]/)[0], warning };
}

/** @param {string} root */
function verifyEntryPoints(root) {
  require("./component-update.cjs").validateRuntime(root);
  const directory = fs.realpathSync(root);
  /** @param {string[]} args */
  const probe = args => {
    const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + directory, ...args], {
      cwd: directory, windowsHide: true, stdio: "ignore", timeout: 10000, env: { SystemRoot: process.env.SystemRoot },
    });
    return !result.error && result.status === 0;
  };
  // node --check on a .ts file inside a CommonJS package can succeed
  // without parsing the source. Parse as an ES module without linking
  // imports or executing the extension in the user's environment.
  const parse = [
    'const src = require("node:fs").readFileSync("extension/pi-remote-sync.ts", "utf8")',
    'const js = require("node:module").stripTypeScriptTypes(src, { mode: "transform" })',
    'new (require("node:vm").SourceTextModule)(js)',
    'if (!/^export default /m.test(js)) process.exitCode = 1',
  ].join("; ");
  if (!probe(["--experimental-vm-modules", "-e", parse])) {
    throw new Error("The Pi extension does not parse. Restore it or run npm run build:extension from the complete source.");
  }
  // Require only the module exports. No relay, attach window or port is started.
  if (!probe(["-e", 'const server = require("./relay/server.js"), attach = require("./deploy/attach.cjs"); if (typeof server.startRelay !== "function" || typeof attach.AttachController !== "function") process.exitCode = 1'])) {
    throw new Error("Cannot load the relay or attach launcher. Restore relay/ and deploy/ from the same release and verify the ws dependency.");
  }
}

/** @param {string} root @returns {string} */
function lockedWebSocket(root) {
  try {
    /** @param {string} name */
    const read = name => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    const pkg = read("package.json");
    const lock = read("package-lock.json").packages;
    const ws = lock["node_modules/ws"];
    if (typeof ws.version === "string" && /^\d+\.\d+\.\d+$/.test(ws.version) &&
        typeof pkg.dependencies.ws === "string" && pkg.dependencies.ws && pkg.dependencies.ws === lock[""].dependencies.ws) return ws.version;
  } catch {}
  throw new Error("The relay package manifest and lockfile are missing or inconsistent. Restore package.json and package-lock.json together.");
}

/** @param {string} root @param {string} version */
function runtimeReady(root, version) {
  const dir = path.join(root, "node_modules", "ws");
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (pkg.name !== "ws" || pkg.version !== version) return false;
    // Resolve exactly this installation. A copy in a parent node_modules
    // must not mask a broken local module. Do not load it into setup.
    const real = fs.realpathSync(dir);
    const result = spawnSync(process.execPath, [
      "--permission", "--allow-fs-read=" + real, "-e",
      'const w = require(process.argv[1]); if (typeof w.WebSocket !== "function" || typeof w.WebSocketServer !== "function") process.exitCode = 1',
      real,
    ], { windowsHide: true, stdio: "ignore", timeout: 5000, env: { SystemRoot: process.env.SystemRoot } });
    return !result.error && result.status === 0;
  } catch { return false; }
}

// A verified stage can survive a failed publication. It is reusable
// only for the same checkout inputs. Check the staged module afresh
// before moving the old one, including on a completely offline retry.
const inputs = ["package.json", "package-lock.json"];

/** @param {string} root @param {string} stage */
function sameInputs(root, stage) {
  for (const name of inputs) {
    const current = fs.readFileSync(path.join(root, name));
    const copy = path.join(stage, name);
    const st = fs.lstatSync(copy, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== current.length || !fs.readFileSync(copy).equals(current)) return false;
  }
  return true;
}

/** @param {string} stage @param {string} version */
function stagedRuntimeReady(stage, version) {
  const ready = path.join(stage, "node_modules");
  return !!fs.lstatSync(ready, { throwIfNoEntry: false })?.isDirectory() &&
    !!fs.lstatSync(path.join(ready, "ws"), { throwIfNoEntry: false })?.isDirectory() && runtimeReady(stage, version);
}

/** @param {string} root @param {string} stage @param {string} version */
function verifiedStage(root, stage, version) {
  const marker = path.join(stage, "verified-ws");
  try {
    const note = fs.lstatSync(marker);
    return note.isFile() && note.size === Buffer.byteLength(version) && fs.readFileSync(marker, "utf8") === version &&
      sameInputs(root, stage) && stagedRuntimeReady(stage, version);
  } catch { return false; }
}

/** @param {string} stage @param {string} modules @param {string} dest @param {Output} write */
function publishRuntime(stage, modules, dest, write) {
  const next = path.join(stage, "node_modules");
  const prior = path.join(stage, "previous-ws");
  const replacing = fs.existsSync(dest);
  if (replacing) fs.renameSync(dest, prior);
  try {
    if (!fs.existsSync(modules)) fs.renameSync(next, modules);
    else fs.renameSync(path.join(next, "ws"), dest);
  } catch (error) {
    if (replacing && !fs.existsSync(dest)) fs.renameSync(prior, dest);
    throw error;
  }
  const saved = fs.existsSync(prior);
  if (saved) write("The previous ws package was saved under " + path.basename(stage) + "/previous-ws.");
  // Remove only files that setup created. A resumed directory may also
  // contain the user's own work or a previous dependency from a crash.
  try {
    fs.unlinkSync(path.join(stage, "verified-ws"));
    for (const name of inputs) fs.unlinkSync(path.join(stage, name));
    if (fs.existsSync(next)) {
      fs.rmSync(path.join(next, ".package-lock.json"), { force: true });
      if (!fs.readdirSync(next).length) fs.rmdirSync(next);
    }
    if (!saved && !fs.readdirSync(stage).length) fs.rmdirSync(stage);
  } catch {
    write("The relay dependency is ready. Some installation files remain in " + path.basename(stage) + ".");
  }
}

/** @param {string} root @param {string} modules @param {string} dest @param {string} version @param {Output} write */
function resumeRuntime(root, modules, dest, version, write) {
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^\.personal-deps-[A-Za-z0-9]{6}$/.test(item.name)) continue;
    const stage = path.join(root, item.name);
    if (!verifiedStage(root, stage, version)) continue;
    if (fs.existsSync(dest) && fs.lstatSync(path.join(stage, "previous-ws"), { throwIfNoEntry: false })) continue;
    // The child load probe can overlap a checkout change. Only publish
    // if the package files still match after it returns.
    if (!sameInputs(root, stage)) throw new Error("The package files changed during recovery. Retry setup with the matching checkout.");
    publishRuntime(stage, modules, dest, write);
    write("Recovered the verified relay dependency from an interrupted setup.");
    return true;
  }
  return false;
}

/** @param {string} root @param {(cwd: string, args: string[]) => void} run @param {Output} write */
function prepareRuntime(root, run, write) {
  const version = lockedWebSocket(root);
  if (runtimeReady(root, version)) return false;
  const modules = path.join(root, "node_modules");
  const dest = path.join(modules, "ws");
  for (const file of [modules, dest]) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) {
      throw new Error("Relay dependencies use a linked or unexpected path. Repair node_modules/ws in its original location.");
    }
  }
  if (resumeRuntime(root, modules, dest, version, write)) return true;
  const stage = fs.mkdtempSync(path.join(root, ".personal-deps-"));
  let verified = false;
  try {
    for (const file of inputs) fs.copyFileSync(path.join(root, file), path.join(stage, file));
    require("./runtime-archive.cjs").installRuntime(root, stage, run, write);
    if (!stagedRuntimeReady(stage, version)) throw new Error("The installed ws package failed its load check. The existing dependencies were kept.");
    if (!sameInputs(root, stage)) throw new Error("The package files changed during installation. Retry setup with the matching checkout.");
    fs.writeFileSync(path.join(stage, "verified-ws"), version, { mode: 0o600, flag: "wx", flush: true });
    verified = true;
    publishRuntime(stage, modules, dest, write);
    return true;
  } finally {
    if (!verified) fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { probePi, inspectRuntime, verifyEntryPoints, lockedWebSocket, runtimeReady, prepareRuntime };
