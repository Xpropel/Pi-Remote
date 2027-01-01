const { authenticated } = require("./helpers/attach-v5.cjs");
// System operations (attach side): operation state machine, validation error
// codes, pi install detection, supervised self-restart, component update.
// Every external effect is injected (registry, downloads, npm, signals), so
// no test here touches the real npm / GitHub / a real pi process.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const attach = require("../deploy/attach.cjs");

// Keep the session root in a sandbox, like attach.test.js does.
const SHARED_SESSION_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sysops-session-root-"));
process.env.PI_CODING_AGENT_SESSION_DIR = SHARED_SESSION_ROOT;
process.on("exit", () => {
  try {
    fs.rmSync(SHARED_SESSION_ROOT, { recursive: true, force: true });
  } catch {}
});

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-sysops-"));
}

async function waitFor(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** Windows-platform controller with a stubbed pi detection; ops IO is injected per test. */
function makeCtl(extra = {}) {
  const dir = tmpDir();
  const frames = [];
  const exits = [];
  const ctl = new attach.AttachController({
    platform: "win32",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-ops",
    accountId: "admin",
    deviceName: "Windows",
    projects: ["D:\\work\\app"],
    attachFile: path.join(dir, "remote-attach.json"),
    maxHours: 12,
    existsDir: () => true,
    exitHome: dir,
    launchWaitMs: 0,
    spawnImpl: () => ({ unref() {}, on() {} }),
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    sessionLookup: async () => null,
    writeOut: () => {},
    exit: (code) => exits.push(code),
    status: false,
    opsDetectPi: () => ({ currentVersion: "1.3.0", installMethod: "npm-global", packageDir: null, piPath: "pi" }),
    opsDelay: () => Promise.resolve(),
    ...extra,
  });
  ctl.ws = {
    readyState: 1,
    send(payload) {
      frames.push(JSON.parse(payload));
    },
    close() {},
  };
  let sequence = 0;
  const send = async (command, args = {}) => {
    sequence += 1;
    const id = "cmd-" + sequence;
    // Async handlers (update checks) reply after handleMessage returns; wait for the frame.
    await ctl.handleMessage({ type: "command", id, command, args });
    await waitFor(() => frames.some((frame) => frame.id === id), 2000);
    return frames.find((frame) => frame.id === id);
  };
  return { ctl, frames, exits, dir, send };
}

/* ---------------- Pure decision functions ---------------- */

test("classifyPiInstallMethod: npm root match, prefix layout, shim fallback, other, unknown", () => {
  assert.equal(attach.classifyPiInstallMethod({ packageDir: null }), "unknown");
  assert.equal(
    attach.classifyPiInstallMethod({
      packageDir: "/usr/lib/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      platform: "linux",
    }),
    "npm-global",
  );
  // nvm-style prefix: npm root -g points elsewhere, but the prefix layout and
  // its own npm shim identify it as an npm global install.
  assert.equal(
    attach.classifyPiInstallMethod({
      packageDir: "/home/u/.nvm/versions/node/v22.1.0/lib/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      npmShimExists: true,
      platform: "linux",
    }),
    "npm-global",
  );
  // The strict prefix layout alone identifies an npm global install: a pi
  // installed with `npm i -g --prefix <dir>` gets no npm shim in that prefix
  // and its root need not match the PATH npm's root at all.
  assert.equal(
    attach.classifyPiInstallMethod({
      packageDir: "/home/u/.nvm/versions/node/v22.1.0/lib/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      npmShimExists: false,
      platform: "linux",
    }),
    "npm-global",
  );
  // A project-local install is a package in node_modules, but not global.
  assert.equal(
    attach.classifyPiInstallMethod({
      packageDir: "/home/u/project/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      npmShimExists: false,
      platform: "linux",
    }),
    "other",
  );
  assert.equal(
    attach.classifyPiInstallMethod({
      packageDir: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent",
      npmGlobalRoot: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules",
      platform: "win32",
    }),
    "npm-global",
  );
});

test("piInstallPlan: prefix layout carries the update prefix; the default prefix needs none", () => {
  // The sandbox layout from acceptance: pi installed with
  // `npm i -g --prefix ~/.local`, the PATH npm's global root is
  // /usr/lib/node_modules, and the prefix holds no npm shim. The plan must
  // still classify npm-global and target ~/.local, or the update would
  // install into the wrong prefix.
  assert.deepEqual(
    attach.piInstallPlan({
      packageDir: "/home/u/.local/lib/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      npmShimExists: false,
      platform: "linux",
    }),
    { installMethod: "npm-global", updatePrefix: "/home/u/.local" },
  );
  // Windows prefix layout: <prefix>/node_modules/<pkg>.
  assert.deepEqual(
    attach.piInstallPlan({
      packageDir: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent",
      npmGlobalRoot: "C:\\Program Files\\nodejs\\node_modules",
      npmShimExists: false,
      platform: "win32",
    }),
    { installMethod: "npm-global", updatePrefix: "C:\\Users\\u\\AppData\\Roaming\\npm" },
  );
  // A prefix layout that IS the PATH npm's own prefix: a plain global
  // install lands in the same place, so no --prefix is carried.
  assert.deepEqual(
    attach.piInstallPlan({
      packageDir: "/usr/lib/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      platform: "linux",
    }),
    { installMethod: "npm-global", updatePrefix: null },
  );
  // A project-local install stays "other" and carries no prefix.
  assert.deepEqual(
    attach.piInstallPlan({
      packageDir: "/home/u/project/node_modules/@earendil-works/pi-coding-agent",
      npmGlobalRoot: "/usr/lib/node_modules",
      npmShimExists: false,
      platform: "linux",
    }),
    { installMethod: "other", updatePrefix: null },
  );
  assert.deepEqual(attach.piInstallPlan({ packageDir: null }), { installMethod: "unknown", updatePrefix: null });
});

test("npmPrefixForPackageDir: strict global layouts only", () => {
  assert.equal(
    attach.npmPrefixForPackageDir("/home/u/.local/lib/node_modules/@earendil-works/pi-coding-agent", "linux"),
    "/home/u/.local",
  );
  assert.equal(
    attach.npmPrefixForPackageDir("C:\\npm-prefix\\node_modules\\@earendil-works\\pi-coding-agent", "win32"),
    "C:\\npm-prefix",
  );
  // POSIX without the lib segment is a project-local install, not a prefix.
  assert.equal(attach.npmPrefixForPackageDir("/home/u/project/node_modules/@earendil-works/pi-coding-agent", "linux"), null);
  assert.equal(attach.npmPrefixForPackageDir("/home/u/project/lib/other", "linux"), null);
  assert.equal(attach.npmPrefixForPackageDir(null, "linux"), null);
});

test("npmShimPathForPackageDir: prefix layouts only", () => {
  assert.equal(
    attach.npmShimPathForPackageDir("/home/u/.local/lib/node_modules/@earendil-works/pi-coding-agent", "linux"),
    "/home/u/.local/bin/npm",
  );
  assert.equal(
    attach.npmShimPathForPackageDir("C:\\npm-prefix\\node_modules\\@earendil-works\\pi-coding-agent", "win32"),
    "C:\\npm-prefix\\npm.cmd",
  );
  assert.equal(attach.npmShimPathForPackageDir("/home/u/project/src", "linux"), null);
  assert.equal(attach.npmShimPathForPackageDir(null, "linux"), null);
});

test("findPiPackageDir: walks up to the pi package.json and reads its version", () => {
  const dir = tmpDir();
  const packageDir = path.join(dir, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(path.join(packageDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.4.2" }));
  const found = attach.findPiPackageDir(path.join(packageDir, "dist", "cli.js"), process.platform);
  assert.equal(found.version, "1.4.2");
  assert.equal(found.packageDir, packageDir);
  assert.equal(attach.findPiPackageDir(path.join(dir, "elsewhere.txt"), process.platform), null);
});

test("parseSha256Sums + pickReleaseAsset", () => {
  const sums = attach.parseSha256Sums("ABCDEF" + "0".repeat(58) + "  Pi-Remote-device-linux-v1.zip\n" + "f".repeat(64) + " *SHA256SUMS.txt\r\nnot a sum line\n");
  assert.equal(sums.get("Pi-Remote-device-linux-v1.zip"), "abcdef" + "0".repeat(58));
  assert.equal(sums.get("SHA256SUMS.txt"), "f".repeat(64));
  const asset = attach.pickReleaseAsset(
    [
      { name: "Pi-Remote-relay-v2.0.0.zip", browser_download_url: "https://example/relay" },
      { name: "Pi-Remote-device-linux-v2.0.0.zip", browser_download_url: "https://example/linux" },
      { name: "Pi-Remote-device-macos-v2.0.0.zip" },
    ],
    /^Pi-Remote-device-linux-v.+\.zip$/,
  );
  assert.equal(asset.browser_download_url, "https://example/linux");
  assert.equal(attach.pickReleaseAsset(null, /x/), null);
});

/* ---------------- Read-only commands ---------------- */

test("get_pi_update_info: canUpdate when the registry is newer; check failure degrades to null + checkError", async () => {
  const urls = [];
  const newer = makeCtl({
    opsFetchJson: async (url) => {
      urls.push(url);
      return { version: "1.4.2" };
    },
  });
  const infoFrame = await newer.send("get_pi_update_info");
  assert.equal(infoFrame.ok, true);
  assert.equal(infoFrame.data.currentVersion, "1.3.0");
  assert.equal(infoFrame.data.latestVersion, "1.4.2");
  assert.equal(infoFrame.data.installMethod, "npm-global");
  assert.equal(infoFrame.data.canUpdate, true);
  // Attach-side availability facts ride this reply: with an active session
  // get_host_diag is answered by the extension and carries none of them.
  assert.equal(infoFrame.data.supervised, false);
  assert.equal(infoFrame.data.launchedPiCount, 0);
  assert.equal(infoFrame.data.attachVersion, "5.0.0");
  assert.match(urls[0], /registry\.npmjs\.org\/%40earendil-works%2Fpi-coding-agent\/latest/);

  const failing = makeCtl({
    opsFetchJson: async () => {
      throw new Error("network down");
    },
  });
  const failedFrame = await failing.send("get_pi_update_info");
  assert.equal(failedFrame.data.latestVersion, null);
  assert.equal(failedFrame.data.canUpdate, false);
  assert.match(failedFrame.data.checkError, /network down/);

  const current = makeCtl({ opsFetchJson: async () => ({ version: "1.3.0" }) });
  const currentFrame = await current.send("get_pi_update_info");
  assert.equal(currentFrame.data.canUpdate, false);
});

test("get_pi_update_info: a prefix-layout install reports its update prefix and can update", async () => {
  const prefixed = makeCtl({
    opsDetectPi: () => ({
      currentVersion: "1.3.0",
      installMethod: "npm-global",
      updatePrefix: "/home/u/.local",
      packageDir: "/home/u/.local/lib/node_modules/@earendil-works/pi-coding-agent",
      piPath: "pi",
    }),
    opsFetchJson: async () => ({ version: "1.4.2" }),
  });
  const frame = await prefixed.send("get_pi_update_info");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.installMethod, "npm-global");
  assert.equal(frame.data.updatePrefix, "/home/u/.local");
  assert.equal(frame.data.canUpdate, true);
});

test("get_operation_status: replies with the attach-held operation status object", async () => {
  const { ctl, send } = makeCtl();
  const idle = await send("get_operation_status");
  assert.equal(idle.ok, true);
  assert.deepEqual(idle.data.operationStatus, ctl.operationStatus);
  assert.equal(idle.data.operationStatus.state, "idle");

  ctl.operationStatus = { state: "running", kind: "update_pi", phase: "installing", startedAt: 42, finishedAt: null, detail: null, error: null };
  const running = await send("get_operation_status");
  assert.equal(running.data.operationStatus.state, "running");
  assert.equal(running.data.operationStatus.kind, "update_pi");
  assert.equal(running.data.operationStatus.phase, "installing");
});

test("get_host_diag: attach reply carries install method, supervision, operation status, launched count", async () => {
  const { ctl, send } = makeCtl();
  const frame = await send("get_host_diag");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.piVersion, "1.3.0");
  assert.equal(frame.data.piInstallMethod, "npm-global");
  assert.equal(frame.data.supervised, false);
  assert.equal(frame.data.operationStatus.state, "idle");
  assert.equal(frame.data.launchedPiCount, 0);
  assert.equal(frame.data.attach.version, "5.0.0");
  assert.ok(ctl.registerFrame().device.features.includes("device.ops"), "register frame advertises device.ops");
});

/* ---------------- Validation error paths ---------------- */

test("harness_restart with an empty launch ledger replies no_launched_pi", async () => {
  const { send } = makeCtl();
  const frame = await send("harness_restart");
  assert.equal(frame.ok, false);
  assert.equal(frame.code, "no_launched_pi");
});

test("update_pi validation: unsupported_install_method / update_check_failed / already_latest, installer never runs", async () => {
  let installs = 0;
  const opsRunCommand = async () => {
    installs += 1;
    return { code: 0, stdoutTail: "", stderrTail: "" };
  };
  const other = makeCtl({
    opsRunCommand,
    opsDetectPi: () => ({ currentVersion: "1.3.0", installMethod: "other", packageDir: null, piPath: "pi" }),
    opsFetchJson: async () => ({ version: "1.4.2" }),
  });
  const otherFrame = await other.send("update_pi");
  assert.equal(otherFrame.code, "unsupported_install_method");

  const unchecked = makeCtl({
    opsRunCommand,
    opsFetchJson: async () => {
      throw new Error("offline");
    },
  });
  const uncheckedFrame = await unchecked.send("update_pi");
  assert.equal(uncheckedFrame.code, "update_check_failed");

  const latest = makeCtl({ opsRunCommand, opsFetchJson: async () => ({ version: "1.3.0" }) });
  const latestFrame = await latest.send("update_pi");
  assert.equal(latestFrame.code, "already_latest");
  assert.equal(installs, 0);
});

test("a second mutating operation while one is running replies operation_in_progress", async () => {
  const { ctl, send } = makeCtl({
    supervised: true,
    // The self-restart exit waits on this delay; leaving it pending keeps the operation "running".
    opsDelay: () => new Promise(() => {}),
  });
  const accepted = await send("restart_host");
  assert.equal(accepted.ok, true);
  assert.equal(accepted.data.accepted, true);
  assert.ok(accepted.data.operationId);
  assert.equal(ctl.operationStatus.state, "running");
  const blocked = await send("harness_restart");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "operation_in_progress");
  const blockedUpdate = await send("update_pi");
  assert.equal(blockedUpdate.code, "operation_in_progress");
});

/* ---------------- update_pi ---------------- */

test("update_pi: fixed npm command, restart phase, verify against the registry version", async () => {
  let installedVersion = "1.3.0";
  const commands = [];
  const { ctl, send } = makeCtl({
    opsDetectPi: () => ({ currentVersion: installedVersion, installMethod: "npm-global", packageDir: null, piPath: "pi" }),
    opsFetchJson: async () => ({ version: "1.4.2" }),
    opsRunCommand: async (file, args) => {
      commands.push([file, ...args]);
      installedVersion = "1.4.2";
      return { code: 0, stdoutTail: "", stderrTail: "" };
    },
  });
  const frame = await send("update_pi");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.accepted, true);
  await waitFor(() => ctl.operationStatus.state !== "running");
  // Windows runs npm through cmd.exe (the npm shim is a .cmd); the argv after
  // the wrapper is exactly the fixed install command, nothing request-derived.
  assert.deepEqual(commands, [["cmd.exe", "/c", "npm", "install", "-g", "@earendil-works/pi-coding-agent@1.4.2"]]);
  assert.equal(ctl.operationStatus.state, "succeeded");
  assert.match(ctl.operationStatus.detail, /1\.4\.2/);
});

