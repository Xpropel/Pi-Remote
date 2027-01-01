// tmux launch branch of attach.cjs (used exclusively on Linux, and on macOS with PI_REMOTE_LAUNCHER=tmux; deploy/README.md §9):
// errors immediately when tmux is missing, waits for tmux, reports spawn_failed with exit code and reason when pi exits early,
// keeps failed panes on tmux >=3.2, escapes trailing semicolons, checks claims against tmux session liveness. Uses a fake tmux.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const attach = require("../deploy/attach.cjs");

function tmp() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-linux-attach-")));
}

/**
 * Fake tmux: empty version means not installed; panes(session) returns pane state (null = session missing);
 * exitCode is new-session's exit code (null = never exits); screen is capture-pane output.
 */
function fakeTmux({ version = "tmux 3.4", exitCode = 0, panes = () => [{ dead: false }], screen = "" } = {}) {
  const spawned = [];
  const queries = [];
  const spawnSyncImpl = (file, args) => {
    queries.push(args);
    if (args[0] === "-V") return version ? { status: 0, stdout: version + "\n" } : { status: null, error: Object.assign(new Error("spawnSync tmux ENOENT"), { code: "ENOENT" }) };
    const target = String(args[args.indexOf("-t") + 1] || "").replace(/^=/, "").replace(/:$/, "");
    if (args[0] === "list-panes") {
      const list = panes(target);
      if (!list) return { status: 1, stdout: "", stderr: "can't find session" };
      const fmt = args[args.indexOf("-F") + 1];
      const lines = list.map((p) => (fmt.includes("pane_dead_status") ? `${p.dead ? 1 : 0} ${p.status == null ? "" : p.status}` : `${p.dead ? 1 : 0}`));
      return { status: 0, stdout: lines.join("\n") + "\n" };
    }
    if (args[0] === "capture-pane") return { status: 0, stdout: screen + "\n\n" };
    return { status: 0, stdout: "" };
  };
  const spawnImpl = (file, args, opts) => {
    const child = new EventEmitter();
    child.unref = () => {};
    spawned.push({ file, args, opts });
    if (exitCode != null) setImmediate(() => child.emit("exit", exitCode));
    return child;
  };
  return { spawnImpl, spawnSyncImpl, spawned, queries };
}

function makeCtl(tmux, extra = {}) {
  const dir = tmp();
  const app = path.join(dir, "app");
  fs.mkdirSync(app);
  const startPi = path.join(dir, "start-pi.sh");
  fs.writeFileSync(startPi, "exit 0\n");
  const frames = [];
  const logs = [];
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
    writeOut: (line) => logs.push(String(line)),
    spawnImpl: tmux.spawnImpl,
    spawnSyncImpl: tmux.spawnSyncImpl,
    tmuxSettleMs: 5,
    // Write persisted exit codes into sandbox instead of real ~/.pi
    exitHome: dir,
    ...extra,
  });
  ctl.ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() {} };
  const harness = async (args) => {
    await ctl.onHarness({ id: "h" + frames.length, command: "harness_start", args });
    return frames[frames.length - 1];
  };
  return { ctl, app, dir, frames, logs, harness };
}

test("buildSpawnSpec (tmux): escapes trailing ; as \\;, appends remain-on-exit failed on >=3.2, returns session name", () => {
  const spec = attach.buildSpawnSpec({ cwd: "/srv/a b;", sessionPath: "/s/x;", startPi: "/k/start-pi.sh", platform: "linux", launcher: "tmux", keepFailed: true });
  const name = spec.tmuxSession;
  assert.match(name, /^pi-a_b_-[a-z0-9]+$/);
  assert.deepEqual(spec.args, [
    "new-session", "-d", "-s", name, "-c", "/srv/a b\\;", "/bin/bash", "/k/start-pi.sh", "--session", "/s/x\\;",
    ";", "set-option", "-w", "-t", `=${name}:`, "remain-on-exit", "failed",
  ]);
  const old = attach.buildSpawnSpec({ cwd: "/srv/app", startPi: "/k/start-pi.sh", platform: "linux", launcher: "tmux" });
  assert.equal(old.args.includes("remain-on-exit"), false, "omitted by default because tmux < 3.2 lacks 'failed'");
  const mac = attach.buildSpawnSpec({ cwd: "/Users/user/app", startPi: "/k/start-pi.sh", platform: "darwin", launcher: "terminal", scriptDir: os.tmpdir(), keepFailed: true });
  assert.equal(mac.file, "open", "macOS Terminal launcher remains intact");
  assert.equal(mac.tmuxSession, undefined);
});

