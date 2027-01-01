"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { RPC_BYTES } = require("./pi-events");
const { runPi, promptReady } = require("./pi-turn");
const { objectValue } = require("./protocol/schema.mjs");
const { findPiPackageDir, findOnPath, piUpgradeAvailable, PI_PACKAGE_NAME } = require("../deploy/lib/attach-sysops.cjs");
const { nvmNodeBins } = require("../deploy/lib/attach-env.cjs");
const { privateDir } = require("./private-paths");
const { check, TeamError } = require("./access");

const SAFE_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy",
];
const WIN_ENV_KEYS = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"];

/**
 * @typedef {{platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string}} PiPaths
 * @param {NodeJS.ProcessEnv} environ
 * @param {string} key
 * @param {boolean} caseInsensitive
 */
function lookupEnv(environ, key, caseInsensitive) {
  if (!environ || typeof environ !== "object") return undefined;
  if (typeof environ[key] === "string") return environ[key];
  if (!caseInsensitive) return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(environ)) {
    if (k.toLowerCase() === target && typeof v === "string") return v;
  }
  return undefined;
}

/** @param {string} packageDir @param {unknown} binField @param {NodeJS.Platform} [platform] */
function resolveBinEntry(packageDir, binField, platform = process.platform) {
  const rel = typeof binField === "string"
    ? binField
    : (objectValue(binField) ? (binField.pi || binField["pi-coding-agent"]) : null);
  if (typeof rel !== "string" || !rel.trim()) throw new TeamError("pi_required");
  const realPkg = fs.realpathSync(packageDir);
  const resolved = fs.realpathSync(path.resolve(realPkg, rel));
  const lhs = platform === "win32" ? resolved.toLowerCase() : resolved;
  const rhs = platform === "win32" ? realPkg.toLowerCase() : realPkg;
  check(lhs.startsWith(rhs + path.sep), "pi_required");
  return resolved;
}