test("update_pi: a probed update prefix is targeted with --prefix, the rest stays the fixed command", async () => {
  let installedVersion = "1.3.0";
  const commands = [];
  const { ctl, send } = makeCtl({
    opsDetectPi: () => ({
      currentVersion: installedVersion,
      installMethod: "npm-global",
      updatePrefix: "/home/u/.local",
      packageDir: "/home/u/.local/lib/node_modules/@earendil-works/pi-coding-agent",
      piPath: "pi",
    }),
    opsFetchJson: async () => ({ version: "1.4.2" }),
    opsRunCommand: async (file, args) => {
      commands.push([file, ...args]);
      installedVersion = "1.4.2";
      return { code: 0, stdoutTail: "", stderrTail: "" };
    },
  });
  const frame = await send("update_pi");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.accepted, true);
  await waitFor(() => ctl.operationStatus.state !== "running");
  // Only the --prefix pair is added (from the file-system-probed detection
  // result). Both tests pin the version returned by the registry.
  assert.deepEqual(commands, [
    ["cmd.exe", "/c", "npm", "install", "-g", "--prefix", "/home/u/.local", "@earendil-works/pi-coding-agent@1.4.2"],
  ]);
  // The verifying phase re-detects on disk and confirms the new version.
  assert.equal(ctl.operationStatus.state, "succeeded");
  assert.match(ctl.operationStatus.detail, /1\.4\.2/);
});

test("update_pi: a failed install leaves pi untouched and does not restart anything", async () => {
  let restarts = 0;
  const { ctl, send } = makeCtl({
    opsFetchJson: async () => ({ version: "1.4.2" }),
    opsRunCommand: async () => ({ code: 1, stdoutTail: "", stderrTail: "npm ERR! boom" }),
  });
  ctl.restartAllLaunchedPi = async () => {
    restarts += 1;
    return { restarted: 0, failed: [] };
  };
  const frame = await send("update_pi");
  assert.equal(frame.data.accepted, true);
  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "failed");
  assert.match(ctl.operationStatus.error, /Pi installation failed/);
  assert.doesNotMatch(ctl.operationStatus.error, /boom/);
  assert.equal(restarts, 0);
});

/* ---------------- restart_host + pending marker ---------------- */

test("restart_host: unsupervised replies not_supervised; supervised exits 75 with a pending marker", async () => {
  const plain = makeCtl();
  const plainFrame = await plain.send("restart_host");
  assert.equal(plainFrame.ok, false);
  assert.equal(plainFrame.code, "not_supervised");
  assert.deepEqual(plain.exits, []);

  const supervised = makeCtl({ supervised: true });
  const frame = await supervised.send("restart_host");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.accepted, true);
  await waitFor(() => supervised.exits.length > 0);
  assert.deepEqual(supervised.exits, [75]);
  const marker = JSON.parse(fs.readFileSync(path.join(supervised.dir, "operation-pending.json"), "utf8"));
  assert.equal(marker.kind, "restart_host");
  assert.equal(typeof marker.startedAt, "number");
});

test("boot completes a restart_host pending marker into a succeeded status and deletes it", async () => {
  const first = makeCtl({ supervised: true });
  await first.send("restart_host");
  await waitFor(() => first.exits.length > 0);
  assert.ok(fs.existsSync(path.join(first.dir, "operation-pending.json")));

  const second = makeCtl({ attachFile: path.join(first.dir, "remote-attach.json") });
  assert.equal(second.ctl.operationStatus.state, "succeeded");
  assert.equal(second.ctl.operationStatus.kind, "restart_host");
  assert.equal(fs.existsSync(path.join(first.dir, "operation-pending.json")), false);
});

/* ---------------- harness_restart ---------------- */

