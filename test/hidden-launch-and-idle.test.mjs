import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const attach = require(path.join(ROOT, "deploy", "attach.cjs"));
const attachLaunch = require(path.join(ROOT, "deploy", "lib", "attach-launch.cjs"));
const runHidden = require(path.join(ROOT, "deploy", "run-pi-hidden.cjs"));
const { createJiti } = require("jiti");
const jiti = createJiti(path.join(ROOT, "package.json"), { interopDefault: true });
const bridgeSync = jiti(path.join(ROOT, "extension", "src", "bridge-sync.ts"));
const bridgeCommands = jiti(path.join(ROOT, "extension", "src", "bridge-commands.ts"));
const extIndex = jiti(path.join(ROOT, "extension", "src", "index.ts"));

function mkTmp(t, prefix = "pi-hidden-idle-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBridge(overrides = {}) {
  return {
    closing: false,
    busy: false,
    compacting: false,
    pidStopping: false,
    pidFilePath: "",
    lastReplyAt: 0,
    idleKillTimer: null,
    idleKillAt: null,
    idlePollTimer: null,
    syntheticRetryActive: false,
    pendingRetryError: null,
    nativeRetrySeen: false,
    dialogHeld: new Map(),
    tapOpenDialogs: new Map(),
    activeShell: null,
    stopped: 0,
    shutdowns: 0,
    stop() {
      this.stopped += 1;
      bridgeSync.bridgeCancelIdleKill(this);
    },
    ctx: {
      shutdown() {
        this.shutdowns += 1;
      },
    },
    forward() {},
    flushRemoteQueue() {},
    pushTaskListFromTool() {},
    pushTaskListFromEntry() {},
    pushUsage() {},
    scheduleProbe() {},
    requestSync() {},
    bumpEpoch() {},
    noteTurnStopped() {},
    beginImageAddressWait() { return false; },
    tryResolveImageAddress() {},
    emitEvent() {},
    enqueueManifest() {},
    setBusy(b) { this.busy = b; },
    ...overrides,
  };
}

function writeSettings(agentDir, settings) {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings, null, 2) + "\n", "utf8");
}

test("resolveLauncher defaults to hidden on win32, darwin, and linux while preserving explicit opt-ins", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.deepEqual(attach.resolveLauncher("", platform), { launcher: "hidden", warning: "" });
    assert.deepEqual(attach.resolveLauncher("hidden", platform), { launcher: "hidden", warning: "" });
    assert.deepEqual(attach.resolveLauncher("  HIDDEN ", platform), { launcher: "hidden", warning: "" });
  }
  assert.deepEqual(attach.resolveLauncher("console", "win32"), { launcher: "console", warning: "" });
  assert.deepEqual(attach.resolveLauncher("terminal", "darwin"), { launcher: "terminal", warning: "" });
  assert.deepEqual(attach.resolveLauncher("tmux", "darwin"), { launcher: "tmux", warning: "" });
  assert.deepEqual(attach.resolveLauncher("tmux", "linux"), { launcher: "tmux", warning: "" });

  const badWin = attach.resolveLauncher("terminal", "win32");
  assert.equal(badWin.launcher, "hidden");
  assert.match(badWin.warning, /Windows/);

  const badLinux = attach.resolveLauncher("console", "linux");
  assert.equal(badLinux.launcher, "hidden");
  assert.match(badLinux.warning, /not supported/);
});

