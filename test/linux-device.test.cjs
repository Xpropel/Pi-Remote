const { issuePairing, revokeRegistration } = require("./helpers/device-admin.cjs");
// Linux device (server-style, deploy/README.md): command behavior of deploy/linux/device.cjs --
// .env generation, root blocking, tmux arg shapes, window start/stop and failure capture, pi session listing;
// pairing and doctor run against a real in-process relay; push.sh arg validation and running the
// server-side script locally via fake ssh/scp/npm. tmux is mocked (recording calls + scripted responses);
// real tmux tests live in linux-tmux.test.cjs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const device = require("../deploy/linux/device.cjs");
const attach = require("../deploy/attach.cjs");

const REPO = path.join(__dirname, "..");
const ADMIN_TOKEN = "test-admin-token-linux-6c2e";
const LINUX_DIR = path.join(REPO, "deploy", "linux");
const DEPLOY_LIB_FILES = fs.readdirSync(path.join(REPO, "deploy", "lib")).filter((f) => f.endsWith(".cjs") || f.endsWith(".mjs") || f === "launch-values.sh").map((f) => "deploy/lib/" + f);
const KIT_FILES = ["relay/dirLock.js", "relay/util.js", "deploy/attach.cjs", ...DEPLOY_LIB_FILES, "deploy/session-library.cjs", "deploy/start-pi.sh", "deploy/linux/device.cjs", "deploy/linux/device.sh", "extension/pi-remote-sync.ts", "protocol/v5.json", ".env.example"];

function tmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Sandbox: kit (only needed files) + home dir + project dirs. .env lives in the sandbox, never the repo. */
function sandbox(t) {
  const root = tmp("pi-linux-dev-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  for (const rel of KIT_FILES) {
    fs.mkdirSync(path.dirname(path.join(kit, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(kit, rel));
  }
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.mkdirSync(path.join(work, "app"), { recursive: true });
  fs.mkdirSync(path.join(work, "we ird $x"), { recursive: true });
  // Directory ending with a semicolon: tmux treats a trailing ; as a command separator.
  fs.mkdirSync(path.join(work, "a b;"), { recursive: true });
  return { root, kit, home, work, envPath: path.join(kit, ".env") };
}

function fakePi(file, version = "1.0.2") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && echo ${version}\n`, { mode: 0o755 });
  return file;
}

/** Fake tmux: records every call; session table tracks new-session / kill-session; list-panes and capture-pane read from it.
 *  collapsed = true simulates tmux 3.4 under LANG=C sanitizing tabs into underscores; extraLines simulates phantom rows. */
function fakeTmux({ version = "tmux 3.4", onNew, collapsed = false, extraLines = [] } = {}) {
  const calls = [];
  const envs = [];
  const sessions = new Map();
  const target = (args) => {
    const t = args[args.indexOf("-t") + 1] || "";
    return t.replace(/^=/, "").replace(/:$/, "");
  };
  const run = (args) => {
    calls.push(args.slice());
    const cmd = args[0];
    if (cmd === "-V") {
      if (!version) return { status: null, error: Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" }) };
      return { status: 0, stdout: version + "\n" };
    }
    if (cmd === "has-session") return { status: sessions.has(target(args)) ? 0 : 1 };
    if (cmd === "new-session") {
      const name = args[args.indexOf("-s") + 1];
      if (sessions.has(name)) return { status: 1, stderr: "duplicate session: " + name };
      const sess = { name, cwd: args[args.indexOf("-c") + 1], dead: false, status: null, screen: [], created: Math.floor(Date.now() / 1000) };
      sessions.set(name, sess);
      if (onNew) onNew(sess, args);
      return { status: 0 };
    }
    if (cmd === "kill-session") {
      sessions.delete(target(args));
      return { status: 0 };
    }
    if (cmd === "list-sessions") {
      return { status: 0, stdout: [...sessions.keys()].join("\n") + "\n" };
    }
    if (cmd === "list-panes" && args.includes("-a")) {
      if (!sessions.size) return { status: 1, stderr: "no server running" };
      const sep = collapsed ? "_" : "\t";
      const lines = [...sessions.values()].map((s) => [s.name, s.dead ? "1" : "0", s.status == null ? "" : String(s.status), s.cwd, String(s.created)].join(sep));
      if (collapsed) lines.push(...extraLines);
      return { status: 0, stdout: lines.join("\n") + "\n" };
    }
    if (cmd === "list-panes") {
      const s = sessions.get(target(args));
      if (!s) return { status: 1, stderr: "can't find session" };
      const sep = collapsed ? "_" : "\t";
      return { status: 0, stdout: `${s.dead ? 1 : 0}${sep}${s.status == null ? "" : s.status}\n` };
    }
    if (cmd === "capture-pane") {
      const s = sessions.get(target(args));
      if (!s) return { status: 1 };
      return { status: 0, stdout: s.screen.join("\n") + "\n\n\n" };
    }
    return { status: 0 };
  };
  const wrapped = (args, opts) => {
    envs.push(opts && opts.env);
    return run(args);
  };
  return { run: wrapped, calls, envs, sessions };
}

function ctxFor(box, extra = {}) {
  const out = [];
  const err = [];
  const ctx = device.makeContext({
    kit: box.kit,
    home: box.home,
    cwd: box.work,
    platform: "linux",
    uid: 1000,
    user: "piagent",
    env: { PATH: "/usr/bin:/bin", HOME: box.home, LANG: "C.UTF-8", ...(extra.env || {}) },
    tmux: extra.tmux ? extra.tmux.run : fakeTmux().run,
    out: (line) => out.push(String(line)),
    err: (line) => err.push(String(line)),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    upWaitMs: 400,
    downWaitMs: 300,
    // Look for pi only inside the sandbox so a host-installed /usr/local/bin/pi does not affect tests.
    piFallbacks: [path.join(box.home, ".local", "bin", "pi"), path.join(box.home, ".npm-global", "bin", "pi")],
    ...extra.opts,
  });
  return { ctx, out, err, text: () => out.join("\n"), errText: () => err.join("\n") };
}

function pairedEnv(box, extra = "") {
  fs.writeFileSync(
    box.envPath,
    ["PI_REMOTE_RELAY=ws://127.0.0.1:7001", "PI_REMOTE_DEVICE_ID=dev-linux-1", "PI_REMOTE_DEVICE_TOKEN=tok-abc", `PI_REMOTE_PROJECTS=${path.join(box.work, "app")}`, extra, ""].join("\n"),
    { mode: 0o600 },
  );
}

/** Fake attach: writes the state file on tmux window open just like real attach does after auth succeeds. */
function writesState(box, deviceId = "dev-linux-1") {
  return () => {
    const file = path.join(box.home, ".pi", "agent", "remote-attach.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, deviceId, accountId: "admin", relay: "ws://127.0.0.1:7001", startedAt: Date.now(), expiresAt: Date.now() + 2 * 3600e3 }));
  };
}

test("init: creates .env (600) from template, defaults relay to loopback, clears placeholder token/label, sets tmux launcher and absolute pi path; re-run only fills missing values", async (t) => {
  const box = sandbox(t);
  const pi = fakePi(path.join(box.home, ".local", "bin", "pi"));
  const app = path.join(box.work, "app");
  const other = path.join(box.work, "we ird $x");
  const { ctx, text } = ctxFor(box);
  assert.equal(await device.main(["init", "--projects", `${app}/; ${other}`, "--name", "Cloud Server"], ctx), 0);
  if (process.platform !== "win32") assert.equal(fs.statSync(box.envPath).mode & 0o777, 0o600);
  const raw = fs.readFileSync(box.envPath, "utf8");
  assert.match(raw, /^# Pi-Remote local device configuration/, "preserves template comments so users understand every option in .env");
  const env = attach.parseEnv(raw);
  assert.equal(env.PI_REMOTE_RELAY, device.LOOPBACK_RELAY);
  assert.equal(env.PI_REMOTE_TOKEN, "", "placeholder change-me from template must not remain for login");
  assert.equal(env.PI_REMOTE_LABEL, "", "example desktop label is not a server name");
  assert.equal(env.PI_REMOTE_DEVICE_NAME, "Cloud Server");
  assert.equal(env.PI_REMOTE_PROJECTS, `${app};${other}`, "strips trailing slashes and spaces around semicolons; preserves $ and spaces");
  assert.equal(env.PI_REMOTE_LAUNCHER, "tmux");
  assert.equal(env.PI_REMOTE_PI_BIN, pi, "finds pi even off PATH and pins its absolute path");
  assert.equal(env.PI_REMOTE_ACCOUNT, "admin");
  assert.match(text(), /unpaired/);
  assert.match(text(), /device\.sh pair XXXX-XXXX/);

  attach.writeEnvVars(box.envPath, { PI_REMOTE_RELAY: "ws://10.0.0.5:7001", PI_REMOTE_DEVICE_NAME: "Keep this" });
  fs.chmodSync(box.envPath, 0o644);
  const again = ctxFor(box);
  assert.equal(await device.main(["init"], again.ctx), 0);
  const env2 = attach.parseEnv(fs.readFileSync(box.envPath, "utf8"));
  assert.equal(env2.PI_REMOTE_RELAY, "ws://10.0.0.5:7001", "keeps existing values");
  assert.equal(env2.PI_REMOTE_DEVICE_NAME, "Keep this");
  assert.equal(env2.PI_REMOTE_PROJECTS, `${app};${other}`);
  if (process.platform !== "win32") assert.equal(fs.statSync(box.envPath).mode & 0o777, 0o600, "tightens permissions back to 600");
  assert.match(again.text(), /Updated/);
});

test("init: validates arguments -- relay must be ws(s)://, allowlist must be existing absolute dirs, name cannot contain newlines; writes no .env on error", async (t) => {
  const box = sandbox(t);
  for (const args of [
    ["init", "--relay", "http://x:7001"],
    ["init", "--projects", "relative/dir"],
    ["init", "--projects", path.join(box.work, "nope")],
    ["init", "--projects", path.join(box.work, "a b;")],
    ["init", "--projects", ";"],
    ["init", "--name", "a\nb"],
    ["init", "--bogus", "1"],
    ["init", "extra"],
  ]) {
    const { ctx, errText } = ctxFor(box);
    assert.equal(await device.main(args, ctx), 2, args.join(" "));
    assert.ok(errText(), args.join(" "));
    assert.equal(fs.existsSync(box.envPath), false, args.join(" "));
  }
});

test("root: init / pair / up / start all refuse and explain why; allowed only with PI_REMOTE_ALLOW_ROOT=1; doctor reports fail", async (t) => {
  const box = sandbox(t);
  const tmux = fakeTmux();
  for (const args of [["init"], ["pair", "ABCD-EFGH"], ["up"], ["start", box.work]]) {
    const { ctx, errText } = ctxFor(box, { tmux, opts: { uid: 0 } });
    assert.equal(await device.main(args, ctx), 2, args[0]);
    assert.match(errText(), /Do not run pi on the server as root/, args[0]);
    assert.match(errText(), /adduser/);
  }
  assert.equal(fs.existsSync(box.envPath), false);
  assert.equal(tmux.calls.some((c) => c[0] === "new-session"), false);

  const allowed = ctxFor(box, { tmux, opts: { uid: 0 }, env: { PI_REMOTE_ALLOW_ROOT: "1" } });
  assert.equal(await device.main(["init"], allowed.ctx), 0);

  const doc = ctxFor(box, { tmux, opts: { uid: 0 } });
  await device.main(["doctor"], doc.ctx);
  assert.match(doc.text(), /^\[fail\] Running as root/m);
});

test("up: blocks when unpaired; splits tmux args, exact-matches -t, adds remain-on-exit failed on >=3.2; resolves relative dirs from caller cwd; does not reopen if running", async (t) => {
  const box = sandbox(t);
  const none = ctxFor(box);
  assert.equal(await device.main(["up"], none.ctx), 1);
  assert.match(none.errText(), /Not paired yet/);

  pairedEnv(box);
  const tmux = fakeTmux({ onNew: writesState(box) });
  const { ctx, text } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up", "--max-hours", "36", "app", path.join(box.work, "a b;")], ctx), 0);
  const created = tmux.calls.find((c) => c[0] === "new-session");
  const attachExit = attach.exitCodePath(device.ATTACH_SESSION, box.home);
  assert.deepEqual(created, [
    "new-session", "-d", "-s", device.ATTACH_SESSION, "-c", box.kit,
    "/usr/bin/env", `PI_REMOTE_EXIT_FILE=${attachExit}`, "PI_REMOTE_SUPERVISED=1", "PI_REMOTE_WINDOW_VALUES=-",
    "/bin/sh", path.join(box.kit, "deploy", "linux", "supervise-attach.sh"),
    process.execPath, path.join(box.kit, "deploy", "attach.cjs"),
    path.join(box.work, "app"), path.join(box.work, "a b\\;"),
    ";", "set-option", "-w", "-t", `=${device.ATTACH_SESSION}:`, "remain-on-exit", "failed",
  ]);
  for (const c of tmux.calls) if (c.includes("-t")) assert.match(c[c.indexOf("-t") + 1], /^=/, "targets must always use = exact match: " + c.join(" "));
  assert.match(text(), /Attach window opened/);
  assert.match(text(), /tmux attach -t pi-remote-attach/);
  assert.match(text(), /Will launch in tmux/);

  const before = tmux.calls.length;
  const again = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], again.ctx), 0);
  assert.equal(tmux.calls.slice(before).some((c) => c[0] === "new-session"), false, "does not open a second window when already running");
  assert.match(again.text(), /Attach window is running \(tmux session pi-remote-attach\)/);

  fs.rmSync(path.join(box.home, ".pi", "agent", "remote-attach.json"));
  const old = fakeTmux({ version: "tmux 3.0a", onNew: writesState(box) });
  assert.equal(await device.main(["up"], ctxFor(box, { tmux: old }).ctx), 0);
  assert.equal(old.calls.find((c) => c[0] === "new-session").includes("remain-on-exit"), false, "tmux <3.2 has no failed value for remain-on-exit");

  const missing = ctxFor(box, { tmux: fakeTmux({ version: "" }) });
  assert.equal(await device.main(["up"], missing.ctx), 1);
  assert.match(missing.errText(), /apt install -y tmux/);

  const badDir = ctxFor(box, { tmux: fakeTmux() });
  assert.equal(await device.main(["up", "no-such-dir"], badDir.ctx), 2);
  assert.equal(await device.main(["up", "--max-hours", "bad"], ctxFor(box).ctx), 2);
});

test("up: legacy zero starts with no hour argument in the tmux command", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const tmux = fakeTmux({ onNew: writesState(box) });
  const cli = ctxFor(box, { tmux });
  assert.equal(await device.main(["up", "--max-hours", "0"], cli.ctx), 0);
  assert.match(cli.text(), /is ignored/);
  const cmd = tmux.calls.find(c => c[0] === "new-session");
  assert.ok(cmd && !cmd.includes("--max-hours"));
});

test("up: captures pane reason, closes session, and exits 1 on immediate exit (e.g. revoked token); cleans leftover dead session before relaunch", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const tmux = fakeTmux({
    onNew: (s) => {
      s.dead = true;
      s.status = 1;
      s.screen = ["Connecting...", "Relay auth failed: This device has been revoked. Please pair again. Generate a pairing code in the web UI and run: deploy/attach.sh --pair <code>"];
    },
  });
  const { ctx, errText } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], ctx), 1);
  assert.match(errText(), /exit code 1/);
  assert.match(errText(), /has been revoked/);
  assert.equal(tmux.sessions.has(device.ATTACH_SESSION), false, "cleans up failed session after capturing output");

  const left = fakeTmux({ onNew: writesState(box) });
  left.sessions.set(device.ATTACH_SESSION, { name: device.ATTACH_SESSION, cwd: box.kit, dead: true, status: 1, screen: [], created: 1 });
  const retry = ctxFor(box, { tmux: left });
  assert.equal(await device.main(["up"], retry.ctx), 0);
  assert.ok(left.calls.some((c) => c[0] === "kill-session"), "cleans leftover dead session first");
  assert.ok(left.calls.some((c) => c[0] === "new-session"));

  const state = path.join(box.home, ".pi", "agent", "remote-attach.json");
  const foreign = ctxFor(box, { tmux: fakeTmux() });
  assert.equal(await device.main(["up"], foreign.ctx), 1, "does not silently kick an existing foreground attach window offline");
  assert.match(foreign.errText(), /outside tmux, pid \d+.*Stop it before running up/);

  fs.rmSync(state);
  const silent = fakeTmux({ onNew: (s) => s });
  const slow = ctxFor(box, { tmux: silent });
  assert.equal(await device.main(["up"], slow.ctx), 1, "reports accurately when state file never appears while reconnecting");
  assert.match(slow.errText(), /did not connect to the relay/);
  assert.equal(silent.sessions.has(device.ATTACH_SESSION), true, "leaves live window running so it can reconnect");
});

test("up: falls back to exit code persisted by attach.cjs when tmux drops pane_dead_status", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const attachExit = attach.exitCodePath(device.ATTACH_SESSION, box.home);
  const tmux = fakeTmux({
    onNew: (s) => {
      s.dead = true;
      s.status = null; // simulates tmux 3.4 dropping #{pane_dead_status}
      s.screen = ["attach failed to start"];
      attach.writeExitCodePath(attachExit, 143);
    },
  });
  const { ctx, errText } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], ctx), 1);
  assert.match(errText(), /exit code 143/);
  assert.equal(fs.existsSync(attachExit), false, "cleans persisted exit code after reading");
});

test("up: also reads persisted exit code when the whole window session disappears immediately", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const attachExit = attach.exitCodePath(device.ATTACH_SESSION, box.home);
  let tmux;
  tmux = fakeTmux({
    onNew: (s) => {
      // Simulate pi/attach exiting faster than remain-on-exit: session vanishes right away.
      attach.writeExitCodePath(attachExit, 143);
      tmux.sessions.delete(s.name);
    },
  });
  const { ctx, errText } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], ctx), 1);
  assert.match(errText(), /Attach window exited right after starting \(exit code 143\)/);
  assert.equal(fs.existsSync(attachExit), false, "cleans persisted exit code after reading");
});

test("down: exact-matches kill-session; clears stale state file when stopped; refuses to stop windows not started by device.sh", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const state = path.join(box.home, ".pi", "agent", "remote-attach.json");
  const tmux = fakeTmux({ onNew: writesState(box) });
  assert.equal(await device.main(["up"], ctxFor(box, { tmux }).ctx), 0);
  // Real attach deletes its state file on SIGHUP; simulate that here.
  const killing = fakeTmux();
  killing.sessions.set(device.ATTACH_SESSION, tmux.sessions.get(device.ATTACH_SESSION));
  const run = killing.run;
  killing.run = (args) => {
    if (args[0] === "kill-session") fs.rmSync(state, { force: true });
    return run(args);
  };
  const down = ctxFor(box, { tmux: killing });
  assert.equal(await device.main(["down"], down.ctx), 0);
  assert.deepEqual(killing.calls.find((c) => c[0] === "kill-session"), ["kill-session", "-t", "=" + device.ATTACH_SESSION]);
  assert.match(down.text(), /Attach window stopped/);

  fs.writeFileSync(state, JSON.stringify({ pid: 999999, deviceId: "dev-linux-1", expiresAt: Date.now() + 1e6 }));
  const stale = ctxFor(box, { tmux: fakeTmux() });
  assert.equal(await device.main(["down"], stale.ctx), 0);
  assert.equal(fs.existsSync(state), false, "removes stale state file for dead process");

  fs.writeFileSync(state, JSON.stringify({ pid: process.pid, deviceId: "dev-linux-1", expiresAt: Date.now() + 1e6 }));
  const foreign = ctxFor(box, { tmux: fakeTmux() });
  assert.equal(await device.main(["down"], foreign.ctx), 1);
  assert.match(foreign.errText(), new RegExp(`pid ${process.pid}`));
  assert.equal(fs.existsSync(state), true, "does not stop a window opened elsewhere");
});

test("sessions / clean: lists only pi- sessions (excluding attach window), shows exit code for exited ones; clean removes only exited", async (t) => {
  const box = sandbox(t);
  const tmux = fakeTmux();
  const add = (name, dead, status, cwd) => tmux.sessions.set(name, { name, cwd, dead, status, screen: [], created: tmux.sessions.size + 1 });
  add(device.ATTACH_SESSION, false, null, box.kit);
  add("pi-app-k1", false, null, path.join(box.work, "app"));
  add("pi-bad-k2", true, 127, path.join(box.work, "a b;"));
  add("work", false, null, box.home);
  const ls = ctxFor(box, { tmux });
  assert.equal(await device.main(["sessions"], ls.ctx), 0);
  assert.match(ls.text(), /pi-app-k1 .*running/);
  assert.match(ls.text(), /pi-bad-k2 .*exited \(exit code 127\)/);
  assert.doesNotMatch(ls.text(), /pi-remote-attach|\bwork\b +~/);
  assert.match(ls.text(), /clean/);

  const badExit = attach.exitCodePath("pi-bad-k2", box.home);
  attach.writeExitCodePath(badExit, 127);
  const clean = ctxFor(box, { tmux });
  assert.equal(await device.main(["clean"], clean.ctx), 0);
  assert.deepEqual([...tmux.sessions.keys()].sort(), ["pi-app-k1", device.ATTACH_SESSION, "work"]);
  assert.match(clean.text(), /pi-bad-k2/);
  assert.equal(fs.existsSync(badExit), false, "clean also removes persisted exit code file");

  const empty = ctxFor(box, { tmux: fakeTmux() });
  assert.equal(await device.main(["sessions"], empty.ctx), 0);
  assert.match(empty.text(), /No pi tmux sessions/);
});

test("sessions display: restores $ in cwd to real path for display only (no escaped backslash)", async (t) => {
  assert.equal(device.displayPathOf("/home/piagent/we ird \\$x"), "/home/piagent/we ird $x", "restores \\$");
  assert.equal(device.displayPathOf("/home/piagent/plain $x"), "/home/piagent/plain $x", "leaves unescaped paths untouched");
  assert.equal(device.displayPathOf("C:\\work\\$x"), "C:\\work$x", "only unescapes adjacent \\$, leaving Windows separators alone");
  const box = sandbox(t);
  const tmux = fakeTmux();
  // Two dirs: one with literal $, one escaped as \$; both should render as literal $ (commands still use raw cwd).
  const raw = path.join(box.work, "we ird $x");
  const escaped = path.join(box.work, "we ird \\$x");
  tmux.sessions.set("pi-raw-k3", { name: "pi-raw-k3", cwd: raw, dead: false, status: null, screen: [], created: 1 });
  tmux.sessions.set("pi-esc-k4", { name: "pi-esc-k4", cwd: escaped, dead: false, status: null, screen: [], created: 2 });
  const ls = ctxFor(box, { tmux });
  assert.equal(await device.main(["sessions"], ls.ctx), 0);
  assert.match(ls.text(), /pi-raw-k3 .*we ird \$x .*running/);
  assert.match(ls.text(), /pi-esc-k4 .*we ird \$x .*running/);
  assert.doesNotMatch(ls.text(), /\\\$x/, "display output must not retain escaping backslash");
});

test("tmux 3.4 + LANG=C: injects UTF-8 locale; parses underscore-sanitized output by real session name and drops phantom rows; pane exit code wins over persisted fallback", async (t) => {
  const box = sandbox(t);
  const app = path.join(box.work, "app");
  const weird = path.join(box.work, "a b;");
  const build = (collapsedTmux) => {
    const add = (name, dead, status, cwd, screen = []) => collapsedTmux.sessions.set(name, { name, cwd, dead, status, screen, created: collapsedTmux.sessions.size + 1 });
    add(device.ATTACH_SESSION, false, null, box.kit);
    add("pi-app-k1", false, null, app);
    add("pi-bad_k2", true, 127, weird);
    add("pi-fieldless-k3", true, null, app);
    add("work", false, null, box.home);
  };

  // 1) Host has a UTF-8 locale: inject before tmux calls (fake tmux still returns sanitized underscores to exercise fallback parser).
  const tmux = fakeTmux({ collapsed: true, extraLines: ["ghost_0__/tmp_123"] });
  build(tmux);
  attach.writeExitCodePath(attach.exitCodePath("pi-fieldless-k3", box.home), 143);
  const injected = ctxFor(box, {
    tmux,
    env: { LANG: "C" },
    opts: { localeSpawn: () => ({ status: 0, stdout: "C\nC.utf8\nen_US.utf8\n" }) },
  });
  assert.equal(await device.main(["sessions"], injected.ctx), 0);
  assert.match(injected.text(), /pi-app-k1 .*running/);
  assert.match(injected.text(), /pi-bad_k2 .*exited \(exit code 127\)/);
  assert.match(injected.text(), /pi-fieldless-k3 .*exited \(exit code 143\)/, "falls back to persisted exit code when pane field is missing");
  assert.doesNotMatch(injected.text(), /ghost|pi-remote-attach|\bwork\b +~/);
  assert.ok(tmux.envs.some((env) => env && env.LC_ALL === "C.UTF-8"), "injects detected UTF-8 locale into tmux client env");

  // 2) Host has no UTF-8 locale: do not inject; fallback parser still works.
  const tmux2 = fakeTmux({ collapsed: true, extraLines: ["ghost_0__/tmp_123"] });
  build(tmux2);
  attach.writeExitCodePath(attach.exitCodePath("pi-fieldless-k3", box.home), 143);
  const fallback = ctxFor(box, {
    tmux: tmux2,
    env: { LANG: "C" },
    opts: { localeSpawn: () => ({ status: 1, stdout: "" }) },
  });
  assert.equal(await device.main(["sessions"], fallback.ctx), 0);
  assert.match(fallback.text(), /pi-app-k1 .*running/);
  assert.match(fallback.text(), /pi-bad_k2 .*exited \(exit code 127\)/);
  assert.match(fallback.text(), /pi-fieldless-k3 .*exited \(exit code 143\)/);
  assert.doesNotMatch(fallback.text(), /ghost/);
  assert.ok(!tmux2.envs.some((env) => env && env.LC_ALL), "never blindly injects LC_ALL when no UTF-8 locale was found");
});

test("nvm: findPi / piFallbacks picks newest node version (minimal PATH in systemd / cron)", (t) => {
  const box = sandbox(t);
  const oldBin = path.join(box.home, ".nvm", "versions", "node", "v9.1.0", "bin");
  const newBin = path.join(box.home, ".nvm", "versions", "node", "v22.23.4", "bin");
  fakePi(path.join(oldBin, "pi"));
  fakePi(path.join(newBin, "pi"));
  const ctx = device.makeContext({
    kit: box.kit,
    home: box.home,
    cwd: box.work,
    platform: "linux",
    uid: 1000,
    user: "piagent",
    env: { PATH: "/usr/bin:/bin", HOME: box.home, LANG: "C.UTF-8" },
    out: () => {},
    err: () => {},
  });
  assert.deepEqual(attach.nvmNodeBins(box.home, ctx.env), [newBin, oldBin], "sorted newest to oldest by semver, not lexicographically");
  assert.equal(device.findPi(ctx, "").path, path.join(newBin, "pi"));
});

test("start: matches attach launch shape (/bin/bash start-pi.sh, verbatim --session); warns if dir not allowlisted or window closed", { skip: process.platform === "win32" }, async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const tmux = fakeTmux();
  const s = ctxFor(box, { tmux });
  const dir = path.join(box.work, "a b;");
  assert.equal(await device.main(["start", dir, "--session", "0199abcd"], s.ctx), 0);
  const c = tmux.calls.find((x) => x[0] === "new-session");
  const name = c[c.indexOf("-s") + 1];
  assert.match(name, /^pi-a_b_-[a-z0-9]+$/);
  const piExit = attach.exitCodePath(name, box.home);
  // The pane also carries the kit .env's resolved config (attach.piChildEnv):
  // a pi started here must see the same PI_REMOTE_* values attach resolves.
  const kitEnv = attach.parseEnv(fs.readFileSync(box.envPath, "utf8"));
  assert.equal(c.some(arg => arg.includes(kitEnv.PI_REMOTE_DEVICE_TOKEN)), false, "tmux keeps its command visible after startup");
  assert.deepEqual(c.slice(4), ["-c", path.join(box.work, "a b\\;"), "/usr/bin/env", `PI_REMOTE_RELAY=${kitEnv.PI_REMOTE_RELAY}`, `PI_REMOTE_DEVICE_ID=${kitEnv.PI_REMOTE_DEVICE_ID}`, `PI_REMOTE_PROJECTS=${kitEnv.PI_REMOTE_PROJECTS}`, `PI_REMOTE_PI_ENV_FILE=${box.envPath}`, "PI_REMOTE_PROFILE_BOUND=1", `PI_REMOTE_EXIT_FILE=${piExit}`, `PI_REMOTE_PID_FILE=${attach.pidFilePath(name, box.home)}`, "/bin/bash", path.join(box.kit, "deploy", "start-pi.sh"), "--session", "0199abcd", ";", "set-option", "-w", "-t", `=${name}:`, "remain-on-exit", "failed"]);
  assert.match(s.text(), /not in PI_REMOTE_PROJECTS/);
  assert.match(s.text(), /Attach window is not running/);

  const bad = ctxFor(box, { tmux });
  assert.equal(await device.main(["start"], bad.ctx), 2);
  assert.equal(await device.main(["start", path.join(box.work, "nope")], ctxFor(box, { tmux }).ctx), 2);
});

test("helpers: tmux trailing semicolon escaping, /healthz URL, node version floor, pairing code validation before connecting", async (t) => {
  assert.equal(attach.tmuxArg("/srv/a;"), "/srv/a\\;");
  assert.equal(attach.tmuxArg("/srv/a\\;"), "/srv/a\\\\;");
  assert.equal(attach.tmuxArg("/srv/a;b"), "/srv/a;b");
  assert.equal(device.healthUrl("ws://127.0.0.1:7001", {}), "http://127.0.0.1:7002/healthz");
  assert.equal(device.healthUrl("ws://127.0.0.1:17301", { PI_REMOTE_VIEWER_PORT: "17302" }), "http://127.0.0.1:17302/healthz");
  assert.equal(device.healthUrl("wss://pi.example.com/local", {}), "https://pi.example.com/healthz", "reverse proxy without port uses same origin");
  assert.equal(device.nodeVersionOk("22.18.0"), true);
  assert.equal(device.nodeVersionOk("22.17.1"), false);
  assert.equal(device.nodeVersionOk("24.1.0"), true);
  assert.equal(device.nodeVersionOk("20.19.0"), false);

  const box = sandbox(t);
  const tmux = fakeTmux();
  const bad = ctxFor(box, { tmux });
  assert.equal(await device.main(["pair", "1234-5678"], bad.ctx), 2, "0 and 1 are outside the pairing code alphabet");
  assert.match(bad.errText(), /Pairing code must be 8 characters/);
  assert.equal(fs.existsSync(box.envPath), false, "bad pairing code writes no .env and does not connect to relay");
});

test("pair and doctor (real in-process relay): device.sh pair registers identity key (key path only in .env, 600, no key material printed) -> doctor health & key auth pass -> reports revoked after web UI revoke", async (t) => {
  const { startRelay } = require("../relay/server.js");
  const WebSocket = require("ws");
  const box = sandbox(t);
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: path.join(box.root, "rooms"),
    accountsDir: path.join(box.root, "accounts"),
    quiet: true,
    exitOnListenError: false,
    localToken: "lt",
    viewerToken: "vt",
    adminToken: ADMIN_TOKEN,
    persistTranscripts: false,
  });
  t.after(() => relay.close());
  const viewer = new WebSocket(`ws://127.0.0.1:${relay.viewerPort}/`);
  const frames = [];
  const project = require("./helpers/observe-roster.cjs").observeRoster();
  viewer.on("message", (d) => frames.push(project(JSON.parse(String(d)))));
  await new Promise((r) => viewer.once("open", r));
  t.after(() => viewer.close());
  const take = async (pred) => {
    for (let i = 0; i < 300 && !frames.some(pred); i++) await new Promise((r) => setTimeout(r, 10));
    const hit = frames.find(pred);
    assert.ok(hit, "timed out waiting for frame");
    return hit;
  };
  viewer.send(JSON.stringify({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5", "device.token"] }));
  await take((f) => f.type === "auth_result" && f.ok);
  viewer.send(JSON.stringify(issuePairing(relay, "pc1", ADMIN_TOKEN, { name: "Cloud Server" })));
  const code = (await take((f) => f.type === "result" && f.id === "pc1")).data.code;

  fakePi(path.join(box.home, ".local", "bin", "pi"));
  const relayUrl = `ws://127.0.0.1:${relay.localPort}`;
  const env = { PI_REMOTE_VIEWER_PORT: String(relay.viewerPort) };
  const pair = ctxFor(box, { env });
  assert.equal(await device.main(["pair", code.toLowerCase(), "--relay", relayUrl], pair.ctx), 0, pair.errText());
  const saved = attach.parseEnv(fs.readFileSync(box.envPath, "utf8"));
  assert.ok(saved.PI_REMOTE_DEVICE_ID);
  // Stage 1: relay verifies pop, registers public key, and stops issuing device tokens -- .env stores only key file path.
  assert.equal(saved.PI_REMOTE_DEVICE_TOKEN || "", "", "key-based devices no longer receive device tokens");
  const keyFile = path.join(path.dirname(box.envPath), "pi-remote-device.key.json");
  assert.equal(saved.PI_REMOTE_DEVICE_KEY_FILE, keyFile, ".env stores only the key file path");
  const devKeys = attach.loadDeviceKeys(keyFile);
  assert.equal(devKeys.deviceId, saved.PI_REMOTE_DEVICE_ID);
  if (process.platform !== "win32") assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, "key file mode 600");
  assert.equal(saved.PI_REMOTE_RELAY, relayUrl);
  assert.equal(saved.PI_REMOTE_LAUNCHER, "tmux", "runs init defaults when .env did not exist");
  if (process.platform !== "win32") assert.equal(fs.statSync(box.envPath).mode & 0o777, 0o600);
  assert.equal(pair.text().includes(devKeys.sign.priv), false, "never prints private key");
  assert.equal(pair.text().includes(attach.accountAckOf(devKeys, "admin")), false, "never prints ACK");
  assert.match(pair.text(), /device\.sh up/);
  const listed = await take((f) => f.type === "roster" && (f.devices || []).some((d) => d.id === saved.PI_REMOTE_DEVICE_ID));
  assert.equal(listed.devices.find((d) => d.id === saved.PI_REMOTE_DEVICE_ID).platform, "linux");

  // With extension synced, doctor only warns that the attach window is not running.
  fs.mkdirSync(path.join(box.home, ".pi", "agent", "extensions"), { recursive: true });
  fs.copyFileSync(path.join(box.kit, "extension", "pi-remote-sync.ts"), path.join(box.home, ".pi/agent/extensions/pi-remote-sync.ts"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(box.kit, "node_modules"));
  const doc = ctxFor(box, { env });
  assert.equal(await device.main(["doctor"], doc.ctx), 0, doc.text());
  assert.match(doc.text(), /^\[ok\]   relay healthy \(proto 5/m);
  assert.match(doc.text(), /^\[ok\]   Device identity key is valid$/m);
  assert.match(doc.text(), /^\[ok\]   relay ws:\/\/127\.0\.0\.1:\d+ \(loopback/m);
  if (process.platform !== "win32") assert.match(doc.text(), /^\[ok\]   pi 1\.0\.2/m);
  assert.match(doc.text(), /^\[warn\] Attach window is not running/m);
  assert.match(doc.text(), /All checks passed/);

  if (process.platform === "linux") {
    const upgrade = pushSandbox(t, { live: true });
    const configBefore = fs.readFileSync(box.envPath);
    const keyBefore = fs.readFileSync(keyFile);
    const pushed = await require("node:util").promisify(require("node:child_process").execFile)("/bin/bash",
      [path.join(upgrade.repo, "deploy/linux/push.sh"), "--server", "devbox", "--dir", box.kit,
        ...(os.userInfo().username === "root" ? ["--allow-root"] : [])], {
        env: { ...process.env, ...env, PATH: path.join(upgrade.root, "bin") + path.delimiter + process.env.PATH,
          HOME: upgrade.root, PI_CODING_AGENT_DIR: path.join(box.home, ".pi", "agent") },
      });
    assert.equal((pushed.stdout + pushed.stderr).includes(devKeys.sign.priv), false);
    assert.ok(fs.readFileSync(box.envPath).equals(configBefore));
    assert.ok(fs.readFileSync(keyFile).equals(keyBefore));
    const again = ctxFor(box, { env });
    assert.equal(await device.main(["doctor"], again.ctx), 0, again.text());
    assert.match(again.text(), /^\[ok\]   Device identity key is valid$/m);
    assert.equal(attach.loadDeviceKeys(keyFile).deviceId, saved.PI_REMOTE_DEVICE_ID);
  }

  viewer.send(JSON.stringify(revokeRegistration(relay, "rv1", ADMIN_TOKEN, saved.PI_REMOTE_DEVICE_ID)));
  await take((f) => f.type === "result" && f.id === "rv1");
  const revoked = ctxFor(box, { env });
  assert.equal(await device.main(["doctor"], revoked.ctx), 1);
  assert.match(revoked.text(), /^\[fail\] This device was revoked in the web UI/m);

  const status = ctxFor(box, { env });
  assert.equal(await device.main(["status"], status.ctx), 0);
  assert.match(status.text(), /Relay: ws:\/\/127\.0\.0\.1:\d+ \| proto 5/);
  assert.match(status.text(), /Attach window is not running/);
});

test("doctor: reports missing tmux/pi/deps, overly permissive .env, non-loopback relay, unpaired, unsynced extension, and non-UTF-8 locale", async (t) => {
  const box = sandbox(t);
  // 0.0.0.0 is not loopback (triggers warning), and viewer port 1 refuses immediately so health check does not wait for timeout.
  fs.writeFileSync(box.envPath, "PI_REMOTE_RELAY=ws://0.0.0.0:1\nPI_REMOTE_TOKEN=legacy\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_PROJECTS=/no/such\n", { mode: 0o644 });
  fs.chmodSync(box.envPath, 0o644);
  const { ctx, text } = ctxFor(box, { tmux: fakeTmux({ version: "" }), env: { LANG: "C", PI_REMOTE_VIEWER_PORT: "1" } });
  assert.equal(await device.main(["doctor"], ctx), 1);
  const out = text();
  assert.match(out, /^\[fail\] tmux not found/m);
  assert.match(out, /^\[fail\] pi not found: npm i -g --prefix ~\/\.local @earendil-works\/pi-coding-agent/m);
  assert.match(out, /^\[fail\] Missing dependency ws/m);
  assert.match(out, process.platform === "win32" ? /^\[warn\] \.env mode is 666/m : /^\[warn\] \.env mode is 644/m);
  assert.match(out, /^\[warn\] relay ws:\/\/0\.0\.0\.0:1: if the relay runs on this server, switch to ws:\/\/127\.0\.0\.1:7001/m);
  assert.match(out, /^\[warn\] These allowlist directories do not exist: \/no\/such/m);
  assert.match(out, /^\[warn\] Only shared token/m);
  assert.match(out, process.platform === "win32" ? /^\[fail\] Extension is not installed at .*pi-remote-sync\.ts/m : /^\[fail\] Extension is not installed at ~\/\.pi\/agent\/extensions\/pi-remote-sync\.ts/m);
  assert.match(out, /^\[fail\] relay health check failed/m);
  assert.match(out, /^\[warn\] Locale C/m);
  assert.match(out, /check\(s\) need attention/);
});

test("doctor: reports 'path does not exist' rather than 'is not executable' for a nonexistent PI_REMOTE_PI_BIN", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const missing = path.join(box.home, "no-such-pi");
  const { ctx, text } = ctxFor(box, { tmux: fakeTmux(), env: { PI_REMOTE_PI_BIN: missing } });
  assert.equal(await device.main(["doctor"], ctx), 1);
  assert.match(text(), new RegExp(`^\\[fail\\] PI_REMOTE_PI_BIN=${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} path does not exist$`, "m"));
  assert.doesNotMatch(text(), /is not executable/);
});

test("deploy/linux shell scripts: LF, executable, bash 3.2 syntax valid; device.sh resolves device.cjs via symlink", { skip: process.platform === "win32" }, (t) => {
  const scripts = fs.readdirSync(LINUX_DIR).filter((n) => n.endsWith(".sh"));
  assert.deepEqual(scripts.sort(), ["device.sh", "push.sh", "supervise-attach.sh"]);
  for (const name of scripts) {
    const file = path.join(LINUX_DIR, name);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes("\r"), false, name + " must not contain CR");
    assert.ok(fs.statSync(file).mode & 0o111, name + " must be executable");
    const r = spawnSync("/bin/bash", ["-n", file], { encoding: "utf8" });
    assert.equal(r.status, 0, name + ": " + r.stderr);
    // Under UTF-8 locales, macOS bash 3.2 parses leading non-ASCII bytes as part of variable names.
    const glued = text.split("\n").filter((line) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
    assert.deepEqual(glued, [], name + ": variables followed by non-ASCII chars must be written as ${var}");
  }
  const bin = tmp("pi-linux-link-");
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.symlinkSync(path.join(LINUX_DIR, "device.sh"), path.join(bin, "pi-remote"));
  const r = spawnSync(path.join(bin, "pi-remote"), ["help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pi-remote Linux device/);
});

test("device.sh: picks newest node under ~/.nvm/versions/node/*/bin when node is missing from PATH", { skip: process.platform === "win32" }, () => {
  const root = tmp("pi-device-nvm-");
  try {
    const home = path.join(root, "home");
    const out = path.join(root, "node-seen.txt");
    const mk = (version, label) => {
      const dir = path.join(home, ".nvm", "versions", "node", version, "bin");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "node"), `#!/bin/sh\nprintf '%s\\n' ${label} "$@" > ${JSON.stringify(out)}\nexit 5\n`, { mode: 0o755 });
    };
    mk("v9.1.0", "old");
    mk("v22.23.4", "new");
    const tools = path.join(root, "tools");
    fs.mkdirSync(tools);
    for (const name of ["readlink", "dirname", "awk", "sort", "tail"]) {
      const src = [`/usr/bin/${name}`, `/bin/${name}`].find((p) => fs.existsSync(p));
      assert.ok(src, "test host is missing " + name);
      fs.symlinkSync(src, path.join(tools, name));
    }
    const r = spawnSync("/bin/sh", [path.join(LINUX_DIR, "device.sh"), "help"], {
      env: { HOME: home, PATH: tools },
      encoding: "utf8",
    });
    assert.equal(r.status, 5, r.stderr);
    const seen = fs.readFileSync(out, "utf8").trim().split("\n");
    assert.equal(seen[0], "new", "picks newest by version rather than lexicographic order");
    assert.equal(seen[1], path.join(LINUX_DIR, "device.cjs"));
    assert.equal(seen[2], "help");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------- push.sh ---------- */

/** Copies the files push.sh packages into a temporary repo, with fake ssh / scp / npm prepended to PATH. */
function pushSandbox(t, { live = false } = {}) {
  const root = tmp("pi-linux-push-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "my repo %folder");
  const files = ["package.json", "package-lock.json", "deploy/run-pi-hidden.cjs", "relay/dirLock.js", "relay/util.js", "relay/readiness.js", "relay/protocol.json", "relay/access.js", ".env.example", "protocol/v5.json", "extension/pi-remote-sync.ts", "deploy/attach.cjs", ...DEPLOY_LIB_FILES, "deploy/session-library.cjs", "deploy/attach.sh", "deploy/start-pi.sh", "deploy/sync-extension.sh", "deploy/linux/device.cjs", "deploy/linux/device.sh", "deploy/linux/push.sh", "deploy/linux/publish-kit.cjs", "deploy/linux/supervise-attach.sh"];
  for (const rel of files) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(repo, rel));
    fs.chmodSync(path.join(repo, rel), fs.statSync(path.join(REPO, rel)).mode & 0o777);
  }
  fs.writeFileSync(path.join(repo, ".env"), "PI_REMOTE_DEVICE_TOKEN=must-not-ship\n");
  fs.writeFileSync(path.join(repo, "deploy", "known_hosts"), "fixture trust file");
  const bin = path.join(root, "bin");
  const remoteHome = path.join(root, "remote-home");
  fs.mkdirSync(bin);
  fs.mkdirSync(remoteHome);
  const calls = path.join(root, "calls.log");
  if (!live) {
    for (const tool of ["ssh", "scp", "npm"]) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> '${calls}'\nexit 1\n`, { mode: 0o755 });
  } else {
    // Exercise the actual one-channel installer. No SSH/SCP or npm lookup
    // is permitted outside this disposable machine.
    fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/bash
set -eu
[ "$1" = -T ] && [ "$3" = StrictHostKeyChecking=yes ] && [ "$5" = UserKnownHostsFile=./known_hosts ]
[ "$(cat ./known_hosts)" = "fixture trust file" ]
[ "$#" = 7 ]
echo ssh >> '${calls}'
export HOME='${remoteHome}'
cd "$HOME"
if [ -n "\${DEVICE_PATH_FOR_TEST:-}" ]; then export PATH="$DEVICE_PATH_FOR_TEST"; fi
case "\${SIMULATE:-}" in
  damaged) head -c 2000 | /bin/bash -c "$7" ;;
  incomplete) cat >/dev/null ;;
  *) exec /bin/bash -c "$7" ;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "scp"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh
echo "npm $* @ $PWD" >> '${calls}'
if [ "$1" = cache ]; then
  [ "$2" = add ] && [ "$3" = ./ws.tgz ] && [ -s "$3" ] && [ ! -e .env ]
  exit $?
fi
[ "$1" = ci ] && [ ! -e .env ] && [ "\${SIMULATE:-}" != npm ] || exit 1
ln -s '${path.join(REPO, "node_modules")}' node_modules
`, { mode: 0o755 });
  }
  const run = (args, extra = {}) => {
    const r = spawnSync("/bin/bash", [path.join(repo, "deploy", "linux", "push.sh"), ...args], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, HOME: path.join(root, "local-home"),
        PI_CODING_AGENT_DIR: path.join(remoteHome, ".pi", "agent"), ...extra },
      encoding: "utf8",
    });
    return { ...r, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "" };
  };
  return { root, repo, remoteHome, run };
}

test("push.sh: rejects placeholder server, bad username, root, and bad dir before packaging or connecting", { skip: process.platform === "win32" }, (t) => {
  const box = pushSandbox(t);
  for (const args of [
    [],
    ["--server", "root@<your-server-ip>", "--user", "piagent"],
    ["--server", "has space@host"],
    ["--server", "-invalid"],
    ["--server", "test\ninvalid"],
    ["--server", "devbox", "--user", "valid\ninvalid"],
    ["--server", "devbox", "--dir", "/home/folder\ninvalid"],
    ["--server", "root@1.2.3.4"],
    ["--server", "root@1.2.3.4", "--user", "root"],
    ["--server", "1.2.3.4", "--user", "Pi Agent"],
    ["--server", "root@1.2.3.4", "--user", "piagent", "--dir", "relative/dir"],
    ["--server", "root@1.2.3.4", "--user", "piagent", "--dir", "/home/piagent/../root"],
    ["--server", "root@1.2.3.4", "--user", "piagent", "--dir", "/"],
    ["--server", "root@1.2.3.4", "--user", "piagent", "--dir", "/home/a b"],
    ["--server", "root@1.2.3.4", "--bogus"],
  ]) {
    const r = box.run(args);
    assert.notEqual(r.status, 0, args.join(" "));
    assert.equal(r.calls, "", "must not invoke ssh/scp/npm: " + args.join(" ") + "\n" + r.calls);
  }
  const r = box.run(["--server", "root@1.2.3.4", "--user", "piagent"]);
  assert.match(r.calls, /^ssh /m, "connects only after validation passes");
  assert.notEqual(r.status, 0);
});

test("push.sh full flow (fake ssh runs server script locally): ships kit without .env, preserves & tightens existing .env, installs deps, syncs extension, runs doctor", { skip: process.platform === "win32" }, (t) => {
  const me = os.userInfo().username;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(me) || me === "root") return t.skip("local username unsuitable as device user: " + me);
  const box = pushSandbox(t, { live: true });
  const dir = path.join(box.remoteHome, "pi-remote");
  fs.mkdirSync(dir, { recursive: true });
  // Start from a checkout that lost all execute bits during transfer.
  for (const file of fs.readdirSync(box.repo, { recursive: true })) {
    const item = path.join(box.repo, file);
    fs.chmodSync(item, fs.statSync(item).isDirectory() ? 0o700 : 0o600);
  }
  fs.writeFileSync(path.join(dir, ".env"), "PI_REMOTE_DEVICE_ID=keep-me\n", { mode: 0o644 });
  fs.chmodSync(path.join(dir, ".env"), 0o644);
  const r = box.run(["--server", `${me}@devbox`, "--dir", dir]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const rel of ["deploy/attach.cjs", "deploy/run-pi-hidden.cjs", "relay/dirLock.js", "relay/util.js", "relay/readiness.js", "relay/protocol.json", "relay/access.js", "deploy/lib/local-config.cjs", "deploy/lib/sync-profile.cjs", "deploy/lib/extension-runtime.cjs", "deploy/session-library.cjs", "deploy/start-pi.sh", "deploy/sync-extension.sh", "deploy/linux/device.cjs", "deploy/linux/device.sh", "extension/pi-remote-sync.ts", "protocol/v5.json", "package.json"]) {
    assert.ok(fs.existsSync(path.join(dir, rel)), rel);
  }
  assert.ok(fs.statSync(path.join(dir, "deploy/linux/device.sh")).mode & 0o111, "preserves executable bit");
  assert.equal(fs.existsSync(path.join(dir, "deploy/linux/push.sh")), false, "push.sh is local-only and excluded from kit");
  assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), "PI_REMOTE_DEVICE_ID=keep-me\n", "keeps server .env untouched and excludes local .env");
  assert.equal(fs.statSync(path.join(dir, ".env")).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(box.remoteHome, "pi-remote-device-kit.tar")), false, "removes uploaded tarball after extraction");
  const installed = path.join(box.remoteHome, ".pi/agent/extensions/pi-remote-sync.ts");
  const { extensionMatches } = require("../deploy/lib/sync-profile.cjs");
  assert.ok(extensionMatches(path.join(REPO, "extension/pi-remote-sync.ts"), installed),
    "installs the matching extension into the device user's Pi profile");
  assert.deepEqual(fs.readdirSync(path.dirname(installed)).filter(file => /\.(?:ts|js)$/.test(file)),
    ["pi-remote-sync.ts"], "ships only one extension entry");
  // Run npm without access to the device configuration in temporary staging.
  assert.match(r.calls, /^npm ci --omit=dev --ignore-scripts .* @ .*pi-remote\.new\.[a-zA-Z0-9]+$/m);
  assert.equal(r.calls.split("\n").filter(line => line === "ssh").length, 1);
  assert.doesNotMatch(r.calls, /scp|--registry/);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const file of ["package.json", "deploy/attach.cjs", "deploy", "deploy/linux", "deploy/attach.sh",
    "deploy/start-pi.sh", "deploy/linux/device.sh", ".env", ".pi-remote-kit.json"]) {
    const expected = file.startsWith(".") ? 0o600 : /[.](?:cjs|json)$/.test(file) ? 0o644 : 0o755;
    assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, expected, file);
  }
  const prior = path.join(dir + ".releases", "previous");
  assert.equal(fs.readFileSync(path.join(prior, ".env"), "utf8"), "PI_REMOTE_DEVICE_ID=keep-me\n");
  assert.equal(fs.statSync(dir + ".releases").mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(box.remoteHome).filter(n => n.startsWith(".pi-remote-upload.")), []);
  assert.match(r.stdout, /Doctor check \(device\.sh doctor\)/);
  assert.match(r.stdout, /\[ok\]   Dependency ws is installed/);
  assert.match(r.stdout, /\[ok\]   Extension synced/);
  assert.match(r.stdout, /DONE\./);
  assert.match(r.stdout, /device\.sh init --projects/);
});

