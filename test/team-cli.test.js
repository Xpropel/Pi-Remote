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
const { collect, enrollHost, updateSnapshots } = require("../team/host");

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

test("team command options reject ambiguous destinations before opening either directory", t => {
  const { root } = fixture(t);
  const first = path.join(root, "one"), second = path.join(root, "two");
  const out = path.join(root, "admin-key");
  const args = ["init", "--name", "Studio", "--admin", "Sam", "--out", out];
  const result = run(root, [...args, "--data", first, "--data=" + second], 1);
  assert.match(result, /duplicate_option/);
  assert.equal(result.includes(root), false);
  assert.equal(fs.existsSync(first) || fs.existsSync(second) || fs.existsSync(out), false);
  assert.match(run(root, [...args, "--data", first, "--out", "different"], 1), /duplicate_option/);
  assert.equal(fs.existsSync(first) || fs.existsSync(out), false);
});

test("team command options keep repeated lists, reject empty entries and require decimal ports", () => {
  const { teamOptions } = require("../team/cli-options");
  const parse = (...args) => teamOptions("serve", args);
  const origins = ["https://example.org", "https://studio.local"];
  const result = parse("--no-trust-proxy", "--allow-origin", origins[0], "--allow-origin=" + origins[1], "--port", "8443");
  assert.equal(result["trust-proxy"], false);
  assert.deepEqual(result["allow-origin"], origins);
  assert.equal(result.port, "8443");
  assert.throws(() => parse("--trust-proxy", "--no-trust-proxy"), { code: "duplicate_option" });
  for (const bad of ["", "0", "65536", "8e3", "8.0", " 8000", "0x1bb"]) {
    assert.throws(() => parse("--port=" + bad), { code: "usage" });
  }
  assert.throws(() => parse("--allow-origin="), { code: "usage" });
  assert.throws(() => parse("--allow-origin", origins[0], "--allow-origin", " "), { code: "usage" });
  assert.throws(() => parse("--from", "backup"), { code: "usage" });
  assert.throws(() => teamOptions("init", ["--share", "readme"]), { code: "usage" });
  assert.deepEqual(teamOptions("snapshots", ["--share", "A", "--share", "B"]).share, ["A", "B"]);
  assert.deepEqual(teamOptions("cleanup", ["--state", "failed", "--state", "missed"]).state, ["failed", "missed"]);
});

test("team startup distinguishes missing, unreadable and invalid configuration before initializing a data directory", t => {
  const { root } = fixture(t);
  const dir = path.join(root, "unused");
  const cfg = path.join(root, "private-config.json");
  const serve = file => run(root, ["serve", "--config", file, "--data", dir], 1);
  assert.match(serve(cfg), /team_config_missing/);
  assert.match(serve(root), /team_config_unreadable/);
  for (const body of ['{"private-marker":', "null", "[]"]) {
    fs.writeFileSync(cfg, body);
    const message = serve(cfg);
    assert.match(message, /team_config_invalid/);
    assert.equal(message.includes(root) || message.includes("private-marker"), false);
  }
  assert.equal(fs.existsSync(dir), false);
});

test("serve and backup leave a missing data directory and an unsupported database untouched", t => {
  const { DatabaseSync } = require("node:sqlite");
  const { root } = fixture(t);
  const dir = path.join(root, "missing", "studio");
  const target = path.join(root, "before.sqlite");
  const data = ["--data", dir];
  const read = code => {
    assert.match(run(root, ["serve", ...data], 1), code);
    assert.match(run(root, ["backup", ...data, "--out", target], 1), code);
    assert.equal(fs.existsSync(target), false);
  };
  read(/not_initialized/);
  assert.equal(fs.existsSync(path.dirname(dir)), false);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "team.sqlite");
  fs.writeFileSync(file, "", { mode: 0o600 });
  read(/unsupported_database/);
  assert.equal(fs.statSync(file).size, 0);
  const future = new DatabaseSync(file);
  try { future.exec("PRAGMA user_version=999"); }
  finally { future.close(); }
  const original = fs.readFileSync(file);
  read(/unsupported_database/);
  assert(fs.readFileSync(file).equals(original));
  assert.deepEqual(fs.readdirSync(dir), ["team.sqlite"]);
});