test("buildSpawnSpec builds detached headless runner spec across win32, darwin, and linux", (t) => {
  const home = mkTmp(t);
  for (const platform of ["win32", "darwin", "linux"]) {
    const cwd = platform === "win32" ? "D:\\work\\proj" : "/srv/work/proj";
    const sessionPath = platform === "win32" ? "C:\\sess\\t_s1.jsonl" : "/home/u/.pi/sessions/t_s1.jsonl";
    const spec = attach.buildSpawnSpec({
      cwd,
      sessionPath,
      startPi: "/ignored/start-pi.sh",
      platform,
      exitHome: home,
      childEnv: {
        PI_REMOTE_RELAY: "ws://127.0.0.1:7001",
        PI_REMOTE_IDLE_TIMEOUT_MINUTES: "15",
        PI_REMOTE_PI_ENV_FILE: path.join(home, ".env"),
        EMPTY: "",
      },
    });
    assert.equal(spec.file, process.execPath);
    assert.equal(spec.hidden, true);
    assert.equal(spec.options.detached, true);
    assert.equal(spec.options.stdio, "ignore");
    assert.equal(spec.options.windowsHide, true);
    assert.equal(spec.options.cwd, cwd);
    assert.equal(spec.options.env.PI_REMOTE_HIDDEN_SESSION, "1");
    assert.equal(spec.options.env.PI_REMOTE_IDLE_TIMEOUT_MINUTES, "15");
    assert.equal(spec.options.env.EMPTY, undefined);
    assert.ok(spec.pidFile && spec.options.env.PI_REMOTE_PID_FILE === spec.pidFile);
    assert.ok(spec.exitFile && spec.options.env.PI_REMOTE_EXIT_FILE === spec.exitFile);
    assert.ok(spec.logFile && spec.options.env.PI_REMOTE_HIDDEN_LOG_FILE === spec.logFile);
    assert.equal(spec.logFile.startsWith(path.join(home, ".pi", "remote-hidden")), true);
    assert.equal(spec.args[0], path.join(ROOT, "deploy", "run-pi-hidden.cjs"));
    assert.ok(spec.args.includes("--cwd") && spec.args.includes(cwd));
    assert.ok(spec.args.includes("--session") && spec.args.includes(sessionPath));
    assert.ok(!spec.args.includes("--env-file"), "Node must not re-parse the environment file");
    assert.equal(spec.options.env.PI_REMOTE_PI_ENV_FILE, path.join(home, ".env"));
    assert.ok(spec.args.includes("--log-file") && spec.args.includes(spec.logFile));
  }
  assert.match(path.basename(attachLaunch.hiddenLogPath("../evil/name", home)), /^[^/\\]+\.log$/);
});

