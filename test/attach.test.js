const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const attach = require("../deploy/attach.cjs");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-"));
}

// P9: attach's session root always goes through sessionRootFromEnv() (honors PI_CODING_AGENT_SESSION_DIR).
// Point it at a temp directory by default so no test ever reads/writes the real ~/.pi; stricter tests override it internally.
const SHARED_SESSION_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-session-root-"));
process.env.PI_CODING_AGENT_SESSION_DIR = SHARED_SESSION_ROOT;
process.on("exit", () => {
  try {
    fs.rmSync(SHARED_SESSION_ROOT, { recursive: true, force: true });
  } catch {}
});

// Most tests below use Windows paths: force Windows rules explicitly so they verify Windows behavior on macOS / Linux too
function makeCtl(extra = {}) {
  const dir = tmpDir();
  const spawned = [];
  const frames = [];
  const logs = [];
  const ctl = new attach.AttachController({
    platform: "win32",
    launcher: extra.platform === "darwin" ? "terminal" : extra.platform === "linux" ? "tmux" : "console",
    relay: "ws://127.0.0.1:7001",
    token: "tok",
    deviceId: "dev-1",
    accountId: "admin",
    deviceName: "Windows",
    projects: ["D:\\work\\app"],
    attachFile: path.join(dir, "remote-attach.json"),
    maxHours: 12,
    existsDir: () => true,
    // Write exit codes into the sandbox instead of real ~/.pi; tests that need Windows online waiting enable it explicitly
    exitHome: dir,
    launchWaitMs: 0,
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return { unref() {}, on() {} };
    },
    sessionLookup: async (id) => (id === "s1" ? { id: "s1", path: "C:\\sess\\t_s1.jsonl", cwd: "D:\\work\\app", deleted: false } : null),
    writeOut: (line) => logs.push(String(line)),
    exit: () => {},
    status: false,
    ...extra,
  });
  ctl.ws = {
    readyState: 1,
    send(s) {
      frames.push(JSON.parse(s));
    },
    close() {},
  };
  return { ctl, spawned, frames, logs, dir };
}

test("parseArgs: dirs, --max-hours, --init; rejects --headless and malformed legacy values", () => {
  const args = attach.parseArgs(["D:\\pi-myself", "D:\\work\\app", "--max-hours", "0.02", "--init"]);
  assert.deepEqual(args.dirs, ["D:\\pi-myself", "D:\\work\\app"]);
  assert.equal(args.maxHours, null);
  assert.equal(args.ignoredMaxHours, true);
  assert.equal(args.init, true);
  assert.equal(attach.parseArgs(["--max-hours=1.5"]).maxHours, null);
  assert.throws(() => attach.parseArgs(["--headless"]), /--headless is not supported/);
  for (const value of ["0", "0.000001", "1e15"]) {
    assert.equal(attach.parseArgs(["--max-hours", value]).maxHours, null);
    assert.equal(attach.parseArgs(["--max-hours=" + value]).ignoredMaxHours, true);
  }
  for (const value of ["", "-1", "--init", "NaN", "Infinity"]) {
    assert.throws(() => attach.parseArgs(["--max-hours", value]), /non-negative/);
  }
  assert.throws(() => attach.parseArgs(["--max-hours"]), /non-negative/);
  assert.throws(() => attach.parseArgs(["--nope"]), /Unknown argument/);
});

test("--init writes deviceId/name/account/relay and leaves file untouched when deviceId exists", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://example:7001\nPI_REMOTE_TOKEN=secret\n", "utf8");
  if (process.platform !== "win32") fs.chmodSync(envPath, 0o644);
  const first = attach.initEnvFile(envPath, { uuid: "uuid-1", env: {}, platform: "win32" });
  assert.equal(first.changed, true);
  assert.equal(first.deviceId, "uuid-1");
  // .env created/appended by --init contains shared token: always 0600
  if (process.platform !== "win32") assert.equal((fs.statSync(envPath).mode & 0o777).toString(8), "600");
  const text = fs.readFileSync(envPath, "utf8");
  assert.match(text, /PI_REMOTE_DEVICE_ID=uuid-1/);
  assert.match(text, /PI_REMOTE_ACCOUNT=admin/);
  assert.match(text, /PI_REMOTE_DEVICE_NAME=Windows/);
  assert.match(text, /PI_REMOTE_TOKEN=secret/);
  assert.match(text, /PI_REMOTE_RELAY=ws:\/\/example:7001/);
  assert.equal(text.match(/PI_REMOTE_RELAY=/g).length, 1);
  const second = attach.initEnvFile(envPath, { uuid: "uuid-2", env: { PI_REMOTE_DEVICE_ID: "from-env" } });
  assert.equal(second.changed, false);
  assert.equal(second.deviceId, "uuid-1");
  assert.equal(fs.readFileSync(envPath, "utf8"), text);

  const shadowed = path.join(dir, "shadow.env");
  fs.writeFileSync(shadowed, 'PI_REMOTE_DEVICE_ID="keep-me"\nPI_REMOTE_DEVICE_ID=\n', "utf8");
  const kept = attach.initEnvFile(shadowed, { uuid: "uuid-3", env: {} });
  assert.equal(kept.changed, false);
  assert.equal(kept.deviceId, "keep-me");
  assert.equal(fs.readFileSync(shadowed, "utf8").includes("uuid-3"), false);

  // macOS: fresh installs use computer name instead of generic "Mac"
  const macEnv = path.join(dir, "mac.env");
  attach.initEnvFile(macEnv, { uuid: "uuid-mac", env: {}, platform: "darwin", deviceName: "a-MacBook-Pro" });
  assert.match(fs.readFileSync(macEnv, "utf8"), /PI_REMOTE_DEVICE_NAME=a-MacBook-Pro/);
  const fallback = path.join(dir, "fallback.env");
  attach.initEnvFile(fallback, { uuid: "uuid-fb", env: {}, platform: "darwin", deviceName: "" });
  assert.match(fs.readFileSync(fallback, "utf8"), /PI_REMOTE_DEVICE_NAME=Mac/);

  const bare = path.join(dir, "bare.env");
  fs.writeFileSync(bare, "PI_REMOTE_TOKEN=secret\n", "utf8");
  const fromEnv = attach.initEnvFile(bare, { uuid: "uuid-4", env: { PI_REMOTE_DEVICE_ID: "from-env" } });
  assert.equal(fromEnv.changed, false);
  assert.equal(fromEnv.deviceId, "from-env");
  assert.equal(fs.readFileSync(bare, "utf8").includes("uuid-4"), false);
  assert.equal(fs.readFileSync(bare, "utf8").includes("PI_REMOTE_DEVICE_ID="), false);

  for (const [platform, name] of [["darwin", "Mac"], ["linux", "Linux"]]) {
    const p = path.join(dir, `${platform}.env`);
    attach.initEnvFile(p, { uuid: "uuid-" + platform, env: {}, platform });
    assert.match(fs.readFileSync(p, "utf8"), new RegExp(`PI_REMOTE_DEVICE_NAME=${name}\\n`), `default device name for ${platform}`);
  }
});

test("loadConfig: non-empty values in file override env vars; account defaults to admin", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_TOKEN=\nPI_REMOTE_RELAY=ws://from-file:7001\nPI_REMOTE_PROJECTS=D:\\a; D:\\b;\n", "utf8");
  const cfg = attach.loadConfig(envPath, {
    PI_REMOTE_TOKEN: "from-env",
    PI_REMOTE_RELAY: "ws://from-env:7001",
    PI_REMOTE_DEVICE_ID: "from-env-id",
  }, "win32");
  assert.equal(cfg.token, "from-env");
  assert.equal(cfg.relay, "ws://from-file:7001");
  assert.equal(cfg.deviceId, "from-env-id");
  assert.equal(cfg.accountId, "admin");
  assert.equal(cfg.deviceName, "Windows");
  assert.deepEqual(cfg.projects, ["D:\\a", "D:\\b"]);
  assert.equal(cfg.launcher, "");

  const mac = attach.loadConfig(envPath, { PI_REMOTE_LAUNCHER: "tmux", PI_REMOTE_TERMINAL_APP: "iTerm" }, "darwin");
  assert.equal(mac.deviceName, "Mac");
  assert.equal(mac.launcher, "tmux");
  assert.equal(mac.terminalApp, "iTerm");
});

test("state file carries identity without expiry, survives reconnect and is removed on close or replacement", () => {
  const { ctl, logs } = makeCtl({ now: 1_000_000, maxHours: 0.02 });
  assert.equal(ctl.expiresAt, null);
  ctl.writeState();
  const state = JSON.parse(fs.readFileSync(ctl.attachFile, "utf8"));
  assert.equal(state.deviceId, "dev-1");
  assert.equal(state.accountId, "admin");
  assert.equal(state.relay, "ws://127.0.0.1:7001");
  assert.equal(state.startedAt, ctl.startedAt);
  assert.equal(Object.hasOwn(state, "expiresAt"), false);

  ctl.connected = true;
  ctl.onSocketClose();
  assert.equal(fs.existsSync(ctl.attachFile), true);
  assert.equal(ctl.reconnecting, true);
  assert.ok(ctl.reconnectTimer);
  assert.equal(ctl.reconnectTimer.hasRef(), true);
  clearTimeout(ctl.reconnectTimer);
  ctl.reconnectTimer = null;

  ctl.handleMessage({ type: "device_replaced" });
  assert.equal(fs.existsSync(ctl.attachFile), false);
  assert.ok(logs.includes("Replaced by another attach window"));

  const again = makeCtl();
  again.ctl.writeState();
  again.ctl.shutdown("Manual stop");
  assert.equal(fs.existsSync(again.ctl.attachFile), false);
  assert.ok(again.logs.includes("Manual stop"));
});

test("liveness checks keep the process alive without an expiry timer and the exit hook deletes state", () => {
  const { ctl } = makeCtl({
    WebSocketImpl: class {
      constructor() {}
      on() {}
      close() {}
    },
  });
  try {
    ctl.start();
    // Do not write state file before auth succeeds so failed/early exits never leave a false "open" marker on disk
    assert.equal(fs.existsSync(ctl.attachFile), false);
    assert.equal(ctl.expiryTimer, null);
    assert.equal(ctl.livenessTimer.hasRef(), true);
    assert.equal(typeof ctl._onExit, "function");
    ctl.handleMessage({ type: "auth_result", ok: true });
    assert.equal(fs.existsSync(ctl.attachFile), true, "state file written only after auth succeeds");
    ctl._onExit();
    assert.equal(fs.existsSync(ctl.attachFile), false);
  } finally {
    ctl.shutdown();
  }
});

test("sends device_register after auth succeeds with platform windows, projects and no expiry", () => {
  const { ctl, frames } = makeCtl({ dirs: ["D:\\work\\app"] });
  let boots = 0;
  ctl.bootDirs = async () => {
    boots += 1;
  };
  ctl.handleMessage({ type: "auth_result", ok: true });
  ctl.handleMessage({ type: "auth_result", ok: true });
  // Wait for first room_list before booting dirs: onlineRooms is still empty here, so booting now would duplicate running pi
  assert.equal(boots, 0);
  ctl.handleMessage({ type: "room_list", rooms: [] });
  assert.equal(boots, 1);
  assert.equal(frames[0].type, "device_register");
  assert.equal(frames[0].accountId, "admin");
  assert.equal(frames[0].device.id, "dev-1");
  assert.equal(frames[0].device.name, "Windows");
  assert.equal(frames[0].device.platform, "windows");
  assert.deepEqual(frames[0].device.projects, ["D:\\work\\app"]);
  assert.equal(frames[0].device.windowExpiresAt, ctl.expiresAt);
  assert.equal(frames.length, 2);
});

test("status line: shows active session count without a countdown when connected, Reconnecting when disconnected", () => {
  const now = 1_700_000_000_000;
  const viewer = "http://127.0.0.1:7002/";
  const up = attach.statusText({ connected: true, reconnecting: false, expiresAt: now + 90_000, now, activeCount: 2, viewer });
  assert.match(up, /Device connected · 2 active sessions/);
  assert.match(up, /viewer URL http:\/\/127\.0\.0\.1:7002\//);
  assert.equal(attach.formatRemain(2 * 3600 * 1000 + 5 * 60 * 1000), "02:05");
  const down = attach.statusText({ connected: false, reconnecting: true, expiresAt: now, now, activeCount: 0, viewer });
  assert.match(down, /Reconnecting\.\.\./);
  assert.equal(attach.viewerUrlFromRelay("wss://example.com:7001/ignored"), "https://example.com:7002/");
});

test("cwd must match allowlist exactly (case and slashes ignored, subdirectories excluded)", () => {
  const projects = ["D:\\work\\app"];
  assert.equal(attach.cwdAllowed("D:/work/app", projects, "win32"), true);
  assert.equal(attach.cwdAllowed("d:\\work\\app\\", projects, "win32"), true);
  assert.equal(attach.cwdAllowed("D:\\work\\app\\sub", projects, "win32"), false);
  assert.equal(attach.cwdAllowed("D:\\other", projects, "win32"), false);
  assert.equal(attach.cwdAllowed("D:\\work\\app&calc", projects, "win32"), false);
});

test("macOS allowlist is case-insensitive, Linux is case-sensitive; trailing slashes ignored, subdirs excluded", () => {
  const projects = ["/Users/user/CLI/Pi-Remote"];
  assert.equal(attach.cwdAllowed("/users/user/cli/pi-remote/", projects, "darwin"), true, "APFS is case-insensitive by default");
  assert.equal(attach.cwdAllowed("/Users/user/CLI/Pi-Remote/sub", projects, "darwin"), false);
  assert.equal(attach.cwdAllowed("/Users/user/CLI/Pi-Remote", projects, "linux"), true);
  assert.equal(attach.cwdAllowed("/users/user/cli/pi-remote", projects, "linux"), false, "Linux paths are case-sensitive");
  assert.equal(attach.cwdAllowed("/srv/a&b $x 'q'", ["/srv/a&b $x 'q'/"], "linux"), true, "&, $, and quotes are valid directory names on POSIX");
  assert.equal(attach.cwdAllowed("/srv/a\nb", ["/srv/a\nb"], "linux"), false, "newlines are always rejected");
});

test("local POSIX allowlist compares real paths: symlink target counts as the same directory", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync.native(tmpDir());
  const real = path.join(root, "Real Project");
  fs.mkdirSync(real);
  const link = path.join(root, "link");
  fs.symlinkSync(real, link);
  assert.equal(attach.cwdAllowed(real, [link]), true, "allowlist stores symlink while pi reports real path");
  assert.equal(attach.cwdAllowed(link, [real]), true);
  assert.equal(attach.encodeCwdDir(link), attach.encodeCwdDir(real), "encoded session dir name uses real path, matching pi");
});

test("platform id and default device name: windows / macos / linux", () => {
  assert.equal(attach.platformId("win32"), "windows");
  assert.equal(attach.platformId("darwin"), "macos");
  assert.equal(attach.platformId("linux"), "linux");
  assert.equal(attach.defaultDeviceName("win32"), "Windows");
  assert.equal(attach.defaultDeviceName("darwin"), "Mac");
  assert.equal(attach.defaultDeviceName("linux"), "Linux");
  const frame = attach.deviceRegisterFrame({ deviceId: "d", projects: ["/x"], windowExpiresAt: 1, platform: "darwin" });
  assert.equal(frame.device.platform, "macos");
  assert.equal(frame.device.name, "Mac");
  assert.equal(attach.startPiFor("win32").endsWith("start-pi.cmd"), true);
  assert.equal(attach.startPiFor("darwin").endsWith("start-pi.sh"), true);
  assert.equal(attach.startPiFor("linux").endsWith("start-pi.sh"), true);
});

test("launcher selection: defaults to hidden on all platforms; explicit console/terminal/tmux opt-ins still work", () => {
  assert.deepEqual(attach.resolveLauncher("", "win32"), { launcher: "hidden", warning: "" });
  assert.deepEqual(attach.resolveLauncher("console", "win32"), { launcher: "console", warning: "" });
  assert.equal(attach.resolveLauncher("tmux", "win32").launcher, "hidden");
  assert.match(attach.resolveLauncher("tmux", "win32").warning, /Windows/);
  assert.deepEqual(attach.resolveLauncher("", "darwin"), { launcher: "hidden", warning: "" });
  assert.deepEqual(attach.resolveLauncher("terminal", "darwin"), { launcher: "terminal", warning: "" });
  assert.deepEqual(attach.resolveLauncher("TMUX", "darwin"), { launcher: "tmux", warning: "" });
  assert.deepEqual(attach.resolveLauncher("", "linux"), { launcher: "hidden", warning: "" });
  assert.deepEqual(attach.resolveLauncher("tmux", "linux"), { launcher: "tmux", warning: "" });
  assert.equal(attach.resolveLauncher("terminal", "linux").launcher, "hidden");
  assert.match(attach.resolveLauncher("terminal", "linux").warning, /not supported/);
  assert.equal(attach.resolveLauncher("iterm", "darwin").launcher, "hidden");
});

test("tmux: command passed as separate argv exec without shell; session name uses safe chars only", () => {
  const spec = attach.buildSpawnSpec({
    cwd: "/srv/my app's $dir",
    sessionPath: "/home/u/.pi/agent/sessions/x/t_s1.jsonl",
    startPi: "/opt/pi remote/deploy/start-pi.sh",
    platform: "linux",
    launcher: "tmux",
  });
  assert.equal(spec.file, "tmux");
  assert.deepEqual(spec.args.slice(0, 3), ["new-session", "-d", "-s"]);
  assert.match(spec.args[3], /^pi-my_app_s_dir-[a-z0-9]+$/);
  assert.deepEqual(spec.args.slice(4), [
    "-c", "/srv/my app's $dir",
    "/bin/bash", "/opt/pi remote/deploy/start-pi.sh",
    "--session", "/home/u/.pi/agent/sessions/x/t_s1.jsonl",
  ]);
  assert.equal(spec.options.detached, true);
  assert.equal(spec.options.stdio, "ignore");
  assert.notEqual(spec.options.shell, true);
  assert.equal(spec.script, undefined);
});

test("tmux exit code persistence: injects PI_REMOTE_EXIT_FILE, deterministic per session, resists path traversal", () => {
  const home = tmpDir();
  const spec = attach.buildSpawnSpec({
    cwd: "/srv/app",
    startPi: "/k/start-pi.sh",
    platform: "linux",
    launcher: "tmux",
    keepFailed: true,
    exitHome: home,
  });
  const name = spec.tmuxSession;
  const envAt = spec.args.indexOf("/usr/bin/env");
  assert.ok(envAt > 0, spec.args.join(" "));
  assert.equal(spec.args[envAt + 1], `PI_REMOTE_EXIT_FILE=${attach.exitCodePath(name, home)}`);
  assert.equal(spec.args[envAt + 2], "/bin/bash");
  assert.equal(spec.exitFile, attach.exitCodePath(name, home));
  const evil = attach.exitCodePath("../../etc/passwd", home);
  assert.equal(path.dirname(evil), path.join(home, ".pi", "agent", "pi-remote-exit"), "session name maps to safe filename only, never a directory path");
  assert.doesNotMatch(path.basename(evil), /[\\/]/, "filename must not contain path separators");
  assert.equal(attach.readExitCode(name, home), null);
  assert.equal(attach.writeExitCodePath(attach.exitCodePath(name, home), 143), true);
  assert.equal(attach.readExitCode(name, home), 143);
  attach.removeExitCode(name, home);
  assert.equal(attach.readExitCode(name, home), null);
});

test("attach persists its own exit code so device.sh up reports real status when tmux drops pane_dead_status", () => {
  const dir = tmpDir();
  const exitFile = path.join(dir, "attach.code");
  const codes = [];
  const { ctl } = makeCtl({ exitFile, exit: (code) => codes.push(code) });
  ctl.shutdown("auth failed", 1);
  assert.deepEqual(codes, [1], "exit code still propagates to the process");
  assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "1");
  ctl.shutdown("second call", 0);
  assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "1", "persisted exit code must not be overwritten by a second shutdown");
});

test("findPiBinary: falls back to HOME nvm version directories newest-first when absent from PATH", () => {
  const home = tmpDir();
  const oldDir = path.join(home, ".nvm", "versions", "node", "v9.1.0", "bin");
  const newDir = path.join(home, ".nvm", "versions", "node", "v22.23.4", "bin");
  for (const dir of [oldDir, newDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "pi"), "", { mode: 0o755 });
  }
  const found = attach.findPiBinary(() => ({ status: 1, stdout: "" }), { HOME: home, PATH: "" });
  assert.equal(found, path.join(newDir, "pi"));
});