for (const priorKind of ["standalone", "managed"]) {
  test("push.sh preserves " + priorKind + " edits and recovers a stopped install without running the previous installer", {
    skip: process.platform === "win32",
  }, t => {
    const me = os.userInfo().username;
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(me) || me === "root") return t.skip("needs a regular local account");
    const box = pushSandbox(t, { live: true });
    const dir = path.join(box.remoteHome, "pi-remote");
    const push = () => box.run(["--server", me + "@devbox", "--dir", dir]);
    const agent = path.join(box.remoteHome, ".pi", "agent");
    const source = path.join(dir, "extension", "pi-remote-sync.ts");
    const entry = path.join(agent, "extensions", "pi-remote-sync.ts");
    const body = path.join(agent, "extensions", ".pi-remote-sync.cjs");
    const receipt = path.join(agent, ".pi-remote-extension.json");
    const current = () => [source, entry, body, receipt, path.join(agent, "pi-remote.json")].map(file =>
      fs.existsSync(file) ? fs.readFileSync(file) : null);
    const first = push();
    assert.equal(first.status, 0, first.stderr);
    if (priorKind === "standalone") {
      fs.copyFileSync(source, entry);
      fs.unlinkSync(body);
      fs.unlinkSync(receipt);
    }
    const before = current();
    const called = path.join(box.root, "old-installer-marker");
    fs.writeFileSync(path.join(dir, "deploy", "sync-extension.sh"), '#!/bin/sh\ntouch "' + called + '"\nexit 0\n');
    fs.appendFileSync(path.join(box.repo, "extension", "pi-remote-sync.ts"), "\n// next official revision\n");

    // A locally edited entry blocks even before rotating old backups.
    const oldBackup = path.join(dir + ".prev", "kept");
    fs.mkdirSync(path.dirname(oldBackup), { recursive: true });
    fs.writeFileSync(oldBackup, "kept");
    fs.appendFileSync(entry, "\n// private customization\n");
    const edited = current();
    const blocked = push();
    assert.notEqual(blocked.status, 0);
    assert.deepEqual(current(), edited);
    assert.ok(fs.existsSync(oldBackup));
    assert.ok(!fs.existsSync(called));
    fs.writeFileSync(entry, before[1]);

    // Exercise a real child-process exit after publishing one file.
    const installer = path.join(box.repo, "deploy", "lib", "local-config.cjs");
    const normal = fs.readFileSync(installer, "utf8");
    const interrupt = name => {
      const marker = path.join(box.root, name + ".stopped");
      fs.writeFileSync(installer, normal.replace("    syncParent(file);", [
        "    syncParent(file);",
        "    if (path.basename(file) === " + JSON.stringify(name) + " && !fs.existsSync(" + JSON.stringify(marker) + ")) {",
        "      fs.writeFileSync(" + JSON.stringify(marker) + ", 'stopped'); process.exit(73);",
        "    }",
      ].join("\n")));
      const result = push();
      assert.ok(fs.existsSync(marker), "the intended publication step must be reached\n" + result.stdout + result.stderr);
      assert.equal(fs.existsSync(path.join(agent, ".pi-remote-extension.pending")), false);
      assert.equal(fs.existsSync(called), false, "never rerun an older installer on failure");
      return result;
    };
    const stopped = interrupt(path.basename(body));
    assert.notEqual(stopped.status, 0);
    assert.deepEqual(current(), before, "restore the original kit, entry, runtime, receipt and profile");
    assert.ok(fs.existsSync(oldBackup));

    // A completed installation only needs its journal cleared. Reapplying
    // the old package would mismatch the entry that Pi already sees.
    const finished = interrupt(path.basename(receipt));
    assert.equal(finished.status, 0, finished.stderr);
    assert.notDeepEqual(current()[0], before[0]);
    const { extensionMatches } = require("../deploy/lib/sync-profile.cjs");
    assert.ok(extensionMatches(source, entry));
    assert.equal(fs.existsSync(body), true);
    assert.equal(fs.existsSync(receipt), true);
  });
}

