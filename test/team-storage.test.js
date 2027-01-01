"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { fixture, service, cleanup } = require("./helpers/team");
const { createTeam, openTeam, backupTeam, restoreTeam } = require("../team/database");
const { cleanupTeam } = require("../team/cleanup");
const { inspectTeamBackup } = require("../team/backup-report");
const { TeamStore, CONTEXT_BYTES } = require("../team/jobs");
const { startTeamServer } = require("../team/server");
const { permits, checkedMask, issue, opaqueId } = require("../team/access");

// Produce the original on-disk shape without opening a second live writer.
function asVersion4(db, feedback = false) {
  db.db.exec("DROP TABLE usage_days; PRAGMA user_version=4;");
  if (feedback) return;
  db.db.exec(`DROP INDEX approval_counts; DROP INDEX review_grants;
    ALTER TABLE jobs DROP COLUMN rejection_reason;
    ALTER TABLE decision_requests DROP COLUMN rejection_hash;`);
}
function asVersion3(db) {
  asVersion4(db);
  db.db.exec(`DROP TRIGGER work_added; DROP TRIGGER work_changed; DROP TRIGGER task_revision;
    DROP INDEX member_page; DROP INDEX active_administrators; DROP INDEX immediate_queue;
    DROP INDEX login_order; DROP INDEX project_grants; DROP INDEX project_owners;
    DROP INDEX audit_requests; DROP INDEX audit_targets;
    DROP TABLE member_claims; DROP INDEX login_identity;
    ALTER TABLE logins DROP COLUMN public_id; ALTER TABLE logins DROP COLUMN platform;
    ALTER TABLE projects DROP COLUMN owner;
    ALTER TABLE audit DROP COLUMN related_member; ALTER TABLE audit DROP COLUMN request_id;
    DROP TABLE deletion_requests; ALTER TABLE members DROP COLUMN work_revision;
    ALTER TABLE jobs DROP COLUMN revision; ALTER TABLE jobs DROP COLUMN review_id;
    ALTER TABLE jobs DROP COLUMN updated; ALTER TABLE jobs DROP COLUMN issue;
    ALTER TABLE decision_requests DROP COLUMN task_rev;
    PRAGMA user_version=3;`);
}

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

test("a failed SQLite startup closes the open file before the next team start", t => {
  const { dir, first } = fixture(t);
  const { DatabaseSync } = require("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  let failed;
  const fault = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    if (!failed) {
      failed = this;
      throw Object.assign(new Error("fixture startup error"), { code: "EIO" });
    }
    return exec.call(this, sql);
  });
  try {
    assert.throws(() => openTeam(dir), { code: "EIO" });
    assert.equal(failed.isOpen, false);
  } finally {
    fault.mock.restore();
    if (failed?.isOpen) failed.close();
  }
  const next = openTeam(dir);
  try { assert.equal(next.team().id, first.id); }
  finally { next.close(); }
});

test("synchronous team transactions reject deferred work before committing and leave the writer reusable", t => {
  const { dir } = fixture(t);
  const db = openTeam(dir);
  cleanup(t, () => db.close());
  const previous = db.team();
  let invoked = false;
  assert.throws(() => db.write(async () => {
    invoked = true;
    db.run("UPDATE team SET version=version+1");
  }), { code: "async_transaction" });
  assert.equal(invoked, false);
  for (const defer of [() => Promise.resolve(1), () => ({ then() {} })]) {
    assert.throws(() => db.write(() => {
      db.run("UPDATE team SET version=version+1");
      return defer();
    }), { code: "async_transaction" });
    assert.equal(db.db.isTransaction, false);
    assert.deepEqual(db.team(), previous);
  }
  const result = db.write(() => {
    db.run("UPDATE team SET version=version+1");
    return db.team();
  });
  assert.equal(result.version, previous.version + 1);
  assert.deepEqual(db.team(), result);
});

