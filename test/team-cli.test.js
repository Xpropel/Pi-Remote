"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { fixture, service, cleanup } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { TeamStore } = require("../team/jobs");

const cli = path.resolve(__dirname, "../deploy/team.cjs");
function run(home, args, expected = 0, preload) {
  const result = spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), cli, ...args], {
    encoding: "utf8", timeout: 12_000, env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(result.status, expected, "unexpected process status for " + args[0]);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, /pt[miehs]1\.[0-9a-f]{32}\./);
  return output;
}

test("init and recovery require private output, never overwrite files and never mutate a live service", async t => {
  const { root } = fixture(t);
  const dir = path.join(root, "separate");
  const out = path.join(root, "owner.ptkey");
  const args = ["init","--admin","Sam","--name","Home","--data",dir];
  assert.match(run(root, args, 1), /output_required/);
  assert(!fs.existsSync(dir));
  run(root, [...args, "--out",out]);
  assert.match(run(root, [...args, "--out",out], 1), /EEXIST/);
  const key = fs.readFileSync(out, "utf8").trim();
  if (process.platform !== "win32") assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const f = await service(t, { root, dir, first: { key } });
  const next = path.join(root, "new.ptkey");
  const recover = ["recover","--admin","Sam","--data",dir,"--out",next];
  assert.match(run(root, recover, 1), /LOCK_BUSY/);
  assert(!fs.existsSync(next));
  await f.owner.call("me");
  await f.app.close();
  run(root, recover);
  const db = openTeam(dir);
  try {
    const store = new TeamStore(db);
    assert.throws(() => store.login({ key }), { code: "bad_key" });
    assert.equal(store.login({ key: fs.readFileSync(next, "utf8").trim() }).member.name, "Sam");
  } finally { db.close(); }
  assert(!fs.existsSync(path.join(root, ".pi")));
});

test("a command-line registration uses a private code file and requires the confirmed project identifier", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "enrolled"), codeFile = path.join(f.root, "enroll.ptcode");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "One", device: "Two" });
  fs.writeFileSync(codeFile, ticket.code, { mode: 0o600 });
  const args = ["enroll","--host-dir",dir,"--server",f.base + "/?team=1","--code-file",codeFile,"--root",f.root,"--confirm"];
  async function enroll(confirmed) {
    const proc = spawn(process.execPath, [cli, ...args, confirmed], {
      env: { ...process.env, HOME: f.root, USERPROFILE: f.root }, stdio: ["ignore", "pipe", "pipe"], timeout: 15000,
    });
    let output = "";
    for (const stream of [proc.stderr, proc.stdout]) stream.on("data", buf => { output += buf; });
    const [code] = await once(proc, "close");
    assert.doesNotMatch(output, /pt[miehs]1\.[0-9a-f]{32}\./);
    return code;
  }
  assert.equal(await enroll("wrong-project"), 1);
  assert(!fs.existsSync(dir));
  assert.equal(await enroll(ticket.id), 0);
  assert(fs.existsSync(path.join(dir, "host.json")));
  assert.deepEqual((await f.owner.call("projects")).items, []);
  assert.equal((await f.owner.call("admin/projects")).items[0].enrolled, true);
  assert.equal(await enroll(ticket.id), 1);
});

test("the CLI can export the HTTP and socket contract without a database or credentials", t => {
  const { root } = fixture(t);
  const doc = JSON.parse(run(root, ["schema"]));
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.paths["/team/v2/admin/projects/{projectId}/replacements"].post["x-member-proof"], "always");
  assert.equal(doc.paths["/team/v2/threads/{threadId}"].delete["x-member-proof"], "policy");
  assert.deepEqual(Object.keys(doc["x-websockets"]).sort(), ["/team/v2/events", "/team/v2/worker"]);
  assert(!fs.existsSync(path.join(root, ".pi-remote-team")));
});

test("serve accepts --trust-proxy and requires administrator proof on a fresh profile", async t => {
  const net = require("node:net");
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const { root, dir, first } = fixture(t);
  const proc = spawn(process.execPath, [cli, "serve", "--data", dir, "--listen", "127.0.0.1", "--port", String(port), "--trust-proxy"], {
    env: { ...process.env, PI_REMOTE_TEAM_REQUIRE_ADMIN_PROOF: "", HOME: root, USERPROFILE: root }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ready = Promise.withResolvers();
  proc.stdout.on("data", buf => {
    output += buf;
    if (output.includes("Team service listening on")) ready.resolve();
  });
  proc.stderr.on("data", buf => { output += buf; });
  try {
    await Promise.race([
      ready.promise,
      once(proc, "close").then(([code]) => { throw new Error("serve exited early: " + code + " " + output); }),
    ]);
    assert.match(output, new RegExp(`Team service listening on http://127\\.0\\.0\\.1:${port}\\b`));
    const api = "http://127.0.0.1:" + port + "/team/v2/";
    const login = await fetch(api + "auth/sessions", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: first.key }),
    });
    const { data } = await login.json();
    assert.equal(data.policy.requireAdminProof, true);
    const rejected = await fetch(api + "admin/invitations", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session },
      body: JSON.stringify({ version: 1, name: "No proof" }),
    });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).error.code, "verify_key");
    assert.doesNotMatch(output, /pt[miehs]1\.[0-9a-f]{32}\./);
  } finally {
    // Shut down serve before fixture(t) cleanup runs (node:test executes t.after hooks FIFO).
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await once(proc, "close");
    }
  }
});