test("push leaves an unrelated upload, failed release and unrecognized backup alone", {
  skip: process.platform !== "linux",
}, t => {
  const me = os.userInfo().username;
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(me) || me === "root") return t.skip("needs a regular local account");
  const box = pushSandbox(t, { live: true });
  const dir = path.join(box.remoteHome, "pi-remote");
  const existing = [path.join(box.remoteHome, "pi-remote-device-kit.tar"), dir + ".failed/notes", dir + ".prev.1/checklist"];
  for (const file of existing) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "operator data");
  }
  const result = box.run(["--server", me + "@devbox", "--dir", dir]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(existing.map(file => fs.existsSync(file) && fs.readFileSync(file, "utf8")), existing.map(() => "operator data"));
});

function releaseFixture(t) {
  const me = os.userInfo().username;
  const box = pushSandbox(t, { live: true });
  const target = path.join(box.remoteHome, "host");
  const args = ["--server", "devbox", "--dir", target, ...(me === "root" ? ["--allow-root"] : [])];
  const store = target + ".releases";
  const file = (...parts) => path.join(target, ...parts);
  const push = (extra = {}) => box.run(args, extra);
  const recover = () => box.run([...args, "--recover"], { SIMULATE: "npm" });
  return { ...box, args, target, store, file, push, recover };
}