test("run-pi-hidden helpers: parseArgs, quoteCmdArg, buildPiCommand, mergeEnvFile", (t) => {
  const dir = mkTmp(t);
  const parsed = runHidden.parseArgs([
    "--cwd", "/work/a",
    "--session=/s/x.jsonl",
    "--env-file", "/e/.env",
    "--log-file=/l/out.log",
    "--",
    "--flag", "val",
  ]);
  assert.deepEqual(parsed, {
    cwd: "/work/a",
    sessionPath: "/s/x.jsonl",
    envFile: "/e/.env",
    logFile: "/l/out.log",
    extra: ["--flag", "val"],
  });

  assert.equal(runHidden.quoteCmdArg("plain"), "plain");
  assert.equal(runHidden.quoteCmdArg(""), '""');
  assert.equal(runHidden.quoteCmdArg("a b c"), '"a b c"');
  assert.equal(runHidden.quoteCmdArg("a&b"), '"a&b"');
  assert.throws(() => runHidden.quoteCmdArg('a b "c"'), /quote/);
  assert.throws(() => runHidden.quoteCmdArg("50%"), /environment variable/);
  assert.throws(() => runHidden.quoteCmdArg("a %PATH% b"), /environment variable/);
  assert.throws(() => runHidden.quoteCmdArg("a\nb"), /newline/);

  const winCmd = runHidden.buildPiCommand(
    "C:\\Users\\me\\AppData\\Roaming\\npm\\pi.cmd",
    ["--mode", "rpc", "--session", "C:\\my work\\s1.jsonl"],
    "win32",
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  );
  assert.equal(winCmd.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(winCmd.windowsVerbatimArguments, true);
  assert.deepEqual(winCmd.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.match(winCmd.args[4], /^"C:\\Users\\me\\AppData\\Roaming\\npm\\pi\.cmd --mode rpc --session "C:\\my work\\s1\.jsonl""$/);

  const winPct = runHidden.buildPiCommand(
    "C:\\Users\\me\\AppData\\Roaming\\npm\\pi.cmd",
    ["--mode", "rpc", "--session", "C:\\50%\\s1.jsonl"],
    "win32",
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
  );
  assert.deepEqual(winPct.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.equal(winPct.args[4].includes("50%"), false);
  assert.ok(winPct.args[4].includes('"%PI_REMOTE_HIDDEN_ARG_4%"'));
  assert.equal(winPct.env.PI_REMOTE_HIDDEN_ARG_4, "C:\\50%\\s1.jsonl");
  assert.throws(() => runHidden.buildPiCommand("C:\\pi.cmd", ["--session", "bad\nline"], "win32", {}), /newline/);
  assert.throws(() => runHidden.buildPiCommand("C:\\pi.cmd", ["--session", 'bad"quote'], "win32", {}), /quote/);
  assert.throws(() => runHidden.buildPiCommand("C:\\pi.cmd", ["--session", 'C:\\50%" & calc & "\\s1.jsonl'], "win32", {}), /quote/);
  assert.throws(() => runHidden.buildPiCommand("C:\\pi.cmd", ["--session", "C:\\50%\r\ncalc\\s1.jsonl"], "win32", {}), /newline/);
  assert.throws(() => runHidden.buildPiCommand("C:\\pi.cmd", ["--mode", "rpc"], "win32", { ComSpec: "cmd.exe\r\ncalc" }), /ComSpec/);

  const winExe = runHidden.buildPiCommand("C:\\bin\\pi.exe", ["--mode", "rpc"], "win32", {});
  assert.equal(winExe.file, "C:\\bin\\pi.exe");
  assert.equal(winExe.windowsVerbatimArguments, false);

  const posix = runHidden.buildPiCommand("/opt/homebrew/bin/pi", ["--mode", "rpc"], "darwin", {});
  assert.equal(posix.file, "/opt/homebrew/bin/pi");
  assert.equal(posix.windowsVerbatimArguments, false);

  const envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, "PI_REMOTE_RELAY=ws://file:7001\nEMPTY_KEY=\n", "utf8");
  const merged = runHidden.mergeEnvFile({ PI_REMOTE_RELAY: "ws://proc:7001", EMPTY_KEY: "keep" }, envFile);
  assert.equal(merged.PI_REMOTE_RELAY, "ws://file:7001");
  assert.equal(merged.EMPTY_KEY, "keep");
});

test("AttachController hidden claim liveness, spawn error surfacing, and piRemote settings live updates", async (t) => {
  const dir = mkTmp(t);
  const agentDir = path.join(dir, "agent");
  const app = path.join(dir, "app");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(app, { recursive: true });

  const frames = [];
  const children = [];
  const ctl = new attach.AttachController({
    platform: "darwin",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-h1",
    projects: [app],
    agentDir,
    attachFile: path.join(dir, "remote-attach.json"),
    startPi: path.join(dir, "missing-start-pi.sh"), // hidden launcher must NOT require start-pi.sh
    exitHome: dir,
    existsDir: () => true,
    status: false,
    exit: () => {},
    writeOut: () => {},
    launchWaitMs: 2000,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      children.push(child);
      return child;
    },
  });
  ctl.ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() {} };
  assert.equal(ctl.launcher, "hidden");

  // Default get_settings exposes piRemote defaults without needing an active session
  await ctl.onGetSettings({ id: "gs1", command: "get_settings" });
  const gs1 = frames.find((f) => f.id === "gs1");
  assert.equal(gs1.ok, true);
  assert.deepEqual(gs1.data.settings.piRemote, { idleTimeoutMinutes: 0, launcher: "hidden" });

  // piRemote-only settings_set returns restartRequired:false and updates this.launcher live
  await ctl.onSettingsSet({
    id: "ss1",
    command: "settings_set",
    args: { settings: { piRemote: { idleTimeoutMinutes: 12, launcher: "tmux" } } },
  });
  const ss1 = frames.find((f) => f.id === "ss1");
  assert.equal(ss1.ok, true);
  assert.equal(ss1.data.restartRequired, false);
  assert.equal(ctl.launcher, "tmux");

  // Switch back to hidden so spawnPlanned uses the hidden launcher without start-pi.sh
  await ctl.onSettingsSet({
    id: "ss2",
    command: "settings_set",
    args: { settings: { piRemote: { launcher: "hidden" } } },
  });
  assert.equal(ctl.launcher, "hidden");

  await ctl.onGetSettings({ id: "gs2", command: "get_settings" });
  assert.deepEqual(frames.find((f) => f.id === "gs2").data.settings.piRemote, { idleTimeoutMinutes: 12, launcher: "hidden" });

  // Hidden launch failure reads last log line and clears claim
  const pendingFail = ctl.onHarness({ id: "h-fail", command: "harness_start", args: { cwd: app } });
  for (let i = 0; i < 20 && children.length === 0; i++) await new Promise((r) => setImmediate(r));
  const claimKey = attach.normalizeDir(app, "darwin");
  const claim = ctl.spawnedByCwd.get(claimKey);
  assert.ok(claim && claim.hidden === true && claim.logFile && claim.exitFile && claim.pidFile);
  fs.mkdirSync(path.dirname(claim.logFile), { recursive: true });
  fs.writeFileSync(claim.logFile, "boot line\n[error] pi not found\n", "utf8");
  children[0].emit("exit", 127);
  await pendingFail;
  const hFail = frames.find((f) => f.id === "h-fail");
  assert.deepEqual([hFail.ok, hFail.code], [false, "spawn_failed"]);
  assert.match(hFail.error, /pi exited \(code 127\): \[error\] pi not found/);
  assert.equal(ctl.spawnedByCwd.size, 0);

  // claimAlive checks grace period, live pidFile, dead pidFile, and exitFile
  const exitFile = attach.exitCodePath("h-alive-test", dir);
  const pidFile = attach.pidFilePath("h-alive-test", dir);
  assert.equal(ctl.claimAlive({ hidden: true, at: Date.now(), pidFile, exitFile }), true, "grace window before pidFile exists");
  assert.equal(ctl.claimAlive({ hidden: true, at: Date.now() - 20_000, pidFile, exitFile }), false, "expired grace window with no pidFile");
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, ppid: process.ppid, startedAt: Date.now(), cwd: app }) + "\n");
  assert.equal(ctl.claimAlive({ hidden: true, at: Date.now() - 20_000, pidFile, exitFile }), true, "live pidFile keeps claim alive");
  fs.writeFileSync(pidFile, JSON.stringify({ pid: 999999, ppid: 1, startedAt: Date.now(), cwd: app }) + "\n");
  assert.equal(ctl.claimAlive({ hidden: true, at: Date.now(), pidFile, exitFile }), false, "dead pid invalidates claim");
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, ppid: process.ppid, startedAt: Date.now(), cwd: app }) + "\n");
  attach.writeExitCodePath(exitFile, 0);
  assert.equal(ctl.claimAlive({ hidden: true, at: Date.now(), pidFile, exitFile }), false, "exitFile invalidates claim even if pid is reused");

  // Env override takes precedence over settings.json in get_settings
  ctl.env = { PI_REMOTE_IDLE_TIMEOUT_MINUTES: "0" };
  await ctl.onGetSettings({ id: "gs3", command: "get_settings" });
  assert.equal(frames.find((f) => f.id === "gs3").data.settings.piRemote.idleTimeoutMinutes, 0);
});