test("probeTmux: version string, 3.2 threshold, unknown versions treated as modern, missing returns null", () => {
  const run = (stdout, status = 0) => () => ({ status, stdout });
  assert.deepEqual(attach.probeTmux(run("tmux 3.4\n")), { version: "tmux 3.4", keepFailed: true });
  assert.equal(attach.probeTmux(run("tmux 3.2a")).keepFailed, true);
  assert.equal(attach.probeTmux(run("tmux 3.1c")).keepFailed, false);
  assert.equal(attach.probeTmux(run("tmux 2.9")).keepFailed, false);
  assert.equal(attach.probeTmux(run("tmux next-3.6")).keepFailed, true);
  assert.equal(attach.probeTmux(run("tmux master")).keepFailed, true);
  assert.equal(attach.probeTmux(run("", 1)), null);
  assert.equal(attach.probeTmux(() => ({ error: Object.assign(new Error("x"), { code: "ENOENT" }) })), null);
  assert.equal(attach.probeTmux(() => { throw new Error("boom"); }), null);
});

test("missing tmux: harness_start returns spawn_failed immediately without claiming cwd; works after tmux is installed", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ version: "" });
  const { ctl, app, harness } = makeCtl(tmux);
  const r = await harness({ cwd: app });
  assert.deepEqual([r.ok, r.code], [false, "spawn_failed"]);
  assert.match(r.error, /tmux not found.*apt install -y tmux/);
  assert.equal(tmux.spawned.length, 0);
  assert.equal(ctl.spawnedByCwd.size, 0, "no claim held so retrying works right after installing tmux");

  const fixed = fakeTmux();
  ctl.spawnSyncImpl = fixed.spawnSyncImpl;
  ctl.spawnImpl = fixed.spawnImpl;
  const again = await harness({ cwd: app });
  assert.deepEqual([again.ok, again.status], [true, "started"]);
});

test("tmux new-session non-zero exit returns spawn_failed and clears claim", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ exitCode: 1 });
  const { ctl, app, harness, logs } = makeCtl(tmux);
  const r = await harness({ cwd: app });
  assert.deepEqual([r.ok, r.code], [false, "spawn_failed"]);
  assert.match(r.error, /tmux exited with code 1/);
  assert.equal(ctl.spawnedByCwd.size, 0);
  assert.ok(logs.some((l) => /Launch failed: tmux exited with code 1/.test(l)), "also logs a line in the attach window");
});

test("pi exits immediately (127 = not found): returns spawn_failed with exit code, last pane line, and tmux attach hint; >=3.2 sets remain-on-exit", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ panes: () => [{ dead: true, status: 127 }], screen: "[pi-remote] relay=ws://127.0.0.1:7001\n[error] pi not found: install it (npm i -g) or set PI_REMOTE_PI_BIN in .env" });
  const { ctl, app, harness } = makeCtl(tmux);
  const r = await harness({ cwd: app });
  assert.deepEqual([r.ok, r.code], [false, "spawn_failed"]);
  const name = tmux.spawned[0].args[3];
  assert.match(r.error, /^Failed to start local device: pi exited \(code 127\): \[error\] pi not found/);
  assert.match(r.error, new RegExp(`tmux attach -t ${name}`));
  assert.deepEqual(tmux.spawned[0].args.slice(-7), [";", "set-option", "-w", "-t", `=${name}:`, "remain-on-exit", "failed"]);
  assert.equal(ctl.spawnedByCwd.size, 0, "failed launch releases cwd claim");
  for (const q of tmux.queries) if (q.includes("-t")) assert.match(q[q.indexOf("-t") + 1], /^=/, "all queries use exact target match: " + q.join(" "));
});

test("tmux < 3.2: omits remain-on-exit; vanished session reports immediate exit and hints manual start-pi.sh", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ version: "tmux 3.0a", panes: () => null });
  const { app, harness } = makeCtl(tmux);
  const r = await harness({ cwd: app });
  assert.equal(tmux.spawned[0].args.includes("remain-on-exit"), false);
  assert.deepEqual([r.ok, r.code], [false, "spawn_failed"]);
  assert.match(r.error, /pi exited immediately after launch.*< 3\.2.*start-pi\.sh/);
});