test("team upgrade is offline, refuses an occupied output and makes an explicit backup on a current installation", async t => {
  const f = await service(t);
  const out = path.join(f.root, "before.sqlite");
  const args = ["upgrade", "--data", f.dir, "--out", out];
  assert.match(run(f.root, args, 1), /LOCK_BUSY/);
  assert.equal(fs.existsSync(out), false);
  await f.owner.call("me");
  await f.app.close();
  assert.match(run(f.root, args.slice(0, -2), 1), /usage/);
  const result = run(f.root, args);
  assert.match(result, /"status": "current"/);
  assert.ok(!result.includes(f.root) && !result.includes(f.first.id));
  assert.equal(fs.statSync(out).isFile(), true);
  const before = fs.readFileSync(out);
  assert.match(run(f.root, args, 1), /output_exists/);
  assert.deepEqual(fs.readFileSync(out), before);
  assert.match(run(f.root, ["inspect", "--from", out]), /"schema": 5/);
});

test("team inspect compares completed backups without initializing a server, starting a host or printing personal fields", t => {
  const { root, dir, first } = fixture(t);
  const before = path.join(root, "one.sqlite"), after = path.join(root, "two.sqlite");
  for (const file of [before, after]) run(root, ["backup", "--data", dir, "--out", file]);
  const original = fs.readdirSync(root);
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, "inspect", ...args], {
      encoding: "utf8", timeout: 12000, env: { ...process.env, HOME: root, USERPROFILE: root },
    });
    assert.equal(result.status, 0, result.stderr);
    for (const hidden of [root, first.id, first.member, first.key, "Owner", "Lab"]) {
      assert.equal((result.stdout + result.stderr).includes(hidden), false);
    }
    return JSON.parse(result.stdout);
  };
  const single = invoke("--from", before);
  assert.equal(single.format, "pi-remote-team-backup.v1");
  assert.equal(single.backup.restore.eligibleAdmins, 1);
  const both = invoke("--from", before, "--compare", after);
  assert.deepEqual(both.backup, both.comparison);
  assert.equal(both.rollback.pendingNowClosed, 0);
  assert.deepEqual(both.changes.grants, { added: 0, removed: 0, changed: 0 });
  assert.match(run(root, ["inspect"], 1), /usage/);
  assert.match(run(root, ["inspect", "--from", before, "--data", dir], 1), /usage/);
  assert.match(run(root, ["inspect", "--from", path.join(root, "missing.sqlite")], 1), /backup_missing/);
  assert.deepEqual(fs.readdirSync(root), original);
});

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
      body: JSON.stringify({ operationId: require("node:crypto").randomUUID(), name: "No proof" }),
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

test("a moved output destination cannot receive a successful initialization or lose the replacement file", t => {
  const { root } = fixture(t);
  const dir = path.join(root, "new-team"), file = path.join(root, "destination");
  const preload = path.join(root, "output-move.cjs");
  fs.writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const original = fs.openSync;',
    'const out = process.argv.at(-1);',
    'fs.openSync = function(target, flags, ...args) {',
    '  const fd = original.call(this, target, flags, ...args);',
    '  if (target === out && flags === "wx") {',
    '    fs.renameSync(out, out + ".moved");',
    '    fs.writeFileSync(out, "different output");',
    '  }',
    '  return fd;',
    '};',
  ].join("\n"));
  const args = ["init", "--name", "Lab", "--admin", "Owner", "--data", dir, "--out", file];
  assert.match(run(root, args, 1, preload), /output_changed/);
  assert.equal(fs.readFileSync(file, "utf8"), "different output");
  assert.equal(fs.statSync(file + ".moved").size, 0);
  assert(!fs.existsSync(path.join(dir, "team.sqlite")));
});