test("failed private output never publishes an initialization or restoration or rotates a working administrator key", t => {
  const f = fixture(t);
  const preload = path.join(f.root, "simulate-output-failure.cjs");
  fs.writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const original = fs.writeFileSync;',
    'fs.writeFileSync = function(target, payload, ...args) {',
    '  if (typeof target === "number" && typeof payload === "string" && payload.startsWith("ptm1.")) {',
    '    throw Object.assign(new Error("synthetic private output failure"), { code: "EIO" });',
    '  }',
    '  return original.call(this, target, payload, ...args);',
    '};',
  ].join("\n"), { mode: 0o600 });
  const backup = path.join(f.root, "safe.sqlite");
  run(f.root, ["backup", "--data", f.dir, "--out", backup]);
  for (const [command, extra] of [["init", ["--name", "New"]], ["restore", ["--from", backup]], ["recover", []]]) {
    const target = command === "recover" ? f.dir : path.join(f.root, command);
    const out = path.join(f.root, command + ".new");
    const args = [command, ...extra, "--admin", "Owner", "--data", target, "--out", out];
    assert.match(run(f.root, args, 1, preload), /EIO/);
    assert(!fs.existsSync(out));
    if (command !== "recover") {
      assert.equal(fs.existsSync(path.join(target, "team.sqlite")), false);
      assert.deepEqual(fs.readdirSync(target), []);
    }
  }
  const db = openTeam(f.dir);
  try {
    const store = new TeamStore(db);
    assert.equal(store.login({ key: f.first.key }).member.id, f.first.member);
    assert.equal(db.team().version, 1);
    assert.equal(db.one("SELECT count(*) AS n FROM audit WHERE action='recovery'").n, 0);
  } finally { db.close(); }
});

async function restartable(t, setup, port) {
  const proc = spawn(process.execPath, [cli, "serve", "--data", setup.dir, "--listen", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, HOME: setup.root, USERPROFILE: setup.root }, stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = Promise.withResolvers();
  const closed = once(proc, "close");
  let loggedCredential = false;
  const stop = async signal => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
    await closed;
    assert(!loggedCredential);
  };
  cleanup(t, () => stop("SIGTERM"));
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.on("data", raw => {
      if (/pt[miehs]1\.[0-9a-f]{32}\./.test(String(raw))) loggedCredential = true;
      if (String(raw).includes("Team service listening on")) ready.resolve();
    });
  }
  await Promise.race([
    ready.promise,
    closed.then(() => { throw new Error("Team CLI exited before listening"); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Team CLI did not start")), 10000).unref()),
  ]);
  return stop;
}

test("a hard CLI process stop interrupts one dispatch, preserves queued work and produces a safe online backup", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Crash recovery");
  const th = await f.owner.start(p.id, { title: "Restart" });
  const port = f.app.port;
  await f.app.close();
  const kill = await restartable(t, setup, port);
  const owner = await f.login(setup.first.key);
  const worker = await f.connect(p.key, true);
  const viewer = await f.connect(owner.session);
  await viewer.watch(p.id, th.id);
  const body = { message: "In flight", operationId: require("node:crypto").randomUUID() };
  const first = await owner.submit(th.id, body);
  assert.equal((await worker.wait("offer")).taskId, first.id);
  worker.send({ type: "claim", taskId: first.id });
  await worker.wait("run");
  worker.send({ type: "progress", taskId: first.id, text: "Only a preview", offset: 0 });
  assert.equal((await viewer.wait("progress")).text, "Only a preview");
  const next = await owner.submit(th.id, { message: "Still queued" });
  const copy = path.join(f.root, "during.sqlite");
  run(f.root, ["backup", "--data", f.dir, "--out", copy]);
  assert(!fs.readFileSync(copy).includes("Only a preview"));
  await kill("SIGKILL");
  await Promise.all([worker.closed, viewer.closed]);
  const close = await restartable(t, setup, port);
  await owner.call("me", null, 401);
  const active = await f.login(setup.first.key);
  const recovered = await active.submit(th.id, body);
  assert.equal(recovered.id, first.id);
  assert.equal(recovered.state, "interrupted");
  assert.equal((await active.call("tasks/" + first.id)).issue, "server_restart");
  const fresh = await f.connect(p.key, true);
  assert.equal((await fresh.wait("offer")).taskId, next.id);
  fresh.send({ type: "claim", taskId: next.id });
  await fresh.wait("run");
  fresh.send({ type: "result", taskId: next.id, state: "done", text: "Completed" });
  assert.equal((await fresh.wait("settled")).disposition, "committed");
  assert.deepEqual((await active.history(th.id)).items.map(row => row.body), ["In flight", "Still queued", "Completed"]);
  await close("SIGTERM");
  const restored = path.join(f.root, "restored");
  const out = path.join(f.root, "recovered.key");
  run(f.root, ["restore", "--from", copy, "--data", restored, "--admin", "Owner", "--out", out]);
  const db = openTeam(restored);
  try {
    const store = new TeamStore(db);
    assert.throws(() => store.login({ key: setup.first.key }), { code: "bad_key" });
    assert.throws(() => store.host(p.key), { code: "bad_key" });
    const a = store.session(store.login({ key: fs.readFileSync(out, "utf8").trim() }).session);
    assert.equal(store.projects(a).total, 0);
    assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE state='blocked'").n, 2);
    assert.equal(db.one("SELECT count(*) AS n FROM messages").n, 1);
    assert.equal(db.one("SELECT count(*) AS n FROM files").n, 0);
    assert.equal(db.one("SELECT count(*) AS n FROM projects WHERE owner IS NOT NULL").n, 0);
  } finally { db.close(); }
});