test("harness_restart: a window-launched pi (no tmux handle) fails per process with its room id", async () => {
  const { ctl, send } = makeCtl();
  ctl.onlineRooms = [{ id: "s9", cwd: "D:\\work\\app", online: true }];
  ctl.spawnedByCwd.set("d:\\work\\app", { at: Date.now(), roomId: "s9" });
  const frame = await send("harness_restart");
  assert.equal(frame.ok, true);
  assert.equal(frame.data.accepted, true);
  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "failed");
  assert.equal(ctl.operationStatus.result.restarted, 0);
  assert.equal(ctl.operationStatus.result.failed.length, 1);
  assert.equal(ctl.operationStatus.result.failed[0].roomId, "s9");
  assert.match(ctl.operationStatus.result.failed[0].error, /cannot signal/);
});

/**
 * Fake tmux for the restart happy path: sessions are a name -> { pids, dead }
 * map; signals land through the injected kill and flip panes dead.
 */
function fakeTmuxWorld() {
  const sessions = new Map();
  const signals = [];
  let newSessionCount = 0;
  const spawnSyncImpl = (file, args) => {
    if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4\n" };
    if (args[0] === "list-panes") {
      if (!args.includes("-t")) return { status: 1, stdout: "", stderr: "no target" };
      const name = String(args[args.indexOf("-t") + 1] || "").replace(/^=/, "").replace(/:$/, "");
      const session = sessions.get(name);
      if (!session) return { status: 1, stdout: "", stderr: "can't find session" };
      const format = String(args[args.indexOf("-F") + 1] || "");
      if (format.includes("pane_pid")) return { status: 0, stdout: session.pids.join("\n") + "\n" };
      if (format.includes("pane_dead_status")) return { status: 0, stdout: session.dead ? "1 0\n" : "0 \n" };
      return { status: 0, stdout: (session.dead ? "1" : "0") + "\n" };
    }
    if (args[0] === "kill-session") {
      const name = String(args[args.indexOf("-t") + 1] || "").replace(/^=/, "");
      sessions.delete(name);
      return { status: 0, stdout: "" };
    }
    if (args[0] === "capture-pane") return { status: 0, stdout: "" };
    return { status: 0, stdout: "" };
  };
  const spawnImpl = (file, args) => {
    const child = new EventEmitter();
    child.unref = () => {};
    if (args[0] === "new-session") {
      newSessionCount += 1;
      const name = String(args[args.indexOf("-s") + 1]);
      sessions.set(name, { pids: [5000 + newSessionCount], dead: false });
    }
    setImmediate(() => child.emit("exit", 0));
    return child;
  };
  const killProcess = (pid, signal) => {
    signals.push([pid, signal]);
    for (const session of sessions.values()) {
      if (session.pids.includes(Math.abs(pid))) session.dead = true;
    }
  };
  return { sessions, signals, spawnSyncImpl, spawnImpl, killProcess, newSessions: () => newSessionCount };
}

test("harness_restart: tmux pi is SIGTERMed, relaunched with its session, and confirmed when the room returns", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir();
  const app = path.join(dir, "app");
  fs.mkdirSync(app);
  const startPi = path.join(dir, "start-pi.sh");
  fs.writeFileSync(startPi, "exit 0\n");
  const world = fakeTmuxWorld();
  world.sessions.set("pi-old-session", { pids: [4321], dead: false });
  const frames = [];
  const ctl = new attach.AttachController({
    platform: "linux",
    launcher: "tmux",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-linux",
    projects: [app],
    attachFile: path.join(dir, "remote-attach.json"),
    startPi,
    status: false,
    exit: () => {},
    writeOut: () => {},
    spawnImpl: world.spawnImpl,
    spawnSyncImpl: world.spawnSyncImpl,
    tmuxSettleMs: 5,
    exitHome: dir,
    sessionLookup: async (id) => (id === "s1" ? { id: "s1", path: path.join(dir, "t_s1.jsonl"), cwd: app, deleted: false } : null),
    opsKillProcess: world.killProcess,
    opsStopGraceMs: 400,
    opsRoomWaitMs: 3000,
  });
  ctl.ws = {
    readyState: 1,
    send(payload) {
      frames.push(JSON.parse(payload));
    },
    close() {},
  };
  ctl.spawnedBySession.set("s1", { at: Date.now(), tmuxSession: "pi-old-session" });

  await ctl.handleMessage({ type: "command", id: "r1", command: "harness_restart", args: {} });
  const accepted = frames.find((frame) => frame.id === "r1");
  assert.equal(accepted.ok, true);
  assert.equal(accepted.data.accepted, true);

  // The old pane got SIGTERM (process-group form first), a new tmux session was launched.
  await waitFor(() => world.newSessions() >= 1);
  assert.ok(world.signals.some(([pid, signal]) => pid === -4321 && signal === "SIGTERM"));
  // The room comes back; the waiter settles and the operation lands as succeeded.
  ctl.observeRooms([{ id: "s1", cwd: app, online: true }]);
  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "succeeded");
  assert.equal(ctl.operationStatus.result.restarted, 1);
  assert.deepEqual(ctl.operationStatus.result.failed, []);
});

test("harness_restart: Windows console pi with pidFile receives .stop signal, cleans up, relaunches with new PI_REMOTE_PID_FILE, and falls back from session_not_found to cwd", async () => {
  const dir = tmpDir();
  const app = "D:\\pi-work";
  const startPi = path.join(dir, "start-pi.cmd");
  fs.writeFileSync(startPi, "@echo off\r\n");
  const pidFile = attach.pidFilePath("win-old-test", dir);
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, JSON.stringify({ pid: 24680, ppid: 1200, startedAt: Date.now(), cwd: app }) + "\n");

  let alive = true;
  const spawnedSpecs = [];
  const frames = [];
  const ctl = new attach.AttachController({
    platform: "win32",
    launcher: "console",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-win",
    projects: [app],
    attachFile: path.join(dir, "remote-attach.json"),
    exitHome: dir,
    startPi,
    existsDir: () => true,
    status: false,
    exit: () => {},
    writeOut: () => {},
    spawnImpl: (file, args, options) => {
      spawnedSpecs.push({ file, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => {
        child.emit("exit", 0);
        // New room comes online shortly after spawn
        ctl.observeRooms([{ id: "s-new", cwd: app, online: true }]);
      });
      return child;
    },
    // Simulate brand-new empty session with no .jsonl yet -> session_not_found -> cwd fallback!
    sessionLookup: async () => null,
    opsKillProcess: (pid, signal) => {
      if (pid === 24680 && signal === 0) {
        // As soon as .stop file is written, simulate pi-remote-sync exiting cleanly
        if (fs.existsSync(`${pidFile}.stop`)) {
          const req = JSON.parse(fs.readFileSync(`${pidFile}.stop`, "utf8"));
          assert.equal(req.pid, 24680);
          alive = false;
        }
        if (!alive) {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
      }
    },
    opsDelayImpl: async () => {},
    opsStopGraceMs: 1000,
    opsRoomWaitMs: 3000,
    launchWaitMs: 3000,
  });
  ctl.ws = {
    readyState: 1,
    send(payload) {
      frames.push(JSON.parse(payload));
    },
    close() {},
  };
  ctl.onlineRooms = [{ id: "s-empty", cwd: app, online: true }];
  ctl.spawnedByCwd.set(attach.normalizeDir(app, "win32"), {
    at: Date.now(),
    roomId: "s-empty",
    pidFile,
    source: "cli",
  });

  await ctl.handleMessage({ type: "command", id: "r-win", command: "harness_restart", args: {} });
  const accepted = frames.find((f) => f.id === "r-win");
  assert.equal(accepted.ok, true);
  assert.equal(accepted.data.accepted, true);

  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "succeeded");
  assert.equal(ctl.operationStatus.result.restarted, 1);
  assert.deepEqual(ctl.operationStatus.result.failed, []);
  assert.equal(fs.existsSync(pidFile), false, "old pidFile must be cleaned up");
  assert.equal(fs.existsSync(`${pidFile}.stop`), false, "stop signal file must be cleaned up");
  assert.equal(spawnedSpecs.length, 1);
  assert.equal(spawnedSpecs[0].file, "cmd.exe");
  assert.ok(spawnedSpecs[0].options?.env?.PI_REMOTE_PID_FILE, "relaunched Windows pi must receive a fresh PI_REMOTE_PID_FILE");
});

test("harness_restart: macOS Terminal pi with pidFile sends .stop + SIGTERM and escalates to SIGKILL when hung", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir();
  const app = path.join(dir, "app");
  fs.mkdirSync(app);
  const startPi = path.join(dir, "start-pi.sh");
  fs.writeFileSync(startPi, "exit 0\n");
  const pidFile = attach.pidFilePath("term-hung-test", dir);
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, JSON.stringify({ pid: 35791, ppid: 900, birth: "2468", startedAt: Date.now(), cwd: app }) + "\n");

  let alive = true;
  const signals = [];
  const frames = [];
  const ctl = new attach.AttachController({
    platform: "darwin",
    launcher: "terminal",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-mac",
    projects: [app],
    attachFile: path.join(dir, "remote-attach.json"),
    exitHome: dir,
    scriptDir: dir,
    startPi,
    status: false,
    exit: () => {},
    writeOut: () => {},
    spawnImpl: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => {
        child.emit("exit", 0);
        ctl.observeRooms([{ id: "s-mac", cwd: app, online: true }]);
      });
      return child;
    },
    sessionLookup: async () => ({ id: "s-mac", path: path.join(dir, "s-mac.jsonl"), cwd: app }),
    opsProcessIdentity: () => ({ birth: "2468", stopped: false }),
    opsKillProcess: (pid, signal) => {
      signals.push([pid, signal]);
      if (pid === 35791 && signal === "SIGKILL") alive = false;
      if (pid === 35791 && signal === 0 && !alive) {
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
    },
    opsDelayImpl: async () => {},
    opsStopGraceMs: 0,
    opsRoomWaitMs: 3000,
    launchWaitMs: 3000,
  });
  ctl.ws = {
    readyState: 1,
    send(payload) {
      frames.push(JSON.parse(payload));
    },
    close() {},
  };
  ctl.onlineRooms = [{ id: "s-mac", cwd: app, online: true }];
  ctl.spawnedBySession.set("s-mac", { at: Date.now(), pidFile, source: "remote" });

  await ctl.handleMessage({ type: "command", id: "r-mac", command: "harness_restart", args: {} });
  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "succeeded");
  assert.ok(signals.some(([pid, sig]) => pid === 35791 && sig === "SIGTERM"), "POSIX Terminal pi must receive SIGTERM");
  assert.ok(signals.some(([pid, sig]) => pid === 35791 && sig === "SIGKILL"), "hung pi must escalate to SIGKILL");
});