test("a failed publication after durable output preserves the file and warns the operator", t => {
  const { root } = fixture(t);
  const dir = path.join(root, "new-team"), file = path.join(root, "output");
  const preload = path.join(root, "fail-publish.cjs");
  fs.writeFileSync(preload, [
    'const fs = require("node:fs");',
    'fs.linkSync = () => { throw Object.assign(new Error("publication failure"), { code: "EIO" }); };',
  ].join("\n"));
  const args = ["init", "--name", "Lab", "--admin", "Owner", "--data", dir, "--out", file];
  const message = run(root, args, 1, preload);
  assert.match(message, /output_unconfirmed/);
  assert(!message.includes(root));
  assert(fs.statSync(file).size > 0);
  assert(!fs.existsSync(path.join(dir, "team.sqlite")));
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

async function device(t) {
  const f = await service(t);
  const dir = path.join(f.root, "host");
  const root = path.join(f.root, "docs");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "Readme.md"), "Private fixture body one");
  fs.writeFileSync(path.join(root, "Old.txt"), "Old note");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Desk", name: "Guides" });
  await enrollHost({
    dir, root, server: f.base, code: ticket.code, share: ["Readme.md", "Old.txt"], grantOwner: true, confirm: () => true,
  });
  return { f, p: ticket, dir, root };
}

async function snapshotCommand(home, dir, args, expected = 0) {
  const proc = spawn(process.execPath, ["--no-experimental-strip-types", cli, "snapshots", "--host-dir", dir, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["ignore", "pipe", "pipe"], timeout: 15000,
  });
  let output = "", errors = "";
  proc.stdout.on("data", value => { output += value; });
  proc.stderr.on("data", value => { errors += value; });
  const [code] = await once(proc, "close");
  assert.equal(/pt[miehs]1\.[a-f0-9]{32}\.|Private fixture body/i.test(output + errors), false, "unsafe CLI output");
  assert.equal(code, expected);
  return expected ? errors : JSON.parse(output);
}

test("snapshot CLI defaults to inspection and binds noninteractive approval to the reviewed local content and complete set", async t => {
  const { f, p, dir, root } = await device(t);
  const run = (args, expected) => snapshotCommand(f.root, dir, args, expected);
  const original = await run([]);
  assert.equal(original.status, "listed");
  assert.equal(original.files.length, 2);
  assert.equal(original.files.some(row => row.sha256 || row.content), false);
  fs.writeFileSync(path.join(root, "Readme.md"), "Private fixture body two");
  fs.writeFileSync(path.join(root, "New.txt"), "\ufeff清单\n");
  const args = ["--root", root, "--share", "Readme.md", "--share", "New.txt"];
  assert.match(await run(["--root", root], 1), /usage/);
  assert.match(await run([...args, "--clear"], 1), /usage/);
  assert.match(await run([...args, "--confirm", p.id, "--check"], 1), /usage/);
  assert.match(await run(args, 1), /snapshot_confirmation_required/);
  const plan = await run([...args, "--check"]);
  assert.equal(plan.status, "preview");
  assert.deepEqual(plan.added, ["New.txt"]);
  assert.deepEqual(plan.updated, ["Readme.md"]);
  assert.deepEqual(plan.removed, ["Old.txt"]);
  assert.equal(plan.files.find(row => row.name === "New.txt").bytes, Buffer.byteLength("\ufeff清单\n"));
  assert.match(await run([...args, "--confirm", p.id], 1), /stale_snapshot_plan/);
  fs.writeFileSync(path.join(root, "Readme.md"), "Private fixture body six");
  assert.match(await run([...args, "--confirm", plan.confirmation], 1), /stale_snapshot_plan/);
  assert.deepEqual(await run([]), original);
  const next = await run([...args, "--check"]);
  assert.notEqual(next.confirmation, plan.confirmation);
  const result = await run([...args, "--confirm", next.confirmation]);
  assert.equal(result.status, "updated");
  assert.notEqual(result.snapshotRevision, original.snapshotRevision);
  assert.equal((await run([...args, "--confirm", next.confirmation])).status, "unchanged");
  const current = await f.owner.call("projects/" + p.id);
  const id = current.files.find(row => row.name === "New.txt").id;
  assert.equal((await f.owner.call("projects/" + p.id + "/files/" + id)).content, "\ufeff清单\n");
  const clear = await run(["--clear", "--check"]);
  assert.equal(clear.removed.length, 2);
  assert.match(await run(["--clear", "--confirm", next.confirmation], 1), /stale_snapshot_plan/);
  const empty = await run(["--clear", "--confirm", clear.confirmation]);
  assert.deepEqual(empty.files, []);
  assert.equal(empty.projectRevision, original.projectRevision);
  assert.deepEqual((await f.owner.call("projects/" + p.id)).files, []);
  assert.equal(fs.existsSync(path.join(root, "New.txt")), true);
});

