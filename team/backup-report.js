"use strict";

const { check, TeamError } = require("./access");
const { SCHEMA_VERSION, verifyDatabase } = require("./database");
const { snapshotFile, openSnapshot, verifySnapshot } = require("./snapshot");

/** @typedef {import("node:sqlite").DatabaseSync} Connection */
/** @typedef {"main" | "later"} Schema */

// All SQL below is fixed by this module. Comparisons happen inside SQLite.
// Only bounded aggregates may pass to the caller or the command output.
/**
 * @param {Connection} db
 * @param {string} sql
 * @returns {Record<string, number>}
 */
function totals(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  const row = statement.get();
  if (!row) throw new TeamError("invalid_backup");
  /** @type {Record<string, number>} */
  const result = {};
  for (const [name, value] of Object.entries(row)) {
    if (typeof value !== "bigint" || value < 0n) throw new TeamError("invalid_backup");
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new TeamError("backup_counts_too_large");
    result[name] = Number(value);
  }
  return result;
}

/** @param {Connection} db @param {Schema} schema @param {number} version */
function usage(db, schema, version) {
  // The same retained, completed assistant replies are counted by the v5
  // migration. Older databases do not contain per-reply provider metrics.
  if (version < 5) {
    // Read the covering (job,role) index and look up each assistant's
    // job once, even when the backup's statistics describe a single job.
    const { replies } = totals(db, `SELECT count(*) AS replies FROM ${schema}.messages m
      WHERE m.role='assistant' AND (SELECT state FROM ${schema}.jobs WHERE id=m.job)='done'`);
    return { replies, reported: 0, priced: 0,
      input: null, output: null, cacheRead: null, cacheWrite: null, estimatedUsdMicros: null };
  }
  const row = totals(db, `SELECT coalesce(sum(replies),0) AS replies, coalesce(sum(reported),0) AS reported,
    coalesce(sum(priced),0) AS priced, coalesce(sum(input),0) AS input, coalesce(sum(output),0) AS output,
    coalesce(sum(cache_read),0) AS cacheRead, coalesce(sum(cache_write),0) AS cacheWrite,
    coalesce(sum(estimated_usd_micros),0) AS estimatedUsdMicros FROM ${schema}.usage_days`);
  return { replies: row.replies, reported: row.reported, priced: row.priced,
    input: row.reported ? row.input : null, output: row.reported ? row.output : null,
    cacheRead: row.reported ? row.cacheRead : null, cacheWrite: row.reported ? row.cacheWrite : null,
    estimatedUsdMicros: row.priced ? row.estimatedUsdMicros : null };
}

/** @param {Connection} db @param {Schema} schema */
function inventory(db, schema) {
  const version = totals(db, `PRAGMA ${schema}.user_version`).user_version;
  check(version >= 1 && version <= SCHEMA_VERSION, "unsupported_database");
  verifyDatabase(db, schema);
  const { teams } = totals(db, `SELECT count(*) AS teams FROM ${schema}.team WHERE singleton=1`);
  check(teams === 1, "invalid_backup");
  const members = totals(db, `SELECT count(*) AS total, count(*) FILTER (WHERE active=1) AS active,
    count(*) FILTER (WHERE active=1 AND role='admin' AND key_hash IS NOT NULL) AS admins FROM ${schema}.members`);
  const projects = totals(db, `SELECT count(*) AS total, count(*) FILTER (WHERE active=1) AS active,
    count(*) FILTER (WHERE host_hash IS NOT NULL) AS enrolled FROM ${schema}.projects`);
  const { grants, files, messages } = totals(db, `SELECT
    (SELECT count(*) FROM ${schema}.grants) AS grants, (SELECT count(*) FROM ${schema}.files) AS files,
    (SELECT count(*) FROM ${schema}.messages) AS messages`);
  const sessions = totals(db, `SELECT count(*) AS total,
    count(*) FILTER (WHERE deleted IS NULL) AS active FROM ${schema}.threads`);
  const tasks = totals(db, `SELECT count(*) AS total,
    count(*) FILTER (WHERE state='queued') AS queued, count(*) FILTER (WHERE state='running') AS running,
    count(*) FILTER (WHERE state='approval') AS approval, count(*) FILTER (WHERE state='done') AS done,
    count(*) FILTER (WHERE state='blocked') AS blocked, count(*) FILTER (WHERE state='cancelled') AS cancelled
    FROM ${schema}.jobs`);
  return { schema: version, members, projects, grants, files, sessions, messages, tasks,
    usage: usage(db, schema, version),
    restore: { eligibleAdmins: members.admins, blockedTasks: tasks.queued + tasks.running + tasks.approval,
      grantsCleared: grants, snapshotsCleared: files, hostsToEnroll: projects.enrolled } };
}

/** @typedef {ReturnType<typeof inventory>} Inventory */

/**
 * Count matches on stable record keys. Net row counts alone miss replacing
 * one grant with another or editing the history without changing its length.
 * @param {number} before
 * @param {number} after
 * @param {Record<string, number>} matches
 */
function changes(before, after, { matched, changed }) {
  check(matched <= before && matched <= after && changed <= matched, "invalid_backup");
  return { added: after - matched, removed: before - matched, changed };
}