test("tmux 3.4 non-UTF-8: prefers injecting C.UTF-8 / en_US.UTF-8; skips when already UTF-8 or unavailable", () => {
  const localeRun = (stdout) => () => ({ status: 0, stdout });
  assert.equal(attach.availableUtf8Locale(localeRun("C\nC.utf8\nen_US.utf8\n"), {}, "linux"), "C.UTF-8");
  assert.equal(attach.availableUtf8Locale(localeRun("C\nen_US.utf8\n"), {}, "darwin"), "en_US.UTF-8");
  assert.equal(attach.availableUtf8Locale(localeRun("C\nPOSIX\n"), {}, "linux"), "");
  assert.equal(attach.availableUtf8Locale(() => ({ status: 1, stdout: "" }), {}, "linux"), "");
  assert.equal(attach.tmuxLocaleOverride(localeRun("C.utf8\n"), { LANG: "C" }, "linux"), "C.UTF-8");
  assert.equal(attach.tmuxLocaleOverride(localeRun("C.utf8\n"), { LANG: "C.UTF-8" }, "linux"), "", "skip injection when already UTF-8");
  assert.deepEqual(attach.tmuxEnvWithLocale({ LANG: "C", PATH: "/bin" }, "C.UTF-8"), { LANG: "C.UTF-8", PATH: "/bin", LC_ALL: "C.UTF-8" });
});

test("macOS Terminal: one-shot .command script deletes itself first and passes single-quoted paths verbatim to start-pi", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync.native(tmpDir());
  const cwd = path.join(root, `we ird 'dir' $HOME \`id\` & ; "q"`);
  fs.mkdirSync(cwd);
  const out = path.join(root, "seen.txt");
  const fake = path.join(root, "fake start-pi.sh");
  fs.writeFileSync(fake, `printf '%s\\n' "$PWD" "$@" > ${attach.shellQuote(out)}\n`, "utf8");
  const sessionPath = path.join(root, "s 'x' $(id).jsonl");
  const spec = attach.buildSpawnSpec({ cwd, sessionPath, startPi: fake, platform: "darwin", launcher: "terminal", scriptDir: root });
  assert.equal(spec.file, "open");
  assert.deepEqual(spec.args, ["-a", "Terminal", spec.script.path]);
  assert.equal(path.dirname(spec.script.path), root);
  assert.match(spec.script.path, /\.command$/);
  assert.equal(spec.script.mode, 0o700);
  assert.match(spec.script.text, /^#!\/bin\/bash\nrm -f -- "\$0"\n/);
  assert.equal(attach.buildSpawnSpec({ cwd, startPi: fake, platform: "darwin", launcher: "terminal", terminalApp: "iTerm", scriptDir: root }).args[1], "iTerm");

  fs.writeFileSync(spec.script.path, spec.script.text, { mode: spec.script.mode });
  const run = require("node:child_process").spawnSync("/bin/bash", [spec.script.path], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(spec.script.path), false, "script deletes itself on launch");
  assert.deepEqual(fs.readFileSync(out, "utf8").split("\n").slice(0, 3), [cwd, "--session", sessionPath]);
});

test("piChildEnv: --env file overrides process env; attach file and key paths resolve to absolute paths (F2/A3-F1)", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, "kit-b", ".env");
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7111\nPI_REMOTE_DEVICE_ID=dev-b\nPI_REMOTE_TOKEN=file-tok\nPI_REMOTE_DEVICE_NAME=\n");
  const environ = {
    PI_REMOTE_RELAY: "ws://127.0.0.1:7001",
    PI_REMOTE_DEVICE_ID: "dev-a",
    PI_REMOTE_TOKEN: "env-tok",
    PI_REMOTE_DEVICE_NAME: "env-name",
    PI_REMOTE_ATTACH_FILE: "relative/window.json",
  };
  const child = attach.piChildEnv(envPath, environ);
  assert.equal(child.PI_REMOTE_RELAY, "ws://127.0.0.1:7111", "non-empty value from env file wins");
  assert.equal(child.PI_REMOTE_DEVICE_ID, "dev-b");
  assert.equal(child.PI_REMOTE_TOKEN, "file-tok");
  assert.equal(child.PI_REMOTE_DEVICE_NAME, "env-name", "empty value in file falls back to process env");
  assert.equal(child.PI_REMOTE_ATTACH_FILE, path.resolve("relative/window.json"), "attach file set only in attach process env must propagate to pi as absolute path");
  assert.equal(child.PI_REMOTE_PI_ENV_FILE, envPath, "start-pi must read the same env file instead of repo root .env");
});

test("resolveAttachFile: env file > process env > defaultPath; relative paths in file resolve against file dir", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, "kit", ".env");
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, "PI_REMOTE_ATTACH_FILE=win/from-file.json\n");
  assert.equal(
    attach.resolveAttachFile(envPath, { PI_REMOTE_ATTACH_FILE: "/env/window.json" }, "/dflt/window.json"),
    path.join(dir, "kit", "win", "from-file.json"),
    "relative path in file resolves against .env directory, independent of cwd",
  );
  const barePath = path.join(dir, "bare", ".env");
  fs.mkdirSync(path.dirname(barePath), { recursive: true });
  fs.writeFileSync(barePath, "PI_REMOTE_RELAY=ws://127.0.0.1:7111\n");
  assert.equal(attach.resolveAttachFile(barePath, { PI_REMOTE_ATTACH_FILE: "rel/window.json" }, "/dflt/window.json"), path.resolve("rel/window.json"), "relative path in process env resolves against cwd");
  assert.equal(attach.resolveAttachFile(barePath, {}, "/dflt/window.json"), path.resolve("/dflt/window.json"), "uses defaultPath only when neither overrides");
});

test("piChildEnv: resolves key file via attach fallback chain (default beside env file / explicit config)", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7111\nPI_REMOTE_DEVICE_ID=dev-k\n");
  const noKey = attach.piChildEnv(envPath, {});
  assert.equal(noKey.PI_REMOTE_DEVICE_KEY_FILE, undefined, "omit key when neither key file nor explicit config exists");
  const keyPath = path.join(dir, "pi-remote-device.key.json");
  fs.writeFileSync(keyPath, "{}");
  const withKey = attach.piChildEnv(envPath, {});
  assert.equal(withKey.PI_REMOTE_DEVICE_KEY_FILE, keyPath, "when default key file exists, pi must point to the same path");
  const explicit = attach.piChildEnv(envPath, { PI_REMOTE_DEVICE_KEY_FILE: "custom/key.json" });
  assert.equal(explicit.PI_REMOTE_DEVICE_KEY_FILE, path.resolve("custom/key.json"), "explicit config propagates even if file does not exist yet (matches deviceKeyFilePath)");
});

test("buildSpawnSpec: childEnv passed across all three launchers (tmux env wrapper / Terminal export / Windows spawn env)", () => {
  const childEnv = { PI_REMOTE_RELAY: "ws://127.0.0.1:7111", PI_REMOTE_ATTACH_FILE: "/tmp/w 'x'.json", BAD: "", "1BAD": "x" };
  const tmuxSpec = attach.buildSpawnSpec({ cwd: "/srv/app", startPi: "/k/start-pi.sh", platform: "linux", launcher: "tmux", childEnv });
  const envAt = tmuxSpec.args.indexOf("/usr/bin/env");
  assert.ok(envAt > 0, tmuxSpec.args.join(" "));
  assert.deepEqual(tmuxSpec.args.slice(envAt + 1, envAt + 3), ["PI_REMOTE_RELAY=ws://127.0.0.1:7111", "PI_REMOTE_ATTACH_FILE=/tmp/w 'x'.json"]);
  assert.equal(tmuxSpec.args[envAt + 3], "/bin/bash", "empty values and invalid keys are dropped from pane command");

  const termSpec = attach.buildSpawnSpec({ cwd: "/srv/app", startPi: "/k/start-pi.sh", platform: "darwin", launcher: "terminal", scriptDir: tmpDir(), childEnv });
  assert.match(termSpec.script.text, /export PI_REMOTE_RELAY='ws:\/\/127\.0\.0\.1:7111'/);
  assert.match(termSpec.script.text, /export PI_REMOTE_ATTACH_FILE='\/tmp\/w '\\''x'\\''\.json'/);
  assert.doesNotMatch(termSpec.script.text, /1BAD|export BAD=/);

  const winSpec = attach.buildSpawnSpec({ cwd: "C:\\app", startPi: "C:\\k\\start-pi.cmd", platform: "win32", launcher: "console", childEnv });
  assert.equal(winSpec.options.windowsHide, true, "Windows outer cmd /c start must hide its window so no extra shell flashes");
  assert.equal(winSpec.options.env.PI_REMOTE_CLOSE_ON_EXIT, "1", "Windows standalone console launch must set PI_REMOTE_CLOSE_ON_EXIT=1 so window auto-closes when pi exits");
  assert.equal(winSpec.options.env.PI_REMOTE_RELAY, "ws://127.0.0.1:7111");
  assert.equal(winSpec.options.env.PI_REMOTE_ATTACH_FILE, "/tmp/w 'x'.json");
  assert.equal(winSpec.options.env.BAD, undefined);

  assert.match(termSpec.script.text, /TERM_PROGRAM:-.*Apple_Terminal/, "macOS Terminal auto-closes idle window on clean exit");
  assert.match(termSpec.script.text, /exit \$_pi_rc/);
});

test("F2 regression: pi launched by attach --env reads the --env file instead of repo root .env", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync.native(tmpDir());
  fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(root, "work"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "..", "deploy", "start-pi.sh"), path.join(root, "deploy", "start-pi.sh"));
  // Repo root .env belongs to another device: reading it would silently disconnect pi as seen in field testing
  fs.writeFileSync(path.join(root, ".env"), "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=dev-root\nPI_REMOTE_TOKEN=root-tok\n");
  const out = path.join(root, "pi-seen.json");
  const fakePi = path.join(root, "fake-pi");
  const keys = ["PI_REMOTE_RELAY", "PI_REMOTE_DEVICE_ID", "PI_REMOTE_TOKEN", "PI_REMOTE_ATTACH_FILE", "PI_REMOTE_PI_ENV_FILE"];
  fs.writeFileSync(
    fakePi,
    [
      "#!/usr/bin/env node",
      `const keys = ${JSON.stringify(keys)};`,
      "const env = {}; for (const k of keys) env[k] = process.env[k] === undefined ? null : process.env[k];",
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(env), 'utf8');`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const altEnv = path.join(root, "kit-b", ".env");
  fs.mkdirSync(path.dirname(altEnv), { recursive: true });
  fs.writeFileSync(altEnv, `PI_REMOTE_RELAY=ws://127.0.0.1:7111\nPI_REMOTE_DEVICE_ID=dev-b\nPI_REMOTE_TOKEN=b-tok\nPI_REMOTE_PI_BIN=${fakePi}\n`);
  // PI_REMOTE_ATTACH_FILE exists only in attach's own process env (exact A3-F1 shape)
  const attachWindowFile = path.join(root, "window-b.json");
  const environ = { PI_REMOTE_ATTACH_FILE: attachWindowFile };
  const childEnv = attach.piChildEnv(altEnv, environ);
  const spec = attach.buildSpawnSpec({
    cwd: path.join(root, "work"),
    startPi: path.join(root, "deploy", "start-pi.sh"),
    platform: "linux",
    launcher: "tmux",
    childEnv,
  });
  // Execute the tmux pane command directly (bypassing tmux itself): /usr/bin/env K=V ... /bin/bash start-pi.sh
  const envAt = spec.args.indexOf("/usr/bin/env");
  assert.ok(envAt > 0, spec.args.join(" "));
  const run = require("node:child_process").spawnSync(spec.args[envAt], spec.args.slice(envAt + 1), {
    cwd: path.join(root, "work"),
    env: { PATH: process.env.PATH, HOME: root, PI_REMOTE_ATTACH_FILE: attachWindowFile },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const seen = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(seen.PI_REMOTE_RELAY, "ws://127.0.0.1:7111", "pi must connect to relay from --env file");
  assert.equal(seen.PI_REMOTE_DEVICE_ID, "dev-b", "pi must use deviceId from --env file");
  assert.equal(seen.PI_REMOTE_TOKEN, "b-tok");
  assert.equal(seen.PI_REMOTE_ATTACH_FILE, attachWindowFile, "pi and attach must observe the same attach window file");
  assert.equal(seen.PI_REMOTE_PI_ENV_FILE, altEnv);
});

test("macOS harness_start: writes script for open; failure deletes script, clears claim, and allows retry", async () => {
  const scriptDir = tmpDir();
  const children = [];
  const { ctl, spawned, frames } = makeCtl({
    platform: "darwin",
    projects: ["/Users/user/work/app"],
    scriptDir,
    // Only test script creation and open failure here (disable waiting for room online)
    launchWaitMs: 0,
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      const handlers = {};
      const child = { unref() {}, on(event, fn) { handlers[event] = fn; } };
      children.push(handlers);
      return child;
    },
  });
  const startPi = path.join(scriptDir, "start-pi.sh");
  fs.writeFileSync(startPi, "", "utf8");
  ctl.startPi = startPi;
  await ctl.onHarness({ id: "m1", args: { cwd: "/users/user/work/app/" } });
  assert.equal(frames[0].ok, true, JSON.stringify(frames[0]));
  assert.equal(frames[0].status, "started");
  assert.equal(spawned[0].file, "open");
  const script = spawned[0].args[2];
  assert.equal(fs.existsSync(script), true, "script exists before open runs");
  assert.match(fs.readFileSync(script, "utf8"), /cd -- '\/users\/user\/work\/app' \|\| exit 1/);
  if (process.platform !== "win32") assert.equal((fs.statSync(script).mode & 0o777).toString(8), "700");

  const dup = await ctl.launch({ cwd: "/Users/user/work/app", source: "remote" });
  assert.equal(dup.status, "already_running", "different casing refers to the same directory");

  children[0].exit(1);
  assert.equal(fs.existsSync(script), false, "open failure deletes script");
  assert.equal(ctl.spawnedByCwd.size, 0, "open failure clears claim");
  const again = await ctl.launch({ cwd: "/Users/user/work/app", source: "remote" });
  assert.equal(again.status, "started");
  children[1].exit(0);
  assert.equal(ctl.spawnedByCwd.size, 1, "clean exit keeps claim");

  const reg = ctl.registerFrame();
  assert.equal(reg.device.platform, "macos");
});

test("macOS Terminal: waits until room comes online before returning started with roomId", async () => {
  const scriptDir = tmpDir();
  const { ctl, spawned, frames } = makeCtl({
    platform: "darwin",
    projects: ["/Users/user/work/app"],
    scriptDir,
    launchWaitMs: 800,
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return { unref() {}, on() {} };
    },
  });
  fs.writeFileSync(path.join(scriptDir, "start-pi.sh"), "", "utf8");
  ctl.startPi = path.join(scriptDir, "start-pi.sh");
  const pending = ctl.onHarness({ id: "m-wait", args: { cwd: "/Users/user/work/app" } });
  // Room registered by newly launched pi in Terminal arrives within wait window
  await new Promise((r) => setTimeout(r, 30));
  ctl.observeRooms([{ id: "room-new", cwd: "/Users/user/work/app", online: true, deviceId: "dev-1" }]);
  await pending;
  assert.equal(frames[0].ok, true, JSON.stringify(frames[0]));
  assert.equal(frames[0].status, "started");
  assert.equal(frames[0].roomId, "room-new");
  assert.equal(frames[0].data.roomId, "room-new");
  assert.equal(ctl.spawnedByCwd.size, 1, "keep claim once room comes online");
});

test("macOS Terminal: soft timeout reports started without deleting script/claim; retry allowed after grace period", async () => {
  const scriptDir = tmpDir();
  const { ctl, spawned, frames } = makeCtl({
    platform: "darwin",
    projects: ["/Users/user/work/app"],
    scriptDir,
    launchWaitMs: 80,
    claimGraceMs: 60,
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return { unref() {}, on() {} };
    },
  });
  fs.writeFileSync(path.join(scriptDir, "start-pi.sh"), "", "utf8");
  ctl.startPi = path.join(scriptDir, "start-pi.sh");

  await ctl.onHarness({ id: "m-timeout", args: { cwd: "/Users/user/work/app" } });
  assert.equal(frames[0].ok, true, JSON.stringify(frames[0]));
  assert.equal(frames[0].status, "started");
  assert.equal(ctl.spawnedByCwd.size, 1, "do not clear claim on timeout: Terminal may still be starting and retry would spawn a duplicate");
  const script = spawned[0].args[2];
  assert.equal(fs.existsSync(script), true, "do not delete one-shot script on timeout or Terminal cannot run it");

  const dup = await ctl.launch({ cwd: "/Users/user/work/app", source: "remote" });
  assert.equal(dup.status, "already_running", "do not spawn duplicate during grace period");

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ctl.spawnedByCwd.size, 0, "release claim after grace period so dir is not locked for 10 min");
  const again = ctl.launch({ cwd: "/Users/user/work/app", source: "remote" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawned.length, 2);
  ctl.observeRooms([{ id: "room-2", cwd: "/Users/user/work/app", online: true, deviceId: "dev-1" }]);
  const result = await again;
  assert.equal(result.status, "started");
  assert.equal(result.roomId, "room-2");
});

test("macOS Terminal: room coming online during grace period cancels claim release timer", async () => {
  const scriptDir = tmpDir();
  const { ctl, logs } = makeCtl({
    platform: "darwin",
    projects: ["/Users/user/work/app"],
    scriptDir,
    launchWaitMs: 60,
    claimGraceMs: 100,
    spawnImpl: () => ({ unref() {}, on() {} }),
  });
  fs.writeFileSync(path.join(scriptDir, "start-pi.sh"), "", "utf8");
  ctl.startPi = path.join(scriptDir, "start-pi.sh");
  await ctl.launch({ cwd: "/Users/user/work/app", source: "remote" });
  assert.equal(ctl.spawnedByCwd.size, 1);
  ctl.observeRooms([{ id: "room-late", cwd: "/Users/user/work/app", online: true, deviceId: "dev-1" }]);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(ctl.spawnedByCwd.size, 1, "grace timer must be canceled once room is online");
  assert.equal(logs.some((line) => /released claim/.test(line)), false);
});

test("macOS Terminal: non-zero exit from open immediately reports spawn_failed without waiting full timeout", async () => {
  const scriptDir = tmpDir();
  const children = [];
  const { ctl, frames } = makeCtl({
    platform: "darwin",
    projects: ["/Users/user/work/app"],
    scriptDir,
    launchWaitMs: 5000,
    spawnImpl: () => {
      const handlers = {};
      children.push(handlers);
      return { unref() {}, on(event, fn) { handlers[event] = fn; } };
    },
  });
  fs.writeFileSync(path.join(scriptDir, "start-pi.sh"), "", "utf8");
  ctl.startPi = path.join(scriptDir, "start-pi.sh");
  const pending = ctl.onHarness({ id: "m-exit", args: { cwd: "/Users/user/work/app" } });
  await new Promise((r) => setTimeout(r, 30));
  children[0].exit(1);
  await pending;
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].code, "spawn_failed");
  assert.match(frames[0].error, /exited with code 1/);
  assert.equal(ctl.spawnedByCwd.size, 0);
});

test("--doctor: missing .env fails and stays strictly read-only", async () => {
  const dir = tmpDir();
  const lines = [];
  const code = await attach.doctorMain({}, path.join(dir, ".env"), {
    writeOut: (line) => lines.push(String(line)),
    platform: "darwin",
    // Host machine may have real PI_REMOTE_* vars set: pass an empty env explicitly to test unconfigured state
    env: {},
    probe: async () => ({ ok: false, error: "ECONNREFUSED" }),
    spawnSyncImpl: () => ({ status: 1, error: new Error("not found"), stdout: "", stderr: "" }),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((line) => line.includes(".env not found")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("Missing PI_REMOTE_RELAY")), lines.join("\n"));
  assert.deepEqual(fs.readdirSync(dir), [], "doctor must not write anything into the directory");
  assert.equal(attach.parseArgs(["--doctor"]).doctor, true);
});

test("--doctor: warns on stale attach state file instead of falsely reporting online", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_TOKEN=t\n", "utf8");
  const state = path.join(dir, "state.json");
  fs.writeFileSync(state, JSON.stringify({ pid: 999999, deviceId: "d1", expiresAt: Date.now() + 3600_000 }), "utf8");
  const agentDir = path.join(dir, "agent");
  const extDir = path.join(agentDir, "extensions");
  fs.mkdirSync(extDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "..", "extension", "pi-remote-sync.ts"), path.join(extDir, "pi-remote-sync.ts"));
  const lines = [];
  const code = await attach.doctorMain({}, envPath, {
    writeOut: (line) => lines.push(String(line)),
    platform: "darwin",
    probe: async () => ({ ok: true }),
    env: { PI_REMOTE_ATTACH_FILE: state, PI_REMOTE_PI_BIN: process.execPath, PI_CODING_AGENT_DIR: agentDir },
    spawnSyncImpl: () => ({ status: 0, stdout: "", stderr: "" }),
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("Stale")), lines.join("\n"));
  assert.ok(!lines.some((line) => /✓ Attach window: pid/.test(line)));
});