test("local confirmation never publishes different bytes or follows a changed file, profile file or link", async t => {
  const { f, p, dir, root } = await device(t);
  const original = await f.owner.call("projects/" + p.id);
  const source = path.join(root, "Readme.md");
  const settings = { dir, root, share: ["Readme.md"] };
  await assert.rejects(updateSnapshots({ ...settings, confirm() {
    fs.writeFileSync(source, "The draft changed while reading the plan");
    return true;
  } }), { code: "file_changed" });
  const note = path.join(dir, "pi", "Local.md");
  fs.writeFileSync(note, "Local configuration");
  await assert.rejects(updateSnapshots({ dir, root: f.root, share: ["host/pi/Local.md"], checkOnly: true }), { code: "private_content" });
  if (process.platform !== "win32") {
    fs.symlinkSync(source, path.join(root, "link.md"));
    await assert.rejects(updateSnapshots({ dir, root, share: ["link.md"], checkOnly: true }), { code: "file_name" });
  }
  fs.linkSync(source, path.join(root, "second.md"));
  assert.throws(() => collect(root, ["Readme.md"]), { code: "file_type" });
  fs.unlinkSync(path.join(root, "second.md"));
  const open = fs.openSync;
  const realSource = fs.realpathSync(source);
  let swapped = false;
  const mock = t.mock.method(fs, "openSync", (file, ...rest) => {
    if ((file === source || file === realSource) && !swapped) {
      swapped = true;
      fs.renameSync(source, path.join(root, "prior.md"));
      fs.writeFileSync(source, "Other bytes");
    }
    return open(file, ...rest);
  });
  try { assert.throws(() => collect(root, ["Readme.md"]), { code: "file_changed" }); }
  finally { mock.mock.restore(); }
  assert(swapped);
  assert.deepEqual((await f.owner.call("projects/" + p.id)).files, original.files);
});

test("a dropped publication receipt is checked by reading the inventory and never by a blind second upload", async t => {
  const { f, p, dir, root } = await device(t);
  const request = globalThis.fetch;
  let commit = true, uploads = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options?.method !== "PUT") return request(url, options);
    uploads++;
    if (commit) {
      const res = await request(url, options);
      await res.arrayBuffer();
    }
    throw new TypeError("Connection lost");
  });
  const settings = { dir, root, share: ["Readme.md"], confirm: () => true };
  const result = await updateSnapshots(settings);
  assert.equal(result.status, "confirmed");
  assert.equal(uploads, 1);
  assert.equal((await updateSnapshots(settings)).status, "unchanged");
  assert.equal(uploads, 1);
  commit = false;
  fs.writeFileSync(path.join(root, "Readme.md"), "Another edit");
  await assert.rejects(updateSnapshots(settings), { code: "snapshot_uncertain" });
  assert.equal(uploads, 2);
  const saved = await f.owner.call("projects/" + p.id);
  const current = await f.owner.call("projects/" + p.id + "/files/" + saved.files[0].id);
  assert.equal(current.content === "Private fixture body one", true);
  const audit = await f.owner.call("admin/audit");
  assert.equal(audit.items.filter(row => row.action === "publish_files").length, 1);
});

