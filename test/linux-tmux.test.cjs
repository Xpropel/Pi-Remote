const { issuePairing } = require("./helpers/device-admin.cjs");
// Real tmux integration tests for Linux devices (server mode, deploy/README.md): each test spawns
// its own isolated tmux server (TMUX_TMPDIR in a temp dir so the developer's tmux is untouched)
// and an in-process relay on ephemeral ports. Skipped entirely when tmux is unavailable.
// New tmux sessions inherit the tmux server's environment (not the client's), so sharing a server
// across tests would leak HOME between tests and touch the real ~/.pi.
//   1. attach follows Linux rules for harness_start: runs start-pi in detached tmux session, preserving cwd and --session
//   2. device.sh full flow: init -> pair -> up -> web harness_start -> pi starts with .env credentials
//      -> status / sessions -> down (removes state file without killing pi)
//   3. Failed pi launch preserves pane (remain-on-exit failed), sessions shows exit code, clean removes it; trailing semicolon cwd works
//   4. Immediate pi exit on harness_start returns spawn_failed; fixing it lets the same directory relaunch immediately
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const attach = require("../deploy/attach.cjs");

const REPO = path.join(__dirname, "..");
const ADMIN_TOKEN = "test-admin-token-tmux-3a7d";
const DEPLOY_LIB_FILES = fs.readdirSync(path.join(REPO, "deploy", "lib")).filter((f) => f.endsWith(".cjs") || f.endsWith(".mjs") || f === "launch-values.sh").map((f) => "deploy/lib/" + f);
const KIT_FILES = [
  "relay/dirLock.js",
  "relay/util.js",
  "deploy/attach.cjs",
  ...DEPLOY_LIB_FILES,
  "deploy/session-library.cjs",
  "deploy/attach.sh",
  "deploy/start-pi.sh",
  "deploy/sync-extension.sh",
  "deploy/linux/device.cjs",
  "deploy/linux/device.sh",
  "deploy/linux/supervise-attach.sh",
  "extension/pi-remote-sync.ts",
  "protocol/v5.json",
  "package.json",
  ".env.example",
];

delete process.env.TMUX;
const probe = spawnSync("tmux", ["-V"], { encoding: "utf8" });
const NO_TMUX = probe.error || probe.status !== 0 ? "tmux not installed" : false;
const m = /(\d+)\.(\d+)/.exec(String(probe.stdout || ""));
const KEEPS_FAILED = !m || Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 2);

function tmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Dedicated tmux server for this test (short dir under /tmp due to socket path limits); killed on cleanup. */
function ownTmux(t, home) {
  const dir = fs.realpathSync.native(fs.mkdtempSync("/tmp/pitmx-"));
  const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, HOME: process.env.HOME };
  process.env.TMUX_TMPDIR = dir;
  if (home) process.env.HOME = home;
  const env = { ...process.env, TMUX_TMPDIR: dir };
  t.after(() => {
    spawnSync("tmux", ["kill-server"], { env });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, env };
}

const until = async (pred, ms = 5000, what = "condition") => {
  const t0 = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("Timed out waiting for: " + what);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Write a fake pi binary: records cwd, env vars, and args, then sleeps so the tmux session stays alive. */
function fakePi(file, seenDir) {
  fs.writeFileSync(
    file,
    [
      "#!/bin/bash",
      // Publish only complete records. Bash creates an empty file before
      // writing the first argument, while the test polls this directory.
      `out=${attach.shellQuote(seenDir)}/pi-$$.txt`,
      'printf \'%s\\n\' "$PWD" "DEV=$PI_REMOTE_DEVICE_ID" "TOK=${PI_REMOTE_DEVICE_TOKEN:+set}" "KEY=${PI_REMOTE_DEVICE_KEY_FILE:+set}" "RELAY=$PI_REMOTE_RELAY" "ARGS" "$@" > "$out.tmp" && mv -- "$out.tmp" "$out" || exit 1',
      "exec sleep 600",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return file;
}

function seen(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => /^pi-\d+\.txt$/.test(n))
    .map((n) => fs.readFileSync(path.join(dir, n), "utf8").split("\n"));
}

function tmuxPanes() {
  const r = spawnSync("tmux", ["list-panes", "-a", "-F", "#{session_name}\t#{pane_dead}\t#{pane_dead_status}\t#{session_path}"], { encoding: "utf8", env: process.env });
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, dead, status, cwd] = l.split("\t");
      return { name, dead: dead === "1", status: status === "" ? null : Number(status), cwd };
    });
}

