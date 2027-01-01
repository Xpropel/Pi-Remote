"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { snapshotFile, openSnapshot, verifySnapshot } = require("./snapshot");
const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
const { check, TeamError } = require("./access");
const { databaseFile, openTeam } = require("./database");
const { historyStates } = require("./protocol/models.mjs");

// A role, key or device change advances the corresponding revision. No
// future grant can make an older revision readable again. Do not infer
// irreversibility just because a grant or worker is currently absent.
// Select obsolete IDs using the revisions in the partial history index.
// The outer lookup keeps confirmation order without sorting task metadata.
// Early statistics can make SQLite scan both directories for every
// task. Drive both passes from the jobs and probe each revision by ID.
/** @param {"h" | "j"} job */
const revisions = job => ` CROSS JOIN members m ON unlikely(m.id=${job}.member)
  CROSS JOIN projects p ON unlikely(p.id=${job}.project)`;
const candidates = ` WHERE j.seq IN (
  SELECT h.seq FROM jobs h INDEXED BY history_page${revisions("h")}
  WHERE h.state IN ('interrupted','failed','rejected','missed')
    AND (h.member_rev<m.revision OR h.project_rev<p.revision)
) AND j.state IN (SELECT value FROM json_each(?)) AND (? IS NULL OR j.updated<?)
  AND (octet_length(j.prompt)>0 OR octet_length(j.rejection_reason)>0)`;

/** @param {string | undefined} before @param {readonly string[]} [states] */
function selection(before, states = historyStates) {
  check(Array.isArray(states) && states.length && states.length === new Set(states).size &&
    states.every(state => historyStates.includes(state)), "cleanup_filter");
  let cutoff = null;
  if (before !== undefined) {
    check(/^\d{4}-\d{2}-\d{2}$/.test(before), "cleanup_filter");
    cutoff = Date.parse(before + "T00:00:00.000Z");
    check(Number.isFinite(cutoff) && new Date(cutoff).toISOString().slice(0, 10) === before, "cleanup_filter");
  }
  const included = historyStates.filter(state => states.includes(state));
  return { before: before ?? null, included, bindings: [JSON.stringify(included), cutoff, cutoff] };
}

// Only metadata and byte counts leave SQLite. Bind confirmation to this
// database, its exact candidate set and the chosen scope, not just totals.
/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {string} identity
 * @param {ReturnType<typeof selection>} filter
 */
function plan(db, identity, filter) {
  check(db.prepare("PRAGMA user_version").get()?.user_version === 5, "unsupported_database");
  const team = db.prepare("SELECT id,version,(SELECT max(seq) FROM audit) AS latest FROM team WHERE singleton=1").get();
  check(team, "unsupported_database");
  const hash = createHash("sha256").update(JSON.stringify(["team.cleanup/1", identity, team, filter.bindings]));
  const states = Object.fromEntries(filter.included.map(state => [state, { tasks: 0, textBytes: 0 }]));
  let tasks = 0, textBytes = 0;
  const rows = db.prepare("SELECT j.seq,j.id,j.fingerprint,j.state,j.revision,j.updated," +
    "j.member_rev,j.project_rev,m.revision AS member,p.revision AS project," +
    "octet_length(j.prompt)+coalesce(octet_length(j.rejection_reason),0) AS bytes " +
    "FROM jobs j" + revisions("j") +
    candidates + " ORDER BY j.seq");
  for (const row of rows.iterate(...filter.bindings)) {
    if (typeof row.state !== "string" || !Object.hasOwn(states, row.state) ||
        typeof row.bytes !== "number" || !Number.isSafeInteger(row.bytes) || row.bytes < 0) {
      throw new TeamError("unsafe_database");
    }
    hash.update(JSON.stringify(row));
    tasks++;
    textBytes += row.bytes;
    check(Number.isSafeInteger(textBytes), "unsafe_database");
    states[row.state].tasks++;
    states[row.state].textBytes += row.bytes;
  }
  return { before: filter.before, states, tasks, textBytes, confirmation: tasks ? hash.digest("hex") : null };
}

/**
 * @param {string} dir
 * @param {{before?: string, states?: readonly string[], confirm?: string}} [options]
 */
function cleanupTeam(dir, { before, states, confirm } = {}) {
  const filter = selection(before, states);
  check(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory(), "not_initialized");
  const file = databaseFile(dir);
  const locks = acquireDataDirLock(path.dirname(file));
  try {
    const source = snapshotFile(file, "not_initialized");
    const { identity } = source;
    const db = openSnapshot(source);
    let preview;
    try { preview = plan(db, identity, filter); }
    finally { db.close(); }
    verifySnapshot(source, "stale_cleanup");
    const notice = "Shared messages and existing backups stay intact. SQLite may reuse the space without shrinking the file.";
    if (confirm === undefined) return {
      status: "preview", ...preview,
      notice: "Make a private backup with team backup --out NEW_FILE before clearing any text. " + notice,
    };
    check(!!confirm && preview.confirmation === confirm, "stale_cleanup");
    const writer = openTeam(path.dirname(file), { migrate: false });
    try {
      return writer.write(() => {
        const current = plan(writer.db, identity, filter);
        check(current.confirmation === confirm, "stale_cleanup");
        const changed = writer.run("UPDATE jobs AS j SET prompt='',rejection_reason=NULL" + candidates, ...filter.bindings);
        check(changed.changes === current.tasks, "stale_cleanup");
        writer.audit(null, "clear_private_tasks");
        return { status: "cleared", before: current.before, states: current.states, tasks: current.tasks,
          textBytes: current.textBytes, notice };
      });
    } finally { writer.close(); }
  } finally { releaseDataDirLock(locks); }
}

module.exports = { cleanupTeam };