test("extension idle auto-kill: scoping, scheduling, blockers, cancellation, settings_set, and clean shutdown", async (t) => {
  const dir = mkTmp(t);
  const agentDir = path.join(dir, "agent");
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_REMOTE_HIDDEN_SESSION: "1" };

  // Non-managed interactive session never schedules idle kill
  const interactive = makeFakeBridge({ lastReplyAt: Date.now() });
  assert.equal(bridgeSync.isIdleKillManaged(interactive, {}), false);
  assert.equal(bridgeSync.bridgeScheduleIdleKill(interactive, { env: { PI_CODING_AGENT_DIR: agentDir }, home: dir }), null);
  assert.equal(interactive.idleKillAt, null);

  // No default timer, including for managed hidden processes.
  const bridge = makeFakeBridge({ lastReplyAt: 1_000_000 });
  assert.equal(bridgeSync.isIdleKillManaged(bridge, env), true);
  assert.equal(bridgeSync.isIdleKillManaged(makeFakeBridge({ pidFilePath: "/tmp/p.pid" }), {}), true);
  assert.equal(bridgeSync.isIdleKillManaged(makeFakeBridge(), { PI_REMOTE_IDLE_AUTO_KILL: "1" }), true);

  assert.equal(bridgeSync.effectivePiRemoteSettings(env, dir).idleTimeoutMinutes, 0);
  assert.equal(bridgeSync.bridgeScheduleIdleKill(bridge, { env, home: dir, now: 1_000_000 }), null);
  assert.equal(bridge.idleKillTimer == null, true);
  assert.equal(bridge.idleKillAt, null);

  // Preserve an explicit choice in an existing profile.
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 30 } });
  const target = bridgeSync.bridgeScheduleIdleKill(bridge, { env, home: dir, now: 1_000_000 });
  assert.equal(target, 1_000_000 + 30 * 60_000);
  assert.equal(bridge.idleKillAt, target);
  bridgeSync.bridgeCancelIdleKill(bridge);
  assert.equal(bridge.idleKillAt, null);

  // Timeout 0 disables auto-kill
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 0 } });
  assert.equal(bridgeSync.bridgeScheduleIdleKill(bridge, { env, home: dir, now: 1_000_000 }), null);

  // Blockers prevent arming
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 1 } });
  for (const blocker of [
    { busy: true },
    { compacting: true },
    { syntheticRetryActive: true },
    { pendingRetryError: "503" },
    { dialogHeld: new Map([["d1", {}]]) },
    { tapOpenDialogs: new Map([["d2", {}]]) },
    { activeShell: { closed: false } },
  ]) {
    const b = makeFakeBridge({ lastReplyAt: Date.now(), ...blocker });
    assert.equal(bridgeSync.bridgeScheduleIdleKill(b, { env, home: dir }), null, `blocker must skip arming: ${Object.keys(blocker)[0]}`);
  }

  // Re-reads settings.json right before killing: changing timeout to 0 cancels shutdown
  const saved = [];
  const cancelBridge = makeFakeBridge({
    lastReplyAt: Date.now() - 120_000,
    stop() { saved.push("stop"); },
  });
  bridgeSync.bridgeScheduleIdleKill(cancelBridge, {
    env,
    home: dir,
    minDelayMs: 25,
    exit: () => saved.push("exit"),
    exitDelayMs: 0,
  });
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 0 } });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(saved, [], "external disable before timer fires must abort shutdown");
  assert.equal(cancelBridge.idleKillAt, null);

  // Fires clean shutdown when still overdue and unblocked
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 1 } });
  const events = [];
  const dueBridge = makeFakeBridge({
    lastReplyAt: Date.now() - 120_000,
    stop() { events.push("stop"); bridgeSync.bridgeCancelIdleKill(this); },
    ctx: { shutdown() { events.push("shutdown"); } },
  });
  const exited = Promise.withResolvers();
  bridgeSync.bridgeScheduleIdleKill(dueBridge, {
    env,
    home: dir,
    minDelayMs: 20,
    exit(code) { events.push(`exit:${code}`); exited.resolve(); },
    exitDelayMs: 10,
  });
  // Shutdown schedules exit in a second timer. Asserting after a fixed
  // sleep can run between those two callbacks on a busy machine.
  const guard = setTimeout(() => exited.reject(new Error("Idle shutdown did not exit")), 2000);
  try { await exited.promise; } finally { clearTimeout(guard); }
  assert.equal(dueBridge.pidStopping, true);
  assert.deepEqual(events, ["stop", "shutdown", "exit:0"]);

  // bridgeCmdGetSettings / bridgeCmdSettingsSet integration
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevHidden = process.env.PI_REMOTE_HIDDEN_SESSION;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_REMOTE_HIDDEN_SESSION = "1";
  try {
    const cmdBridge = makeFakeBridge({
      pi: { getSettings: () => ({ steeringMode: "all", apiKey: "secret-val" }) },
      lastReplyAt: Date.now(),
    });
    const resSet = bridgeCommands.bridgeCmdSettingsSet(cmdBridge, {
      settings: { piRemote: { idleTimeoutMinutes: 20, launcher: "hidden" } },
    });
    assert.equal(resSet.ok, true);
    assert.equal(resSet.restartRequired, false);
    assert.ok(cmdBridge.idleKillAt > Date.now(), "settings_set reschedules idleKillAt immediately");
    const resGet = bridgeCommands.bridgeCmdGetSettings(cmdBridge);
    assert.equal(resGet.settings.steeringMode, "all");
    assert.equal(resGet.settings.piRemote.idleTimeoutMinutes, 20);
    assert.equal(resGet.settings.piRemote.launcher, "hidden");
    assert.equal(resGet.settings.piRemote.managed, true);
    assert.equal(resGet.settings.piRemote.idleKillAt, cmdBridge.idleKillAt);
    bridgeSync.bridgeCancelIdleKill(cmdBridge);

    // Mixed pi-native + piRemote patch still returns restartRequired:true
    const resMixed = bridgeCommands.bridgeCmdSettingsSet(cmdBridge, {
      settings: { steeringMode: "one-at-a-time", piRemote: { idleTimeoutMinutes: 25 } },
    });
    assert.equal(resMixed.restartRequired, true);
    bridgeSync.bridgeCancelIdleKill(cmdBridge);
  } finally {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevHidden === undefined) delete process.env.PI_REMOTE_HIDDEN_SESSION; else process.env.PI_REMOTE_HIDDEN_SESSION = prevHidden;
  }
});