test("an audit failure rolls back the sensitive operation and the previous version is usable", t => {
  const { first, dir } = fixture(t);
  const db = openTeam(dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const owner = store.session(store.login({ key: first.key }).session);
  const body = { operationId: randomUUID(), proof: first.key, name: "New user" };
  db.db.exec("CREATE TRIGGER broken BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'full'); END");
  assert.throws(() => store.invite(owner, body));
  assert.equal(store.members(owner).items.length, 1);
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
  assert.equal((await owner.call("me")).team.id, first.id);
  if (process.platform !== "win32") {
    for (const file of fs.readdirSync(dir)) assert.equal(fs.statSync(join(dir, file)).mode & 0o077, 0);
  }
});

// Trace the actual verification SQL, including the immutable attached copy.
function recordPlans(t, match) {
  const { DatabaseSync } = require("node:sqlite");
  const plans = [];
  const prepare = DatabaseSync.prototype.prepare;
  const reads = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (match(sql)) plans.push(prepare.call(this, "EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail));
    return prepare.call(this, sql);
  });
  return () => {
    reads.mock.restore();
    return plans;
  };
}

test("offline team upgrade keeps a verified old snapshot and rolls back failed schema changes", async t => {
  const { upgradeTeam } = require("../team/upgrade");
  const f = fixture(t);
  const file = join(f.root, "before.sqlite");
  const old = openTeam(f.dir);
  try {
    asVersion3(old);
    old.db.exec("ANALYZE; CREATE INDEX project_grants ON jobs(state)");
  } finally { old.close(); }

  await assert.rejects(upgradeTeam(f.dir, file), { code: "upgrade_failed" });
  assert.equal(inspectTeamBackup(file).backup.schema, 3);
  const bytes = fs.readFileSync(file);
  const original = openTeam(f.dir, { migrate: false });
  try {
    assert.equal(original.one("PRAGMA user_version").user_version, 3);
    assert.equal(original.one("SELECT 1 FROM sqlite_schema WHERE name='member_claims'"), undefined);
    original.db.exec("DROP INDEX project_grants");
  } finally { original.close(); }
  await assert.rejects(upgradeTeam(f.dir, file), { code: "output_exists" });
  assert.deepEqual(fs.readFileSync(file), bytes);
  const fixed = join(f.root, "before-corrected.sqlite");
  const finishTrace = recordPlans(t, sql => sql.includes(" AS sameRows"));
  const report = await upgradeTeam(f.dir, fixed);
  const plans = finishTrace();
  assert(plans.length > 0);
  for (const plan of plans) assert(plan.some(step => step.startsWith("SEARCH b ")), plan.join("\n"));
  assert.equal(report.status, "upgraded");
  assert.equal(report.fromSchema, 3);
  assert.equal(report.current.schema, 5);
  assert.equal(report.current.members.admins, 1);
  assert.equal(inspectTeamBackup(fixed).backup.schema, 3);
  assert.equal(JSON.stringify(report).includes(f.first.id), false);
  const db = openTeam(f.dir, { migrate: false });
  try {
    assert.equal(db.one("PRAGMA user_version").user_version, 5);
    assert.equal(db.team().id, f.first.id);
    assert.equal(new TeamStore(db).login({ key: f.first.key }).member.role, "admin");
  } finally { db.close(); }
});

for (const [label, edit] of [
  ["member", "UPDATE main.members SET name='Unexpected edit'"],
  ["audit", "UPDATE main.audit SET version=version+1"],
  ["audit primary key", "UPDATE main.audit SET seq=seq+100"],
  ["nullable message field", "UPDATE main.messages SET stop_reason='length'"],
  ["usage attribution", "UPDATE main.usage_days SET day=day+86400000"],
]) {
  test("offline team upgrade rolls back " + label + " changes before commit and retains the snapshot", async t => {
    const { upgradeTeam } = require("../team/upgrade");
    const f = fixture(t);
    const db = openTeam(f.dir);
    const prototype = Object.getPrototypeOf(db.db);
    const original = prototype.exec;
    try {
      asVersion4(db);
      db.db.exec(`INSERT INTO projects(id,device,name,active,revision) VALUES('p','pc','Project',1,1);
        INSERT INTO threads(id,project,title,created,updated) VALUES('t','p','Thread',1,1);
        INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
          SELECT 'j','r','f',id,revision,'p',1,'t','',1,'done' FROM members;
        INSERT INTO messages(thread,job,role,author,body,created) VALUES('t','j','assistant','worker','Hello',10);`);
    } finally { db.close(); }
    const change = t.mock.method(prototype, "exec", function (sql) {
      const result = original.call(this, sql);
      if (sql.includes("CREATE TABLE usage_days")) {
        original.call(this, edit);
      }
      return result;
    });
    const file = join(f.root, "before.sqlite");
    await assert.rejects(upgradeTeam(f.dir, file), { code: "upgrade_mismatch" });
    change.mock.restore();
    assert.equal(inspectTeamBackup(file).backup.schema, 4);
    const reopened = openTeam(f.dir, { migrate: false });
    try {
      assert.equal(reopened.one("PRAGMA user_version").user_version, 4);
      assert.equal(reopened.one("SELECT name FROM members").name, "Owner");
      assert.equal(reopened.one("SELECT version FROM audit ORDER BY seq LIMIT 1").version, 1);
      assert.equal(reopened.one("SELECT seq FROM audit").seq, 1);
      assert.equal(reopened.one("SELECT stop_reason FROM messages").stop_reason, null);
      assert.equal(reopened.one("SELECT 1 FROM sqlite_schema WHERE name='usage_days'"), undefined);
    } finally { reopened.close(); }
  });
}

test("offline team upgrade detects a second writer during backup without undoing that writer's changes", async t => {
  const { upgradeTeam } = require("../team/upgrade");
  const f = fixture(t);
  const db = openTeam(f.dir);
  try { asVersion4(db); } finally { db.close(); }
  const file = join(f.root, "saved.sqlite");
  const realFile = join(fs.realpathSync(f.root), "saved.sqlite");
  const publish = fs.linkSync;
  const change = t.mock.method(fs, "linkSync", (src, dest) => {
    publish(src, dest);
    if (dest !== file && dest !== realFile) return;
    const writer = openTeam(f.dir, { migrate: false });
    try { writer.run("UPDATE team SET version=version+1"); }
    finally { writer.close(); }
  });
  await assert.rejects(upgradeTeam(f.dir, file), { code: "upgrade_changed" });
  change.mock.restore();
  assert.equal(inspectTeamBackup(file).backup.schema, 4);
  const reopened = openTeam(f.dir, { migrate: false });
  try {
    assert.equal(reopened.team().version, 2);
    assert.equal(reopened.one("PRAGMA user_version").user_version, 4);
  } finally { reopened.close(); }
});

test("team backup output cannot use an active SQLite auxiliary filename", async t => {
  const f = fixture(t);
  for (const suffix of ["-wal", "-journal", "-shm"]) {
    const file = join(f.dir, "team.sqlite" + suffix);
    await assert.rejects(backupTeam(f.dir, file), { code: "reserved_backup_name" });
    assert.equal(fs.existsSync(file), false);
  }
  await backupTeam(f.dir, join(f.dir, "team-backup.sqlite"));
  assert.equal(inspectTeamBackup(join(f.dir, "team-backup.sqlite")).backup.schema, 5);
});

test("team backup inspection finds a cancelled task, changed permissions and new messages without exposing their contents", async t => {
  const f = await service(t);
  const p = await f.project("Private workstation");
  const thread = await f.owner.start(p.id, { title: "Private title" });
  const left = await f.member("Private colleague");
  const right = await f.member("Other colleague");
  await f.owner.edit(left.member.id, { [p.id]: 3 });
  const later = await f.owner.submit(thread.id, { message: "Private reminder", due: Date.now() + 3600000 });
  const before = join(f.root, "before #1.sqlite");
  const after = join(f.root, "after #2.sqlite");
  await backupTeam(f.dir, before);
  await f.owner.decide(later.id, { action: "cancel" });
  await f.owner.edit(left.member.id, { [p.id]: 0 });
  await f.owner.edit(right.member.id, { [p.id]: 1 });
  const worker = await f.connect(p.key, true);
  const job = await f.owner.submit(thread.id, { message: "Private prompt" });
  await worker.wait("offer");
  worker.send({ type: "claim", taskId: job.id });
  await worker.wait("run");
  const usage = { input: 12, output: 3, cacheRead: 4, cacheWrite: 0, estimatedUsdMicros: 25 };
  worker.send({ type: "result", taskId: job.id, state: "done", text: "Private reply", usage });
  await worker.wait("settled");
  await backupTeam(f.dir, after);
  const names = fs.readdirSync(f.root);
  const bytes = [before, after].map(file => fs.readFileSync(file));
  const single = inspectTeamBackup(before);
  assert.equal(single.targetSchema, 5);
  assert.equal(single.backup.schema, 5);
  assert.equal(single.backup.tasks.queued, 1);
  assert.equal(single.backup.restore.blockedTasks, 1);
  assert.equal(single.backup.restore.eligibleAdmins, 1);
  assert.equal(single.comparison, undefined);
  const report = inspectTeamBackup(before, after);
  assert.deepEqual(report.backup, single.backup);
  assert.equal(report.backup.grants, report.comparison.grants);
  assert.deepEqual(report.changes.grants, { added: 1, removed: 1, changed: 0 });
  assert.deepEqual(report.changes.messages, { added: 2, removed: 0, changed: 0 });
  assert.deepEqual(report.changes.tasks, { added: 1, removed: 0, changed: 1 });
  assert.equal(report.rollback.pendingNowClosed, 1);
  assert.equal(report.rollback.pendingNowCancelled, 1);
  assert.equal(report.rollback.oldGrantsWithExtraRights, 1);
  assert.equal(report.rollback.missingNewMessages, 2);
  assert.equal(report.comparison.restore.blockedTasks, 0);
  assert.deepEqual(report.comparison.usage, { replies: 1, reported: 1, priced: 1, ...usage });
  for (const text of ["Private", "Other colleague", p.id, thread.id, job.id, left.member.id, f.first.id, f.root, f.first.key]) {
    assert.equal(JSON.stringify(report).includes(text), false);
  }
  assert.deepEqual(fs.readdirSync(f.root), names);
  assert.deepEqual([before, after].map(file => fs.readFileSync(file)), bytes);
  const reverse = inspectTeamBackup(after, before);
  assert.deepEqual(reverse.changes.messages, { added: 0, removed: 2, changed: 0 });
  assert.equal(reverse.rollback.pendingNowClosed, 0);
  await f.owner.edit(right.member.id, { [p.id]: 3 });
  await f.app.close();
  const writer = openTeam(f.dir);
  try {
    writer.run("UPDATE messages SET body=? WHERE job=? AND role='assistant'", "Changed text", job.id);
    writer.run("UPDATE threads SET title=? WHERE id=?", "Changed title", thread.id);
  } finally { writer.close(); }
  const edited = join(f.root, "edited.sqlite");
  await backupTeam(f.dir, edited);
  const changed = inspectTeamBackup(after, edited);
  for (const key of ["messages", "grants", "sessions"]) {
    assert.deepEqual(changed.changes[key], { added: 0, removed: 0, changed: 1 });
  }
  assert.equal(changed.rollback.oldGrantsWithExtraRights, 0);
  assert.equal(inspectTeamBackup(edited, after).rollback.oldGrantsWithExtraRights, 1);
  assert.equal(JSON.stringify(changed).includes("Changed"), false);
});

test("backup comparison detects enrollment without an owner and uses record keys after early statistics", async t => {
  const { root, dir, first } = fixture(t);
  const before = join(root, "earlier.sqlite"), after = join(root, "later.sqlite");
  const db = openTeam(dir);
  let pending;
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: first.key }).session);
    const propose = name => store.propose(actor, { device: "Office", name, version: db.team().version, proof: first.key });
    const project = propose("First"), hostKey = issue("host", first.id);
    store.enroll({ projectId: project.id, code: project.code, hostKey, approval: false, grantOwner: true, files: [] });
    const worker = store.host(hostKey);
    const thread = store.start(actor, project.id, { title: "Notes", operationId: randomUUID(), projectRevision: 1 });
    const job = store.submit(actor, thread.id, { message: "Question", operationId: randomUUID(), projectRevision: 1 });
    store.dispatch(worker, job.id);
    // One record per table when the first request reached the worker.
    db.db.exec("ANALYZE");
    store.finish(worker, job.id, { state: "done", text: "Reply" });
    pending = propose("Second");
    asVersion4(db);
  } finally { db.close(); }
  await backupTeam(dir, before);
  const current = openTeam(dir);
  try {
    new TeamStore(current).enroll({ projectId: pending.id, code: pending.code, hostKey: issue("host", first.id),
      approval: false, grantOwner: false, files: [] });
  } finally { current.close(); }
  await backupTeam(dir, after);

  const finishTrace = recordPlans(t, sql => sql.includes(" AS matched") || sql.includes(" AS replies FROM"));
  const report = inspectTeamBackup(before, after);
  const plans = finishTrace();
  assert.equal(report.backup.usage.replies, 1);
  assert.deepEqual(report.backup.usage, report.comparison.usage);
  assert.equal(report.backup.restore.hostsToEnroll, 1);
  assert.equal(report.comparison.restore.hostsToEnroll, 2);
  assert.deepEqual(report.changes.projects, { added: 0, removed: 0, changed: 1 });
  assert.deepEqual(inspectTeamBackup(after, before).changes.projects, report.changes.projects);
  assert.equal(inspectTeamBackup(after, after).changes.projects.changed, 0);
  assert.equal(plans.length, 7);
  for (const plan of plans) {
    assert(plan.some(step => step.startsWith("SEARCH ") && !step.includes("AUTOMATIC")), plan.join("\n"));
  }
});

