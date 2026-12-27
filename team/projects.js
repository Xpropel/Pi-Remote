"use strict";
const { Membership, projectInfo, grantedProject } = require("./members");
const { check, exact, requestId, text, opaqueId, digest, secretHash } = require("./access");

const { page, search } = require("./pages");
const { hasTeamCredential, id, limits } = require("./protocol/models.mjs");

const FILE_LIMIT = limits.fileBytes;
const TOTAL_LIMIT = limits.snapshotBytes;

function snapshotName(value) {
  const name = text(value, 150);
  check(!/[\\/:]/.test(name) && !name.startsWith("."), "file_name");
  check(!/^(?:auth|models|host|credentials|secrets?)\.json$|^id_(rsa|ed25519|dsa|ecdsa)|\.(?:pfx|pem|key|env|sqlite|p12|jks)$/i.test(name), "file_name");
  return name;
}

function sharedFiles(files) {
  check(Array.isArray(files) && files.length <= limits.files, "file_limit");
  let bytes = 0;
  const names = new Set();
  return files.map(f => {
    exact(f, ["name","content"]);
    const name = snapshotName(f.name);
    check(!names.has(name), "file_name");
    names.add(name);
    check(typeof f.content === "string" && !f.content.includes("\0"), "file_type");
    check(!/-----BEGIN [\w ]*PRIVATE KEY-----/i.test(f.content) && !hasTeamCredential(f.content), "private_content");
    const size = Buffer.byteLength(f.content);
    bytes += size;
    check(size <= FILE_LIMIT && bytes <= TOTAL_LIMIT, "file_limit");
    return { name, content: f.content };
  });
}

function snapshotInfo({ name, content }) {
  return { name, bytes: Buffer.byteLength(content), sha256: digest(content) };
}

// The local confirmation and the atomic server change use the same definition
// of a replacement. Ordering alone is never a reason to rotate a file ID.
function snapshotChanges(current, proposed, same = (a, b) => a.bytes === b.bytes && a.sha256 === b.sha256) {
  const existing = new Map(current.map(file => [file.name, file]));
  const added = [], updated = [], kept = [];
  for (const file of proposed) {
    const prior = existing.get(file.name);
    if (!prior) added.push(file.name);
    else if (!same(prior, file)) updated.push(file.name);
    else kept.push(file.name);
    existing.delete(file.name);
  }
  const removed = [...existing.keys()];
  return { added, updated, removed, kept, changed: added.length + updated.length + removed.length > 0 };
}