test("harness_start: rejects outside allowlist, skips duplicates, passes sessionId via separate --session arg", async () => {
  const { ctl, spawned, frames } = makeCtl();
  await ctl.onHarness({ id: "c-bad", command: "harness_start", args: { cwd: "D:\\secret" } });
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].code, "cwd_not_allowed");
  assert.equal(frames[0].error, "This directory isn't on this device's allowlist");
  assert.equal(frames[0].data.code, "cwd_not_allowed");
  assert.equal(spawned.length, 0);

  await ctl.onHarness({ id: "c-both", args: { cwd: "D:\\work\\app", sessionId: "s1" } });
  assert.match(frames[1].error, /either cwd or sessionId/);

  await ctl.onHarness({ id: "c-miss", args: { sessionId: "missing" } });
  assert.equal(frames[2].code, "session_not_found");
  assert.equal(frames[2].error, "This session does not exist on this device");

  await ctl.onHarness({ id: "c-ok", args: { cwd: "D:\\work\\app" } });
  assert.equal(frames[3].ok, true);
  assert.equal(frames[3].status, "started");
  assert.deepEqual(frames[3].data, { ok: true, status: "started" });
  assert.equal(spawned.length, 1);
  const spec = spawned[0];
  assert.equal(spec.file, "cmd.exe");
  assert.equal(Array.isArray(spec.args), true);
  assert.deepEqual(spec.args.slice(0, 4), ["/c", "start", "", "/D"]);
  assert.equal(spec.args[4], path.win32.resolve("D:\\work\\app"));
  assert.equal(spec.args[5], path.join(__dirname, "..", "deploy", "start-pi.cmd"));
  assert.equal(spec.opts.detached, true);
  assert.equal(spec.opts.stdio, "ignore");
  assert.equal(spec.opts.windowsHide, true);
  assert.notEqual(spec.opts.shell, true);
  assert.equal(spec.args.join(" ").includes("&"), false);

  await ctl.onHarness({ id: "c-dup", args: { cwd: "d:/work/app" } });
  assert.equal(frames[4].ok, true);
  assert.equal(frames[4].status, "already_running");
  assert.equal(spawned.length, 1);
});

test("sessionId launch splits --session and path into separate args; online room returns already_running", async () => {
  const { ctl, spawned, frames } = makeCtl();
  ctl.observeRooms([{ id: "room-9", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }]);
  await ctl.onHarness({ id: "c-on", args: { cwd: "D:\\work\\app" } });
  assert.equal(frames[0].status, "already_running");
  assert.equal(frames[0].roomId, "room-9");
  assert.deepEqual(frames[0].data, { ok: true, status: "already_running", roomId: "room-9" });
  assert.equal(spawned.length, 0);

  // Even when another room (room-9) is online in the same cwd, sessionId launches must not be shadowed by it
  await ctl.onHarness({ id: "c-s", args: { sessionId: "s1" } });
  assert.equal(frames[1].status, "started", "sessionId matches by id: room-9 is not s1, so it must launch");
  assert.equal(spawned[0].args.at(-2), "--session");
  assert.equal(spawned[0].args.at(-1), "C:\\sess\\t_s1.jsonl");
  assert.equal(spawned[0].args.some((part) => String(part).includes("--session ")), false);

  // When the room matching sessionId is already online, return already_running for that room
  ctl.observeRooms([{ id: "s1", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }]);
  await ctl.onHarness({ id: "c-s2", args: { sessionId: "s1" } });
  assert.equal(frames[2].status, "already_running");
  assert.equal(frames[2].roomId, "s1");
  assert.equal(spawned.length, 1);
});

test("online rooms on other devices do not block this host; relaunch allowed after going online then offline", async () => {
  const { ctl, spawned } = makeCtl();
  ctl.observeRooms([{ id: "other", cwd: "D:\\work\\app", online: true, deviceId: "other-dev" }]);
  const first = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(first.status, "started");
  assert.equal(spawned.length, 1);

  ctl.observeRooms([{ id: "room-1", cwd: "D:\\work\\app", online: false, deviceId: "dev-1" }]);
  assert.equal(ctl.spawnedByCwd.size, 1, "do not drop a fresh claim because of an offline room before it ever came online");

  ctl.observeRooms([{ id: "room-1", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }]);
  ctl.observeRooms([{ id: "room-1", cwd: "D:\\work\\app", online: false, deviceId: "dev-1" }]);
  assert.equal(ctl.spawnedByCwd.size, 0);
  const again = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(again.status, "started");
  assert.equal(spawned.length, 2);
});

test("CLI cwd may be outside allowlist; remote cannot; dangerous characters never reach spawn", async () => {
  const { ctl, spawned } = makeCtl();
  const cli = await ctl.launch({ cwd: "D:\\other", source: "cli" });
  assert.equal(cli.status, "started");
  assert.equal(spawned.length, 1);
  const remote = await ctl.launch({ cwd: "D:\\other", source: "remote" });
  assert.equal(remote.code, "cwd_not_allowed");
  const bad = await ctl.launch({ cwd: "D:\\work\\app&calc", source: "cli" });
  assert.equal(bad.code, "spawn_failed");
  assert.match(bad.error, /disallowed characters/);
  assert.equal(spawned.length, 1);
});

test("starting lock: rejects concurrent request immediately without queuing while previous lookup is pending", async () => {
  const { ctl, frames } = makeCtl();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  ctl.sessionLookup = () => gate;
  const first = ctl.onHarness({ id: "1", args: { sessionId: "s1" } });
  const second = ctl.onHarness({ id: "2", args: { sessionId: "s1" } });
  await second;
  const busy = frames.find((frame) => frame.id === "2");
  assert.equal(busy.ok, false);
  assert.equal(busy.error, "Another session is starting. Please wait.");
  release({ id: "s1", path: "C:\\sess\\t_s1.jsonl", cwd: "D:\\work\\app", deleted: false });
  await first;
  assert.equal(frames.find((frame) => frame.id === "1").status, "started");
});

test("session lookup matches filenames under allowlisted dirs only without reading bodies", () => {
  const root = tmpDir();
  const folder = path.join(root, attach.encodeCwdDir("D:\\work\\app"));
  fs.mkdirSync(folder, { recursive: true });
  const secret = "conversation body must not be read";
  fs.writeFileSync(path.join(folder, "2026-01-01T00-00-00-000Z_s1.jsonl"), secret, "utf8");
  const other = path.join(root, attach.encodeCwdDir("D:\\secret"));
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "2026-01-01T00-00-00-000Z_s9.jsonl"), secret, "utf8");
  assert.equal(attach.encodeCwdDir("D:\\pi-myself", "win32"), "--D--pi-myself--");
  assert.equal(attach.encodeCwdDir("/Users/user/CLI/Pi-Remote", "darwin"), "--Users-user-CLI-Pi-Remote--");
  assert.equal(attach.encodeCwdDir("/home/u/app", "linux"), "--home-u-app--");
  const hit = attach.findSessionFile("s1", ["D:\\work\\app"], root);
  assert.equal(hit.id, "s1");
  assert.equal(hit.cwd, path.resolve("D:\\work\\app"));
  assert.match(hit.path, /_s1\.jsonl$/);
  assert.equal(attach.findSessionFile("s9", ["D:\\work\\app"], root), null);
  assert.equal(attach.findSessionFile("../s1", ["D:\\work\\app"], root), null);
  assert.equal(fs.readFileSync(hit.path, "utf8"), secret);
});

test("findSessionFile never opens session files (spies on fs read APIs)", () => {
  const root = tmpDir();
  const folder = path.join(root, attach.encodeCwdDir("D:\\work\\app"));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "2026-01-01T00-00-00-000Z_s1.jsonl"), "body", "utf8");
  const touched = [];
  const names = ["readFileSync", "openSync", "readFile", "open", "createReadStream"];
  const saved = {};
  for (const name of names) {
    saved[name] = fs[name];
    fs[name] = function (p, ...rest) {
      if (String(p).endsWith(".jsonl")) touched.push(name + ":" + p);
      return saved[name].call(this, p, ...rest);
    };
  }
  let hit;
  try {
    hit = attach.findSessionFile("s1", ["D:\\work\\app"], root);
  } finally {
    for (const name of names) fs[name] = saved[name];
  }
  assert.ok(hit && hit.path.endsWith("_s1.jsonl"));
  assert.deepEqual(touched, [], "must match by filename only without reading session contents");
});

test("sessionId claims are tracked per session id: launching s1 does not block s2 or other sessions in the same cwd", async () => {
  const sessions = {
    s1: { id: "s1", path: "C:\\sess\\t_s1.jsonl", cwd: "D:\\work\\app", deleted: false },
    s2: { id: "s2", path: "C:\\sess\\t_s2.jsonl", cwd: "D:\\work\\app", deleted: false },
  };
  const { ctl, spawned } = makeCtl({ sessionLookup: async (id) => sessions[id] || null });
  const a = await ctl.launch({ sessionId: "s1", source: "remote" });
  assert.equal(a.status, "started");
  const b = await ctl.launch({ sessionId: "s2", source: "remote" });
  assert.equal(b.status, "started", "another session in the same directory must still open");
  assert.equal(spawned.length, 2);
  assert.equal(spawned[1].args.at(-1), "C:\\sess\\t_s2.jsonl");
  const dup = await ctl.launch({ sessionId: "s1", source: "remote" });
  assert.equal(dup.status, "already_running", "do not relaunch s1 while it is still starting");
  assert.equal(spawned.length, 2);
  assert.equal(ctl.spawnedByCwd.size, 0, "sessionId launch does not claim the directory");
  // cwd launch is not blocked by sessionId claim
  const byDir = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(byDir.status, "started");
  // Claim cleared once s1 comes online
  ctl.observeRooms([{ id: "s1", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }]);
  assert.equal(ctl.spawnedBySession.has("s1"), false);
  // Claims older than 10 min expire and allow retry
  ctl.spawnedBySession.set("s2", { at: Date.now() - 11 * 60 * 1000 });
  const retry = await ctl.launch({ sessionId: "s2", source: "remote" });
  assert.equal(retry.status, "started");
});

test("reconnect auth never overwrites another window's state file; rewrites only if missing or owned", () => {
  const { ctl } = makeCtl();
  ctl.scheduleReconnect = () => {};
  ctl.handleMessage({ type: "auth_result", ok: true });
  assert.equal(JSON.parse(fs.readFileSync(ctl.attachFile, "utf8")).pid, process.pid);
  const foreign = { pid: process.pid + 100000, deviceId: "dev-1", expiresAt: Date.now() + 3600e3 };
  fs.writeFileSync(ctl.attachFile, JSON.stringify(foreign), "utf8");
  ctl.onSocketClose();
  ctl.handleMessage({ type: "auth_result", ok: true });
  assert.equal(JSON.parse(fs.readFileSync(ctl.attachFile, "utf8")).pid, foreign.pid, "must not steal another window's state file");
  fs.rmSync(ctl.attachFile);
  ctl.onSocketClose();
  ctl.handleMessage({ type: "auth_result", ok: true });
  assert.equal(JSON.parse(fs.readFileSync(ctl.attachFile, "utf8")).pid, process.pid, "rewrite when file is missing");
  ctl.shutdown();
});

test("disconnect before first room_list cancels fallback timer and re-arms on next auth without booting from empty list", async () => {
  const { ctl, spawned } = makeCtl({ dirs: ["D:\\work\\app"] });
  ctl.scheduleReconnect = () => {};
  ctl.handleMessage({ type: "auth_result", ok: true });
  assert.ok(ctl.bootFallbackTimer);
  ctl.onSocketClose();
  assert.equal(ctl.bootFallbackTimer, null, "disconnect must cancel fallback timer");
  assert.equal(ctl.pendingBoot, true, "dirs remain pending boot");
  ctl.handleMessage({ type: "auth_result", ok: true });
  assert.ok(ctl.bootFallbackTimer, "re-arm fallback timer after re-auth");
  ctl.handleMessage({ type: "room_list", rooms: [{ id: "r1", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }] });
  assert.equal(ctl.bootFallbackTimer, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned.length, 0, "do not launch when directory already has an online room");
  ctl.shutdown();
});

test("session list cache force-refreshes once on miss so sessions created within 30s are found", async () => {
  let calls = 0;
  let rows = [];
  const SM = { list: async () => { calls += 1; return rows.slice(); } };
  const dir = path.join(tmpDir(), "proj");
  assert.equal(await attach.defaultSessionLookup("new1", [dir], undefined, SM), null);
  const before = calls;
  rows = [{ id: "new1", path: "C:\\sess\\t_new1.jsonl", cwd: dir }];
  const hit = await attach.defaultSessionLookup("new1", [dir], undefined, SM);
  assert.ok(hit, "must refresh cache and retry on miss");
  assert.equal(hit.path, "C:\\sess\\t_new1.jsonl");
  assert.ok(calls > before);
  const n = calls;
  await attach.defaultSessionLookup("new1", [dir], undefined, SM);
  assert.equal(calls, n, "cache hit must not re-list directory");
});

test("missing directory returns spawn_failed without calling spawn", async () => {
  const { ctl, spawned } = makeCtl({ existsDir: () => false });
  const result = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(result.code, "spawn_failed");
  assert.match(result.error, /directory does not exist/);
  assert.equal(spawned.length, 0);
});

test("spawnedByCwd expires after 10 minutes so retry is allowed if launched pi never comes online", async () => {
  const { ctl, spawned } = makeCtl();
  const first = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(first.status, "started");
  const blocked = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(blocked.status, "already_running");
  assert.equal(blocked.roomId, null);
  assert.equal(spawned.length, 1);

  // pi never came online: advance claim age past 11 min so retry is allowed
  const key = attach.normalizeDir("D:\\work\\app", "win32");
  const rec = ctl.spawnedByCwd.get(key);
  rec.at = Date.now() - 11 * 60 * 1000;
  const retried = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(retried.status, "started");
  assert.equal(spawned.length, 2);
});

test("spawn failure clears claim immediately so later requests are not blocked by already_running", async () => {
  const spawned = [];
  const { ctl } = makeCtl({
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return {
        unref() {},
        on(event, handler) {
          if (event === "error") setImmediate(() => handler(new Error("spawn ENOENT")));
        },
      };
    },
  });
  const first = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(first.status, "started");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ctl.spawnedByCwd.size, 0, "launch failure must clear claim");
  const again = await ctl.launch({ cwd: "D:\\work\\app", source: "remote" });
  assert.equal(again.status, "started");
  assert.equal(spawned.length, 2);
});

test("auth failure exits with code 1 without writing state file; onSocketClose clears onlineRooms", async () => {
  const codes = [];
  const { ctl } = makeCtl({ exit: (code) => codes.push(code) });
  ctl.handleMessage({ type: "auth_result", ok: false, error: "Incorrect token" });
  assert.deepEqual(codes, [1], "failure must reflect in exit code so callers do not treat it as success");
  assert.equal(fs.existsSync(ctl.attachFile), false, "failed auth must not write state file");

  ctl.observeRooms([{ id: "r1", cwd: "D:\\work\\app", online: true, deviceId: "dev-1" }]);
  assert.equal(ctl.onlineRooms.length, 1);
  ctl.onSocketClose();
  assert.equal(ctl.onlineRooms.length, 0, "room list is invalidated on disconnect");
});

test("viewer URL port is configurable, defaulting to 7002", () => {
  assert.equal(attach.viewerUrlFromRelay("ws://1.2.3.4:7001"), "http://1.2.3.4:7002/");
  assert.equal(attach.viewerUrlFromRelay("ws://1.2.3.4:7001", 8080), "http://1.2.3.4:8080/");
  assert.equal(attach.parseArgs(["--viewer-port", "9090"]).viewerPort, 9090);
  assert.equal(attach.parseArgs(["--viewer-port=9091"]).viewerPort, 9091);
  assert.throws(() => attach.parseArgs(["--viewer-port", "0"]), /port between 1 and 65535/);
});

test("stale state file: removed if pid is dead or window expired; untouched if another window is alive", async () => {
  const { spawn } = require("node:child_process");
  const { ctl } = makeCtl();
  ctl.scheduleReconnect = () => {};
  try {
    // Spawn a process that exits right away to simulate a killed attach window
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = dead.pid;
    await new Promise((resolve) => dead.on("exit", resolve));
    fs.writeFileSync(ctl.attachFile, JSON.stringify({ pid: deadPid, deviceId: "dev-1", expiresAt: Date.now() + 3600e3 }), "utf8");
    ctl.clearStaleState();
    assert.equal(fs.existsSync(ctl.attachFile), false, "stale file with dead pid must be removed");
    // Once cleaned up, this window can write its own state and delete it on exit
    ctl.handleMessage({ type: "auth_result", ok: true });
    assert.equal(JSON.parse(fs.readFileSync(ctl.attachFile, "utf8")).pid, process.pid);

    // Expired window is stale even if its pid happens to be reused
    fs.writeFileSync(ctl.attachFile, JSON.stringify({ pid: process.pid + 100000, expiresAt: Date.now() - 1000 }), "utf8");
    ctl.clearStaleState();
    assert.equal(fs.existsSync(ctl.attachFile), false, "expired window state must be cleared");

    // Live foreign window must not be stolen or deleted
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      fs.writeFileSync(ctl.attachFile, JSON.stringify({ pid: live.pid, deviceId: "dev-1", expiresAt: Date.now() + 3600e3 }), "utf8");
      ctl.clearStaleState();
      assert.equal(fs.existsSync(ctl.attachFile), true, "state file for live foreign window must remain");
      ctl.handleMessage({ type: "auth_result", ok: true });
      assert.equal(JSON.parse(fs.readFileSync(ctl.attachFile, "utf8")).pid, live.pid, "must not steal live foreign window state");
    } finally {
      live.kill();
    }
  } finally {
    ctl.shutdown();
  }
});

// ---------- v4: pairing and device tokens ----------

/** Fake relay socket: records sent frames after open and replies via callback. */
function fakeRelaySocket(reply) {
  const seen = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.handlers = {};
      setImmediate(() => this.handlers.open && this.handlers.open());
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    send(data) {
      const frame = JSON.parse(data);
      seen.push(frame);
      const out = reply(frame);
      if (out) setImmediate(() => this.handlers.message && this.handlers.message(JSON.stringify(out)));
    }
    close() {
      setImmediate(() => this.handlers.close && this.handlers.close());
    }
  }
  return { FakeWS, seen };
}

test("pairing code: ignores case/spaces/hyphens and enforces protocol alphabet & length", () => {
  assert.equal(attach.normalizePairCode("abcd-efgh"), "ABCDEFGH");
  assert.equal(attach.normalizePairCode(" 2345 6789 "), "23456789");
  assert.throws(() => attach.normalizePairCode("ABCD-EFG"), /8 characters/);
  assert.throws(() => attach.normalizePairCode("ABCD-EFG0"), /XXXX-XXXX/, "0 is excluded from alphabet");
  assert.throws(() => attach.normalizePairCode("ABCD-EFGI"), /XXXX-XXXX/, "I is excluded from alphabet");
  assert.equal(attach.parseArgs(["--pair=wxyz-2345"]).pair, "WXYZ2345");
  assert.throws(() => attach.parseArgs(["--pair", "ABCD-EFGH", "--relay", "http://x"]), /ws:\/\//);
});

test("writeEnvVars: updates in place, appends missing keys, preserves comments/CRLF/BOM, restricts mode to 0600", () => {
  const dir = tmpDir();
  const crlf = path.join(dir, "win.env");
  fs.writeFileSync(crlf, "\uFEFF# comment PI_REMOTE_DEVICE_ID=unchanged\r\nPI_REMOTE_RELAY=ws://a:7001\r\nPI_REMOTE_DEVICE_ID=old\r\n", "utf8");
  if (process.platform !== "win32") fs.chmodSync(crlf, 0o644);
  attach.writeEnvVars(crlf, { PI_REMOTE_DEVICE_ID: "new-id", PI_REMOTE_DEVICE_TOKEN: "tok" });
  assert.equal(
    fs.readFileSync(crlf, "utf8"),
    "\uFEFF# comment PI_REMOTE_DEVICE_ID=unchanged\r\nPI_REMOTE_RELAY=ws://a:7001\r\nPI_REMOTE_DEVICE_ID=new-id\r\nPI_REMOTE_DEVICE_TOKEN=tok\r\n",
  );
  assert.equal(attach.loadConfig(crlf, {}).deviceToken, "tok");
  // Existing .env had mode 0644: writing a device token must tighten it to 0600
  if (process.platform !== "win32") assert.equal((fs.statSync(crlf).mode & 0o777).toString(8), "600");
  const fresh = path.join(dir, "sub", "new.env");
  attach.writeEnvVars(fresh, { PI_REMOTE_RELAY: "ws://b:7001" });
  assert.equal(fs.readFileSync(fresh, "utf8"), "PI_REMOTE_RELAY=ws://b:7001\n");
  if (process.platform !== "win32") assert.equal((fs.statSync(fresh).mode & 0o777).toString(8), "600");
});

test("token file mode: --init / writeEnvVars / --pair tighten existing 0644 .env to 0600", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir();
  const modeOf = (p) => (fs.statSync(p).mode & 0o777).toString(8);
  const make = (name, text) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text, "utf8");
    fs.chmodSync(p, 0o644);
    assert.equal(modeOf(p), "644");
    return p;
  };

  // Existing deviceId: init returns early without rewriting contents, but still tightens permissions
  const kept = make("kept.env", "PI_REMOTE_RELAY=ws://r:7001\nPI_REMOTE_DEVICE_ID=keep-me\n");
  const keptResult = attach.initEnvFile(kept, { uuid: "uuid-new", env: {} });
  assert.equal(keptResult.changed, false);
  assert.equal(modeOf(kept), "600");
  assert.match(fs.readFileSync(kept, "utf8"), /PI_REMOTE_DEVICE_ID=keep-me/);

  // Branch that appends deviceId
  const appended = make("appended.env", "PI_REMOTE_RELAY=ws://r:7001\n");
  assert.equal(attach.initEnvFile(appended, { uuid: "uuid-a", env: {} }).changed, true);
  assert.equal(modeOf(appended), "600");

  // writeEnvVars rewrites existing token
  const rewritten = make("rewritten.env", "PI_REMOTE_RELAY=ws://r:7001\nPI_REMOTE_DEVICE_TOKEN=old\n");
  attach.writeEnvVars(rewritten, { PI_REMOTE_DEVICE_TOKEN: "new-token" });
  assert.equal(modeOf(rewritten), "600");

  // --pair writes device token directly (previously the easiest path to miss chmod)
  const paired = make("paired.env", "PI_REMOTE_RELAY=ws://relay:7001\nPI_REMOTE_DEVICE_ID=d1\n");
  const { FakeWS } = fakeRelaySocket(() => ({ type: "pair_result", ok: true, accountId: "admin", deviceId: "d1", deviceToken: "secret-token" }));
  const code = await attach.pairMain({ pair: "ABCDEFGH", relay: "" }, paired, {
    WebSocketImpl: FakeWS,
    platform: "darwin",
    env: {},
    writeOut: () => {},
    writeErr: () => {},
  });
  assert.equal(code, 0);
  assert.equal(modeOf(paired), "600");
  assert.equal(attach.loadConfig(paired, {}).deviceToken, "secret-token");
});