test("a noninteractive registration needs a private code file and can verify a lost receipt without the code", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "recovery");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Atlas", device: "Studio" });
  const args = ["enroll", "--server", f.base, "--host-dir", dir];
  assert.match(run(f.root, args, 1), /private_code_required/);
  assert.match(run(f.root, [...args, "--share", "NOT_READ.md"], 1), /usage/);
  assert.match(run(f.root, [...args, "--code", "not-a-credential"], 1), /usage/);
  assert(!fs.existsSync(dir));

  const command = async (extra, expected = 0) => {
    const proc = spawn(process.execPath, ["--no-experimental-strip-types", cli, ...args, ...extra], {
      env: { ...process.env, HOME: f.root, USERPROFILE: f.root }, timeout: 12000, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [proc.stderr, proc.stdout]) stream.on("data", buf => { output += buf; });
    const [status] = await once(proc, "close");
    assert.equal(status, expected);
    assert(!/pt[miehs]1\.[0-9a-f]{32}\./i.test(output));
    return output;
  };
  const source = path.join(f.root, "code.ptcode");
  fs.writeFileSync(source, ticket.code, { mode: 0o600 });
  assert.match(await command(["--code-file", source], 1), /confirmation_required/);
  assert(!fs.existsSync(dir));
  const output = await command(["--code-file", source, "--confirm", ticket.id]);
  assert.match(output, /no initial access/);
  assert.match(output, /--grant-owner/);
  fs.unlinkSync(source);
  const file = path.join(dir, "host.json");
  const pending = path.join(dir, "host.pending.json");
  fs.renameSync(file, pending);
  const prior = fs.readFileSync(pending);
  for (const option of [["--grant-owner"], ["--require-approval"], ["--code-file", source], ["--root", f.root], ["--confirm", ticket.id]]) {
    assert.match(await command(["--resume", ...option], 1), /usage/);
  }
  assert(!fs.existsSync(file));
  const version = (await f.owner.guard()).version;
  assert.match(await command(["--resume"]), /Existing enrollment verified/);
  assert(!fs.existsSync(pending));
  assert(prior.equals(fs.readFileSync(file)));
  assert.match(await command(["--resume"]), /Existing enrollment verified/);
  assert.equal((await f.owner.guard()).version, version);
  assert.equal((await f.owner.call("projects")).total, 0);
  const device = (await f.owner.call("admin/projects")).items[0];
  assert(device.enrolled && !device.approval && !device.owner);
  await f.owner.call("admin/projects/" + device.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: device.revision,
  });
  fs.renameSync(file, pending);
  assert.match(await command(["--resume"], 1), /enrollment_not_accepted/);
  assert(prior.equals(fs.readFileSync(pending)));
  assert(!fs.existsSync(file));
});

