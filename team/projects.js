"use strict";
const { Membership, projectInfo } = require("./members");
const { check, exact, requestId, text, identity, checkedMask, opaqueId, digest, issue, secretHash } = require("./access");

const FILE_LIMIT = 96 * 1024;
const TOTAL_LIMIT = 384 * 1024;

function sharedFiles(files) {
  check(Array.isArray(files) && files.length <= 16, "file_limit");
  let bytes = 0;
  const names = new Set();
  return files.map(f => {
    exact(f, ["name","content"]);
    const name = text(f.name, 150);
    check(!/[\\/]/.test(name) && !name.startsWith(".") && !names.has(name), "file_name");
    names.add(name);
    check(typeof f.content === "string" && !f.content.includes("\0"), "file_type");
    const size = Buffer.byteLength(f.content);
    bytes += size;
    check(size <= FILE_LIMIT && bytes <= TOTAL_LIMIT, "file_limit");
    return { name, content: f.content };
  });
}

class Projects extends Membership {
  propose(actor, body) {
    exact(body, ["version","proof","device","name"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const device = text(body.device), name = text(body.name);
      const previous = this.db.one("SELECT * FROM projects WHERE device=? AND name=? AND active=1", device, name);
      check(!previous?.active, "duplicate_project", 409);
      const id = opaqueId();
      // A re-enrolled workspace always gets a new opaque identity.
      this.db.run("INSERT INTO projects(id,device,name,active,revision) VALUES(?,?,?,1,1)", id, device, name);
      this.bump();
      this.db.audit(actor.id, "register_project", id);
      return { id, name, device, ...this.issueCode(actor.id, id, "enrollment") };
    });
  }
  renewProject(actor, id, body) {
    exact(body, ["version","proof"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const p = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NULL", id);
      check(p, "missing", 404);
      this.bump();
      this.db.audit(actor.id, "renew_registration", id);
      return { id, name: p.name, device: p.device, ...this.issueCode(actor.id, id, "enrollment") };
    });
  }
  resetHost(actor, id, body) {
    exact(body, ["version", "proof", "revision"]);
    return this.db.write(() => {
      this.guard(actor, body);
      // A replacement machine can read prior conversations. Require fresh
      // administrator proof even on servers with optional proof elsewhere.
      this.verify(actor, body.proof);
      const p = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NOT NULL", id);
      check(p, "missing", 404);
      check(body.revision === p.revision, "conflict", 409);
      this.unbind(id, false);
      this.bump();
      this.db.audit(actor.id, "reset_host", id);
      return { id, name: p.name, device: p.device, ...this.issueCode(actor.id, id, "enrollment") };
    });
  }
  unbind(id, revoke) {
    check(this.db.run("UPDATE projects SET host_hash=NULL,active=?,revision=revision+1 WHERE id=? AND active=1",
      revoke ? 0 : 1, id).changes, "missing", 404);
    this.db.run("DELETE FROM invitations WHERE subject=?", id);
    this.db.run("DELETE FROM grants WHERE project=?", id);
    this.db.run("DELETE FROM files WHERE project=?", id);
    this.db.run(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'interrupted' ELSE 'blocked' END,prompt=''
      WHERE project=? AND state IN ('queued','approval','running')`, id);
  }
  removeProject(actor, id, body) {
    exact(body, ["version","proof"]);
    return this.db.write(() => {
      this.guard(actor, body);
      this.unbind(id, true);
      this.bump();
      this.db.audit(actor.id, "revoke_project", id);
      return {};
    });
  }
  findRegistration(code) {
    const hash = secretHash("enrollment", this.id, code);
    const p = hash && this.db.one(`SELECT p.*, m.name AS operator FROM invitations i JOIN projects p ON i.subject=p.id
      JOIN members m ON m.id=i.issuer WHERE i.hash=? AND i.kind='enrollment' AND i.expires>?
      AND p.active=1 AND p.host_hash IS NULL AND m.active=1 AND m.role='admin' AND m.key_hash IS NOT NULL`, hash, Date.now());
    check(p, "bad_invite", 401);
    return { ...projectInfo(p), operator: p.operator, stagedEnrollment: true };
  }
  enroll(body) {
    exact(body, ["code","project","approval","files","grant","hostKey"]);
    check(typeof body.approval === "boolean");
    return this.db.write(() => {
      const ticket = this.redeem("enrollment", body.code);
      check(ticket.subject === body.project, "bad_invite", 401);
      const project = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NULL", ticket.subject);
      check(project, "bad_invite", 401);
      const files = sharedFiles(body.files ?? []);
      // New clients durably stage a random key before committing. Retain
      // server-issued keys for existing clients using the original protocol.
      const key = body.hostKey === undefined ? issue("host", this.id) : body.hostKey;
      check(secretHash("host", this.id, key), "invalid_host");
      this.db.run("UPDATE projects SET host_hash=?,approval=? WHERE id=?", digest(key), Number(body.approval), project.id);
      for (const file of files) {
        this.db.run("INSERT INTO files VALUES(?,?,?,?)", opaqueId(), project.id, file.name, file.content);
      }
      // This choice belongs to the operator enrolling the host, not to the
      // web administrator who requested enrollment.
      if (body.grant !== undefined) {
        exact(body.grant, ["name","bits"]);
        const member = this.db.one("SELECT * FROM members WHERE login=? AND active=1 AND key_hash IS NOT NULL", identity(body.grant.name));
        check(member && checkedMask(body.grant.bits), "unknown_member");
        this.db.run("INSERT INTO grants VALUES(?,?,?)", member.id, project.id, body.grant.bits);
        this.db.audit(null, "host_grant", member.id);
      }
      this.bump();
      this.db.audit(null, "enroll", project.id);
      return { ...(body.hostKey === undefined ? { key } : {}), project: { ...projectInfo(project), approval: body.approval } };
    });
  }
  host(key) {
    const hash = secretHash("host", this.id, key);
    const p = hash && this.db.one("SELECT * FROM projects WHERE host_hash=? AND active=1", hash);
    check(p, "bad_key", 401);
    return { ...projectInfo(p), hash };
  }
  validHost(host) {
    return !!this.db.one("SELECT 1 FROM projects WHERE id=? AND active=1 AND revision=? AND host_hash=?", host.id, host.revision, host.hash);
  }
  overview(actor, id) {
    const p = this.project(actor, id);
    const threads = this.db.all("SELECT id,title,updated FROM threads WHERE project=? AND deleted IS NULL ORDER BY updated DESC,id", id);
    return { threads, files: this.fileList(p) };
  }
  fileList(project) {
    return project.bits & 8 ? this.db.all("SELECT id,name FROM files WHERE project=? ORDER BY name", project.id) : [];
  }
  sessions(actor, project, { before, after }) {
    const p = this.project(actor, project);
    // Use both sort columns. A new session can have the exact millisecond
    // of its neighbours, and the cursor's own row may have moved or gone.
    const cursor = before ?? after;
    const where = "FROM threads WHERE project=? AND deleted IS NULL";
    const threads = this.db.all(`SELECT id,title,updated ${where}
      ${cursor ? `AND (updated,id) ${after ? ">" : "<"} (?,?)` : ""}
      ORDER BY updated ${after ? "ASC,id ASC" : "DESC,id DESC"} LIMIT 41`,
      project, ...(cursor ? [cursor.updated, cursor.id] : []));
    const extra = threads.length > 40;
    if (extra) threads.pop();
    if (after) threads.reverse();
    const first = threads[0], last = threads.at(-1);
    const previous = after ? extra : before && first && this.db.one(
      `SELECT 1 ${where} AND (updated,id) > (?,?)`, project, first.updated, first.id);
    const next = !after ? extra : last && this.db.one(
      `SELECT 1 ${where} AND (updated,id) < (?,?)`, project, last.updated, last.id);
    return {
      threads, files: this.fileList(p),
      previous: previous ? first.updated + "." + first.id : null,
      next: next ? last.updated + "." + last.id : null,
    };
  }
  file(actor, project, id) {
    this.project(actor, project, "files");
    const file = this.db.one("SELECT name,content FROM files WHERE id=? AND project=?", id, project);
    check(file, "missing", 404);
    return file;
  }

  checkRevision(project, expected) {
    if (expected === undefined) return;
    check(Number.isSafeInteger(expected) && expected > 0);
    check(project.revision === expected, "conflict", 409);
  }
  start(actor, project, body, outcome = {}) {
    exact(body, ["title", "request", "projectRevision"]);
    const request = body.request === undefined ? undefined : requestId(body.request);
    const title = text(body.title, 120);
    return this.db.write(() => {
      const current = this.project(actor, project, "launch");
      this.checkRevision(current, body.projectRevision);
      if (request) {
        const prior = this.db.one(`SELECT r.member_rev,r.project_rev,t.id,t.project,t.title,t.deleted
          FROM thread_requests r JOIN threads t ON t.id=r.thread WHERE r.member=? AND r.request=?`, actor.id, request);
        if (prior) {
          check(prior.deleted == null && prior.project === project && prior.title === title &&
            prior.member_rev === actor.revision && prior.project_rev === current.revision, "conflict", 409);
          outcome.replayed = true;
          return { id: prior.id, title };
        }
      }
      const id = opaqueId();
      const now = Date.now();
      this.db.run("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,?,?,?)", id, project, title, now, now);
      if (request) this.db.run("INSERT INTO thread_requests(member,request,member_rev,project_rev,thread) VALUES(?,?,?,?,?)",
        actor.id, request, actor.revision, current.revision, id);
      this.db.audit(actor.id, "create_session", id);
      return { id, title };
    });
  }
  thread(actor, id, action = "view") {
    const thread = this.db.one("SELECT * FROM threads WHERE id=? AND deleted IS NULL", id);
    check(thread, "missing", 404);
    const project = this.project(actor, thread.project, action);
    return { thread, project };
  }
  removeThread(actor, id, body) {
    exact(body, ["proof", "projectRevision"]);
    return this.db.write(() => {
      if (this.requireAdminProof || body.proof !== undefined) {
        this.verify(actor, body.proof);
      }
      const { project } = this.thread(actor, id, "delete");
      this.checkRevision(project, body.projectRevision);
      this.db.run("UPDATE threads SET deleted=?,title='' WHERE id=?", Date.now(), id);
      this.db.run("DELETE FROM messages WHERE thread=?", id);
      // Keep only IDs for deduplication and auditing. Never redispatch.
      this.db.run("UPDATE jobs SET state='deleted',prompt='' WHERE thread=?", id);
      this.db.audit(actor.id, "delete_session", id);
      return {};
    });
  }
}
module.exports = { Projects, sharedFiles, FILE_LIMIT, TOTAL_LIMIT };