test("attach auth frame: uses device auth when deviceToken is present, keeping shared token", () => {
  const f = attach.attachAuthFrame({ token: "lt", deviceId: "d1", deviceToken: "dt", platform: "darwin" });
  assert.deepEqual(
    { proto: f.proto, kind: f.client.kind, platform: f.client.platform, deviceId: f.deviceId, deviceToken: f.deviceToken, token: f.token },
    { proto: 4, kind: "attach", platform: "macos", deviceId: "d1", deviceToken: "dt", token: "lt" },
  );
  assert.deepEqual(f.caps, ["err.v4", "device.token", "session.files", "fs.browse", "device.ops", "session.file_ops", "session.preview", "session.resync", "session.batch", "session.preview-status"]);
  const legacy = attach.attachAuthFrame({ token: "lt", deviceId: "d1", platform: "win32" });
  assert.equal("deviceToken" in legacy, false);
  assert.equal(legacy.client.platform, "windows");
});

test("--pair: sends existing deviceId, writes id and token to .env without printing token", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://relay:7001\nPI_REMOTE_TOKEN=lt\nPI_REMOTE_DEVICE_ID=keep-me\nPI_REMOTE_DEVICE_NAME=Study Mac\n", "utf8");
  const { FakeWS, seen } = fakeRelaySocket((frame) =>
    frame.type === "pair" ? { type: "pair_result", ok: true, accountId: "admin", deviceId: "keep-me", deviceToken: "secret-token" } : null,
  );
  const lines = [];
  const code = await attach.pairMain({ pair: "ABCDEFGH", relay: "" }, envPath, {
    WebSocketImpl: FakeWS,
    platform: "darwin",
    env: {},
    writeOut: (l) => lines.push(l),
    writeErr: (l) => lines.push(l),
  });
  assert.equal(code, 0, lines.join("\n"));
  // Since Phase 1, pair frame carries keys{signPub, boxPub, pop} (older relays ignore it); rest matches legacy shape
  const { keys: frameKeys, ...frameRest } = seen[0];
  assert.deepEqual(frameRest, { type: "pair", proto: 4, code: "ABCDEFGH", device: { id: "keep-me", name: "Study Mac", platform: "macos" } });
  assert.ok(frameKeys && frameKeys.signPub && frameKeys.boxPub && frameKeys.pop, "pair frame must carry public keys and PoP");
  const keyFile = path.join(dir, "pi-remote-device.key.json");
  const savedKeys = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  assert.equal(frameKeys.signPub, savedKeys.sign.pub, "frame public key must match local key file");
  const popOk = require("node:crypto").verify(
    null,
    Buffer.from("ABCDEFGH", "utf8"),
    require("node:crypto").createPublicKey({ key: Buffer.from(frameKeys.signPub, "base64"), format: "der", type: "spki" }),
    Buffer.from(frameKeys.pop, "base64"),
  );
  assert.equal(popOk, true, "PoP must verify independently (matching relay)");
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(cfg.deviceId, "keep-me");
  assert.equal(cfg.deviceToken, "secret-token");
  assert.equal(cfg.token, "lt", "shared token kept during compatibility period");
  assert.equal(lines.join("\n").includes("secret-token"), false, "token must never appear in terminal output");
});

test("--pair: fresh host pairs without .env using --relay; failure exits 1 with reason", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const ok = fakeRelaySocket(() => ({ type: "pair_result", ok: true, deviceId: "new-dev", deviceToken: "t" }));
  const quiet = { writeOut: () => {}, writeErr: () => {}, env: {}, platform: "win32" };
  assert.equal(await attach.pairMain({ pair: "ABCDEFGH", relay: "ws://r:7001" }, envPath, { ...quiet, WebSocketImpl: ok.FakeWS }), 0);
  assert.equal(ok.seen[0].device.id, undefined, "let relay generate deviceId when omitted");
  assert.equal(ok.seen[0].device.name, "Windows");
  const cfg = attach.loadConfig(envPath, {}, "win32");
  assert.deepEqual([cfg.relay, cfg.deviceId, cfg.deviceToken, cfg.deviceName], ["ws://r:7001", "new-dev", "t", "Windows"]);

  const errs = [];
  const expired = fakeRelaySocket(() => ({ type: "pair_result", ok: false, code: "pair_expired", error: "Pairing code expired. Please generate a new one" }));
  assert.equal(await attach.pairMain({ pair: "ABCDEFGH", relay: "ws://r:7001" }, path.join(dir, "x.env"), { ...quiet, writeErr: (l) => errs.push(l), WebSocketImpl: expired.FakeWS }), 1);
  assert.match(errs.join("\n"), /pair_expired/);
  assert.equal(fs.existsSync(path.join(dir, "x.env")), false, "failure must not write file");

  const old = fakeRelaySocket(() => ({ type: "error", code: "unknown_type", message: "Unknown message type: pair" }));
  const r = await attach.requestPairing({ relay: "ws://r:7001", code: "ABCDEFGH", WebSocketImpl: old.FakeWS, platform: "darwin" });
  assert.deepEqual([r.ok, r.code], [false, "unsupported"], "old relay explicitly reports unsupported");
  const silent = fakeRelaySocket(() => null);
  const t = await attach.requestPairing({ relay: "ws://r:7001", code: "ABCDEFGH", WebSocketImpl: silent.FakeWS, platform: "darwin", timeoutMs: 30 });
  assert.equal(t.code, "timeout");
});

test("revoked device token exits with code 1 and prints re-pair command", () => {
  const codes = [];
  const { ctl, logs } = makeCtl({ platform: "darwin", deviceToken: "dt", exit: (c) => codes.push(c) });
  ctl.handleMessage({ type: "auth_result", ok: false, code: "device_revoked", error: "This device has been revoked. Please pair again." });
  assert.deepEqual(codes, [1]);
  assert.match(logs.join("\n"), /attach\.sh --pair/);
  const legacy = makeCtl();
  legacy.ctl.handleMessage({ type: "auth_result", ok: true, auth: "legacy" });
  legacy.ctl.connected = true;
  assert.match(legacy.ctl.statusLine(), /shared token \(pairing recommended\)/);
  legacy.ctl.shutdown();
});

test("macOS / Linux keep-awake spawns caffeinate / systemd-inhibit, marks status line, kills on shutdown; failure is non-fatal", () => {
  const children = [];
  const fakeSpawn = (file, args, opts) => {
    const handlers = {};
    const child = { file, args, opts, killed: 0, unref() {}, on(ev, fn) { handlers[ev] = fn; }, kill() { this.killed++; }, handlers };
    children.push(child);
    return child;
  };
  const { ctl, logs } = makeCtl({ platform: "darwin", keepAwake: true, spawnImpl: fakeSpawn });
  ctl.armKeepAwake();
  ctl.armKeepAwake();
  assert.equal(children.length, 1, "spawn only one keep-awake helper");
  assert.deepEqual([children[0].file, children[0].args], ["caffeinate", ["-i", "-w", String(process.pid)]]);
  assert.equal(children[0].opts.stdio, "ignore");
  assert.match(logs.join("\n"), /PI_REMOTE_KEEP_AWAKE=0/);
  ctl.handleMessage({ type: "auth_result", ok: true, auth: "token" });
  ctl.connected = true;
  assert.match(ctl.statusLine(), /0 active sessions · keep awake/);
  ctl.shutdown();
  assert.equal(children[0].killed, 1, "closing window releases sleep lock");
  assert.equal(ctl.awakeChild, null);

  const broken = makeCtl({ platform: "darwin", keepAwake: true, spawnImpl: fakeSpawn });
  broken.ctl.armKeepAwake();
  children[1].handlers.error(new Error("spawn caffeinate ENOENT"));
  assert.equal(broken.ctl.awakeChild, null);
  assert.match(broken.logs.join("\n"), /Keep-awake did not start \(connection unaffected\): spawn caffeinate ENOENT/);
  broken.ctl.connected = true;
  broken.ctl.authed = true;
  assert.doesNotMatch(broken.ctl.statusLine(), /keep awake/);
  broken.ctl.shutdown();

  const linux = makeCtl({ platform: "linux", keepAwake: true, spawnImpl: fakeSpawn });
  linux.ctl.armKeepAwake();
  assert.equal(children[2].file, "systemd-inhibit");
  assert.ok(children[2].args.includes("--what=idle:sleep"));
  assert.ok(children[2].args.includes("--mode=block"), "block mode prevents idle/sleep");
  assert.ok(children[2].args.includes("--who=pi-remote"));
  assert.equal(children[2].opts.stdio, "ignore");
  assert.equal(children[2].args[children[2].args.indexOf("/bin/sh") + 1], "-c");
  assert.match(children[2].args.join(" "), new RegExp(String(process.pid)), "inhibitor watches this pid and exits with attach");
  assert.match(linux.logs.join("\n"), /this Linux device will not idle-sleep/);
  linux.ctl.connected = true;
  linux.ctl.authed = true;
  assert.match(linux.ctl.statusLine(), /keep awake/);
  linux.ctl.shutdown();
  assert.equal(children[2].killed, 1);

  for (const extra of [{ platform: "win32", keepAwake: true }, { platform: "darwin" }, { platform: "linux" }]) {
    const other = makeCtl({ ...extra, spawnImpl: fakeSpawn });
    other.ctl.armKeepAwake();
    other.ctl.shutdown();
  }
  assert.equal(children.length, 3, "do not start keep-awake on win32 or when disabled");
});

test("PI_REMOTE_KEEP_AWAKE: enabled by default on macOS/Linux, disabled by 0/false/off/no, always off on Windows", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://r:7001\n", "utf8");
  assert.equal(attach.loadConfig(envPath, {}, "darwin").keepAwake, true);
  assert.equal(attach.loadConfig(envPath, { PI_REMOTE_KEEP_AWAKE: "0" }, "darwin").keepAwake, false);
  assert.equal(attach.loadConfig(envPath, {}, "linux").keepAwake, true);
  assert.equal(attach.loadConfig(envPath, { PI_REMOTE_KEEP_AWAKE: "0" }, "linux").keepAwake, false);
  assert.equal(attach.loadConfig(envPath, {}, "win32").keepAwake, false);
  for (const off of ["0", "false", "OFF", " no "]) {
    assert.equal(attach.keepAwakeWanted(off, "darwin"), false, off);
    assert.equal(attach.keepAwakeWanted(off, "linux"), false, off);
  }
  for (const on of ["", "1", "true", "yes"]) {
    assert.equal(attach.keepAwakeWanted(on, "darwin"), true, on);
    assert.equal(attach.keepAwakeWanted(on, "linux"), true, on);
  }
  assert.equal(attach.keepAwakeWanted("1", "win32"), false);
  fs.writeFileSync(envPath, "PI_REMOTE_KEEP_AWAKE=off\n", "utf8");
  assert.equal(attach.loadConfig(envPath, { PI_REMOTE_KEEP_AWAKE: "1" }, "darwin").keepAwake, false, ".env overrides env var");
});

test("attach liveness: pings after 30s silence, marks dead at 75s, terminates without close handshake and resets backoff", () => {
  const { ctl, logs } = makeCtl();
  let pings = 0;
  let terminated = 0;
  ctl.ws = { readyState: 1, send() {}, close() {}, ping() { pings += 1; }, terminate() { terminated += 1; } };
  ctl.connected = true;
  ctl.authed = true;
  ctl.onlineRooms = [{ id: "r1", cwd: "D:\\work\\app", online: true }];
  ctl.backoff = 8000;
  const waits = [];
  ctl.scheduleReconnect = () => waits.push(ctl.backoff);
  const t0 = 1_000_000;
  ctl.lastSeen = t0;
  ctl.lastTick = t0;
  const verdicts = [];
  for (let s = 10; s <= 80; s += 10) verdicts.push(ctl.checkLiveness(t0 + s * 1000));
  assert.deepEqual(verdicts, ["ok", "ok", "ping", "ping", "ping", "ping", "ping", "dead"]);
  assert.equal(pings, 5);
  assert.equal(terminated, 1, "half-open socket skips close handshake and calls terminate directly");
  assert.deepEqual([ctl.ws, ctl.connected, ctl.authed, ctl.onlineRooms.length], [null, false, false, 0]);
  assert.deepEqual(waits, [1000], "backoff resets to 1s");
  assert.match(logs.join("\n"), /Connection unresponsive \(no traffic from relay for 80s\); reconnecting/);
  ctl.shutdown();
});

test("attach liveness: ping/pong/message refresh lastSeen; timer late by >30s wakes & reconnects; idle while disconnected", () => {
  const realNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  const sockets = [];
  class FakeWS {
    constructor() {
      this.handlers = {};
      this.readyState = 1;
      this.terminated = 0;
      sockets.push(this);
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    send() {}
    close() {}
    ping() {}
    terminate() {
      this.terminated += 1;
    }
  }
  const { ctl } = makeCtl({ WebSocketImpl: FakeWS });
  const waits = [];
  ctl.scheduleReconnect = () => waits.push(ctl.backoff);
  try {
    ctl.ws = null;
    ctl.connect();
    const ws = sockets[0];
    ws.handlers.open();
    assert.equal(ctl.lastSeen, now);
    for (const event of ["ping", "pong", "message"]) {
      now += 50_000;
      ws.handlers[event](event === "message" ? JSON.stringify({ type: "room_list", rooms: [] }) : Buffer.alloc(0));
      assert.equal(ctl.lastSeen, now, event + " refreshes lastSeen");
    }
    ctl.lastTick = now;
    assert.equal(ctl.checkLiveness(now + 10_000), "ok");
    assert.equal(ctl.checkLiveness(now + 10_000 + 45_000), "wake");
    assert.equal(ws.terminated, 1);
    assert.equal(waits.length, 1);
    ws.handlers.close();
    assert.equal(waits.length, 1, "late close from old socket does not trigger another reconnect");
    assert.equal(ctl.checkLiveness(now + 200_000), "idle", "reconnect timer handles disconnected state");
  } finally {
    Date.now = realNow;
    ctl.shutdown();
  }
});

/* ================= P9 device side (B delete / C browse): uses mkdtemp temp dirs ================= */

/** Temp session root directory: overrides PI_CODING_AGENT_SESSION_DIR and restores it after the test. */
function tmpSessionRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-sessions-"));
  const prev = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/** Point PATH to an empty temp directory: guarantees no trash command so deletion falls back to unlink. */
function withoutTrashOnPath(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-nobin-"));
  const prev = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = prev;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  return bin;
}

/** Place a fake trash executable on PATH (moves arguments into moved/); returns the bin dir and moved dir. */
function withFakeTrash(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-bin-"));
  const moved = path.join(bin, "moved");
  fs.mkdirSync(moved, { recursive: true });
  if (process.platform === "win32") {
    // Windows cannot spawn .cmd directly (Node EINVAL); attach.cjs invokes it via cmd.exe, so use cmd's move.
    fs.writeFileSync(path.join(bin, "trash.cmd"), '@echo off\r\nmove /Y %* "' + moved + '\\" >nul\r\nexit /b 0\r\n');
  } else {
    fs.writeFileSync(
      path.join(bin, "trash"),
      "#!/bin/sh\n/bin/mkdir -p " + JSON.stringify(moved) + "\n/bin/mv -- \"$@\" " + JSON.stringify(moved + "/") + " 2>/dev/null\nexit 0\n",
    );
    fs.chmodSync(path.join(bin, "trash"), 0o755);
  }
  const prev = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = prev;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  return { bin, moved };
}

/** Write a minimal parseable session file (P9 tests look it up by filename and ignore the body). */
function writeSessionFile(root, id, opts = {}) {
  const dir = path.join(root, opts.dirName || "--proj--");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, (opts.ts || "1700000000000") + "_" + id + ".jsonl");
  const header = JSON.stringify({ type: "session", id, cwd: opts.cwd || path.join(os.tmpdir(), "proj"), timestamp: 1700000000000 });
  const msg = JSON.stringify({ type: "message", id: "m1", timestamp: 1700000000001, message: { role: "user", content: [{ type: "text", text: "hi" }] } });
  fs.writeFileSync(file, header + "\n" + msg + "\n");
  return file;
}

/** Host-platform controller (delete/browse tests cannot rely on makeCtl's default win32 path rules). */
function p9Ctl(extra = {}) {
  const made = makeCtl({ platform: process.platform, ...extra });
  made.ctl.authed = true;
  return made;
}

function lastResult(frames) {
  const results = frames.filter((f) => f.type === "command_result");
  return results[results.length - 1];
}

function tmpBrowseRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-browse-"));
  const rootReal = fs.realpathSync.native(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, rootReal };
}

test("loadConfig: P9 browseRoots (empty = home dir, off = disabled) and libraryRescanMs", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_BROWSE_ROOTS=off\nPI_REMOTE_LIBRARY_RESCAN_MS=9000\n");
  const cfg = attach.loadConfig(envPath, {}, "darwin");
  assert.deepEqual(cfg.browseRoots, []);
  assert.equal(cfg.libraryRescanMs, "9000");
  const defaulted = attach.loadConfig(path.join(dir, "missing.env"), {}, process.platform);
  assert.deepEqual(defaulted.browseRoots, [fs.realpathSync.native(os.homedir())], "omitting the key defaults to home dir");
});

test("parseBrowseRoots: empty = home; off/0/false = disabled; semicolon-split, deduped, drops missing, max 8", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-browse-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a");
  const b = path.join(dir, "b");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const aReal = fs.realpathSync.native(a);
  const bReal = fs.realpathSync.native(b);
  const host = process.platform;
  assert.deepEqual(attach.parseBrowseRoots("", host), [fs.realpathSync.native(os.homedir())]);
  for (const off of ["off", "0", "false", "OFF"]) assert.deepEqual(attach.parseBrowseRoots(off, host), [], off);
  assert.deepEqual(attach.parseBrowseRoots([a, b, path.join(dir, "gone"), a].join(";"), host), [aReal, bReal]);
  const many = [];
  for (let i = 0; i < 10; i++) {
    const p = path.join(dir, "r" + i);
    fs.mkdirSync(p);
    many.push(p);
  }
  assert.equal(attach.parseBrowseRoots(many.join(";"), host).length, 8, "at most 8 roots");
});

test("insideRoots: Windows drive/case/UNC rules (pure function)", () => {
  // Spec section 5.6 examples: C:\Users\A\x is under c:/users/user; C:\Users\Ab is not under C:\Users\user.
  assert.equal(attach.insideRoots("C:\\Users\\user\\x", ["c:/users/user"], "win32"), true);
  assert.equal(attach.insideRoots("C:\\Users\\userb", ["C:\\Users\\user"], "win32"), false, "C:\\Users\\Ab is not a child of C:\\Users\\A");
  const roots = ["C:\\work", "\\\\server\\share\\team"];
  assert.equal(attach.insideRoots("c:\\work\\app", roots, "win32"), true, "drive letter case-insensitive");
  assert.equal(attach.insideRoots("C:\\WORK\\APP", roots, "win32"), true, "path case-insensitive");
  assert.equal(attach.insideRoots("C:\\other", roots, "win32"), false);
  assert.equal(attach.insideRoots("C:\\workshop", roots, "win32"), false, "same prefix but not inside directory");
  assert.equal(attach.insideRoots("\\\\server\\share\\team\\x", roots, "win32"), true, "inside UNC root is allowed");
  assert.equal(attach.insideRoots("\\\\evil\\share", roots, "win32"), false, "UNC outside all roots is rejected");
  assert.equal(attach.insideRoots("C:\\work", roots, "win32"), true, "equal to root directory");
  assert.equal(attach.matchedRoot("C:\\work\\a", roots, "win32"), "C:\\work");
});