test("healthy pi: returns started; second call returns already_running; retry works immediately once tmux session exits", { skip: process.platform === "win32" }, async () => {
  const gone = new Set();
  const tmux = fakeTmux({ panes: (s) => (gone.has(s) ? null : [{ dead: false }]) });
  const { ctl, app, harness } = makeCtl(tmux);
  const first = await harness({ cwd: app });
  assert.deepEqual([first.ok, first.status], [true, "started"]);
  const name = tmux.spawned[0].args[3];
  assert.equal([...ctl.spawnedByCwd.values()][0].tmuxSession, name, "claim records tmux session name");
  const second = await harness({ cwd: app });
  assert.deepEqual([second.ok, second.status], [true, "already_running"]);
  assert.equal(tmux.spawned.length, 1);

  gone.add(name);
  const third = await harness({ cwd: app });
  assert.deepEqual([third.ok, third.status], [true, "started"], "pi is gone: allows immediate relaunch");
  assert.equal(tmux.spawned.length, 2);
});

test("sessionId claim also checks tmux liveness; dead kept pane counts as exited", { skip: process.platform === "win32" }, async () => {
  const dead = new Set();
  const tmux = fakeTmux({ panes: (s) => [dead.has(s) ? { dead: true, status: 1 } : { dead: false }] });
  const sessionPath = "/home/u/.pi/agent/sessions/x/t_s1.jsonl";
  const box = makeCtl(tmux);
  box.ctl.sessionLookup = async (id) => (id === "s1" ? { id: "s1", path: sessionPath, cwd: box.app, deleted: false } : null);
  const a = await box.harness({ sessionId: "s1" });
  assert.deepEqual([a.ok, a.status], [true, "started"]);
  const argv = tmux.spawned[0].args;
  const piAt = argv.indexOf(box.ctl.startPi);
  assert.deepEqual(argv.slice(piAt, piAt + 3), [box.ctl.startPi, "--session", sessionPath], "session path passed verbatim to start-pi.sh");
  const env = argv.indexOf("/usr/bin/env");
  assert.ok(env >= 0 && env < piAt - 1, "launches through the environment wrapper");
  assert.equal(argv[piAt - 1], "/bin/bash");
  const assignments = argv.slice(env + 1, piAt - 1);
  assert.equal(assignments.filter(arg => /^PI_REMOTE_EXIT_FILE=\/.*\.code$/.test(arg)).length, 1);
  assert.ok(!assignments.some(arg => /(?:TOKEN|NONCE|LAUNCH_ID|KEY_FILE)=/.test(arg)));
  const b = await box.harness({ sessionId: "s1" });
  assert.equal(b.status, "already_running");
  dead.add(tmux.spawned[0].args[3]);
  const c = await box.harness({ sessionId: "s1" });
  assert.equal(c.status, "started", "dead kept pane no longer blocks relaunch");
  assert.equal(tmux.spawned.length, 2);
});

test("unresponsive tmux: assumes started at timeout cap; tmux query errors assume pi is still running", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ exitCode: null });
  const { ctl, app, harness } = makeCtl(tmux, { tmuxExitWaitMs: 30 });
  const t0 = Date.now();
  const r = await harness({ cwd: app });
  assert.deepEqual([r.ok, r.status], [true, "started"]);
  assert.ok(Date.now() - t0 < 1000);
  ctl.spawnSyncImpl = () => ({ error: new Error("EAGAIN") });
  const again = await harness({ cwd: app });
  assert.equal(again.status, "already_running", "do not relaunch when liveness check fails");
});

test("concurrent launch while tmux settles returns harness_busy without queueing", { skip: process.platform === "win32" }, async () => {
  const tmux = fakeTmux({ exitCode: null });
  const { app, frames, ctl } = makeCtl(tmux, { tmuxExitWaitMs: 200 });
  const other = path.join(path.dirname(app), "other");
  fs.mkdirSync(other);
  ctl.projects.push(other);
  const first = ctl.onHarness({ id: "a", args: { cwd: app } });
  await new Promise((r) => setImmediate(r));
  await ctl.onHarness({ id: "b", args: { cwd: other } });
  const busy = frames.find((f) => f.id === "b");
  assert.deepEqual([busy.ok, busy.code, busy.error], [false, "harness_busy", "Another session is starting. Please wait."]);
  await first;
  assert.equal(frames.find((f) => f.id === "a").status, "started");
  assert.equal(tmux.spawned.length, 1);
});