/** @param {string} binary */
function readShimCandidates(binary) {
  if (!binary) return [];
  try {
    const stat = fs.lstatSync(binary);
    if (!stat.isFile() || stat.size > 8192) return [];
    const text = fs.readFileSync(binary, "utf8");
    const base = path.dirname(binary);
    const out = [];
    const relRe = /(%~dp0|\$basedir|\$\{basedir\}|[A-Za-z]:)?([A-Za-z0-9_.@+\\/-]*node_modules[\\/](?:\.pnpm[\\/][^"'`\s]+[\\/])?@earendil-works[\\/]pi-coding-agent(?:[\\/][^"'`\s]*)?)/g;
    let match;
    while ((match = relRe.exec(text))) {
      const prefix = match[1] || "";
      const body = match[2].replace(/[\\/](?:dist|bin)(?:[\\/].*)?$/i, "").replace(/[\\/]/g, path.sep);
      if (prefix && !/^[A-Za-z]:$/.test(prefix)) {
        out.push(path.resolve(base, body.replace(/^[/\\]+/, "")));
      } else if (/^[A-Za-z]:$/.test(prefix)) {
        out.push(prefix + body);
      } else {
        out.push(path.isAbsolute(body) ? body : path.resolve(base, body));
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** @param {string | null | undefined} binary @param {PiPaths} [options] */
function findPiPackage(binary, { platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const pkgSegments = PI_PACKAGE_NAME.split("/");
  /** @type {string[]} */
  const candidates = [];
  /** @param {string} dir */
  const add = dir => { if (dir) candidates.push(dir); };

  if (binary) {
    add(binary);
    const binDir = path.dirname(binary);
    const prefixDir = path.dirname(binDir);
    add(path.join(binDir, "node_modules", ...pkgSegments));
    add(path.join(prefixDir, "lib", "node_modules", ...pkgSegments));
    for (const target of readShimCandidates(binary)) add(target);
  }

  // Volta layouts (both explicit VOLTA_HOME, default home, and binary-relative shim root).
  const localAppData = win ? lookupEnv(env, "LOCALAPPDATA", true) : null;
  const voltaRoots = [
    lookupEnv(env, "VOLTA_HOME", win),
    localAppData ? path.join(localAppData, "Volta") : null,
    home ? path.join(home, ".volta") : null,
    binary && path.basename(path.dirname(binary)).toLowerCase() === "bin" ? path.dirname(path.dirname(binary)) : null,
  ];
  for (const root of voltaRoots) {
    if (!root) continue;
    const image = path.join(root, "tools", "image", "packages", ...pkgSegments);
    add(path.join(image, "lib", "node_modules", ...pkgSegments));
    add(path.join(image, "node_modules", ...pkgSegments));
  }

  // pnpm global layouts (global/node_modules and global/<store-ver>/node_modules).
  const pnpmRoots = [
    lookupEnv(env, "PNPM_HOME", win),
    binary ? path.dirname(binary) : null,
    localAppData ? path.join(localAppData, "pnpm") : null,
    platform === "darwin" && home ? path.join(home, "Library", "pnpm") : null,
    !win && home ? path.join(home, ".local", "share", "pnpm") : null,
  ];
  for (const root of pnpmRoots) {
    if (!root) continue;
    add(path.join(root, "global", "node_modules", ...pkgSegments));
    try {
      for (const entry of fs.readdirSync(path.join(root, "global"), { withFileTypes: true })) {
        if (entry.isDirectory()) add(path.join(root, "global", entry.name, "node_modules", ...pkgSegments));
      }
    } catch { /* missing pnpm global dir */ }
  }

  // nvm layouts (POSIX NVM_DIR / ~/.nvm and Windows NVM_SYMLINK).
  const nvmSymlink = win ? lookupEnv(env, "NVM_SYMLINK", true) : null;
  if (nvmSymlink) add(path.join(nvmSymlink, "node_modules", ...pkgSegments));
  if (!win && home) {
    for (const binDir of nvmNodeBins(home, env)) {
      add(path.join(binDir, "pi"));
      add(path.join(path.dirname(binDir), "lib", "node_modules", ...pkgSegments));
    }
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const key = win ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    const found = findPiPackageDir(candidate, platform);
    if (found) return found;
  }
  return null;
}

/** @param {PiPaths} [options] */
function piEntry({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const binary = findOnPath(win ? ["pi.cmd","pi.exe","pi.bat","pi"] : ["pi"], platform, env);
  const pkg = findPiPackage(binary, { platform, env, home });
  if (!pkg?.version || piUpgradeAvailable(pkg.version, "1.10.0")) throw new TeamError("pi_required");
  check(!pkg.minimumNode || !piUpgradeAvailable(process.versions.node, pkg.minimumNode), "node_upgrade");
  const { bin } = JSON.parse(fs.readFileSync(path.join(pkg.packageDir, "package.json"), "utf8"));
  return resolveBinEntry(pkg.packageDir, bin, platform);
}

// The key is supplied to this worker process by its operator. Only pass it
// to Pi when this provider explicitly references it in the private profile.
// Never resolve arbitrary environment names or execute config commands here.
const TEAM_KEY = "PI_REMOTE_TEAM_MODEL_API_KEY";

/** @param {string} agent @param {string} provider */
function usesTeamKey(agent, provider) {
  try {
    const file = path.join(agent, "models.json");
    const providers = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")).providers;
    return objectValue(providers) && Object.hasOwn(providers, provider) &&
      objectValue(providers[provider]) && providers[provider].apiKey === "$" + TEAM_KEY;
  } catch { return false; }
}

// Keep the personal profile, unrelated environment variables, workspace
// and host key out of the dedicated Pi process.
/**
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [environ]
 * @param {NodeJS.Platform} [platform]
 * @param {string} [provider]
 * @returns {import("./pi-turn").SpawnOptions & {env: {PI_CODING_AGENT_DIR: string}}}
 */
function piOptions(dir, environ = process.env, platform = process.platform, provider) {
  const win = platform === "win32";
  const agent = privateDir(path.join(dir, "pi"));
  const home = privateDir(path.join(dir, "home"));
  const cwd = privateDir(path.join(dir, "empty"));
  const envPath = lookupEnv(environ, "PATH", win);
  /** @type {NodeJS.ProcessEnv & {PI_CODING_AGENT_DIR: string}} */
  const env = {
    ...(envPath !== undefined ? { PATH: envPath } : {}),
    LANG: "C.UTF-8", HOME: home, USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", DO_NOT_TRACK: "1",
    PI_REMOTE_DISABLE_SHELL: "1", PI_REMOTE_ALLOW_BASH: "0",
  };
  if (provider && usesTeamKey(agent, provider)) {
    const teamKey = lookupEnv(environ, TEAM_KEY, win);
    check(teamKey && teamKey.trim(), "model_key_required");
    env[TEAM_KEY] = teamKey;
  }
  for (const key of SAFE_ENV_KEYS) {
    const value = environ?.[key];
    if (typeof value === "string" && value) env[key] = value;
  }
  if (win) {
    Object.assign(env, { APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home });
    for (const key of WIN_ENV_KEYS) {
      const value = lookupEnv(environ, key, true);
      if (value) env[key] = value;
    }
  }
  return { env, cwd, windowsHide: true, stdio: ["pipe","pipe","ignore"] };
}

const flags = [
  "--offline", "--no-approve", "--no-tools", "--no-mcp", "--no-extensions",
  "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session",
  "--extension", path.join(__dirname, "private-prompt.mjs"),
  "--mode", "rpc",
];

/** @param {string} agent */
function defaultModel(agent) {
  const file = path.join(agent, "settings.json");
  let prefs;
  try {
    prefs = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new TeamError("model_settings_invalid");
  }
  if (!objectValue(prefs)) throw new TeamError("model_settings_invalid");
  const { defaultProvider, defaultModel } = prefs;
  if (defaultProvider == null || defaultModel == null) return;
  if (typeof defaultProvider !== "string" || typeof defaultModel !== "string") throw new TeamError("model_settings_invalid");
  if (defaultProvider && defaultModel) return defaultProvider + "/" + defaultModel;
}

// Pi can exit successfully with an "unknown" model or substitute a custom
// model for a typo. Compare against its configured catalog before accepting
// work. This offline check does not contact a model or verify account credit.
/** @param {string} dir @param {string} [selected] @returns {import("./pi-turn").Execute} */
function preparePi(dir, selected) {
  const entry = piEntry();
  if (!selected) selected = defaultModel(privateDir(path.join(dir, "pi")));
  const parts = /^([a-zA-Z0-9_.-]+)\/([^\s]+)$/.exec(selected || "");
  if (!parts || parts[1].startsWith("-") || parts[2].startsWith("-")) throw new TeamError("model_required");
  const [, provider, model] = parts;
  const options = () => piOptions(dir, process.env, process.platform, provider);
  const args = [entry, ...flags, "--provider", provider, "--model", model];
  const request = { type: "get_available_models", id: "models" };
  const probe = spawnSync(process.execPath, args, {
    ...options(), stdio: ["pipe", "pipe", "ignore"], timeout: 15000, maxBuffer: RPC_BYTES, encoding: "utf8",
    input: JSON.stringify(request) + "\n",
  });
  check(probe.status === 0 && !probe.error, "pi_check_failed");
  let guarded = false;
  /** @type {Record<string, unknown> | undefined} */
  let catalog;
  for (const line of probe.stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!objectValue(event)) continue;
    if (promptReady(event)) guarded = true;
    if (event?.type === "response" && event.id === request.id &&
      (event.command === undefined || event.command === request.type)) catalog ??= event;
    if (guarded && catalog) break;
  }
  check(guarded, "private_prompt_unavailable");
  if (catalog?.success !== true || !objectValue(catalog.data) || !Array.isArray(catalog.data.models)) {
    throw new TeamError("pi_check_failed");
  }
  check(catalog.data.models.some(m => objectValue(m) && m.provider === provider && m.id === model), "model_unavailable");
  const invocation = { args, provider, model };
  return (job, onText, signal) => runPi(invocation, options(), job, onText, signal);
}

module.exports = { preparePi, piEntry, piOptions, findPiPackage, resolveBinEntry };
