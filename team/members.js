"use strict";
const { check, exact, text, identity, checkedMask, permits, issue, digest, opaqueId, secretHash, matches } = require("./access");

const INVITE_LIFETIME = 24 * 60 * 60 * 1000;
const requireAdmin = actor => check(actor?.role === "admin", "forbidden", 403);
const enabledAdmin = row => row?.active && row.key_hash && row.role === "admin";
const memberInfo = m => ({ id: m.id, name: m.name, role: m.role, revision: m.revision });
const projectInfo = p => ({ id: p.id, name: p.name, device: p.device, revision: p.revision, approval: !!p.approval });

// Member keys, redemption codes, session tokens and host keys have separate
// namespaces. A valid member key never authenticates a device, or vice versa.
class Membership {
  constructor(db, options = {}) {
    this.db = db;
    this.id = db.team().id;
    this.requireAdminProof = options.requireAdminProof === true;
  }

  login(body) {
    exact(body, ["key"]);
    const hash = secretHash("member", this.id, body.key);
    return this.db.write(() => {
      const row = hash && this.db.one("SELECT * FROM members WHERE key_hash=? AND active=1", hash);
      check(row && matches(hash, row.key_hash), "bad_key", 401);
      const session = issue("session", this.id);
      this.db.run("INSERT INTO logins VALUES(?,?,?,?)", digest(session), row.id, row.revision, Date.now());
      this.db.run(`DELETE FROM logins WHERE hash IN
        (SELECT hash FROM logins WHERE member=? ORDER BY rowid DESC LIMIT -1 OFFSET 32)`, row.id);
      this.db.audit(row.id, "login");
      return { session, member: memberInfo(row) };
    });
  }

  session(token) {
    const hash = secretHash("session", this.id, token);
    return hash ? this.lookup(hash) : null;
  }
  lookup(hash) {
    return this.db.one(`SELECT m.id,m.name,m.role,m.revision,l.hash FROM logins l
      JOIN members m ON m.id=l.member WHERE l.hash=? AND m.active=1 AND m.revision=l.revision AND m.key_hash IS NOT NULL`, hash);
  }
  logout(actor) {
    this.db.write(() => {
      this.db.run("DELETE FROM logins WHERE hash=?", actor.hash);
      this.db.audit(actor.id, "logout");
    });
  }
  verify(actor, proof) {
    const row = this.db.one("SELECT key_hash FROM members WHERE id=? AND active=1 AND revision=?", actor.id, actor.revision);
    check(row && matches(secretHash("member", this.id, proof), row.key_hash), "verify_key", 403);
  }
  guard(actor, body) {
    requireAdmin(actor);
    if (this.requireAdminProof || body.proof !== undefined) {
      this.verify(actor, body.proof);
    }
    check(this.db.team().version === body.version, "conflict", 409);
  }

  self(actor) {
    const projects = this.db.all(`SELECT p.*,g.bits FROM grants g JOIN projects p ON g.project=p.id
      WHERE g.member=? AND p.active=1 AND p.host_hash IS NOT NULL AND (g.bits&1)=1 ORDER BY p.device,p.name`, actor.id);
    const team = this.db.team();
    return {
      team: { id: team.id, name: team.name },
      member: memberInfo(actor),
      projects: projects.map(p => ({ ...projectInfo(p), bits: p.bits })),
    };
  }
  project(actor, id, action = "view") {
    const p = this.db.one(`SELECT p.*,g.bits FROM projects p JOIN grants g ON g.project=p.id
      WHERE p.id=? AND g.member=? AND p.active=1 AND p.host_hash IS NOT NULL`, id, actor.id);
    check(p && permits(p.bits, "view"), "missing", 404);
    check(permits(p.bits, action), "forbidden", 403);
    return p;
  }

