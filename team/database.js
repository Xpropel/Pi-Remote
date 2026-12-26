"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const { check, text, identity, issue, digest, opaqueId } = require("./access");

const schema = `
  CREATE TABLE team(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL, version INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE members(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, login TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK(role IN ('admin','member')), active INTEGER NOT NULL CHECK(active IN (0,1)),
    revision INTEGER NOT NULL, key_hash TEXT UNIQUE, created INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE logins(
    hash TEXT PRIMARY KEY, member TEXT NOT NULL REFERENCES members(id),
    revision INTEGER NOT NULL, created INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX by_member ON logins(member, created);
  CREATE TABLE projects(
    id TEXT PRIMARY KEY, device TEXT NOT NULL, name TEXT NOT NULL, active INTEGER NOT NULL,
    revision INTEGER NOT NULL, host_hash TEXT UNIQUE, approval INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX active_names ON projects(device,name) WHERE active=1;
  CREATE TABLE grants(
    member TEXT NOT NULL REFERENCES members(id), project TEXT NOT NULL REFERENCES projects(id),
    bits INTEGER NOT NULL CHECK(bits BETWEEN 1 AND 127), PRIMARY KEY(member,project)
  ) STRICT;
  CREATE TABLE invitations(
    hash TEXT PRIMARY KEY, subject TEXT NOT NULL, issuer TEXT NOT NULL REFERENCES members(id),
    kind TEXT NOT NULL, expires INTEGER NOT NULL, UNIQUE(kind,subject)
  ) STRICT;
  CREATE TABLE files(
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
    content TEXT NOT NULL, UNIQUE(project,name)
  ) STRICT;
  CREATE TABLE threads(
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, deleted INTEGER
  ) STRICT;
  CREATE INDEX project_threads ON threads(project,deleted,updated);
  CREATE TABLE jobs(
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, request TEXT NOT NULL, fingerprint TEXT NOT NULL,
    member TEXT NOT NULL REFERENCES members(id), member_rev INTEGER NOT NULL,
    project TEXT NOT NULL REFERENCES projects(id), project_rev INTEGER NOT NULL,
    thread TEXT NOT NULL REFERENCES threads(id), prompt TEXT NOT NULL, due INTEGER, created INTEGER NOT NULL,
    state TEXT NOT NULL, approver TEXT REFERENCES members(id), approver_rev INTEGER, dispatched INTEGER,
    UNIQUE(member,request)
  ) STRICT;
  CREATE INDEX job_queue ON jobs(project,state,due,seq);
  CREATE INDEX member_queue ON jobs(member,state);
  CREATE INDEX reviewer_queue ON jobs(approver,state) WHERE approver IS NOT NULL;
  CREATE INDEX due_jobs ON jobs(due) WHERE due IS NOT NULL AND state IN ('queued','approval');
  CREATE INDEX thread_queue ON jobs(thread,state);
  CREATE TABLE messages(
    seq INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads(id),
    job TEXT NOT NULL REFERENCES jobs(id), role TEXT NOT NULL, author TEXT NOT NULL,
    body TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(job,role)
  ) STRICT;
  CREATE INDEX thread_messages ON messages(thread,seq);
  CREATE TABLE audit(
    seq INTEGER PRIMARY KEY, created INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, target TEXT, version INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version=1;
`;

// Kept separate so new teams and a v1 upgrade use the very same DDL.
// DDL, the supporting indexes and user_version commit as a unit.
const version2 = `
  CREATE TABLE thread_requests(
    member TEXT NOT NULL REFERENCES members(id), request TEXT NOT NULL, member_rev INTEGER NOT NULL,
    project_rev INTEGER NOT NULL, thread TEXT NOT NULL UNIQUE REFERENCES threads(id),
    PRIMARY KEY(member, request)
  ) STRICT;
  ALTER TABLE messages ADD COLUMN stop_reason TEXT CHECK(stop_reason='length');
  CREATE INDEX approval_page ON jobs(project,project_rev,seq) WHERE state='approval';
  CREATE INDEX history_page ON jobs(project,member,member_rev,project_rev,seq)
    WHERE state IN ('interrupted','failed','rejected','missed');
  PRAGMA user_version=2;
`;

const version3 = `
  CREATE TABLE decision_requests(
    member TEXT NOT NULL REFERENCES members(id), request TEXT NOT NULL,
    member_rev INTEGER NOT NULL, job TEXT NOT NULL REFERENCES jobs(id),
    action TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(member, request)
  ) STRICT;
  CREATE INDEX session_page ON threads(project,updated,id) WHERE deleted IS NULL;
  CREATE INDEX active_page ON jobs(project,member,member_rev,project_rev,seq)
    WHERE state IN ('queued','approval','running');
  PRAGMA user_version=3;
`;

function privateDir(folder) {
  const absolute = path.resolve(folder);
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(absolute);
  check(stat.isDirectory() && !stat.isSymbolicLink(), "unsafe_directory");
  if (process.platform !== "win32") {
    check(stat.uid === process.getuid() && !(stat.mode & 0o077), "private_directory_required");
  }
  return outsideWeb(fs.realpathSync(absolute));
}

function outsideWeb(root) {
  const web = path.resolve(__dirname, "../web");
  const served = fs.existsSync(web) ? fs.realpathSync(web) : web;
  const lhs = process.platform === "win32" ? root.toLowerCase() : root;
  const rhs = process.platform === "win32" ? served.toLowerCase() : served;
  check(lhs !== rhs && !lhs.startsWith(rhs + path.sep), "unsafe_directory");
  return root;
}

