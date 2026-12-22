"use strict";
// This module is also loaded on a clean checkout with no dependencies.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { findPiInfo, findOnPath, findPiPackageDir, piBinaryProblem, piUpgradeAvailable } = require("./attach-sysops.cjs");

function probePi(env, spawn = spawnSync, platform = process.platform) {
  return inspectRuntime(env, spawn, platform).version;
}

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

function probeIsolated(env, spawn, platform, dir) {
  const probeEnv = { PI_CODING_AGENT_DIR: path.join(dir, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", DO_NOT_TRACK: "1" };
  // The selected launcher only needs an OS environment, not the user's
  // model/provider credentials or relay settings.
  for (const key of Object.keys(env)) {
    if (/^(?:PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|ComSpec|TEMP|TMP|TMPDIR|LANG|LC_ALL|NVM_DIR|VOLTA_HOME)$/i.test(key)) {
      probeEnv[key] = env[key];
    }
  }
  const options = { env: probeEnv, cwd: dir, timeout: 7000, encoding: "utf8", windowsHide: true, maxBuffer: 512 * 1024 };
  let pathVersion;
  const pi = findPiInfo((file, args) => (pathVersion = spawn(file, args, options)), env, platform);
  if (!pi || piBinaryProblem(pi.path, platform)) {
    throw new Error("Pi is unavailable. Install it with npm install -g @earendil-works/pi-coding-agent and check PI_REMOTE_PI_BIN or PATH.");
  }
  if (pi.path !== "pi" && !path.isAbsolute(pi.path)) pi.path = path.resolve(pi.path);
  const run = args => {
    // Windows npm creates a .cmd shim. Keep the path out of the command
    // string and pass only literal flags, never a user's argument.
    if (platform === "win32" && /\.(cmd|bat)$/i.test(pi.path)) {
      if (/["\r\n]/.test(pi.path)) throw new Error("PI_REMOTE_PI_BIN is not a valid launcher path.");
      return spawn(env.ComSpec || "cmd.exe", ["/d", "/v:off", "/s", "/c", '""%PI_LAUNCHER%" ' + args.join(" ") + '"'], {
        ...options, env: { ...probeEnv, PI_LAUNCHER: pi.path }, windowsVerbatimArguments: true,
      });
    }
    return spawn(pi.path, args, options);
  };
  const result = pi.path === "pi" && pathVersion ? pathVersion : run(["--version"]);
  const version = result?.status === 0 && !result.error &&
    String(result.stdout || "").trim().match(/^(?:pi\s+)?v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/i)?.[1];
  const help = version && run(["--offline", "--no-extensions", "--help"]);
  if (!version || !help || help.error || help.status !== 0 ||
      !["--extension", "--mode", "--model"].every(flag => String(help.stdout).includes(flag))) {
    // stderr can include paths or arbitrary configuration values.
    throw new Error("The selected executable cannot run Pi with extensions. Check pi --version, the Node version required by Pi and PI_REMOTE_PI_BIN.");
  }
  const entry = pi.path === "pi" ? findOnPath(["pi"], platform, env) : pi.path;
  const release = findPiPackageDir(entry, platform);
  const minimum = release?.version === version ? release.minimumNode : null;
  const warning = minimum && piUpgradeAvailable(process.versions.node, minimum)
    ? "Pi " + version.split(/[-+]/)[0] + " requires Node.js " + minimum + " or newer. Setup is running on Node.js " + process.versions.node + "."
    : null;
  return { version: version.split(/[-+]/)[0], warning };
}

function verifyEntryPoints(root) {
  require("./component-update.cjs").validateRuntime(root);
  const directory = fs.realpathSync(root);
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

function lockedWebSocket(root) {
  try {
    const read = name => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    const pkg = read("package.json");
    const lock = read("package-lock.json").packages;
    const ws = lock["node_modules/ws"];
    if (ws.version && pkg.dependencies.ws && pkg.dependencies.ws === lock[""].dependencies.ws) return ws.version;
  } catch {}
  throw new Error("The relay package manifest and lockfile are missing or inconsistent. Restore package.json and package-lock.json together.");
}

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

// A stopped installer can leave a fully validated package beside the old
// one. Never promote a partial npm install, a symlink, or a different version.
function resumeRuntime(root, modules, dest, version, write) {
  if (fs.existsSync(dest)) return false;
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^\.personal-deps-[A-Za-z0-9]{6}$/.test(item.name)) continue;
    const stage = path.join(root, item.name);
    const marker = path.join(stage, "verified-ws");
    const ready = path.join(stage, "node_modules");
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
        !fs.lstatSync(ready, { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(path.join(ready, "ws"), { throwIfNoEntry: false })?.isDirectory()) continue;
    if (fs.readFileSync(marker, "utf8") !== version || !runtimeReady(stage, version)) continue;
    if (!fs.existsSync(modules)) fs.renameSync(ready, modules);
    else fs.renameSync(path.join(ready, "ws"), dest);
    fs.unlinkSync(marker);
    write("Recovered the verified relay dependency from an interrupted setup.");
    return true;
  }
  return false;
}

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
  // npm ci clears node_modules. Run it in an isolated workspace and only
  // publish a tested replacement. Existing developer dependencies stay put.
  const stage = fs.mkdtempSync(path.join(root, ".personal-deps-"));
  const prior = path.join(stage, "previous-ws");
  let keep = false;
  try {
    for (const file of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(root, file), path.join(stage, file));
    write("Installing the locked relay dependencies…");
    run(stage, ["ci", "--include=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"]);
    if (!runtimeReady(stage, version)) throw new Error("The installed ws package failed its load check. The existing dependencies were kept.");
    const marker = path.join(stage, "verified-ws");
    fs.writeFileSync(marker, version, { mode: 0o600, flag: "wx", flush: true });
    const next = path.join(stage, "node_modules");
    if (!fs.existsSync(modules)) {
      fs.renameSync(next, modules);
    } else {
      if (fs.existsSync(dest)) {
        fs.renameSync(dest, prior);
        keep = true;
      }
      try { fs.renameSync(path.join(next, "ws"), dest); }
      catch (error) {
        if (keep) {
          fs.renameSync(prior, dest);
          keep = false;
        }
        throw error;
      }
      if (keep) {
        fs.rmSync(next, { recursive: true, force: true });
        write("The previous ws package was saved under " + path.basename(stage) + "/previous-ws.");
      }
    }
    fs.unlinkSync(marker);
    return true;
  } finally {
    if (!keep) fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { probePi, inspectRuntime, verifyEntryPoints, lockedWebSocket, runtimeReady, prepareRuntime };