test("insideRoots: macOS case-insensitive, Linux case-sensitive (pure function)", () => {
  assert.equal(attach.insideRoots("/Users/me/Proj/x", ["/Users/Me/Proj"], "darwin"), true);
  assert.equal(attach.insideRoots("/Users/me/Proj/x", ["/Users/me/proj"], "linux"), false);
  assert.equal(attach.insideRoots("/Users/me/Proj", ["/Users/me/Proj"], "linux"), true);
  assert.equal(attach.insideRoots("/Users/me/ProjX", ["/Users/me/Proj"], "linux"), false);
});

test("hasTrashCommand / deleteLikePi: prefers trash, falls back to unlink", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-del-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const emptyBin = path.join(dir, "empty");
  fs.mkdirSync(emptyBin);
  assert.equal(attach.hasTrashCommand(process.platform, { PATH: emptyBin }), false);
  const { bin } = withFakeTrash(t);
  assert.equal(attach.hasTrashCommand(process.platform, { PATH: bin }), true, "only executable trash counts");

  const file1 = path.join(dir, "a_1.jsonl");
  fs.writeFileSync(file1, "{}\n");
  assert.deepEqual(attach.deleteLikePi(file1, process.platform, { PATH: bin }), { ok: true, method: "trash" });
  assert.equal(fs.existsSync(file1), false);
  assert.ok(fs.readdirSync(path.join(bin, "moved")).includes("a_1.jsonl"), "file moved to (fake) trash");

  const file2 = path.join(dir, "a_2.jsonl");
  fs.writeFileSync(file2, "{}\n");
  assert.deepEqual(attach.deleteLikePi(file2, process.platform, { PATH: emptyBin }), { ok: true, method: "unlink" });
  assert.equal(fs.existsSync(file2), false);

  // Paths with spaces, %, and &: Windows trash.cmd runs via cmd.exe; target path must not be expanded or truncated.
  const file3 = path.join(dir, "a 50% & b.jsonl");
  fs.writeFileSync(file3, "{}\n");
  assert.deepEqual(attach.deleteLikePi(file3, process.platform, { PATH: bin }), { ok: true, method: "trash" });
  assert.equal(fs.existsSync(file3), false);
  assert.ok(fs.readdirSync(path.join(bin, "moved")).includes("a 50% & b.jsonl"), "filename with space/%/& moved intact");
});

test("device_register: P9 includes trash / features / browse.roots", (t) => {
  const { ctl } = p9Ctl({ browseRoots: ["/tmp/one", "/tmp/two"] });
  const { bin } = withFakeTrash(t);
  ctl.platform = process.platform;
  const withTrash = ctl.registerFrame();
  assert.equal(withTrash.type, "device_register");
  assert.equal(withTrash.device.trash, true);
  assert.deepEqual(withTrash.device.browse, { roots: ["/tmp/one", "/tmp/two"] });
  assert.deepEqual(withTrash.device.features, ["session.files", "fs.browse", "device.ops", "session.file_ops"]);
  process.env.PATH = bin; // withFakeTrash already updated PATH; verify platform combo without trash
  assert.equal(Array.isArray(withTrash.device.projects), true);
});

test("reply: merges result.data fields into frame.data (P9 section 4.5.4)", () => {
  const { ctl, frames } = p9Ctl();
  ctl.reply("id-1", { ok: true, status: "deleted", data: { method: "trash" } });
  assert.deepEqual(frames[0].data, { ok: true, status: "deleted", method: "trash" });
  ctl.reply("id-2", { ok: false, code: "session_running", error: "Session is running and cannot be deleted" });
  assert.equal(frames[1].ok, false);
  assert.equal(frames[1].code, "session_running");
  assert.equal(frames[1].data.code, "session_running");
});

test("unknown commands immediately reply unknown_command so relay does not wait", () => {
  const { ctl, frames } = p9Ctl();
  ctl.handleMessage({ type: "command", id: "c1", command: "delete_forever", args: {} });
  const result = lastResult(frames);
  assert.equal(result.ok, false);
  assert.equal(result.code, "unknown_command");
  assert.match(result.error, /delete_forever/);
});

test("onDeleteSession: prefers trash, returns data.method, and emits removed", async (t) => {
  const root = tmpSessionRoot(t);
  withFakeTrash(t);
  const file = writeSessionFile(root, "s1");
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "cmd-1", args: { sessionId: "s1" } });
  assert.equal(fs.existsSync(file), false);
  const result = lastResult(frames);
  assert.equal(result.ok, true);
  assert.equal(result.status, "deleted");
  assert.equal(result.data.method, "trash");
  assert.ok(frames.some((f) => f.type === "session_manifest" && f.full === false && Array.isArray(f.removed) && f.removed.includes("s1")));
});

test("onDeleteSession: returns method=unlink when trash is absent", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  writeSessionFile(root, "s2");
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "cmd-2", args: { sessionId: "s2" } });
  assert.equal(lastResult(frames).data.method, "unlink");
});

test("onDeleteSession: online room -> session_running, leaves file untouched", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const file = writeSessionFile(root, "s3");
  const { ctl, frames } = p9Ctl();
  ctl.onlineRooms = [{ id: "s3", cwd: "/x", online: true }];
  await ctl.onDeleteSession({ id: "cmd-3", args: { sessionId: "s3" } });
  const result = lastResult(frames);
  assert.equal(result.ok, false);
  assert.equal(result.code, "session_running");
  assert.equal(fs.existsSync(file), true);
});

test("onDeleteSession: missing file -> already_deleted and emits removed", async (t) => {
  tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "cmd-4", args: { sessionId: "gone" } });
  const result = lastResult(frames);
  assert.equal(result.ok, true);
  assert.equal(result.status, "already_deleted");
  assert.equal(result.data.method, null);
  assert.ok(frames.some((f) => f.type === "session_manifest" && f.removed && f.removed.includes("gone")));
});

test("onDeleteSession: symlink pointing outside root -> rejected as out of bounds", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideFile = writeSessionFile(outside, "evil", { dirName: "." });
  fs.symlinkSync(outside, path.join(root, "--linked--"), "dir");
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "cmd-5", args: { sessionId: "evil" } });
  const result = lastResult(frames);
  assert.equal(result.ok, false);
  assert.equal(result.code, "bad_args");
  assert.match(result.error, /out of bounds/i);
  assert.equal(fs.existsSync(outsideFile), true, "files outside root must not be deleted");
});

test("onDeleteSession: invalid id -> bad_args", async (t) => {
  tmpSessionRoot(t);
  const { ctl, frames } = p9Ctl();
  for (const bad of ["../../etc/passwd", "a b", "", "x".repeat(201)]) {
    await ctl.onDeleteSession({ id: "cmd-6", args: { sessionId: bad } });
    assert.equal(lastResult(frames).code, "bad_args", JSON.stringify(bad));
  }
});

test("reverse scan: deleted files emit removed; new/modified files emit manifest row + session_archive", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const f1 = writeSessionFile(root, "s1");
  const { ctl, frames } = p9Ctl();
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const full = frames.find((f) => f.type === "session_manifest" && f.full === true);
  assert.ok(full, "full manifest sent after auth");
  assert.equal(full.scope, "device");
  assert.equal(full.root, root, "full manifest carries absolute session root path");
  assert.deepEqual(full.sessions.map((row) => row.id), ["s1"]);

  fs.unlinkSync(f1);
  frames.length = 0;
  await ctl.rescanOnce();
  assert.ok(frames.some((f) => f.type === "session_manifest" && Array.isArray(f.removed) && f.removed.includes("s1")), "deleted file emits removed");

  const f2 = writeSessionFile(root, "s2");
  frames.length = 0;
  await ctl.rescanOnce();
  const added = frames.find((f) => f.type === "session_manifest" && f.sessions && f.sessions.length === 1 && f.sessions[0].id === "s2");
  assert.ok(added, "new file emits incremental manifest row");
  assert.equal(added.full, false);
  assert.ok(frames.some((f) => f.type === "session_archive" && f.session && f.session.id === "s2"), "new file emits body archive");

  frames.length = 0;
  const bumped = new Date(Date.now() + 60_000);
  fs.utimesSync(f2, bumped, bumped);
  await ctl.rescanOnce();
  assert.ok(frames.some((f) => f.type === "session_manifest" && f.sessions && f.sessions[0] && f.sessions[0].id === "s2"), "mtime change re-emits row");
});

test("onListDirs: empty browseRoots -> browse_disabled", () => {
  const { ctl, frames } = p9Ctl();
  ctl.onListDirs({ id: "l0", args: {} });
  assert.equal(lastResult(frames).code, "browse_disabled");
});

test("onListDirs: relative path or unsafe characters -> bad_args", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });
  ctl.onListDirs({ id: "l1", args: { path: "relative/dir" } });
  assert.equal(lastResult(frames).code, "bad_args");
  ctl.onListDirs({ id: "l2", args: { path: rootReal + "/bad\nname" } });
  assert.equal(lastResult(frames).code, "bad_args");
  ctl.onListDirs({ id: "l3", args: { path: 123 } });
  assert.equal(lastResult(frames).code, "bad_args");
});

test("onListDirs: missing / not a dir / outside root return distinct error codes", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const file = path.join(rootReal, "not-a-dir.txt");
  fs.writeFileSync(file, "x");
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });
  ctl.onListDirs({ id: "l4", args: { path: path.join(rootReal, "nope") } });
  assert.equal(lastResult(frames).code, "fs_not_found");
  ctl.onListDirs({ id: "l5", args: { path: file } });
  assert.equal(lastResult(frames).code, "fs_not_dir");
  ctl.onListDirs({ id: "l6", args: { path: fs.realpathSync.native(outside) } });
  assert.equal(lastResult(frames).code, "fs_outside_root");
  // .. escape: also outside root after realpath
  ctl.onListDirs({ id: "l7", args: { path: path.join(rootReal, "..") } });
  assert.equal(lastResult(frames).code, "fs_outside_root");
  fs.mkdirSync(path.join(rootReal, "a"));
  ctl.onListDirs({ id: "l8", args: { path: path.join(rootReal, "a", "..", "..") } });
  assert.equal(lastResult(frames).code, "fs_outside_root", "a/../.. escaping root is rejected (compared after realpath)");
});

test("onListDirs: hidden toggle, symlinks (in-root kept, out-of-root dropped), dirs only", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.mkdirSync(path.join(rootReal, ".hidden"));
  fs.mkdirSync(path.join(rootReal, "visible"));
  fs.writeFileSync(path.join(rootReal, "a.txt"), "x");
  fs.mkdirSync(path.join(rootReal, "real-sub"));
  fs.symlinkSync(path.join(rootReal, "real-sub"), path.join(rootReal, "link-in"), "dir");
  fs.symlinkSync(outside, path.join(rootReal, "link-out"), "dir");
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });

  ctl.onListDirs({ id: "n1", args: {} });
  let result = lastResult(frames);
  assert.equal(result.data.path, rootReal, "defaults to first root when path is omitted");
  let names = result.data.entries.map((e) => e.name);
  assert.deepEqual(names, ["link-in", "real-sub", "visible"], "hidden dirs excluded by default; symlinks limited to in-root targets");
  assert.deepEqual(result.data.entries.find((e) => e.name === "link-in").path, path.join(result.data.path, "link-in"), "path preserves the link's own path");
  assert.equal(result.data.truncated, false);
  assert.equal(result.data.parent, null, "root parent is null");
  assert.equal(result.data.root, rootReal);

  ctl.onListDirs({ id: "n2", args: { showHidden: true } });
  names = lastResult(frames).data.entries.map((e) => e.name);
  assert.deepEqual(names, [".hidden", "link-in", "real-sub", "visible"]);
});

test("onListDirs: numeric sort and subdir parent points to parent dir", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  fs.mkdirSync(path.join(rootReal, "item10"));
  fs.mkdirSync(path.join(rootReal, "item2"));
  fs.mkdirSync(path.join(rootReal, "item1"));
  fs.mkdirSync(path.join(rootReal, "sub"));
  fs.mkdirSync(path.join(rootReal, "sub", "child"));
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });
  ctl.onListDirs({ id: "s1", args: {} });
  assert.deepEqual(lastResult(frames).data.entries.map((e) => e.name), ["item1", "item2", "item10", "sub"]);
  ctl.onListDirs({ id: "s2", args: { path: path.join(rootReal, "sub") } });
  const data = lastResult(frames).data;
  assert.equal(data.parent, rootReal);
  assert.deepEqual(data.entries.map((e) => e.name), ["child"]);
});

test("onListDirs: caps response at 500 directories with truncated=true", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  for (let i = 0; i < 600; i++) fs.mkdirSync(path.join(rootReal, "d" + String(i).padStart(3, "0")));
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });
  ctl.onListDirs({ id: "t1", args: {} });
  const data = lastResult(frames).data;
  assert.equal(data.entries.length, 500);
  assert.equal(data.truncated, true);
  assert.equal(data.nextAfter, "d499");
  fs.rmdirSync(path.join(rootReal,"d499"));
  ctl.onListDirs({ id: "t2", args: { after: data.nextAfter } });
  const rest = lastResult(frames).data;
  assert.equal(rest.entries.length,100);
  assert.equal(rest.entries[0].name,"d500");
  assert.equal(rest.truncated,false);
  assert.equal(rest.nextAfter,undefined);
  ctl.onListDirs({ id: "invalid", args: { after: "nested/name" } });
  assert.equal(lastResult(frames).code,"bad_args");
});

test("onListDirs: skips dir names with control chars; permission denied -> fs_denied (skipped as root)", (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  try {
    fs.mkdirSync(path.join(rootReal, "bad\u0001name"));
  } catch {}
  const denied = path.join(rootReal, "denied");
  fs.mkdirSync(denied);
  const { ctl, frames } = p9Ctl({ browseRoots: [rootReal] });
  ctl.onListDirs({ id: "c1", args: { showHidden: true } });
  assert.deepEqual(lastResult(frames).data.entries.map((e) => e.name), ["denied"]);
  if (process.platform === "win32") return; // directory permission semantics differ on Windows
  if (typeof process.getuid === "function" && process.getuid() === 0) return; // root bypasses directory permissions
  fs.chmodSync(denied, 0o000);
  try {
    ctl.onListDirs({ id: "c2", args: { path: denied } });
    assert.equal(lastResult(frames).code, "fs_denied");
  } finally {
    fs.chmodSync(denied, 0o700);
  }
});

test("planLaunch: cwd inside browse root is allowed for remote launch; outside stays cwd_not_allowed", async (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  const inside = path.join(rootReal, "newproj");
  const { ctl } = p9Ctl({ browseRoots: [rootReal], existsDir: () => true });
  const plan = await ctl.planLaunch({ cwd: inside, source: "remote" });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, "spawn");
  assert.equal(plan.cwd, inside);
  const outside = path.join(os.tmpdir(), "pi-attach-not-allowed-" + Date.now());
  const rejected = await ctl.planLaunch({ cwd: outside, source: "remote" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "cwd_not_allowed");
});

test("harness_start: new folder under browse root launches; outside returns cwd_not_allowed", async (t) => {
  const { rootReal } = tmpBrowseRoot(t);
  const inside = path.join(rootReal, "new-folder");
  const { ctl, frames, spawned } = p9Ctl({ browseRoots: [rootReal], existsDir: () => true, launchWaitMs: 0 });
  await ctl.onHarness({ id: "h1", args: { cwd: inside } });
  const started = lastResult(frames);
  assert.equal(started.ok, true);
  assert.equal(started.status, "started");
  assert.equal(spawned.length, 1, "spawn was actually called");
  const outside = path.join(os.tmpdir(), "pi-attach-harness-out-" + Date.now());
  await ctl.onHarness({ id: "h2", args: { cwd: outside } });
  const rejected = lastResult(frames);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "cwd_not_allowed");
  assert.equal(spawned.length, 1, "rejected directory is not spawned");
});

test("planLaunch: sessionId form locates file across root, reads header cwd, checks launchAllowed", async (t) => {
  const sessionRoot = tmpSessionRoot(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const homeReal = fs.realpathSync.native(home);
  const cwdInside = path.join(homeReal, "proj");
  const file = writeSessionFile(sessionRoot, "s9", { dirName: "--elsewhere--", cwd: cwdInside });
  const { ctl } = p9Ctl({ browseRoots: [homeReal], existsDir: () => true, sessionLookup: null });
  const plan = await ctl.planLaunch({ sessionId: "s9", source: "remote" });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, "spawn");
  assert.equal(plan.sessionId, "s9");
  assert.equal(plan.sessionPath, fs.realpathSync.native(file), "finds file by id across the whole session root");
  assert.equal(plan.cwd, cwdInside, "reads cwd from session header");

  const outsideCwd = path.join(os.tmpdir(), "pi-attach-outside-proj-" + Date.now());
  writeSessionFile(sessionRoot, "s10", { dirName: "--out--", cwd: outsideCwd });
  const rejected = await ctl.planLaunch({ sessionId: "s10", source: "remote" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "cwd_not_allowed", "header cwd outside allowlist and browse roots is rejected");
});

/* ================= P9 review round 1 fixes (P1-1 / P1-3 / P1-4 / P2-4) ================= */

/** Set a file's mtime to a specific timestamp (simulates a session file being written). */
function touchSessionFile(file, ms) {
  const when = new Date(ms);
  fs.utimesSync(file, when, when);
}

const FRAMES_TYPE = (frames, type) => frames.filter((f) => f.type === type);

test("P1-1 + BUG-4: online session mtime changes emit no frames during scan (extension reports them)", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const file = writeSessionFile(root, "s1");
  const { ctl, frames } = p9Ctl();
  ctl.onlineRooms = [{ id: "s1", cwd: os.tmpdir(), online: true }];
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  frames.length = 0;

  touchSessionFile(file, Date.now() + 60_000);
  await ctl.rescanOnce();
  // BUG-4: online sessions are reported by the extension (body travels over the live room stream), so scan skips them
  // without reading or emitting manifest rows, avoiding full readFileSync + parse every 30s on large sessions.
  assert.equal(FRAMES_TYPE(frames, "session_manifest").length, 0, "scan skips manifest row for online session");
  assert.equal(FRAMES_TYPE(frames, "session_archive").length, 0, "scan skips archive for online session");
});

test("P1-1: offline session mtime changes resend archive at most once per 10 minutes", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const file = writeSessionFile(root, "s1");
  const { ctl, frames } = p9Ctl();
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));

  // Push last archive timestamp 11 minutes into the past -> allow one resend
  ctl.archiveSentAt.set("s1", Date.now() - 11 * 60 * 1000);
  frames.length = 0;
  touchSessionFile(file, Date.now() + 60_000);
  await ctl.rescanOnce();
  assert.equal(FRAMES_TYPE(frames, "session_archive").length, 1, "resends archive once after offline edit");

  // Modify again within 10 minutes: still emit manifest row, skip archive
  frames.length = 0;
  touchSessionFile(file, Date.now() + 120_000);
  await ctl.rescanOnce();
  const again = FRAMES_TYPE(frames, "session_manifest");
  assert.equal(again.length, 1, "manifest row is still sent");
  // BUG-4: scan rows omit active so running/active markers are not cleared (manifestRow defaults active:false)
  assert.equal("active" in again[0].sessions[0], false, "scan row omits active field");
  assert.equal(FRAMES_TYPE(frames, "session_archive").length, 0, "archive suppressed within 10 minutes");
});

test("P1-3: pathHint pointing to a real session file outside root -> session_outside_root without removed", async (t) => {
  tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-p1n3-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const file = writeSessionFile(outside, "s1", { dirName: "." });
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "c1", args: { sessionId: "s1", pathHint: file } });
  const result = lastResult(frames);
  assert.equal(result.ok, false);
  assert.equal(result.code, "session_outside_root");
  assert.match(result.error, /not in the device's session directory/i);
  assert.equal(FRAMES_TYPE(frames, "session_manifest").length, 0, "does not emit removed (relay keeps copy)");
  assert.equal(fs.existsSync(file), true, "file outside root is not deleted");
});

test("P1-3: missing or unrelated hint permits absence, a matching file deeper inside the root does not", async (t) => {
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-p1n3b-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  // Name does not match this id: must not be treated as session_outside_root even if it exists outside root
  const wrongName = writeSessionFile(outside, "other", { dirName: "." });
  // A matching nested file exists. Never report absence or remove the relay copy.
  const deep = path.join(root, "--proj--", "deep");
  fs.mkdirSync(deep, { recursive: true });
  const deepFile = path.join(deep, "1700000000000_s2.jsonl");
  fs.writeFileSync(deepFile, "{}\n");
  const { ctl, frames } = p9Ctl();
  await ctl.onDeleteSession({ id: "c2", args: { sessionId: "s1", pathHint: wrongName } });
  assert.equal(lastResult(frames).ok, true);
  assert.equal(lastResult(frames).status, "already_deleted");
  await ctl.onDeleteSession({ id: "c3", args: { sessionId: "s1", pathHint: path.join(outside, "nope.jsonl") } });
  assert.equal(lastResult(frames).status, "already_deleted");
  await ctl.onDeleteSession({ id: "c4", args: { sessionId: "s2", pathHint: deepFile } });
  assert.equal(lastResult(frames).code, "session_switched");
  assert.equal(frames.some(f => f.removed?.includes("s2")), false);
  assert.equal(fs.existsSync(deepFile), true, "unseen file is left untouched");
});

