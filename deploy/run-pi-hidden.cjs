#!/usr/bin/env node
/**
 * Hidden headless background runner for pi sessions (Windows / macOS / Linux).
 *
 * Launches `pi --mode rpc` without opening any visible terminal or console window,
 * keeping stdin open as an anonymous pipe so pi stays alive until explicitly stopped,
 * restarted, or closed by the idle auto-kill timer.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { parseEnv } = require("./lib/attach-env.cjs");
const { findPiBinary } = require("./lib/attach-sysops.cjs");

const MAX_LOG_BYTES = 2 * 1024 * 1024;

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

function openLogFd(file) {
  if (!file) return { fd: fs.openSync(os.devNull || (process.platform === "win32" ? "NUL" : "/dev/null"), "a"), close: true };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_LOG_BYTES) fs.truncateSync(file, 0);
    } catch {}
    return { fd: fs.openSync(file, "a", 0o600), close: true };
  } catch {
    return { fd: fs.openSync(os.devNull || (process.platform === "win32" ? "NUL" : "/dev/null"), "a"), close: true };
  }
}

function appendLog(file, line) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
}

function quoteCmdArg(value) {
  const s = String(value);
  if (!s) return '""';
  if (/[\s"&|<>^()]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function mergeEnvFile(baseEnv, envFile) {
  const merged = { ...baseEnv };
  if (!envFile || !fs.existsSync(envFile)) return merged;
  try {
    const parsed = parseEnv(fs.readFileSync(envFile, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v !== "") merged[k] = v;
    }
  } catch {}
  return merged;
}

function buildPiCommand(piBin, piArgs, platform = process.platform, env = process.env) {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(piBin)) {
    const comspec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const line = [piBin, ...piArgs].map(quoteCmdArg).join(" ");
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${line}"`],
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

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cwd = opts.cwd || process.cwd();
  const defaultEnvFile = path.resolve(__dirname, "..", ".env");
  const envFile = opts.envFile || process.env.PI_REMOTE_PI_ENV_FILE || defaultEnvFile;
  const exitFile = String(process.env.PI_REMOTE_EXIT_FILE || "").trim();
  const logFile = String(opts.logFile || process.env.PI_REMOTE_HIDDEN_LOG_FILE || "").trim();

  const childEnv = mergeEnvFile(process.env, envFile);
  // Explicit attach-supplied values win over stale values in .env
  for (const key of [
    "PI_REMOTE_PID_FILE",
    "PI_REMOTE_EXIT_FILE",
    "PI_REMOTE_HIDDEN_LOG_FILE",
    "PI_REMOTE_PI_ENV_FILE",
    "PI_REMOTE_IDLE_TIMEOUT_MINUTES",
    "PI_REMOTE_ATTACH_FILE",
  ]) {
    if (process.env[key]) childEnv[key] = process.env[key];
  }
  childEnv.PI_REMOTE_HIDDEN_SESSION = "1";

  const piBin = findPiBinary(spawnSync, childEnv, process.platform);
  if (!piBin) {
    appendLog(logFile, "[error] pi not found: install it (npm i -g) or set PI_REMOTE_PI_BIN in .env");
    writeExitCode(exitFile, 127);
    process.exit(127);
  }

  const piArgs = ["--mode", "rpc"];
  if (opts.sessionPath) piArgs.push("--session", opts.sessionPath);
  if (opts.extra.length) piArgs.push(...opts.extra);

  const cmd = buildPiCommand(piBin, piArgs, process.platform, childEnv);
  const logHandle = openLogFd(logFile);
  let child;
  try {
    child = spawn(cmd.file, cmd.args, {
      cwd,
      env: childEnv,
      stdio: ["pipe", logHandle.fd, logHandle.fd],
      windowsHide: true,
      windowsVerbatimArguments: cmd.windowsVerbatimArguments,
    });
  } catch (err) {
    if (logHandle.close) try { fs.closeSync(logHandle.fd); } catch {}
    appendLog(logFile, `[error] failed to spawn pi: ${err && err.message ? err.message : String(err)}`);
    writeExitCode(exitFile, 1);
    process.exit(1);
  }

  // Keep stdin pipe open so `pi --mode rpc` stays running until stopped or idle-killed.
  if (child.stdin) child.stdin.on("error", () => {});

  let exiting = false;
  const onSignal = (code) => {
    if (exiting) return;
    exiting = true;
    killChild(child, process.platform);
    setTimeout(() => {
      writeExitCode(exitFile, code);
      if (logHandle.close) try { fs.closeSync(logHandle.fd); } catch {}
      process.exit(code);
    }, 500).unref();
  };
  process.on("SIGTERM", () => onSignal(143));
  process.on("SIGINT", () => onSignal(130));
  process.on("SIGHUP", () => onSignal(129));

  child.on("error", (err) => {
    appendLog(logFile, `[error] pi process error: ${err && err.message ? err.message : String(err)}`);
    writeExitCode(exitFile, 1);
    if (logHandle.close) try { fs.closeSync(logHandle.fd); } catch {}
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    const rc = typeof code === "number" ? code : signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 1;
    writeExitCode(exitFile, rc);
    if (child.stdin && !child.stdin.destroyed) try { child.stdin.end(); } catch {}
    if (logHandle.close) try { fs.closeSync(logHandle.fd); } catch {}
    process.exit(rc);
  });
}

if (require.main === module) main();

module.exports = { parseArgs, quoteCmdArg, buildPiCommand, mergeEnvFile };
