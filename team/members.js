"use strict";
const { check, exact, text, identity, checkedMask, permits, issue, digest, opaqueId, secretHash, matches, requestId } = require("./access");

const { page, search } = require("./pages");
const {
  memberInfo, projectInfo, grantedProject, projectOwner, memberEntry, deviceEntry,
  projectFields, workCounts, memberFields, memberSource, auditFields, directoryReaders,
} = require("./directory");
const { id: resourceId, initialGrants, limits, memberEdit, required, searchKey, loginDevice } = require("./protocol/models.mjs");
const { integer, label, optionalLabel, optionalInteger, flag } = require("./rows");

/**
 * @typedef {import("./rows").Row} Row
 * @typedef {import("./request.mjs").Actor} Actor
 * @typedef {import("./request.mjs").Effects} Effects
 * @typedef {import("./protocol/contract.mjs").Result<"logins">["items"][number]["platform"]} Platform
 * @typedef {import("./protocol/contract.mjs").Body<"editMember">} Edit
 * @typedef {import("./protocol/contract.mjs").Body<"invite">} Invitation
 * @typedef {import("./protocol/contract.mjs").Query<"audit">} AuditQuery
 * @typedef {import("./protocol/models.mjs").Right} Right
 * @typedef {ReturnType<typeof import("./database").openTeam>} Database
 * @typedef {import("node:sqlite").SQLInputValue} Binding
 * @typedef {"invite" | "enrollment"} TicketKind
 * @typedef {import("./protocol/schema.mjs").Infer<typeof import("./protocol/models.mjs").grantEdits>} GrantEdits
 */

const AUDIT_WINDOWS = 8;
const AUDIT_DELTA = 512;
const INVITE_LIFETIME = 24 * 60 * 60 * 1000;
const CLAIM_LIFETIME = 15 * 60 * 1000;
/** @param {{role: string} | null | undefined} actor */
const requireAdmin = actor => check(actor?.role === "admin", "forbidden", 403);
/** @param {Row | undefined} row @returns {row is Row} */
const enabledAdmin = row => !!(row?.active && row.key_hash && row.role === "admin");

// Statistics from a one-project team can make SQLite scan all grants per
// project, then every project per grant for the badge. Hint the selective
// member lookup. Unary + keeps the broad IS NOT NULL test off the host
// index so the join can look up one project by ID.
const assignedProjects = `FROM projects p JOIN grants g ON g.project=p.id
  WHERE unlikely(g.member=?) AND p.active=1 AND +p.host_hash IS NOT NULL`;
// The administrator's full list includes projects without an assignment.
const allProjects = `FROM projects p LEFT JOIN grants g INDEXED BY project_grants ON g.member=? AND g.project=p.id
  WHERE p.active=1 AND p.host_hash IS NOT NULL`;
const approveGrant = `(g.bits&${required.approve})=${required.approve}`;
// Each project has its own set of grants. Check activation only for
// candidate reviewers, even with stale estimates for the member count.
const reviewerSource = `FROM grants g INDEXED BY review_grants CROSS JOIN members m ON unlikely(m.id=g.member)
  WHERE m.active=1 AND m.key_hash IS NOT NULL AND ${approveGrant}`;
// Keep expiry out of the page source for the same reason as memberFields.
const deviceFields = projectFields + `,p.host_hash IS NOT NULL AS enrolled,
  (SELECT expires FROM invitations WHERE kind='enrollment' AND subject=p.id) AS expires,
  CASE WHEN p.approval=1 AND p.host_hash IS NOT NULL THEN
    (SELECT count(*) ${reviewerSource} AND g.project=p.id) END AS reviewers`;
const deviceSource = "FROM projects p";
const reviewing = `p.approval=1 AND ${approveGrant}`;
const pendingReviews = `FROM jobs j WHERE j.project=p.id AND j.project_rev=p.revision
  AND j.state='approval' AND j.member!=g.member`;
const reviewCount = `CASE WHEN ${reviewing} THEN (SELECT count(*) ${pendingReviews}) ELSE 0 END`;

// Keep these two lookups separate. After ANALYZE an OR across the
// roles can make SQLite walk every project's queue under the write lock.
const activeWork = "state IN ('queued','approval','running')";
const authored = "member=? AND " + activeWork;
const approved = "approver=? AND " + activeWork;

// Merge the two index scans in sequence order. An event matching both
// identifiers belongs to the first scan, while older events may lack a
// request ID. Each cursor bounds both scans before joining display names.
const auditById = `(
  SELECT * FROM audit INDEXED BY audit_requests WHERE request_id=?
  UNION ALL
  SELECT * FROM audit INDEXED BY audit_targets WHERE target=? AND request_id IS NOT target
) a`;

// A first page saves at most one lookahead. Separate key lookups keep
// SQLite from scanning the entire history per ID after an early ANALYZE.
// Limit the new tail before checking for sequence gaps or filtering it.
const auditWindow = `selected AS MATERIALIZED (
  ${"SELECT a.* FROM audit a WHERE a.seq=? UNION ALL ".repeat(limits.page + 1)}
  SELECT * FROM (SELECT * FROM audit WHERE seq<=? ORDER BY seq DESC LIMIT +?) WHERE seq>?
)`;