function databaseFile(dir) {
  return path.join(privateDir(dir), "team.sqlite");
}

class TeamDatabase {
  constructor(filename) {
    this.db = new DatabaseSync(filename, { allowExtension: false });
    this.db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
  }
  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  iterate(sql, ...args) { return this.db.prepare(sql).iterate(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  write(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* failed transaction already rolled back */ }
      throw error;
    }
  }
  team() { return this.one("SELECT id,name,version FROM team WHERE singleton=1"); }
  audit(actor, action, target = null) {
    this.run("INSERT INTO audit(created,actor,action,target,version) VALUES(?,?,?,?,(SELECT version FROM team))", Date.now(), actor, action, target);
  }
  auditPage(before) {
    return this.all(`SELECT a.seq,a.created,a.action,a.target,a.version,m.name AS actor
      FROM audit a LEFT JOIN members m ON a.actor=m.id WHERE a.seq<? ORDER BY a.seq DESC LIMIT 50`, before);
  }
  close() { this.db.close(); }
}

function createTeam(dir, name, adminName) {
  const file = databaseFile(dir);
  check(!fs.existsSync(file), "already_initialized");
  const teamId = opaqueId(), member = opaqueId(), key = issue("member", teamId);
  const owner = text(adminName), title = text(name);
  fs.closeSync(fs.openSync(file, "wx", 0o600));
  const db = new TeamDatabase(file);
  try {
    db.write(() => {
      db.db.exec(schema + version2 + version3);
      db.run("INSERT INTO team VALUES(1,?,?,1)", teamId, title);
      db.run("INSERT INTO members VALUES(?,?,?,'admin',1,1,?,?)", member, owner, identity(owner), digest(key), Date.now());
      db.audit(null, "initialize", member);
    });
    return { id: teamId, member, key };
  } finally { db.close(); }
}

function openTeam(dir, { migrate = true } = {}) {
  const file = databaseFile(dir);
  check(fs.existsSync(file), "not_initialized");
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && (process.platform === "win32" || (stat.uid === process.getuid() && !(stat.mode & 0o077))), "unsafe_database");
  const db = new TeamDatabase(file);
  try {
    const version = () => db.one("PRAGMA user_version").user_version;
    check([1, 2, 3].includes(version()) && db.team(), "unsupported_database");
    if (migrate && version() < 3) db.write(() => {
      if (version() === 1) db.db.exec(version2);
      if (version() === 2) db.db.exec(version3);
      check(version() === 3, "unsupported_database");
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function backupTeam(dir, dest) {
  outsideWeb(fs.realpathSync(path.dirname(dest)));
  const db = openTeam(dir, { migrate: false });
  try {
    check(!fs.existsSync(dest), "output_exists");
    fs.closeSync(fs.openSync(dest, "wx", 0o600));
    try { await backup(db.db, dest); }
    catch (err) { fs.unlinkSync(dest); throw err; }
  } finally { db.close(); }
}


// Restore into a private staging directory. The destination only becomes a
// runnable database after every previous credential and grant is invalidated.
async function restoreTeam(dir, src, adminName) {
  const target = databaseFile(dir);
  const parent = path.dirname(target);
  check(!fs.existsSync(target), "already_initialized");
  const stat = fs.lstatSync(src);
  check(stat.isFile() && stat.nlink === 1 && (process.platform === "win32" || (stat.uid === process.getuid() && !(stat.mode & 0o077))), "unsafe_database");
  const stage = fs.mkdtempSync(path.join(parent, ".restore-"));
  try {
    const file = databaseFile(stage);
    const source = new DatabaseSync(src, { readOnly: true, allowExtension: false });
    try {
      fs.closeSync(fs.openSync(file, "wx", 0o600));
      await backup(source, file);
    } finally { source.close(); }
    const db = openTeam(stage);
    const id = opaqueId(), key = issue("member", id);
    try {
      check(db.one("PRAGMA integrity_check").integrity_check === "ok" && !db.one("PRAGMA foreign_key_check"), "unsafe_database");
      db.write(() => {
        const owner = db.one("SELECT id FROM members WHERE login=? AND role='admin' AND active=1 AND key_hash IS NOT NULL", identity(adminName));
        check(owner, "missing", 404);
        db.run("UPDATE team SET id=?, version=version+1", id);
        db.run("DELETE FROM thread_requests");
        db.run("DELETE FROM decision_requests");
        db.run("DELETE FROM logins");
        db.run("DELETE FROM invitations");
        db.run("DELETE FROM grants");
        db.run("DELETE FROM files");
        db.run("UPDATE projects SET host_hash=NULL, revision=revision+1");
        db.run("UPDATE members SET active=0, role='member', key_hash=NULL, revision=revision+1");
        db.run("UPDATE members SET active=1,role='admin',key_hash=? WHERE id=?", digest(key), owner.id);
        db.run("UPDATE jobs SET state='blocked',prompt='' WHERE state IN ('running','approval','queued')");
        db.audit(null, "restore", owner.id);
      });
      db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    fs.linkSync(file, target);
    return { id, key };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

module.exports = { createTeam, openTeam, backupTeam, privateDir, databaseFile, outsideWeb, restoreTeam };