test("extension index wiring: agent_settled clears busy before scheduling idle kill, and input cancels it", (t) => {
  const dir = mkTmp(t);
  const agentDir = path.join(dir, "agent");
  writeSettings(agentDir, { piRemote: { idleTimeoutMinutes: 15 } });
  const savedEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_REMOTE_HIDDEN_SESSION: process.env.PI_REMOTE_HIDDEN_SESSION,
    PI_REMOTE_RELAY: process.env.PI_REMOTE_RELAY,
    PI_REMOTE_TOKEN: process.env.PI_REMOTE_TOKEN,
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_REMOTE_HIDDEN_SESSION = "1";
  process.env.PI_REMOTE_RELAY = "ws://127.0.0.1:9";
  process.env.PI_REMOTE_TOKEN = "tok";
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const handlers = new Map();
  let capturedBridge = null;
  const pi = {
    registerCommand() {},
    registerTool() {},
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
  };
  extIndex.default(pi);
  const emit = (name, event = {}) => {
    for (const fn of handlers.get(name) || []) fn(event, null);
  };
  // Grab the live Bridge instance by spying on a harmless event handler via input/agent_start -> use global?
  // Instead, intercept via bridge-sync? No, verify behavior indirectly through get_settings or just wrap prototype:
  // Wait: verify via Bridge.prototype.setBusy capture!
  const BridgeCtor = jiti(path.join(ROOT, "extension", "src", "bridge.ts")).Bridge;
  const origSetBusy = BridgeCtor.prototype.setBusy;
  BridgeCtor.prototype.setBusy = function (b) {
    capturedBridge = this;
    return origSetBusy.call(this, b);
  };
  t.after(() => { BridgeCtor.prototype.setBusy = origSetBusy; });

  emit("agent_start", { type: "agent_start" });
  assert.ok(capturedBridge, "agent_start handler reached Bridge");
  assert.equal(capturedBridge.busy, true);

  emit("agent_settled", { type: "agent_settled" });
  assert.equal(capturedBridge.busy, false);
  assert.ok(capturedBridge.idleKillAt > Date.now(), "agent_settled must schedule idleKillAt right after clearing busy");

  emit("input", { text: "hello" });
  assert.equal(capturedBridge.idleKillAt, null, "input must cancel pending idle kill timer");
  assert.equal(capturedBridge.idleKillTimer, null);
});