/** Sandboxed kit + home directory: .env, state files, and extension dir stay inside the sandbox. */
function sandbox(t) {
  const root = tmp("pi-linux-tmux-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  for (const rel of KIT_FILES) {
    fs.mkdirSync(path.dirname(path.join(kit, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(kit, rel));
    fs.chmodSync(path.join(kit, rel), fs.statSync(path.join(REPO, rel)).mode & 0o777);
  }
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(kit, "node_modules"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const seenDir = path.join(root, "seen");
  for (const d of [home, bin, seenDir]) fs.mkdirSync(d, { recursive: true });
  const tmux = ownTmux(t, home);
  const env = { PATH: bin + path.delimiter + process.env.PATH, HOME: home, LANG: "C.UTF-8", TMUX_TMPDIR: tmux.dir };
  const device = (args, extraEnv = {}, cwd = root) =>
    new Promise((resolve) => {
      // Spawn async so the in-process relay event loop is never blocked
      const child = spawn(process.execPath, [path.join(kit, "deploy", "linux", "device.cjs"), ...args], { cwd, env: { ...env, ...extraEnv } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  return { root, kit, home, bin, seenDir, env, device };
}

async function relayWithViewer(t, root) {
  const { startRelay } = require("../relay/server.js");
  const WebSocket = require("ws");
  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: path.join(root, "rooms"),
    accountsDir: path.join(root, "accounts"),
    quiet: true,
    exitOnListenError: false,
    localToken: "lt",
    viewerToken: "vt",
    adminToken: ADMIN_TOKEN,
    persistTranscripts: false,
  });
  const ws = new WebSocket(`ws://127.0.0.1:${relay.viewerPort}/`);
  const frames = [];
  const project = require("./helpers/observe-roster.cjs").observeRoster();
  ws.on("message", (d) => frames.push(project(JSON.parse(String(d)))));
  await new Promise((r) => ws.once("open", r));
  t.after(async () => {
    ws.close();
    await relay.close();
  });
  const take = (pred, what, ms) => until(() => frames.find(pred), ms, what);
  ws.send(JSON.stringify({ type: "auth", role: "viewer", token: "vt", proto: 5, caps: ["err.v5", "device.token"] }));
  await take((f) => f.type === "auth_result" && f.ok, "viewer auth");
  return { relay, frames, take, send: (o) => ws.send(JSON.stringify(o)) };
}

test("attach (Linux rules) + real tmux: harness_start launches start-pi in detached session preserving special chars in cwd and --session", { skip: NO_TMUX }, async (t) => {
  const root = tmp("pi-linux-attach-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "home"));
  ownTmux(t, path.join(root, "home"));
  const dirA = path.join(root, `my app's $dir`);
  const dirB = path.join(root, "b `x` & y");
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const seenDir = path.join(root, "seen");
  fs.mkdirSync(seenDir);
  const startPi = path.join(root, "fake start-pi.sh");
  fs.writeFileSync(startPi, `out=${attach.shellQuote(seenDir)}/start-$$.txt
printf '%s\\n' "$PWD" "$@" > "$out.tmp" && mv -- "$out.tmp" "$out" || exit 1
exec sleep 600
`);
  const sessionPath = path.join(root, "sess 'q' $(id).jsonl");
  const frames = [];
  const ctl = new attach.AttachController({
    platform: "linux",
    launcher: "tmux",
    relay: "ws://127.0.0.1:9",
    deviceId: "dev-linux",
    projects: [dirA, dirB],
    attachFile: path.join(root, "remote-attach.json"),
    startPi,
    status: false,
    writeOut: () => {},
    exit: () => {},
    sessionLookup: async (id) => (id === "s1" ? { id: "s1", path: sessionPath, cwd: dirB, deleted: false } : null),
  });
  ctl.ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() {} };

  await ctl.onHarness({ id: "h1", command: "harness_start", args: { cwd: dirA } });
  await ctl.onHarness({ id: "h2", command: "harness_start", args: { sessionId: "s1" } });
  assert.deepEqual(frames.map((f) => [f.id, f.ok, f.status]), [["h1", true, "started"], ["h2", true, "started"]]);
  const files = await until(() => {
    const names = fs.readdirSync(seenDir).filter(name => name.endsWith(".txt"));
    return names.length === 2 ? names.map((n) => fs.readFileSync(path.join(seenDir, n), "utf8").trim().split("\n")) : null;
  }, 5000, "both start-pi instances running");
  const byCwd = Object.fromEntries(files.map((lines) => [lines[0], lines.slice(1)]));
  assert.deepEqual(byCwd[dirA], [], "new session passes no args");
  assert.deepEqual(byCwd[dirB], ["--session", sessionPath], "session file path arrives verbatim");
  const names = tmuxPanes().map((p) => p.name);
  assert.ok(names.some((n) => /^pi-my_app_s_dir-[a-z0-9]+$/.test(n)), names.join(" "));
  assert.ok(names.some((n) => /^pi-b_x_y-[a-z0-9]+$/.test(n)), names.join(" "));
});

test("device.sh full flow (real tmux + in-process relay): init -> pair -> up -> harness_start -> status / sessions -> down", { skip: NO_TMUX }, async (t) => {
  const box = sandbox(t);
  const { relay, frames, take, send } = await relayWithViewer(t, box.root);
  const app = path.join(box.root, "work", "app");
  const weird = path.join(box.root, "work", "we ird $x");
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(weird, { recursive: true });
  fakePi(path.join(box.bin, "pi"), box.seenDir);
  const relayUrl = `ws://127.0.0.1:${relay.localPort}`;
  const viewerEnv = { PI_REMOTE_VIEWER_PORT: String(relay.viewerPort) };

  const init = await box.device(["init", "--projects", `${app};${weird}`, "--relay", relayUrl, "--name", "Cloud Host"]);
  assert.equal(init.code, 0, init.stderr);
  send(issuePairing(relay, "pc1", ADMIN_TOKEN, { name: "Cloud Host" }));
  const code = (await take((f) => f.type === "result" && f.id === "pc1", "pairing code")).data.code;
  const pair = await box.device(["pair", code]);
  assert.equal(pair.code, 0, pair.stdout + pair.stderr);
  const env = attach.parseEnv(fs.readFileSync(path.join(box.kit, ".env"), "utf8"));
  assert.equal(env.PI_REMOTE_PI_BIN, path.join(box.bin, "pi"));

  const up = await box.device(["up", "--max-hours", "1"], viewerEnv);
  assert.equal(up.code, 0, up.stdout + up.stderr);
  assert.match(up.stdout, /Attach window opened \(tmux session pi-remote-attach\)/);
  const listed = await take((f) => f.type === "roster" && (f.devices || []).some((d) => d.id === env.PI_REMOTE_DEVICE_ID && d.online), "device online");
  const dev = listed.devices.find((d) => d.id === env.PI_REMOTE_DEVICE_ID);
  // After identity key stage 1, pair registers the public key and invalidates the device token row
  // (design §3.4). The active identity itself now qualifies as paired, without a device token.
  assert.deepEqual([dev.name, dev.auth, dev.paired, dev.platform], ["Cloud Host", "key", true, attach.platformId(process.platform)]);
  assert.deepEqual(dev.projects, [app, weird]);
  const state = JSON.parse(fs.readFileSync(path.join(box.home, ".pi", "agent", "remote-attach.json"), "utf8"));
  assert.equal(state.deviceId, env.PI_REMOTE_DEVICE_ID);

  send({ type: "command", id: "h1", deviceId: env.PI_REMOTE_DEVICE_ID, command: "harness_start", args: { cwd: weird } });
  const ack = await take((f) => f.type === "ack" && f.id === "h1", "harness_start ack");
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.status, "started");
  const pi = await until(() => seen(box.seenDir)[0], 5000, "pi started");
  assert.equal(pi[0], weird, "starts in directory picked from web UI");
  assert.deepEqual(pi.slice(1, 5), [`DEV=${env.PI_REMOTE_DEVICE_ID}`, "TOK=", "KEY=set", `RELAY=${relayUrl}`], "start-pi.sh forwards device id, key file path, and relay (device token is empty per design §3.4)");

  const sessions = await box.device(["sessions"]);
  assert.match(sessions.stdout, /pi-we_ird_x-[a-z0-9]+ .*we ird \$x .*running/);
  const status = await box.device(["status"], viewerEnv);
  assert.match(status.stdout, /Attach window is running \(tmux session pi-remote-attach\)/);
  assert.match(status.stdout, /Relay: ws:\/\/127\.0\.0\.1:\d+ \| proto 5 \| .* \| online devices 1/);
  assert.match(status.stdout, /Cloud Host \(.*\) \| paired/);

  const again = await box.device(["up"], viewerEnv);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /Attach window is running \(tmux session pi-remote-attach\)/);

  frames.length = 0;
  const down = await box.device(["down"]);
  assert.equal(down.code, 0, down.stdout + down.stderr);
  assert.equal(fs.existsSync(path.join(box.home, ".pi", "agent", "remote-attach.json")), false, "state file removed when window closes");
  await take((f) => f.type === "roster" && (f.devices || []).some((d) => d.id === env.PI_REMOTE_DEVICE_ID && !d.online), "device offline");
  const left = tmuxPanes();
  assert.equal(left.some((p) => p.name === "pi-remote-attach"), false);
  assert.ok(left.some((p) => /^pi-we_ird_x-/.test(p.name) && !p.dead), "already launched pi stays running after window closes");
});

test("failed pi launch keeps tmux pane (>=3.2): sessions reports exit code, clean removes it; trailing semicolon works", { skip: NO_TMUX }, async (t) => {
  const box = sandbox(t);
  const semi = path.join(box.root, "work", "a b;");
  fs.mkdirSync(semi, { recursive: true });
  fakePi(path.join(box.bin, "pi"), box.seenDir);
  fs.writeFileSync(path.join(box.kit, ".env"), `PI_REMOTE_PI_BIN=${path.join(box.bin, "pi")}\n`, { mode: 0o600 });

  const ok = await box.device(["start", semi]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const pi = await until(() => seen(box.seenDir)[0], 5000, "pi started");
  assert.equal(pi[0], semi, "trailing ; is not treated as a tmux command separator");

  fs.writeFileSync(path.join(box.kit, ".env"), `PI_REMOTE_PI_BIN=${path.join(box.bin, "no-such-pi")}\n`, { mode: 0o600 });
  const work = path.join(box.root, "work", "broken");
  fs.mkdirSync(work, { recursive: true });
  const bad = await box.device(["start", work]);
  assert.equal(bad.code, 0, bad.stderr);
  const name = /tmux session (pi-broken-[a-z0-9]+)/.exec(bad.stdout)[1];
  if (!KEEPS_FAILED) {
    await until(() => !tmuxPanes().some((p) => p.name === name), 5000, "older tmux lacks failed state: session closes");
    return;
  }
  const pane = await until(() => tmuxPanes().find((p) => p.name === name && p.dead), 5000, "failed pane stays open");
  // tmux 3.4 drops #{pane_dead_status} ~40% of the time: match product logic (pane first, persisted exit file fallback)
  const exitCode = pane.status != null ? pane.status : attach.readExitCode(name, box.home);
  assert.equal(exitCode, 127, "exit code when start-pi.sh cannot find pi");
  const ls = await box.device(["sessions"]);
  assert.match(ls.stdout, new RegExp(`${name} .*exited \\(exit code 127\\)`));
  const shot = spawnSync("tmux", ["capture-pane", "-p", "-t", `=${name}:`], { encoding: "utf8" });
  assert.match(shot.stdout, /pi not found/, "failure reason visible via tmux attach");
  const clean = await box.device(["clean"]);
  assert.match(clean.stdout, new RegExp(name));
  assert.equal(tmuxPanes().some((p) => p.name === name), false);
  assert.ok(tmuxPanes().some((p) => /^pi-a_b_-/.test(p.name) && !p.dead), "clean removes only exited sessions");
});

test("attach (real tmux): trailing semicolon works; immediate pi exit returns spawn_failed and keeps pane; relaunch succeeds once fixed", { skip: NO_TMUX }, async (t) => {
  const root = tmp("pi-linux-semi-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "home"));
  ownTmux(t, path.join(root, "home"));
  const dir = path.join(root, "a b;");
  fs.mkdirSync(dir);
  const out = path.join(root, "seen.txt");
  const startPi = path.join(root, "start-pi.sh");
  const good = `out=${attach.shellQuote(out)}
printf '%s\\n' "$PWD" > "$out.tmp" && mv -- "$out.tmp" "$out" || exit 1
exec sleep 600
`;
  fs.writeFileSync(startPi, "echo '[error] pi not found: install it (npm i -g) or set PI_REMOTE_PI_BIN in .env' >&2\nmkdir -p \"${PI_REMOTE_EXIT_FILE%/*}\"\necho 127 > \"$PI_REMOTE_EXIT_FILE\"\nexit 127\n");
  const frames = [];
  const ctl = new attach.AttachController({ platform: "linux", launcher: "tmux", relay: "ws://127.0.0.1:9", deviceId: "d", projects: [dir], attachFile: path.join(root, "s.json"), startPi, status: false, writeOut: () => {}, exit: () => {}, tmuxSettleMs: 400 });
  ctl.ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() {} };

  await ctl.onHarness({ id: "bad", args: { cwd: dir } });
  const bad = frames.find((f) => f.id === "bad");
  assert.deepEqual([bad.ok, bad.code], [false, "spawn_failed"], JSON.stringify(bad));
  if (KEEPS_FAILED) {
    assert.match(bad.error, /pi exited \(code 127\): \[error\] pi not found/);
    const name = /tmux attach -t (pi-[^`\s]+)`? to inspect/.exec(bad.error)[1];
    assert.ok(tmuxPanes().some((p) => p.name === name && p.dead), "failed pane preserved");
  } else {
    assert.match(bad.error, /pi exited immediately after launch/);
  }

  fs.writeFileSync(startPi, good);
  await ctl.onHarness({ id: "good", args: { cwd: dir } });
  assert.deepEqual([frames.find((f) => f.id === "good").ok, frames.find((f) => f.id === "good").status], [true, "started"], "previous failure did not lock directory");
  await until(() => fs.existsSync(out), 3000, "pi started");
  assert.equal(fs.readFileSync(out, "utf8").trim(), dir, "trailing ; arrived verbatim without being split by tmux");
});
