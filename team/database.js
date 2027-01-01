"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const { isAsyncFunction, isPromise } = require("node:util/types");
const { snapshotFile, openSnapshot, verifySnapshot } = require("./snapshot");
const { privateDir, outsideWeb, syncFolder } = require("./private-paths");
const { check, TeamError, text, identity, issue, digest, opaqueId } = require("./access");
const { limits, required, searchKey, taskIssues } = require("./protocol/models.mjs");

/** @typedef {import("node:sqlite").SQLInputValue} SqlValue */
/** @typedef {(key: string) => void} SaveKey */
const SCHEMA_VERSION = 5;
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

// A queue length alone is an unsafe precondition for administrative actions.
// If task A finishes and B starts between screens the counts may be identical.
// Track the identities affected by each transition, including the reviewer.
const version4 = `
  ALTER TABLE members ADD COLUMN work_revision INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE member_claims(
    member TEXT PRIMARY KEY REFERENCES members(id), member_rev INTEGER NOT NULL,
    invite TEXT NOT NULL UNIQUE REFERENCES invitations(hash) ON DELETE CASCADE,
    key_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX claim_expiry ON member_claims(expires);
  ALTER TABLE logins ADD COLUMN public_id TEXT;
  ALTER TABLE logins ADD COLUMN platform TEXT NOT NULL DEFAULT 'other';
  UPDATE logins SET public_id=lower(hex(randomblob(16)));
  CREATE UNIQUE INDEX login_identity ON logins(public_id);
  ALTER TABLE projects ADD COLUMN owner TEXT REFERENCES members(id);
  ALTER TABLE audit ADD COLUMN request_id TEXT;
  ALTER TABLE audit ADD COLUMN related_member TEXT REFERENCES members(id);
  ALTER TABLE jobs ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE jobs ADD COLUMN updated INTEGER;
  ALTER TABLE jobs ADD COLUMN issue TEXT CHECK(issue IN (${taskIssues.map(issue => "'" + issue + "'").join(",")}));
  ALTER TABLE jobs ADD COLUMN review_id TEXT;
  UPDATE jobs SET review_id=lower(hex(randomblob(16)))
    WHERE state='approval' AND length(CAST(prompt AS BLOB))>${limits.taskPreviewBytes};
  ALTER TABLE decision_requests ADD COLUMN task_rev INTEGER CHECK(task_rev>0);
  CREATE TABLE deletion_requests(
    member TEXT NOT NULL REFERENCES members(id), request TEXT NOT NULL, member_rev INTEGER NOT NULL,
    project_rev INTEGER NOT NULL, thread TEXT NOT NULL UNIQUE REFERENCES threads(id),
    PRIMARY KEY(member, request)
  ) STRICT;
  CREATE INDEX member_page ON members(created,id);
  CREATE INDEX active_administrators ON members(id) WHERE role='admin' AND active=1 AND key_hash IS NOT NULL;
  CREATE INDEX immediate_queue ON jobs(project,created,seq) WHERE state='queued' AND due IS NULL;
  CREATE INDEX login_order ON logins(member);
  CREATE INDEX project_grants ON grants(project,member);
  CREATE INDEX project_owners ON projects(owner) WHERE owner IS NOT NULL;
  CREATE INDEX audit_requests ON audit(request_id) WHERE request_id IS NOT NULL;
  CREATE INDEX audit_targets ON audit(target) WHERE target IS NOT NULL;
  CREATE TRIGGER task_revision AFTER UPDATE OF state ON jobs WHEN old.state!=new.state
  BEGIN
    UPDATE jobs SET revision=old.revision+1,updated=max(coalesce(old.updated,old.created),
      coalesce(new.dispatched,new.created),CAST(round(unixepoch('subsec')*1000) AS INTEGER)) WHERE seq=new.seq;
  END;
  CREATE TRIGGER work_added AFTER INSERT ON jobs WHEN new.state IN ('queued','approval','running')
  BEGIN
    UPDATE members SET work_revision=work_revision+1 WHERE id IN (new.member,new.approver);
  END;
  CREATE TRIGGER work_changed AFTER UPDATE OF state,approver ON jobs
  WHEN (old.state!=new.state OR old.approver IS NOT new.approver)
    AND (old.state IN ('queued','approval','running') OR new.state IN ('queued','approval','running'))
  BEGIN
    UPDATE members SET work_revision=work_revision+1 WHERE id IN (old.member,old.approver,new.approver);
  END;
  PRAGMA user_version=4;
`;

