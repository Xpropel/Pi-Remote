"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { fixture, service, cleanup } = require("./helpers/team");
const { createTeam, openTeam, backupTeam, restoreTeam } = require("../team/database");
const { TeamStore, CONTEXT_BYTES } = require("../team/jobs");
const { startTeamServer } = require("../team/server");
const { permits, checkedMask } = require("../team/access");

test("all seven grants require their prerequisites across all 128 masks", () => {
  const combinations = { view: [1], prompt: [1,2], launch: [1,2,4], files: [1,8], schedule: [1,2,16], approve: [1,2,32], delete: [1,64] };
  for (let bits = 0; bits < 128; bits++) {
    let legal = true;
    for (const [action, required] of Object.entries(combinations)) {
      const enabled = required.every(bit => !!(bits & bit));
      assert.equal(permits(bits, action), enabled);
      if (bits & required.at(-1) && !enabled) legal = false;
    }
    if (legal) assert.equal(checkedMask(bits), bits);
    else assert.throws(() => checkedMask(bits), { code: "prerequisite" });
  }
  assert.equal(permits(127,"shell"), false);
  for (const n of [-1,128,1.1,null,"1",{}]) assert.throws(() => checkedMask(n));
});

test("an audit failure rolls back the sensitive operation and the previous version is usable", t => {
  const { first, dir } = fixture(t);
  const db = openTeam(dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const owner = store.session(store.login({ key: first.key }).session);
  const body = { version: 1, proof: first.key, name: "New user" };
  db.db.exec("CREATE TRIGGER broken BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.throws(() => store.invite(owner, body));
  assert.equal(store.roster(owner).members.length, 1);
  assert.equal(db.team().version, 1);
  db.db.exec("DROP TRIGGER broken");
  const invitation = store.invite(owner, body);
  db.run("UPDATE invitations SET expires=0");
  assert.throws(() => store.join({ name: body.name, code: invitation.code }), { code: "bad_invite" });
});

test("the live writer is exclusive and a second initialization never replaces the database", async t => {
  const { dir, first, owner } = await service(t);
  assert.throws(() => createTeam(dir, "Other", "Other"), { code: "already_initialized" });
  await assert.rejects(() => startTeamServer({ dir, port: 0 }), /in use/);
  assert.equal((await owner.call("self")).team.id, first.id);
  if (process.platform !== "win32") {
    for (const file of fs.readdirSync(dir)) assert.equal(fs.statSync(join(dir, file)).mode & 0o077, 0);
  }
});

test("online backup and staged restoration preserve history, rotate identities and quarantine old jobs", async t => {
  const f = await service(t);
  const { owner, first, root } = f;
  const member = await f.member("Member");
  const p = await f.project("Desktop");
  const thread = await owner.call("projects/" + p.id + "/sessions", { title: "Archive" });
  const h = await f.connect(p.key, true);
  const send = data => owner.call("sessions/" + thread.id + "/messages", { message: "stored message", request: randomUUID(), ...data });
  const job = await send({});
  await h.wait("offer");
  h.send({ type: "claim", id: job.id });
  await h.wait("run");
  const queued = await send({ due: Date.now() + 100000 });
  const invite = await owner.call("invites", { ...await owner.guard(), name: "New" });
  const copy = join(root, "copy.sqlite"), dir = join(root, "restored");
  await backupTeam(f.dir, copy);
  await assert.rejects(backupTeam(f.dir, copy), { code: "output_exists" });
  const bytes = fs.readFileSync(copy);
  for (const raw of [member.key, first.key, owner.session, p.key, invite.code]) assert(!bytes.includes(raw));
  await assert.rejects(restoreTeam(dir, copy, "Member"), { code: "missing" });
  assert.equal(fs.existsSync(join(dir, "team.sqlite")), false);
  const restored = await restoreTeam(dir, copy, "Owner");
  assert.notEqual(restored.id, first.id);
  const db = openTeam(dir);
  try {
    const store = new TeamStore(db);
    assert(!store.session(owner.session));
    for (const key of [member.key, first.key]) assert.throws(() => store.login({ key }), { code: "bad_key" });
    assert.throws(() => store.host(p.key), { code: "bad_key" });
    assert.throws(() => store.join({ name: invite.name, code: invite.code }), { code: "bad_invite" });
    const actor = store.session(store.login({ key: restored.key }).session);
    assert.deepEqual(store.self(actor).projects, []);
    for (const id of [queued.id, job.id]) assert.equal(db.one("SELECT state FROM jobs WHERE id=?", id).state, "blocked");
    const ticket = store.renewProject(actor, p.id, { version: db.team().version, proof: restored.key });
    const enrolled = store.enroll({ project: p.id, code: ticket.code, approval: true, grant: { name: "Owner", bits: 127 } });
    assert(!store.candidate(store.host(enrolled.key)));
    assert.deepEqual(store.overview(actor, p.id).files, []);
    assert.equal(store.history(actor, thread.id).messages[0].body, "stored message");
  } finally { db.close(); }
  assert.equal((await owner.call("self")).team.id, first.id);
});

test("startup refuses remote cleartext and rejects untrusted browser origins", async t => {
  const setup = fixture(t);
  await assert.rejects(startTeamServer({ dir: setup.dir, host: "0.0.0.0", port: 0 }), { code: "tls_required" });
  const f = await service(t, setup, { allowedOrigins: ["https://personal.example"] });
  for (const origin of ["null","http://personal.example","https://personal.example.invalid"]) {
    const response = await fetch(f.api + "info", { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert(!response.headers.has("access-control-allow-origin"));
  }
  for (const origin of ["http://localhost","capacitor://localhost","https://personal.example", f.base]) {
    const res = await fetch(f.api + "login", { method: "OPTIONS", headers: { Origin: origin } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
  }
  const form = await fetch(f.api + "login", { method: "POST", body: "a=b" });
  assert.equal(form.status, 415);
  await f.anonymous("info?secret=test", undefined, 400);
  await f.anonymous("login", { key: "x".repeat(205000) }, 413);
});

test("dispatch truncates an oversized latest reply on UTF-8 boundaries instead of sending empty history", async t => {
  const f = await service(t);
  const p = await f.project("ContextHost");
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Long" });
  const host = await f.connect(p.key, true);

  const firstJob = await f.owner.call("sessions/" + thread.id + "/messages", { message: "prompt", request: randomUUID() });
  await host.wait("offer");
  host.send({ type: "claim", id: firstJob.id });
  await host.wait("run");
  // Multi-byte UTF-8 reply exceeding CONTEXT_BYTES (96 KiB) but under RESPONSE_BYTES (192 KiB).
  const longReply = "中".repeat(40_000) + "😀".repeat(100);
  assert(Buffer.byteLength(longReply) > CONTEXT_BYTES);
  host.send({ type: "result", id: firstJob.id, state: "done", text: longReply });

  const nextJob = await f.owner.call("sessions/" + thread.id + "/messages", { message: "follow up", request: randomUUID() });
  await host.wait("offer");
  host.send({ type: "claim", id: nextJob.id });
  const run = await host.wait("run");
  assert.equal(run.history.length, 1);
  assert.equal(run.history[0].role, "assistant");
  assert(Buffer.byteLength(run.history[0].body) <= CONTEXT_BYTES);
  assert(run.history[0].body.endsWith("\n...[truncated]"));
  assert(!run.history[0].body.includes("\uFFFD"));
});

test("database rejects hardlinked databases and backups on open/restore and accepts uppercase localhost", async t => {
  const setup = fixture(t);
  const app = await startTeamServer({ dir: setup.dir, host: "LOCALHOST", port: 0 });
  await app.close();

  const dbFile = join(setup.dir, "team.sqlite");
  const link = join(setup.root, "team-link.sqlite");
  fs.linkSync(dbFile, link);
  assert.throws(() => openTeam(setup.dir), { code: "unsafe_database" });
  fs.unlinkSync(link);

  const copy = join(setup.root, "backup.sqlite");
  await backupTeam(setup.dir, copy);
  const copyLink = join(setup.root, "backup-link.sqlite");
  fs.linkSync(copy, copyLink);
  await assert.rejects(() => restoreTeam(join(setup.root, "restored-link"), copy, "Owner"), { code: "unsafe_database" });
  fs.unlinkSync(copyLink);
});

test("migrating v1 preserves messages and a backup does not silently upgrade its source", async t => {
  const f = await service(t);
  const p = await f.project("Old host");
  const {id} = await f.owner.call("projects/"+p.id+"/sessions",{title:"Before"});
  const h = await f.connect(p.key,true);
  const job = await f.owner.call("sessions/"+id+"/messages",{request:randomUUID(),message:"old message"});
  await h.wait("offer");
  h.send({type:"claim",id:job.id});
  await h.wait("run");
  h.send({type:"result",id:job.id,state:"done",text:"old reply"});
  const deadline = Date.now() + 5000;
  while ((await f.owner.call("sessions/"+id)).messages.length < 2) {
    assert(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve,15));
  }
  const dir = join(f.root,"legacy");
  fs.mkdirSync(dir, {mode:0o700});
  await backupTeam(f.dir,join(dir,"team.sqlite"));
  const db = openTeam(dir);
  try {
    db.db.exec(`DROP TABLE decision_requests; DROP INDEX session_page; DROP INDEX active_page;
      DROP TABLE thread_requests; ALTER TABLE messages DROP COLUMN stop_reason;
      DROP INDEX approval_page; DROP INDEX history_page; PRAGMA user_version=1;`);
  } finally { db.close(); }
  const dest = join(f.root,"before-upgrade.sqlite");
  await backupTeam(dir,dest);
  const original = openTeam(dir,{migrate:false});
  try {
    assert.equal(original.one("PRAGMA user_version").user_version,1);
    // Force a DDL failure midway. The partial migration must roll back.
    original.db.exec("CREATE INDEX approval_page ON jobs(state)");
  } finally { original.close(); }
  assert.throws(()=>openTeam(dir),/already exists/);
  const rolledBack = openTeam(dir,{migrate:false});
  try {
    assert.equal(rolledBack.one("PRAGMA user_version").user_version,1);
    assert(!rolledBack.one("SELECT 1 FROM sqlite_master WHERE name='thread_requests'"));
    rolledBack.db.exec("DROP INDEX approval_page");
  } finally { rolledBack.close(); }
  const upgraded = openTeam(dir);
  try {
    assert.equal(upgraded.one("PRAGMA user_version").user_version,3);
    const store = new TeamStore(upgraded);
    const owner = store.session(store.login({key:f.first.key}).session);
    assert.deepEqual(store.history(owner,id).messages.map(m=>m.body),["old message","old reply"]);
    const req = {title:"After",request:randomUUID()};
    assert.equal(store.start(owner,p.id,req).id,store.start(owner,p.id,req).id);
  } finally { upgraded.close(); }
  const restoredDir = join(f.root,"restore-legacy");
  await restoreTeam(restoredDir,dest,"Owner");
  const restored = openTeam(restoredDir);
  try { assert.equal(restored.one("SELECT count(*) AS n FROM messages").n,2); }
  finally { restored.close(); }
});

test("thread creation retries survive restarts without merging intentional duplicates or resurrecting deleted sessions", async t => {
  const setup = fixture(t);
  const f = await service(t,setup);
  const p = await f.project("One");
  const dest = "projects/"+p.id+"/sessions";
  const body = {title:"Repeat",request:randomUUID()};
  const first = await f.owner.call(dest,body);
  await f.app.close();
  const g = await service(t,setup);
  assert.deepEqual(await g.owner.call(dest,body),first);
  await g.owner.call(dest,{...body,title:"Another"},409);
  assert.notEqual((await g.owner.call(dest,{...body,request:randomUUID()})).id,first.id);
  await g.owner.call("sessions/"+first.id,{proof:g.owner.key},200,"DELETE");
  await g.owner.call(dest,body,409);
  assert.equal((await g.owner.call("projects/"+p.id)).threads.length,1);
});

test("v2 backups remain unchanged while v3 receipts and pagination indexes migrate together", async t => {
  const f = fixture(t);
  const original = openTeam(f.dir);
  try {
    original.db.exec(`DROP TABLE decision_requests; DROP INDEX session_page;
      DROP INDEX active_page; PRAGMA user_version=2;`);
  } finally { original.close(); }
  const backup = join(f.root, "v2.sqlite");
  await backupTeam(f.dir, backup);
  const source = openTeam(f.dir, { migrate: false });
  try {
    assert.equal(source.one("PRAGMA user_version").user_version, 2);
    source.db.exec("CREATE INDEX active_page ON jobs(state)");
  } finally { source.close(); }
  assert.throws(() => openTeam(f.dir), /already exists/);
  const unchanged = openTeam(f.dir, { migrate: false });
  try {
    assert.equal(unchanged.one("PRAGMA user_version").user_version, 2);
    assert(!unchanged.one("SELECT 1 FROM sqlite_master WHERE name IN ('decision_requests','session_page')"));
    unchanged.db.exec("DROP INDEX active_page");
  } finally { unchanged.close(); }
  const restoredDir = join(f.root, "converted");
  await restoreTeam(restoredDir, backup, "Owner");
  for (const dir of [f.dir, restoredDir]) {
    const upgraded = openTeam(dir);
    try {
      assert.equal(upgraded.one("PRAGMA user_version").user_version, 3);
      assert.equal(upgraded.one("SELECT count(*) AS n FROM decision_requests").n, 0);
      assert.equal(upgraded.one("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('active_page','session_page')").n, 2);
    } finally { upgraded.close(); }
  }
});