test("explicit profile binds launched Pi and settings even if the caller inherited another profile", (t) => {
  const home = mkTmp(t);
  const old = path.join(home, "other");
  const active = path.join(home, "current");
  writeSettings(active, { piRemote: { launcher: "tmux" } });
  const controller = new attach.AttachController({
    agentDir: active,
    env: { PI_CODING_AGENT_DIR: old },
    childEnv: { PI_CODING_AGENT_DIR: old, PI_REMOTE_DEVICE_ID: "kept" },
    platform: "linux", status: false,
  });
  assert.equal(controller.configAgentDir(), active);
  assert.equal(controller.launcher, "tmux");
  assert.equal(controller.childEnv.PI_CODING_AGENT_DIR, active);
  assert.equal(controller.childEnv.PI_REMOTE_DEVICE_ID, "kept");
});

test("implicit process environment selects the launcher at startup and on refresh", (t) => {
  const home = mkTmp(t);
  const prior = process.env.PI_REMOTE_LAUNCHER;
  process.env.PI_REMOTE_LAUNCHER = "hidden";
  t.after(() => {
    if (prior == null) delete process.env.PI_REMOTE_LAUNCHER;
    else process.env.PI_REMOTE_LAUNCHER = prior;
  });
  writeSettings(home, { piRemote: { launcher: "tmux" } });
  const controller = new attach.AttachController({ agentDir: home, platform: "linux", status: false });
  assert.equal(controller.launcher, "hidden");
  controller.refreshLauncher({ launcher: "tmux" });
  assert.equal(controller.launcher, "hidden");
});