test("team backup comparison checks the database identity and never accepts missing or inconsistent snapshots", async t => {
  const a = fixture(t), b = fixture(t);
  const first = join(a.root, "before.sqlite"), second = join(b.root, "after.sqlite");
  await backupTeam(a.dir, first);
  await backupTeam(b.dir, second);
  assert.throws(() => inspectTeamBackup(first, second), { code: "different_backup_team" });
  assert.throws(() => inspectTeamBackup(join(a.root, "absent.sqlite")), { code: "backup_missing" });
  fs.writeFileSync(second + "-wal", "pending", { mode: 0o600 });
  assert.throws(() => inspectTeamBackup(first, second), { code: "pending_journal" });
  fs.unlinkSync(second + "-wal");
  fs.truncateSync(second, 250);
  assert.throws(() => inspectTeamBackup(second), { code: "invalid_backup" });
  assert.equal(fs.statSync(second).size, 250);
});

test("restore keeps completed team snapshots byte-identical and leaves no SQLite sidecars", async t => {
  const f = fixture(t);
  const folder = join(f.root, "snapshot 备份 # 100%");
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = join(folder, "before #5.sqlite");
  await backupTeam(f.dir, file);
  const before = fs.readFileSync(file);
  const names = fs.readdirSync(folder);
  const stamp = fs.statSync(file, { bigint: true });
  await assert.rejects(restoreTeam(join(f.root, "missing"), file, "Unknown"), { code: "missing" });
  await restoreTeam(join(f.root, "restored"), file, "Owner");
  assert.deepEqual(fs.readdirSync(folder), names);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, stamp.mtimeNs);
});

test("restore refuses an incomplete copy with a pending journal before issuing any sign-in file", async t => {
  const f = fixture(t);
  const snapshot = join(f.root, "latest.sqlite");
  await backupTeam(f.dir, snapshot);
  const before = fs.readFileSync(snapshot);
  for (const suffix of ["-journal", "-wal"]) {
    const file = snapshot + suffix;
    fs.writeFileSync(file, "unreconciled changes", { mode: 0o600 });
    const dest = join(f.root, "skipped" + suffix);
    let issued = false;
    await assert.rejects(restoreTeam(dest, snapshot, "Owner", () => { issued = true; }), { code: "pending_journal" });
    assert.equal(issued, false);
    assert.equal(fs.existsSync(join(dest, "team.sqlite")), false);
    assert.deepEqual(fs.readFileSync(snapshot), before);
    assert.equal(fs.readFileSync(file, "utf8"), "unreconciled changes");
    fs.unlinkSync(file);
  }
});

test("online backup and staged restoration preserve history, rotate identities and quarantine old jobs", async t => {
  const f = await service(t);
  const { owner, first, root } = f;
  const member = await f.member("Member");
  const p = await f.project("Desktop");
  const thread = await owner.start(p.id, { title: "Archive" });
  const h = await f.connect(p.key, true);
  const send = data => owner.submit(thread.id, { message: "stored message", operationId: randomUUID(), ...data });
  const job = await send({});
  await h.wait("offer");
  h.send({ type: "claim", taskId: job.id });
  await h.wait("run");
  const queued = await send({ due: Date.now() + 100000 });
  const invite = await owner.invite("New");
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
    assert.deepEqual(store.projects(actor).items, []);
    for (const id of [queued.id, job.id]) assert.equal(db.one("SELECT state FROM jobs WHERE id=?", id).state, "blocked");
    const ticket = store.renewProject(actor, p.id, { projectRevision: p.revision + 1, version: db.team().version, proof: restored.key });
    const hostKey = issue("host", restored.id);
    store.enroll({ hostKey, files: [], projectId: p.id, code: ticket.code, approval: true, grantOwner: true });
    assert(!store.candidate(store.host(hostKey)));
    assert.deepEqual(store.details(actor, p.id).files, []);
    assert.equal(store.history(actor, thread.id).items[0].body, "stored message");
  } finally { db.close(); }
  assert.equal((await owner.call("me")).team.id, first.id);
});

test("startup refuses remote cleartext and rejects untrusted browser origins", async t => {
  const setup = fixture(t);
  await assert.rejects(startTeamServer({ dir: setup.dir, host: "0.0.0.0", port: 0 }), { code: "tls_required" });
  const f = await service(t, setup, { allowedOrigins: ["https://personal.example"] });
  for (const origin of ["null","http://personal.example","https://personal.example.invalid"]) {
    const response = await fetch(f.api + "service", { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert(!response.headers.has("access-control-allow-origin"));
  }
  for (const origin of ["http://localhost","capacitor://localhost","https://personal.example", f.base]) {
    const res = await fetch(f.api + "auth/sessions", { method: "OPTIONS", headers: { Origin: origin } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), origin);
  }
  const form = await fetch(f.api + "auth/sessions", { method: "POST", body: "a=b" });
  assert.equal(form.status, 415);
  await f.anonymous("service?secret=test", undefined, 400);
  await f.anonymous("auth/sessions", { key: "x".repeat(205000) }, 413);
});

test("dispatch truncates an oversized latest reply on UTF-8 boundaries instead of sending empty history", async t => {
  const f = await service(t);
  const p = await f.project("ContextHost");
  const thread = await f.owner.start(p.id, { title: "Long" });
  const host = await f.connect(p.key, true);

  const firstJob = await f.owner.submit(thread.id, { message: "prompt", operationId: randomUUID() });
  await host.wait("offer");
  host.send({ type: "claim", taskId: firstJob.id });
  await host.wait("run");
  // Multi-byte UTF-8 reply exceeding CONTEXT_BYTES (96 KiB) but under RESPONSE_BYTES (192 KiB).
  const longReply = "中".repeat(40_000) + "😀".repeat(100);
  assert(Buffer.byteLength(longReply) > CONTEXT_BYTES);
  host.send({ type: "result", taskId: firstJob.id, state: "done", text: longReply });

  const nextJob = await f.owner.submit(thread.id, { message: "follow up", operationId: randomUUID() });
  await host.wait("offer");
  host.send({ type: "claim", taskId: nextJob.id });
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
  const {id} = await f.owner.start(p.id, {title:"Before"});
  const h = await f.connect(p.key,true);
  const job = await f.owner.submit(id, {operationId: randomUUID(),message:"old message"});
  await h.wait("offer");
  h.send({type: "claim", taskId:job.id});
  await h.wait("run");
  h.send({type: "result", taskId:job.id,state:"done",text:"old reply"});
  const deadline = Date.now() + 5000;
  while ((await f.owner.history(id)).items.length < 2) {
    assert(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve,15));
  }
  const dir = join(f.root,"legacy");
  fs.mkdirSync(dir, {mode:0o700});
  await backupTeam(f.dir,join(dir,"team.sqlite"));
  const db = openTeam(dir);
  try {
    asVersion3(db);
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
    assert.equal(upgraded.one("PRAGMA user_version").user_version,5);
    const store = new TeamStore(upgraded);
    const owner = store.session(store.login({key:f.first.key}).session);
    assert.deepEqual(store.history(owner,id).items.map(m=>m.body),["old message","old reply"]);
    const req = {title:"After",projectRevision:1,operationId: randomUUID()};
    assert.equal(store.start(owner,p.id,req).id,store.start(owner,p.id,req).id);
  } finally { upgraded.close(); }
  const current = join(f.root, "after-upgrade.sqlite");
  await backupTeam(dir, current);
  const report = inspectTeamBackup(dest, current);
  assert.equal(report.backup.schema, 1);
  assert.equal(report.comparison.schema, 5);
  assert.deepEqual(report.changes.sessions, { added: 1, removed: 0, changed: 0 });
  assert.deepEqual(report.changes.messages, { added: 0, removed: 0, changed: 0 });
  assert.deepEqual(report.backup.usage, report.comparison.usage);
  assert.equal(report.backup.usage.replies, 1);
  assert.equal(report.backup.usage.input, null);
  assert.equal(report.backup.usage.estimatedUsdMicros, null);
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
  const dest = "projects/"+p.id+"/threads";
  const body = {title:"Repeat",projectRevision:1,operationId: randomUUID()};
  const first = await f.owner.call(dest,body);
  await f.app.close();
  const g = await service(t,setup);
  assert.deepEqual(await g.owner.call(dest,body),first);
  await g.owner.call(dest,{...body,title:"Another"},409);
  assert.notEqual((await g.owner.call(dest,{...body,operationId: randomUUID()})).id,first.id);
  await g.owner.remove(first.id);
  await g.owner.call(dest,body,409);
  assert.equal((await g.owner.call(dest)).items.length,1);
});

test("v2 backups remain unchanged while v3 receipts and pagination indexes migrate together", async t => {
  const f = fixture(t);
  const original = openTeam(f.dir);
  try {
    asVersion3(original);
    original.db.exec(`DROP TABLE decision_requests; DROP INDEX session_page;
      DROP INDEX active_page; PRAGMA user_version=2;`);
  } finally { original.close(); }
  const backup = join(f.root, "v2.sqlite");
  await backupTeam(f.dir, backup);
  const inspected = inspectTeamBackup(backup).backup;
  assert.equal(inspected.schema, 2);
  assert.equal(inspected.usage.replies, 0);
  assert.equal(inspected.usage.output, null);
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
      assert.equal(upgraded.one("PRAGMA user_version").user_version, 5);
      assert.equal(upgraded.one("SELECT count(*) AS n FROM decision_requests").n, 0);
      assert.equal(upgraded.one("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('active_page','session_page')").n, 2);
    } finally { upgraded.close(); }
  }
});