// A few development v4 databases already have review feedback. Do not
// replace it. The remaining migration and the schema marker commit together.
/** @param {TeamDatabase} db */
function upgradeToFive(db) {
  if (!db.one("SELECT 1 FROM pragma_table_info('jobs') WHERE name='rejection_reason'")) {
    db.db.exec("ALTER TABLE jobs ADD COLUMN rejection_reason TEXT");
  }
  if (!db.one("SELECT 1 FROM pragma_table_info('decision_requests') WHERE name='rejection_hash'")) {
    db.db.exec("ALTER TABLE decision_requests ADD COLUMN rejection_hash TEXT");
  }
  db.db.exec(`
    CREATE INDEX IF NOT EXISTS review_grants ON grants(project,member) WHERE (bits&${required.approve})=${required.approve};
    CREATE INDEX IF NOT EXISTS approval_counts ON jobs(project,project_rev,member) WHERE state='approval';
    CREATE TABLE usage_days(
      project TEXT NOT NULL REFERENCES projects(id), project_rev INTEGER NOT NULL,
      member TEXT NOT NULL REFERENCES members(id), member_rev INTEGER NOT NULL,
      day INTEGER NOT NULL CHECK(day%86400000=0),
      replies INTEGER NOT NULL CHECK(replies>0),
      reported INTEGER NOT NULL DEFAULT 0 CHECK(reported BETWEEN 0 AND replies),
      priced INTEGER NOT NULL DEFAULT 0 CHECK(priced BETWEEN 0 AND reported),
      input INTEGER NOT NULL DEFAULT 0 CHECK(input>=0),
      output INTEGER NOT NULL DEFAULT 0 CHECK(output>=0),
      cache_read INTEGER NOT NULL DEFAULT 0 CHECK(cache_read>=0),
      cache_write INTEGER NOT NULL DEFAULT 0 CHECK(cache_write>=0),
      estimated_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK(estimated_usd_micros>=0),
      PRIMARY KEY(project,project_rev,member,member_rev,day)
    ) STRICT, WITHOUT ROWID;
    -- Earlier replies have a completion timestamp but no provider report.
    -- Read no body and invent neither a price nor a token count.
    INSERT INTO usage_days(project,project_rev,member,member_rev,day,replies)
      SELECT j.project,j.project_rev,j.member,j.member_rev,m.created-(m.created%86400000) AS day,count(*)
      FROM jobs j JOIN messages m ON m.job=j.id AND m.role='assistant' WHERE j.state='done'
      GROUP BY j.project,j.project_rev,j.member,j.member_rev,day;
    CREATE INDEX usage_window ON usage_days(project,project_rev,day);
    PRAGMA user_version=${SCHEMA_VERSION};
  `);
}

// Only initialization and restore may create a missing data directory.
/** @param {string} dir @param {{create?: boolean}} [options] */
function databaseFile(dir, { create = false } = {}) {
  return path.join(privateDir(dir, { create }), "team.sqlite");
}