test("a device release uses its locked offline package and rejects damaged input before updating the device", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const file = path.join(kit.repo, "deploy/runtime-ws.tgz");
  const manifest = path.join(kit.repo, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const content = Buffer.from("offline device package");
  lock.packages["node_modules/ws"].integrity = "sha512-" + require("node:crypto").createHash("sha512").update(content).digest("base64");
  fs.writeFileSync(manifest, JSON.stringify(lock));
  fs.writeFileSync(file, content);
  const installed = kit.push();
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const calls = installed.calls.split("\n").filter(line => line.startsWith("npm "));
  assert.equal(calls.length, 2);
  assert.match(calls[0], /^npm cache add \.\/ws\.tgz /);
  assert.match(calls[1], /^npm ci --omit=dev /);
  for (const call of calls) {
    assert.match(call, / --offline /);
    assert.match(call, / --ignore-scripts /);
  }
  assert.equal(fs.existsSync(kit.file("ws.tgz")), false);
  assert.equal(fs.existsSync(kit.file(".runtime-cache")), false);
  const before = fs.readFileSync(kit.file(".pi-remote-kit.json"));
  fs.writeFileSync(file, "truncated");
  const invalid = kit.push();
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stdout + invalid.stderr, /runtime archive/i);
  assert.deepEqual(invalid.calls.split("\n").filter(line => line.startsWith("npm ")), calls);
  assert.deepEqual(fs.readFileSync(kit.file(".pi-remote-kit.json")), before);
  assert.equal(kit.recover().status, 0);
});