test("P1-4: unreadable session file still appears in scope=device full manifest (prevents spurious tombstone)", async (t) => {
  if (process.platform === "win32") return; // chmod 000 semantics differ on Windows
  if (typeof process.getuid === "function" && process.getuid() === 0) return; // root can still read it
  const root = tmpSessionRoot(t);
  withoutTrashOnPath(t);
  writeSessionFile(root, "ok");
  const bad = writeSessionFile(root, "bad");
  fs.chmodSync(bad, 0o000);
  try {
    const { ctl, frames } = p9Ctl();
    ctl.publishLibrary();
    await new Promise((r) => setTimeout(r, 120));
    const full = frames.find((f) => f.type === "session_manifest" && f.full === true);
    assert.ok(full, "full manifest emitted");
    const ids = full.sessions.map((row) => row.id).sort();
    assert.deepEqual(ids, ["bad", "ok"], "unreadable file remains in manifest");
    const badRow = full.sessions.find((row) => row.id === "bad");
    assert.equal(badRow.path, bad, "includes path");
    // BUG-2: fallback row includes only id + path + updatedAt; other fields must stay undefined so relay's _sessionFrom
    // does not overwrite indexed name/cwd/messageCount/size/createdAt with empty values.
    assert.deepEqual(Object.keys(badRow).sort(), ["id", "path", "updatedAt"], "fallback row has only id/path/updatedAt");
    // R3-1: updatedAt must use the file's real mtime so relay does not show an unreadable session as "Just now".
    assert.equal(badRow.updatedAt, fs.statSync(bad).mtimeMs, "updatedAt uses file mtime");
    assert.equal(FRAMES_TYPE(frames, "session_archive").length, 1, "archive sent only for readable file");
  } finally {
    fs.chmodSync(bad, 0o600);
  }
});

test("P2-4: parseBrowseRoots resolves junctions on win32 via realpathSync.native (injected)", () => {
  const calls = [];
  const roots = attach.parseBrowseRoots("C:\\Users\\a\\link;D:\\work", "win32", {
    realpathNative: (p) => {
      calls.push(p);
      return p === "C:\\Users\\a\\link" ? "C:\\Users\\a\\real" : p;
    },
    isDir: () => true,
  });
  assert.deepEqual(roots, ["C:\\Users\\a\\real", "D:\\work"], "roots returned as resolved paths");
  assert.deepEqual(calls, ["C:\\Users\\a\\link", "D:\\work"], "every root passes through native realpath");

  // Two entries (link + real target) resolving to the same real path -> deduplicated to one
  const deduped = attach.parseBrowseRoots("C:\\Users\\a\\link;C:\\Users\\a\\real", "win32", {
    realpathNative: (p) => (p === "C:\\Users\\a\\link" ? "C:\\Users\\a\\real" : p),
    isDir: () => true,
  });
  assert.deepEqual(deduped, ["C:\\Users\\a\\real"]);
});

test("doctor copy: Linux tmux hint picks apt/dnf/... without macOS brew; platform labels capitalized", () => {
  assert.equal(attach.platformLabel("linux"), "Linux");
  assert.equal(attach.platformLabel("darwin"), "macOS");
  assert.equal(attach.platformLabel("win32"), "Windows");
  assert.equal(attach.platformLabel("freebsd"), "Freebsd", "unknown platform label is still capitalized");

  assert.match(attach.tmuxInstallHint("darwin"), /brew install tmux/);
  assert.match(attach.tmuxInstallHint("linux", { exists: (p) => p === "/usr/bin/apt-get" }), /apt install -y tmux/);
  assert.match(attach.tmuxInstallHint("linux", { exists: (p) => p === "/usr/bin/dnf" }), /dnf install -y tmux/);
  assert.match(attach.tmuxInstallHint("linux", { exists: (p) => p === "/usr/bin/pacman" }), /pacman -S/);
  const fallback = attach.tmuxInstallHint("linux", { exists: () => false });
  assert.match(fallback, /apt install -y tmux/);
  assert.match(fallback, /dnf install -y tmux/);
  assert.doesNotMatch(fallback, /brew/, "Linux hint must not suggest brew install tmux");
  assert.match(attach.tmuxInstallHint("win32"), /tmux is not needed on Windows/);
});

test("doctor pi path executability: missing / directory / non-executable report exact reasons", { skip: process.platform === "win32" }, () => {
  const dir = tmpDir();
  assert.match(attach.piBinaryProblem(path.join(dir, "missing-pi"), "linux"), /Path does not exist/);
  assert.match(attach.piBinaryProblem(dir, "linux"), /Not an executable file/);
  const plain = path.join(dir, "pi-noexec");
  fs.writeFileSync(plain, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(plain, 0o644);
  assert.match(attach.piBinaryProblem(plain, "linux"), /Missing execute permission/);
  const ok = path.join(dir, "pi-exec");
  fs.writeFileSync(ok, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(ok, 0o755);
  assert.equal(attach.piBinaryProblem(ok, "linux"), "");
  assert.equal(attach.piBinaryProblem("pi", "linux"), "", "PATH sentinel is already verified via spawn");
});

test("doctor pi path executability: Windows accepts only .exe/.cmd/.bat/.com", () => {
  const dir = tmpDir();
  for (const name of ["pi.exe", "pi.cmd", "pi.bat", "pi.com"]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "");
    assert.equal(attach.piBinaryProblem(file, "win32"), "", name);
  }
  const ps1 = path.join(dir, "pi.ps1");
  fs.writeFileSync(ps1, "");
  assert.match(attach.piBinaryProblem(ps1, "win32"), /\.exe \/ \.cmd/);
  assert.match(attach.piBinaryProblem(path.join(dir, "nope.exe"), "win32"), /Path does not exist/);
});

test("--doctor: Linux title says Linux, tmux hint excludes brew, keep-awake row is present", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_DEVICE_TOKEN=tok\nPI_REMOTE_LAUNCHER=tmux\n", "utf8");
  const lines = [];
  const code = await attach.doctorMain({}, envPath, {
    writeOut: (line) => lines.push(String(line)),
    platform: "linux",
    env: { PI_REMOTE_ATTACH_FILE: path.join(dir, "state.json"), PI_REMOTE_PI_BIN: process.execPath },
    probe: async () => ({ ok: true }),
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
  });
  const text = lines.join("\n");
  assert.equal(code, 1, text);
  assert.match(text, /^pi-remote doctor · Linux$/m);
  assert.doesNotMatch(text, /brew install tmux/);
  assert.match(text, /tmux not found;.*apt install -y tmux/);
  assert.ok(lines.some((line) => line.includes("Keep awake")), "Linux doctor report must include a Keep awake row\n" + text);
});

test("--doctor: bad PI_REMOTE_PI_BIN reports fail with reason instead of green pi check", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_DEVICE_TOKEN=tok\nPI_REMOTE_LAUNCHER=tmux\n", "utf8");
  const lines = [];
  const code = await attach.doctorMain({}, envPath, {
    writeOut: (line) => lines.push(String(line)),
    platform: "linux",
    env: { PI_REMOTE_ATTACH_FILE: path.join(dir, "state.json"), PI_REMOTE_PI_BIN: path.join(dir, "missing-pi") },
    probe: async () => ({ ok: true }),
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
  });
  const text = lines.join("\n");
  assert.equal(code, 1, text);
  assert.match(text, /✗ pi path unusable: Path does not exist/);
  assert.doesNotMatch(text, /✓ pi:/);
});

test("findPiInfo: Windows locates pi.exe/.cmd/.bat directly on PATH (visible even when spawn cannot run .cmd)", () => {
  const dir = tmpDir();
  const cmd = path.join(dir, "pi.cmd");
  fs.writeFileSync(cmd, "");
  const info = attach.findPiInfo(() => ({ status: 1, error: new Error("EINVAL") }), { Path: dir }, "win32");
  assert.equal(info.path, cmd);
  assert.equal(info.from, "PATH");
  assert.equal(attach.piBinaryProblem(info.path, "win32"), "", ".cmd is valid executable on Windows");
});

test("displayPathOf: unescapes \\$ for display without touching the raw execution path", () => {
  assert.equal(attach.displayPathOf("/srv/we ird \\$x"), "/srv/we ird $x");
  assert.equal(attach.displayPathOf("/srv/plain $x"), "/srv/plain $x");
  assert.equal(attach.displayPathOf("C:\\work\\$x"), "C:\\work$x", "only unescapes adjacent \\$, keeps Windows separators");
  const { ctl, logs } = makeCtl({ platform: "linux" });
  ctl.writeOut("Launched: " + attach.displayPathOf("/srv/we ird \\$x"));
  assert.match(logs.join("\n"), /Launched: \/srv\/we ird \$x/);
});

// ---------- Crypto Phase 1 (design A section 3): device identity keys / pairing v2 / self-held ACK ----------

const nodeCrypto = require("node:crypto");
const relayUtil = require("../relay/util.js");

test("identity key generation: matches protocol limits, mode 0600, idempotent ensure", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const ctx = attach.ensureDeviceKeys(envPath, { env: {}, deviceId: "dev-1" });
  assert.equal(ctx.created, true);
  assert.equal(ctx.file, path.join(dir, "pi-remote-device.key.json"));
  if (process.platform !== "win32") assert.equal((fs.statSync(ctx.file).mode & 0o777).toString(8), "600");
  const saved = JSON.parse(fs.readFileSync(ctx.file, "utf8"));
  assert.equal(saved.v, 1);
  assert.equal(saved.deviceId, "dev-1");
  assert.equal(saved.sign.alg, "ed25519");
  assert.equal(saved.box.alg, "p256");
  assert.equal(Buffer.from(saved.sign.pub, "base64").length, 44, "Ed25519 spki der matches signPubKeyBytes");
  assert.ok(Buffer.from(saved.box.pub, "base64").length <= 128, "P-256 spki der stays within boxPubKeyBytes");
  const before = fs.readFileSync(ctx.file, "utf8");
  const again = attach.ensureDeviceKeys(envPath, { env: {}, deviceId: "dev-other" });
  assert.equal(again.created, false);
  assert.equal(again.keys.sign.pub, saved.sign.pub, "existing key is never regenerated");
  assert.equal(fs.readFileSync(ctx.file, "utf8"), before, "existing key file is untouched byte-for-byte");
});

test("fingerprint matches relay/util.js (shared algorithm)", () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const fp = attach.keyFingerprint(ctx.keys.sign.pub);
  assert.equal(fp, relayUtil.keyFingerprint(ctx.keys.sign.pub));
  assert.equal(fp.length, 16);
  assert.equal(attach.formatFingerprint(fp), relayUtil.formatFingerprint(fp));
  assert.match(attach.formatFingerprint(fp), /^([0-9a-f]{4} ){3}[0-9a-f]{4}$/);
});

test("PoP: signature on bare code verifies independently (relay method), wrong code fails", () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const pop = attach.signPairPop(ctx.keys, "ABCDEFGH");
  assert.ok(Buffer.from(pop, "base64").length <= 128, "signature stays within signatureMaxBytes");
  const pub = nodeCrypto.createPublicKey({ key: Buffer.from(ctx.keys.sign.pub, "base64"), format: "der", type: "spki" });
  assert.equal(nodeCrypto.verify(null, Buffer.from("ABCDEFGH", "utf8"), pub, Buffer.from(pop, "base64")), true);
  assert.equal(nodeCrypto.verify(null, Buffer.from("ABCDEFGX", "utf8"), pub, Buffer.from(pop, "base64")), false);
});

test("corrupt key file: throws loudly without overwriting (bad JSON / mismatched key pair)", () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const file = path.join(dir, "pi-remote-device.key.json");
  fs.writeFileSync(file, "{not json", "utf8");
  assert.throws(() => attach.loadDeviceKeys(file), /Device key file is corrupted/);
  assert.throws(() => attach.ensureDeviceKeys(envPath, { env: {} }), /Device key file is corrupted/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json", "corrupt file must not be silently overwritten");

  const ctx = attach.ensureDeviceKeys(path.join(dir, "sub", ".env"), { env: {} });
  const tampered = JSON.parse(fs.readFileSync(ctx.file, "utf8"));
  const other = attach.generateDeviceKeys("");
  tampered.sign.pub = other.sign.pub; // mismatched public key
  fs.writeFileSync(ctx.file, JSON.stringify(tampered), "utf8");
  assert.throws(() => attach.loadDeviceKeys(ctx.file), /does not match/);
});

test("ACK storage: round-trip, preserves concurrent edits, idempotent ensure, first-device branches", () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const ack1 = nodeCrypto.randomBytes(32).toString("base64");
  let keys = attach.storeAccountAck(ctx.file, "admin", ack1);
  assert.equal(attach.accountAckOf(keys, "admin"), ack1);
  // Simulate concurrent write from the extension: add another account's ACK on disk; next write must preserve it.
  const onDisk = JSON.parse(fs.readFileSync(ctx.file, "utf8"));
  onDisk.contentKeys.other = "b3RoZXItYWNr";
  fs.writeFileSync(ctx.file, JSON.stringify(onDisk), "utf8");
  keys = attach.storeAccountAck(ctx.file, "second", "c2Vjb25kLWFjaw==");
  assert.equal(attach.accountAckOf(keys, "admin"), ack1);
  assert.equal(attach.accountAckOf(keys, "other"), "b3RoZXItYWNr");
  assert.equal(attach.accountAckOf(keys, "second"), "c2Vjb25kLWFjaw==");

  const gen = attach.ensureAccountAck(ctx.file, keys, "third");
  assert.equal(gen.created, true);
  assert.equal(Buffer.from(gen.ack, "base64").length, 32);
  const again = attach.ensureAccountAck(ctx.file, gen.keys, "third");
  assert.equal(again.created, false);
  assert.equal(again.ack, gen.ack, "existing ACK is never regenerated (prevents split-brain)");

  // finalizePairKeys: if ackFp / grant / hasKeyHolder is present -> do not mint; if all absent -> mint locally.
  const fresh = () => {
    const d = tmpDir();
    return attach.ensureDeviceKeys(path.join(d, ".env"), { env: {} });
  };
  const c1 = fresh();
  attach.finalizePairKeys(c1, { accountId: "admin", ackFp: "0123456789abcdef" });
  assert.equal(attach.accountAckOf(c1.keys, "admin"), "", "must not self-mint when relay already knows an ACK fingerprint");
  const c2 = fresh();
  attach.finalizePairKeys(c2, { accountId: "admin", contentKeyGrant: { to: "x", nonce: "n", ct: "c" } });
  assert.equal(attach.accountAckOf(c2.keys, "admin"), "", "must not self-mint while a grant delivery is in flight");
  const c3 = fresh();
  attach.finalizePairKeys(c3, { accountId: "admin" });
  assert.equal(Buffer.from(attach.accountAckOf(c3.keys, "admin"), "base64").length, 32, "first key device mints and holds ACK");
  const c4 = fresh();
  attach.finalizePairKeys(c4, { accountId: "admin", hasKeyHolder: true });
  assert.equal(attach.accountAckOf(c4.keys, "admin"), "", "must not self-mint when another key holder exists");
  const c5 = fresh();
  attach.finalizePairKeys(c5, { accountId: "admin", hasKeyHolder: false });
  assert.equal(Buffer.from(attach.accountAckOf(c5.keys, "admin"), "base64").length, 32, "hasKeyHolder=false matches absent: first device mints");
});

test("--pair key mode: keyRegistered pairs without token, writes only key path to .env, mints ACK, hides secrets", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://relay:7001\nPI_REMOTE_DEVICE_" + "TOKEN=" + "stale-token" + "\n", "utf8");
  const { FakeWS, seen } = fakeRelaySocket((frame) =>
    frame.type === "pair" ? { type: "pair_result", ok: true, accountId: "admin", deviceId: "dev-key-1", keyRegistered: true } : null,
  );
  const lines = [];
  const code = await attach.pairMain({ pair: "ABCDEFGH", relay: "" }, envPath, {
    WebSocketImpl: FakeWS,
    platform: "darwin",
    env: {},
    writeOut: (l) => lines.push(l),
    writeErr: (l) => lines.push(l),
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(seen[0].keys && seen[0].keys.pop, "pair frame includes keys+pop");
  const vars = attach.parseEnv(fs.readFileSync(envPath, "utf8"));
  assert.equal(vars.PI_REMOTE_DEVICE_ID, "dev-key-1");
  // Phase 4 K-2: this fixture presented a stale token and keys got
  // registered, which is the recognized upgrade case — the token line is
  // removed from .env entirely (not merely blanked).
  assert.equal(vars.PI_REMOTE_DEVICE_TOKEN, undefined, "upgrade removes the old token line from .env");
  const keyFile = path.join(dir, "pi-remote-device.key.json");
  assert.equal(vars.PI_REMOTE_DEVICE_KEY_FILE, keyFile, ".env stores only the key file path");
  const keys = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  assert.equal(keys.deviceId, "dev-key-1", "deviceId written back to key file");
  assert.equal(Buffer.from(keys.contentKeys.admin, "base64").length, 32, "first key device mints ACK");
  const text = lines.join("\n");
  assert.ok(!text.includes(keys.sign.priv), "private key must not appear in output");
  assert.ok(!text.includes(keys.contentKeys.admin), "ACK must not appear in output");
  assert.ok(!text.includes("stale-token"), "old token must not appear in output");
  assert.match(text, /identity key registered/);
});

test("--pair key mode: skips self-minting ACK when relay returns ackFp", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const { FakeWS } = fakeRelaySocket((frame) =>
    frame.type === "pair" ? { type: "pair_result", ok: true, accountId: "admin", deviceId: "dev-key-2", keyRegistered: true, ackFp: "0123456789abcdef" } : null,
  );
  const lines = [];
  const code = await attach.pairMain({ pair: "ABCDEFGH", relay: "ws://r:7001" }, envPath, {
    WebSocketImpl: FakeWS,
    platform: "darwin",
    env: {},
    writeOut: (l) => lines.push(l),
    writeErr: (l) => lines.push(l),
  });
  assert.equal(code, 0, lines.join("\n"));
  const keys = JSON.parse(fs.readFileSync(path.join(dir, "pi-remote-device.key.json"), "utf8"));
  assert.equal(keys.contentKeys, undefined, "does not mint locally when account already has an ACK");
});

test("pair_result dual shape: accepts token reply even when deviceKeys are sent (legacy relay compat)", async () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const tok = fakeRelaySocket(() => ({ type: "pair_result", ok: true, accountId: "admin", deviceId: "d1", deviceToken: "tok-1" }));
  const r1 = await attach.requestPairing({ relay: "ws://r:7001", code: "ABCDEFGH", deviceKeys: ctx.keys, WebSocketImpl: tok.FakeWS, platform: "darwin" });
  assert.deepEqual([r1.ok, r1.deviceToken, !!r1.keyRegistered], [true, "tok-1", false]);
  assert.ok(tok.seen[0].keys.pop, "frame still carries keys (legacy relay ignores unknown fields)");
  const key = fakeRelaySocket(() => ({ type: "pair_result", ok: true, deviceId: "d2", keyRegistered: true, hasKeyHolder: true }));
  const r2 = await attach.requestPairing({ relay: "ws://r:7001", code: "ABCDEFGH", deviceKeys: ctx.keys, WebSocketImpl: key.FakeWS, platform: "darwin" });
  assert.deepEqual([r2.ok, r2.keyRegistered, r2.deviceToken], [true, true, ""], "tokenless key reply succeeds");
  assert.equal(r2.hasKeyHolder, true, "hasKeyHolder propagated as-is");
});

test("--pair key mode: hasKeyHolder=true skips ACK minting and states request-on-online honestly", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const { FakeWS } = fakeRelaySocket((frame) =>
    frame.type === "pair" ? { type: "pair_result", ok: true, accountId: "admin", deviceId: "dev-key-3", keyRegistered: true, hasKeyHolder: true } : null,
  );
  const lines = [];
  const code = await attach.pairMain({ pair: "ABCDEFGH", relay: "ws://r:7001" }, envPath, {
    WebSocketImpl: FakeWS,
    platform: "darwin",
    env: {},
    writeOut: (l) => lines.push(l),
    writeErr: (l) => lines.push(l),
  });
  assert.equal(code, 0, lines.join("\n"));
  const keys = JSON.parse(fs.readFileSync(path.join(dir, "pi-remote-device.key.json"), "utf8"));
  assert.equal(keys.contentKeys, undefined, "no ACK minted or entry created when another key holder exists");
  const text = lines.join("\n");
  assert.match(text, /Another key-holding device already exists/, "message honestly reports missing content key");
  assert.match(text, /request the ACK automatically/, "message explains automatic request when online");
  assert.ok(!text.includes("This device holds the account content key (ACK)"), "must not claim to hold ACK");
});