test("a failed v3 upgrade changes no table, then v5 preserves grants, credentials, tasks and messages", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  const hostKey = issue("host", setup.first.id);
  let projectId, threadId, queued, originalSession;
  try {
    const store = new TeamStore(db);
    originalSession = store.login({ key: setup.first.key }).session;
    const owner = store.session(originalSession);
    const p = store.propose(owner, { proof: setup.first.key, name: "Upgrade", device: "Existing", version: 1 });
    projectId = p.id;
    store.enroll({
      projectId, code: p.code, hostKey, approval: false, grantOwner: true,
      files: [{ name: "retained.md", content: "Preserved" }],
    });
    const next = () => ({ projectRevision: 1, operationId: randomUUID() });
    threadId = store.start(owner, projectId, { ...next(), title: "Archive" }).id;
    const previous = store.submit(owner, threadId, { ...next(), message: "Before v4" });
    const worker = store.host(hostKey);
    store.dispatch(worker, previous.id);
    store.finish(worker, previous.id, { state: "done", text: "Stored reply", stopReason: "length" });
    queued = store.submit(owner, threadId, { ...next(), message: "Pending" });
    asVersion3(db);
  } finally { db.close(); }
  const copy = join(setup.root, "v3.sqlite");
  await backupTeam(setup.dir, copy);
  const inspected = inspectTeamBackup(copy).backup;
  assert.equal(inspected.schema, 3);
  assert.equal(inspected.usage.replies, 1);
  assert.equal(inspected.restore.grantsCleared, 1);
  assert.equal(inspected.restore.blockedTasks, 1);
  assert.equal(inspected.restore.snapshotsCleared, 1);
  const original = openTeam(setup.dir, { migrate: false });
  try {
    assert.equal(original.one("PRAGMA user_version").user_version, 3);
    original.db.exec("CREATE INDEX project_grants ON jobs(seq)");
  } finally { original.close(); }
  assert.throws(() => openTeam(setup.dir), /already exists/);
  const failed = openTeam(setup.dir, { migrate: false });
  try {
    assert.equal(failed.one("PRAGMA user_version").user_version, 3);
    assert(!failed.one("SELECT 1 FROM pragma_table_info('members') WHERE name='work_revision'"));
    assert(!failed.one("SELECT 1 FROM pragma_table_info('jobs') WHERE name='revision'"));
    assert(!failed.one("SELECT 1 FROM sqlite_master WHERE name='deletion_requests'"));
    failed.db.exec("DROP INDEX project_grants");
  } finally { failed.close(); }
  const migrated = openTeam(setup.dir);
  try {
    assert.equal(migrated.one("PRAGMA user_version").user_version, 5);
    assert.equal(migrated.one("PRAGMA integrity_check").integrity_check, "ok");
    assert.equal(migrated.one("PRAGMA foreign_key_check"), undefined);
    const store = new TeamStore(migrated);
    const owner = store.session(originalSession);
    const details = store.details(owner, projectId);
    assert.equal(details.project.bits, 127);
    assert.equal(details.files[0].name, "retained.md");
    assert.equal(store.candidate(store.host(hostKey)).id, queued.id);
    assert.equal(store.task(owner, queued.id).revision, 1);
    assert.equal(store.history(owner, threadId).items.at(-1).stopReason, "length");
  } finally { migrated.close(); }
  const restoredDir = join(setup.root, "restored-v3");
  const restored = await restoreTeam(restoredDir, copy, "Owner");
  const clean = openTeam(restoredDir);
  try {
    assert.equal(clean.one("PRAGMA user_version").user_version, 5);
    const store = new TeamStore(clean);
    const owner = store.session(store.login({ key: restored.key }).session);
    assert.equal(store.projects(owner).total, 0);
    assert.equal(clean.one("SELECT state FROM jobs WHERE id=?", queued.id).state, "blocked");
    assert.equal(clean.one("SELECT count(*) AS n FROM messages WHERE thread=?", threadId).n, 2);
    assert.throws(() => store.host(hostKey), { code: "bad_key" });
  } finally { clean.close(); }
});

test("array reads validate SQLite column order without changing cached object queries", t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const sql = "SELECT id,name,version FROM team";
  const row = db.team();
  assert.deepEqual({ ...db.one(sql) }, row);
  const object = db.statement(sql);
  const columns = ["id", "name", "version"];
  const projected = db.projected(columns, sql);
  if (typeof object.setReturnArrays === "function" && typeof object.columns === "function") {
    assert.deepEqual(projected, [[row.id, row.name, row.version]]);
    assert.throws(() => db.projected(["name", "id", "version"], sql), { code: "unavailable", status: 503 });
  }
  assert.equal(db.statement(sql), object);
  assert.deepEqual({ ...db.all(sql)[0] }, row);
  assert.deepEqual(db.projected(columns, sql), projected);
});

test("array and named audit reads agree for nulls, related names, filters and both page directions", t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const actor = store.session(store.login({ key: profile.first.key }).session);
  db.write(() => {
    for (let n = 0; n < 90; n++) db.audit(n % 2 ? actor.id : null, "login", actor.id, n % 3 ? actor.id : null);
  });
  const first = store.auditPage(actor, { q: "Owner" });
  const second = store.auditPage(actor, { q: "Owner", before: first.page.next });
  assert(first.page.next && second.page.previous);
  assert.equal(second.items[0].relatedMember, "Owner");
  const members = store.members(actor);
  const all = t.mock.method(db, "projected", (columns, sql, ...args) => db.all(sql, ...args));
  assert.deepEqual(store.members(actor), members);
  assert.deepEqual(store.auditPage(actor, { q: "Owner" }), first);
  assert.deepEqual(store.auditPage(actor, { q: "Owner", before: first.page.next }), second);
  assert.deepEqual(store.auditPage(actor, { q: "Owner", after: second.page.previous }), first);
  assert.equal(all.mock.callCount(), 4);
});