/** @param {Connection} db @param {Inventory} a @param {Inventory} b */
function compare(db, a, b) {
  const same = totals(db, `SELECT count(*) AS teams FROM main.team a
    JOIN later.team b ON a.singleton=b.singleton AND a.id=b.id WHERE a.singleton=1`);
  check(same.teams === 1, "different_backup_team");
  // Either snapshot may have statistics from the first few records.
  // Hint the selective key equality so SQLite probes the matching index
  // instead of scanning both tables in a nested loop.
  const members = changes(a.members.total, b.members.total, totals(db, `SELECT count(*) AS matched,
    count(*) FILTER (WHERE a.role<>b.role OR a.active<>b.active OR a.revision<>b.revision
      OR a.name<>b.name OR a.login<>b.login) AS changed
    FROM main.members a JOIN later.members b ON unlikely(a.id=b.id)`));
  const oldOwner = a.schema >= 4 ? "a.owner" : "NULL";
  const newOwner = b.schema >= 4 ? "b.owner" : "NULL";
  // Initial enrollment need not change the revision, owner or approval
  // setting. Compare only whether a host is enrolled.
  const projects = changes(a.projects.total, b.projects.total, totals(db, `SELECT count(*) AS matched,
    count(*) FILTER (WHERE a.active<>b.active OR a.approval<>b.approval OR a.revision<>b.revision
      OR a.name<>b.name OR a.device<>b.device OR ${oldOwner} IS NOT ${newOwner}
      OR (a.host_hash IS NOT NULL)<>(b.host_hash IS NOT NULL)) AS changed
    FROM main.projects a JOIN later.projects b ON unlikely(a.id=b.id)`));
  const permissions = totals(db, `SELECT count(*) AS matched,
    count(*) FILTER (WHERE a.bits<>b.bits) AS changed,
    count(*) FILTER (WHERE (a.bits & ~b.bits)<>0) AS reduced
    FROM main.grants a JOIN later.grants b ON unlikely(a.project=b.project) AND a.member=b.member`);
  const grants = changes(a.grants, b.grants, permissions);
  const sessions = changes(a.sessions.total, b.sessions.total, totals(db, `SELECT count(*) AS matched,
    count(*) FILTER (WHERE a.deleted IS NOT b.deleted OR a.title<>b.title OR a.project<>b.project) AS changed
    FROM main.threads a JOIN later.threads b ON unlikely(a.id=b.id)`));
  const oldStop = a.schema >= 2 ? "a.stop_reason" : "NULL";
  const newStop = b.schema >= 2 ? "b.stop_reason" : "NULL";
  const messages = changes(a.messages, b.messages, totals(db, `SELECT count(*) AS matched,
    count(*) FILTER (WHERE a.thread<>b.thread OR a.author<>b.author OR a.body<>b.body
      OR ${oldStop} IS NOT ${newStop}) AS changed
    FROM main.messages a JOIN later.messages b ON unlikely(a.job=b.job) AND a.role=b.role`));
  const shared = totals(db, `SELECT count(*) AS matched, count(*) FILTER (WHERE a.state<>b.state) AS changed,
    count(*) FILTER (WHERE a.state IN ('queued','running','approval')) AS pending,
    count(*) FILTER (WHERE a.state IN ('queued','running','approval')
      AND b.state NOT IN ('queued','running','approval')) AS closed,
    count(*) FILTER (WHERE a.state IN ('queued','running','approval') AND b.state='cancelled') AS cancelled
    FROM main.jobs a JOIN later.jobs b ON unlikely(a.id=b.id)`);
  const tasks = changes(a.tasks.total, b.tasks.total, shared);
  return {
    changes: { members, projects, grants, sessions, messages, tasks },
    rollback: {
      oldGrantsWithExtraRights: grants.removed + permissions.reduced,
      missingNewMessages: messages.added, oldMessagesReappearing: messages.removed,
      pendingNowClosed: shared.closed, pendingNowCancelled: shared.cancelled,
      pendingNowMissing: a.restore.blockedTasks - shared.pending,
    },
  };
}

/**
 * Compare two completed backups from the same installation, in the supplied
 * order. Neither database is opened through the normal migrating writer.
 * @param {string} file
 * @param {string} [other]
 */
function inspectTeamBackup(file, other) {
  const source = snapshotFile(file);
  const comparison = other === undefined ? undefined : snapshotFile(other);
  try {
    const db = openSnapshot(source, comparison);
    try {
      const backup = inventory(db, "main");
      const result = {
        format: "pi-remote-team-backup.v1", targetSchema: SCHEMA_VERSION, backup,
        advice: "Keep both the backup and its matching software. Restore into a fresh directory to block old pending tasks and reset access.",
      };
      if (!comparison) return result;
      const later = inventory(db, "later");
      return { ...result, comparison: later, ...compare(db, backup, later) };
    } finally {
      db.close();
      verifySnapshot(source);
      if (comparison) verifySnapshot(comparison);
    }
  } catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError("invalid_backup");
  }
}

module.exports = { inspectTeamBackup, inventory };