/* ---------------- update_components ---------------- */

const RELEASE = {
  tag_name: "v9.9.9",
  assets: [
    { name: "Pi-Remote-device-windows-v9.9.9.zip", browser_download_url: "https://example.test/device.zip" },
    { name: "SHA256SUMS.txt", browser_download_url: "https://example.test/SHA256SUMS.txt" },
  ],
};

const { kitProtocol, extension: extensionSource } = require("./helpers/device-kit.cjs");

function componentKit(t) {
  const kit = tmpDir();
  t.after(() => fs.rmSync(kit, { recursive: true, force: true }));
  fs.mkdirSync(path.join(kit, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true });
  fs.writeFileSync(path.join(kit, "deploy", "attach.cjs"), "OLD ATTACH\n");
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "OLD EXTENSION\n");
  const syncTarget = path.join(kit, "installed", "pi-remote-sync.ts");
  return { kit, syncTarget };
}

test("update_components: unsupervised replies not_supervised before anything is fetched", async () => {
  let fetches = 0;
  const { send } = makeCtl({
    opsFetchJson: async () => {
      fetches += 1;
      return RELEASE;
    },
  });
  const frame = await send("update_components");
  assert.equal(frame.ok, false);
  assert.equal(frame.code, "not_supervised");
  assert.equal(fetches, 0);
});

test("update_components: sha256 mismatch fails before the swap and touches no file", async (t) => {
  const { kit, syncTarget } = componentKit(t);
  const zipBytes = Buffer.from("fake zip bytes");
  const { ctl, exits, send } = makeCtl({
    supervised: true,
    deployRoot: kit,
    extensionSyncFile: syncTarget,
    opsFetchJson: async () => RELEASE,
    opsDownloadFile: async (url, dest) => {
      if (url.endsWith("SHA256SUMS.txt")) fs.writeFileSync(dest, "0".repeat(64) + "  Pi-Remote-device-windows-v9.9.9.zip\n");
      else fs.writeFileSync(dest, zipBytes);
    },
    opsSha256File: async (file) => sha256Hex(fs.readFileSync(file)),
    opsExtractZip: async () => {
      throw new Error("extract must not run after a checksum failure");
    },
  });
  const frame = await send("update_components");
  assert.equal(frame.data.accepted, true);
  await waitFor(() => ctl.operationStatus.state !== "running");
  assert.equal(ctl.operationStatus.state, "failed");
  assert.match(ctl.operationStatus.error, /sha256 mismatch/);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "OLD ATTACH\n");
  assert.deepEqual(exits, []);
});

test("update_components: download, verify, swap with backup, sync extension, supervised restart; next boot completes it", async (t) => {
  const { kit, syncTarget } = componentKit(t);
  const zipBytes = Buffer.from("fake zip bytes");
  const { ctl, exits, dir, send } = makeCtl({
    supervised: true,
    deployRoot: kit,
    extensionSyncFile: syncTarget,
    opsFetchJson: async () => RELEASE,
    opsDownloadFile: async (url, dest) => {
      if (url.endsWith("SHA256SUMS.txt")) fs.writeFileSync(dest, sha256Hex(zipBytes) + "  Pi-Remote-device-windows-v9.9.9.zip\n");
      else fs.writeFileSync(dest, zipBytes);
    },
    opsSha256File: async (file) => sha256Hex(fs.readFileSync(file)),
    opsExtractZip: async (zipPath, destDir) => {
      fs.mkdirSync(path.join(destDir, "deploy"), { recursive: true });
      fs.mkdirSync(path.join(destDir, "extension"), { recursive: true });
      fs.writeFileSync(path.join(destDir, "deploy", "attach.cjs"), "exports.AttachController = class NewAttach {}\n");
      kitProtocol(destDir);
    },
  });
  const frame = await send("update_components");
  assert.equal(frame.data.accepted, true);
  await waitFor(() => exits.length > 0);
  assert.deepEqual(exits, [attach.OPS_RESTART_EXIT_CODE]);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "exports.AttachController = class NewAttach {}\n");
  assert.equal(fs.readFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "utf8"), extensionSource("export default function newExtension() {}\n"));
  assert.equal(fs.readFileSync(syncTarget, "utf8"), extensionSource("export default function newExtension() {}\n"));
  const backups = fs.readdirSync(path.join(dir, "component-backup"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "component-backup", backups[0], "deploy", "attach.cjs"), "utf8"), "OLD ATTACH\n");
  const marker = JSON.parse(fs.readFileSync(path.join(dir, "operation-pending.json"), "utf8"));
  assert.equal(marker.kind, "update_components");

  // The relaunched window completes the marker: extension is in sync.
  const nextBoot = makeCtl({
    attachFile: path.join(dir, "remote-attach.json"),
    deployRoot: kit,
    extensionSyncFile: syncTarget,
  });
  // Boot completion deletes the marker but holds the status non-terminal
  // until the pi restart attempt lands the single final write.
  assert.equal(nextBoot.ctl.operationStatus.state, "running");
  assert.equal(nextBoot.ctl.operationStatus.kind, "update_components");
  assert.equal(fs.existsSync(path.join(dir, "operation-pending.json")), false);
  nextBoot.ctl.consumeComponentUpdatePiRestart();
  await waitFor(() => nextBoot.ctl.operationStatus.state === "succeeded");
  // This window's ledger is empty, and the final detail says so.
  assert.match(nextBoot.ctl.operationStatus.detail, /Device components updated/);
  assert.match(nextBoot.ctl.operationStatus.detail, /no launched Pi processes to restart/);
  assert.deepEqual(nextBoot.ctl.operationStatus.result, { restarted: 0, failed: [] });
});

test("boot completion of update_components: boot restarts launched pi onto the new extension; a pi failure stays a succeeded update", async (t) => {
  // Fresh device dir holding only a pending update_components marker, with
  // the extension already swapped and synced (the post-restart state).
  const kit = tmpDir();
  t.after(() => fs.rmSync(kit, { recursive: true, force: true }));
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true });
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "export default function newExtension() {}\n");
  const syncTarget = path.join(kit, "installed", "pi-remote-sync.ts");
  fs.mkdirSync(path.dirname(syncTarget), { recursive: true });
  fs.writeFileSync(syncTarget, "export default function newExtension() {}\n");
  const agentDir = tmpDir();
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agentDir, "operation-pending.json"), JSON.stringify({ kind: "update_components", startedAt: 1234 }));

  const bootWith = (summary) => {
    const booted = makeCtl({
      attachFile: path.join(agentDir, "remote-attach.json"),
      deployRoot: kit,
      extensionSyncFile: syncTarget,
    });
    // Boot completion alone never publishes a terminal state anymore:
    // the pi restart attempt below lands the final write.
    assert.equal(booted.ctl.operationStatus.state, "running");
    assert.equal(booted.ctl.operationStatus.finishedAt, null);
    booted.ctl.dirs = [];
    let calls = 0;
    booted.ctl.restartAllLaunchedPi = async () => {
      calls += 1;
      return summary;
    };
    return { booted, calls: () => calls };
  };

  const okRun = bootWith({ restarted: 2, failed: [] });
  await okRun.booted.ctl.bootDirs();
  await waitFor(() => /Pi restarted to load the new extension/.test(okRun.booted.ctl.operationStatus.detail || ""));
  assert.equal(okRun.calls(), 1);
  assert.equal(okRun.booted.ctl.operationStatus.state, "succeeded");
  assert.match(okRun.booted.ctl.operationStatus.detail, /Device components updated/);
  assert.deepEqual(okRun.booted.ctl.operationStatus.result, { restarted: 2, failed: [] });

  // The marker was consumed by the first boot; rewrite it for the failure run.
  fs.writeFileSync(path.join(agentDir, "operation-pending.json"), JSON.stringify({ kind: "update_components", startedAt: 1234 }));
  const failRun = bootWith({ restarted: 1, failed: [{ roomId: "r9", error: "room did not come back" }] });
  await failRun.booted.ctl.bootDirs();
  await waitFor(() => /did not restart to load the new extension/.test(failRun.booted.ctl.operationStatus.detail || ""));
  assert.equal(failRun.calls(), 1);
  // Best effort: the component update result is not flipped to failed.
  assert.equal(failRun.booted.ctl.operationStatus.state, "succeeded");
  assert.match(failRun.booted.ctl.operationStatus.detail, /1 of 2 Pi processes/);
  assert.match(failRun.booted.ctl.operationStatus.detail, /room did not come back/);
});