test("exact activity IDs merge both ordered indexes without repeating a request that also matches its target", t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const actor = store.session(store.login({ key: profile.first.key }).session);
  const id = "a".repeat(32), other = "b".repeat(32);
  const expected = [];
  db.write(() => {
    for (let n = 0; n < 240; n++) {
      const target = n % 2 ? id : other;
      const request = n % 3 === 0 ? id : n % 5 === 0 ? null : other;
      const row = db.run("INSERT INTO audit(created,actor,action,target,version,request_id) VALUES(1,?,'dispatch',?,1,?)",
        actor.id, target, request);
      if (target === id || request === id) expected.unshift(row.lastInsertRowid);
    }
  });
  const reads = t.mock.method(db, "projected");
  const read = cursor => {
    const page = store.auditPage(actor, { q: id.toUpperCase(), ...cursor });
    const [, sql, ...args] = reads.mock.calls.at(-1).arguments;
    const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail);
    for (const index of ["audit_requests", "audit_targets"]) assert(plan.some(detail => detail.includes(index)));
    assert(!plan.some(detail => detail.includes("TEMP B-TREE")));
    if (!cursor) {
      const statement = db.db.prepare(sql);
      for (const size of [1, 7, 41]) {
        const subset = statement.all(...args.slice(0, -1), size);
        assert.deepEqual(subset.map(row => row.seq), expected.slice(0, size));
      }
    }
    return page;
  };
  const rows = [];
  let page = read();
  for (;;) {
    rows.push(...page.items.map(row => row.seq));
    assert(rows.length <= expected.length);
    if (!page.page.next) break;
    const next = read({ before: page.page.next });
    assert.deepEqual(read({ after: next.page.previous }), page);
    page = next;
  }
  assert.deepEqual(rows, expected);
});

test("sparse activity refreshes probe the saved sequence numbers after the initial directory grows", t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  db.db.exec("ANALYZE");
  const actor = store.session(store.login({ key: profile.first.key }).session);
  const project = "c".repeat(32);
  db.write(() => {
    db.run("INSERT INTO projects(id,device,name,active,revision) VALUES(?,'Desk','Équipe',1,1)", project);
    db.audit(actor.id, "register_project", project);
    db.audit(null, "publish_files", project);
    for (let i = 0; i < 1200; i++) db.audit(actor.id, "dispatch");
  });
  const { searchKey } = require("../team/protocol/models.mjs");
  let folds = 0;
  db.db.function("team_lower", { deterministic: true, directOnly: true }, name => {
    folds++;
    return searchKey(name);
  });
  const reads = t.mock.method(db, "projected");
  const query = { q: "E\u0301QUIPE", labels: ["publish_files"] };
  const read = () => store.auditPage(actor, query);
  const first = read();
  assert.deepEqual(first.items.map(row => row.action), ["publish_files", "register_project"]);
  assert(folds > 0);
  folds = 0;
  assert.deepEqual(read(), first);
  assert.equal(folds, 0);
  db.write(() => {
    for (let i = 0; i < 510; i++) db.audit(actor.id, "dispatch");
    db.audit(null, "publish_files");
    db.audit(actor.id, "assign_owner", project, actor.id);
  });
  const changed = read();
  assert.deepEqual(changed.items.map(row => row.action), ["assign_owner", "publish_files", "publish_files", "register_project"]);
  assert(folds > 0);
  for (const call of reads.mock.calls.slice(1)) {
    const [, sql, ...args] = call.arguments;
    const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
    assert(plan.some(row => row.detail.includes("SEARCH a USING INTEGER PRIMARY KEY")));
    assert(plan.some(row => row.detail.includes("SEARCH m USING INDEX")));
  }
  assert.deepEqual(changed, new TeamStore(db).auditPage(actor, query));
  // Gaps must not pull a previously selected event into the new tail.
  db.run("INSERT INTO audit(seq,created,action,version) SELECT max(seq)+4,1,'publish_files',1 FROM audit");
  assert.deepEqual(read(), new TeamStore(db).auditPage(actor, query));
});

test("idle expiry is read-only and checks pending claims independently of invitation deadlines", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const owner = store.session(store.login({ key: setup.first.key }).session);
  const invitation = store.invite(owner, { proof: setup.first.key, name: "Pending", operationId: randomUUID() });
  store.join({ name: invitation.name, code: invitation.code });
  const writes = t.mock.method(db, "write");
  const none = { invitations: 0, missed: 0, affected: [] };
  assert.deepEqual(store.expire(), none);
  assert.equal(writes.mock.callCount(), 0);
  db.run("UPDATE member_claims SET expires=1");
  assert.deepEqual(store.expire(), none);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(db.one("SELECT count(*) AS n FROM member_claims").n, 0);
  assert.equal(db.one("SELECT count(*) AS n FROM invitations").n, 1);
  db.run("UPDATE invitations SET expires=1");
  assert.deepEqual(store.expire(), { ...none, invitations: 1 });
  assert.equal(writes.mock.callCount(), 2);
  assert.deepEqual(store.expire(), none);
  assert.equal(writes.mock.callCount(), 2);
});

test("scheduler compares indexed immediate and timed queue heads with a stable sequence tie-break", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db), hostKey = issue("host", setup.first.id);
  const owner = store.session(store.login({ key: setup.first.key }).session);
  const p = store.propose(owner, { proof: setup.first.key, name: "Queue", device: "Clock", version: 1 });
  store.enroll({ projectId: p.id, code: p.code, hostKey, approval: false, files: [], grantOwner: true });
  const host = store.host(hostKey);
  const next = () => ({ projectRevision: 1, operationId: randomUUID() });
  const thread = store.start(owner, p.id, { ...next(), title: "Order" });
  const submit = due => store.submit(owner, thread.id, { ...next(), message: "Waiting", due });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const timed = submit(now + 60_000);
  db.db.exec("ANALYZE");
  assert.equal(store.candidate(host), undefined);
  const immediate = submit();
  const later = submit();
  const time = now - 1000;
  db.run("UPDATE jobs SET created=? WHERE id IN (?,?)", time, immediate.id, later.id);
  const heads = t.mock.method(db, "one");
  assert.equal(store.candidate(host).id, immediate.id);
  db.run("UPDATE jobs SET due=? WHERE id=?", time, timed.id);
  assert.equal(store.candidate(host).id, timed.id);
  db.run("UPDATE jobs SET due=? WHERE id=?", time + 1, timed.id);
  assert.equal(store.candidate(host).id, immediate.id);
  db.run("UPDATE jobs SET due=? WHERE id=?", now - 15 * 60_000, timed.id);
  assert.equal(store.candidate(host).id, timed.id);
  assert.equal(heads.mock.callCount(), 4);
  const [sql, ...args] = heads.mock.calls.at(-1).arguments;
  const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail);
  assert(plan.some(detail => detail.includes("immediate_queue")));
  assert(plan.some(detail => detail.includes("job_queue")));
  assert(!plan.some(detail => detail.includes("TEMP B-TREE")));
  heads.mock.restore();
  assert.equal(store.expire().missed, 0);
  now++;
  assert.equal(store.candidate(host).id, immediate.id);
  const before = store.members(owner).items[0].impact;
  const expired = store.expire();
  assert.equal(expired.missed, 1);
  assert.deepEqual(expired.affected.map(row => ({ ...row })), [{ project: p.id, member: owner.id, state: "queued" }]);
  const after = store.members(owner).items[0].impact;
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.queued, before.queued - 1);
  assert.equal(store.task(owner, timed.id).state, "missed");
  assert.deepEqual(store.expire(), { invitations: 0, missed: 0, affected: [] });
  assert.deepEqual(store.auditPage(owner).items.filter(row => row.action === "missed").map(row => row.target), [timed.id]);
});

test("expiry updates only scheduled work when early planner statistics predate a large history", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  db.db.exec(`INSERT INTO projects(id,device,name,active,revision,approval)
      VALUES('one','Desk','Work',1,1,0),('two','Desk','Review',1,1,1);
    INSERT INTO threads(id,project,title,created,updated)
      SELECT id,id,name,1,1 FROM projects;
    INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
      SELECT 'first','first','sample',id,1,'one',1,'one','',1,'done' FROM members;
    ANALYZE;
    WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<1000)
      INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
      SELECT 'past'||i,'past'||i,'sample',id,1,'one',1,'one','Prior',1,'failed' FROM rows CROSS JOIN members;
    INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state,due)
      SELECT p.id,p.id,'sample',m.id,1,p.id,1,p.id,'Pending',1,iif(p.approval,'approval','queued'),2
      FROM projects p CROSS JOIN members m;`);
  const writes = t.mock.method(db, "run");
  const expired = store.expire();
  assert.equal(expired.missed, 2);
  assert.deepEqual(expired.affected.map(row => row.state).sort(), ["approval", "queued"]);
  const [sql, ...args] = writes.mock.calls.find(call => call.arguments[0].includes("SET state='missed'")).arguments;
  const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
  assert(plan.some(row => row.detail.includes("SEARCH jobs USING INDEX due_jobs")));
  assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE state='failed'").n, 1000);
  assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE state='missed'").n, 2);
  assert.equal(store.expire().missed, 0);
});