test("a terminal enrollment hides the code and rejects a pasted second line before allowing an explicit confirmation", {
  skip: process.platform !== "linux" || !fs.existsSync("/usr/bin/script"),
}, async t => {
  const f = await service(t);
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Atlas", device: "Studio" });
  const dir = path.join(f.root, "host");
  // util-linux gives the child a genuine terminal. Nothing sensitive goes
  // into the shell command, environment, typescript file or assertions.
  const command = 'exec "$TEST_NODE" "$TEST_CLI" enroll --server "$TEST_SERVER" --host-dir "$TEST_HOST" --grant-owner';
  async function register(early) {
    const proc = spawn("/usr/bin/script", ["-qefc", command, "/dev/null"], {
      env: { HOME: f.root, SHELL: "/bin/sh", PATH: process.env.PATH, TEST_NODE: process.execPath, TEST_CLI: cli,
        TEST_SERVER: f.base, TEST_HOST: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      stdio: ["pipe", "pipe", "pipe"], timeout: 12000,
    });
    let output = "", sent = false, answered = false;
    for (const stream of [proc.stdout, proc.stderr]) stream.on("data", chunk => {
      output += chunk;
      if (!sent && output.includes("Paste the enrollment code")) {
        sent = true;
        proc.stdin.write(ticket.code + (early ? "\ryes\r" : "\r"));
      }
      if (!answered && output.includes("Type yes to confirm")) {
        answered = true;
        proc.stdin.write(early ? "no\r" : "yes\r");
      }
    });
    const [status] = await once(proc, "close");
    assert(sent);
    assert(!/pt[miehs]1\.[0-9a-f]{32}\./i.test(output));
    assert.equal(status, early ? 1 : 0);
    if (!early) {
      assert(answered);
      assert(output.includes("all seven permissions") && output.includes("Owner") && output.includes("Atlas"));
    }
  }
  await register(true);
  assert(!fs.existsSync(dir));
  assert.equal((await f.owner.call("projects")).total, 0);
  await register(false);
  assert(fs.existsSync(path.join(dir, "host.json")));
  const project = (await f.owner.call("projects/" + ticket.id)).project;
  assert.equal(project.bits, 127);
  assert.equal(project.owner.id, f.owner.member.id);
});

test("offline cleanup defaults to a metadata-only preview and binds confirmation to the private database", async t => {
  const f = await service(t);
  const project = await f.project("Retention", true);
  const session = await f.owner.start(project.id, { title: "Keep" });
  const peer = await f.member("Submitter");
  await f.owner.edit(peer.member.id, { [project.id]: 7 });
  const author = await f.login(peer.key);
  const text = "Private request 💬";
  const job = await author.submit(session.id, { message: text });
  await f.owner.decide(job.id, { action: "reject", rejectionReason: "Reviewer note" });
  await f.owner.edit(peer.member.id, undefined, { active: false });
  const args = ["cleanup", "--data", f.dir];
  assert.match(run(f.root, args, 1), /LOCK_BUSY/);
  await f.app.close();
  const call = (extra, expected = 0) => {
    const child = spawnSync(process.execPath, [cli, ...args, ...extra], {
      env: { ...process.env, HOME: f.root, USERPROFILE: f.root }, encoding: "utf8", timeout: 12000,
    });
    assert.equal(child.status, expected);
    const output = child.stdout + child.stderr;
    for (const value of [peer.key, f.owner.key, "Submitter", "Private request", job.id, session.id, "Reviewer note"]) {
      assert(!output.includes(value));
    }
    return expected ? output : JSON.parse(child.stdout);
  };
  const initial = call([]);
  assert.equal(initial.status, "preview");
  assert.equal(initial.textBytes, Buffer.byteLength(text));
  assert.equal(initial.tasks, 1);
  assert.match(initial.notice, /private backup/);
  assert.deepEqual(call(["--check"]), initial);
  assert.equal(call(["--state", "failed"]).confirmation, null);
  assert.equal(call(["--state", "missed", "--state", "interrupted"]).tasks, 0);
  for (const invalid of [["--before","2025-02-29"], ["--before","2024-01-01T00:00Z"], ["--state","running"],
    ["--state","failed","--state","failed"]]) assert.match(call(invalid, 1), /cleanup_filter/);
  assert.match(call(["--check", "--confirm", initial.confirmation], 1), /usage/);
  assert.match(call(["--state","rejected","--confirm",initial.confirmation], 1), /stale_cleanup/);
  const copy = path.join(f.root, "other");
  fs.mkdirSync(copy, { mode: 0o700 });
  const saved = path.join(copy, "team.sqlite");
  fs.copyFileSync(path.join(f.dir, "team.sqlite"), saved);
  assert.match(run(f.root, ["cleanup", "--data", copy, "--confirm", initial.confirmation], 1), /stale_cleanup/);
  const result = call(["--confirm", initial.confirmation]);
  assert.equal(result.status, "cleared");
  assert.equal(result.textBytes, initial.textBytes);
  assert.equal(call([]).tasks, 0);
  assert.match(call(["--confirm", initial.confirmation], 1), /stale_cleanup/);
  const backup = openTeam(copy);
  try { assert.equal(backup.one("SELECT count(*) AS n FROM jobs WHERE prompt!=''").n, 1); }
  finally { backup.close(); }
});

test("cleanup preview cannot initialize, upgrade or ignore an uncheckpointed database", t => {
  const f = fixture(t);
  const missing = path.join(f.root, "nothing");
  assert.match(run(f.root, ["cleanup", "--data", missing], 1), /not_initialized/);
  assert(!fs.existsSync(missing));
  const args = ["cleanup", "--data", f.dir];
  const file = path.join(f.dir, "team.sqlite");
  const raw = fs.readFileSync(file);
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = file + suffix;
    fs.writeFileSync(sidecar, "Remaining pages", { mode: 0o600 });
    assert.match(run(f.root, args, 1), /pending_journal/);
    assert.equal(fs.readFileSync(sidecar, "utf8"), "Remaining pages");
    assert(raw.equals(fs.readFileSync(file)));
    fs.unlinkSync(sidecar);
  }
  const extra = path.join(f.root, "linked");
  fs.linkSync(file, extra);
  assert.match(run(f.root, args, 1), /unsafe_database/);
  fs.unlinkSync(extra);
  if (process.platform !== "win32") {
    fs.symlinkSync(file, file + "-shm");
    assert.match(run(f.root, args, 1), /unsafe_database/);
    fs.unlinkSync(file + "-shm");
  }
  const db = openTeam(f.dir);
  db.db.exec("PRAGMA user_version=4");
  db.close();
  const prior = fs.readFileSync(file);
  assert.match(run(f.root, args, 1), /unsupported_database/);
  assert(prior.equals(fs.readFileSync(file)));
});