test("boot completion of update_components: no terminal state is visible while the pi restart attempt is still pending", async (t) => {
  // Same post-restart device state as the previous test.
  const kit = tmpDir();
  t.after(() => fs.rmSync(kit, { recursive: true, force: true }));
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true });
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "export default function newExtension() {}\n");
  const syncTarget = path.join(kit, "installed", "pi-remote-sync.ts");
  fs.mkdirSync(path.dirname(syncTarget), { recursive: true });
  fs.writeFileSync(syncTarget, "export default function newExtension() {}\n");
  const agentDir = tmpDir();
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agentDir, "operation-pending.json"), JSON.stringify({ kind: "update_components", startedAt: 1234 }));

  const booted = makeCtl({
    attachFile: path.join(agentDir, "remote-attach.json"),
    deployRoot: kit,
    extensionSyncFile: syncTarget,
  });
  booted.ctl.dirs = [];
  // A pi restart attempt that only returns when the test releases it.
  let releaseRestart = null;
  let restartCalls = 0;
  booted.ctl.restartAllLaunchedPi = () => {
    restartCalls += 1;
    return new Promise((resolve) => {
      releaseRestart = () => resolve({ restarted: 1, failed: [] });
    });
  };
  await booted.ctl.bootDirs();
  assert.equal(restartCalls, 1);
  // Give the completion chain every chance to misbehave: while the
  // attempt is pending, the status must not read as a finished
  // operation (a polling UI stops at the first terminal state it sees).
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(booted.ctl.operationStatus.state, "running");
  assert.equal(booted.ctl.operationStatus.finishedAt, null);
  assert.equal(booted.ctl.operationStatus.detail, null);

  releaseRestart();
  await waitFor(() => booted.ctl.operationStatus.state === "succeeded");
  // The single terminal write already carries the pi segment.
  assert.match(booted.ctl.operationStatus.detail, /Device components updated/);
  assert.match(booted.ctl.operationStatus.detail, /Pi restarted to load the new extension \(1 process\)/);
  assert.ok(booted.ctl.operationStatus.finishedAt > 0);
  assert.deepEqual(booted.ctl.operationStatus.result, { restarted: 1, failed: [] });
});

/* ---------------- Component update merge semantics (defect B) ---------------- */

test("update_components: the swap merges over deploy/ — files the package does not carry survive", async (t) => {
  const { kit, syncTarget } = componentKit(t);
  // A repository-tree install carries deploy files the curated release
  // package never ships; attach itself needs start-pi.sh to launch pi.
  fs.writeFileSync(path.join(kit, "deploy", "start-pi.sh"), "START PI SCRIPT\n");
  fs.mkdirSync(path.join(kit, "deploy", "docker"), { recursive: true });
  fs.writeFileSync(path.join(kit, "deploy", "docker", "keep.txt"), "KEEP ME\n");
  const zipBytes = Buffer.from("fake zip bytes");
  const { ctl, exits, dir, send } = makeCtl({
    supervised: true,
    deployRoot: kit,
    extensionSyncFile: syncTarget,
    opsFetchJson: async () => RELEASE,
    opsDownloadFile: async (url, dest) => {
      if (url.endsWith("SHA256SUMS.txt")) fs.writeFileSync(dest, sha256Hex(zipBytes) + "  Pi-Remote-device-windows-v9.9.9.zip\n");
      else fs.writeFileSync(dest, zipBytes);
    },
    opsSha256File: async (file) => sha256Hex(fs.readFileSync(file)),
    opsExtractZip: async (zipPath, destDir) => {
      fs.mkdirSync(path.join(destDir, "deploy"), { recursive: true });
      fs.mkdirSync(path.join(destDir, "extension"), { recursive: true });
      fs.writeFileSync(path.join(destDir, "deploy", "attach.cjs"), "exports.AttachController = class NewAttach {}\n");
      fs.writeFileSync(path.join(destDir, "deploy", "attach.sh"), "NEW TOOL\n");
      kitProtocol(destDir);
    },
  });
  const frame = await send("update_components");
  assert.equal(frame.data.accepted, true);
  await waitFor(() => exits.length > 0);
  assert.deepEqual(exits, [attach.OPS_RESTART_EXIT_CODE]);
  // Package files landed (overwrite + addition)...
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "exports.AttachController = class NewAttach {}\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.sh"), "utf8"), "NEW TOOL\n");
  // ...and every file the package does not carry is still there, untouched.
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "start-pi.sh"), "utf8"), "START PI SCRIPT\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "docker", "keep.txt"), "utf8"), "KEEP ME\n");
  // The backup still snapshots the whole pre-update tree.
  const backups = fs.readdirSync(path.join(dir, "component-backup"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "component-backup", backups[0], "deploy", "start-pi.sh"), "utf8"), "START PI SCRIPT\n");
});

test("component swap rollback: overwritten files restored, added files removed, unlisted files kept", async (t) => {
  const { kit } = componentKit(t);
  fs.writeFileSync(path.join(kit, "deploy", "start-pi.sh"), "START PI SCRIPT\n");
  const extracted = tmpDir();
  t.after(() => fs.rmSync(extracted, { recursive: true, force: true }));
  fs.mkdirSync(path.join(extracted, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(extracted, "extension"), { recursive: true });
  fs.writeFileSync(path.join(extracted, "deploy", "attach.cjs"), "exports.AttachController = class NewAttach {}\n");
  fs.writeFileSync(path.join(extracted, "deploy", "attach.sh"), "ADDED BY UPDATE\n");
  fs.writeFileSync(path.join(extracted, "extension", "pi-remote-sync.ts"), "export default function newExtension() {}\n");

  const { ctl } = makeCtl({ deployRoot: kit });
  const backupDir = ctl.backupComponentFiles();
  ctl.installComponentFiles(extracted);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "exports.AttachController = class NewAttach {}\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.sh"), "utf8"), "ADDED BY UPDATE\n");
  assert.deepEqual(ctl.componentUpdateAddedFiles, ["attach.sh"]);

  ctl.restoreComponentBackup(backupDir);
  // Overwritten files are back to their pre-update bytes...
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "OLD ATTACH\n");
  assert.equal(fs.readFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "utf8"), "OLD EXTENSION\n");
  // ...files the update added are gone again...
  assert.equal(fs.existsSync(path.join(kit, "deploy", "attach.sh")), false);
  // ...and files the package never carried were never touched.
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "start-pi.sh"), "utf8"), "START PI SCRIPT\n");
  assert.deepEqual(ctl.componentUpdateAddedFiles, []);
});

/* ---------------- Pending pi restart without start directories (defect A) ---------------- */

/** Device dir in the post-component-update state: marker pending, extension swapped and synced. */
function pendingUpdateKit(t) {
  const kit = tmpDir();
  t.after(() => fs.rmSync(kit, { recursive: true, force: true }));
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true });
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "export default function newExtension() {}\n");
  const syncTarget = path.join(kit, "installed", "pi-remote-sync.ts");
  fs.mkdirSync(path.dirname(syncTarget), { recursive: true });
  fs.writeFileSync(syncTarget, "export default function newExtension() {}\n");
  const agentDir = tmpDir();
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(agentDir, "operation-pending.json"), JSON.stringify({ kind: "update_components", startedAt: 1234 }));
  return { kit, syncTarget, agentDir };
}

test("boot completion without start directories: registration consumes the pending pi restart, bootDirs never runs", async (t) => {
  const { kit, syncTarget, agentDir } = pendingUpdateKit(t);
  const booted = makeCtl({
    attachFile: path.join(agentDir, "remote-attach.json"),
    deployRoot: kit,
    extensionSyncFile: syncTarget,
  });
  // The marker was consumed at construction; the restart flag is pending
  // and the status is held non-terminal until the restart attempt lands
  // the final write. This window has no start directories, so bootDirs
  // can never fire.
  assert.equal(booted.ctl.operationStatus.state, "running");
  assert.equal(booted.ctl.operationStatus.finishedAt, null);
  assert.equal(booted.ctl.pendingComponentUpdatePiRestart, true);
  assert.deepEqual(booted.ctl.dirs, []);
  let bootDirsCalls = 0;
  const originalBootDirs = booted.ctl.bootDirs.bind(booted.ctl);
  booted.ctl.bootDirs = async () => {
    bootDirsCalls += 1;
    return originalBootDirs();
  };
  let restartCalls = 0;
  booted.ctl.restartAllLaunchedPi = async () => {
    restartCalls += 1;
    return { restarted: 1, failed: [] };
  };
  assert.equal(restartCalls, 0);

  await booted.ctl.handleMessage(authenticated());

  await waitFor(() => /Pi restarted to load the new extension/.test(booted.ctl.operationStatus.detail || ""));
  assert.equal(restartCalls, 1);
  assert.equal(bootDirsCalls, 0);
  assert.equal(booted.ctl.pendingComponentUpdatePiRestart, false);
  assert.equal(booted.ctl.operationStatus.state, "succeeded");
  assert.match(booted.ctl.operationStatus.detail, /Device components updated/);
  assert.deepEqual(booted.ctl.operationStatus.result, { restarted: 1, failed: [] });
});

test("boot completion without start directories and an empty ledger: flag cleared, detail says no pi needed a restart", async (t) => {
  const { kit, syncTarget, agentDir } = pendingUpdateKit(t);
  const booted = makeCtl({
    attachFile: path.join(agentDir, "remote-attach.json"),
    deployRoot: kit,
    extensionSyncFile: syncTarget,
  });
  assert.equal(booted.ctl.pendingComponentUpdatePiRestart, true);
  booted.ctl.restartAllLaunchedPi = async () => ({ restarted: 0, failed: [] });

  await booted.ctl.handleMessage(authenticated());

  await waitFor(() => /no launched Pi processes to restart/.test(booted.ctl.operationStatus.detail || ""));
  assert.equal(booted.ctl.pendingComponentUpdatePiRestart, false);
  assert.equal(booted.ctl.operationStatus.state, "succeeded");
  assert.match(booted.ctl.operationStatus.detail, /Device components updated/);
});

