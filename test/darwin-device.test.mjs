// macOS device (deploy/darwin/device.cjs) command behavior: .env generation, root guard, tmux arg shape,
// attach window start/stop and failure capture, pi session listing; aligned with linux-device.test.cjs for darwin.
// Uses a fake tmux (records calls + scripted replies) so tests do not require a real macOS environment.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const device = require("../deploy/darwin/device.cjs");
const attach = require("../deploy/attach.cjs");

const REPO = path.join(import.meta.dirname, "..");

function tmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const DEPLOY_LIB_FILES = fs.readdirSync(path.join(REPO, "deploy", "lib")).filter((f) => f.endsWith(".cjs") || f === "launch-values.sh").map((f) => "deploy/lib/" + f);
const KIT_FILES = ["relay/dirLock.js", "relay/util.js", "deploy/attach.cjs", ...DEPLOY_LIB_FILES, "deploy/session-library.cjs", "deploy/start-pi.sh", "deploy/darwin/device.cjs", "deploy/darwin/device.sh", "deploy/darwin/supervise-attach.sh", "extension/pi-remote-sync.ts", "protocol/v5.json", ".env.example"];

/** Sandbox: kit (only required files) + home dir + two project dirs. Writes .env inside sandbox, never touching the repo. */
function sandbox(t) {
  const root = tmp("pi-darwin-dev-");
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
  fs.mkdirSync(path.join(work, "a b;"), { recursive: true });
  return { root, kit, home, work, envPath: path.join(kit, ".env") };
}