class TeamDatabase {
  /** @param {string} filename */
  constructor(filename) {
    this.db = new DatabaseSync(filename, { allowExtension: false });
    try {
      this.db.function("team_lower", { deterministic: true, directOnly: true },
        value => typeof value === "string" ? searchKey(value) : null);
      this.db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;");
    } catch (error) {
      // A failed constructor has no instance for its caller to close.
      this.db.close();
      throw error;
    }
    /** @type {Map<string, import("node:sqlite").StatementSync>} */
    this.statements = new Map();
    /** @type {string | null} */
    this.requestId = null;
  }
  // WAL mode persists in the database header. Set it only after identifying
  // the team and validating the schema, or when creating a fresh database.
  /** @template T
   * @param {() => T & (T extends PromiseLike<unknown> ? never : unknown)} [prepare] */
  prepareWriter(prepare) {
    if (prepare) check(!isAsyncFunction(prepare), "async_transaction");
    const journal = this.db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (journal !== "wal") {
      check(this.db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode === "wal", "unavailable", 503);
    }
    try {
      prepare?.();
    } catch (error) {
      // SQLite does not roll back a journal switch with the schema. A
      // failed startup should leave an existing DELETE-mode copy usable
      // with its original storage settings, even after a successful bind.
      if (journal === "delete") {
        try {
          check(this.db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode === "delete", "unavailable", 503);
        } catch (reset) {
          throw new AggregateError([error, reset], "Team startup and journal restoration failed", { cause: error });
        }
      }
      throw error;
    }
  }

  // The hot path rechecks live grants, credentials and jobs. Cache compiled
  // SQL only. Rows and authority are deliberately never cached here.
  /**
   * Array projections use a separate cache entry. Changing the return
   * mode of a shared statement would affect the next object query.
   * @param {string} sql
   * @param {readonly string[]} [columns]
   */
  statement(sql, columns) {
    const key = columns ? JSON.stringify(columns) + "\0" + sql : sql;
    let statement = this.statements.get(key);
    if (!statement) {
      if (this.statements.size >= 128) {
        const oldest = this.statements.keys().next();
        if (!oldest.done) this.statements.delete(oldest.value);
      }
      statement = this.db.prepare(sql);
      if (columns && typeof statement.setReturnArrays === "function" && typeof statement.columns === "function") {
        const actual = statement.columns();
        check(actual.length === columns.length && actual.every((column, i) => column.name === columns[i]),
          "unavailable", 503);
        statement.setReturnArrays(true);
      }
      this.statements.set(key, statement);
    }
    return statement;
  }
  /** @param {string} sql @param {...SqlValue} args */
  one(sql, ...args) { return this.statement(sql).get(...args); }
  /** @param {string} sql @param {...SqlValue} args */
  all(sql, ...args) { return this.statement(sql).all(...args); }
  /**
   * @param {readonly string[]} columns
   * @param {string} sql
   * @param {...SqlValue} args
   * @returns {(import("node:sqlite").SQLOutputValue[] | import("./rows").Row)[]}
   */
  projected(columns, sql, ...args) {
    return this.statement(sql, columns).all(...args);
  }
  /** @param {string} sql @param {...SqlValue} args */
  iterate(sql, ...args) { return this.statement(sql).iterate(...args); }
  /** @param {string} sql @param {...SqlValue} args */
  run(sql, ...args) { return this.statement(sql).run(...args); }
  /**
   * The writer owns a synchronous transaction. It cannot safely stay open
   * while another request runs on the same connection.
   * @template T
   * @param {() => T & (T extends PromiseLike<unknown> ? never : unknown)} fn
   * @returns {T}
   */
  write(fn) {
    check(!isAsyncFunction(fn), "async_transaction");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      if (result && (typeof result === "object" || typeof result === "function") &&
          "then" in result && typeof result.then === "function") {
        // Report a single transaction failure even if a returned promise
        // rejects later. No callback is allowed to commit deferred work.
        if (isPromise(result)) void result.catch(() => {});
        throw new TeamError("async_transaction");
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* failed transaction already rolled back */ }
      throw error;
    }
  }
  team() {
    const row = this.one("SELECT id,name,version FROM team WHERE singleton=1");
    if (typeof row?.id !== "string" || typeof row.name !== "string" || typeof row.version !== "number") {
      throw new TeamError("unsupported_database");
    }
    return { id: row.id, name: row.name, version: row.version };
  }
  schemaVersion() {
    const version = this.one("PRAGMA main.user_version")?.user_version;
    if (typeof version !== "number" || version < 1 || version > SCHEMA_VERSION) throw new TeamError("unsupported_database");
    return version;
  }

  // Always re-read the marker inside the write transaction. Startup and
  // offline upgrade must run exactly the same sequence of migrations.
  migrateSchema() {
    check(this.db.isTransaction, "transaction_required");
    const current = this.schemaVersion();
    if (current === SCHEMA_VERSION) return;
    if (current === 1) this.db.exec(version2);
    if (this.schemaVersion() === 2) this.db.exec(version3);
    if (this.schemaVersion() === 3) this.db.exec(version4);
    if (this.schemaVersion() === 4) upgradeToFive(this);
    check(this.schemaVersion() === SCHEMA_VERSION, "unsupported_database");
  }
  // Only the synchronous request transaction owns this identifier. No
  // browser-supplied ID, key, proof, prompt or body enters the audit trail.
  /** @template T @param {string} requestId @param {() => T} fn @returns {T} */
  withinRequest(requestId, fn) {
    const previous = this.requestId;
    this.requestId = requestId;
    try { return fn(); } finally { this.requestId = previous; }
  }
  /**
   * @param {string | null} actor
   * @param {string} action
   * @param {string | null} [target]
   * @param {string | null} [relatedMember]
   */
  audit(actor, action, target = null, relatedMember = null) {
    this.run(`INSERT INTO audit(created,actor,action,target,version,request_id,related_member)
      VALUES(?,?,?,?,(SELECT version FROM team),?,?)`, Date.now(), actor, action, target, this.requestId ?? null, relatedMember);
  }
  close() { this.statements.clear(); this.db.close(); }
}