class Projects extends Membership {
  registration(issuer, project) {
    return {
      id: project.id, name: project.name, device: project.device,
      version: this.db.team().version, projectRevision: project.revision,
      ...this.issueCode(issuer, project.id, "enrollment"),
    };
  }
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
      return this.registration(actor.id, { id, name, device, revision: 1 });
    });
  }
  renewProject(actor, id, body) {
    exact(body, ["version","proof","projectRevision"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const p = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NULL", id);
      check(p, "missing", 404);
      this.checkRevision(p, body.projectRevision);
      this.bump();
      this.db.audit(actor.id, "renew_registration", id);
      return this.registration(actor.id, p);
    });
  }
  resetHost(actor, id, body, outcome = {}) {
    exact(body, ["version", "proof", "projectRevision"]);
    return this.db.write(() => {
      this.guard(actor, body);
      // A replacement machine can read prior conversations. Require fresh
      // administrator proof even on servers with optional proof elsewhere.
      this.verify(actor, body.proof);
      const p = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NOT NULL", id);
      check(p, "missing", 404);
      this.checkRevision(p, body.projectRevision);
      this.unbind(id, false, outcome);
      this.bump();
      this.db.audit(actor.id, "reset_host", id);
      return this.registration(actor.id, { ...p, revision: p.revision + 1 });
    });
  }
  unbind(id, revoke, outcome) {
    outcome.revoked = new Set(this.db.all("SELECT member FROM grants WHERE project=?", id).map(g => g.member));
    check(this.db.run("UPDATE projects SET host_hash=NULL,owner=NULL,active=?,revision=revision+1 WHERE id=? AND active=1",
      revoke ? 0 : 1, id).changes, "missing", 404);
    this.db.run("DELETE FROM invitations WHERE kind=? AND subject=?", "enrollment", id);
    this.db.run("DELETE FROM grants WHERE project=?", id);
    this.db.run("DELETE FROM files WHERE project=?", id);
    this.db.run("UPDATE jobs SET rejection_reason=NULL WHERE project=? AND state='rejected' AND rejection_reason IS NOT NULL", id);
    this.db.run(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'interrupted' ELSE 'blocked' END,prompt=''
      WHERE project=? AND state IN ('queued','approval','running')`, id);
  }
  removeProject(actor, id, body, outcome = {}) {
    exact(body, ["version","proof","projectRevision"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const project = this.db.one("SELECT revision FROM projects WHERE id=? AND active=1", id);
      check(project, "missing", 404);
      this.checkRevision(project, body.projectRevision);
      this.unbind(id, true, outcome);
      this.bump();
      this.db.audit(actor.id, "revoke_project", id);
      return {};
    });
  }
  // Ownership identifies a contact. It never creates a grant, changes a
  // credential, replaces a worker or bypasses the ordinary permission checks.
  assignOwner(actor, projectId, body, outcome = {}) {
    exact(body, ["version","proof","projectRevision","ownerId"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const project = this.db.one("SELECT revision,owner FROM projects WHERE id=? AND active=1 AND host_hash IS NOT NULL", projectId);
      check(project, "missing", 404);
      this.checkRevision(project, body.projectRevision);
      let owner = null;
      if (body.ownerId !== null) {
        owner = this.db.one(`SELECT m.id,m.name FROM members m JOIN grants g ON g.member=m.id
          WHERE m.id=? AND m.active=1 AND m.key_hash IS NOT NULL AND g.project=? AND (g.bits&1)=1`, body.ownerId, projectId);
        check(owner, "invalid_owner", 409);
      }
      if (project.owner !== body.ownerId) {
        this.db.run("UPDATE projects SET owner=? WHERE id=?", body.ownerId, projectId);
        this.bump();
        this.db.audit(actor.id, owner ? "assign_owner" : "clear_owner", projectId, owner?.id ?? project.owner);
      } else outcome.unchanged = true;
      return { projectId, owner };
    });
  }
  findRegistration(code) {
    const hash = secretHash("enrollment", this.id, code);
    const p = hash && this.db.one(`SELECT p.*, m.name AS operator FROM invitations i JOIN projects p ON i.subject=p.id
      JOIN members m ON m.id=i.issuer WHERE i.hash=? AND i.kind='enrollment' AND i.expires>?
      AND p.active=1 AND p.host_hash IS NULL AND m.active=1 AND m.role='admin' AND m.key_hash IS NOT NULL`, hash, Date.now());
    check(p, "bad_invite", 401);
    return { project: projectInfo(p), operator: p.operator };
  }
  enroll(body, outcome = {}) {
    exact(body, ["code","projectId","approval","files","grantOwner","hostKey"]);
    check(typeof body.approval === "boolean" && typeof body.grantOwner === "boolean");
    return this.db.write(() => {
      const ticket = this.redeem("enrollment", body.code);
      check(ticket.subject === body.projectId, "bad_invite", 401);
      const project = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NULL", ticket.subject);
      check(project, "bad_invite", 401);
      const files = sharedFiles(body.files);
      // The worker must persist its key locally before committing this code.
      const key = body.hostKey;
      check(secretHash("host", this.id, key), "invalid_host");
      check(!this.db.one("SELECT 1 FROM projects WHERE host_hash=?", digest(key)), "invalid_host");
      this.db.run("UPDATE projects SET host_hash=?,approval=? WHERE id=?", digest(key), Number(body.approval), project.id);
      for (const file of files) {
        this.db.run("INSERT INTO files VALUES(?,?,?,?)", opaqueId(), project.id, file.name, file.content);
      }
      // A worker can grant only the administrator who requested this
      // registration. The operator cannot nominate a different identity.
      if (body.grantOwner) {
        this.db.run("INSERT INTO grants VALUES(?,?,127)", ticket.issuer, project.id);
        this.db.run("UPDATE projects SET owner=? WHERE id=?", ticket.issuer, project.id);
        this.db.audit(null, "host_grant", project.id, ticket.issuer);
        this.db.audit(null, "assign_owner", project.id, ticket.issuer);
        outcome.granted = ticket.issuer;
      }
      this.bump();
      this.db.audit(null, "enroll", project.id);
      return { project: { ...projectInfo(project), approval: body.approval } };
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
  snapshotRevision(host) {
    // Each published set has a durable audit record in the same transaction.
    // Its server-generated request ID distinguishes even two empty sets
    // separated by a publication. Older databases may lack request IDs.
    const last = this.db.one(`SELECT seq,request_id FROM audit WHERE target=?
      AND action IN ('enroll','publish_files') ORDER BY seq DESC LIMIT 1`, host.id);
    return last?.request_id ?? digest(JSON.stringify([host.id, host.revision, last?.seq ?? 0])).slice(0, 32);
  }
  snapshotRows(host) {
    check(this.validHost(host), "bad_key", 401);
    return this.db.all("SELECT id,name,content FROM files WHERE project=? ORDER BY name", host.id);
  }
  hostSnapshots(host) {
    const rows = this.snapshotRows(host);
    return {
      project: projectInfo(host), snapshotRevision: this.snapshotRevision(host),
      files: rows.map(row => ({ id: row.id, ...snapshotInfo(row) })),
    };
  }
  publishSnapshots(host, body, outcome = {}) {
    exact(body, ["projectRevision", "snapshotRevision", "files"]);
    check(id.is(body.snapshotRevision));
    const files = sharedFiles(body.files);
    return this.db.write(() => {
      const current = this.snapshotRows(host);
      this.checkRevision(host, body.projectRevision);
      // Both sets are available locally. Compare the exact strings and hash
      // just the final inventory, once. No extra read of the content blobs.
      const change = snapshotChanges(current, files, (a, b) => a.content === b.content);
      let published = current;
      if (!change.changed) {
        // Repeating a PUT after a lost response confirms the exact state
        // without touching grants, file IDs, audit history or subscriptions.
        outcome.unchanged = true;
      } else {
        check(body.snapshotRevision === this.snapshotRevision(host), "conflict", 409);
        for (const name of [...change.removed, ...change.updated]) {
          this.db.run("DELETE FROM files WHERE project=? AND name=?", host.id, name);
        }
        const kept = new Set(change.kept);
        for (const file of files) {
          if (!kept.has(file.name)) this.db.run("INSERT INTO files(id,project,name,content) VALUES(?,?,?,?)",
            opaqueId(), host.id, file.name, file.content);
        }
        this.db.audit(null, "publish_files", host.id);
        const content = new Map(files.map(file => [file.name, file.content]));
        published = this.db.all("SELECT id,name FROM files WHERE project=? ORDER BY name", host.id)
          .map(file => ({ ...file, content: content.get(file.name) }));
      }
      return {
        project: projectInfo(host), snapshotRevision: this.snapshotRevision(host), changed: change.changed,
        files: published.map(row => ({ id: row.id, ...snapshotInfo(row) })),
      };
    });
  }
  details(actor, id) {
    const p = this.project(actor, id);
    const files = p.bits & 8 ? this.db.all("SELECT id,name FROM files WHERE project=? ORDER BY name", id) : [];
    return { project: { ...grantedProject(p), reviewerAvailable: this.reviewerAvailable(actor, p) }, files };
  }
  threads(actor, projectId, query = {}) {
    const p = this.project(actor, projectId);
    const filter = search(query, ["t.title"]);
    const result = page(this.db, actor, query, {
      kind: "threads", target: [projectId, p.revision], fields: "t.id,t.title,t.updated",
      source: "FROM threads t WHERE t.project=? AND t.deleted IS NULL" + filter.sql,
      args: [projectId, ...filter.args],
    });
    return { projectId, ...result };
  }
  file(actor, project, id) {
    this.project(actor, project, "files");
    const file = this.db.one("SELECT name,content FROM files WHERE id=? AND project=?", id, project);
    check(file, "missing", 404);
    return { projectId: project, id, ...file };
  }

  checkRevision(project, expected) {
    check(Number.isSafeInteger(expected) && expected > 0);
    check(project.revision === expected, "conflict", 409);
  }
  start(actor, project, body, outcome = {}) {
    exact(body, ["title", "operationId", "projectRevision"]);
    const request = requestId(body.operationId);
    const title = text(body.title, 120);
    return this.db.write(() => {
      const current = this.project(actor, project, "launch");
      this.checkRevision(current, body.projectRevision);
      const prior = this.db.one(`SELECT r.member_rev,r.project_rev,t.id,t.project,t.title,t.deleted
        FROM thread_requests r JOIN threads t ON t.id=r.thread WHERE r.member=? AND r.request=?`, actor.id, request);
      if (prior) {
        check(prior.deleted == null && prior.project === project && prior.title === title &&
          prior.member_rev === actor.revision && prior.project_rev === current.revision, "conflict", 409);
        outcome.replayed = true;
        return { projectId: project, id: prior.id, title };
      }
      const id = opaqueId();
      const now = Date.now();
      this.db.run("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,?,?,?)", id, project, title, now, now);
      this.db.run("INSERT INTO thread_requests(member,request,member_rev,project_rev,thread) VALUES(?,?,?,?,?)",
        actor.id, request, actor.revision, current.revision, id);
      this.db.audit(actor.id, "create_session", id);
      return { projectId: project, id, title };
    });
  }
  thread(actor, id, action = "view") {
    const thread = this.db.one("SELECT * FROM threads WHERE id=? AND deleted IS NULL", id);
    check(thread, "missing", 404);
    const project = this.project(actor, thread.project, action);
    return { thread, project };
  }
  removeThread(actor, id, body, outcome = {}) {
    exact(body, ["proof", "projectRevision", "operationId"]);
    const request = requestId(body.operationId);
    return this.db.write(() => {
      if (this.requireAdminProof || body.proof !== undefined) this.verify(actor, body.proof);
      const prior = this.db.one(`SELECT r.member_rev,r.project_rev,r.thread,t.project FROM deletion_requests r
        JOIN threads t ON t.id=r.thread WHERE r.member=? AND r.request=?`, actor.id, request);
      if (prior) {
        check(prior.thread === id, "conflict", 409);
        const project = this.project(actor, prior.project, "delete");
        this.checkRevision(project, body.projectRevision);
        check(prior.member_rev === actor.revision && prior.project_rev === project.revision, "conflict", 409);
        outcome.replayed = true;
        return { id };
      }
      const { project } = this.thread(actor, id, "delete");
      this.checkRevision(project, body.projectRevision);
      outcome.project = project.id;
      outcome.affected = this.db.all(`SELECT DISTINCT member,state FROM jobs WHERE thread=?
        AND state IN ('queued','approval','running','interrupted','failed','rejected','missed')`, id);
      this.db.run("UPDATE threads SET deleted=?,title='' WHERE id=?", Date.now(), id);
      this.db.run("DELETE FROM messages WHERE thread=?", id);
      this.db.run("UPDATE jobs SET state='deleted',prompt='',rejection_reason=NULL WHERE thread=?", id);
      this.db.run("INSERT INTO deletion_requests(member,request,member_rev,project_rev,thread) VALUES(?,?,?,?,?)",
        actor.id, request, actor.revision, project.revision, id);
      this.db.audit(actor.id, "delete_session", id);
      return { id };
    });
  }
}
module.exports = { Projects, sharedFiles, snapshotName, snapshotInfo, snapshotChanges, FILE_LIMIT, TOTAL_LIMIT };