test("device pushes fail closed on an interrupted SSH channel, unavailable dependencies, or an active device update", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  fs.mkdirSync(kit.target);
  const env = kit.file(".env");
  fs.writeFileSync(env, "PI_REMOTE_DEVICE_TOKEN=private-fixture-value\n");
  fs.chmodSync(env, 0o644);
  for (const mode of ["damaged", "incomplete", "npm", "locked"]) {
    const result = mode === "locked"
      ? spawnSync("flock", [kit.remoteHome, "bash", path.join(kit.repo, "deploy/linux/push.sh"), ...kit.args], {
          encoding: "utf8", env: { ...process.env, PATH: path.join(kit.root, "bin") + path.delimiter + process.env.PATH },
        })
      : kit.push({ SIMULATE: mode });
    assert.notEqual(result.status, 0, mode);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /private-fixture-value|DONE\./);
    assert.match(output, { damaged: /damaged/, incomplete: /not confirmed/, npm: /Dependency installation failed/,
      locked: /Another device deployment/ }[mode]);
    assert.equal(fs.statSync(env).mode & 0o777, 0o644);
    assert.equal(fs.readFileSync(env, "utf8"), "PI_REMOTE_DEVICE_TOKEN=private-fixture-value\n");
    assert.deepEqual(fs.readdirSync(kit.remoteHome), ["host"]);
    assert.deepEqual(fs.readdirSync(kit.target), [".env"]);
  }
});

