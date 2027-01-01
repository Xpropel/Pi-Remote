"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
const { check, TeamError } = require("./access");
const { backupTeam, databaseFile, openTeam, SCHEMA_VERSION } = require("./database");
const { inventory } = require("./backup-report");
const { snapshotFile, verifySnapshot } = require("./snapshot");

/** @param {string} file */
function identity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino].join("/");
}

// All current migrations are additive. Existing rows, including saved
// receipts and audit entries, must match on every pre-existing column.
// Use a primary-key probe instead of sorting or exporting whole tables.
const tablesByVersion = [
  ["team", "members", "logins", "projects", "grants", "invitations", "files", "threads", "jobs", "messages", "audit"],
  ["thread_requests"],
  ["decision_requests"],
  ["member_claims", "deletion_requests"],
  ["usage_days"],
];

/** @param {unknown} name */
function column(name) {
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_]*$/i.test(name)) throw new TeamError("unsupported_database");
  return '"' + name + '"';
}

/** @param {import("node:sqlite").DatabaseSync} db @param {number} version */
function checkExistingRows(db, version) {
  check(tablesByVersion.length === SCHEMA_VERSION, "unsupported_database");
  for (const table of tablesByVersion.slice(0, version).flat()) {
    const columns = db.prepare(`PRAGMA later.table_info(${table})`).all();
    const keys = columns.filter(field => field.pk).map(field => column(field.name));
    check(keys.length > 0, "unsupported_database");
    const match = keys.map(key => `a.${key}=b.${key}`).join(" AND ");
    // With early ANALYZE statistics a LEFT JOIN can scan the entire live
    // table per saved row, even for integer primary keys. A scalar lookup
    // returns NULL for a missing key, 0 for a change and 1 for a match.
    const same = columns.filter(field => !field.pk).map(field => {
      const name = column(field.name);
      return `a.${name} IS b.${name}`;
    }).join(" AND ") || "1";
    const verified = db.prepare(`SELECT
      (SELECT count(*) FROM later.${table})=(SELECT count(*) FROM main.${table}) AS sameCount,
      NOT EXISTS(SELECT 1 FROM later.${table} a
        WHERE (SELECT ${same} FROM main.${table} b WHERE ${match}) IS NOT 1) AS sameRows`).get();
    check(verified?.sameCount === 1 && verified.sameRows === 1, "upgrade_mismatch");
  }
}

/**
 * The grand total cannot detect a reply assigned to the wrong day,
 * project or member revision. Check the v5 backfill against the old
 * completion timestamps. No prior token or price measurements exist.
 * @param {import("node:sqlite").DatabaseSync} db
 */
function checkUsageBackfill(db) {
  const mismatch = db.prepare(`WITH previous AS (
    SELECT j.project, j.project_rev, j.member, j.member_rev,
        m.created - m.created % 86400000 AS day, count(*) AS replies
      FROM later.messages m JOIN later.jobs j ON m.job=j.id
      WHERE j.state='done' AND m.role='assistant'
      GROUP BY j.project, j.project_rev, j.member, j.member_rev, day
    )
    SELECT 1 FROM previous p LEFT JOIN main.usage_days u
      USING (project, project_rev, member, member_rev, day)
    WHERE p.replies IS NOT u.replies OR u.reported<>0 OR u.priced<>0
       OR u.input<>0 OR u.output<>0 OR u.cache_read<>0 OR u.cache_write<>0 OR u.estimated_usd_micros<>0
    LIMIT 1`).get();
  check(!mismatch, "upgrade_mismatch");
}

/**
 * Publish the old schema first. The service lock spans the asynchronous
 * SQLite backup, the write transaction, its verification and writer close.
 * No worker or queue processing is started during maintenance.
 * @param {string} dir
 * @param {string} dest
 */
async function upgradeTeam(dir, dest) {
  check(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory(), "not_initialized");
  const file = databaseFile(dir);
  const locks = acquireDataDirLock(path.dirname(file));
  try {
    const writer = openTeam(dir, { migrate: false });
    try {
      const original = identity(file);
      const revision = () => writer.one("PRAGMA main.data_version")?.data_version;
      const before = revision();
      await backupTeam(dir, dest);
      const snapshot = snapshotFile(dest);
      try {
        // Attach the completed backup read-only. All comparisons run in
        // SQLite, so an upgrade never materializes the conversation in JS.
        writer.db.prepare("ATTACH DATABASE ? AS later").run(snapshot.url);
        const saved = inventory(writer.db, "later");
        return writer.write(() => {
          check(original === identity(file) && revision() === before &&
            writer.schemaVersion() === saved.schema, "upgrade_changed");
          if (saved.schema < SCHEMA_VERSION) writer.migrateSchema();
          const current = inventory(writer.db, "main");
          check(isDeepStrictEqual(current, { ...saved, schema: SCHEMA_VERSION }), "upgrade_mismatch");
          checkExistingRows(writer.db, saved.schema);
          if (saved.schema < 5) checkUsageBackfill(writer.db);
          verifySnapshot(snapshot);
          check(original === identity(file), "upgrade_changed");
          return {
            status: saved.schema < SCHEMA_VERSION ? "upgraded" : "current",
            fromSchema: saved.schema, current, backupVerified: true,
          };
        });
      } catch (error) {
        if (error instanceof TeamError) throw error;
        throw new TeamError("upgrade_failed");
      }
    } finally { writer.close(); }
  } finally { releaseDataDirLock(locks); }
}

module.exports = { upgradeTeam };
