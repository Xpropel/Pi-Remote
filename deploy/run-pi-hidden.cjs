#!/usr/bin/env node
/**
 * Hidden headless background runner for pi sessions (Windows / macOS / Linux).
 *
 * Launches `pi --mode rpc` without opening any visible terminal or console window,
 * keeping stdin open as an anonymous pipe so pi stays alive until explicitly stopped,
 * restarted, or closed by an explicitly enabled idle timer.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { parseEnv, resolvePiBinary } = require("./lib/attach-env.cjs");
const { findPiBinary } = require("./lib/attach-sysops.cjs");

function parseArgs(argv) {
  let cwd = "";
  let sessionPath = "";
  let envFile = "";
  let logFile = "";
  const extra = [];
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === "--cwd" && i + 1 < argv.length) cwd = String(argv[++i]);
    else if (a.startsWith("--cwd=")) cwd = a.slice("--cwd=".length);
    else if (a === "--session" && i + 1 < argv.length) sessionPath = String(argv[++i]);
    else if (a.startsWith("--session=")) sessionPath = a.slice("--session=".length);
    else if (a === "--env-file" && i + 1 < argv.length) envFile = String(argv[++i]);
    else if (a.startsWith("--env-file=")) envFile = a.slice("--env-file=".length);
    else if (a === "--log-file" && i + 1 < argv.length) logFile = String(argv[++i]);
    else if (a.startsWith("--log-file=")) logFile = a.slice("--log-file=".length);
    else if (a === "--") {
      extra.push(...argv.slice(i + 1).map(String));
      break;
    } else {
      extra.push(a);
    }
  }
  return { cwd, sessionPath, envFile, logFile, extra };
}

function writeExitCode(file, code) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${Number.isInteger(code) ? code : 1}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
}

// Pi emits entire RPC events, including message bodies, to stdout and may
// write credentials or project data to stderr. The extension handles sync.
// Keep at most one small launch diagnostic in the private per-attempt file.
function recordFailure(file, code) {
  if (!file) return;
  const reason = /^(ENOENT|EACCES|EPERM|ENOEXEC|ENOMEM|EAGAIN|EMFILE|ENFILE|E2BIG)$/.test(code)
    ? code : Number.isInteger(code) ? "exit " + code : "process error";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, "[error] Pi startup or runtime failure (" + reason + "). Check the Pi installation on this computer.\n",
      { flag: "wx", mode: 0o600 });
  } catch {}
}

function quoteCmdArg(value) {
  const s = String(value);
  if (/[\r\n]/.test(s)) throw new Error("Command argument contains disallowed newline characters");
  if (s.includes('"')) throw new Error("Command argument contains disallowed quote characters");
  if (s.includes("%")) throw new Error("Command argument containing '%' must be passed via environment variable");
  if (!s) return '""';
  if (/[\s&|<>^()]/.test(s)) return `"${s}"`;
  return s;
}

function mergeEnvFile(baseEnv, envFile) {
  const merged = { ...baseEnv };
  const parsed = envFile && fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v !== "") merged[k] = v;
  }
  const selected = resolvePiBinary(envFile, baseEnv, parsed);
  if (selected) merged.PI_REMOTE_PI_BIN = selected;
  return merged;
}

function buildPiCommand(piBin, piArgs, platform = process.platform, env = process.env) {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(piBin)) {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    if (/["\r\n]/.test(comspec)) throw new Error("ComSpec contains disallowed characters");
    const extraEnv = {};
    const tokens = [piBin, ...piArgs].map((raw, idx) => {
      const s = String(raw);
      if (/[\r\n]/.test(s)) throw new Error("Command argument contains disallowed newline characters");
      if (s.includes('"')) throw new Error("Command argument contains disallowed quote characters");
      // cmd.exe /c expands %VAR% even inside double quotes and does not treat %% as a literal %.
      // Pass tokens containing % through environment variables with /v:off so they remain literal.
      if (s.includes("%")) {
        const key = `PI_REMOTE_HIDDEN_ARG_${idx}`;
        extraEnv[key] = s;
        return `"%${key}%"`;
      }
      return quoteCmdArg(s);
    });
    const line = tokens.join(" ");
    return {
      file: comspec,
      args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
      ...(Object.keys(extraEnv).length ? { env: extraEnv } : {}),
      windowsVerbatimArguments: true,
    };
  }
  return {
    file: piBin,
    args: piArgs,
    windowsVerbatimArguments: false,
  };
}

function killChild(child, platform = process.platform) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (platform === "win32" && child.pid) {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { timeout: 5000, windowsHide: true });
      return;
    } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
}

// Legacy extension compatibility. The dedicated IPC channel only ever
// returns the session ID. Drop all other output, including oversized lines.
function probeLaunchedRoom(child) {
  const id = "pi-remote-launch-" + require("node:crypto").randomUUID();
  let tail = "";
  let skip = false;
  const consume = chunk => {
    const parts = chunk.split("\n");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const end = i < parts.length - 1;
      if (!skip && tail.length + part.length <= 256 * 1024) tail += part;
      else skip = true;
      if (!end) continue;
      const line = skip ? "" : tail;
      tail = "";
      skip = false;
      if (!line.includes(id)) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame.id !== id || frame.type !== "response" || frame.command !== "get_state") continue;
      const sessionId = frame.success && frame.data?.sessionId;
      finish(typeof sessionId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(sessionId) ? sessionId : "");
      return;
    }
  };
  const finish = sessionId => {
    clearTimeout(timer);
    child.stdout.off("data", consume);
    child.stdout.resume();
    if (process.connected) process.send({ sessionId }, () => { if (process.connected) process.disconnect(); });
  };
  const timer = setTimeout(() => finish(""), 15000);
  timer.unref();
  child.stdout.setEncoding("utf8").on("data", consume);
  child.stdin.write(JSON.stringify({ type: "get_state", id }) + "\n");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cwd = opts.cwd || process.cwd();
  const defaultEnvFile = path.resolve(__dirname, "..", ".env");
  const envFile = opts.envFile || process.env.PI_REMOTE_PI_ENV_FILE || defaultEnvFile;
  const exitFile = String(process.env.PI_REMOTE_EXIT_FILE || "").trim();
  const logFile = String(opts.logFile || process.env.PI_REMOTE_HIDDEN_LOG_FILE || "").trim();

  let childEnv;
  try { childEnv = mergeEnvFile(process.env, envFile); }
  catch (error) {
    recordFailure(logFile, error.code);
    writeExitCode(exitFile, 1);
    process.exit(1);
  }
  // Explicit attach-supplied values win over stale values in .env
  for (const key of [
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "PI_REMOTE_PROJECTS",
    "PI_REMOTE_DEVICE_KEY_FILE",
    "PI_REMOTE_LAUNCHER",
    "PI_REMOTE_PID_FILE",
    "PI_REMOTE_EXIT_FILE",
    "PI_REMOTE_HIDDEN_LOG_FILE",
    "PI_REMOTE_PI_ENV_FILE",
    "PI_REMOTE_IDLE_TIMEOUT_MINUTES",
    "PI_REMOTE_ATTACH_FILE",
  ]) {
    if (process.env[key]) childEnv[key] = process.env[key];
  }
  // An env file may be shared by many sessions. Only the launcher can
  // supply the per-process association with a new-session request.
  if (process.env.PI_REMOTE_LAUNCH_ID) childEnv.PI_REMOTE_LAUNCH_ID = process.env.PI_REMOTE_LAUNCH_ID;
  else delete childEnv.PI_REMOTE_LAUNCH_ID;
  if (process.env.PI_REMOTE_PROFILE_BOUND === "1") {
    for (const key of [
      "PI_CODING_AGENT_DIR",
      "PI_CODING_AGENT_SESSION_DIR",
      "PI_REMOTE_PROJECTS",
      "PI_REMOTE_DEVICE_KEY_FILE",
      "PI_REMOTE_ATTACH_FILE",
      "PI_REMOTE_LAUNCHER",
      "PI_REMOTE_IDLE_TIMEOUT_MINUTES",
      "PI_REMOTE_PI_BIN",
    ]) {
      if (process.env[key]) childEnv[key] = process.env[key];
      else delete childEnv[key];
    }
  }
  delete childEnv.PI_REMOTE_PROFILE_BOUND;
  delete childEnv.PI_REMOTE_LAUNCH_VALUES;
  childEnv.PI_REMOTE_HIDDEN_SESSION = "1";

  const piBin = findPiBinary(spawnSync, childEnv, process.platform);
  if (!piBin) {
    recordFailure(logFile, "ENOENT");
    writeExitCode(exitFile, 127);
    process.exit(127);
  }

  const piArgs = ["--mode", "rpc"];
  if (opts.sessionPath) piArgs.push("--session", opts.sessionPath);
  if (opts.extra.length) piArgs.push(...opts.extra);

  const cmd = buildPiCommand(piBin, piArgs, process.platform, childEnv);
  if (cmd.env) Object.assign(childEnv, cmd.env);
  const probe = typeof process.send === "function";
  let child;
  try {
    child = spawn(cmd.file, cmd.args, {
      cwd,
      env: childEnv,
      stdio: ["pipe", probe ? "pipe" : "ignore", "ignore"],
      windowsHide: true,
      windowsVerbatimArguments: cmd.windowsVerbatimArguments,
    });
  } catch (err) {
    recordFailure(logFile, err?.code);
    writeExitCode(exitFile, 1);
    process.exit(1);
  }

  // The open stdin pipe keeps RPC mode alive between replies.
  if (child.stdin) child.stdin.on("error", () => {});
  if (probe && child.stdout && child.stdin) probeLaunchedRoom(child);

  let exiting = false;
  const onSignal = (code) => {
    if (exiting) return;
    exiting = true;
    killChild(child, process.platform);
    setTimeout(() => {
      writeExitCode(exitFile, code);
      process.exit(code);
    }, 500).unref();
  };
  process.on("SIGTERM", () => onSignal(143));
  process.on("SIGINT", () => onSignal(130));
  process.on("SIGHUP", () => onSignal(129));

  child.on("error", (err) => {
    recordFailure(logFile, err?.code);
    writeExitCode(exitFile, 1);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    const rc = typeof code === "number" ? code : signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 1;
    if (rc && !exiting && !signal && ![129, 130, 143].includes(rc)) recordFailure(logFile, rc);
    writeExitCode(exitFile, rc);
    if (child.stdin && !child.stdin.destroyed) try { child.stdin.end(); } catch {}
    process.exit(rc);
  });
}

if (require.main === module) main();

module.exports = { parseArgs, quoteCmdArg, buildPiCommand, mergeEnvFile };
