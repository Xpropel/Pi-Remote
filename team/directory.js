"use strict";

const { check } = require("./access");
const { label, integer, optionalLabel, optionalInteger, flag } = require("./rows");
const { role } = require("./protocol/models.mjs");

/**
 * @typedef {ReturnType<typeof import("./database").openTeam>} Database
 * @typedef {import("./rows").Row} Row
 * @typedef {import("node:sqlite").SQLOutputValue[]} Values
 * @typedef {import("./protocol/models.mjs").Member} Member
 * @typedef {import("./protocol/contract.mjs").Result<"inspectHost">["project"]} Project
 */

/** @param {Row | Member} row @returns {Member} */
function memberInfo(row) {
  check(role.is(row.role), "unavailable", 503);
  return { id: label(row.id), name: label(row.name), role: row.role, revision: integer(row.revision) };
}

/** @param {Row | Project} row @returns {Project} */
function projectInfo(row) {
  return { id: label(row.id), name: label(row.name), device: label(row.device),
    revision: integer(row.revision), approval: flag(row.approval) };
}

const projectFields = `p.id,p.device,p.name,p.revision,p.approval,p.owner,
  (SELECT name FROM members WHERE id=p.owner AND active=1 AND key_hash IS NOT NULL) AS ownerName`;
/** @param {Row} row */
function projectOwner(row) {
  const id = optionalLabel(row.owner);
  const name = optionalLabel(row.ownerName);
  return id && name ? { id, name } : null;
}

/** @param {Row} row */
const grantedProject = row => ({ ...projectInfo(row), bits: integer(row.bits), owner: projectOwner(row) });
// Directory reads and approval dialogs use the same server clock. A
// delayed maintenance sweep must not make an expired code look usable.
/** @param {unknown} expires @param {number} asOf */
function liveExpiry(expires, asOf) {
  const end = optionalInteger(expires);
  return end !== null && end > asOf ? end : null;
}

/** @param {Row} row @param {number} asOf */
const deviceEntry = (row, asOf) => ({
  ...projectInfo(row), enrolled: flag(row.enrolled), expires: liveExpiry(row.expires, asOf),
  owner: projectOwner(row), reviewers: optionalInteger(row.reviewers),
});
// Index probes for the visible page avoid scanning the team's full workload
// or returning every grant just to render the member directory.
const workCounts = `(SELECT count(*) FROM jobs WHERE member=m.id AND state='running') +
    (SELECT count(*) FROM jobs WHERE approver=m.id AND state='running') AS running,
  (SELECT count(*) FROM jobs WHERE member=m.id AND state IN ('queued','approval')) +
    (SELECT count(*) FROM jobs WHERE approver=m.id AND state='queued') AS queued,
  m.work_revision`;
// A LEFT JOIN can scan every invitation per row when ANALYZE saw only
// one pending code. The unique (kind,subject) lookup belongs to each
// displayed row and is unnecessary for the previous/next page probes.
const memberFields = `m.id,m.name,m.role,m.revision,m.created,m.active,m.key_hash IS NOT NULL AS activated,
  (SELECT expires FROM invitations WHERE kind='invite' AND subject=m.id) AS expires,
  (SELECT count(*) FROM grants WHERE member=m.id) AS grantCount,` + workCounts;
const memberSource = "FROM members m";
/** @param {Row} row @param {number} [asOf] */
const memberEntry = (row, asOf = Date.now()) => ({
  ...memberInfo(row), active: flag(row.active), activated: flag(row.activated), expires: liveExpiry(row.expires, asOf),
  grantCount: row.active ? integer(row.grantCount) : 0,
  impact: { queued: integer(row.queued), running: integer(row.running), revision: integer(row.work_revision) },
});

const auditFields = `a.seq,a.created,a.action,a.target,a.version,m.name AS actor,
  coalesce(person.name,p.name) AS targetName,related.name AS relatedMember,a.request_id AS requestId`;
const auditColumns = Object.freeze(["seq", "created", "action", "target", "version", "actor", "targetName", "relatedMember", "requestId"]);

/**
 * Avoid allocating SQLite property names for every row on a busy activity
 * page. When array results are unavailable the named row uses the same
 * checked conversion. The protocol checks IDs and labels before delivery.
 * @param {Values | Row} raw
 * @returns {import("./protocol/models.mjs").Audit}
 */
function auditEntry(raw) {
  const values = Array.isArray(raw) ? raw : auditColumns.map(name => raw[name]);
  return {
    seq: integer(values[0]), created: integer(values[1]), action: label(values[2]),
    target: optionalLabel(values[3]), version: integer(values[4]), actor: optionalLabel(values[5]),
    targetName: optionalLabel(values[6]), relatedMember: optionalLabel(values[7]), requestId: optionalLabel(values[8]),
  };
}

const memberColumns = Object.freeze([
  "id", "name", "role", "revision", "created", "active", "activated", "expires", "grantCount", "running", "queued", "work_revision",
]);

/** @param {Values | Row} raw @returns {Row} */
function memberRow(raw) {
  if (!Array.isArray(raw)) return raw;
  const [id, name, role, revision, created, active, activated, expires, grantCount, running, queued, work_revision] = raw;
  return { id, name, role, revision, created, active, activated, expires, grantCount, running, queued, work_revision };
}

/** @param {Database} db */
function directoryReaders(db) {
  /**
   * @template {Row} T
   * @param {readonly string[]} columns
   * @param {(row: Values | Row) => T} convert
   */
  function reader(columns, convert) {
    return {
      /** @type {Database["one"]} */
      one: (sql, ...args) => db.one(sql, ...args),
      /** @param {string} sql @param {...import("node:sqlite").SQLInputValue} args */
      all(sql, ...args) { return db.projected(columns, sql, ...args).map(convert); },
    };
  }
  return { audit: reader(auditColumns, auditEntry), members: reader(memberColumns, memberRow) };
}

module.exports = {
  memberInfo, projectInfo, grantedProject, projectOwner, memberEntry, deviceEntry,
  projectFields, workCounts, memberFields, memberSource, auditFields, directoryReaders,
};