test("four overlapping update checks admit one installer and verify before restarting", async () => {
  let resume;
  const registry = new Promise(resolve => { resume = resolve; });
  const installs = [];
  let restarts = 0;
  const { ctl, send } = makeCtl({
    opsFetchJson: () => registry,
    opsRunCommand: async (_file, args) => { installs.push(args); return { code: 0 }; },
  });
  ctl.restartAllLaunchedPi = async () => { restarts++; return { restarted: 1, failed: [] }; };
  const updates = Array.from({ length: 4 }, () => send("update_pi"));
  const other = await send("harness_restart");
  assert.equal(other.code, "operation_in_progress");
  resume({ version: "1.4.1" });
  const replies = await Promise.all(updates);
  assert.equal(replies.filter(r => r.code === "operation_in_progress").length, 3);
  assert.equal(installs.length, 1);
  assert.equal(installs[0].at(-1), "@earendil-works/pi-coding-agent@1.4.1");
  await waitFor(() => ctl.operationStatus.state === "failed");
  assert.equal(restarts, 0, "the active install still reports 1.3.0");
});

test("Pi update refuses stale checks and uses fresh local installation details", async () => {
  let currentVersion = "1.0.0", release = "1.5.0", installs = 0;
  const { send } = makeCtl({
    opsDetectPi: () => ({ currentVersion, installMethod: "npm-global" }),
    opsFetchJson: async () => ({ version: release }),
    opsRunCommand: async () => { installs++; return { code: 1 }; },
  });
  assert.equal((await send("get_pi_update_info")).data.canUpdate, true);
  currentVersion = "1.6.0";
  const next = (await send("get_pi_update_info")).data;
  assert.equal(next.currentVersion, currentVersion);
  assert.equal(next.canUpdate, false);
  assert.equal((await send("update_pi")).code, "already_latest");
  release = "1.7.0";
  assert.equal((await send("update_pi", { expectedVersion: "1.5.0" })).code, "update_version_changed");
  release = "broken";
  assert.equal((await send("update_pi")).code, "update_check_failed");
  assert.equal(installs, 0);
});

test("Pi release order handles numeric and prerelease components without downgrading", () => {
  const { piUpgradeAvailable } = require("../deploy/lib/attach-sysops.cjs");
  const order = ["1.2.0-alpha", "1.2.0-alpha.2", "1.2.0-alpha.10", "1.2.0-beta", "1.2.0", "1.10.0", "2.0.0"];
  for (const [i, left] of order.entries()) {
    for (const [j, right] of order.entries()) assert.equal(piUpgradeAvailable(left, right), j > i, left + " vs " + right);
  }
  assert.equal(piUpgradeAvailable("1.2.3", "1.2.3+meta"), false);
  for (const invalid of [null, "01.0.0", "2.0.1-01", "2.0", "2.x.x", "not a release", "0.0." + "9".repeat(200)]) {
    assert.equal(piUpgradeAvailable("1.0.0", invalid), false);
    assert.equal(piUpgradeAvailable(invalid, "4.0.0"), false);
  }
});

test("a detached registry lookup and an expired preflight cannot start an install", async () => {
  for (const detached of [true, false]) {
    let resume, installs = 0;
    const { ctl } = makeCtl({
      opsFetchJson: () => new Promise(resolve => { resume = resolve; }),
      opsRunCommand: async () => { installs++; return { code: 1 }; },
    });
    const task = ctl.onUpdatePi({ id: "old", timeoutMs: detached ? 5000 : 1 });
    if (detached) ctl.ws = { readyState: 1, send() {} };
    else await new Promise(resolve => setTimeout(resolve, 12));
    resume({ version: "1.8.0" });
    await task;
    assert.equal(installs, 0);
    assert.equal(ctl.checkingUpdate, false);
  }
});

test("operation ID selects the intended terminal status, without npm output or unbounded history", async () => {
  const { ctl, send } = makeCtl({
    opsFetchJson: async () => ({ version: "1.5.0" }),
    opsRunCommand: async () => ({ code: 1, stderrTail: "npm ERR EACCES: private-registry-example" }),
  });
  const accepted = await send("update_pi");
  assert.equal(accepted.data.operationStatusById, true);
  const operationId = accepted.data.operationId;
  await waitFor(() => ctl.operationStatus.state === "failed");
  ctl.beginOperation("update_pi");
  ctl.completeOperation("different operation");
  const reply = await send("get_operation_status", { operationId });
  assert.equal(reply.data.operationStatus.operationId, operationId);
  assert.equal(reply.data.operationStatus.state, "failed");
  assert.match(reply.data.operationStatus.error, /EACCES/);
  assert.doesNotMatch(JSON.stringify(reply), /private-registry-example/);
  for (let i = 0; i < 50; i++) { ctl.beginOperation("harness_restart"); ctl.completeOperation("ok"); }
  assert.equal(ctl.operationHistory.size, 16);
  const missing = await send("get_operation_status", { operationId });
  assert.equal(missing.data.operationUnavailable, true);
  assert.equal(missing.data.operationStatus, undefined);
});

test("window maintenance never escalates or removes records after the PID record changes", async (t) => {
  const { ctl, dir } = makeCtl({ platform: "linux", opsStopGraceMs: 0, opsProcessIdentity: () => ({ birth: "9876", stopped: false }) });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "managed.pid");
  const current = { pid: 12345, ppid: 987, birth: "9876", startedAt: Date.now(), instance: "aabbccdd0011" };
  const replacement = { ...current, pid: 54321 };
  const signals = [];
  ctl.opsKillProcess = (pid, signal) => {
    if (signal) signals.push([pid, signal]);
    if (signal === "SIGTERM") fs.writeFileSync(pidFile, JSON.stringify(replacement));
  };
  for (const record of [{ ...current, birth: "9999" }, { ...current, instance: "111111111111" }, replacement]) {
    fs.writeFileSync(pidFile, JSON.stringify(record));
    assert.equal((await ctl.stopLaunchedPi({ pidFile, process: current })).ok, false);
    assert.deepEqual(signals, []);
  }
  fs.writeFileSync(pidFile, JSON.stringify(current));
  assert.equal((await ctl.stopLaunchedPi({ pidFile, process: current })).ok, false);
  assert.deepEqual(signals, [[current.pid, "SIGTERM"]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(pidFile)), replacement);
});

/** Use only private files, never the project's own installation or a supervisor. */
function componentTransaction(t) {
  const paths = { root: tmpDir(), installed: "", marker: "" };
  const source = tmpDir(), agent = tmpDir();
  t.after(() => { for (const dir of [paths.root, source, agent]) fs.rmSync(dir, { recursive: true, force: true }); });
  paths.installed = path.join(agent, "extensions", "pi-remote-sync.ts");
  paths.marker = path.join(agent, "operation-pending.json");
  function put(dir, name, data, mode = 0o600) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { mode });
  }
  const old = "exports.AttachController = class Original {}\n";
  const next = "exports.AttachController = class Updated {}\n";
  const ext = "extension/pi-remote-sync.ts";
  const entry = "deploy/attach.cjs";
  const read = file => fs.readFileSync(file, "utf8");
  put(paths.root, entry, old);
  put(paths.root, "deploy/local.sh", "# user script");
  put(paths.root, ext, "export default function previous() {}\n");
  put(agent, "extensions/pi-remote-sync.ts", read(path.join(paths.root, ext)));
  put(source, entry, next);
  kitProtocol(source, "export default function updated() {}\n");
  put(source, "deploy/lib/new/module.cjs", "module.exports = {}");
  put(source, "deploy/new.sh", "#!/bin/sh\nexit 0\n");
  put(source, "relay/dirLock.js", "module.exports = {}");
  const update = require("../deploy/lib/component-update.cjs");
  const plan = () => update.prepare(paths, source, update.filesUnder(source, true), { kind: "update_components", startedAt: 1234 });
  return { paths, agent, source, update, plan, put, next, old, entry, ext, read };
}

test("component preflight checks the incoming launcher, extension and protocol before publication", t => {
  const { update, paths, source, put, entry, ext, read, next, old } = componentTransaction(t);
  assert.ok(update.validatePackage(paths.root, source).includes("relay/dirLock.js"));
  put(source, entry, 'require("./lib/absent.cjs")\n' + next);
  assert.throws(() => update.validatePackage(paths.root, source), /could not load/);
  put(source, entry, next);
  put(source, ext, extensionSource("export default ("));
  assert.throws(() => update.validatePackage(paths.root, source), /could not load/);
  put(source, "protocol/v5.json", '{"proto":3}');
  assert.throws(() => update.validatePackage(paths.root, source), /protocol files differ/);
  assert.equal(read(path.join(paths.root, entry)), old);
  assert.equal(fs.existsSync(paths.marker), false);
});

for (const last of ["source", "@installed", "@restart"]) {
  test("device update recovery after " + last + " preserves only a complete installation", t => {
    const { paths, plan, put, update, next, old, entry, ext, read } = componentTransaction(t);
    const transaction = plan();
    transaction.begin();
    transaction.apply("source");
    if (last !== "source") transaction.apply("@installed");
    if (last === "@restart") transaction.apply("@restart");
    put(paths.root, "deploy/local.sh", "edited after swap");
    assert.throws(() => update.recover(paths, true), /interrupted/);
    assert.throws(() => update.recover({ ...paths, installed: paths.installed + ".other" }), /profile/);
    assert.equal(update.recover(paths), true);
    assert.equal(update.recover(paths), false);
    const committed = last === "@restart";
    assert.equal(read(path.join(paths.root, entry)), committed ? next : old);
    assert.equal(read(paths.installed), read(path.join(paths.root, ext)));
    assert.equal(fs.existsSync(path.join(path.dirname(paths.marker), ".pi-remote-extension.json")), committed);
    assert.equal(fs.existsSync(paths.marker), committed);
    assert.equal(fs.existsSync(path.join(paths.root, "deploy/lib")), committed);
    assert.equal(fs.existsSync(path.join(paths.root, "relay/dirLock.js")), committed);
    assert.equal(read(path.join(paths.root, "deploy/local.sh")), "edited after swap");
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(paths.root, "deploy/local.sh")).mode & 0o777, 0o600);
  });
}