  roster(actor) {
    requireAdmin(actor);
    const rights = new Map();
    for (const g of this.db.all("SELECT member,project,bits FROM grants")) {
      if (!rights.has(g.member)) rights.set(g.member, {});
      rights.get(g.member)[g.project] = g.bits;
    }
    const pending = new Map(this.db.all("SELECT subject,expires FROM invitations").map(r => [r.subject, r.expires]));
    const work = new Map(this.db.all(`SELECT affected,sum(state='running') AS running,sum(state!='running') AS queued FROM (
      SELECT member AS affected,state FROM jobs WHERE state IN ('queued','approval','running')
      UNION ALL SELECT approver AS affected,state FROM jobs WHERE approver IS NOT NULL AND state IN ('queued','running')
    ) GROUP BY affected`).map(r => [r.affected,r]));
    return {
      version: this.db.team().version,
      members: this.db.all("SELECT * FROM members ORDER BY created,rowid").map(m => ({
        ...memberInfo(m), active: !!m.active, activated: !!m.key_hash, expires: pending.get(m.id) ?? null,
        grants: rights.get(m.id) || {}, running: work.get(m.id)?.running || 0, queued: work.get(m.id)?.queued || 0,
      })),
      projects: this.db.all("SELECT * FROM projects WHERE active=1 ORDER BY device,name").map(p => ({
        ...projectInfo(p), enrolled: !!p.host_hash, expires: pending.get(p.id) ?? null,
      })),
    };
  }

  bump() { this.db.run("UPDATE team SET version=version+1"); }
  issueCode(issuer, subject, kind) {
    const code = issue(kind, this.id);
    const expires = Date.now() + INVITE_LIFETIME;
    this.db.run("DELETE FROM invitations WHERE subject=?", subject);
    this.db.run("INSERT INTO invitations VALUES(?,?,?,?,?)", digest(code), subject, issuer, kind, expires);
    return { code, expires };
  }
  redeem(kind, code) {
    const hash = secretHash(kind, this.id, code);
    const ticket = hash && this.db.one(`SELECT i.* FROM invitations i JOIN members m ON i.issuer=m.id
      WHERE i.hash=? AND i.kind=? AND i.expires>? AND m.active=1 AND m.role='admin' AND m.key_hash IS NOT NULL`, hash, kind, Date.now());
    check(ticket, "bad_invite", 401);
    this.db.run("DELETE FROM invitations WHERE hash=?", hash);
    return ticket;
  }

  invite(actor, body) {
    exact(body, ["proof","version","name"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const name = text(body.name);
      const login = identity(name);
      check(!this.db.one("SELECT 1 FROM members WHERE login=?", login), "duplicate_member", 409);
      const id = opaqueId();
      this.db.run("INSERT INTO members VALUES(?,?,?,'member',1,1,NULL,?)", id, name, login, Date.now());
      this.bump();
      this.db.audit(actor.id, "invite", id);
      return { id, name, ...this.issueCode(actor.id, id, "invite") };
    });
  }
  join(body) {
    exact(body, ["name","code"]);
    const login = identity(body.name);
    return this.db.write(() => {
      const ticket = this.redeem("invite", body.code);
      const row = this.db.one("SELECT * FROM members WHERE id=? AND login=? AND active=1 AND key_hash IS NULL", ticket.subject, login);
      check(row, "bad_invite", 401);
      const key = issue("member", this.id);
      this.db.run("UPDATE members SET key_hash=?, revision=revision+1 WHERE id=?", digest(key), row.id);
      this.bump();
      this.db.audit(row.id, "join");
      return { key, name: row.name };
    });
  }

  affectedProjects(actor, member) {
    requireAdmin(actor);
    return this.db.all(`SELECT DISTINCT project FROM jobs
      WHERE (member=? OR approver=?) AND state IN ('queued','approval','running')`, member, member).map(row => row.project);
  }

  checkImpact(id, expected) {
    if (expected === undefined) return;
    exact(expected, ["queued", "running"]);
    const current = this.db.one(`SELECT count(*) AS affected, count(*) FILTER(WHERE state='running') AS running
      FROM jobs WHERE (member=? OR approver=?) AND state IN ('queued','approval','running')`, id, id);
    check(current.running === expected.running && current.affected === expected.running + expected.queued, "conflict", 409);
  }