/** @param {string} target @param {string} code */
function unused(target, code) {
  // Never attach an orphaned SQLite journal to a newly published database.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    check(!fs.lstatSync(target + suffix, { throwIfNoEntry: false }), code);
  }
}

// A private file is complete and closed before the destination name can
// become visible. A hard link is exclusive even if two publishers race.
/** @param {string} file @param {string} target @param {string} code */
function publish(file, target, code) {
  const fd = fs.openSync(file, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  unused(target, code);
  try { fs.linkSync(file, target); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new TeamError(code);
    throw error;
  }
  fs.unlinkSync(file);
  syncFolder(path.dirname(target));
}

/** @param {DatabaseSync} db @param {"main" | "later"} [schemaName] */
function verifyDatabase(db, schemaName = "main") {
  const prefix = schemaName === "later" ? "later." : "main.";
  check(db.prepare("PRAGMA " + prefix + "integrity_check").get()?.integrity_check === "ok" &&
    !db.prepare("PRAGMA " + prefix + "foreign_key_check").get(), "unsafe_database");
}

/** @param {string} dir @param {string} name @param {string} adminName @param {SaveKey} [saveKey] */
function createTeam(dir, name, adminName, saveKey) {
  const target = databaseFile(dir, { create: true });
  unused(target, "already_initialized");
  const teamId = opaqueId(), member = opaqueId(), key = issue("member", teamId);
  const owner = text(adminName), title = text(name);
  const stage = fs.mkdtempSync(path.join(path.dirname(target), ".initialize-"));
  try {
    const file = databaseFile(stage);
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    const db = new TeamDatabase(file);
    try {
      db.prepareWriter();
      db.write(() => {
        db.db.exec(schema + version2 + version3 + version4);
        upgradeToFive(db);
        db.run("INSERT INTO team VALUES(1,?,?,1)", teamId, title);
        db.run("INSERT INTO members(id,name,login,role,active,revision,key_hash,created) VALUES(?,?,?,'admin',1,1,?,?)",
          member, owner, identity(owner), digest(key), Date.now());
        db.audit(null, "initialize", member);
      });
      db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    saveKey?.(key);
    publish(file, target, "already_initialized");
    return { id: teamId, member, key };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// Backup, offline maintenance and server preflight open the original
// schema and journal mode. A server enables WAL once it owns the port.
/** @param {string} dir @param {{migrate?: boolean}} [options] */
function openTeam(dir, { migrate = true } = {}) {
  const file = databaseFile(dir);
  check(fs.existsSync(file), "not_initialized");
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && (process.platform === "win32" || (stat.uid === process.getuid?.() && !(stat.mode & 0o077))), "unsafe_database");
  const db = new TeamDatabase(file);
  try {
    const current = db.schemaVersion();
    db.team();
    if (migrate) {
      db.prepareWriter(() => {
        if (current < SCHEMA_VERSION) db.write(() => db.migrateSchema());
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** @param {string} dir @param {string} dest */
async function backupTeam(dir, dest) {
  const parent = outsideWeb(fs.realpathSync(path.dirname(dest)));
  const target = path.join(parent, path.basename(dest));
  // A clean shutdown removes auxiliary files. A backup published under
  // one of those temporary names could disappear on the next startup.
  if (/^team\.sqlite-(?:wal|shm|journal)$/i.test(path.basename(target))) {
    const sourceDir = fs.realpathSync(dir);
    check(path.relative(sourceDir, parent) !== "", "reserved_backup_name");
  }
  unused(target, "output_exists");
  const stage = fs.mkdtempSync(path.join(parent, ".team-backup-"));
  try {
    const file = databaseFile(stage);
    fs.closeSync(fs.openSync(file, "wx", 0o600));
    const source = openTeam(dir, { migrate: false });
    try { await backup(source.db, file); } finally { source.close(); }
    const copy = new DatabaseSync(file, { readOnly: true, allowExtension: false });
    try {
      copy.exec("PRAGMA trusted_schema=OFF");
      verifyDatabase(copy);
    } finally { copy.close(); }
    publish(file, target, "output_exists");
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

// Restore into a private staging directory. The destination only becomes a
// runnable database after every previous credential and grant is invalidated.
/** @param {string} dir @param {string} src @param {string} adminName @param {SaveKey} [saveKey] */
async function restoreTeam(dir, src, adminName, saveKey) {
  const target = databaseFile(dir, { create: true });
  const parent = path.dirname(target);
  unused(target, "already_initialized");
  const snapshot = snapshotFile(src);
  const stage = fs.mkdtempSync(path.join(parent, ".restore-"));
  try {
    const file = databaseFile(stage);
    const source = openSnapshot(snapshot);
    try {
      fs.closeSync(fs.openSync(file, "wx", 0o600));
      await backup(source, file);
    } finally { source.close(); }
    verifySnapshot(snapshot);
    const db = openTeam(stage);
    const id = opaqueId(), key = issue("member", id);
    try {
      verifyDatabase(db.db);
      db.write(() => {
        const owner = db.one("SELECT id FROM members WHERE login=? AND role='admin' AND active=1 AND key_hash IS NOT NULL", identity(adminName));
        if (typeof owner?.id !== "string") throw new TeamError("missing", 404);
        db.run("UPDATE team SET id=?, version=version+1", id);
        db.run("DELETE FROM thread_requests");
        db.run("DELETE FROM decision_requests");
        db.run("DELETE FROM deletion_requests");
        db.run("DELETE FROM logins");
        db.run("DELETE FROM invitations");
        db.run("DELETE FROM grants");
        db.run("DELETE FROM files");
        db.run("UPDATE projects SET host_hash=NULL, owner=NULL, revision=revision+1");
        db.run("UPDATE members SET active=0, role='member', key_hash=NULL, revision=revision+1");
        db.run("UPDATE members SET active=1,role='admin',key_hash=? WHERE id=?", digest(key), owner.id);
        db.run("UPDATE jobs SET state='blocked',prompt='',review_id=NULL WHERE state IN ('running','approval','queued')");
        db.run("UPDATE jobs SET rejection_reason=NULL WHERE rejection_reason IS NOT NULL");
        db.audit(null, "restore", owner.id);
      });
      verifyDatabase(db.db);
      db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    saveKey?.(key);
    publish(file, target, "already_initialized");
    return { id, key };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

module.exports = { SCHEMA_VERSION, verifyDatabase, createTeam, openTeam, backupTeam, privateDir, databaseFile, outsideWeb, restoreTeam, syncFolder };