test("--link key mode: pair_request supplies code + keys/pop, checkDigits comes only from relay", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const ctx = attach.ensureDeviceKeys(envPath, { env: {} });
  const seen = [];
  class LinkWS {
    constructor() {
      this.handlers = {};
      setImmediate(() => this.handlers.open && this.handlers.open());
    }
    on(ev, fn) {
      this.handlers[ev] = fn;
    }
    send(data) {
      const frame = JSON.parse(data);
      seen.push(frame);
      if (frame.type === "pair_request") {
        // Relay adopts device-generated code and returns display format + SAS checkDigits.
        const disp = frame.code.slice(0, 4) + "-" + frame.code.slice(4);
        setImmediate(() => this.handlers.message(JSON.stringify({ type: "pair_request_result", ok: true, code: disp, expiresAt: Date.now() + 60000, checkDigits: "07" })));
        setImmediate(() => this.handlers.message(JSON.stringify({ type: "pair_result", ok: true, accountId: "admin", deviceId: "dev-link", keyRegistered: true })));
      }
    }
    close() {}
  }
  let shown = null;
  const r = await attach.requestLinkAttempt({
    relay: "ws://r:7001",
    deviceKeys: ctx.keys,
    WebSocketImpl: LinkWS,
    platform: "darwin",
    onCode: (info) => {
      shown = info;
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.keyRegistered, true);
  assert.match(seen[0].code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/, "key-bearing request supplies bare alphabet code");
  assert.equal(seen[0].keys.signPub, ctx.keys.sign.pub);
  const pub = nodeCrypto.createPublicKey({ key: Buffer.from(seen[0].keys.signPub, "base64"), format: "der", type: "spki" });
  assert.equal(nodeCrypto.verify(null, Buffer.from(seen[0].code, "utf8"), pub, Buffer.from(seen[0].keys.pop, "base64")), true, "pop signs the supplied code");
  assert.equal(shown.code, seen[0].code, "relay adopted device code");
  assert.equal(shown.checkDigits, "07", "checkDigits comes from relay");
});

test("--pair: display-format code (XXXX-XXXX) is normalized before signing pop", async () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const { FakeWS, seen } = fakeRelaySocket(() => ({ type: "pair_result", ok: true, deviceId: "d3", deviceToken: "t3" }));
  const r = await attach.requestPairing({ relay: "ws://r:7001", code: "abcd-efgh", deviceKeys: ctx.keys, WebSocketImpl: FakeWS, platform: "darwin" });
  assert.equal(r.ok, true);
  assert.equal(seen[0].code, "ABCDEFGH", "frame carries normalized bare code");
  const pub = nodeCrypto.createPublicKey({ key: Buffer.from(seen[0].keys.signPub, "base64"), format: "der", type: "spki" });
  assert.equal(nodeCrypto.verify(null, Buffer.from("ABCDEFGH", "utf8"), pub, Buffer.from(seen[0].keys.pop, "base64")), true);
});

test("--doctor: shows identity key fingerprint without printing private key or ACK; reports missing key", async () => {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=d1\n", "utf8");
  const baseOpts = (lines) => ({
    writeOut: (l) => lines.push(String(l)),
    platform: "darwin",
    env: { PI_REMOTE_ATTACH_FILE: path.join(dir, "state.json"), PI_REMOTE_PI_BIN: process.execPath },
    probe: async () => ({ ok: true }),
    spawnSyncImpl: () => ({ status: 0, stdout: "", stderr: "" }),
  });
  const lines1 = [];
  await attach.doctorMain({}, envPath, baseOpts(lines1));
  assert.ok(lines1.some((l) => l.includes("Device identity key") && l.includes("Not generated yet")), lines1.join("\n"));

  const ctx = attach.ensureDeviceKeys(envPath, { env: {} });
  attach.storeAccountAck(ctx.file, "admin", nodeCrypto.randomBytes(32).toString("base64"));
  const keysNow = attach.loadDeviceKeys(ctx.file);
  const lines2 = [];
  await attach.doctorMain({}, envPath, baseOpts(lines2));
  const text = lines2.join("\n");
  assert.ok(text.includes("Device identity key") && text.includes(attach.formatFingerprint(attach.keyFingerprint(keysNow.sign.pub))), text);
  assert.ok(text.includes("Account content key"), text);
  assert.ok(!text.includes(keysNow.sign.priv), "private key must not appear in doctor output");
  assert.ok(!text.includes(keysNow.contentKeys.admin), "ACK must not appear in doctor output");
});

test("key-mode auth frame and challenge signature: sets crypto.auth, omits token, matches relay authPayload", () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const frame = attach.attachKeyAuthFrame({ deviceId: "dev-1", keys: ctx.keys, platform: "darwin", clientNonce: "Y2xpZW50LW5vbmNlLTE2Yg==" });
  assert.equal(frame.type, "auth");
  assert.equal(frame.role, "local");
  assert.ok(frame.caps.includes("crypto.auth"));
  assert.ok(frame.caps.includes("session.files"), "existing caps preserved");
  assert.equal(frame.keyFp, attach.keyFingerprint(ctx.keys.sign.pub));
  assert.equal("deviceToken" in frame, false, "keyFp challenge auth must omit deviceToken");
  assert.equal("token" in frame, false);
  // Verify independently using relay/pairing.js authPayload layout.
  const relayNonce = nodeCrypto.randomBytes(32);
  const clientNonce = Buffer.from(frame.clientNonce, "base64");
  const sig = attach.signAuthResponse(ctx.keys, "dev-1", relayNonce.toString("base64"), frame.clientNonce);
  const payload = Buffer.concat([Buffer.from("pi-remote-auth-v1", "utf8"), Buffer.from("dev-1", "utf8"), relayNonce, clientNonce]);
  const pub = nodeCrypto.createPublicKey({ key: Buffer.from(ctx.keys.sign.pub, "base64"), format: "der", type: "spki" });
  assert.equal(nodeCrypto.verify(null, payload, pub, Buffer.from(sig, "base64")), true);
});

test("attach key mode: answers auth_challenge with auth_response; keyless controller ignores it", () => {
  const dir = tmpDir();
  const ctx = attach.ensureDeviceKeys(path.join(dir, ".env"), { env: {} });
  const { ctl, frames } = makeCtl({ deviceKeys: ctx.keys });
  ctl.pendingClientNonce = attach.newClientNonce();
  const relayNonce = nodeCrypto.randomBytes(32);
  ctl.handleMessage({ type: "auth_challenge", nonce: relayNonce.toString("base64"), expiresAt: Date.now() + 10000 });
  const resp = frames.find((f) => f.type === "auth_response");
  assert.ok(resp, "key-mode controller must reply to challenge");
  const payload = Buffer.concat([Buffer.from("pi-remote-auth-v1", "utf8"), Buffer.from("dev-1", "utf8"), relayNonce, Buffer.from(ctl.pendingClientNonce, "base64")]);
  const pub = nodeCrypto.createPublicKey({ key: Buffer.from(ctx.keys.sign.pub, "base64"), format: "der", type: "spki" });
  assert.equal(nodeCrypto.verify(null, payload, pub, Buffer.from(resp.sig, "base64")), true);
  ctl.handleMessage({ type: "auth_result", ok: true, auth: "key", deviceId: "dev-1" });
  assert.equal(ctl.authed, true);
  assert.equal(ctl.authMode, "key");
  ctl.shutdown();

  const plain = makeCtl();
  plain.ctl.handleMessage({ type: "auth_challenge", nonce: relayNonce.toString("base64"), expiresAt: Date.now() + 10000 });
  assert.equal(plain.frames.some((f) => f.type === "auth_response"), false, "keyless controller must not reply");
  plain.ctl.shutdown();
});

// ── Crypto Phase 3: session_archive producer sealing ─────────────────────
// Independent unwrap of the pinned ACK envelope layout -- base64 of
// nonce(12) || ciphertext || tag(16) -- using raw node:crypto only, never a
// producer helper, so a layout drift on either side fails here instead of
// round-tripping silently.
function openAckText(ack, ctB64) {
  const raw = Buffer.from(ctB64, "base64");
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", ack, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

const ARCHIVE_ACK = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
const ARCHIVE_ACK_B64 = ARCHIVE_ACK.toString("base64");
const MARKER_FIRST = "MARKER-FIRST looking for the launch checklist";
const MARKER_BODY = "MARKER-BODY the checklist is sealed and shipped";

function sampleArchive() {
  return {
    id: "sess-sealed-1",
    path: "C:\\sess\\t_sess-sealed-1.jsonl",
    cwd: "D:\\work\\app",
    name: "sealed chat",
    firstMessage: MARKER_FIRST,
    messageCount: 2,
    modified: "2024-01-01T00:00:00.000Z",
    sizeBytes: 1234,
    createdAt: 1700000000000,
    updatedAt: 1700000000001,
    parentSession: "p1",
    truncated: false,
    omitted: 0,
    messages: [
      { id: "m1", role: "user", text: MARKER_FIRST, timestamp: 1700000000001 },
      { id: "m2", role: "assistant", text: MARKER_BODY, timestamp: 1700000000002 },
    ],
  };
}

test("archiveWireBody: no ACK keeps the plaintext wire form byte-identical", () => {
  const archive = sampleArchive();
  const wired = attach.archiveWireBody(archive, null);
  assert.equal(JSON.stringify(wired), JSON.stringify(attach.archiveBody(archive)));
  assert.deepEqual(wired, attach.archiveBody(archive));
});

test("archiveWireBody: with an ACK the blob and firstMessage are sealed, metadata stays readable", () => {
  const archive = sampleArchive();
  const sealed = attach.archiveWireBody(archive, ARCHIVE_ACK);
  assert.equal(sealed.enc, 1);
  assert.equal(typeof sealed.ct, "string");
  assert.deepEqual(sealed.messages, [], "the outside carries an empty messages array; the body lives in the blob");
  const wire = JSON.stringify(sealed);
  assert.ok(!wire.includes("MARKER-FIRST") && !wire.includes("MARKER-BODY"), "no corpus plaintext anywhere in the sealed payload");
  // Tier-b metadata stays in the clear; local-only fields are still stripped.
  assert.equal(sealed.id, "sess-sealed-1");
  assert.equal(sealed.cwd, "D:\\work\\app");
  assert.equal(sealed.name, "sealed chat");
  assert.equal(sealed.messageCount, 2);
  assert.equal(sealed.path, undefined);
  assert.equal(sealed.sizeBytes, undefined);
  // Independent unwrap recovers the exact original message list.
  const parsed = JSON.parse(openAckText(ARCHIVE_ACK, sealed.ct));
  assert.deepEqual(parsed, { messages: attach.archiveBody(archive).messages });
  // firstMessage travels as its own ACK envelope { enc:1, ct }.
  assert.equal(typeof sealed.firstMessage, "object");
  assert.equal(sealed.firstMessage.enc, 1);
  assert.equal(openAckText(ARCHIVE_ACK, sealed.firstMessage.ct), MARKER_FIRST);
  // A wrong key cannot open either envelope.
  const other = Buffer.alloc(32, 9);
  assert.throws(() => openAckText(other, sealed.ct));
  assert.throws(() => openAckText(other, sealed.firstMessage.ct));
  // The local archive object is never mutated by sealing.
  assert.equal(archive.firstMessage, MARKER_FIRST);
  assert.equal(archive.messages.length, 2);
  assert.equal(archive.messages[1].text, MARKER_BODY);
});

function writeMarkerSessionFile(root, id) {
  const dir = path.join(root, "--proj--");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "1700000000000_" + id + ".jsonl");
  const lines = [
    JSON.stringify({ type: "session", id, cwd: path.join(os.tmpdir(), "proj"), timestamp: 1700000000000 }),
    JSON.stringify({ type: "message", id: "m1", timestamp: 1700000000001, message: { role: "user", content: MARKER_FIRST } }),
    JSON.stringify({ type: "message", id: "m2", timestamp: 1700000000002, message: { role: "assistant", content: MARKER_BODY } }),
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("session_archive flow: a device holding the ACK publishes sealed archives", async (t) => {
  const root = tmpSessionRoot(t);
  writeMarkerSessionFile(root, "sealed-flow");
  const { ctl, frames } = p9Ctl({ deviceKeys: { contentKeys: { admin: ARCHIVE_ACK_B64 } } });
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const frame = frames.find((f) => f.type === "session_archive" && f.session && f.session.id === "sealed-flow");
  assert.ok(frame, "archive frame was published");
  assert.equal(frame.session.enc, 1);
  assert.ok(!JSON.stringify(frame).includes("MARKER-"), "no corpus plaintext in the whole frame");
  const parsed = JSON.parse(openAckText(ARCHIVE_ACK, frame.session.ct));
  assert.deepEqual(parsed.messages.map((m) => m.text), [MARKER_FIRST, MARKER_BODY]);
  assert.equal(frame.session.firstMessage.enc, 1);
  assert.equal(openAckText(ARCHIVE_ACK, frame.session.firstMessage.ct), MARKER_FIRST);
  ctl.shutdown();
});

test("session_archive flow: an ACK persisted to the key file after startup is picked up", async (t) => {
  const root = tmpSessionRoot(t);
  writeMarkerSessionFile(root, "sealed-late");
  const dir = tmpDir();
  const keyFile = path.join(dir, "pi-remote-device.key.json");
  const keys = attach.generateDeviceKeys("dev-1");
  keys.contentKeys = { admin: ARCHIVE_ACK_B64 };
  attach.writeDeviceKeyFile(keyFile, keys);
  // The window started with no keys at all; the ACK only exists in the file
  // (the extension persisted it there after a content_key_grant).
  const { ctl, frames } = p9Ctl({ deviceKeys: null, keyFilePath: keyFile });
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const frame = frames.find((f) => f.type === "session_archive" && f.session && f.session.id === "sealed-late");
  assert.ok(frame, "archive frame was published");
  assert.equal(frame.session.enc, 1, "fresh key-file read finds the ACK and seals");
  assert.ok(!JSON.stringify(frame).includes("MARKER-"));
  ctl.shutdown();
});

test("session_archive flow: a legacy token device keeps publishing plaintext archives", async (t) => {
  const root = tmpSessionRoot(t);
  writeMarkerSessionFile(root, "plain-flow");
  const { ctl, frames } = p9Ctl();
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const frame = frames.find((f) => f.type === "session_archive" && f.session && f.session.id === "plain-flow");
  assert.ok(frame, "archive frame was published");
  assert.equal(frame.session.enc, undefined);
  assert.equal(frame.session.firstMessage, MARKER_FIRST);
  assert.deepEqual(frame.session.messages.map((m) => m.text), [MARKER_FIRST, MARKER_BODY]);
  ctl.shutdown();
});

// ── Crypto Phase 3 follow-up: session_manifest preview sealing ──────────
// The manifest row's firstMessage is a body slice: with an ACK it leaves as
// an ACK envelope in firstMessageEnc (the extension's field and shape) and
// the plaintext preview is nulled; without an ACK the row is untouched.

test("manifestWireRow: no ACK keeps the manifest row byte-identical", () => {
  const archive = sampleArchive();
  const wired = attach.manifestWireRow(archive, null);
  const plain = require("../deploy/session-library.cjs").manifestRow(archive);
  assert.equal(JSON.stringify(wired), JSON.stringify(plain));
  assert.deepEqual(wired, plain);
  assert.equal(wired.firstMessage, MARKER_FIRST);
  assert.equal(wired.firstMessageEnc, undefined);
});

test("manifestWireRow: with an ACK the preview is sealed into firstMessageEnc and nulled in the clear", () => {
  const archive = sampleArchive();
  const row = attach.manifestWireRow(archive, ARCHIVE_ACK);
  assert.equal(row.firstMessage, null, "the plaintext preview never crosses");
  assert.equal(typeof row.firstMessageEnc, "object");
  assert.equal(row.firstMessageEnc.enc, 1);
  // Independent unwrap recovers the preview exactly.
  assert.equal(openAckText(ARCHIVE_ACK, row.firstMessageEnc.ct), MARKER_FIRST);
  assert.ok(!JSON.stringify(row).includes("MARKER-"), "no preview plaintext anywhere in the row");
  // Tier-b metadata stays in the clear.
  assert.equal(row.id, archive.id);
  assert.equal(row.cwd, archive.cwd);
  assert.equal(row.messageCount, archive.messageCount);
  // A wrong key cannot open the envelope.
  assert.throws(() => openAckText(Buffer.alloc(32, 9), row.firstMessageEnc.ct));
  // A row without a preview stays clean even with an ACK.
  const bare = attach.manifestWireRow({ ...archive, firstMessage: null }, ARCHIVE_ACK);
  assert.equal(bare.firstMessage, null);
  assert.equal(bare.firstMessageEnc, undefined);
});

test("session_manifest flow: a device holding the ACK publishes sealed manifest previews", async (t) => {
  const root = tmpSessionRoot(t);
  writeMarkerSessionFile(root, "sealed-manifest");
  const { ctl, frames } = p9Ctl({ deviceKeys: { contentKeys: { admin: ARCHIVE_ACK_B64 } } });
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const frame = frames.find((f) => f.type === "session_manifest");
  assert.ok(frame, "manifest frame was published");
  const row = frame.sessions.find((s) => s.id === "sealed-manifest");
  assert.ok(row, "manifest carries the marker session row");
  assert.equal(row.firstMessage, null);
  assert.equal(row.firstMessageEnc.enc, 1);
  assert.equal(openAckText(ARCHIVE_ACK, row.firstMessageEnc.ct), MARKER_FIRST);
  assert.ok(!JSON.stringify(frame).includes("MARKER-"), "no preview plaintext anywhere in the manifest frame");
  ctl.shutdown();
});

test("session_manifest flow: a legacy token device keeps plaintext manifest previews", async (t) => {
  const root = tmpSessionRoot(t);
  writeMarkerSessionFile(root, "plain-manifest");
  const { ctl, frames } = p9Ctl();
  ctl.publishLibrary();
  await new Promise((r) => setTimeout(r, 120));
  const frame = frames.find((f) => f.type === "session_manifest");
  assert.ok(frame, "manifest frame was published");
  const row = frame.sessions.find((s) => s.id === "plain-manifest");
  assert.ok(row, "manifest carries the marker session row");
  assert.equal(row.firstMessage, MARKER_FIRST);
  assert.equal(row.firstMessageEnc, undefined);
  ctl.shutdown();
});

/* ---- Startup gate: a usable device key file counts as a credential ----
 * Regression (found by real end-to-end testing of a clean keyed install):
 * key-paired devices are issued NO token (PI_REMOTE_DEVICE_TOKEN stays
 * empty), so main()'s old gate (!cfg.token && !cfg.deviceToken) refused
 * them with "please pair first" even though they ARE paired. These tests
 * pin the gate predicate: key file for the same deviceId passes; missing,
 * corrupt, or different-deviceId key files still refuse; token devices are
 * unaffected. */

function keyGateFixture(t, { deviceId = "dev-key-gate", keyDeviceId = deviceId, envExtra = [], keyMode = "valid" } = {}) {
  const dir = tmpDir();
  const envPath = path.join(dir, ".env");
  const lines = [`PI_REMOTE_DEVICE_ID=${deviceId}`, "PI_REMOTE_RELAY=ws://127.0.0.1:7001", ...envExtra];
  fs.writeFileSync(envPath, lines.join("\n") + "\n");
  // deviceKeyFilePath() consults the process env var first; pin it off so
  // the fixture's default location (next to the .env file) is what resolves.
  const prev = process.env.PI_REMOTE_DEVICE_KEY_FILE;
  delete process.env.PI_REMOTE_DEVICE_KEY_FILE;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_REMOTE_DEVICE_KEY_FILE;
    else process.env.PI_REMOTE_DEVICE_KEY_FILE = prev;
  });
  if (keyMode !== "missing") {
    const keyPath = attach.deviceKeyFilePath(envPath);
    if (keyMode === "corrupt") fs.writeFileSync(keyPath, "{not a key file");
    else attach.writeDeviceKeyFile(keyPath, attach.generateDeviceKeys(keyDeviceId));
  }
  return { dir, envPath };
}

// The exact credential half of main()'s startup gate, composed from the
// real loadConfig + hasUsableDeviceKey (deviceId presence is gated earlier
// in main and always set in these fixtures).
function startupGateRefuses(envPath) {
  const cfg = attach.loadConfig(envPath, {});
  return !cfg.relay || (!cfg.token && !cfg.deviceToken && !attach.hasUsableDeviceKey(envPath, cfg.deviceId));
}

test("startup gate: key-paired device with no tokens passes via its key file", (t) => {
  const { envPath } = keyGateFixture(t);
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(cfg.token, "");
  assert.equal(cfg.deviceToken, "");
  assert.equal(attach.hasUsableDeviceKey(envPath, cfg.deviceId), true);
  assert.equal(startupGateRefuses(envPath), false, "keyed install must not be refused as unpaired");
});

test("startup gate: key file issued for a different deviceId does not pass", (t) => {
  const { envPath } = keyGateFixture(t, { keyDeviceId: "dev-someone-else" });
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(attach.hasUsableDeviceKey(envPath, cfg.deviceId), false);
  assert.equal(startupGateRefuses(envPath), true);
});

test("startup gate: no key file and no tokens still refuses", (t) => {
  const { envPath } = keyGateFixture(t, { keyMode: "missing" });
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(attach.hasUsableDeviceKey(envPath, cfg.deviceId), false);
  assert.equal(startupGateRefuses(envPath), true);
});