test("restart expires overdue work in SQLite and commits exactly one audit entry per missed request", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const due = now + 60_000, missed = [], waiting = [];
  try {
    const store = new TeamStore(db);
    const token = store.login({ key: setup.first.key }).session;
    const owner = store.session(token);
    for (const approval of [false, true]) {
      const p = store.propose(owner, { proof: setup.first.key, version: db.team().version, device: "Clock",
        name: approval ? "Review" : "Scheduled" });
      store.enroll({ projectId: p.id, code: p.code, approval, files: [], grantOwner: true, hostKey: issue("host", setup.first.id) });
      const thread = store.start(owner, p.id, { projectRevision: 1, operationId: randomUUID(), title: "Schedule" });
      const submit = due => store.submit(owner, thread.id, { due, message: "Private", operationId: randomUUID(), projectRevision: 1 });
      for (let i = 0; i < 40; i++) missed.push(submit(due).id);
      waiting.push(submit(due + 1), submit(due + 120_000), submit());
    }
    now = due + 15 * 60_000 + 1;
    // A failure partway through either project must roll back the entire
    // restart, including its login invalidation and all audit entries.
    db.db.exec("CREATE TEMP TRIGGER reject_expiry BEFORE UPDATE OF state ON jobs " +
      "WHEN old.state='approval' AND new.state='missed' BEGIN SELECT RAISE(ABORT,'failed transition'); END");
    assert.throws(() => store.reconcile(), { code: "ERR_SQLITE_ERROR" });
    assert(store.session(token));
    assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE state='missed'").n, 0);
    assert.equal(db.one("SELECT count(*) AS n FROM audit WHERE action='missed'").n, 0);
    db.db.exec("DROP TRIGGER reject_expiry; ANALYZE");
    const reads = t.mock.method(db, "all"), writes = t.mock.method(db, "run");
    store.reconcile();
    assert.equal(reads.mock.calls.filter(call => call.arguments[0].includes("FROM jobs")).length, 0);
    assert.equal(writes.mock.calls.filter(call => call.arguments[0].includes("INSERT INTO audit")).length, 1);
    assert(!store.session(token));
    store.reconcile();
    const audit = db.all("SELECT actor,target,version,request_id FROM audit WHERE action='missed' ORDER BY seq");
    assert.deepEqual(audit.map(row => row.target), missed);
    const version = db.team().version;
    assert(audit.every(row => row.version === version && row.actor === null && row.request_id === null));
  } finally { db.close(); }
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await service(t, setup);
  for (const id of [missed[0], missed.at(-1)]) {
    const task = await f.owner.call("tasks/" + id);
    assert.equal(task.state, "missed");
    assert.equal(task.revision, 2);
  }
  for (const job of waiting) assert.equal((await f.owner.call("tasks/" + job.id)).state, job.state);
  // An HTTP client may read the new state even with no live subscriptions.
  // Cross the exact grace boundary for the first task in each project.
  const expiry = t.mock.method(TeamStore.prototype, "expire");
  now++;
  t.mock.timers.tick(1000);
  assert.deepEqual(expiry.mock.calls[0].result, { invitations: 0, missed: 2, affected: [] });
  for (const [index, job] of waiting.entries()) {
    assert.equal((await f.owner.call("tasks/" + job.id)).state, index % 3 ? job.state : "missed");
  }
  const admin = await f.connect(f.owner.session);
  await admin.watch(null, null, { administration: true });
  now += 120_000;
  t.mock.timers.tick(1000);
  assert.deepEqual(expiry.mock.calls.at(-1).result, { invitations: 0, missed: 2, affected: [] });
  assert.equal((await admin.wait("change")).resource, "workload");
});

test("concurrent backups publish exactly one fully verified copy and never attach existing journals", async t => {
  const f = fixture(t);
  const dir = join(f.root, "copy");
  fs.mkdirSync(dir, { mode: 0o700 });
  const target = join(dir, "team.sqlite");
  const first = backupTeam(f.dir, target), second = backupTeam(f.dir, target);
  assert.equal(fs.existsSync(target), false);
  const attempts = await Promise.allSettled([first, second]);
  assert.equal(attempts.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(attempts.find(x => x.status === "rejected").reason.code, "output_exists");
  assert.deepEqual(fs.readdirSync(dir), ["team.sqlite"]);
  const db = openTeam(dir);
  try {
    assert.equal(db.one("PRAGMA integrity_check").integrity_check, "ok");
    assert.equal(db.team().id, f.first.id);
  } finally { db.close(); }
  const another = join(f.root, "target.sqlite");
  fs.writeFileSync(another + "-wal", "leftover journal", { mode: 0o600 });
  await assert.rejects(backupTeam(f.dir, another), { code: "output_exists" });
  assert.equal(fs.existsSync(another), false);
  assert.equal(fs.readFileSync(another + "-wal", "utf8"), "leftover journal");
});

test("issuing and retiring one team code use the kind and subject index and preserve pending claims", t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const owner = store.session(store.login({ key: profile.first.key }).session);
  const guard = () => ({ version: db.team().version, proof: profile.first.key });
  const writes = t.mock.method(db, "run");
  const invite = store.invite(owner, { name: "Pending", operationId: randomUUID(), proof: profile.first.key });
  const pending = store.join({ name: invite.name, code: invite.code });
  const initial = store.propose(owner, { ...guard(), device: "Desk", name: "Lab" });
  const renewed = store.renewProject(owner, initial.id, { ...guard(), projectRevision: 1 });
  assert.throws(() => store.findRegistration(initial.code), { code: "bad_invite" });
  assert.equal(store.findRegistration(renewed.code).project.id, initial.id);
  store.removeProject(owner, initial.id, { ...guard(), projectRevision: 1 });
  assert.throws(() => store.findRegistration(renewed.code), { code: "bad_invite" });
  const retired = writes.mock.calls.filter(call => call.arguments[0].startsWith("DELETE FROM invitations"));
  assert.equal(retired.length, 4);
  for (const { arguments: [sql, ...args] } of retired) {
    const plan = db.all("EXPLAIN QUERY PLAN " + sql, ...args);
    assert(plan.some(row => /SEARCH invitations .*kind=\? AND subject=\?/.test(row.detail)));
  }
  assert.equal(store.login({ key: pending.key }).member.id, invite.id);
});

test("expired and interrupted first sign-ins never leave a half-activated member or consume a reusable invitation", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const owner = store.session(store.login({ key: setup.first.key }).session);
  const ticket = store.invite(owner, { name: "Pending", operationId: randomUUID(), proof: setup.first.key });
  const input = { name: ticket.name, code: ticket.code };
  const stale = store.join(input);
  db.run("UPDATE member_claims SET expires=1 WHERE member=?", ticket.id);
  assert.throws(() => store.login({ key: stale.key }), { code: "bad_key" });
  store.expire();
  assert.equal(db.one("SELECT count(*) AS n FROM member_claims").n, 0);
  const fresh = store.join(input);
  db.db.exec("CREATE TRIGGER busy BEFORE INSERT ON audit WHEN new.action='login' BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.throws(() => store.login({ key: fresh.key }));
  assert.equal(db.one("SELECT key_hash IS NULL AS empty FROM members WHERE id=?", ticket.id).empty, 1);
  assert.equal(db.one("SELECT count(*) AS n FROM member_claims").n, 1);
  assert.equal(db.one("SELECT count(*) AS n FROM invitations WHERE subject=?", ticket.id).n, 1);
  db.db.exec("DROP TRIGGER busy");
  assert.equal(store.login({ key: fresh.key }).member.id, ticket.id);
  assert.equal(db.one("SELECT count(*) AS n FROM member_claims").n, 0);
  assert.equal(db.one("SELECT count(*) AS n FROM invitations WHERE subject=?", ticket.id).n, 0);
});

