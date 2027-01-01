/**
 * Daily commands for a pi-remote macOS device.
 *
 *   deploy/darwin/device.sh <command> [args]    Equivalent to node deploy/darwin/device.cjs ...
 *
 * The attach window (deploy/attach.cjs) runs inside tmux session pi-remote-attach so it survives closing the terminal;
 * tmux attach -t pi-remote-attach shows the status panel. Pi instances started from the web UI run in their own
 * tmux sessions (pi-<dir>-<random>). Local-only: never modifies the relay or reads model keys; tokens are written only to this kit's .env (mode 600) and never printed.
 *
 * Differences from the Linux version (deploy/linux/device.cjs):
 *   - Default launcher is tmux (same as Linux), with probe paths and install hints adapted for macOS
 *   - superviseSh and deviceSh point to the corresponding files under deploy/darwin/
 *   - pi lookup paths include Homebrew prefixes (/opt/homebrew/bin, /usr/local/bin)
 *   - Root check is kept, without an adduser hint (macOS users are rarely root)
 *   - tmux install hint in doctor uses macOS instructions (brew install tmux)
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { extensionStatus } = require("../lib/sync-profile.cjs");
const { spawnSync } = require("node:child_process");
const attach = require("../attach.cjs");
// Display path restoration (shared with attach.cjs): used for device.sh output, hints, and allowlist paths.
const displayPathOf = attach.displayPathOf;

const KIT = path.resolve(__dirname, "..", "..");
const ATTACH_SESSION = "pi-remote-attach";
const LOOPBACK_RELAY = "ws://127.0.0.1:7001";
const DEFAULT_AGENT_LABEL = "com.pi-remote.attach";
const DEFAULT_AGENT_HOURS = null;
const UP_WAIT_MS = 8000;
const DOWN_WAIT_MS = 3000;
const MIN_NODE = [22, 18];

class UsageError extends Error {}

function makeContext(options = {}) {
  const env = options.env || process.env;
  const home = options.home || env.HOME || os.homedir();
  const kit = options.kit || KIT;
  const agentHome = attach.agentDirectory(env, home);
  return {
    env,
    home,
    kit,
    cwd: options.cwd || process.cwd(),
    platform: options.platform || "darwin",
    uid: options.uid !== undefined ? options.uid : typeof process.getuid === "function" ? process.getuid() : -1,
    user: options.user || env.USER || env.LOGNAME || "",
    envPath: path.join(kit, ".env"),
    attachCjs: path.join(kit, "deploy", "attach.cjs"),
    superviseSh: path.join(kit, "deploy", "darwin", "supervise-attach.sh"),
    startPi: path.join(kit, "deploy", "start-pi.sh"),
    deviceSh: path.join(kit, "deploy", "darwin", "device.sh"),
    extSrc: path.join(kit, "extension", "pi-remote-sync.ts"),
    extDst: path.join(agentHome, "extensions", "pi-remote-sync.ts"),
    // Same window-state file attach itself resolves: the kit .env may carry
    // the PI_REMOTE_ATTACH_FILE override, not just this process's env —
    // reading only the env here made status/up look at the wrong device file.
    stateFile: attach.resolveAttachFile(path.join(kit, ".env"), env, path.join(agentHome, "remote-attach.json")),
    logFile: env.PI_REMOTE_LOG || path.join(agentHome, "pi-remote-sync.log"),
    agentLabel: options.agentLabel || DEFAULT_AGENT_LABEL,
    launchAgentsDir: options.launchAgentsDir || path.join(home, "Library", "LaunchAgents"),
    agentLogDir: options.agentLogDir || path.join(agentHome, "logs"),
    nodeBin: options.nodeBin || process.execPath,
    piFallbacks: options.piFallbacks || piFallbacks(home, env),
    // runTmux injects a UTF-8 locale into the tmux client env; this wrapper executes tmux itself (second arg lets runTmux pass env).
    tmux: options.tmux || ((argv, runOpts) => spawnSync("tmux", argv, { encoding: "utf8", env: (runOpts && runOpts.env) || env, timeout: 10000 })),
    // Hook for external system commands (such as launchctl), injectable in unit tests so tests never touch real launchd.
    runCmd: options.runCmd || null,
    spawnSync: options.spawnSync || null,
    // Used to probe available UTF-8 locales; injectable in tests. undefined = not probed yet, "" = probed and none found (use fallback parser).
    localeSpawn: options.localeSpawn || spawnSync,
    utf8Locale: options.utf8Locale,
    out: options.out || ((line) => process.stdout.write(line + "\n")),
    err: options.err || ((line) => process.stderr.write(line + "\n")),
    now: options.now || (() => Date.now()),
    sleep: options.sleep || ((ms) => new Promise((result) => setTimeout(result, ms))),
    upWaitMs: options.upWaitMs || UP_WAIT_MS,
    downWaitMs: options.downWaitMs || DOWN_WAIT_MS,
    WebSocketImpl: options.WebSocketImpl,
    pairTimeoutMs: options.pairTimeoutMs,
  };
}

/* ---------- Helpers ---------- */