test("startup gate: corrupt key file does not pass and does not throw", (t) => {
  const { envPath } = keyGateFixture(t, { keyMode: "corrupt" });
  const cfg = attach.loadConfig(envPath, {});
  assert.equal(attach.hasUsableDeviceKey(envPath, cfg.deviceId), false);
  assert.equal(startupGateRefuses(envPath), true);
});

test("startup gate: token device without any key file still passes (unchanged)", (t) => {
  const { envPath } = keyGateFixture(t, { keyMode: "missing", envExtra: ["PI_REMOTE_DEVICE_TOKEN=tok-1"] });
  assert.equal(attach.hasUsableDeviceKey(envPath, "dev-key-gate"), false);
  assert.equal(startupGateRefuses(envPath), false, "device-token installs keep passing exactly as before");
});

/* ---------------- B-4: attach restart adopts live pi ---------------- */

const B4_START = "/kit/deploy/start-pi.sh";

/** Fake tmux: panes maps session name -> {cwd, dead, start}; backs list-panes and tmuxAlive. */
function makeLinuxCtl({ panes = [], extra = {} } = {}) {
  const dir = tmpDir();
  const ws = tmpDir();
  const live = new Map(panes.map((p) => [p.name, p]));
  const spawned = [];
  const logs = [];
  const spawnSyncImpl = (file, args) => {
    if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4\n", stderr: "" };
    if (args[0] === "list-panes" && args.includes("-a")) {
      const lines = [...live.values()].map((p) => `${p.name}\t${p.cwd}\t${p.dead ? 1 : 0}\t${p.start}`);
      return { status: 0, stdout: lines.length ? lines.join("\n") + "\n" : "", stderr: "" };
    }
    if (args[0] === "list-panes") {
      const t = args.find((a) => typeof a === "string" && a.startsWith("="));
      const p = t ? live.get(t.slice(1)) : null;
      if (!p) return { status: 1, stdout: "", stderr: "can't find session" };
      return { status: 0, stdout: p.dead ? "1\n" : "0\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const ctl = new attach.AttachController({
    platform: "linux",
    launcher: "tmux",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-l1",
    accountId: "admin",
    deviceName: "Linux",
    projects: [ws],
    dirs: [ws],
    attachFile: path.join(dir, "remote-attach.json"),
    maxHours: 12,
    existsDir: () => true,
    exitHome: dir,
    launchWaitMs: 0,
    spawnSyncImpl,
    spawnImpl: (file, args, opts) => {
      spawned.push({ file, args, opts });
      return { unref() {}, on() {} };
    },
    sessionLookup: async (id) =>
      id === "sess-1" ? { id: "sess-1", path: path.join(ws, "2026-01-01T00-00-00_sess-1.jsonl"), cwd: ws, deleted: false } : null,
    writeOut: (line) => logs.push(String(line)),
    exit: () => {},
    status: false,
    ...extra,
  });
  return { ctl, live, spawned, logs, dir, ws };
}

test("B-4 parseLivePiPanes: matches only attach-named live start-pi panes and parses --session", () => {
  const stdout = [
    `pi-app-mr2k4x8zab12\t/srv/app\t0\t"/usr/bin/env" "PI_REMOTE_X=1" "/bin/bash" "${B4_START}" "--session" "/srv/s/2026-01-01_sess-1.jsonl"`,
    `pi-app-mr2k4x8zab34\t/srv/app\t0\t"/bin/bash" "${B4_START}"`,
    `pi-app-mr2k4x8zab56\t/srv/app\t1\t"/bin/bash" "${B4_START}"`, // dead pane (remain-on-exit) ignored
    `pi-manual-abcdefghij\t/srv/app\t0\t"/bin/bash" "${B4_START}"`, // suffix too short: not attach naming
    `pi-app-mr2k4x8zab78\t/srv/app\t0\t"pi"`, // name matches but not started via start-pi
    `work\t/srv/app\t0\t"/bin/bash" "${B4_START}"`, // wrong name
    "garbage line without tabs",
    "",
  ].join("\n");
  const panes = attach.parseLivePiPanes(stdout);
  assert.deepEqual(
    panes.map((p) => [p.tmuxSession, p.cwd, p.sessionPath]),
    [
      ["pi-app-mr2k4x8zab12", "/srv/app", "/srv/s/2026-01-01_sess-1.jsonl"],
      ["pi-app-mr2k4x8zab34", "/srv/app", ""],
    ],
  );
  assert.equal(attach.sessionIdFromSessionPath("/x/2026-01-01T00-00-00_sess-1.jsonl"), "sess-1");
  assert.equal(attach.sessionIdFromSessionPath("/x/sess-1.jsonl"), "sess-1");
  assert.equal(attach.sessionIdFromSessionPath("/x/notes.txt"), "");
});

test("B-4 adoption flow: live pi in workspace -> already_running; bootDirs does not spawn", async () => {
  const fixture = makeLinuxCtl({ panes: [] });
  const { ctl, live, spawned, logs, ws } = fixture;
  live.set("pi-app-mr2k4x8zab12", { name: "pi-app-mr2k4x8zab12", cwd: ws, dead: false, start: `"/bin/bash" "${B4_START}"` });
  const plan = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, "already_running");
  const rec = ctl.spawnedByCwd.get(attach.normalizeDir(ws, "linux"));
  assert.ok(rec && rec.adopted === true && rec.tmuxSession === "pi-app-mr2k4x8zab12", "adopted record includes adopted flag and tmux session name");
  await ctl.bootDirs();
  assert.equal(spawned.length, 0, "bootDirs did not spawn a new pi");
  assert.ok(logs.some((l) => l.includes("Already running (skipped)")), logs.join("\n"));
});

test("B-4 adoption checks liveness, not age: old live pi blocks relaunch until dead", async () => {
  const { ctl, live, ws } = makeLinuxCtl({ panes: [] });
  live.set("pi-app-mr2k4x8zab12", { name: "pi-app-mr2k4x8zab12", cwd: ws, dead: false, start: `"/bin/bash" "${B4_START}"` });
  const first = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(first.status, "already_running");
  const key = attach.normalizeDir(ws, "linux");
  ctl.spawnedByCwd.get(key).at = Date.now() - 60 * 60 * 1000; // adopted 1h ago (well past SPAWN_CLAIM_MS)
  ctl._adoptAt = 0; // bypass discovery throttle
  const second = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(second.status, "already_running", "adopted checks tmux liveness, not the 10-minute age cap");
  live.get("pi-app-mr2k4x8zab12").dead = true; // pi actually exited
  ctl._adoptAt = 0;
  const third = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(third.status, "spawn", "relaunch allowed once dead");
  assert.equal(ctl.spawnedByCwd.has(key), false, "dead adoption cleared");
});

test("B-4 sessionId adoption: --session pi blocks duplicate launch by sessionId", async () => {
  const { ctl, live, ws } = makeLinuxCtl({ panes: [] });
  const sessionPath = path.join(ws, "2026-01-01T00-00-00_sess-1.jsonl");
  live.set("pi-app-mr2k4x8zab12", {
    name: "pi-app-mr2k4x8zab12",
    cwd: ws,
    dead: false,
    start: `"/bin/bash" "${B4_START}" "--session" "${sessionPath}"`,
  });
  const plan = await ctl.planLaunch({ sessionId: "sess-1", source: "remote" });
  assert.equal(plan.ok, true);
  assert.equal(plan.status, "already_running");
  assert.ok(ctl.spawnedBySession.get("sess-1")?.adopted === true);
});

test("B-4 relay room flap preserves adoption: online->offline keeps adoption and status count", async () => {
  const { ctl, live, ws } = makeLinuxCtl({ panes: [] });
  live.set("pi-app-mr2k4x8zab12", { name: "pi-app-mr2k4x8zab12", cwd: ws, dead: false, start: `"/bin/bash" "${B4_START}"` });
  await ctl.planLaunch({ cwd: ws, source: "remote" }); // trigger adoption
  const key = attach.normalizeDir(ws, "linux");
  assert.ok(ctl.spawnedByCwd.has(key));
  // Room flaps online then offline: non-adopted claims drop here; live adopted claims stay.
  ctl.observeRooms([{ id: "room-1", cwd: ws, online: true, deviceId: "dev-l1" }]);
  ctl.observeRooms([]);
  assert.ok(ctl.spawnedByCwd.has(key), "adoption persists after room goes offline");
  const plan = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(plan.status, "already_running");
  // Status line counts live adopted pi even when relay reports 0 online rooms.
  ctl.connected = true;
  ctl.authed = true;
  ctl.expiresAt = Date.now() + 3600_000;
  assert.equal(ctl.activeSessionCount(), 1);
  assert.match(ctl.statusLine(), /1 active session\b/);
  // Does not double-count once the room is online.
  ctl.observeRooms([{ id: "room-1", cwd: ws, online: true, deviceId: "dev-l1" }]);
  assert.equal(ctl.activeSessionCount(), 1);
});

test("B-4 adoption scope: pi outside this window's dirs/projects is not adopted and spawns normally", async () => {
  const { ctl, live, ws } = makeLinuxCtl({ panes: [] });
  const other = tmpDir();
  live.set("pi-other-mr2k4x8zab12", { name: "pi-other-mr2k4x8zab12", cwd: other, dead: false, start: `"/bin/bash" "${B4_START}" "--session" "${other}/2026-01-01_other-room.jsonl"` });
  const adopted = ctl.adoptLivePi();
  assert.equal(ctl.spawnedBySession.has("other-room"), false);
  assert.equal(adopted, 0, "does not adopt another install's pi");
  const plan = await ctl.planLaunch({ cwd: ws, source: "remote" });
  assert.equal(plan.status, "spawn");
});

test("no default 12-hour limit: maxHours/expiresAt are null, no expiry timer, no remaining/expires text", async () => {
  const parsed = attach.parseArgs([]);
  assert.equal(parsed.maxHours, null);
  assert.equal(parsed.maxHoursExplicit, false);
  const attachEnv = require("../deploy/lib/attach-env.cjs");
  assert.equal(attachEnv.DEFAULT_MAX_HOURS, null);

  const dir = tmpDir();
  const attachFile = path.join(dir, "remote-attach.json");
  const ctl = new attach.AttachController({
    deviceId: "dev-nolimit",
    accountId: "admin",
    relay: "ws://127.0.0.1:7001",
    token: "tok",
    attachFile,
    dirs: [dir],
    now: () => 1_000_000,
  });
  assert.equal(ctl.maxHours, null);
  assert.equal(ctl.expiresAt, null);
  assert.equal(ctl.expiryTimer, null);

  ctl.writeState();
  const saved = JSON.parse(fs.readFileSync(attachFile, "utf8"));
  assert.equal("expiresAt" in saved, false);

  const inspected = attachEnv.inspectAttachWindow(attachFile, { now: 1_000_000 + 48 * 3600 * 1000, alive: () => true });
  assert.equal(inspected.running, true);
  assert.equal(inspected.remainingMs, null);

  const statusLine = attach.statusText({
    connected: true,
    reconnecting: false,
    expiresAt: null,
    now: 1_000_000,
    activeCount: 1,
    viewer: "http://127.0.0.1:7002/",
  });
  assert.doesNotMatch(statusLine, /remaining/i);
  assert.match(statusLine, /Device connected · 1 active session\b/);

  const reg = ctl.registerFrame();
  assert.equal(reg.device.windowExpiresAt, null);

  const { createJiti } = require("jiti");
  const jiti = createJiti(__filename, { interopDefault: false });
  const ext = await jiti.import("../extension/src/diag.ts");
  assert.equal(ext.evaluateAttachWindow(saved, { PI_REMOTE_DEVICE_ID: "dev-nolimit" }, 1_000_000 + 48 * 3600 * 1000, () => true).ok, true);
  assert.equal(ext.evaluateAttachWindow({ ...saved, expiresAt: null }, { PI_REMOTE_DEVICE_ID: "dev-nolimit" }, 1_000_000 + 48 * 3600 * 1000, () => true).ok, true);
  const diag = ext.attachDiagState({ PI_REMOTE_ATTACH_FILE: attachFile, PI_REMOTE_DEVICE_ID: "dev-nolimit" }, 1_000_000);
  assert.equal("expiresAt" in diag, false);

  const hostDiag = await jiti.import("../ui/src/pi/model/hostDiag.ts");
  const rows = hostDiag.hostDiagSectionsOf({
    piVersion: null,
    nodeVersion: null,
    extensionVersion: null,
    platform: null,
    arch: null,
    attach: { active: true, expiresAt: null, deviceId: "dev-nolimit" },
    tap: null,
    recentErrors: [],
    logTail: "",
  });
  assert.equal(rows.attach.some(([label]) => label === "Expires"), false);
});

test("clock change: a wall clock rollback cannot keep a lost attach channel alive for hours", () => {
  const { ctl } = makeCtl();
  let dropped = 0;
  ctl.ws = { readyState: 1, ping() {}, terminate() { dropped++; } };
  ctl.connected = true;
  ctl.authed = true;
  ctl.scheduleReconnect = () => {};
  ctl.lastTick = ctl.lastSeen = 1700000000000;
  const corrected = ctl.lastSeen - 7200000;
  const results = [];
  try {
    for (let i = 0; i <= 8; i++) results.push(ctl.checkLiveness(corrected + i * 10000));
    assert.equal(results[0], "ok");
    assert.ok(results.includes("ping"));
    assert.equal(results.at(-1), "dead");
    assert.equal(dropped, 1);
  } finally { ctl.shutdown(); }
});

test("a clock jump cannot expire a window during wake, reconnect, open or a queued message", () => {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  const all = [];
  try {
    for (const path of ["wake", "connect", "open", "message"]) {
      let requests = 0, opens = 0, closed = 0;
      const sockets = [];
      class WS {
        constructor() { this.handlers = {}; sockets.push(this); }
        on(name, handler) { this.handlers[name] = handler; }
        send() { opens++; }
        close() { closed++; }
      }
      const { ctl } = makeCtl({ WebSocketImpl: WS, maxHours: 1 });
      all.push(ctl);
      ctl.ws = null;
      ctl.handleMessage = () => { requests++; };
      ctl.connected = false;
      if (path !== "connect") ctl.connect();
      if (path === "message" || path === "wake") sockets[0].handlers.open();
      const before = opens;
      ctl.lastTick = now;
      now += 30 * 24 * 3600 * 1000;
      if (path === "wake") ctl.checkLiveness(now);
      if (path === "connect") ctl.connect();
      if (path === "open") sockets[0].handlers.open();
      if (path === "message") sockets[0].handlers.message('{"type":"room_list"}');
      assert.equal(requests, path === "message" ? 1 : 0);
      assert.equal(opens, before + (path === "open" ? 1 : 0));
      assert.equal(ctl.closing, false, path);
      assert.equal(ctl.expiresAt, null);
      assert.equal(!!ctl.reconnectTimer, path === "wake");
      assert.equal(sockets.length, 1);
      assert.equal(closed, path === "wake" ? 1 : 0);
    }
  } finally { Date.now = real; for (const ctl of all) ctl.shutdown(); }
});

test("catalog recovery reports fresh on-disk metadata only on the negotiated device", async t => {
  const root = tmpSessionRoot(t);
  writeSessionFile(root, "fresh");
  const { ctl, frames } = p9Ctl();
  const request = { type: "session_resync", deviceId: ctl.deviceId, resyncId: "7a".repeat(16) };
  ctl.handleMessage(request);
  assert(!ctl.libraryScan);
  ctl.resyncEnabled = true;
  for (const bad of [{ deviceId: "foreign" }, { resyncId: "bad" }]) {
    ctl.handleMessage({ ...request, ...bad });
    assert(!ctl.libraryScan);
  }
  ctl.handleMessage(request);
  const active = ctl.libraryScan;
  assert(active);
  ctl.handleMessage(request);
  assert.equal(ctl.libraryScan, active);
  await active.promise;
  const reports = frames.filter(f => f.type === "session_manifest");
  assert.equal(reports.length, 1);
  assert(reports[0].full && reports[0].resyncId === request.resyncId);
  assert.deepEqual(reports[0].sessions.map(row => row.id), ["fresh"]);
  assert(!frames.some(f => f.type === "session_archive"));
});

test("file-defined project paths use the env file directory in attach and child Pi", t => {
  const { rootReal: dir } = tmpBrowseRoot(t);
  const envPath = path.join(dir, "settings.env");
  const workspace = path.join(dir, "Folder with spaces");
  fs.mkdirSync(workspace);
  fs.writeFileSync(envPath, "PI_REMOTE_PROJECTS=./Folder with spaces;./Folder with spaces\nPI_REMOTE_BROWSE_ROOTS=./Folder with spaces\n");
  const config = attach.loadConfig(envPath, {});
  assert.deepEqual(config.projects, [workspace]);
  assert.deepEqual(config.browseRoots, [workspace]);
  assert.equal(attach.piChildEnv(envPath, {}).PI_REMOTE_PROJECTS, workspace);
  assert.equal(attach.insideRoots("/test/x", ["/"], "linux"), true);
});

test("moving an allowed directory must not redirect the old device's launch or browsing rights", { skip: process.platform === "win32" }, async t => {
  const { rootReal: dir } = tmpBrowseRoot(t);
  const project = path.join(dir, "project");
  const other = path.join(dir, "other");
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  const { ctl, frames } = p9Ctl({ projects: [project], browseRoots: [project] });
  assert.equal(ctl.launchAllowed(project),true);
  fs.renameSync(project, project + "-moved");
  fs.symlinkSync(other, project);
  assert.equal(ctl.launchAllowed(project),false);
  assert.equal(ctl.launchAllowed(other),false);
  ctl.onListDirs({ id: "moved", args: { path: project } });
  assert.equal(lastResult(frames).ok,false);
  const result = await ctl.planLaunch({ cwd: other, source: "remote" });
  assert.equal(result.code,"cwd_not_allowed");
});

test("samePinnedDir and activeDirectories allow OS aliases and Windows case while rejecting symlink escapes and dangling links", (t) => {
  const { samePinnedDir } = require("../deploy/lib/attach-env.cjs");
  assert.equal(samePinnedDir("d:\\Work\\App", "D:\\work\\app\\", "win32"), true);
  assert.equal(samePinnedDir("D:\\Work\\App", "\\\\?\\D:\\work\\app", "win32"), true);
  assert.equal(samePinnedDir("D:\\Work\\App", "D:\\work\\other", "win32"), false);
  assert.equal(samePinnedDir("/tmp/proj", "/tmp/other", "linux"), false);

  const { rootReal: dir } = tmpBrowseRoot(t);
  const realProj = path.join(dir, "real-proj");
  const other = path.join(dir, "other");
  const symlinkProj = path.join(dir, "link-proj");
  const dangling = path.join(dir, "dangling-proj");
  const syntheticMissing = path.join(dir, "does-not-exist-on-disk");
  fs.mkdirSync(realProj);
  fs.mkdirSync(other);
  if (process.platform !== "win32") {
    fs.symlinkSync(other, symlinkProj);
    fs.symlinkSync(path.join(dir, "missing-target"), dangling);
  }
  if (process.platform === "darwin" && fs.realpathSync.native("/tmp") === "/private/tmp") {
    assert.equal(samePinnedDir("/tmp/sample", "/private/tmp/sample", "darwin"), true);
    assert.equal(samePinnedDir("/var/folders/sample", "/private/var/folders/sample", "darwin"), true);
    assert.equal(samePinnedDir("/var/folders/sample", "/private/var/folders/other", "darwin"), false);
    const parentLink = path.join(dir, "parent-link");
    const childDir = path.join(other, "child");
    fs.mkdirSync(childDir);
    fs.symlinkSync(other, parentLink);
    const altParentLink = path.join(parentLink, "child");
    const swappedCaseReal = path.join(path.dirname(other), path.basename(other).toUpperCase(), "child");
    // When ancestor is a symlink, case-folding must reject even if leaf is a real dir.
    assert.equal(samePinnedDir(altParentLink, path.join(parentLink.toUpperCase(), "child"), "darwin"), false);
    assert.equal(samePinnedDir(childDir, swappedCaseReal, "darwin"), true);
    assert.equal(samePinnedDir(altParentLink, path.join(dir, "PARENT-LINK", "child"), "darwin"), false);
  }

  const { ctl: realCtl } = p9Ctl({ projects: [realProj], existsDir: () => true });
  realCtl.projects = [realProj, symlinkProj, dangling, syntheticMissing];
  assert.equal(realCtl.launchAllowed(realProj), true);
  assert.equal(realCtl.launchAllowed(syntheticMissing), true);
  if (process.platform !== "win32") {
    assert.equal(realCtl.launchAllowed(symlinkProj), false, "real symlink escaping pinned path stays rejected");
    assert.equal(realCtl.launchAllowed(dangling), false, "dangling symlink stays rejected even with mock existsDir");
    realCtl.projects = [dangling + "/"];
    assert.equal(realCtl.launchAllowed(dangling + "/"), false, "dangling symlink with trailing slash stays rejected");
  }
  const prodCtl = new attach.AttachController({ platform: process.platform, projects: [realProj], status: false, writeOut: () => {} });
  prodCtl.projects = [syntheticMissing];
  assert.equal(prodCtl.launchAllowed(syntheticMissing), false, "without mock existsDir, missing paths stay rejected");
});