for (const feedback of [false, true]) {
  test("schema v4 " + (feedback ? "with" : "without") + " review notes upgrades atomically and restores without granting old usage access", async t => {
    const setup = fixture(t);
    const f = await service(t, setup);
    const project = await f.project("Migrating", true);
    const peer = await f.member("Reviewer");
    await f.owner.edit(peer.member.id, { [project.id]: 35 });
    const review = await f.login(peer.key);
    const thread = await f.owner.start(project.id, { title: "Kept" });
    const job = await f.owner.submit(thread.id, { message: "Before migration" });
    const worker = await f.connect(project.key, true);
    await review.decide(job.id, { action: "approve" });
    await worker.wait("offer");
    worker.send({ type: "claim", taskId: job.id });
    await worker.wait("run");
    worker.send({ type: "result", taskId: job.id, state: "done", text: "Stored answer" });
    assert.equal((await worker.wait("settled")).disposition, "committed");
    const rejected = await f.owner.submit(thread.id, { message: "Try later" });
    const body = {
      action: "reject", operationId: randomUUID(), projectRevision: 1, taskRevision: 1,
      ...(feedback ? { rejectionReason: "Resolve the date" } : {}),
    };
    await review.decide(rejected.id, body);
    const pending = await f.owner.submit(thread.id, { message: "Retained submission" });
    await f.app.close();
    const old = openTeam(setup.dir);
    try { asVersion4(old, feedback); } finally { old.close(); }
    const backup = join(setup.root, "v4.sqlite");
    await backupTeam(setup.dir, backup);
    const inspected = inspectTeamBackup(backup).backup;
    assert.equal(inspected.schema, 4);
    assert.equal(inspected.usage.replies, 1);
    assert.equal(inspected.usage.estimatedUsdMicros, null);
    const source = openTeam(setup.dir, { migrate: false });
    try {
      assert.equal(source.one("PRAGMA user_version").user_version, 4);
      source.db.exec("CREATE INDEX usage_window ON jobs(seq)");
    } finally { source.close(); }
    assert.throws(() => openTeam(setup.dir), /already exists/);
    const rolledBack = openTeam(setup.dir, { migrate: false });
    try {
      assert.equal(rolledBack.one("PRAGMA user_version").user_version, 4);
      assert(!rolledBack.one("SELECT 1 FROM sqlite_master WHERE name='usage_days'"));
      assert.equal(!!rolledBack.one("SELECT 1 FROM pragma_table_info('jobs') WHERE name='rejection_reason'"), feedback);
      assert.equal(!!rolledBack.one("SELECT 1 FROM pragma_table_info('decision_requests') WHERE name='rejection_hash'"), feedback);
      assert.equal(rolledBack.one("SELECT count(*) AS n FROM messages").n, 2);
      rolledBack.db.exec("DROP INDEX usage_window");
    } finally { rolledBack.close(); }
    const g = await service(t, setup);
    const path = "projects/" + project.id;
    assert.deepEqual((await g.owner.history(thread.id)).items.map(item => item.body), ["Before migration", "Stored answer"]);
    const usage = await g.owner.call(path + "/usage");
    assert.equal(usage.items.length, 1);
    assert.equal(usage.items[0].replies, 1);
    assert.equal(usage.items[0].reported, 0);
    assert.equal(usage.items[0].priced, 0);
    assert.equal(usage.items[0].estimatedUsdMicros, null);
    const again = await g.login(peer.key);
    assert.equal((await again.call(path)).project.bits, 35);
    assert.equal((await again.exchange("tasks/" + rejected.id + "/decisions", body)).receipt.replayed, true);
    const history = await g.owner.call(path + "/tasks/history");
    assert.equal(history.items[0].rejectionReason, body.rejectionReason);
    assert.equal((await g.owner.summary(project.id)).pending[0].id, pending.id);
    await g.connect(project.key, true);
    await g.app.close();
    const updated = openTeam(setup.dir);
    try {
      assert.equal(updated.one("PRAGMA user_version").user_version, 5);
      assert.equal(updated.one("SELECT sum(replies) AS n FROM usage_days").n, 1);
      assert.equal(updated.one("PRAGMA integrity_check").integrity_check, "ok");
      assert(!updated.one("PRAGMA foreign_key_check"));
    } finally { updated.close(); }

    const restoredDir = join(setup.root, "restored-v4");
    const first = await restoreTeam(restoredDir, backup, "Owner");
    const restored = await service(t, { ...setup, dir: restoredDir, first });
    await restored.owner.call(path + "/usage?scope=project", undefined, 404);
    const ticket = await restored.owner.call("admin/projects/" + project.id + "/enrollments", {
      ...await restored.owner.guard(), projectRevision: 2,
    });
    await restored.enroll({ projectId: project.id, code: ticket.code, grantOwner: true, approval: true });
    assert.deepEqual((await restored.owner.call(path + "/usage?scope=project")).items, []);
    assert.equal((await restored.owner.history(thread.id)).items.length, 2);
    assert.equal((await restored.owner.summary(project.id)).total, 0);
    await restored.app.close();
    const clean = openTeam(restoredDir);
    try {
      assert.equal(clean.one("PRAGMA user_version").user_version, 5);
      assert.equal(clean.one("SELECT count(*) AS n FROM jobs WHERE rejection_reason IS NOT NULL").n, 0);
    } finally { clean.close(); }
  });
}

test("an offline cleanup keeps authorized history, shared messages, pending work and the original decision receipt through restart", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const gated = await f.project("Review", true);
  const open = await f.project("Studio");
  const review = await f.owner.start(gated.id, { title: "Review" });
  const shared = await f.owner.start(open.id, { title: "Shared" });
  const member = await f.member("Writer");
  const grants = { [gated.id]: 7, [open.id]: 7 };
  await f.owner.edit(member.member.id, grants);
  const first = await f.login(member.key);
  const privateText = "Confidential 💬 ".repeat(900);
  const old = await first.submit(review.id, { message: privateText });
  const { reviewId } = await f.owner.call("tasks/" + old.id + "/prompt?revision=1");
  const operation = {
    action: "reject", operationId: randomUUID(), taskRevision: 1, projectRevision: 1, reviewId, rejectionReason: "Needs work",
  };
  const path = "tasks/" + old.id + "/decisions";
  const receipt = await f.owner.exchange(path, operation);
  const worker = await f.connect(open.key, true);
  const visible = "A shared request";
  const failed = await first.submit(shared.id, { message: visible });
  await worker.wait("offer");
  worker.send({ type: "claim", taskId: failed.id });
  await worker.wait("run");
  worker.send({ type: "result", taskId: failed.id, state: "failed", issue: "worker_failed" });
  await worker.wait("settled");
  await f.owner.edit(member.member.id, { [gated.id]: 0 });
  await f.owner.edit(member.member.id, grants);
  const writer = await f.login(member.key);
  const { id } = await writer.submit(review.id, { message: "Keep in private history" });
  await f.owner.decide(id, { action: "reject", rejectionReason: "Current feedback" });
  const pending = await writer.submit(review.id, { message: "Awaiting a decision" });
  assert.equal((await writer.summary(gated.id)).history, 1);
  await f.app.close();

  const file = join(f.dir, "team.sqlite");
  const contents = fs.readFileSync(file);
  const files = fs.readdirSync(f.dir);
  const all = cleanupTeam(f.dir);
  assert.equal(all.status, "preview");
  assert.equal(all.tasks, 2);
  assert.equal(all.textBytes, Buffer.byteLength(privateText + visible));
  assert.deepEqual(all.states.rejected, { tasks: 1, textBytes: Buffer.byteLength(privateText) });
  assert.deepEqual(all.states.failed, { tasks: 1, textBytes: Buffer.byteLength(visible) });
  assert.deepEqual(fs.readdirSync(f.dir), files);
  assert(contents.equals(fs.readFileSync(file)));
  for (const value of ["Writer", "Confidential", visible, "feedback", reviewId, member.member.id, failed.id, pending.id]) {
    assert(!JSON.stringify(all).includes(value));
  }
  const filter = { states: ["rejected"] };
  const selected = cleanupTeam(f.dir, filter);
  assert.equal(selected.tasks, 1);
  assert.match(selected.confirmation, /^[0-9a-f]{64}$/);
  assert.throws(() => cleanupTeam(f.dir, { ...filter, confirm: all.confirmation }), { code: "stale_cleanup" });
  assert(contents.equals(fs.readFileSync(file)));
  const copy = join(f.root, "prior.sqlite");
  await backupTeam(f.dir, copy);
  const result = cleanupTeam(f.dir, { ...filter, confirm: selected.confirmation });
  assert.equal(result.status, "cleared");
  assert.equal(result.textBytes, selected.textBytes);
  assert.equal(result.confirmation, undefined);
  assert.equal(cleanupTeam(f.dir, filter).confirmation, null);
  assert.throws(() => cleanupTeam(f.dir, { confirm: all.confirmation }), { code: "stale_cleanup" });
  const remaining = cleanupTeam(f.dir);
  assert.equal(remaining.tasks, 1);
  assert.equal(remaining.textBytes, Buffer.byteLength(visible));
  cleanupTeam(f.dir, { confirm: remaining.confirmation });
  assert.equal(cleanupTeam(f.dir).textBytes, 0);
  const db = openTeam(f.dir);
  try {
    assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE prompt=''").n, 2);
    assert.equal(db.one("SELECT count(*) AS n FROM audit WHERE action='clear_private_tasks'").n, 2);
    assert.equal(db.one("SELECT count(*) AS n FROM audit WHERE target=? AND action='reject'", old.id).n, 1);
    assert.equal(db.one("PRAGMA integrity_check").integrity_check, "ok");
    assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  } finally { db.close(); }
  const after = await service(t, setup);
  const current = await after.login(member.key);
  const events = await after.owner.call("admin/audit?labels=clear_private_tasks");
  assert.equal(events.items.length, 2);
  assert(events.items.every(event => event.action === "clear_private_tasks" && event.actor === null &&
    event.target === null && event.relatedMember === null));
  await current.call("admin/audit?labels=clear_private_tasks", undefined, 403);
  assert.deepEqual((await current.history(shared.id)).items.map(row => row.body), [visible]);
  const history = await current.call("projects/" + gated.id + "/tasks/history");
  assert.equal(history.total, 1);
  assert.equal(history.items[0].preview, "Keep in private history");
  assert.equal(history.items[0].rejectionReason, "Current feedback");
  assert.equal((await current.call("tasks/" + pending.id + "/prompt?revision=1")).prompt, "Awaiting a decision");
  const replay = await after.owner.exchange(path, operation);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.receipt.operationId, receipt.receipt.operationId);
  assert.deepEqual(replay.data, receipt.data);
  await after.owner.exchange(path, { ...operation, rejectionReason: "Altered" }, 409);
  const restoredDir = join(f.root, "restore");
  await restoreTeam(restoredDir, copy, "Owner");
  assert.equal(cleanupTeam(restoredDir).tasks, 3);
  assert.throws(() => cleanupTeam(restoredDir, { confirm: all.confirmation }), { code: "stale_cleanup" });
});