function isExecutable(targetPath) {
  try {
    if (!fs.statSync(targetPath).isFile()) return false;
    fs.accessSync(targetPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDir(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function removeQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch {}
}

function readEnvFile(file) {
  try {
    return attach.parseEnv(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/** .env takes precedence over process env; empty keys in .env do not override env vars (matches start-pi.sh and attach.cjs). */
function settings(context) {
  const file = readEnvFile(context.envPath);
  const pick = (key) => {
    const fromFile = file[key];
    if (fromFile != null && String(fromFile).trim() !== "") return String(fromFile).trim();
    const fromEnv = context.env[key];
    return fromEnv != null && String(fromEnv).trim() !== "" ? String(fromEnv).trim() : "";
  };
  return { file, pick, config: attach.loadConfig(context.envPath, context.env, context.platform) };
}

function tilde(context, targetPath) {
  const sessionRow = displayPathOf(targetPath);
  return context.home && (sessionRow === context.home || sessionRow.startsWith(context.home + "/")) ? "~" + sessionRow.slice(context.home.length) : sessionRow;
}

function hint(context, sub) {
  return `${tilde(context, context.deviceSh)} ${sub}`;
}

function nodeVersionOk(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

function piFallbacks(home, environ = process.env) {
  return [
    // launchd / cron omit nvm from PATH: search nvm global bins from newest node version to oldest.
    ...attach.nvmNodeBins(home, environ).map((dir) => path.join(dir, "pi")),
    // Homebrew (Apple Silicon)
    "/opt/homebrew/bin/pi",
    // Homebrew (Intel) / manual installs
    "/usr/local/bin/pi",
    path.join(home, ".local", "bin", "pi"),
    path.join(home, ".npm-global", "bin", "pi"),
  ];
}

/** Locate pi: PI_REMOTE_PI_BIN -> PATH -> common install paths (Homebrew, npm --prefix ~/.local, ~/.npm-global, /usr/local). */
function findPi(context, pinned) {
  if (pinned) return { path: pinned, ok: isExecutable(pinned), from: "PI_REMOTE_PI_BIN" };
  for (const dir of String(context.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const targetPath = path.join(dir, "pi");
    if (isExecutable(targetPath)) return { path: targetPath, ok: true, from: "PATH" };
  }
  for (const targetPath of context.piFallbacks) if (isExecutable(targetPath)) return { path: targetPath, ok: true, from: "common locations" };
  return null;
}

/* ---------- tmux ---------- */

/**
 * tmux 3.4 sanitizes formatted output using the **client** locale: under LANG=C / LC_ALL=C, tabs become underscores
 * and entire rows collapse (breaking session name, dead flag, exit code, cwd, and created time). When a UTF-8 locale
 * exists on this host, inject LANG/LC_ALL on every tmux call; otherwise fall back to collapsed-row parsing anchored by real session names.
 */
function tmuxLocale(context) {
  if (context.utf8Locale === undefined) {
    const current = attach.currentLocale(context.env);
    context.utf8Locale = attach.localeIsUtf8(current) ? "" : attach.availableUtf8Locale(context.localeSpawn, context.env, context.platform);
  }
  return context.utf8Locale;
}

function tmuxEnv(context) {
  if (!context._tmuxEnv) context._tmuxEnv = attach.tmuxEnvWithLocale(context.env, tmuxLocale(context));
  return context._tmuxEnv;
}

function runTmux(context, argv) {
  // Note: the tmux server env is fixed at startup, but output sanitization happens in the client; overriding client locale fixes existing servers too.
  const result = context.tmux(argv, { env: tmuxEnv(context) }) || {};
  return {
    status: result.status == null ? -1 : result.status,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || "").trim(),
    missing: !!(result.error && result.error.code === "ENOENT"),
    error: result.error || null,
  };
}

/** Returns null if tmux is not installed; keepFailed = supports remain-on-exit failed (3.2+). Same check as attach.cjs. */
function tmuxVersion(context) {
  const info = attach.probeTmux((_file, argv) => context.tmux(argv, { env: tmuxEnv(context) }));
  return info ? { text: info.version, keepFailed: info.keepFailed } : null;
}

const { tmuxArg } = attach;

/** Always pass =name to -t for exact matching: otherwise tmux prefix-matches pi sessions like pi-remote-attach-xxx as the attach window. */
function hasSession(context, name) {
  return runTmux(context, ["has-session", "-t", "=" + name]).status === 0;
}

/** Parse one list-panes line: tab-separated normally; underscore-separated like 0_ / 1_1 on tmux 3.4 without UTF-8. */
function parsePaneRow(line) {
  if (line.includes("\t")) {
    const [dead, status] = line.split("\t");
    return { dead: dead === "1", status: status === "" || status == null ? null : Number(status) };
  }
  const match = /^([01])(?:_(.*))?$/.exec(line);
  if (!match) return null;
  const countValue = match[2] == null || match[2] === "" ? null : Number(match[2]);
  return { dead: match[1] === "1", status: Number.isFinite(countValue) ? countValue : null };
}

function sessionPanes(context, name) {
  const result = runTmux(context, ["list-panes", "-s", "-t", "=" + name, "-F", "#{pane_dead}\t#{pane_dead_status}"]);
  if (result.status !== 0) return null;
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map(parsePaneRow)
    .filter(Boolean);
}

function capturePane(context, name, max = 15) {
  const result = runTmux(context, ["capture-pane", "-p", "-J", "-t", `=${name}:`, "-S", "-60"]);
  if (result.status !== 0) return [];
  const lines = result.stdout.split("\n").map((line) => line.replace(/\s+$/, ""));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.filter((line, index, all) => line || (index > 0 && all[index - 1])).slice(-max);
}

/** Real session names for non-UTF-8 output: queried separately (this format has no tabs so it is unaffected by sanitization). */
function sessionNames(context) {
  const result = runTmux(context, ["list-sessions", "-F", "#{session_name}"]);
  if (result.status !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Fallback parser: under C locale tmux 3.4 sanitizes \t to _, producing lines shaped like
 *   <name>_<dead>_<status>_<cwd>_<created>
 * Anchor on real session names (longest match) and discard unparseable phantom lines.
 */
function parseCollapsedSessionRow(line, names) {
  let name = "";
  for (const candidate of names) {
    if (candidate.length > name.length && line.startsWith(candidate + "_")) name = candidate;
  }
  if (!name) return null;
  const match = /^([01])_(\d*)_(.*)_(\d+)$/.exec(line.slice(name.length + 1));
  if (!match) return null;
  return { name, dead: match[1] === "1", status: match[2] === "" ? null : Number(match[2]), cwd: match[3], created: Number(match[4]) * 1000 || 0 };
}

/** All pi tmux sessions (excluding the attach window). Returns empty list if no tmux server is running. */
function piSessions(context) {
  const result = runTmux(context, ["list-panes", "-a", "-F", "#{session_name}\t#{pane_dead}\t#{pane_dead_status}\t#{session_path}\t#{session_created}"]);
  if (result.status !== 0) return [];
  const lines = result.stdout.split("\n").filter(Boolean);
  const collapsed = lines.length > 0 && !lines.some((line) => line.includes("\t"));
  const names = collapsed ? sessionNames(context) : null;
  // Do not guess if real session names cannot be fetched: better to return empty than report phantom lines as running pi instances.
  if (collapsed && !names) return [];
  const byName = new Map();
  for (const line of lines) {
    let row = null;
    if (collapsed) row = parseCollapsedSessionRow(line, names);
    else {
      const [name, dead, status, cwd, created] = line.split("\t");
      row = { name, dead: dead === "1", status: status === "" || status == null ? null : Number(status), cwd: cwd || "", created: Number(created) * 1000 || 0 };
    }
    if (!row || !/^pi-/.test(row.name) || row.name === ATTACH_SESSION) continue;
    const cur = byName.get(row.name);
    if (cur) {
      if (!row.dead) cur.dead = false;
      if (cur.status == null && row.status != null) cur.status = row.status;
      continue;
    }
    byName.set(row.name, { name: row.name, cwd: row.cwd || "", created: row.created || 0, dead: row.dead, status: row.status });
  }
  const list = [...byName.values()];
  // Fall back to persisted exit code when the pane field is missing (~40% on tmux 3.4 / always on signal exit); prefer pane value when present.
  for (const item of list) if (item.dead && item.status == null) item.status = attach.readExitCode(item.name, context.home, context.env);
  return list.sort((tokenText, rightRow) => tokenText.created - rightRow.created);
}

/* ---------- Window state, extension, relay ---------- */

function readWindow(context) {
  let raw;
  try {
    raw = fs.readFileSync(context.stateFile, "utf8");
  } catch {
    return null;
  }
  let stateDoc;
  try {
    stateDoc = JSON.parse(raw);
  } catch {
    return { broken: true, alive: false };
  }
  if (!stateDoc || typeof stateDoc !== "object") return { broken: true, alive: false };
  const pid = Number(stateDoc.pid);
  const hasExp = stateDoc.expiresAt != null && stateDoc.expiresAt !== "";
  const expiresAt = hasExp && Number.isFinite(Number(stateDoc.expiresAt)) && Number(stateDoc.expiresAt) > 0 ? Number(stateDoc.expiresAt) : null;
  return {
    broken: false,
    pid,
    // Treat expired state as stale: the PID may have been reused by another process (matches attach's clearStaleState).
    alive: (expiresAt == null || expiresAt > context.now()) && attach.pidAlive(pid, stateDoc.birth),
    deviceId: String(stateDoc.deviceId || ""),
    startedAt: Number(stateDoc.startedAt) || 0,
    expiresAt,
  };
}

function extensionState(context) {
  if (!fs.existsSync(context.extSrc)) return { synced: false, text: "Kit is missing extension/pi-remote-sync.ts (re-pull the kit)" };
  if (!fs.existsSync(context.extDst)) return { synced: false, text: `Extension is not installed at ${tilde(context, context.extDst)}: run ${tilde(context, path.join(context.kit, "deploy", "sync-extension.sh"))}` };
  let state;
  try { state = extensionStatus(context.extSrc, context.extDst); }
  catch { return { synced: false, text: "Cannot verify the installed extension. Check the selected Pi profile, file permissions and links." }; }
  if (state.problem) return { synced: false, text: "Local Pi extension files were kept. Review them before running deploy/sync-extension.sh --replace-extension to back up and replace them." };
  if (!state.current) return { synced: false, text: `Installed extension does not match this kit version: run ${tilde(context, path.join(context.kit, "deploy", "sync-extension.sh"))}, then restart pi` };
  return { synced: true, text: "Extension synced" };
}

/** relay /healthz lives on the viewer port: replace explicit port with viewer port (default 7002), or keep same-origin for wss reverse proxies. */
function healthUrl(relay, env) {
  const parsedUrl = new URL(relay);
  parsedUrl.protocol = parsedUrl.protocol === "wss:" ? "https:" : "http:";
  if (parsedUrl.port) parsedUrl.port = String(Number(env.PI_REMOTE_VIEWER_PORT) > 0 ? Number(env.PI_REMOTE_VIEWER_PORT) : 7002);
  parsedUrl.pathname = "/healthz";
  parsedUrl.search = "";
  parsedUrl.hash = "";
  return parsedUrl.toString();
}

async function relayHealth(context, relay) {
  let url;
  try {
    url = healthUrl(relay, context.env);
  } catch {
    return { ok: false, error: "Invalid relay URL: " + relay };
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return { ok: false, url, error: "HTTP " + response.status };
    return { ok: true, url, data: await response.json() };
  } catch (error) {
    const why = error && error.name === "TimeoutError" ? "No response after 3s" : (error && error.cause && (error.cause.code || error.cause.message)) || (error && error.message) || String(error);
    return { ok: false, url, error: why };
  }
}

/** Device identity key (stage 1): return key object only if present and intact; return null if missing/corrupt. */
function deviceKeysOf(context) {
  try {
    return attach.loadDeviceKeys(attach.deviceKeyFilePath(context.envPath, { env: context.env }));
  } catch {
    return null;
  }
}

/** Authenticate once against the relay using the identity in .env and disconnect: does not register a window or disturb active windows/extensions. */
function probeAuth(context, config, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let WS = context.WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch {
        WS = globalThis.WebSocket;
      }
    }
    if (!WS) {
      resolve({ ok: false, code: "internal", error: "No WebSocket implementation available" });
      return;
    }
    let ws = null;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, code: "timeout", error: "Relay did not respond to auth" }), timeoutMs);
    try {
      ws = new WS(config.relay);
    } catch (error) {
      finish({ ok: false, code: "offline", error: (error && error.message) || String(error) });
      return;
    }
    const keys = deviceKeysOf(context);
    const keyFrame = keys && config.deviceId ? attach.attachKeyAuthFrame({ deviceId: config.deviceId, keys, platform: context.platform }) : null;
    const onOpen = () => {
      try {
        ws.send(JSON.stringify(keyFrame || attach.attachAuthFrame({ token: config.token, deviceId: config.deviceId, deviceToken: config.deviceToken, platform: context.platform })));
      } catch (error) {
        finish({ ok: false, code: "offline", error: (error && error.message) || String(error) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(String(data && data.data !== undefined ? data.data : data));
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === "auth_challenge" && keyFrame) {
        try {
          ws.send(JSON.stringify({ type: "auth_response", sig: attach.signAuthResponse(keys, config.deviceId, frame.nonce, keyFrame.clientNonce) }));
        } catch (error) {
          finish({ ok: false, code: "auth_failed", error: "Device key signing failed: " + ((error && error.message) || String(error)) });
        }
        return;
      }
      if (frame.type !== "auth_result") return;
      if (frame.ok && (frame.proto !== 5 || !frame.accountId || !frame.boot)) {
        finish({ ok: false, code: "unsupported_protocol", error: "Update all Pi Remote components to protocol 5." });
        return;
      }
      finish(frame.ok ? { ok: true, auth: frame.auth || null } : { ok: false, code: frame.code || "auth_failed", error: frame.error || "" });
    };
    const onClose = () => finish({ ok: false, code: "offline", error: "Connection closed" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", (error) => finish({ ok: false, code: "offline", error: (error && (error.code || error.message)) || "Connection failed" }));
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onclose = onClose;
      ws.onerror = () => finish({ ok: false, code: "offline", error: "Connection failed" });
    }
  });
}

/* ---------- Commands ---------- */

/** The web UI can ask pi on this machine to execute commands: running as root hands over the whole machine (including relay token files). */
function blockRoot(context) {
  if (context.uid !== 0) return false;
  if (String(readEnvFile(context.envPath).PI_REMOTE_ALLOW_ROOT || context.env.PI_REMOTE_ALLOW_ROOT || "") === "1") return false;
  context.err(
    [
      "Do not run pi as root: the web UI can send prompts and run commands, so root hands over the whole machine (including relay tokens).",
      "Run this command as a regular user.",
      "If you really must use root, set PI_REMOTE_ALLOW_ROOT=1 in .env.",
    ].join("\n"),
  );
  return true;
}

function parseProjects(raw) {
  const list = String(raw)
    .split(";")
    .map((sessionRow) => sessionRow.trim())
    .filter(Boolean);
  if (!list.length) return { error: "--projects requires at least one directory (separate multiple with ;)" };
  const out = [];
  for (const targetPath of list) {
    if (/[\0\r\n]/.test(targetPath)) return { error: "Allowlist paths cannot contain newlines" };
    if (!path.isAbsolute(targetPath)) return { error: `Allowlist path must be absolute: ${targetPath}` };
    if (!isDir(targetPath)) return { error: `Directory does not exist: ${targetPath}` };
    out.push(targetPath.length > 1 ? targetPath.replace(/\/+$/, "") : targetPath);
  }
  return { list: out };
}

function validRelay(valueText) {
  return /^wss?:\/\/\S+$/.test(String(valueText));
}

function cmdInit(context, options = {}) {
  if (blockRoot(context)) return 2;
  let projects = null;
  if (options.projects != null) {
    const parsed = parseProjects(options.projects);
    if (parsed.error) {
      context.err(parsed.error);
      return 2;
    }
    projects = parsed.list;
  }
  if (options.relay != null && !validRelay(options.relay)) {
    context.err("--relay requires a ws:// or wss:// URL");
    return 2;
  }
  if (options.name != null && (!String(options.name).trim() || /[\0\r\n]/.test(options.name))) {
    context.err("--name cannot be empty or contain newlines");
    return 2;
  }
  const fresh = !fs.existsSync(context.envPath);
  if (fresh) {
    const example = path.join(context.kit, ".env.example");
    const text = fs.existsSync(example) ? fs.readFileSync(example, "utf8") : "";
    fs.writeFileSync(context.envPath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  }
  const file = readEnvFile(context.envPath);
  const empty = (key) => !String(file[key] || "").trim();
  const vars = {};
  if (options.relay) vars.PI_REMOTE_RELAY = options.relay;
  else if (empty("PI_REMOTE_RELAY")) vars.PI_REMOTE_RELAY = LOOPBACK_RELAY;
  // Clear the template's placeholder token so the extension does not try logging in with change-me: this device uses paired credentials.
  if (String(file.PI_REMOTE_TOKEN || "").trim() === "change-me") vars.PI_REMOTE_TOKEN = "";
  if (fresh) vars.PI_REMOTE_LABEL = "";
  if (options.name) vars.PI_REMOTE_DEVICE_NAME = String(options.name).trim();
  if (projects) vars.PI_REMOTE_PROJECTS = projects.join(";");
  if (empty("PI_REMOTE_LAUNCHER")) vars.PI_REMOTE_LAUNCHER = "tmux";
  // tmux-launched pi may not inherit Homebrew bin dirs in PATH: pin the absolute path when found.
  if (empty("PI_REMOTE_PI_BIN")) {
    const pi = findPi(context, "");
    if (pi) vars.PI_REMOTE_PI_BIN = pi.path;
  }
  if (Object.keys(vars).length) attach.writeEnvVars(context.envPath, vars);
  fs.chmodSync(context.envPath, 0o600);

  const { config, pick } = settings(context);
  context.out(`${fresh ? "Created" : "Updated"} ${tilde(context, context.envPath)} (mode 600)`);
  context.out(`  PI_REMOTE_RELAY       = ${config.relay}`);
  context.out(`  PI_REMOTE_DEVICE_NAME = ${config.deviceName}`);
  context.out(`  PI_REMOTE_SESSION_ACCESS = ${config.sessionAccess}`);
  context.out(`  PI_REMOTE_PROJECTS    = ${config.projects.map(displayPathOf).join(";") || "(empty: cannot create sessions from web UI; set with --projects)"}`);
  context.out(`  PI_REMOTE_PI_BIN      = ${displayPathOf(pick("PI_REMOTE_PI_BIN")) || "(pi not found: install pi, then re-run init)"}`);
  context.out(`  Device credentials    = ${config.deviceToken ? "paired (device token)" : deviceKeysOf(context) ? "paired (identity key)" : "unpaired"}`);
  if (!config.deviceToken && !deviceKeysOf(context)) context.out(`Next: web UI Devices -> Add device to get a pairing code, then run ${hint(context, "pair XXXX-XXXX")}`);
  return 0;
}

async function cmdPair(context, options = {}) {
  if (blockRoot(context)) return 2;
  let code;
  try {
    code = attach.normalizePairCode(options.code);
  } catch (error) {
    context.err(error.message);
    return 2;
  }
  if (options.relay != null && !validRelay(options.relay)) {
    context.err("--relay requires a ws:// or wss:// URL");
    return 2;
  }
  if (!fs.existsSync(context.envPath)) {
    const exitCode = cmdInit(context, {});
    if (exitCode) return exitCode;
  }
  const { config } = settings(context);
  const relay = options.relay || config.relay || LOOPBACK_RELAY;
  const exitCode = await attach.pairMain({ pair: code, relay }, context.envPath, {
    env: context.env,
    platform: context.platform,
    writeOut: context.out,
    writeErr: context.err,
    WebSocketImpl: context.WebSocketImpl,
    timeoutMs: context.pairTimeoutMs,
  });
  try {
    fs.chmodSync(context.envPath, 0o600);
  } catch {}
  if (exitCode) return exitCode;
  if (hasSession(context, ATTACH_SESSION)) context.out(`The attach window is still using the old identity; restart it: ${hint(context, "down")} && ${hint(context, "up")}`);
  else context.out(`Start the attach window: ${hint(context, "up")}`);
  return 0;
}

function windowOpen(windowState) {
  return !!(windowState && !windowState.broken && windowState.alive);
}

function describeWindow(context, windowState, inTmux) {
  if (!windowOpen(windowState)) {
    if (inTmux) return `Attach window tmux session ${ATTACH_SESSION} exists, but has not connected to the relay yet (tmux attach -t ${ATTACH_SESSION} to inspect)`;
    return windowState ? "Attach window is not running (stale state file from a previous run; next up will remove it)" : "Attach window is not running";
  }
  const where = inTmux ? `tmux session ${ATTACH_SESSION}` : `outside tmux, pid ${windowState.pid}: press Ctrl+C in its terminal to stop`;
  return `Attach window is running (${where})`;
}

/** Exit code file path for the attach window itself; injected into attach.cjs by device.sh up. */
function attachExitFile(context) {
  return attach.exitCodePath(ATTACH_SESSION, context.home, context.env);
}

async function waitWindowUp(context, config, before, dirs) {
  const deadline = context.now() + context.upWaitMs;
  for (;;) {
    const windowState = readWindow(context);
    // attach writes the state file only after auth succeeds: require a fresh file from this launch, live pid, and matching deviceId.
    const fresh = windowState && (!before || windowState.pid !== before.pid || windowState.startedAt !== before.startedAt);
    if (windowOpen(windowState) && fresh && windowState.deviceId === config.deviceId) {
      context.out(`Attach window opened (tmux session ${ATTACH_SESSION})`);
      if (dirs.length) context.out(`  Will launch in tmux after receiving the session list: ${dirs.map((dateValue) => tilde(context, dateValue)).join("  ")} (check with ${hint(context, "sessions")})`);
      context.out(`  Inspect: tmux attach -t ${ATTACH_SESSION} (press Ctrl+B then D to detach without closing)`);
      context.out(`  Stop: ${hint(context, "down")}`);
      return 0;
    }
    const panes = sessionPanes(context, ATTACH_SESSION);
    if (!panes) {
      // Once the whole session is gone, pane fields vanish too: read attach's persisted exit code before reporting.
      const code = attach.readExitCode(ATTACH_SESSION, context.home, context.env);
      context.err(`Attach window exited right after starting${code == null ? "" : ` (exit code ${code})`}. Run it in the foreground to see why: ${tilde(context, path.join(context.kit, "deploy", "attach.sh"))}`);
      removeQuiet(attachExitFile(context));
      return 1;
    }
    const dead = panes.find((targetPath) => targetPath.dead);
    if (dead) {
      const lines = capturePane(context, ATTACH_SESSION);
      runTmux(context, ["kill-session", "-t", "=" + ATTACH_SESSION]);
      // Prefer pane exit status; fall back to attach's persisted exit code when tmux 3.4 drops it.
      const code = dead.status == null ? attach.readExitCode(ATTACH_SESSION, context.home, context.env) : dead.status;
      context.err(`Attach window exited (exit code ${code == null ? "?" : code}):`);
      for (const line of lines) context.err("  " + line);
      removeQuiet(attachExitFile(context));
      return 1;
    }
    if (context.now() >= deadline) {
      context.err(`Attach window is running in tmux, but did not connect to the relay (${config.relay}) within ${Math.round(context.upWaitMs / 1000)}s; it will keep retrying.`);
      context.err(`  Inspect: tmux attach -t ${ATTACH_SESSION}; relay check: ${hint(context, "doctor")}`);
      return 1;
    }
    await context.sleep(100);
  }
}

async function cmdUp(context, options = {}) {
  if (blockRoot(context)) return 2;
  const { config } = settings(context);
  if (!config.deviceId || !config.relay || (!config.deviceToken && !config.token && !deviceKeysOf(context))) {
    context.err(`Not paired yet: web UI Devices -> Add device to get a pairing code, then run ${hint(context, "pair XXXX-XXXX")}`);
    return 1;
  }
  if (context.env.PI_REMOTE_LOGIN_START === "1" && require("../lib/window-control.cjs").paused(context.stateFile, config.deviceId)) {
    context.out("Auto-attach paused. Use --resume or /pi-remote online to restore it.");
    return 0;
  }
  if (options.maxHours != null) {
    if (!require("../lib/attach-env.cjs").validLegacyHours(options.maxHours)) {
      context.err("--max-hours expects a non-negative number in older scripts");
      return 2;
    }
    context.out("--max-hours is ignored. Attach stays online until stopped.");
  }
  const dirs = [];
  for (const dateValue of options.dirs || []) {
    // attach runs inside the kit dir: resolve relative paths against the caller's cwd.
    const abs = path.resolve(context.cwd, dateValue);
    if (/[\0\r\n]/.test(abs) || !isDir(abs)) {
      context.err("Directory does not exist: " + abs);
      return 2;
    }
    dirs.push(abs);
  }
  const tmuxInfo = tmuxVersion(context);
  if (!tmuxInfo) {
    context.err("tmux not found: " + attach.tmuxInstallHint("darwin"));
    return 1;
  }
  if (hasSession(context, ATTACH_SESSION)) {
    const panes = sessionPanes(context, ATTACH_SESSION) || [];
    if (panes.length && panes.every((targetPath) => targetPath.dead)) {
      // Leftover session from a previous failed up (e.g., interrupted by Ctrl+C during wait): clean up and restart.
      runTmux(context, ["kill-session", "-t", "=" + ATTACH_SESSION]);
      removeQuiet(attachExitFile(context));
    } else {
      context.out(describeWindow(context, readWindow(context), true));
      if (dirs.length) context.out(`Attach window is already running, so directory arguments were ignored: use ${hint(context, "start <dir>")} to start pi, or create one in the web UI`);
      return 0;
    }
  }
  const before = readWindow(context);
  if (windowOpen(before)) {
    // Window running elsewhere (e.g., foreground terminal): starting another would kick it offline, so let the user decide.
    context.err(`${describeWindow(context, before, false)}. Stop it before running up`);
    return 1;
  }
  const ext = extensionState(context);
  if (!ext.synced) context.out("[warn] " + ext.text);
  // Persist the attach window's own exit code so the real reason is still available when tmux 3.4 drops #{pane_dead_status}.
  const exitFile = attachExitFile(context);
  removeQuiet(exitFile);
  // The window runs under the supervisor loop: attach may ask for a
  // self-restart (system operations) by exiting with code 75, and
  // PI_REMOTE_SUPERVISED=1 tells attach that this loop will relaunch it.
  // Non-local relays require --allow-remote on attach.cjs (local loopback stays unchanged).
  const remoteFlag = config.relay && !attach.isLocalRelayHost(attach.relayHostOf(config.relay) || "") ? ["--allow-remote"] : [];
  const launcher = require("../lib/attach-launch.cjs");
  const transfer = launcher.windowLaunchValues(context);
  const tmuxArgs = [
    "new-session", "-d", "-s", ATTACH_SESSION, "-c", context.kit,
    "/usr/bin/env", `PI_REMOTE_EXIT_FILE=${exitFile}`, "PI_REMOTE_SUPERVISED=1",
    "PI_REMOTE_WINDOW_VALUES=" + (transfer.envFile?.path || "-"),
    "/bin/sh", context.superviseSh,
    context.nodeBin, context.attachCjs, ...remoteFlag, ...dirs,
  ].map(tmuxArg);
  // Keep the pane alive on immediate failure (e.g., revoked token or missing config) so we can capture the output before closing.
  if (tmuxInfo.keepFailed) tmuxArgs.push(";", "set-option", "-w", "-t", `=${ATTACH_SESSION}:`, "remain-on-exit", "failed");
  launcher.stageLaunchValues(transfer);
  const result = runTmux(context, tmuxArgs);
  if (result.status !== 0) {
    if (transfer.envFile) fs.rmSync(transfer.envFile.path, { force: true });
    context.err("tmux failed to start session: " + (result.stderr || "exit code " + result.status));
    return 1;
  }
  return waitWindowUp(context, config, before, dirs);
}

async function cmdDown(context) {
  if (!hasSession(context, ATTACH_SESSION)) {
    const windowState = readWindow(context);
    if (windowState && windowState.alive) {
      context.err(`Attach window was not started by device.sh (pid ${windowState.pid}): press Ctrl+C in its terminal, or run kill ${windowState.pid}`);
      return 1;
    }
    if (windowState) {
      removeQuiet(context.stateFile);
      removeQuiet(attachExitFile(context));
      context.out("Removed stale attach window state file from a previous run");
    } else {
      removeQuiet(attachExitFile(context));
    }
    context.out("Attach window is not running");
    return 0;
  }
  // kill-session sends SIGHUP to the pane process so attach shuts down cleanly like Ctrl+C (removing state file and disconnecting).
  const result = runTmux(context, ["kill-session", "-t", "=" + ATTACH_SESSION]);
  if (result.status !== 0 && hasSession(context, ATTACH_SESSION)) {
    context.err("tmux failed to kill session: " + (result.stderr || "exit code " + result.status));
    return 1;
  }
  const deadline = context.now() + context.downWaitMs;
  let windowState = readWindow(context);
  while (windowState && windowState.alive && context.now() < deadline) {
    await context.sleep(100);
    windowState = readWindow(context);
  }
  if (windowState && windowState.alive) {
    context.err(`Attach window process ${windowState.pid} has not exited yet: kill ${windowState.pid}`);
    return 1;
  }
  if (windowState) removeQuiet(context.stateFile);
  removeQuiet(attachExitFile(context));
  context.out("Attach window stopped: extensions will disconnect from the relay, while already-running pi sessions stay up (check with " + hint(context, "sessions") + ")");
  return 0;
}

function cmdStart(context, options = {}) {
  if (blockRoot(context)) return 2;
  if (!options.dir) {
    context.err("Usage: " + hint(context, "start <dir> [--session <session-id-or-file>]"));
    return 2;
  }
  const abs = path.resolve(context.cwd, options.dir);
  if (/[\0\r\n]/.test(abs) || !isDir(abs)) {
    context.err("Directory does not exist: " + abs);
    return 2;
  }
  if (options.session != null && (!String(options.session).trim() || /[\0\r\n]/.test(options.session))) {
    context.err("--session requires a session id or session file path");
    return 2;
  }
  const tmuxInfo = tmuxVersion(context);
  if (!tmuxInfo) {
    context.err("tmux not found: " + attach.tmuxInstallHint("darwin"));
    return 1;
  }
  if (!fs.existsSync(context.startPi)) {
    context.err("Kit is missing " + context.startPi);
    return 1;
  }
  let cwd = abs;
  try {
    cwd = fs.realpathSync.native(abs);
  } catch {}
  // Same shape as web-launched sessions (attach.cjs tmux rules): identical session naming, arg escaping, and remain-on-exit behavior.
  const spec = attach.buildSpawnSpec({
    cwd,
    sessionPath: options.session ? String(options.session).trim() : null,
    startPi: context.startPi,
    platform: context.platform,
    launcher: "tmux",
    keepFailed: tmuxInfo.keepFailed,
    // Same contract as web-launched sessions: start-pi.sh persists the exit code for sessions/clean fallback when pane fields are missing.
    exitHome: context.home,
    // Same propagation contract as attach-launched pi: the pane gets the kit
    // .env's resolved config, not whatever env the tmux server happened to have.
    childEnv: attach.piChildEnv(context.envPath, context.env),
  });
  const name = spec.tmuxSession;
  require("../lib/attach-launch.cjs").stageLaunchValues(spec);
  const result = runTmux(context, spec.args);
  if (result.status !== 0) {
    if (spec.envFile) fs.rmSync(spec.envFile.path, { force: true });
    context.err("tmux failed to start session: " + (result.stderr || "exit code " + result.status));
    return 1;
  }
  context.out(`Started pi in tmux session ${name}: tmux attach -t ${name}`);
  const { config } = settings(context);
  if (!attach.cwdAllowed(cwd, config.projects, context.platform)) context.out(config.sessionAccess === "projects"
    ? "[warn] This folder is outside the shared project list. This session will stay on the computer."
    : "[warn] This directory is not in PI_REMOTE_PROJECTS: the session is visible in the web UI, but cannot be relaunched from it");
  if (!windowOpen(readWindow(context))) context.out(`[warn] Attach window is not running: this pi will not appear in the web UI until you run ${hint(context, "up")}`);
  return 0;
}

function sessionLine(context, sessionRow) {
  const state = sessionRow.dead ? `exited (exit code ${sessionRow.status == null ? "?" : sessionRow.status})` : "running";
  return `  ${sessionRow.name}  ${tilde(context, sessionRow.cwd)}  ${state}`;
}

function cmdSessions(context) {
  const list = piSessions(context);
  if (!list.length) {
    context.out("No pi tmux sessions");
    return 0;
  }
  context.out("pi sessions (tmux attach -t <name> to enter; press Ctrl+B then D to detach):");
  for (const sessionRow of list) context.out(sessionLine(context, sessionRow));
  if (list.some((sessionRow) => sessionRow.dead)) context.out(`Exited sessions are kept for inspection; clean them up with ${hint(context, "clean")}`);
  return 0;
}

function cmdClean(context) {
  const dead = piSessions(context).filter((sessionRow) => sessionRow.dead);
  for (const sessionRow of dead) {
    runTmux(context, ["kill-session", "-t", "=" + sessionRow.name]);
    attach.removeExitCode(sessionRow.name, context.home, context.env);
  }
  context.out(dead.length ? `Removed ${dead.length} exited pi session(s): ${dead.map((sessionRow) => sessionRow.name).join(" ")}` : "No exited pi sessions");
  return 0;
}

async function cmdStatus(context) {
  const { config } = settings(context);
  context.out(describeWindow(context, readWindow(context), hasSession(context, ATTACH_SESSION)));
  const who = config.deviceId ? `${config.deviceName} (${config.deviceId})` : `${config.deviceName} (no device ID)`;
  context.out(`Device: ${who} | ${config.deviceToken || deviceKeysOf(context) ? "paired" : "unpaired"}`);
  const relay = config.relay || LOOPBACK_RELAY;
  const health = await relayHealth(context, relay);
  if (health.ok && health.data) {
    const dateValue = health.data;
    context.out(`Relay: ${relay} | proto ${dateValue.proto} | ${dateValue.version || "?"} | online devices ${dateValue.devices ? dateValue.devices.online : "?"} | online sessions ${dateValue.rooms ? dateValue.rooms.online : "?"}`);
  } else {
    context.out(`Relay: ${relay} | health check failed (${health.error})`);
  }
  const list = piSessions(context);
  if (!list.length) context.out("pi sessions: none");
  else {
    context.out("pi sessions:");
    for (const sessionRow of list) context.out(sessionLine(context, sessionRow));
  }
  return 0;
}

async function cmdDoctor(context) {
  let fails = 0;
  const ok = (text) => context.out("[ok]   " + text);
  const warn = (text) => context.out("[warn] " + text);
  const fail = (text) => {
    fails++;
    context.out("[fail] " + text);
  };
  const { config, pick } = settings(context);

  if (context.uid === 0) {
    if (String(pick("PI_REMOTE_ALLOW_ROOT")) === "1") warn("Running as root (PI_REMOTE_ALLOW_ROOT=1): the web UI can let pi run commands as root");
    else fail("Running as root: do not run pi as root");
  } else ok(`User: ${context.user || "uid " + context.uid}`);

  if (nodeVersionOk()) ok(`node ${process.versions.node}`);
  else fail(`node ${process.versions.node} is too old: requires >= ${MIN_NODE.join(".")} (extension uses built-in WebSocket)`);

  const tmuxInfo = tmuxVersion(context);
  if (!tmuxInfo) fail("tmux not found: " + attach.tmuxInstallHint("darwin"));
  else if (!tmuxInfo.keepFailed) warn(`${tmuxInfo.text}: older than 3.2, so tmux cannot keep panes open when pi fails to start`);
  else ok(tmuxInfo.text);

  const pinned = config.piBin === "pi" ? "" : config.piBin;
  const pi = findPi(context, pinned);
  if (!pi) fail("pi not found: npm i -g --prefix ~/.local @earendil-works/pi-coding-agent, then run " + hint(context, "init"));
  else if (!pi.ok) {
    // Distinguish a missing path from missing exec permission so users do not chase the wrong fix.
    const reason = fs.existsSync(pi.path) ? "is not executable (missing +x permission or not an executable file)" : "path does not exist";
    fail(`PI_REMOTE_PI_BIN=${pi.path} ${reason}`);
  }
  else {
    const valueText = spawnSync(pi.path, ["--version"], { encoding: "utf8", timeout: 20000, env: { ...context.env, PI_OFFLINE: "1" } });
    const ver = String(valueText.stdout || "").trim().split("\n")[0];
    if (valueText.status === 0 && ver) ok(`pi ${ver} (${tilde(context, pi.path)})`);
    else warn(`pi exists at ${tilde(context, pi.path)}, but pi --version did not exit cleanly`);
    if (!pinned && pi.from !== "PATH") warn(`pi is not in PATH: ${hint(context, "init")} will record it in PI_REMOTE_PI_BIN`);
  }

  try {
    require.resolve("ws", { paths: [path.join(context.kit, "deploy")] });
    ok("Dependency ws is installed");
  } catch {
    fail(`Missing dependency ws: cd ${tilde(context, context.kit)} && npm ci --omit=dev`);
  }

  if (!fs.existsSync(context.envPath)) fail(`Missing ${tilde(context, context.envPath)}: run ${hint(context, "init --projects <dir>")}`);
  else {
    const mode = fs.statSync(context.envPath).mode & 0o777;
    if (mode & 0o077) warn(`.env mode is ${mode.toString(8)}: it contains device tokens, run chmod 600 ${tilde(context, context.envPath)}`);
    else ok(".env mode 600");
    let host = "";
    try {
      host = new URL(config.relay).hostname;
    } catch {}
    if (!config.relay) fail("PI_REMOTE_RELAY is not configured");
    else if (!validRelay(config.relay) || !host) fail(`Invalid PI_REMOTE_RELAY: ${config.relay}`);
    else if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") ok(`relay ${config.relay} (loopback; token stays local)`);
    else ok(`relay ${config.relay}`);
    if (config.sessionAccess === "projects") {
      if (config.projects.length) ok("Session sharing is limited to the exact configured projects.");
      else warn("No projects are selected. Sessions and usage are not shared.");
    }
    if (!config.projects.length) warn(`PI_REMOTE_PROJECTS is empty: cannot create sessions from web UI (${hint(context, "init --projects <dir>")})`);
    else {
      const missing = config.projects.filter((targetPath) => !isDir(targetPath));
      if (missing.length) warn("These allowlist directories do not exist: " + missing.map(displayPathOf).join(" "));
      else ok(`Allowlist: ${config.projects.length} director${config.projects.length === 1 ? "y" : "ies"}`);
    }
  }

  let paired = false;
  let pairKind = "";
  const devKeys = deviceKeysOf(context);
  // Same priority as probeAuth: prefer device identity key when available, otherwise fall back to device token.
  if (config.deviceId && devKeys) {
    paired = true;
    pairKind = "key";
    ok(`Paired (identity key): device ${config.deviceId} | fingerprint ${attach.formatFingerprint(attach.keyFingerprint(devKeys.sign.pub))}`);
  } else if (config.deviceId && config.deviceToken) {
    paired = true;
    pairKind = "token";
    ok(`Paired: device ${config.deviceId}`);
  } else if (config.deviceId && config.token) warn("Only shared token (PI_REMOTE_TOKEN) is set, not paired: add the device in the web UI, then run " + hint(context, "pair XXXX-XXXX"));
  else fail("Not paired yet: web UI Devices -> Add device to get a pairing code, then run " + hint(context, "pair XXXX-XXXX"));

  const ext = extensionState(context);
  if (ext.synced) ok(ext.text);
  else fail(ext.text);

  const relay = config.relay || LOOPBACK_RELAY;
  const health = await relayHealth(context, relay);
  if (health.ok && health.data) {
    if (health.data.proto === 5) ok(`relay healthy (proto ${health.data.proto}, ${health.data.version || "?"})`);
    else fail(`relay protocol version ${health.data.proto}: this device requires a v5 relay`);
  } else fail(`relay health check failed: ${health.url || relay} (${health.error})`);

  if (paired && health.ok) {
    const tokenText = await probeAuth(context, config);
    if (tokenText.ok && tokenText.auth === pairKind) ok(pairKind === "key" ? "Device identity key is valid" : "Device token is valid");
    else if (tokenText.ok) warn(`Relay accepted this device using ${tokenText.auth || "legacy"} auth instead of ${pairKind === "key" ? "identity key" : "device token"}`);
    else if (tokenText.code === "device_revoked") fail("This device was revoked in the web UI: re-pair (" + hint(context, "pair XXXX-XXXX") + ")");
    else fail(`${pairKind === "key" ? "Device identity key" : "Device token"} failed (${tokenText.code}${tokenText.error ? ": " + tokenText.error : ""}): re-pair`);
  }

  const windowState = readWindow(context);
  const text = describeWindow(context, windowState, tmuxInfo ? hasSession(context, ATTACH_SESSION) : false);
  if (windowOpen(windowState)) ok(text);
  else warn(`${text}: ${hint(context, "up")}`);

  // On macOS, tmux is typically installed via Homebrew and locales rarely break; still check in case the user switched tmux builds.
  if (tmuxInfo) {
    const locale = attach.currentLocale(context.env);
    if (attach.localeIsUtf8(locale)) ok(`Locale: ${locale}`);
    else {
      const injected = tmuxLocale(context);
      if (injected) warn(`Locale ${locale || "unset"}: injected ${injected} for tmux calls (tmux 3.4 sanitizes tabs under non-UTF-8 locales)`);
      else warn(`Locale ${locale || "unset"}: no UTF-8 locale available; using fallback tmux output parser (non-ASCII text may be garbled); consider export LANG=en_US.UTF-8`);
    }
  }

  context.out(fails ? `${fails} check(s) need attention` : "All checks passed");
  return fails ? 1 : 0;
}

function cmdLogs(context, options = {}) {
  const countValue = options.lines == null ? 40 : Number(options.lines);
  if (!Number.isInteger(countValue) || countValue <= 0) {
    context.err("-n requires a positive integer");
    return 2;
  }
  // start-pi.sh exports .env to pi: honor PI_REMOTE_LOG from .env first.
  const file = settings(context).pick("PI_REMOTE_LOG") || context.logFile;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    context.out(`No extension log yet (${tilde(context, file)}): created once pi runs inside the attach window`);
    return 0;
  }
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const line of lines.slice(-countValue)) context.out(line);
  return 0;
}

/* ---------- macOS launchd (start automatically after login) ---------- */

function xmlEscape(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function isValidAgentLabel(label) {
  const s = String(label == null ? "" : label).trim();
  if (!s || s.length > 128) return false;
  if (s === "." || s === ".." || s.includes("..")) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);
}

/**
 * LaunchAgent plist path: accepts a context object or a home path string.
 * Prefers context.launchAgentsDir so tests can redirect to a temp dir and never touch ~/Library/LaunchAgents.
 */
function launchAgentPath(homeOrContext, label) {
  const isCtx = homeOrContext && typeof homeOrContext === "object";
  const resolvedLabel = String(label != null ? label : (isCtx && homeOrContext.agentLabel) || DEFAULT_AGENT_LABEL).trim();
  if (!isValidAgentLabel(resolvedLabel)) {
    throw new UsageError(`Invalid --label (only letters, digits, ., _, - allowed; must not contain ..): ${resolvedLabel}`);
  }
  const dir = isCtx
    ? homeOrContext.launchAgentsDir || path.join(homeOrContext.home || os.homedir(), "Library", "LaunchAgents")
    : path.join(String(homeOrContext || os.homedir()), "Library", "LaunchAgents");
  return path.join(dir, `${resolvedLabel}.plist`);
}

/** Build a PATH for launchd containing current node, nvm, Homebrew, user local bins, and system paths. */
function buildAgentPathEnv(home, environ = process.env, nodeBin = "") {
  const dirs = [];
  const add = (dir) => {
    const s = String(dir || "").trim();
    if (s && !dirs.includes(s)) dirs.push(s);
  };
  if (nodeBin && path.isAbsolute(String(nodeBin))) add(path.dirname(String(nodeBin)));
  for (const dir of attach.nvmNodeBins(home, environ)) add(dir);
  add("/opt/homebrew/bin");
  add("/opt/homebrew/sbin");
  add("/usr/local/bin");
  add("/usr/local/sbin");
  add(path.join(home, ".local", "bin"));
  add(path.join(home, ".npm-global", "bin"));
  add("/usr/bin");
  add("/bin");
  add("/usr/sbin");
  add("/sbin");
  return dirs.join(":");
}

/**
 * Generate macOS LaunchAgent plist XML:
 *   - RunAtLoad = true (runs device.sh up once after login; tmux owns persistence and supervised restarts)
 *   - KeepAlive omitted (device.sh up exits 0 after launching tmux, so KeepAlive would cause launchd to re-run it repeatedly)
 *   - All paths and environment values are XML-escaped
 */
function buildLaunchAgentPlist(options = {}) {
  const label = String(options.label || DEFAULT_AGENT_LABEL).trim();
  if (!isValidAgentLabel(label)) {
    throw new UsageError(`Invalid --label (only letters, digits, ., _, - allowed; must not contain ..): ${label}`);
  }
  if (options.hours != null && !require("../lib/attach-env.cjs").validLegacyHours(options.hours)) {
    throw new UsageError("--hours expects a non-negative number in older scripts");
  }
  const home = String(options.home || os.homedir());
  const env = options.env || process.env;
  const kit = options.kit ? String(options.kit) : options.deviceSh ? path.resolve(path.dirname(String(options.deviceSh)), "..", "..") : KIT;
  const deviceSh = options.deviceSh ? String(options.deviceSh) : path.join(kit, "deploy", "darwin", "device.sh");
  const pathEnv = options.pathEnv != null ? String(options.pathEnv) : buildAgentPathEnv(home, env, options.nodeBin || "");
  const logDir = options.logDir ? String(options.logDir) : path.join(home, ".pi", "agent", "logs");
  const stdoutPath = options.stdoutPath ? String(options.stdoutPath) : path.join(logDir, `${label}.out.log`);
  const stderrPath = options.stderrPath ? String(options.stderrPath) : path.join(logDir, `${label}.err.log`);
  const curLocale = attach.currentLocale(env);
  const lang = options.lang != null ? String(options.lang) : attach.localeIsUtf8(curLocale) ? curLocale : "en_US.UTF-8";
  const programArgs = ["/bin/sh", deviceSh, "up"];

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...programArgs.map((arg) => `    <string>${xmlEscape(arg)}</string>`),
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(kit)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PI_REMOTE_LOGIN_START</key>",
    "    <string>1</string>",
    ...(env.PI_CODING_AGENT_DIR ? [
      "    <key>PI_CODING_AGENT_DIR</key>",
      `    <string>${xmlEscape(attach.agentDirectory(env, home))}</string>`,
    ] : []),
    "    <key>HOME</key>",
    `    <string>${xmlEscape(home)}</string>`,
    "    <key>LANG</key>",
    `    <string>${xmlEscape(lang)}</string>`,
    "    <key>PATH</key>",
    `    <string>${xmlEscape(pathEnv)}</string>`,
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(stdoutPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(stderrPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

function launchctlDomain(context) {
  const uid = Number.isInteger(context.uid) && context.uid >= 0 ? context.uid : typeof process.getuid === "function" ? process.getuid() : 0;
  return `gui/${uid}`;
}

function runLaunchctl(context, argv) {
  const runner =
    typeof context.runCmd === "function"
      ? context.runCmd
      : typeof context.spawnSync === "function"
        ? context.spawnSync
        : (cmd, args, runOpts) => spawnSync(cmd, args, { encoding: "utf8", env: (runOpts && runOpts.env) || context.env, timeout: 15000 });
  const result = runner("launchctl", argv, { encoding: "utf8", env: context.env, timeout: 15000 }) || {};
  return {
    status: result.status == null ? -1 : result.status,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || "").trim(),
    missing: !!(result.error && result.error.code === "ENOENT"),
    error: result.error || null,
  };
}

function cmdInstallAgent(context, options = {}) {
  if (blockRoot(context)) return 2;
  if (context.platform !== "darwin") {
    context.err("install-agent is only supported on macOS (launchd)");
    return 1;
  }
  const label = String(options.label != null ? options.label : context.agentLabel || DEFAULT_AGENT_LABEL).trim();
  if (!isValidAgentLabel(label)) {
    context.err(`Invalid --label (only letters, digits, ., _, - allowed; must not contain ..): ${label}`);
    return 2;
  }
  const hours = options.hours == null ? DEFAULT_AGENT_HOURS : Number(options.hours);
  if (options.hours != null && !require("../lib/attach-env.cjs").validLegacyHours(options.hours)) {
    context.err("--hours expects a non-negative number in older scripts");
    return 2;
  }
  if (hours != null) context.out("--hours is ignored. Attach stays online until stopped.");
  if (!fs.existsSync(context.envPath)) {
    context.err(`Missing ${tilde(context, context.envPath)}: first run ${hint(context, "init --projects <dir>")} and ${hint(context, "pair XXXX-XXXX")}`);
    return 1;
  }
  const { config } = settings(context);
  if (!config.deviceId || !config.relay || (!config.deviceToken && !config.token && !deviceKeysOf(context))) {
    context.err(`Not paired yet: web UI Devices -> Add device to get a pairing code, then run ${hint(context, "pair XXXX-XXXX")}`);
    return 1;
  }
  const tmuxInfo = tmuxVersion(context);
  if (!tmuxInfo) {
    context.err("tmux not found: " + attach.tmuxInstallHint("darwin"));
    return 1;
  }
  if (!fs.existsSync(context.deviceSh)) {
    context.err("Kit is missing " + context.deviceSh);
    return 1;
  }

  const plistPath = launchAgentPath(context, label);
  const logDir = context.agentLogDir || path.join(context.home, ".pi", "agent", "logs");
  const stdoutPath = path.join(logDir, `${label}.out.log`);
  const stderrPath = path.join(logDir, `${label}.err.log`);
  const plistXml = buildLaunchAgentPlist({
    label,
    deviceSh: context.deviceSh,
    kit: context.kit,
    hours,
    home: context.home,
    env: context.env,
    nodeBin: context.nodeBin,
    logDir,
    stdoutPath,
    stderrPath,
  });

  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const tempPath = `${plistPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, plistXml, { encoding: "utf8", mode: 0o644 });
    fs.renameSync(tempPath, plistPath);
  } catch (error) {
    removeQuiet(tempPath);
    context.err("Failed to write plist: " + (error && error.message ? error.message : String(error)));
    return 1;
  }

  const domain = launchctlDomain(context);
  // Unload any prior instance first (non-zero bootout when not loaded is normal; ignore it).
  const outRes = runLaunchctl(context, ["bootout", `${domain}/${label}`]);
  if (outRes.missing) {
    context.err("launchctl not found (macOS only)");
    return 1;
  }
  const bootRes = runLaunchctl(context, ["bootstrap", domain, plistPath]);
  if (bootRes.missing) {
    context.err("launchctl not found (macOS only)");
    return 1;
  }
  if (bootRes.status !== 0) {
    context.err(`launchctl bootstrap failed (exit code ${bootRes.status}): ${bootRes.stderr || bootRes.stdout || "unknown error"}`);
    return 1;
  }

  context.out(`Installed and enabled macOS LaunchAgent: ${label} (starts device.sh up on login)`);
  context.out(`  plist: ${tilde(context, plistPath)}`);
  context.out(`  logs:  ${tilde(context, stdoutPath)} / ${tilde(context, stderrPath)}`);
  context.out(`  remove: ${hint(context, label === DEFAULT_AGENT_LABEL ? "uninstall-agent" : `uninstall-agent --label ${label}`)}`);
  return 0;
}

function cmdUninstallAgent(context, options = {}) {
  if (blockRoot(context)) return 2;
  if (context.platform !== "darwin") {
    context.err("uninstall-agent is only supported on macOS (launchd)");
    return 1;
  }
  const label = String(options.label != null ? options.label : context.agentLabel || DEFAULT_AGENT_LABEL).trim();
  if (!isValidAgentLabel(label)) {
    context.err(`Invalid --label (only letters, digits, ., _, - allowed; must not contain ..): ${label}`);
    return 2;
  }
  const plistPath = launchAgentPath(context, label);
  const domain = launchctlDomain(context);
  // Ignore not-loaded errors so repeated uninstalls are idempotent.
  runLaunchctl(context, ["bootout", `${domain}/${label}`]);
  const existed = fs.existsSync(plistPath);
  if (existed) {
    try {
      fs.unlinkSync(plistPath);
    } catch (error) {
      context.err("Failed to remove plist: " + (error && error.message ? error.message : String(error)));
      return 1;
    }
    context.out(`Uninstalled macOS LaunchAgent: ${label} (removed ${tilde(context, plistPath)})`);
  } else {
    context.out(`LaunchAgent ${label} is not installed (not found: ${tilde(context, plistPath)})`);
  }
  return 0;
}

const HELP = `pi-remote macOS device (tmux-launched, supervised mode)

  device.sh init [--projects dir[;dir...]] [--name display-name] [--relay ws://...]
      Create or update .env (relay defaults to ${LOOPBACK_RELAY}; records detected pi in PI_REMOTE_PI_BIN)
  device.sh pair XXXX-XXXX [--relay ws://...]
      Exchange a pairing code from web UI Add device for this device's credentials (saved to .env, not printed)
  device.sh up [project-dir...]
      Open the attach window in tmux session ${ATTACH_SESSION}; optionally start a pi session per directory
  device.sh down
      Close the attach window: extensions disconnect from relay, running pi sessions stay up
  device.sh start dir [--session session-id-or-file]
      Start a pi session in a new tmux session (same launch path as web UI New/Enable)
  device.sh status     Overview of window, device, relay, and pi sessions
  device.sh sessions   List pi tmux sessions (including failed launches kept for inspection)
  device.sh clean      Remove exited pi sessions
  device.sh doctor     Run checks: user, node, tmux, pi, deps, .env, pairing, extension, relay
  device.sh logs [-n 40]   Show the tail of the extension log
  device.sh install-agent [--label ${DEFAULT_AGENT_LABEL}]
      Install a macOS LaunchAgent (auto-starts the attach window after login)
  device.sh uninstall-agent [--label ${DEFAULT_AGENT_LABEL}]
      Uninstall the macOS LaunchAgent and remove its plist

Attach window: tmux attach -t ${ATTACH_SESSION} (press Ctrl+B then D to detach without closing)
Attach to pi:  tmux attach -t <session-name> (see device.sh sessions)`;

function parseOpts(argv, spec) {
  const out = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const tokenText = String(argv[index]);
    if (tokenText === "--") {
      out._.push(...argv.slice(index + 1).map(String));
      break;
    }
    if (tokenText.length > 1 && tokenText.startsWith("-")) {
      const eq = tokenText.indexOf("=");
      const flag = eq > 0 ? tokenText.slice(0, eq) : tokenText;
      const key = spec[flag];
      if (!key) throw new UsageError("Unknown argument: " + flag);
      const flagValue = eq > 0 ? tokenText.slice(eq + 1) : argv[++index];
      if (flagValue === undefined) throw new UsageError(flag + " requires a value");
      out[key] = String(flagValue);
    } else out._.push(tokenText);
  }
  return out;
}

function onlyPositional(options, max, usage) {
  if (options._.length > max) throw new UsageError("Extra argument(s): " + options._.slice(max).join(" ") + "\nUsage: " + usage);
}

async function main(argv, context = makeContext()) {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "init": {
        const options = parseOpts(rest, { "--projects": "projects", "--name": "name", "--relay": "relay" });
        onlyPositional(options, 0, "device.sh init [--projects ...] [--name ...] [--relay ...]");
        return cmdInit(context, options);
      }
      case "pair": {
        const options = parseOpts(rest, { "--relay": "relay" });
        onlyPositional(options, 1, "device.sh pair XXXX-XXXX [--relay ws://...]");
        return await cmdPair(context, { code: options._[0], relay: options.relay });
      }
      case "up": {
        const options = parseOpts(rest, { "--max-hours": "maxHours" });
        return await cmdUp(context, { maxHours: options.maxHours, dirs: options._ });
      }
      case "down":
        onlyPositional(parseOpts(rest, {}), 0, "device.sh down");
        return await cmdDown(context);
      case "start": {
        const options = parseOpts(rest, { "--session": "session" });
        onlyPositional(options, 1, "device.sh start <dir> [--session ...]");
        return cmdStart(context, { dir: options._[0], session: options.session });
      }
      case "status":
        onlyPositional(parseOpts(rest, {}), 0, "device.sh status");
        return await cmdStatus(context);
      case "sessions":
      case "ls":
        onlyPositional(parseOpts(rest, {}), 0, "device.sh sessions");
        return cmdSessions(context);
      case "clean":
        onlyPositional(parseOpts(rest, {}), 0, "device.sh clean");
        return cmdClean(context);
      case "doctor":
        onlyPositional(parseOpts(rest, {}), 0, "device.sh doctor");
        return await cmdDoctor(context);
      case "logs": {
        const options = parseOpts(rest, { "-n": "lines", "--lines": "lines" });
        onlyPositional(options, 0, "device.sh logs [-n 40]");
        return cmdLogs(context, options);
      }
      case "install-agent": {
        const options = parseOpts(rest, { "--hours": "hours", "--max-hours": "hours", "--label": "label" });
        onlyPositional(options, 0, "device.sh install-agent [--label <id>]");
        return cmdInstallAgent(context, options);
      }
      case "uninstall-agent": {
        const options = parseOpts(rest, { "--label": "label" });
        onlyPositional(options, 0, "device.sh uninstall-agent [--label <id>]");
        return cmdUninstallAgent(context, options);
      }
      case undefined:
      case "help":
      case "-h":
      case "--help":
        context.out(HELP);
        return 0;
      default:
        context.err(`Unknown command: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      context.err(error.message);
      return 2;
    }
    throw error;
  }
}

module.exports = {
  ATTACH_SESSION,
  LOOPBACK_RELAY,
  DEFAULT_AGENT_LABEL,
  DEFAULT_AGENT_HOURS,
  makeContext,
  main,
  parseOpts,
  parseProjects,
  tmuxVersion,
  tmuxLocale,
  tmuxEnv,
  sessionPanes,
  piSessions,
  attachExitFile,
  findPi,
  piFallbacks,
  healthUrl,
  nodeVersionOk,
  readWindow,
  extensionState,
  probeAuth,
  displayPathOf,
  xmlEscape,
  isValidAgentLabel,
  buildAgentPathEnv,
  launchAgentPath,
  buildLaunchAgentPlist,
  cmdInstallAgent,
  cmdUninstallAgent,
};

if (require.main === module) {
  // Do not call process.exit directly: piped stdout (async on macOS) can truncate buffered output.
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code || 0;
    },
    (error) => {
      console.error(error && error.stack ? error.stack : error);
      process.exitCode = 1;
    },
  );
}