test("a slow hidden start stays owned across the reply deadline and roster churn", async (t) => {
  const dir = mkTmp(t);
  const frames = [];
  const children = [];
  const ctl = new attach.AttachController({
    deviceId: "local", platform: process.platform, projects: [dir], agentDir: dir,
    exitHome: dir, env: { HOME: dir }, launcher: "hidden", launchWaitMs: 15000,
    status: false, writeOut: () => {},
    spawnImpl: (_file, _args, options) => {
      const child = Object.assign(new EventEmitter(), { pid: process.pid, options, unref() {} });
      children.push(child);
      return child;
    },
  });
  ctl.ws = { readyState: 1, send: payload => frames.push(JSON.parse(payload)) };
  ctl.trackLaunch = true;
  const begin = ctl.onHarness({ id: "first", args: { cwd: dir }, timeoutMs: 100 });
  await new Promise(resolve => setImmediate(resolve));
  const launchId = children[0].options.env.PI_REMOTE_LAUNCH_ID;
  assert.match(launchId, /^[a-f0-9]{32}$/);
  const sibling = { cwd: dir, id: "other", online: true, deviceId: "local" };
  ctl.observeRooms([sibling]);
  await begin;
  assert.equal(frames[0].ok, true);
  assert.equal(frames[0].data.launchId, launchId);
  assert.equal(frames[0].roomId, undefined);
  const claim = [...ctl.spawnedByCwd.values()][0];
  assert.equal(claim.roomId, null);
  ctl.observeRooms([sibling, { ...sibling, id: "mine", launchId }]);
  assert.equal(claim.roomId, "mine");
  ctl.observeRooms([]);
  claim.at -= 4 * 3600000;
  await ctl.onHarness({ id: "again", args: { cwd: dir } });
  assert.equal(frames.at(-1).data.status, "already_running");
  assert.equal(children.length, 1);
  children[0].emit("exit", 0);
  assert.deepEqual([ctl.launchWaiters.size, ctl.claimGraces.size, ctl.spawnedByCwd.size], [0, 0, 0]);
});

test("synchronous spawn failures, early exits and replaced claims are isolated", async (t) => {
  const dir = mkTmp(t);
  const children = [];
  const ctl = new attach.AttachController({
    deviceId: "local", projects: [dir], agentDir: dir, env: {}, platform: process.platform,
    status: false, writeOut: () => {}, launcher: "hidden",
    spawnImpl: () => { throw new Error("process limit"); },
  });
  const launch = () => ctl.launch({ cwd: dir, source: "remote" });
  assert.equal((await launch()).code, "spawn_failed");
  assert.equal(ctl.launchWaiters.size, 0);
  ctl.spawnImpl = () => {
    const child = new EventEmitter();
    children.push(child);
    return child;
  };
  const first = launch();
  await new Promise(resolve => setImmediate(resolve));
  children[0].emit("exit", 0);
  assert.equal((await first).code, "spawn_failed");
  const second = launch();
  await new Promise(resolve => setImmediate(resolve));
  ctl.observeRooms([{ id: "fresh", cwd: dir, online: true, deviceId: "local" }]);
  await second;
  ctl.observeRooms([]);
  const third = launch();
  await new Promise(resolve => setImmediate(resolve));
  children[1].emit("exit", 1);
  assert.equal(ctl.spawnedByCwd.size, 1);
  children[2].emit("exit", null, "SIGTERM");
  assert.equal((await third).code, "spawn_failed");
  assert.equal(ctl.spawnedByCwd.size, 0);
});

test("hidden launch failure replies never quote Pi output", async (t) => {
  const dir = mkTmp(t);
  const child = new EventEmitter();
  const ctl = new attach.AttachController({ platform: process.platform, env: {}, agentDir: dir, projects: [dir],
    exitHome: dir, launcher: "hidden", spawnImpl: () => child, status: false, writeOut: () => {} });
  const ready = ctl.launch({ cwd: dir, source: "remote" });
  await new Promise(resolve => setImmediate(resolve));
  const { logFile } = [...ctl.spawnedByCwd.values()][0];
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, "private example from terminal output");
  child.emit("exit", 1);
  const result = await ready;
  assert.equal(result.code, "spawn_failed");
  assert.doesNotMatch(result.error, /private example/);
});