  invalidate(id, credentials) {
    this.db.run("DELETE FROM logins WHERE member=?", id);
    if (credentials) this.db.run("DELETE FROM invitations WHERE subject=? OR issuer=?", id, id);
    // Never revive a pre-change task after a regrant. The author of a
    // request interrupted by a reviewer's access change can see the outcome.
    this.db.run(`UPDATE jobs SET state=CASE WHEN state='running' OR approver=? THEN 'interrupted' ELSE 'blocked' END,
        prompt=CASE WHEN member=? THEN '' ELSE prompt END
      WHERE (member=? OR approver=?) AND state IN ('queued','approval','running')`, id, id, id, id);
    this.db.run("UPDATE members SET revision=revision+1 WHERE id=?", id);
  }
  protectAdmins() {
    check(this.db.one("SELECT 1 FROM members WHERE active=1 AND role='admin' AND key_hash IS NOT NULL"), "last_admin", 409);
  }
  edit(actor, id, body) {
    exact(body, ["version","proof","role","active","grants","impact"]);
    return this.db.write(() => {
      this.guard(actor, body);
      const old = this.db.one("SELECT * FROM members WHERE id=?", id);
      check(old, "missing", 404);
      this.checkImpact(id, body.impact);
      check(typeof body.active === "boolean" && ["admin","member"].includes(body.role));
      const self = actor.id === id;
      if (self) {
        check(body.grants === undefined && !(body.role === "admin" && old.role !== "admin"), "self_grant", 403);
      } else if (body.grants !== undefined) {
        check(body.grants && Object.getPrototypeOf(body.grants) === Object.prototype);
        const entries = Object.entries(body.grants);
        this.db.run("DELETE FROM grants WHERE member=?", id);
        for (const [project, bits] of entries) {
          check(this.db.one("SELECT 1 FROM projects WHERE id=? AND active=1 AND host_hash IS NOT NULL", project), "missing", 404);
          if (checkedMask(bits)) this.db.run("INSERT INTO grants VALUES(?,?,?)", id, project, bits);
        }
      }
      const enabled = Number(body.active);
      this.db.run(`UPDATE members SET role=?,active=?,key_hash=CASE WHEN ? THEN key_hash ELSE NULL END WHERE id=?`,
        body.role, enabled, enabled, id);
      this.protectAdmins();
      this.invalidate(id, !enabled || !old.active);
      if (old.role !== body.role) this.db.run("DELETE FROM invitations WHERE issuer=?", id);
      this.bump();
      this.db.audit(actor.id, enabled ? "permissions" : "disable", id);
      // Re-enabling is a new enrollment. Never make an old credential valid again.
      return enabled && !old.active ? { name: old.name, ...this.issueCode(actor.id, id, "invite") } : {};
    });
  }
  reset(actor, id, body) {
    exact(body, ["version","proof","impact"]);
    return this.db.write(() => {
      this.guard(actor, body);
      check(actor.id !== id, "self_reset", 403);
      const member = this.db.one("SELECT * FROM members WHERE id=? AND active=1", id);
      check(member, "missing", 404);
      this.checkImpact(id, body.impact);
      this.db.run("UPDATE members SET key_hash=NULL WHERE id=?", id);
      this.protectAdmins();
      this.invalidate(id, true);
      this.bump();
      this.db.audit(actor.id, "reset_key", id);
      return { name: member.name, ...this.issueCode(actor.id, id, "invite") };
    });
  }

  // Access to the local operator account is required. Never expose over HTTP.
  recover(adminName) {
    return this.db.write(() => {
      const member = this.db.one("SELECT * FROM members WHERE login=?", identity(adminName));
      check(enabledAdmin(member), "missing", 404);
      const key = issue("member", this.id);
      this.db.run("UPDATE members SET key_hash=? WHERE id=?", digest(key), member.id);
      this.invalidate(member.id, true);
      this.bump();
      this.db.audit(null, "recovery", member.id);
      return key;
    });
  }
}

module.exports = { Membership, projectInfo, requireAdmin };