test("the device installer declines an unrelated target, a redirected config and another operator's release store", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  fs.mkdirSync(kit.target);
  fs.writeFileSync(kit.file("notes"), "personal");
  let result = kit.push();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /contains other files/);
  assert.equal(fs.readFileSync(kit.file("notes"), "utf8"), "personal");
  fs.renameSync(kit.file("notes"), path.join(kit.remoteHome, "original"));
  fs.symlinkSync("../original", kit.file(".env"));
  result = kit.push();
  assert.notEqual(result.status, 0);
  assert.equal(fs.readlinkSync(kit.file(".env")), "../original");
  fs.unlinkSync(kit.file(".env"));
  fs.mkdirSync(kit.store);
  fs.writeFileSync(path.join(kit.store, "owner"), "not a device release");
  result = kit.push();
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(kit.store, "owner"), "utf8"), "not a device release");
  assert.equal(fs.readFileSync(path.join(kit.remoteHome, "original"), "utf8"), "personal");
  assert.deepEqual(fs.readdirSync(kit.target), []);
});

test("device releases retire clean identical copies but keep operator changes and older config", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const update = () => {
    const result = kit.push();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const saved = () => fs.readdirSync(kit.store).filter(s => s.startsWith("saved-"));
  update();
  update();
  update();
  assert.deepEqual(fs.readdirSync(kit.store).sort(), ["owner", "previous"]);
  fs.writeFileSync(path.join(kit.store, "previous", "notes"), "keep this");
  fs.writeFileSync(kit.file(".env"), "PI_REMOTE_DEVICE_NAME=before\n");
  update();
  const savedDir = path.join(kit.store, saved()[0]);
  assert.equal(fs.readFileSync(path.join(savedDir, "notes"), "utf8"), "keep this");
  fs.writeFileSync(kit.file(".env"), "PI_REMOTE_DEVICE_NAME=after\n");
  update();
  assert.equal(saved().length, 2);
  const config = saved().map(name => path.join(kit.store, name, ".env")).find(name => fs.existsSync(name));
  assert.equal(fs.readFileSync(config, "utf8"), "PI_REMOTE_DEVICE_NAME=before\n");
  assert.equal(fs.readFileSync(kit.file(".env"), "utf8"), "PI_REMOTE_DEVICE_NAME=after\n");
  assert.equal(fs.readFileSync(path.join(savedDir, "notes"), "utf8"), "keep this");
});

test("a device update killed during each rename recovers with the registry offline", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const helper = path.join(kit.root, "interrupt.cjs");
  const mark = path.join(kit.root, "step");
  fs.writeFileSync(helper, `
const fs = require("node:fs"), path = require("node:path");
if (process.argv[1]?.endsWith("/publish-kit.cjs") && process.argv[2] === "install") {
  const { POINT, MARK } = process.env;
  const target = process.argv[4];
  function stop() {
    fs.writeFileSync(MARK, POINT);
    process.kill(process.pid, "SIGKILL");
  }
  const rename = fs.renameSync, write = fs.writeFileSync;
  fs.renameSync = function(from, to) {
    if (POINT === "installed" && to.endsWith("/confirmed")) stop();
    const result = rename(from, to);
    if ((POINT === "confirmed" && to.endsWith("/confirmed")) ||
        (POINT === "journal" && to.endsWith("/pending")) ||
        (POINT === "before" && from === target) ||
        (POINT === "new" && to === target) ||
        (POINT === "saved" && path.basename(to).startsWith("saved-")) ||
        (POINT === "previous" && to.endsWith("/previous"))) stop();
    return result;
  };
  fs.writeFileSync = function(file, ...args) {
    if (POINT === "disk" && path.basename(String(file)).startsWith("confirm-")) {
      write(MARK, POINT);
      write(file, "short");
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    }
    return write(file, ...args);
  };
}
`);
  const requireInstall = () => {
    const r = kit.push();
    assert.equal(r.status, 0, r.stdout + r.stderr);
  };
  requireInstall();
  fs.writeFileSync(kit.file(".env"), "PI_REMOTE_DEVICE_ID=recovery-fixture\n", { mode: 0o600 });
  requireInstall();
  const entry = path.join(kit.remoteHome, ".pi", "agent", "extensions", "pi-remote-sync.ts");
  const { extensionMatches } = require("../deploy/lib/sync-profile.cjs");
  const source = path.join(kit.repo, "extension/pi-remote-sync.ts");
  const active = kit.file("extension/pi-remote-sync.ts");
  const points = ["journal", "before", "new", "installed", "disk", "confirmed", "saved", "previous"];
  for (const [i, point] of points.entries()) {
    const original = fs.readFileSync(active);
    fs.appendFileSync(source, "\n// device " + point + "\n");
    const result = kit.push({ NODE_OPTIONS: "--require=" + helper, MARK: mark, POINT: point });
    assert.notEqual(result.status, 0, point);
    assert.equal(fs.readFileSync(mark, "utf8"), point);
    assert.ok(fs.existsSync(path.join(kit.store, "pending/plan.json")));
    if (point === "before") {
      assert.equal(fs.existsSync(kit.target), false);
      // A separately restored copy must never be moved or overwritten.
      fs.mkdirSync(kit.target);
      fs.writeFileSync(kit.file("keep"), "operator copy");
      assert.notEqual(kit.recover().status, 0);
      assert.equal(fs.readFileSync(kit.file("keep"), "utf8"), "operator copy");
      fs.renameSync(kit.target, kit.target + ".manual");
    }
    if (point === "new") {
      const other = path.join(kit.root, "wrong-profile");
      assert.notEqual(kit.run([...kit.args, "--recover"], { PI_CODING_AGENT_DIR: other }).status, 0);
      assert.ok(fs.existsSync(path.join(kit.store, "pending/plan.json")));
      assert.equal(fs.existsSync(other), false);
    }
    const recovered = kit.recover();
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(fs.existsSync(path.join(kit.store, "pending")), false);
    assert.deepEqual(fs.readFileSync(active), i < 3 ? original : fs.readFileSync(source), point);
    assert.equal(extensionMatches(active, entry), true, point);
    assert.equal(fs.readFileSync(kit.file(".env"), "utf8"), "PI_REMOTE_DEVICE_ID=recovery-fixture\n");
    assert.equal(fs.statSync(kit.file(".env")).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(kit.remoteHome).some(name => name.startsWith("host.new.")), false);
  }
  assert.equal(kit.recover().status, 0, "no-op recovery is safe");
});

