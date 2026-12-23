"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { TeamStore } = require("../team/jobs");

const cli = path.resolve(__dirname, "../deploy/team.cjs");
function run(home, args, expected = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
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
  await f.owner.call("self");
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
  const ticket = await f.owner.call("projects", { ...await f.owner.guard(), name: "One", device: "Two" });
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
  assert.deepEqual((await f.owner.call("self")).projects, []);
  assert.equal((await f.owner.call("members")).projects[0].enrolled, true);
  assert.equal(await enroll(ticket.id), 1);
});

test("serve accepts --trust-proxy flag cleanly", async t => {
  const net = require("node:net");
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const { root, dir } = fixture(t);
  const proc = spawn(process.execPath, [cli, "serve", "--data", dir, "--listen", "127.0.0.1", "--port", String(port), "--trust-proxy"], {
    env: { ...process.env, HOME: root, USERPROFILE: root }, stdio: ["ignore", "pipe", "pipe"],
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
  } finally {
    // Shut down serve before fixture(t) cleanup runs (node:test executes t.after hooks FIFO).
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await once(proc, "close");
    }
  }
});