test("component recovery never overwrites an intervening edit", t => {
  const { paths, plan, put, update, entry, read } = componentTransaction(t);
  const transaction = plan();
  transaction.begin();
  transaction.apply("source");
  put(paths.root, entry, "independent changes");
  assert.throws(() => update.recover(paths), /changed after an interrupted/);
  assert.equal(read(path.join(paths.root, entry)), "independent changes");
  assert.ok(fs.existsSync(path.join(paths.root, ".pi-remote-device.pending")));
  assert.equal(fs.existsSync(paths.marker), false);
});

test("component recovery uses only built-in path helpers and preserves restrictive file modes", t => {
  const { paths, update, source, put, plan } = componentTransaction(t);
  const pathsFile = require.resolve("../deploy/lib/attach-paths.cjs");
  require(pathsFile);
  const deps = require.cache[pathsFile];
  assert.deepEqual(deps.children.map(m => m.filename), []);
  const script = "deploy/start-pi.sh";
  put(source, script, '#!/bin/bash\n. "$script_dir/lib/launch-values.sh"\n');
  put(paths.root, script, "#!/bin/bash\nexit 0\n");
  assert.throws(() => update.validatePackage(paths.root, source), /launcher helper/);
  put(source, "deploy/lib/launch-values.sh", "read_pi_launch_values() { return 0; }\n");
  put(source, "extension/pi-remote-sync.ts", [
    "// @@PROTOCOL_BEGIN", 'const PROTOCOL = {"proto":3} as const;', "// @@PROTOCOL_END", "export default function main() {}",
  ].join("\n"));
  assert.throws(() => update.validatePackage(paths.root, source), /extension protocol files differ/);
  put(source, "extension/pi-remote-sync.ts", extensionSource("export default function main() {}"));
  assert.ok(update.validatePackage(paths.root, source));
  const transaction = plan();
  transaction.begin();
  transaction.apply("source");
  const mode = () => fs.statSync(path.join(paths.root, script)).mode & 0o777;
  if (process.platform !== "win32") assert.equal(mode(), 0o700);
  transaction.restore();
  if (process.platform !== "win32") assert.equal(mode(), 0o600);
});

test("unfinished device updates distinguish an active writer from a reused Linux PID", { skip: process.platform !== "linux" }, t => {
  const { paths, update, plan } = componentTransaction(t);
  const journal = path.join(paths.root, ".pi-remote-device.pending");
  const transaction = plan();
  transaction.begin();
  const record = JSON.parse(fs.readFileSync(journal));
  assert.ok(record.birth);
  fs.writeFileSync(journal, JSON.stringify({ ...record, pid: process.ppid, birth: null }));
  assert.throws(() => update.recover(paths), /still running/);
  fs.writeFileSync(journal, JSON.stringify({ ...record, pid: process.ppid, birth: "9999999999999999999" }));
  assert.equal(update.recover(paths), true);
  assert.equal(fs.existsSync(journal), false);
  fs.writeFileSync(journal, "private-sentinel");
  assert.throws(() => update.recover(paths), e => /private device update record/.test(e.message) && !e.message.includes("sentinel"));
  assert.equal(fs.readFileSync(journal, "utf8"), "private-sentinel");
});

