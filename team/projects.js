"use strict";
const { Membership, projectInfo } = require("./members");
const { check, exact, requestId, text, opaqueId, digest, secretHash } = require("./access");
const { page, search } = require("./pages");
const { id, snapshot, thread: threadSchema } = require("./protocol/models.mjs");
const { integer, label, optionalLabel } = require("./rows");
const { sharedFiles, snapshotName, snapshotInfo, snapshotChanges, FILE_LIMIT, TOTAL_LIMIT } = require("./shared-files");

/**
 * @typedef {import("./request.mjs").Actor} Actor
 * @typedef {import("./request.mjs").Host} Host
 * @typedef {import("./request.mjs").Effects} Effects
 * @typedef {import("./rows").Row} Row
 * @typedef {import("./protocol/models.mjs").Right} Right
 * @typedef {Pick<Host, "id" | "device" | "name" | "revision">} Registration
 */

class Projects extends Membership {
  /** @param {string} issuer @param {Registration | Row} project */
  registration(issuer, project) {
    const id = label(project.id);
    return {
      id, name: label(project.name), device: label(project.device),
      version: this.db.team().version, projectRevision: integer(project.revision),
      ...this.issueCode(issuer, id, "enrollment"),
    };
  }
  /** @param {Actor} actor @param {import("./protocol/contract.mjs").Body<"registerProject">} body */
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
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"renewProject">} body
   */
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
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"replaceHost">} body
   * @param {Effects} [outcome]
   */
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
      return this.registration(actor.id, { ...p, revision: integer(p.revision) + 1 });
    });
  }
  /** @param {string} id @param {boolean} revoke @param {Effects} outcome */
  unbind(id, revoke, outcome) {
    outcome.revoked = new Set(this.db.all("SELECT member FROM grants WHERE project=?", id).map(g => label(g.member)));
    check(this.db.run("UPDATE projects SET host_hash=NULL,owner=NULL,active=?,revision=revision+1 WHERE id=? AND active=1",
      revoke ? 0 : 1, id).changes, "missing", 404);
    this.db.run("DELETE FROM invitations WHERE kind=? AND subject=?", "enrollment", id);
    this.db.run("DELETE FROM grants WHERE project=?", id);
    this.db.run("DELETE FROM files WHERE project=?", id);
    this.db.run("UPDATE jobs SET rejection_reason=NULL WHERE project=? AND state='rejected' AND rejection_reason IS NOT NULL", id);
    this.db.run(`UPDATE jobs SET state=CASE WHEN state='running' THEN 'interrupted' ELSE 'blocked' END,prompt=''
      WHERE project=? AND state IN ('queued','approval','running')`, id);
  }
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"removeProject">} body
   * @param {Effects} [outcome]
   */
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
  /**
   * @param {Actor} actor
   * @param {string} projectId
   * @param {import("./protocol/contract.mjs").Body<"assignOwner">} body
   * @param {Effects} [outcome]
   */
  assignOwner(actor, projectId, body, outcome = {}) {
    exact(body, ["version","proof","projectRevision","ownerId"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const project = this.db.one("SELECT revision,owner FROM projects WHERE id=? AND active=1 AND host_hash IS NOT NULL", projectId);
      check(project, "missing", 404);
      this.checkRevision(project, body.projectRevision);
      let owner = null;
      if (body.ownerId !== null) {
        const row = this.db.one(`SELECT m.id,m.name FROM members m JOIN grants g ON g.member=m.id
          WHERE m.id=? AND m.active=1 AND m.key_hash IS NOT NULL AND g.project=? AND (g.bits&1)=1`, body.ownerId, projectId);
        check(row, "invalid_owner", 409);
        owner = { id: label(row.id), name: label(row.name) };
      }
      if (project.owner !== body.ownerId) {
        this.db.run("UPDATE projects SET owner=? WHERE id=?", body.ownerId, projectId);
        this.bump();
        this.db.audit(actor.id, owner ? "assign_owner" : "clear_owner", projectId, owner?.id ?? optionalLabel(project.owner));
      } else outcome.unchanged = true;
      return { projectId, owner };
    });
  }
  /** @param {string} code */
  findRegistration(code) {
    const hash = secretHash("enrollment", this.id, code);
    const p = hash && this.db.one(`SELECT p.*, m.name AS operator FROM invitations i JOIN projects p ON i.subject=p.id
      JOIN members m ON m.id=i.issuer WHERE i.hash=? AND i.kind='enrollment' AND i.expires>?
      AND p.active=1 AND p.host_hash IS NULL AND m.active=1 AND m.role='admin' AND m.key_hash IS NOT NULL`, hash, Date.now());
    check(p, "bad_invite", 401);
    return { project: projectInfo(p), operator: label(p.operator) };
  }
  /** @param {import("./protocol/contract.mjs").Body<"enrollHost">} body @param {Effects} [outcome] */
  enroll(body, outcome = {}) {
    exact(body, ["code","projectId","approval","files","grantOwner","hostKey"]);
    check(typeof body.approval === "boolean" && typeof body.grantOwner === "boolean");
    return this.db.write(() => {
      const ticket = this.redeem("enrollment", body.code);
      check(ticket.subject === body.projectId, "bad_invite", 401);
      const project = this.db.one("SELECT * FROM projects WHERE id=? AND active=1 AND host_hash IS NULL", ticket.subject);
      check(project, "bad_invite", 401);
      const info = projectInfo(project);
      const files = sharedFiles(body.files);
      // The worker must persist its key locally before committing this code.
      const key = body.hostKey;
      check(secretHash("host", this.id, key), "invalid_host");
      check(!this.db.one("SELECT 1 FROM projects WHERE host_hash=?", digest(key)), "invalid_host");
      this.db.run("UPDATE projects SET host_hash=?,approval=? WHERE id=?", digest(key), Number(body.approval), info.id);
      for (const file of files) {
        this.db.run("INSERT INTO files VALUES(?,?,?,?)", opaqueId(), info.id, file.name, file.content);
      }
      // A worker can grant only the administrator who requested this
      // registration. The operator cannot nominate a different identity.
      if (body.grantOwner) {
        this.db.run("INSERT INTO grants VALUES(?,?,127)", ticket.issuer, info.id);
        this.db.run("UPDATE projects SET owner=? WHERE id=?", ticket.issuer, info.id);
        this.db.audit(null, "host_grant", info.id, ticket.issuer);
        this.db.audit(null, "assign_owner", info.id, ticket.issuer);
        outcome.granted = ticket.issuer;
      }
      this.bump();
      this.db.audit(null, "enroll", info.id);
      return { project: { ...info, approval: body.approval } };
    });
  }
  /** @param {unknown} key */
  host(key) {
    const hash = secretHash("host", this.id, key);
    const p = hash && this.db.one("SELECT * FROM projects WHERE host_hash=? AND active=1", hash);
    check(p && hash, "bad_key", 401);
    return { ...projectInfo(p), hash };
  }
  /** @param {Host} host */
  validHost(host) {
    return !!this.db.one("SELECT 1 FROM projects WHERE id=? AND active=1 AND revision=? AND host_hash=?", host.id, host.revision, host.hash);
  }
  /** @param {Host} host */
  snapshotRevision(host) {
    // Each published set has a durable audit record in the same transaction.
    // Its server-generated request ID distinguishes even two empty sets
    // separated by a publication. Older databases may lack request IDs.
    const last = this.db.one(`SELECT seq,request_id FROM audit WHERE target=?
      AND action IN ('enroll','publish_files') ORDER BY seq DESC LIMIT 1`, host.id);
    return (last && optionalLabel(last.request_id)) ?? digest(JSON.stringify([host.id, host.revision, last?.seq ?? 0])).slice(0, 32);
  }
  /** @param {Host} host */
  snapshotRows(host) {
    check(this.validHost(host), "bad_key", 401);
    return this.db.all("SELECT id,name,content FROM files WHERE project=? ORDER BY name", host.id)
      .map(row => ({ id: label(row.id), name: label(row.name), content: label(row.content) }));
  }
  /** @param {string} project */
  snapshotList(project) {
    const files = this.db.all("SELECT id,name FROM files WHERE project=? ORDER BY name", project);
    check(files.every(snapshot.is), "unavailable", 503);
    return files;
  }
  /** @param {Host} host */
  hostSnapshots(host) {
    const rows = this.snapshotRows(host);
    return {
      project: projectInfo(host), snapshotRevision: this.snapshotRevision(host),
      files: rows.map(row => ({ id: row.id, ...snapshotInfo(row) })),
    };
  }
  /**
   * @param {Host} host
   * @param {import("./protocol/contract.mjs").Body<"publishSnapshots">} body
   * @param {Effects} [outcome]
   */
  publishSnapshots(host, body, outcome = {}) {
    exact(body, ["projectRevision", "snapshotRevision", "files"]);
    check(id.is(body.snapshotRevision));
    const files = sharedFiles(body.files);
    return this.db.write(() => {
      const current = this.snapshotRows(host);
      this.checkRevision(host, body.projectRevision);
      // Both sets are available locally. Compare the exact strings and hash
      // just the final inventory, once. No extra read of the content blobs.
      const change = snapshotChanges(current, files);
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
        published = this.snapshotList(host.id).map(file => ({ ...file, content: label(content.get(file.name)) }));
      }
      return {
        project: projectInfo(host), snapshotRevision: this.snapshotRevision(host), changed: change.changed,
        files: published.map(row => ({ id: row.id, ...snapshotInfo(row) })),
      };
    });
  }
  /** @param {Actor} actor @param {string} id */
  details(actor, id) {
    const p = this.project(actor, id);
    const files = p.bits & 8 ? this.snapshotList(id) : [];
    return { project: { ...p, reviewerAvailable: this.reviewerAvailable(actor, p) }, files };
  }
  /**
   * @param {Actor} actor
   * @param {string} projectId
   * @param {import("./protocol/contract.mjs").Query<"threads">} [query]
   */
  threads(actor, projectId, query = {}) {
    const p = this.project(actor, projectId);
    const filter = search(query, ["t.title"]);
    const result = page(this.db, actor, query, {
      kind: "threads", target: [projectId, p.revision], fields: "t.id,t.title,t.updated",
      source: "FROM threads t WHERE t.project=? AND t.deleted IS NULL" + filter.sql,
      args: [projectId, ...filter.args],
    });
    const { items } = result;
    check(items.every(threadSchema.is), "unavailable", 503);
    return { projectId, page: result.page, items };
  }
  /** @param {Actor} actor @param {string} project @param {string} id */
  file(actor, project, id) {
    this.project(actor, project, "files");
    const file = this.db.one("SELECT name,content FROM files WHERE id=? AND project=?", id, project);
    check(file, "missing", 404);
    return { projectId: project, id, name: label(file.name), content: label(file.content) };
  }

  /** @param {Row | {revision: number}} project @param {number} expected */
  checkRevision(project, expected) {
    check(Number.isSafeInteger(expected) && expected > 0);
    check(project.revision === expected, "conflict", 409);
  }
  /**
   * @param {Actor} actor
   * @param {string} project
   * @param {import("./protocol/contract.mjs").Body<"createThread">} body
   * @param {Effects} [outcome]
   */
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
        return { projectId: project, id: label(prior.id), title };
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
  /** @param {Actor} actor @param {string} id @param {Right} [action] */
  thread(actor, id, action = "view") {
    const row = this.db.one("SELECT project,title FROM threads WHERE id=? AND deleted IS NULL", id);
    check(row, "missing", 404);
    const thread = { id, project: label(row.project), title: label(row.title) };
    const project = this.project(actor, thread.project, action);
    return { thread, project };
  }
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"deleteThread">} body
   * @param {Effects} [outcome]
   */
  removeThread(actor, id, body, outcome = {}) {
    exact(body, ["proof", "projectRevision", "operationId"]);
    const request = requestId(body.operationId);
    return this.db.write(() => {
      if (this.requireAdminProof || body.proof !== undefined) this.verify(actor, body.proof);
      const prior = this.db.one(`SELECT r.member_rev,r.project_rev,r.thread,t.project FROM deletion_requests r
        JOIN threads t ON t.id=r.thread WHERE r.member=? AND r.request=?`, actor.id, request);
      if (prior) {
        check(prior.thread === id, "conflict", 409);
        const project = this.project(actor, label(prior.project), "delete");
        this.checkRevision(project, body.projectRevision);
        check(prior.member_rev === actor.revision && prior.project_rev === project.revision, "conflict", 409);
        outcome.replayed = true;
        return { id };
      }
      const { project } = this.thread(actor, id, "delete");
      this.checkRevision(project, body.projectRevision);
      outcome.project = project.id;
      const affected = this.db.all(`SELECT DISTINCT member,state FROM jobs WHERE thread=?
        AND state IN ('queued','approval','running','interrupted','failed','rejected','missed')`, id);
      outcome.affected = affected.map(row => ({ project: project.id, member: label(row.member), state: label(row.state) }));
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