/** @param {AuditQuery} query @returns {{sql: string, args: Binding[], exact?: boolean, named?: string}} */
function auditSearch(query) {
  const key = query.q && searchKey(query.q);
  if (key && resourceId.is(key)) {
    return { exact: true, sql: "", args: [key, key] };
  }
  const terms = [], args = [];
  let named = "";
  if (key) {
    // Match each directory name once. Only the selected audit rows need
    // the four joins for display, even for a very rare action or name.
    const names = search(query, ["name"]);
    named = `named AS MATERIALIZED (SELECT id FROM members WHERE 1${names.sql})`;
    terms.push("instr(lower(a.action),?)>0", "a.actor IN named", "a.related_member IN named",
      `a.target IN (SELECT id FROM named UNION ALL SELECT id FROM projects WHERE 1${names.sql})`);
    args.push(...names.args, key, ...names.args);
  }
  if (query.labels) {
    if (query.labels.includes("system")) terms.push("a.actor IS NULL");
    if (query.labels.includes("denied")) terms.push("a.action GLOB 'deny_*'");
    const actions = query.labels.filter(label => label !== "system" && label !== "denied");
    if (actions.length) {
      terms.push("a.action IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(actions));
    }
  }
  return { named, args, sql: terms.length ? " AND (" + terms.join(" OR ") + ")" : "" };
}
// Member keys, redemption codes, session tokens and host keys have separate
// namespaces. A valid member key never authenticates a device, or vice versa.
class Membership {
  /** @param {Database} db @param {{requireAdminProof?: boolean}} [options] */
  constructor(db, options = {}) {
    this.db = db;
    this.readers = directoryReaders(db);
    /** @type {Map<string, {rows: number[], head: number}>} */
    this.auditWindows = new Map();
    this.id = db.team().id;
    this.requireAdminProof = options.requireAdminProof !== false;
  }

  /**
   * @param {import("./protocol/contract.mjs").Body<"login">} body
   * @param {Effects} [outcome]
   * @param {Platform} [platform]
   */
  login(body, outcome = {}, platform = "other") {
    exact(body, ["key"]);
    const hash = secretHash("member", this.id, body.key);
    return this.db.write(() => {
      const now = Date.now();
      check(hash, "bad_key", 401);
      let row = this.db.one("SELECT * FROM members WHERE key_hash=? AND active=1", hash);
      if (!row) {
        // Only the most recently issued candidate can activate. Claiming
        // the account and opening its first login commit together.
        const pending = this.db.one(`SELECT c.member,c.invite FROM member_claims c
          JOIN invitations i ON i.hash=c.invite AND i.kind='invite' AND i.subject=c.member
          JOIN members m ON m.id=c.member AND m.revision=c.member_rev
          JOIN members issuer ON issuer.id=i.issuer
          WHERE c.key_hash=? AND c.expires>? AND i.expires>? AND m.active=1 AND m.key_hash IS NULL
            AND issuer.active=1 AND issuer.role='admin' AND issuer.key_hash IS NOT NULL`, hash, now, now);
        check(pending, "bad_key", 401);
        this.db.run("DELETE FROM invitations WHERE hash=?", pending.invite);
        this.db.run("UPDATE members SET key_hash=?,revision=revision+1 WHERE id=?", hash, pending.member);
        this.bump();
        const member = label(pending.member);
        this.db.audit(member, "join", member);
        outcome.activated = true;
        outcome.reviewCoverage = this.reviewerProjects(member);
        row = this.db.one("SELECT * FROM members WHERE id=?", pending.member);
      }
      check(row && matches(hash, optionalLabel(row.key_hash)), "bad_key", 401);
      const session = issue("session", this.id);
      this.db.run("INSERT INTO logins(hash,member,revision,created,public_id,platform) VALUES(?,?,?,?,?,?)",
        digest(session), row.id, row.revision, now, opaqueId(), platform);
      this.db.run(`DELETE FROM logins WHERE hash IN
        (SELECT hash FROM logins WHERE member=? ORDER BY rowid DESC LIMIT -1 OFFSET ?)`, row.id, limits.logins);
      this.db.audit(label(row.id), "login");
      return { session, member: memberInfo(row), policy: { requireAdminProof: this.requireAdminProof } };
    });
  }

  /** @param {Actor} actor @param {Set<string>} connected */
  logins(actor, connected) {
    const records = this.db.all(`SELECT hash,public_id AS id,created,platform FROM logins
      WHERE member=? AND revision=? ORDER BY rowid DESC LIMIT ?`, actor.id, actor.revision, limits.logins);
    const items = records.map(({ hash, ...row }) => {
      const device = { ...row, current: hash === actor.hash, online: connected.has(label(hash)) };
      check(loginDevice.is(device), "unavailable", 503);
      return device;
    });
    return { items, page: { next: null, previous: null } };
  }

  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"revokeLogin">} body
   */
  revokeLogin(actor, id, body) {
    exact(body, ["proof"]);
    return this.db.write(() => {
      this.verify(actor, body.proof);
      check(this.db.run(`DELETE FROM logins WHERE public_id=? AND member=? AND revision=? AND hash!=?`,
        id, actor.id, actor.revision, actor.hash).changes, "missing", 404);
      this.db.audit(actor.id, "revoke_login", actor.id);
      return { id };
    });
  }

  /** @param {unknown} token */
  session(token) {
    const hash = secretHash("session", this.id, token);
    return hash ? this.lookup(hash) : null;
  }
  /** @param {string} hash */
  lookup(hash) {
    const row = this.db.one(`SELECT m.id,m.name,m.role,m.revision FROM logins l
      JOIN members m ON m.id=l.member WHERE l.hash=? AND m.active=1 AND m.revision=l.revision AND m.key_hash IS NOT NULL`, hash);
    return row && { ...memberInfo(row), hash };
  }
  /** @param {Actor} actor */
  logout(actor) {
    this.db.write(() => {
      this.db.run("DELETE FROM logins WHERE hash=?", actor.hash);
      this.db.audit(actor.id, "logout");
    });
  }
  /** @param {Actor} actor @param {unknown} proof */
  verify(actor, proof) {
    const row = this.db.one("SELECT key_hash FROM members WHERE id=? AND active=1 AND revision=?", actor.id, actor.revision);
    check(row && matches(secretHash("member", this.id, proof), optionalLabel(row.key_hash)), "verify_key", 403);
  }
  /** @param {Actor} actor */
  currentAdmin(actor) {
    requireAdmin(actor);
    const current = actor.hash && this.lookup(actor.hash);
    check(current && current.id === actor.id && current.revision === actor.revision, "unauthorized", 401);
    requireAdmin(current);
    return current;
  }
  /** @param {Actor} actor @param {unknown} proof */
  authorizeAdmin(actor, proof) {
    const current = this.currentAdmin(actor);
    if (this.requireAdminProof || proof !== undefined) this.verify(current, proof);
  }
  /** @param {Actor} actor @param {{version: number, proof?: string}} body */
  guard(actor, body) {
    this.authorizeAdmin(actor, body.proof);
    check(this.db.team().version === body.version, "conflict", 409);
  }

  /** @param {Actor} actor */
  self(actor) {
    const { id, name } = this.db.team();
    return { team: { id, name }, member: memberInfo(actor), policy: { requireAdminProof: this.requireAdminProof } };
  }
  /** @param {{id: string}} actor @param {string} id @param {Right} [action] */
  project(actor, id, action = "view") {
    const p = this.db.one(`SELECT ${projectFields},g.bits ${assignedProjects} AND unlikely(p.id=?)`, actor.id, id);
    check(p && permits(integer(p.bits), "view"), "missing", 404);
    const grant = grantedProject(p);
    check(permits(grant.bits, action), "forbidden", 403);
    return grant;
  }
  /** @param {string} member */
  reviewerProjects(member) {
    return new Set(this.db.all(`SELECT g.project ${assignedProjects} AND ${reviewing} AND EXISTS (
      SELECT 1 FROM members WHERE id=? AND active=1 AND key_hash IS NOT NULL
    )`, member, member).map(row => label(row.project)));
  }
  /** @param {Actor} actor @param {{approval: boolean, bits: number, id: string}} project */
  reviewerAvailable(actor, project) {
    if (!project.approval || !permits(project.bits, "prompt")) return null;
    return !!this.db.one(`SELECT 1 ${reviewerSource} AND g.project=? AND g.member!=? LIMIT 1`, project.id, actor.id);
  }
  /** @param {string} project @param {string} member */
  otherReviewers(project, member) {
    return this.db.all(`SELECT g.member ${reviewerSource} AND g.project=? AND g.member!=? LIMIT 2`, project, member);
  }
  /** @param {Actor} actor @param {import("./protocol/contract.mjs").Query<"projects">} [query] */
  projects(actor, query = {}) {
    const filter = search(query, ["p.device", "p.name"]);
    const visible = assignedProjects + " AND (g.bits&1)=1";
    const pending = query.reviews === "pending";
    const eligible = visible + (pending ? ` AND ${reviewing} AND EXISTS (SELECT 1 ${pendingReviews})` : "");
    const source = eligible + filter.sql;
    const args = [actor.id, ...filter.args];
    const result = page(this.db, actor, query, {
      kind: "projects", target: ["mine", pending], fields: projectFields + ",g.bits," + reviewCount + " AS reviews", source, args,
    });
    const complete = !result.page.next && !query.before && !query.after;
    // Count both totals in one pass over grants. A pending-only list omits
    // projects with zero reviews. Search limits the project count alone,
    // so the badge still covers every request this login can review.
    const badge = `coalesce(sum(${reviewCount}),0)`;
    const match = filter.sql && ` FILTER (WHERE 1${filter.sql})`;
    const counts = complete ? {
      total: result.items.length,
      reviews: query.q ? this.db.one(`SELECT ${badge} AS n ${visible}`, actor.id)?.n
        : result.items.reduce((n, row) => n + integer(row.reviews), 0),
    } : this.db.one(`SELECT count(*)${match} AS total,${badge} AS reviews ${eligible}`, ...filter.args, actor.id);
    return {
      page: result.page, total: integer(counts?.total), reviews: integer(counts?.reviews),
      items: result.items.map(row => {
        const reviews = integer(row.reviews);
        return { ...grantedProject(row), ...(reviews ? { reviews } : {}) };
      }),
    };
  }

  /** @param {Actor} actor @param {import("./protocol/contract.mjs").Query<"members">} [query] */
  members(actor, query = {}) {
    requireAdmin(actor);
    const filter = search(query, ["m.name"]);
    const result = page(this.readers.members, actor, query, {
      kind: "members", fields: memberFields, source: memberSource + " WHERE 1" + filter.sql, args: filter.args,
    });
    const administrators = integer(this.db.one("SELECT count(*) AS n FROM members WHERE role='admin' AND active=1 AND key_hash IS NOT NULL")?.n);
    const asOf = Date.now();
    return { ...result, version: this.db.team().version, administrators, items: result.items.map(row => memberEntry(row, asOf)) };
  }

  /** @param {Actor} actor @param {string} id */
  memberRow(actor, id) {
    requireAdmin(actor);
    const member = this.db.one("SELECT " + memberFields + " " + memberSource + " WHERE m.id=?", id);
    check(member, "missing", 404);
    return member;
  }

  /** @param {Actor} actor @param {string} id */
  memberStatus(actor, id) {
    const row = this.memberRow(actor, id);
    const asOf = Date.now();
    return { version: this.db.team().version, asOf, member: memberEntry(row, asOf) };
  }

  // The project editor reads exactly one grant and the very same member
  // impact guard as the directory editor. Both use one sparse write path.
  /** @param {Actor} actor @param {string} id @param {string} projectId */
  grant(actor, id, projectId) {
    const member = this.memberRow(actor, id);
    const row = this.db.one(`SELECT ${projectFields},coalesce(g.bits,0) AS bits
      ${allProjects} AND unlikely(p.id=?)`, id, projectId);
    check(row, "missing", 404);
    return {
      version: this.db.team().version, member: memberEntry(member),
      project: grantedProject(member.active ? row : { ...row, bits: 0 }),
    };
  }

  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Query<"grants">} [query]
   */
  grants(actor, id, query = {}) {
    const member = this.memberRow(actor, id);
    const filter = search(query, ["p.device", "p.name"]);
    const assigned = query.access === "granted";
    const result = page(this.db, actor, query, {
      kind: "projects", target: ["grants", id, integer(member.revision), assigned], fields: projectFields + ",coalesce(g.bits,0) AS bits",
      source: (assigned ? assignedProjects : allProjects) + (assigned && !member.active ? " AND 0" : "") + filter.sql,
      args: [id, ...filter.args],
    });
    return {
      ...result, version: this.db.team().version, member: memberEntry(member),
      items: result.items.map(row => grantedProject(member.active ? row : { ...row, bits: 0 })),
    };
  }

  /** @param {Actor} actor @param {import("./protocol/contract.mjs").Query<"devices">} [query] */
  devices(actor, query = {}) {
    requireAdmin(actor);
    const filter = search(query, ["p.device", "p.name"]);
    const enrolled = query.enrolled === "true";
    const result = page(this.db, actor, query, {
      kind: "projects", target: ["devices", enrolled],
      fields: deviceFields,
      source: deviceSource + " WHERE p.active=1" + (enrolled ? " AND p.host_hash IS NOT NULL" : "") + filter.sql,
      args: filter.args,
    });
    const asOf = Date.now();
    return { ...result, version: this.db.team().version, items: result.items.map(row => deviceEntry(row, asOf)) };
  }

  /** @param {Actor} actor @param {string} projectId */
  device(actor, projectId) {
    requireAdmin(actor);
    // The issue and its audit entry commit together. Distinguish renewals
    // even within one millisecond, independently of directory pagination.
    const row = this.db.one(`SELECT ${deviceFields},coalesce(mine.bits,0) AS bits,
      (SELECT version FROM audit WHERE target=p.id AND action IN ('register_project','renew_registration','reset_host')
        ORDER BY seq DESC LIMIT 1) AS issued
      ${deviceSource} LEFT JOIN grants mine INDEXED BY project_grants ON mine.project=p.id AND mine.member=?
      WHERE unlikely(p.id=?) AND p.active=1`, actor.id, projectId);
    check(row, "missing", 404);
    const asOf = Date.now();
    const project = deviceEntry(row, asOf);
    return { version: this.db.team().version, asOf, enrollmentVersion: optionalInteger(row.issued), memberId: actor.id,
      bits: project.enrolled ? integer(row.bits) : 0, project };
  }

  /**
   * @param {Actor} actor
   * @param {string} projectId
   * @param {import("./protocol/contract.mjs").Query<"projectMembers">} [query]
   */
  projectMembers(actor, projectId, query = {}) {
    requireAdmin(actor);
    const project = this.db.one(`SELECT ${projectFields} FROM projects p
      WHERE p.id=? AND p.active=1 AND p.host_hash IS NOT NULL`, projectId);
    check(project, "missing", 404);
    const filter = search(query, ["m.name"]);
    const result = page(this.db, actor, query, {
      kind: "members", target: [projectId, integer(project.revision)],
      fields: "m.id,m.name,m.role,m.revision,m.created,g.bits",
      source: `FROM grants g INDEXED BY project_grants JOIN members m ON m.id=g.member
        WHERE g.project=? AND (g.bits&1)=1 AND m.active=1 AND m.key_hash IS NOT NULL` + filter.sql,
      args: [projectId, ...filter.args],
    });
    return {
      ...result, projectId, projectRevision: integer(project.revision), version: this.db.team().version, owner: projectOwner(project),
      items: result.items.map(row => ({ ...memberInfo(row), bits: integer(row.bits) })),
    };
  }

  /** @param {Actor} actor @param {AuditQuery} [query] */
  auditPage(actor, query = {}) {
    this.currentAdmin(actor);
    let filter = auditSearch(query);
    // The live activity view refreshes its first page during every burst.
    // Audit rows only append. For a sparse result, re-read those sequence
    // numbers and new entries under the same filter and current authority.
    // The key binds the filter to a login and directory version. Keep no
    // names, search terms or display rows. Ignore uncommitted snapshots.
    /** @type {number | undefined} */
    let extra;
    let key, head = 0;
    let events = filter.exact ? auditById : "audit a";
    const tables = [];
    if (!query.before && !query.after && filter.sql && !this.db.db.isTransaction) {
      const snapshot = this.db.one(
        "SELECT version,(SELECT coalesce(max(seq),0) FROM audit) AS latest FROM team WHERE singleton=1");
      const version = integer(snapshot?.version);
      head = integer(snapshot?.latest);
      key = digest(JSON.stringify([actor.id, actor.revision, actor.hash, version, query.q, query.labels]));
      const prior = this.auditWindows.get(key);
      if (prior && head >= prior.head && head - prior.head <= AUDIT_DELTA) {
        // Only the same directory version and unchanged log can reuse
        // every match without repeating the directory search.
        if (head === prior.head) filter = { sql: "", args: [] };
        // Keep one statement shape for all page sizes. NULL matches no key.
        const rows = Array.from({ length: limits.page + 1 }, (_, i) => prior.rows[i] ?? null);
        tables.push(auditWindow);
        filter.args.unshift(...rows, head, head - prior.head, prior.head);
        events = "selected a";
      }
    }
    if (filter.named) tables.push(filter.named);
    // Hint the unique ID lookups even if statistics describe one member.
    const result = page(this.readers.audit, actor, query, {
      kind: "audit", target: query.labels, prefix: tables.length ? "WITH " + tables.join(",") + " " : "",
      onExtra: row => { extra = integer(row.seq); },
      fields: auditFields,
      source: `FROM ${events}
        LEFT JOIN members m ON unlikely(a.actor=m.id)
        LEFT JOIN members person ON unlikely(person.id=a.target)
        LEFT JOIN projects p ON unlikely(p.id=a.target)
        LEFT JOIN members related ON unlikely(related.id=a.related_member)
        WHERE 1` + filter.sql, args: filter.args,
    });
    const { items } = result;
    if (key) {
      this.auditWindows.delete(key);
      // Keep one lookahead sequence to prove there is another page even
      // when no new event matches. Dense pages are cheap to read directly.
      // Skip a cold read that observed an append after its snapshot.
      if ((items[0]?.seq ?? 0) <= head && (!extra || head - extra > AUDIT_DELTA)) {
        const rows = items.map(row => row.seq);
        if (extra) rows.push(extra);
        if (this.auditWindows.size >= AUDIT_WINDOWS) {
          const oldest = this.auditWindows.keys().next();
          if (!oldest.done) this.auditWindows.delete(oldest.value);
        }
        this.auditWindows.set(key, { head, rows });
      }
    }
    return { items, page: result.page };
  }

  bump() { this.db.run("UPDATE team SET version=version+1"); }
  /** @param {string} issuer @param {string} subject @param {TicketKind} kind */
  issueCode(issuer, subject, kind) {
    const code = issue(kind, this.id);
    const expires = Date.now() + INVITE_LIFETIME;
    this.db.run("DELETE FROM invitations WHERE kind=? AND subject=?", kind, subject);
    this.db.run("INSERT INTO invitations VALUES(?,?,?,?,?)", digest(code), subject, issuer, kind, expires);
    return { code, expires };
  }
  /** @param {string} issuer @param {string} subject */
  issueInvitation(issuer, subject) {
    const { code, expires } = this.issueCode(issuer, subject, "invite");
    const row = this.db.one(`SELECT revision,(SELECT count(*) FROM grants WHERE member=m.id) AS n
      FROM members m WHERE m.id=?`, subject);
    return { code, expires, grantCount: integer(row?.n), memberRevision: integer(row?.revision), version: this.db.team().version };
  }
  /** @param {TicketKind} kind @param {string} code */
  inspectInvitation(kind, code) {
    const hash = secretHash(kind, this.id, code);
    const ticket = hash && this.db.one(`SELECT i.* FROM invitations i JOIN members m ON i.issuer=m.id
      WHERE i.hash=? AND i.kind=? AND i.expires>? AND m.active=1 AND m.role='admin' AND m.key_hash IS NOT NULL`, hash, kind, Date.now());
    check(ticket && hash, "bad_invite", 401);
    return { hash, issuer: label(ticket.issuer), subject: label(ticket.subject), expires: integer(ticket.expires) };
  }
  /** @param {TicketKind} kind @param {string} code */
  redeem(kind, code) {
    const ticket = this.inspectInvitation(kind, code);
    this.db.run("DELETE FROM invitations WHERE hash=?", ticket.hash);
    return ticket;
  }

  /** @param {string | null} id @param {string[]} keys */
  grantRows(id, keys) {
    const rows = this.db.all(`SELECT p.id,p.revision,p.owner,coalesce(g.bits,0) AS bits
      FROM json_each(?) ids JOIN projects p ON p.id=ids.value
      LEFT JOIN grants g ON g.project=p.id AND g.member=?
      WHERE p.active=1 AND p.host_hash IS NOT NULL`, JSON.stringify(keys), id);
    return rows.map(row => ({
      id: label(row.id), revision: integer(row.revision), owner: optionalLabel(row.owner), bits: integer(row.bits),
    }));
  }
  /** @param {unknown} grants @param {string | null} [id] */
  inspectSelection(grants, id = null) {
    check(initialGrants.is(grants));
    const keys = Object.keys(grants);
    const rows = this.grantRows(id, keys);
    const projects = new Map(rows.map(item => [item.id, item]));
    const invalid = keys.filter(key => {
      const choice = grants[key], row = projects.get(key);
      checkedMask(choice.bits);
      return !row || row.revision !== choice.projectRevision || row.owner !== choice.ownerId;
    });
    return { rows, invalid, missing: rows.length !== keys.length };
  }
  /** @param {Actor} actor @param {import("./protocol/contract.mjs").Body<"checkInvitation">} body */
  checkInvitation(actor, body) {
    requireAdmin(actor);
    const { invalid } = this.inspectSelection(body.initialGrants);
    return { memberId: actor.id, invalid, version: this.db.team().version };
  }
  /** @param {Actor} actor @param {Invitation} body @param {Effects} [outcome] */
  invite(actor, body, outcome = {}) {
    exact(body, ["proof","operationId","name","initialGrants"]);
    requestId(body.operationId);
    return this.db.write(() => {
      this.authorizeAdmin(actor, body.proof);
      const name = text(body.name);
      const login = identity(name);
      // This is a stable lookup key, never a credential. Scope it to the
      // issuing account and team. A retry cannot name a second recipient.
      const id = digest(JSON.stringify(["invite", this.id, actor.id, body.operationId])).slice(0, 32);
      const prior = this.db.one(`SELECT name,active,role,revision,key_hash IS NOT NULL AS activated,
        (SELECT count(*) FROM grants WHERE member=m.id) AS grantCount FROM members m WHERE id=?`, id);
      const grants = body.initialGrants ?? {};
      const keys = Object.keys(grants);
      if (prior) {
        check(prior.name === name && prior.active && prior.role === "member" &&
          prior.revision === 1 + Number(flag(prior.activated)) && keys.length === prior.grantCount, "conflict", 409);
        const original = this.db.one(`SELECT seq,request_id,version FROM audit WHERE target=? AND actor=? AND action='invite'
          ORDER BY seq LIMIT 1`, id, actor.id);
        check(original, "conflict", 409);
        // An unbound device deletes grants without advancing every member
        // revision. The original audit rows prevent an empty or substituted
        // selection from masquerading as the original request.
        const events = original.request_id
          ? this.db.all("SELECT target FROM audit WHERE request_id=? AND related_member=? AND action='invite_grant'", original.request_id, id)
          : this.db.all("SELECT target FROM audit WHERE version=? AND related_member=? AND action='invite_grant'", original.version, id);
        check(events.length === keys.length && events.every(event => Object.hasOwn(grants, label(event.target))), "conflict", 409);
        if (keys.length) {
          const { rows, invalid } = this.inspectSelection(grants, id);
          check(!invalid.length && rows.every(row => row.bits === grants[row.id].bits), "conflict", 409);
          // A member edit clears contacts before it advances the directory
          // version. Compare audit order to include that intervening change.
          check(!this.db.one(`SELECT 1 FROM json_each(?) ids JOIN audit a ON a.target=ids.value
            WHERE a.seq>? AND a.action IN ('assign_owner','clear_owner','reset_host','revoke_project') LIMIT 1`,
          JSON.stringify(keys), original.seq), "conflict", 409);
        }
        // Never persist, return again or rotate the one-time code on retry.
        outcome.replayed = true;
        return { id, name, version: integer(original.version), memberRevision: 1, grantCount: keys.length, code: null, expires: null };
      }
      check(!this.db.one("SELECT 1 FROM members WHERE login=?", login), "duplicate_member", 409);
      if (body.initialGrants !== undefined) {
        const { missing, invalid } = this.inspectSelection(body.initialGrants);
        check(!missing, "missing", 404);
        check(!invalid.length, "conflict", 409);
      }
      this.db.run("INSERT INTO members(id,name,login,role,active,revision,key_hash,created) VALUES(?,?,?,'member',1,1,NULL,?)",
        id, name, login, Date.now());
      // Grants only become effective when a valid candidate activates the
      // account. A replaced workspace or one invalid mask cancels everything.
      if (keys.length) this.db.run(`INSERT INTO grants(member,project,bits)
        SELECT ?,key,json_extract(value,'$.bits') FROM json_each(?)`, id, JSON.stringify(grants));
      this.bump();
      this.db.audit(actor.id, "invite", id);
      for (const projectId of keys) this.db.audit(actor.id, "invite_grant", projectId, id);
      return { id, name, ...this.issueInvitation(actor.id, id) };
    });
  }
  /** @param {import("./protocol/contract.mjs").Body<"join">} body */
  join(body) {
    exact(body, ["name","code"]);
    const login = identity(body.name);
    return this.db.write(() => {
      const ticket = this.inspectInvitation("invite", body.code);
      const row = this.db.one("SELECT * FROM members WHERE id=? AND login=? AND active=1 AND key_hash IS NULL", ticket.subject, login);
      check(row, "bad_invite", 401);
      // A lost reply must not consume the invitation. A retry replaces the
      // previous candidate and only a digest is ever stored.
      const key = issue("member", this.id);
      const expires = Math.min(ticket.expires, Date.now() + CLAIM_LIFETIME);
      this.db.run("DELETE FROM member_claims WHERE member=?", row.id);
      this.db.run("INSERT INTO member_claims(member,member_rev,invite,key_hash,expires) VALUES(?,?,?,?,?)",
        row.id, row.revision, ticket.hash, digest(key), expires);
      this.db.audit(null, "prepare_join", label(row.id));
      return { key, name: label(row.name), expires };
    });
  }

  /** @param {string} id @param {Edit["impact"]} expected @param {Effects} outcome */
  checkImpact(id, expected, outcome) {
    exact(expected, ["queued", "running", "revision"]);
    const current = this.db.one("SELECT " + workCounts + " FROM members m WHERE m.id=?", id);
    check(current && current.work_revision === expected.revision && current.running === expected.running &&
      current.queued === expected.queued, "conflict", 409);
    // A reviewer can have many approvals from the same author. Preserve
    // the original audience once per state. Only a running turn updates
    // a transcript and needs its thread ID.
    const fields = "project,member,state,CASE WHEN state='running' THEN thread END AS thread";
    const affected = this.db.all(`SELECT ${fields} FROM jobs INDEXED BY member_queue WHERE ${authored}
      UNION SELECT ${fields} FROM jobs INDEXED BY reviewer_queue WHERE ${approved}`, id, id);
    outcome.affected = affected.map(item => ({
      project: label(item.project), member: label(item.member), state: label(item.state), thread: optionalLabel(item.thread),
    }));
  }

  /** @param {string} id @param {boolean} credentials @param {Effects} [outcome] */
  invalidate(id, credentials, outcome = {}) {
    this.db.run("DELETE FROM logins WHERE member=?", id);
    this.db.run("DELETE FROM member_claims WHERE member=?", id);
    this.db.run("UPDATE jobs SET rejection_reason=NULL WHERE member=? AND state='rejected' AND rejection_reason IS NOT NULL", id);
    if (credentials) this.db.run("DELETE FROM invitations WHERE subject=? OR issuer=?", id, id);
    // Never revive a pre-change task after a regrant. The author of a
    // request interrupted by a reviewer's access change can see the outcome.
    this.db.run(`UPDATE jobs INDEXED BY member_queue
      SET state=CASE WHEN state='running' OR approver=? THEN 'interrupted' ELSE 'blocked' END,
        issue='permissions_changed',prompt='' WHERE ${authored}`, id, id);
    this.db.run(`UPDATE jobs INDEXED BY reviewer_queue SET state='interrupted',issue='permissions_changed'
      WHERE ${approved}`, id);
    this.db.run("UPDATE members SET revision=revision+1 WHERE id=?", id);
    // A project contact must remain active and explicitly authorized.
    outcome.clearedOwners = this.db.all(`UPDATE projects SET owner=NULL WHERE owner=? AND NOT EXISTS (
      SELECT 1 FROM members m JOIN grants g ON g.member=m.id WHERE m.id=? AND m.active=1
        AND m.key_hash IS NOT NULL AND (g.bits&1)=1 AND g.project=projects.id
    ) RETURNING id`, id, id).map(row => label(row.id));
    return outcome.clearedOwners;
  }
  protectAdmins() {
    check(this.db.one("SELECT 1 FROM members WHERE active=1 AND role='admin' AND key_hash IS NOT NULL"), "last_admin", 409);
  }
  // The administration UI may have read several separate grant pages.
  // Compare every selected row in this transaction before changing any
  // mask. A host replacement, reassigned contact or changed grant must
  // still conflict even if the member or number of jobs looks unchanged.
  /** @param {string} id @param {GrantEdits} edits */
  updateGrants(id, edits) {
    const keys = Object.keys(edits);
    const rows = this.grantRows(id, keys);
    check(rows.length === keys.length, "conflict", 409);
    const remove = [];
    /** @type {Record<string, number>} */
    const set = {};
    for (const row of rows) {
      const change = edits[row.id];
      check(row.revision === change.projectRevision && row.owner === change.ownerId &&
        row.bits === change.before, "conflict", 409);
      if (row.bits === change.bits) continue;
      if (checkedMask(change.bits)) set[row.id] = change.bits;
      else remove.push(row.id);
    }
    if (remove.length) this.db.run("DELETE FROM grants WHERE member=? AND project IN (SELECT value FROM json_each(?))",
      id, JSON.stringify(remove));
    const added = Object.keys(set).length;
    if (added) this.db.run(`INSERT INTO grants(member,project,bits) SELECT ?,key,value FROM json_each(?) WHERE 1
      ON CONFLICT(member,project) DO UPDATE SET bits=excluded.bits`, id, JSON.stringify(set));
    return added + remove.length;
  }
  /** @param {Actor} actor @param {string} id @param {Edit} body @param {Effects} [outcome] */
  edit(actor, id, body, outcome = {}) {
    check(memberEdit.is(body));
    const account = "account" in body ? body.account : undefined;
    const grants = "grants" in body ? body.grants : undefined;
    return this.db.write(() => {
      // Account changes affect the whole directory, including the last
      // administrator. Grant-only writes target one observed membership.
      if (account) this.guard(actor, { version: account.version, proof: body.proof });
      else this.authorizeAdmin(actor, body.proof);
      const old = this.db.one("SELECT * FROM members WHERE id=?", id);
      check(old, "missing", 404);
      check(old.revision === body.memberRevision && (old.active || account), "conflict", 409);
      check(actor.id !== id || !grants, "self_grant", 403);
      this.checkImpact(id, body.impact, outcome);
      const enabled = account ? Number(account.active) : old.active;
      const role = enabled ? account?.role ?? old.role : "member";
      const previous = this.reviewerProjects(id);
      let grantUpdates = 0;
      if (!enabled || !old.active) {
        // Suspension retires access. Re-enrolling an old, disabled profile
        // must never revive a grant left over from an earlier installation.
        grantUpdates += integer(this.db.run("DELETE FROM grants WHERE member=?", id).changes);
      }
      if (grants) grantUpdates += this.updateGrants(id, grants);
      // A form or an API client may submit the current grants unchanged.
      // Do not interrupt an in-flight model turn or end logins in that case.
      if (!grantUpdates && enabled === old.active && role === old.role) {
        outcome.unchanged = true;
        return { id, memberRevision: old.revision, changed: false, version: this.db.team().version, invitation: null };
      }
      this.db.run(`UPDATE members SET role=?,active=?,key_hash=CASE WHEN ? THEN key_hash ELSE NULL END WHERE id=?`,
        role, enabled, enabled, id);
      this.protectAdmins();
      const cleared = this.invalidate(id, !enabled || !old.active, outcome);
      outcome.reviewCoverage = previous.symmetricDifference(this.reviewerProjects(id));
      for (const project of cleared) this.db.audit(actor.id, "clear_owner", project, id);
      if (old.role !== role) this.db.run("DELETE FROM invitations WHERE issuer=?", id);
      this.bump();
      this.db.audit(actor.id, enabled ? "permissions" : "disable", id);
      // Re-enabling is a new enrollment. Never make an old credential valid again.
      const invitation = enabled && !old.active ? { id, name: label(old.name), ...this.issueInvitation(actor.id, id) } : null;
      return { id, memberRevision: old.revision + 1, changed: true, version: this.db.team().version, invitation };
    });
  }
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"resetMember">} body
   * @param {Effects} [outcome]
   */
  reset(actor, id, body, outcome = {}) {
    exact(body, ["version","proof","impact"]);
    return this.db.write(() => {
      this.guard(actor, body);
      check(actor.id !== id, "self_reset", 403);
      const member = this.db.one("SELECT * FROM members WHERE id=? AND active=1", id);
      check(member, "missing", 404);
      this.checkImpact(id, body.impact, outcome);
      outcome.reviewCoverage = this.reviewerProjects(id);
      this.db.run("UPDATE members SET key_hash=NULL WHERE id=?", id);
      this.protectAdmins();
      const cleared = this.invalidate(id, true, outcome);
      for (const project of cleared) this.db.audit(actor.id, "clear_owner", project, id);
      this.bump();
      this.db.audit(actor.id, "reset_key", id);
      return { id, name: label(member.name), ...this.issueInvitation(actor.id, id) };
    });
  }

  // Access to the local operator account is required. Never expose over HTTP.
  /** @param {string} adminName @param {import("./database").SaveKey} [saveKey] */
  recover(adminName, saveKey) {
    return this.db.write(() => {
      const member = this.db.one("SELECT * FROM members WHERE login=?", identity(adminName));
      check(enabledAdmin(member), "missing", 404);
      const key = issue("member", this.id);
      const id = label(member.id);
      this.db.run("UPDATE members SET key_hash=? WHERE id=?", digest(key), id);
      this.invalidate(id, true);
      this.bump();
      this.db.audit(null, "recovery", id);
      saveKey?.(key);
      return key;
    });
  }
}

module.exports = { Membership, projectInfo, grantedProject, requireAdmin };