function fakePi(file, version = "1.0.2") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && echo ${version}\n`, { mode: 0o755 });
  return file;
}

/** Fake tmux: records every call; session map updates on new-session / kill-session. */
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
    platform: "darwin",
    uid: 501,
    user: "piuser",
    env: { PATH: "/usr/bin:/bin", HOME: box.home, LANG: "en_US.UTF-8", ...(extra.env || {}) },
    tmux: extra.tmux ? extra.tmux.run : fakeTmux().run,
    out: (line) => out.push(String(line)),
    err: (line) => err.push(String(line)),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    upWaitMs: 400,
    downWaitMs: 300,
    // Look for pi only inside the sandbox so host installation state does not affect results.
    piFallbacks: [path.join(box.home, ".local", "bin", "pi"), path.join(box.home, ".npm-global", "bin", "pi")],
    ...extra.opts,
  });
  return { ctx, out, err, text: () => out.join("\n"), errText: () => err.join("\n") };
}

function pairedEnv(box, extra = "") {
  fs.writeFileSync(
    box.envPath,
    ["PI_REMOTE_RELAY=ws://127.0.0.1:7001", "PI_REMOTE_DEVICE_ID=dev-mac-1", "PI_REMOTE_DEVICE_TOKEN=tok-abc", `PI_REMOTE_PROJECTS=${path.join(box.work, "app")}`, extra, ""].join("\n"),
    { mode: 0o600 },
  );
}

/** Fake attach: writes the state file when tmux opens the window (as real attach does after auth succeeds). */
function writesState(box, deviceId = "dev-mac-1") {
  return () => {
    const file = path.join(box.home, ".pi", "agent", "remote-attach.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, deviceId, accountId: "admin", relay: "ws://127.0.0.1:7001", startedAt: Date.now(), expiresAt: Date.now() + 2 * 3600e3 }));
  };
}

// ---------- init ----------

test("init: creates .env (600) from template, loopback relay, clears placeholder token/label, tmux launcher, absolute pi path", async (t) => {
  const box = sandbox(t);
  const pi = fakePi(path.join(box.home, ".local", "bin", "pi"));
  const app = path.join(box.work, "app");
  const other = path.join(box.work, "we ird $x");
  const { ctx, text } = ctxFor(box);
  assert.equal(await device.main(["init", "--projects", `${app}/; ${other}`, "--name", "MacBook"], ctx), 0);
  if (process.platform !== "win32") assert.equal(fs.statSync(box.envPath).mode & 0o777, 0o600);
  const env = attach.parseEnv(fs.readFileSync(box.envPath, "utf8"));
  assert.equal(env.PI_REMOTE_RELAY, device.LOOPBACK_RELAY);
  assert.equal(env.PI_REMOTE_TOKEN, "", "template change-me must not remain for login");
  assert.equal(env.PI_REMOTE_LABEL, "", "default sample label is not the Mac's name");
  assert.equal(env.PI_REMOTE_DEVICE_NAME, "MacBook");
  assert.equal(env.PI_REMOTE_PROJECTS, `${app};${other}`, "strips trailing slash and spaces around semicolons; keeps $ and spaces");
  assert.equal(env.PI_REMOTE_LAUNCHER, "tmux", "macOS device.sh defaults to tmux");
  assert.equal(env.PI_REMOTE_PI_BIN, pi, "finds pi outside PATH and writes absolute path");
  assert.match(text(), /unpaired/);
  assert.match(text(), /device\.sh pair XXXX-XXXX/);
});

test("init: validates args (ws(s):// relay, existing absolute project dirs, single-line name); writes no .env on error", async (t) => {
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

// ---------- root ----------

test("root: rejects init / pair / up / start without suggesting adduser on darwin", async (t) => {
  const box = sandbox(t);
  const tmux = fakeTmux();
  for (const args of [["init"], ["pair", "ABCD-EFGH"], ["up"], ["start", box.work]]) {
    const { ctx, errText } = ctxFor(box, { tmux, opts: { uid: 0 } });
    assert.equal(await device.main(args, ctx), 2, args[0]);
    assert.match(errText(), /Do not run pi as root/, args[0]);
    // macOS build omits the adduser suggestion (present on Linux).
    assert.doesNotMatch(errText(), /adduser/, args[0] + " must not mention adduser");
  }
  assert.equal(fs.existsSync(box.envPath), false);
  assert.equal(tmux.calls.some((c) => c[0] === "new-session"), false);
});

// ---------- up ----------

test("up: blocks when unpaired; launches tmux via darwin/supervise-attach.sh with PI_REMOTE_SUPERVISED=1", async (t) => {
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
    "/bin/sh", path.join(box.kit, "deploy", "darwin", "supervise-attach.sh"),
    process.execPath, path.join(box.kit, "deploy", "attach.cjs"),
    path.join(box.work, "app"), path.join(box.work, "a b\\;"),
    ";", "set-option", "-w", "-t", `=${device.ATTACH_SESSION}:`, "remain-on-exit", "failed",
  ]);
  for (const c of tmux.calls) if (c.includes("-t")) assert.match(c[c.indexOf("-t") + 1], /^=/, "targets must use exact = match: " + c.join(" "));
  assert.match(text(), /Attach window opened/);
  assert.match(text(), /tmux attach -t pi-remote-attach/);
});

test("up: does not reopen an already-open window; suggests brew install when tmux is missing", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const tmux = fakeTmux({ onNew: writesState(box) });
  const { ctx } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], ctx), 0);

  const before = tmux.calls.length;
  const again = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], again.ctx), 0);
  assert.equal(tmux.calls.slice(before).some((c) => c[0] === "new-session"), false, "does not open a second window");
  assert.match(again.text(), /Attach window is running \(tmux session pi-remote-attach\)/);

  const missing = ctxFor(box, { tmux: fakeTmux({ version: "" }) });
  assert.equal(await device.main(["up"], missing.ctx), 1);
  assert.match(missing.errText(), /brew install tmux/, "macOS should suggest brew install");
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

test("up: captures pane output when window exits immediately", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const tmux = fakeTmux({
    onNew: (s) => {
      s.dead = true;
      s.status = 1;
      s.screen = ["Connecting…", "relay auth failed: this device has been revoked"];
    },
  });
  const { ctx, errText } = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], ctx), 1);
  assert.match(errText(), /exit code 1/);
  assert.match(errText(), /revoked/);
  assert.equal(tmux.sessions.has(device.ATTACH_SESSION), false, "cleans up failed session after capturing output");
});

// ---------- down ----------

test("down: closes tmux session", async (t) => {
  const box = sandbox(t);
  pairedEnv(box);
  const state = path.join(box.home, ".pi", "agent", "remote-attach.json");
  const tmux = fakeTmux({ onNew: writesState(box) });
  const upCtx = ctxFor(box, { tmux });
  assert.equal(await device.main(["up"], upCtx.ctx), 0);
  assert.ok(tmux.sessions.has(device.ATTACH_SESSION));

  // Real attach deletes its state file on SIGHUP; simulate that here.
  const killing = fakeTmux();
  killing.sessions.set(device.ATTACH_SESSION, tmux.sessions.get(device.ATTACH_SESSION));
  const origRun = killing.run;
  killing.run = (args, opts) => {
    if (args[0] === "kill-session") fs.rmSync(state, { force: true });
    return origRun(args, opts);
  };
  const { ctx, text } = ctxFor(box, { tmux: killing });
  assert.equal(await device.main(["down"], ctx), 0);
  assert.match(text(), /Attach window stopped/);
  assert.equal(killing.sessions.has(device.ATTACH_SESSION), false);
});

test("down: cleans up when window is not running", async (t) => {
  const box = sandbox(t);
  const { ctx, text } = ctxFor(box);
  assert.equal(await device.main(["down"], ctx), 0);
  assert.match(text(), /not running/);
});

// ---------- sessions / clean ----------

test("sessions: lists pi tmux sessions", async (t) => {
  const box = sandbox(t);
  const tmux = fakeTmux();
  tmux.sessions.set("pi-app-abc123456789", { name: "pi-app-abc123456789", cwd: "/tmp/app", dead: false, status: null, screen: [], created: Math.floor(Date.now() / 1000) });
  tmux.sessions.set("pi-web-def456789012", { name: "pi-web-def456789012", cwd: "/tmp/web", dead: true, status: 0, screen: [], created: Math.floor(Date.now() / 1000) });
  const { ctx, text } = ctxFor(box, { tmux });
  assert.equal(await device.main(["sessions"], ctx), 0);
  assert.match(text(), /pi-app-abc123456789/);
  assert.match(text(), /running/);
  assert.match(text(), /exited/);
  assert.match(text(), /clean/);
});

test("clean: removes exited pi sessions", async (t) => {
  const box = sandbox(t);
  const tmux = fakeTmux();
  tmux.sessions.set("pi-dead-aaa123456789", { name: "pi-dead-aaa123456789", cwd: "/tmp", dead: true, status: 1, screen: [], created: Math.floor(Date.now() / 1000) });
  tmux.sessions.set("pi-alive-bbb123456789", { name: "pi-alive-bbb123456789", cwd: "/tmp", dead: false, status: null, screen: [], created: Math.floor(Date.now() / 1000) });
  const { ctx, text } = ctxFor(box, { tmux });
  assert.equal(await device.main(["clean"], ctx), 0);
  assert.match(text(), /Removed 1 exited pi session/);
  assert.equal(tmux.sessions.has("pi-dead-aaa123456789"), false);
  assert.ok(tmux.sessions.has("pi-alive-bbb123456789"));
});

// ---------- help ----------

test("help: prints usage text", async (t) => {
  const box = sandbox(t);
  const { ctx, text } = ctxFor(box);
  assert.equal(await device.main(["help"], ctx), 0);
  assert.match(text(), /macOS device/);
  assert.match(text(), /device\.sh init/);
  assert.match(text(), /device\.sh up/);
  assert.match(text(), /device\.sh doctor/);
});

test("unknown command returns exit code 2", async (t) => {
  const box = sandbox(t);
  const { ctx, errText } = ctxFor(box);
  assert.equal(await device.main(["bogus"], ctx), 2);
  assert.match(errText(), /Unknown command/);
});

// ---------- superviseSh points to darwin ----------

test("makeContext: superviseSh and deviceSh point under deploy/darwin/", (t) => {
  const ctx = device.makeContext({ kit: "/fake/kit", platform: "darwin" });
  assert.match(ctx.superviseSh, /deploy[\\/]darwin[\\/]supervise-attach\.sh$/);
  assert.match(ctx.deviceSh, /deploy[\\/]darwin[\\/]device\.sh$/);
});

// ---------- piFallbacks includes Homebrew paths ----------

test("piFallbacks: includes /opt/homebrew/bin/pi and /usr/local/bin/pi", (t) => {
  const fb = device.piFallbacks("/Users/test", {});
  assert.ok(fb.includes("/opt/homebrew/bin/pi"), "should include Apple Silicon Homebrew path");
  assert.ok(fb.includes("/usr/local/bin/pi"), "should include Intel Homebrew path");
});

// ---------- findPi ----------

test("findPi: PIN -> PATH -> common locations", (t) => {
  const box = { home: "/tmp/pi-test-find-" + process.pid };
  fs.mkdirSync(box.home, { recursive: true });
  const pi = fakePi(path.join(box.home, ".local", "bin", "pi"));
  const ctx = device.makeContext({ home: box.home, env: { PATH: "", HOME: box.home }, piFallbacks: [pi] });
  const found = device.findPi(ctx, "");
  assert.ok(found);
  assert.equal(found.path, pi);
  assert.equal(found.ok, true);
  fs.rmSync(box.home, { recursive: true, force: true });
});
