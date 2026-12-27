"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { RPC_BYTES, readPiEvents } = require("./pi-events");
const { findPiPackageDir, findOnPath, piUpgradeAvailable, PI_PACKAGE_NAME } = require("../deploy/lib/attach-sysops.cjs");
const { nvmNodeBins } = require("../deploy/lib/attach-env.cjs");
const { privateDir } = require("./database");
const { check } = require("./access");
const { RESPONSE_BYTES } = require("./jobs");
const { reportedUsage } = require("./usage");
const { ready } = require("./private-prompt.mjs");
const promptReady = event => event?.type === "extension_ui_request" && event.method === "notify" && event.message === ready;

const SAFE_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy",
];
const WIN_ENV_KEYS = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"];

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

function resolveBinEntry(packageDir, binField, platform = process.platform) {
  const rel = typeof binField === "string"
    ? binField
    : (binField && typeof binField === "object" ? (binField.pi || binField["pi-coding-agent"]) : null);
  check(typeof rel === "string" && rel.trim(), "pi_required");
  const realPkg = fs.realpathSync(packageDir);
  const resolved = fs.realpathSync(path.resolve(realPkg, rel));
  const lhs = platform === "win32" ? resolved.toLowerCase() : resolved;
  const rhs = platform === "win32" ? realPkg.toLowerCase() : realPkg;
  check(lhs.startsWith(rhs + path.sep), "pi_required");
  return resolved;
}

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