test("Windows new console: arms online waiter; timeout and non-zero exit both return spawn_failed and release claim", async t => {
  function winCtl(dir, opts = {}) {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const spawned = [];
    const frames = [];
    const ctl = new attach.AttachController({
      platform: "win32",
      launcher: "console",
      relay: "ws://127.0.0.1:7001",
      deviceId: "dev-win",
      projects: ["D:\\work\\app"],
      attachFile: path.join(dir, "s.json"),
      startPi: __filename,
      existsDir: () => true,
      status: false,
      exit: () => {},
      writeOut: () => {},
      exitHome: dir,
      spawnImpl: (file, args, options) => {
        const child = new EventEmitter();
        child.unref = () => {};
        spawned.push({ file, args, child, launchId: options.env.PI_REMOTE_LAUNCH_ID });
        return child;
      },
      spawnSyncImpl: () => {
        throw new Error("should not query tmux on Windows");
      },
      ...opts,
    });
    t.after(() => ctl.shutdown());
    ctl.ws = { readyState: 1, send: (s) => frames.push(JSON.parse(s)), close() {} };
    return { ctl, spawned, frames };
  }

  // Room comes online within wait window: started + roomId
  {
    const dir = tmp();
    const { ctl, spawned, frames } = winCtl(dir, { launchWaitMs: 1000 });
    const pending = ctl.onHarness({ id: "w1", args: { cwd: "D:\\work\\app" } });
    await new Promise((r) => setTimeout(r, 10));
    const { launchId } = spawned[0];
    assert.match(launchId, /^[a-f0-9]{32}$/);
    const other = { id: "earlier", cwd: "D:\\work\\app", online: true, deviceId: "dev-win" };
    ctl.observeRooms([other]);
    assert.equal(ctl.launchWaiters.size, 1, "a different console in this directory cannot confirm our launch");
    ctl.observeRooms([other, { ...other, id: "r1", launchId }]);
    await pending;
    assert.deepEqual([frames[0].ok, frames[0].status, frames[0].roomId], [true, "started", "r1"]);
    assert.equal(frames[0].data.launchId, launchId);
    assert.equal(spawned[0].file, "cmd.exe");
  }

  // Timeout: reported as failure and immediately releases claim so retry works
  {
    const dir = tmp();
    const { ctl, frames } = winCtl(dir, { launchWaitMs: 20 });
    await ctl.onHarness({ id: "w2", args: { cwd: "D:\\work\\app" } });
    assert.deepEqual([frames[0].ok, frames[0].code], [false, "spawn_failed"]);
    assert.match(frames[0].error, /Session did not come online/);
    assert.equal(ctl.spawnedByCwd.size, 0, "timeout failure must not keep cwd claimed");
  }

  // cmd.exe non-zero exit: releases claim and returns failure reason
  {
    const dir = tmp();
    const { ctl, frames, spawned } = winCtl(dir, { launchWaitMs: 1000 });
    const pending = ctl.onHarness({ id: "w3", args: { cwd: "D:\\work\\app" } });
    await new Promise((r) => setTimeout(r, 10));
    spawned[0].child.emit("exit", 9009);
    await pending;
    assert.deepEqual([frames[0].ok, frames[0].code], [false, "spawn_failed"]);
    assert.match(frames[0].error, /cmd\.exe exited with code 9009/);
    assert.equal(ctl.spawnedByCwd.size, 0);
  }
});

test("missing pane_dead_status in tmux: prefers pane value when present, falls back to persisted exit code", { skip: process.platform === "win32" }, async () => {
  // Pane value present: wins even if persisted file holds a different code
  {
    const exitDir = tmp();
    const tmux = fakeTmux({
      panes: (s) => {
        attach.writeExitCodePath(attach.exitCodePath(s, exitDir), 99);
        return [{ dead: true, status: 127 }];
      },
    });
    const box = makeCtl(tmux, { exitHome: exitDir });
    const r = await box.harness({ cwd: box.app });
    assert.match(r.error, /code 127/);
  }
  // Pane field missing (seen on tmux 3.4): reads exit code persisted by start-pi.sh
  {
    const exitDir = tmp();
    const tmux = fakeTmux({
      panes: (s) => {
        attach.writeExitCodePath(attach.exitCodePath(s, exitDir), 143);
        return [{ dead: true, status: null }];
      },
    });
    const box = makeCtl(tmux, { exitHome: exitDir });
    const r = await box.harness({ cwd: box.app });
    assert.match(r.error, /code 143/);
  }
  // Session already disappeared before remain-on-exit: reads persisted exit code
  {
    const exitDir = tmp();
    const tmux = fakeTmux({
      panes: (s) => {
        attach.writeExitCodePath(attach.exitCodePath(s, exitDir), 143);
        return null;
      },
    });
    const box = makeCtl(tmux, { exitHome: exitDir });
    const r = await box.harness({ cwd: box.app });
    assert.equal(r.code, "spawn_failed");
    assert.match(r.error, /code 143/);
  }
});