test("offline cleanup binds state and exact UTC boundaries, skips uncertain ages and ignores any temporary loss of grants", async t => {
  const f = await service(t);
  const project = await f.project("A");
  const thread = await f.owner.start(project.id, { title: "Keep" });
  const member = f.owner.member.id;
  await f.app.close();
  const cutoff = Date.UTC(2026, 11, 1);
  const db = openTeam(f.dir);
  try {
    db.run("UPDATE projects SET revision=2,host_hash=NULL WHERE id=?", project.id);
    db.run("DELETE FROM grants");
    const seed = (state, revision, updated) => db.run(
      "INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,updated,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      randomUUID(), randomUUID(), "metadata", member, 1, project.id, revision, thread.id, "文字", cutoff - 5000, updated, state);
    for (const state of ["missed", "interrupted", "failed", "rejected"]) {
      seed(state, 1, cutoff - 1);
      seed(state, 1, cutoff);
      seed(state, 1, null);
      seed(state, 2, cutoff - 1);
    }
    for (const state of ["approval", "queued", "running"]) seed(state, 1, cutoff - 1);
  } finally { db.close(); }
  const before = "2026-12-01";
  assert.equal(cleanupTeam(f.dir).tasks, 12);
  assert.equal(cleanupTeam(f.dir, { before }).tasks, 4);
  const states = ["interrupted", "missed"];
  const selected = cleanupTeam(f.dir, { before, states });
  assert.equal(selected.tasks, 2);
  assert.equal(selected.textBytes, 12);
  const confirm = selected.confirmation;
  assert.throws(() => cleanupTeam(f.dir, { before: "2026-12-02", states, confirm }), { code: "stale_cleanup" });
  assert.throws(() => cleanupTeam(f.dir, { states, confirm }), { code: "stale_cleanup" });
  assert.throws(() => cleanupTeam(f.dir, { before, states: ["rejected", "failed"], confirm }), { code: "stale_cleanup" });
  assert.equal(cleanupTeam(f.dir, { states: states.reverse(), before, confirm }).tasks, 2);
  const saved = openTeam(f.dir);
  try {
    assert.equal(saved.one("SELECT count(*) AS n FROM jobs WHERE prompt='' AND project_rev=1 AND updated<?", cutoff).n, 2);
    assert.equal(saved.one("SELECT count(*) AS n FROM jobs WHERE prompt!='' AND project_rev=2").n, 4);
    assert.equal(saved.one("SELECT count(*) AS n FROM jobs WHERE prompt!='' AND state IN ('approval','queued','running')").n, 3);
  } finally { saved.close(); }
});

test("cleanup selects obsolete history before reading task text sizes in sequence order", t => {
  const { DatabaseSync } = require("node:sqlite");
  const { dir, first } = fixture(t);
  const db = openTeam(dir);
  try {
    db.write(() => {
      const project = opaqueId(), thread = opaqueId();
      db.run("INSERT INTO projects(id,device,name,active,revision) VALUES(?,'Device','Name',1,2)", project);
      db.run("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,'Title',1,1)", thread, project);
      db.db.exec("ANALYZE");
      db.run(`WITH RECURSIVE tasks(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM tasks WHERE i<1000)
        INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state,rejection_reason)
        SELECT printf('%032x',i),printf('%032x',i),'sample',?,1,?,CASE WHEN i=1 THEN 2 ELSE 1 END,?,
          CASE WHEN i<3 THEN '原文' ELSE '' END,i,CASE WHEN i<=3 THEN 'rejected' ELSE 'done' END,
          CASE WHEN i=3 THEN 'Note 💬' END FROM tasks`, first.member, project, thread);
    });
  } finally { db.close(); }

  const prepare = DatabaseSync.prototype.prepare;
  let plan;
  const reads = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (sql.includes("j.fingerprint")) plan = prepare.call(this, "EXPLAIN QUERY PLAN " + sql).all('["rejected"]', null, null);
    return prepare.call(this, sql);
  });
  const filter = { states: ["rejected"] };
  const preview = cleanupTeam(dir, filter);
  reads.mock.restore();
  assert.equal(preview.tasks, 2);
  assert.equal(preview.textBytes, Buffer.byteLength("原文Note 💬"));
  assert(plan.some(row => row.detail.includes("history_page")));
  assert(!plan.some(row => /^SCAN [mp]\b/.test(row.detail)));
  assert(!plan.some(row => row.detail.includes("TEMP B-TREE FOR ORDER BY")));
  assert.equal(cleanupTeam(dir, { ...filter, confirm: preview.confirmation }).tasks, 2);
  assert.equal(cleanupTeam(dir).confirmation, null);
});

test("a failed offline cleanup audit rolls back every change and leaves the earlier records usable", async t => {
  const f = await service(t);
  const project = await f.project("Review", true);
  const thread = await f.owner.start(project.id, { title: "Wait" });
  const user = await f.member("Submitter");
  await f.owner.edit(user.member.id, { [project.id]: 3 });
  const author = await f.login(user.key);
  const first = await author.submit(thread.id, { message: "One" });
  const last = await author.submit(thread.id, { message: "Two" });
  for (const item of [first, last]) await f.owner.decide(item.id, { action: "reject" });
  await f.owner.call("admin/members/" + user.member.id + "/invitations", await f.owner.guard(user.member.id));
  await f.app.close();
  const original = cleanupTeam(f.dir);
  const db = openTeam(f.dir);
  try {
    db.run("UPDATE jobs SET prompt='New' WHERE id=?", last.id);
    db.db.exec("CREATE TRIGGER deny_cleanup BEFORE INSERT ON audit WHEN new.action='clear_private_tasks' " +
      "BEGIN SELECT RAISE(ABORT,'storage unavailable'); END");
  } finally { db.close(); }
  const preview = cleanupTeam(f.dir);
  assert.equal(preview.tasks, 2);
  assert.equal(preview.textBytes, original.textBytes);
  assert.throws(() => cleanupTeam(f.dir, { confirm: original.confirmation }), { code: "stale_cleanup" });
  assert.throws(() => cleanupTeam(f.dir, { confirm: preview.confirmation }), /storage unavailable/);
  const after = openTeam(f.dir);
  try {
    assert.equal(after.one("SELECT count(*) AS n FROM jobs WHERE prompt!=''").n, 2);
    assert.equal(after.one("SELECT count(*) AS n FROM audit WHERE action='clear_private_tasks'").n, 0);
    after.db.exec("DROP TRIGGER deny_cleanup");
  } finally { after.close(); }
  const current = cleanupTeam(f.dir);
  assert.equal(cleanupTeam(f.dir, { confirm: current.confirmation }).tasks, 2);
});