test("updates preserve local pairing and a paused device window across repeated pushes", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const update = () => {
    const result = kit.push();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result;
  };
  update();
  const env = kit.file(".env");
  const id = require("node:crypto").randomUUID();
  const file = kit.file("pi-remote-device.key.json");
  const state = kit.file("private", "control.json");
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(env, "PI_REMOTE_DEVICE_ID=" + id + "\nPI_REMOTE_DEVICE_KEY_FILE=" + file +
    "\nPI_REMOTE_ATTACH_FILE=private/control.json\n", { mode: 0o600 });
  const initial = attach.ensureDeviceKeys(env, { deviceId: id, env: {} });
  assert.equal(initial.file, file);
  const bytes = fs.readFileSync(file);
  const control = state + ".control.json";
  fs.writeFileSync(control, JSON.stringify({ v: 1, mode: "paused", deviceId: id, at: 1 }), { mode: 0o600 });
  const verify = result => {
    assert.equal(fs.existsSync(file), true, "the original paired identity must remain available to this device");
    assert.ok(fs.readFileSync(file).equals(bytes));
    assert.equal(attach.loadDeviceKeys(file).deviceId, id);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(require("../deploy/lib/window-control.cjs").paused(state, id), true);
    assert.equal((result.stdout + result.stderr).includes(initial.keys.sign.priv), false);
  };
  verify(update());
  const custom = kit.file("private", "paired.json");
  fs.renameSync(file, custom);
  fs.writeFileSync(env, fs.readFileSync(env,"utf8").replace(file, "private/paired.json"));
  update();
  assert.ok(fs.readFileSync(custom).equals(bytes));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.statSync(path.dirname(custom)).mode & 0o777, 0o700);
});

test("an active launcher, nested Pi profile or redirected identity blocks a kit switch", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const installed = kit.push();
  assert.equal(installed.status, 0, installed.stderr);
  const original = fs.statSync(kit.target).ino;
  const profile = path.join(kit.remoteHome, ".pi/agent");
  const live = path.join(profile, "remote-attach.json");
  fs.writeFileSync(live, JSON.stringify({ pid: process.pid, deviceId: "local", startedAt: Date.now() }));
  const busy = kit.push();
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, /launcher is active/);
  fs.unlinkSync(live);
  const nested = kit.file(".profile");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "notes"), "retain");
  const redirected = path.join(kit.remoteHome, "linked");
  fs.symlinkSync(nested, redirected);
  for (const selected of [nested, redirected]) {
    const result = kit.push({ PI_CODING_AGENT_DIR: selected });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside the device kit/);
  }
  fs.writeFileSync(kit.file(".env"), "PI_REMOTE_DEVICE_KEY_FILE=credentials/key.json\n");
  fs.symlinkSync(profile, kit.file("credentials"));
  fs.writeFileSync(path.join(profile, "key.json"), "local only");
  const linked = kit.push();
  assert.notEqual(linked.status, 0);
  assert.equal(fs.readFileSync(path.join(profile, "key.json"), "utf8"), "local only");
  assert.equal(fs.readFileSync(path.join(nested, "notes"), "utf8"), "retain");
  assert.equal(fs.statSync(kit.target).ino, original);
});

test("device preflight, publication and doctor resolve a relative Pi profile from the same login directory", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const relative = "pi profiles/selected";
  const selected = path.join(kit.remoteHome, relative);
  for (const profile of [relative, "./" + relative]) {
    const result = kit.push({ PI_CODING_AGENT_DIR: profile });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /\[ok\]   Extension synced/);
    const settings = JSON.parse(fs.readFileSync(path.join(selected, "pi-remote.json"), "utf8"));
    assert.equal(settings.rootDir, kit.target);
    assert.equal(fs.existsSync(path.join(selected, "extensions/pi-remote-sync.ts")), true);
    assert.equal(fs.existsSync(kit.file("pi profiles")), false);
    assert.equal(fs.existsSync(path.join(kit.remoteHome, ".pi")), false);
  }
});

test("updates never move a selected profile link, session history, identity or pause setting into another release", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const first = kit.push();
  assert.equal(first.status, 0, first.stderr);
  const profile = path.join(kit.remoteHome, ".pi/agent");
  const config = path.join(profile, "pi-remote.json");
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config)), autoAttach: false }));
  const original = fs.statSync(kit.target).ino;
  const held = () => {
    assert.equal(fs.statSync(kit.target).ino, original);
    assert.equal(JSON.parse(fs.readFileSync(config)).autoAttach, false);
    assert.equal(fs.existsSync(path.join(kit.store, "pending")), false);
  };
  const alias = kit.file("selected-profile");
  fs.symlinkSync(profile, alias);
  const external = path.join(kit.remoteHome, "custom-state");
  fs.writeFileSync(kit.file(".env"), "PI_REMOTE_ATTACH_FILE=" + external + "\n");
  const badProfile = kit.push({ PI_CODING_AGENT_DIR: alias });
  assert.notEqual(badProfile.status, 0);
  assert.match(badProfile.stderr, /outside the device kit/);
  assert.equal(fs.readlinkSync(alias), profile);
  held();

  const sessions = kit.file("history");
  fs.mkdirSync(sessions);
  const chat = path.join(sessions, "chat.jsonl");
  fs.writeFileSync(chat, '{"type":"synthetic"}\n');
  fs.symlinkSync(sessions, path.join(profile, "sessions"));
  for (const env of [{}, { PI_CODING_AGENT_SESSION_DIR: sessions }]) {
    const result = kit.push(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PI_CODING_AGENT_SESSION_DIR/);
    assert.equal(fs.readFileSync(chat, "utf8"), '{"type":"synthetic"}\n');
    held();
  }
  fs.unlinkSync(path.join(profile, "sessions"));
  const previous = path.join(kit.store, "previous");
  fs.mkdirSync(previous);
  const linked = path.join(kit.remoteHome, "previous-link");
  fs.symlinkSync(previous, linked);
  const paused = path.join(previous, "state.control.json");
  const pair = path.join(previous, "pair.json");
  fs.writeFileSync(paused, '{"v":1,"mode":"paused","deviceId":"local","at":1}');
  fs.writeFileSync(pair, "original identity");
  for (const setting of [
    "PI_REMOTE_ATTACH_FILE=" + path.join(previous, "state"),
    "PI_REMOTE_DEVICE_KEY_FILE=" + path.join(linked, "pair.json"),
  ]) {
    fs.writeFileSync(kit.file(".env"), setting + "\n");
    const result = kit.push();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /rotating release directory/);
    assert.equal(JSON.parse(fs.readFileSync(paused)).mode, "paused");
    assert.equal(fs.readFileSync(pair, "utf8"), "original identity");
    held();
  }
});

test("push and offline recovery find the user's newest nvm Node in a minimal SSH environment", {
  skip: process.platform !== "linux",
}, t => {
  const kit = releaseFixture(t);
  const tools = path.join(kit.root, "system tools");
  fs.mkdirSync(tools);
  for (const name of ["basename", "bash", "cat", "chmod", "cut", "dirname", "find", "flock", "head", "id", "ln",
    "mkdir", "mktemp", "rm", "sha256sum", "sort", "tail", "tar"]) {
    const source = ["/usr/bin", "/bin"].map(dir => path.join(dir, name)).find(file => fs.existsSync(file));
    assert.ok(source, "test host is missing " + name);
    fs.symlinkSync(source, path.join(tools, name));
  }
  const login = { DEVICE_PATH_FOR_TEST: tools };
  const missing = kit.push(login);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /SSH PATH and nvm/);
  assert.equal(fs.existsSync(kit.target), false);

  const versions = path.join(kit.remoteHome, ".nvm", "versions", "node");
  const older = path.join(versions, "v9.1.0/bin");
  const current = path.join(versions, process.version, "bin");
  fs.mkdirSync(older, { recursive: true });
  fs.mkdirSync(current, { recursive: true });
  fs.writeFileSync(path.join(older, "node"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(current, "node"));
  fs.symlinkSync(path.join(kit.root, "bin/npm"), path.join(current, "npm"));
  const result = kit.push(login);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\[ok\]   Extension synced/);
  fs.unlinkSync(path.join(current, "npm"));
  const recovery = kit.run([...kit.args, "--recover"], login);
  assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
});