test("a managed process follows its active Pi session and refuses a stale restart", async t => {
  const { ctl, dir } = makeCtl({ platform: "linux" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "test.pid");
  const processRecord = {
    pid: process.pid, ppid: process.ppid, startedAt: Date.now(), instance: "abcdeffedcba",
    deviceId: ctl.deviceId, managed: true, sessionId: "old", cwd: dir,
  };
  const store = sessionId => fs.writeFileSync(pidFile, JSON.stringify({ ...processRecord, sessionId }));
  const claim = { pidFile, runnerPid: process.ppid, cwd: dir, hidden: true };
  const room = id => ({ id, online: true, cwd: dir, deviceId: ctl.deviceId, hostInstance: processRecord.instance });
  const sibling = { ...room("old"), hostInstance: "aaaaaaaaaaaa" };
  store("old");
  ctl.spawnedBySession.set("old", claim);
  ctl.observeRooms([room("old")]);
  const targets = ctl.launchedPiTargets();
  assert.equal(targets.length, 1);
  const stale = targets[0];
  store("next");
  ctl.observeRooms([sibling, { ...room("next"), deviceId: "other" }]);
  assert.equal(ctl.spawnedBySession.has("next"), false);
  ctl.observeRooms([sibling, room("next")]);
  assert.equal(ctl.spawnedBySession.has("old"), false);
  assert.equal(ctl.spawnedBySession.get("next"), claim);
  assert.equal(ctl.launchedPiTargets()[0].sessionId, "next");
  const signals = [];
  ctl.opsKillProcess = (...args) => signals.push(args);
  assert.equal((await ctl.stopLaunchedPi(stale)).ok, false);
  assert.deepEqual(signals, []);
  assert.equal(fs.existsSync(pidFile + ".stop"), false);
  ctl.observeRooms([]);
  assert.equal(ctl.launchedPiTargets()[0].sessionId, "next");
  store("old");
  ctl.observeRooms([room("old")]);
  assert.equal(ctl.spawnedBySession.get("old"), claim);
  assert.equal(ctl.launchedPiTargets()[0].sessionId, "old");
});

test("tmux maintenance refuses more than one pane and verifies ownership again before escalation", async t => {
  const { ctl, dir } = makeCtl({ platform: "linux", launcher: "tmux", opsStopGraceMs: 0 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const target = { tmuxSession: "pi-project-0123456789ab" };
  ctl.tmuxAlive = () => true;
  ctl.tmuxRun = args => sent.push(args);
  ctl.signalProcessTree = (...args) => sent.push(args);
  ctl.tmuxPanePids = () => [777, 123];
  assert.equal((await ctl.stopLaunchedPi(target)).ok, false);
  assert.deepEqual(sent, []);
  ctl.tmuxPanePids = () => sent.length ? [888] : [777];
  assert.equal((await ctl.stopLaunchedPi(target)).ok, false);
  assert.deepEqual(sent, [[777, "SIGTERM"]]);
});

function isolatedWorker(t) {
  const { ctl, dir } = makeCtl({ platform: process.platform, launcher: "hidden" });
  ctl.env = { ...ctl.env, PI_CODING_AGENT_DIR: path.join(dir, "agent"), PI_CODING_AGENT_SESSION_DIR: path.join(dir, "history") };
  ctl.childEnv = { ...ctl.childEnv, PI_CODING_AGENT_DIR: ctl.env.PI_CODING_AGENT_DIR };
  ctl.projects = [fs.realpathSync.native(dir)];
  ctl.opsKillProcess = () => { throw new Error("unexpected process signal"); };
  ctl.sessionLookup = async id => ({ cwd: dir, path: path.join(dir, id + ".jsonl") });
  const markers = attach.exitCodeDir(dir, ctl.childEnv);
  assert.ok(markers.startsWith(dir + path.sep));
  fs.mkdirSync(markers, { recursive: true });
  t.after(async () => {
    if (ctl.workerCleanup) await ctl.workerCleanup;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pidFile = n => attach.pidFilePath("hidden-mljpa123-" + n.toString(16).padStart(6, "0"), dir, ctl.childEnv);
  const info = {
    pid: process.pid, ppid: process.ppid, startedAt: Date.now() - 3 * 86400000,
    birth: require("../relay/dirLock").processIdentity(process.pid)?.birth,
    sessionId: "writing", instance: "0123456789ab", managed: true, deviceId: ctl.deviceId, cwd: dir,
  };
  return { ctl, dir, markers, pidFile, info };
}

test("diagnostic cleanup removes only known, expired traces of stopped Pi launches", async t => {
  const { ctl, markers, pidFile, info } = isolatedWorker(t);
  const gone = require("node:child_process").spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(gone.status, 0);
  const dead = { ...info, pid: gone.pid, ppid: gone.pid };
  const old = (file, value) => {
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    fs.utimesSync(file, 1, 1);
  };
  const code = n => pidFile(n).replace(/\.pid$/, ".code");
  old(pidFile(1), dead);
  old(code(1), "0\n");
  old(code(2), "137\n");
  old(pidFile(3), info);
  old(code(3), "0\n");
  old(pidFile(4), { ...dead, deviceId: "neighbor" });
  old(pidFile(5), { ...dead, ppid: process.pid });
  old(pidFile(6), "{unfinished");
  old(pidFile(7), dead);
  fs.writeFileSync(pidFile(7) + ".stop", "{}");
  fs.writeFileSync(code(8), "1\n");
  old(code(9), "private note");
  old(path.join(markers, "other.code"), "0\n");
  old(path.join(markers, "hidden-mljpa123-abcdef-000000000000.pid"), dead);
  const expected = fs.readdirSync(markers).filter(name => ![pidFile(1), code(1), code(2)].includes(path.join(markers, name)));
  ctl.launchedPiTargets();
  await ctl.workerCleanup;
  assert.deepEqual(fs.readdirSync(markers).sort(), expected.sort());
  assert.equal(JSON.parse(fs.readFileSync(pidFile(3))).pid, process.pid);
});

test("a changed marker directory is never swept by an earlier cleanup", async t => {
  const { ctl, markers, pidFile } = isolatedWorker(t);
  const file = pidFile(1).replace(/\.pid$/, ".code");
  const put = () => { fs.writeFileSync(file, "0\n"); fs.utimesSync(file, 1, 1); };
  put();
  ctl.launchedPiTargets();
  fs.renameSync(markers, markers + ".prior");
  fs.mkdirSync(markers);
  put();
  await ctl.workerCleanup;
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(path.join(markers + ".prior", path.basename(file))));
});

test("an offline worker found after session lookup or a transient read is never launched twice",
  { skip: process.platform !== "linux" }, async t => {
    const { ctl, dir, pidFile, info } = isolatedWorker(t);
    const file = pidFile(1);
    const save = sessionId => {
      fs.writeFileSync(file + ".tmp", JSON.stringify({ ...info, sessionId }));
      fs.renameSync(file + ".tmp", file);
    };
    const plan = sessionId => ctl.planLaunch({ sessionId, source: "remote" });
    assert.equal((await plan("writing")).status, "spawn");
    const lookup = ctl.sessionLookup;
    ctl.sessionLookup = async id => { save(id); return lookup(id); };
    assert.equal((await plan("writing")).status, "already_running");
    ctl.sessionLookup = lookup;
    save("other");
    assert.equal((await plan("other")).status, "already_running");
    assert.equal((await plan("writing")).status, "spawn");
    assert.deepEqual(ctl.launchedPiTargets().map(t => t.sessionId), ["other"]);
    const read = fs.readFileSync;
    try {
      fs.readFileSync = (path, ...args) => {
        if (path === file) throw Object.assign(Error("temporary error"), { code: "EIO" });
        return read(path, ...args);
      };
      assert.equal((await plan("other")).code, "busy");
    } finally { fs.readFileSync = read; }
    assert.equal((await plan("other")).status, "already_running");
    assert.equal((await ctl.planLaunch({ cwd: dir, source: "remote" })).status, "already_running");
    fs.unlinkSync(file);
    assert.equal((await plan("other")).status, "spawn");
  });

test("a missing, ambiguous or mismatched saved session is detected before stopping Pi", async t => {
  const { ctl, dir, pidFile, info } = isolatedWorker(t);
  const marker = pidFile(1);
  fs.writeFileSync(marker, JSON.stringify(info));
  const sessionId = info.sessionId;
  const target = { sessionId, roomId: sessionId, process: info, cwd: dir, source: "remote", pidFile: marker };
  const folder = path.join(ctl.sessionRoot(), "project");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, sessionId + ".jsonl");
  const header = { type: "session", id: sessionId, cwd: dir };
  let stopCount = 0;
  ctl.stopLaunchedPi = async () => { stopCount++; return { ok: false, error: "expected probe" }; };
  const check = async () => {
    const result = await ctl.restartLaunchedPi(target);
    assert.equal(result.ok, false);
    assert.match(result.error, /verify the session file/);
    assert.equal(stopCount, 0);
  };
  await check();
  for (const invalid of ["{", { ...header, id: "another" }, { ...header, cwd: path.dirname(dir) }]) {
    fs.writeFileSync(file, typeof invalid === "string" ? invalid : JSON.stringify(invalid));
    await check();
  }
  fs.writeFileSync(file, JSON.stringify(header) + "\n");
  const duplicate = path.join(folder, "123_" + sessionId + ".jsonl");
  fs.copyFileSync(file, duplicate);
  await check();
  fs.unlinkSync(duplicate);
  const { checkRestart } = require("../deploy/lib/managed-pi.cjs");
  const { resume } = checkRestart(ctl, target);
  assert.ok(resume?.path);
  assert.equal((await ctl.restartLaunchedPi(target)).error, "expected probe");
  assert.equal(stopCount, 1);
  fs.unlinkSync(file);
  assert.equal((await ctl.planLaunch({ sessionId, source: "remote", resume })).ok, false);
});

test("only a verified empty Pi session can request its original id without a history file", async t => {
  const { ctl, dir, pidFile, info } = isolatedWorker(t);
  const { checkRestart } = require("../deploy/lib/managed-pi.cjs");
  const sessionId = info.sessionId;
  const marker = pidFile(1);
  const target = { sessionId, roomId: sessionId, process: info, cwd: dir, source: "remote", pidFile: marker };
  for (const emptySession of [false, 1, "true", null]) {
    fs.writeFileSync(marker, JSON.stringify({ ...info, emptySession }));
    assert.equal(checkRestart(ctl, target).ok, false);
  }
  fs.writeFileSync(marker, JSON.stringify({ ...info, emptySession: true }));
  const { resume } = checkRestart(ctl, target);
  assert.equal(resume.emptySession, true);
  // Model a completed stop. No shadow copy may remain in the claim table.
  fs.unlinkSync(marker);
  const plan = await ctl.planLaunch({ sessionId, source: "remote", resume });
  assert.equal(plan.status, "spawn");
  assert.equal(plan.emptySessionId, sessionId);
  assert.equal(plan.sessionPath, undefined);
  for (const [platform, launcher] of [["win32", "console"], ["linux", "hidden"], ["linux", "tmux"], ["darwin", "terminal"]]) {
    const spec = attach.buildSpawnSpec({ ...plan, launcher, platform, startPi: "start-pi", scriptDir: dir });
    if (spec.script) assert.ok(spec.script.text.includes("'--session-id' 'writing'"));
    else {
      const index = spec.args.indexOf("--session-id");
      assert.ok(index >= 0);
      assert.equal(spec.args[index + 1], sessionId);
      assert.ok(!spec.args.includes("--session"));
    }
  }
  assert.throws(() => attach.buildSpawnSpec({ ...plan, sessionPath: "saved.jsonl" }), /Invalid session/);
  assert.throws(() => attach.buildSpawnSpec({ ...plan, emptySessionId: "--resume" }), /Invalid session/);
});

test("spawnPiCommand and doctorMain safely wrap Windows .cmd/.bat shims via cmd.exe", async t => {
  const { spawnPiCommand } = require("../deploy/lib/attach-sysops.cjs");
  const seen = [];
  const shim = "C:\\Users\\50% User\\AppData\\Roaming\\npm\\pi.cmd";
  const fakeSpawn = (file, args, opts) => {
    seen.push({ file, args, opts });
    return { status: 0, stdout: "pi 1.10.0\n", stderr: "" };
  };
  spawnPiCommand(fakeSpawn, shim, ["--version"], { encoding: "utf8", timeout: 4000, windowsHide: true }, "win32", {
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
    SystemRoot: "C:\\Windows",
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(seen[0].args, ["/d", "/v:off", "/s", "/c", '""%PI_LAUNCHER%" --version"']);
  assert.equal(seen[0].opts.windowsVerbatimArguments, true);
  assert.equal(seen[0].opts.env.PI_LAUNCHER, shim);
  assert.throws(() => spawnPiCommand(fakeSpawn, "C:\\bad\"path\\pi.cmd", ["--version"], {}, "win32", {}), /not a valid launcher path/);
  assert.throws(() => spawnPiCommand(fakeSpawn, shim, ["--bad arg"], {}, "win32", {}), /Unsupported Pi flag/);

  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const agentDir = path.join(dir, "agent");
  const fakeShim = path.join(dir, "pi.cmd");
  fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
  fs.writeFileSync(fakeShim, "@echo off\r\n");
  fs.writeFileSync(envPath, `PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_TOKEN=t1\nPI_REMOTE_PI_BIN=${fakeShim}\n`);
  const calls = [];
  const lines = [];
  await attach.doctorMain({}, envPath, {
    writeOut: (line) => lines.push(String(line)),
    platform: "win32",
    probe: async () => ({ ok: true }),
    env: { ComSpec: "C:\\Windows\\System32\\cmd.exe", PI_CODING_AGENT_DIR: agentDir },
    spawnSyncImpl: (file, args, opts) => {
      calls.push({ file, args, opts });
      return { status: 0, stdout: "1.10.0\n", stderr: "" };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(calls[0].args, ["/d", "/v:off", "/s", "/c", '""%PI_LAUNCHER%" --version"']);
  assert.equal(calls[0].opts.env.PI_LAUNCHER, fakeShim);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
  assert.ok(lines.some((line) => line.includes("1.10.0")), lines.join("\n"));
});

test("a device update cannot borrow a missing dependency from the installation or accept v4 as v5", t => {
  const { update, paths, source, put, ext, entry, next, old, read } = componentTransaction(t);
  const check = () => update.validatePackage(paths.root, source);
  kitProtocol(paths.root);
  const dependency = "deploy/lib/attach-profile.cjs";
  put(paths.root, dependency, "module.exports = {};\n");
  put(source, entry, 'require("./lib/attach-profile.cjs");\n' + next);
  assert.throws(check, /could not load/);
  put(source, dependency, "module.exports = {};\n");
  for (const missing of ["protocol/v5.json", "relay/protocol.json", "deploy/lib/contract.generated.mjs"]) {
    fs.unlinkSync(path.join(source, missing));
    assert.throws(check, /protocol|contract/i);
    kitProtocol(source);
  }
  kitProtocol(source, undefined, 4);
  assert.throws(check, /protocol 5/i);
  kitProtocol(source);
  put(source, "deploy/lib/contract.generated.mjs", 'export const DATA_PROTOCOL = 4\n');
  assert.throws(check, /contract/i);
  kitProtocol(source);
  put(source, ext, "export default function noContract() {}\n");
  assert.throws(check, /extension protocol/);
  kitProtocol(source);
  for (const name of ["deploy/team.cjs", "deploy/personal.cjs", "deploy/lib/personal-web.cjs",
    "deploy/setup.cjs", "deploy/deploy-relay.sh", "deploy/docker/pre-upgrade-check.cjs", "deploy/linux/push.sh"]) {
    put(source, name, "throw new Error('not a device component')");
  }
  const files = check();
  assert.ok(files.includes(dependency));
  assert.deepEqual(files.filter(name => /team|personal|setup|deploy-relay|docker|push\.sh/.test(name)), []);
  assert.equal(read(path.join(paths.root, entry)), old);
  assert.equal(fs.existsSync(paths.marker), false);
});