function findPiPackage(binary, { platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const pkgSegments = PI_PACKAGE_NAME.split("/");
  const candidates = [];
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
  const voltaRoots = [
    lookupEnv(env, "VOLTA_HOME", win),
    win && lookupEnv(env, "LOCALAPPDATA", true) ? path.join(lookupEnv(env, "LOCALAPPDATA", true), "Volta") : null,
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
  const localAppData = win ? lookupEnv(env, "LOCALAPPDATA", true) : null;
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

function piEntry({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const win = platform === "win32";
  const binary = findOnPath(win ? ["pi.cmd","pi.exe","pi.bat","pi"] : ["pi"], platform, env);
  const pkg = findPiPackage(binary, { platform, env, home });
  check(pkg?.version && !piUpgradeAvailable(pkg.version, "1.10.0"), "pi_required");
  check(!pkg.minimumNode || !piUpgradeAvailable(process.versions.node, pkg.minimumNode), "node_upgrade");
  const { bin } = JSON.parse(fs.readFileSync(path.join(pkg.packageDir, "package.json"), "utf8"));
  return resolveBinEntry(pkg.packageDir, bin, platform);
}

// The operator provisions a dedicated profile. Do not forward environment
// secrets, the personal Pi configuration, the workspace, or the host key.
function piOptions(dir, environ = process.env, platform = process.platform) {
  const win = platform === "win32";
  const agent = privateDir(path.join(dir, "pi"));
  const home = privateDir(path.join(dir, "home"));
  const cwd = privateDir(path.join(dir, "empty"));
  const envPath = lookupEnv(environ, "PATH", win);
  const env = {
    ...(envPath !== undefined ? { PATH: envPath } : {}),
    LANG: "C.UTF-8", HOME: home, USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", DO_NOT_TRACK: "1",
    PI_REMOTE_DISABLE_SHELL: "1", PI_REMOTE_ALLOW_BASH: "0",
  };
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

// Pi can exit successfully with an "unknown" model or substitute a custom
// model for a typo. Compare against its configured catalog before accepting
// work. This offline check does not contact a model or verify account credit.
function preparePi(dir, selected) {
  const entry = piEntry();
  const options = piOptions(dir);
  if (!selected) {
    const file = path.join(options.env.PI_CODING_AGENT_DIR, "settings.json");
    const prefs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    if (prefs.defaultProvider && prefs.defaultModel) selected = prefs.defaultProvider + "/" + prefs.defaultModel;
  }
  const parts = /^([a-zA-Z0-9_.-]+)\/([^\s]+)$/.exec(selected || "");
  check(parts && !parts[1].startsWith("-") && !parts[2].startsWith("-"), "model_required");
  const [, provider, model] = parts;
  const args = [entry, ...flags, "--provider", provider, "--model", model];
  const request = { type: "get_available_models", id: "models" };
  const probe = spawnSync(process.execPath, args, {
    ...options, stdio: ["pipe", "pipe", "ignore"], timeout: 15000, maxBuffer: RPC_BYTES, encoding: "utf8",
    input: JSON.stringify(request) + "\n",
  });
  check(probe.status === 0 && !probe.error, "pi_check_failed");
  let guarded = false, catalog;
  for (const line of probe.stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (promptReady(event)) guarded = true;
    if (event?.type === "response" && event.id === request.id &&
      (event.command === undefined || event.command === request.type)) catalog ??= event;
    if (guarded && catalog) break;
  }
  check(guarded, "private_prompt_unavailable");
  check(catalog?.success === true && Array.isArray(catalog.data?.models), "pi_check_failed");
  check(catalog.data.models.some(m => m?.provider === provider && m.id === model), "model_unavailable");
  return (job, onText, signal) => runPi({ args, dir, provider, model }, job, onText, signal);
}

function runPi({ args, dir, provider, model }, job, onText, signal) {
  if (signal.aborted) return Promise.resolve({ state: "interrupted" });
  return new Promise(resolve => {
    const proc = spawn(process.execPath, args, piOptions(dir));
    let guarded = false, phase = "check";
    let answer, result, usage, stopTimer, cutoff = false, size = 0;
    const rpc = body => proc.stdin.write(JSON.stringify(body) + "\n");
    let stopReading = () => {};
    const finish = (state, text, issue) => {
      if (result) return;
      stopReading();
      result = { state, text, issue, ...(state === "done" && cutoff ? { stopReason: "length" } : {}) };
      if (state === "done" && usage) result.usage = usage;
      if (state !== "done") {
        if (proc.stdin.writable) rpc({ type: "abort" });
        proc.kill("SIGTERM");
      }
      proc.stdin.end();
      stopTimer = setTimeout(() => proc.kill("SIGKILL"), 3000);
    };
    const abort = () => finish("interrupted");
    const invalid = () => finish("failed", undefined, "invalid_result");
    proc.stdin.on("error", () => finish("failed"));
    proc.on("error", () => finish("failed"));
    proc.on("close", () => {
      stopReading();
      signal.removeEventListener("abort", abort);
      clearTimeout(stopTimer);
      resolve(result || { state: "failed" });
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    stopReading = readPiEvents(proc.stdout, event => {
      if (result) return;
      if (promptReady(event)) {
        guarded = true;
        return;
      }
      if (event.type === "response") {
        const expected = event.id === "check" ? "get_state" : event.id === "init" ? "set_auto_retry" : event.id === "turn" ? "prompt" : undefined;
        if (expected && event.command !== undefined && event.command !== expected) return invalid();
        if (event.success !== true || event.data?.disposition === "handled") return finish("failed");
        if (event.id === "check") {
          // Check each new process too. A successful offline probe does
          // not guarantee the module is still available when a task starts.
          if (!guarded) return finish("failed");
          if (event.data?.model?.provider !== provider || event.data?.model?.id !== model) return finish("failed");
          if (phase !== "check") return;
          phase = "init";
          rpc({ id: "init", type: "set_auto_retry", enabled: false });
        }
        if (event.id === "init") {
          // Only our outstanding initialization can release a prompt.
          // Repeated acknowledgements must never send it a second time.
          if (phase === "turn") return;
          if (phase !== "init") return invalid();
          phase = "turn";
          // A constant non-command prefix also protects prompts beginning
          // with slash and bash syntax. Only this code emits RPC commands.
          const message = "Recent conversation (JSON)\n" + JSON.stringify(job.history) + "\n\nLatest message\n" + job.message;
          rpc({ id: "turn", type: "prompt", message });
        }
      }
      if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
        const text = event.assistantMessageEvent.delta;
        if (phase !== "turn" || typeof text !== "string") return invalid();
        if (!text) return;
        size += Buffer.byteLength(text);
        if (size > RESPONSE_BYTES) return finish("failed", undefined, "response_too_large");
        onText(text);
      }
      if (event.type === "message_end" && event.message?.role === "assistant") {
        const { stopReason, content } = event.message;
        if (phase !== "turn") return invalid();
        if (!["stop","length"].includes(stopReason)) return finish("failed");
        if (!Array.isArray(content)) return invalid();
        const parts = [];
        let units = 0;
        for (const part of content) {
          if (typeof part?.type !== "string") return invalid();
          if (part.type !== "text") continue;
          if (typeof part.text !== "string") return invalid();
          if (!part.text) continue;
          // Bound the join before checking its exact UTF-8 size.
          units += part.text.length;
          if (units > RESPONSE_BYTES) return finish("failed", undefined, "response_too_large");
          parts.push(part.text);
        }
        cutoff = stopReason === "length";
        answer = parts.join("");
        usage = reportedUsage(event.message.usage);
      }
      if (event.type === "agent_settled") {
        if (phase !== "turn") return invalid();
        if (event.aborted || !answer?.trim()) return finish("failed");
        if (Buffer.byteLength(answer) > RESPONSE_BYTES) return finish("failed", undefined, "response_too_large");
        finish("done", answer);
      }
    }, issue => finish("failed", undefined, issue));
    rpc({ id: "check", type: "get_state" });
  });
}

module.exports = { preparePi, piEntry, piOptions, findPiPackage, resolveBinEntry };
