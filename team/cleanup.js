"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");
const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
const { check } = require("./access");
const { databaseFile, openTeam } = require("./database");
const { historyStates } = require("./protocol/models.mjs");

// A role, key or device change advances the corresponding revision. No
// future grant can make an older revision readable again. Do not infer
// irreversibility just because a grant or worker is currently absent.
// Select obsolete IDs using the revisions in the partial history index.
// The outer lookup keeps confirmation order without sorting task metadata.
const candidates = ` WHERE j.seq IN (
  SELECT h.seq FROM jobs h INDEXED BY history_page
  JOIN members m ON m.id=h.member JOIN projects p ON p.id=h.project
  WHERE h.state IN ('interrupted','failed','rejected','missed')
    AND (h.member_rev<m.revision OR h.project_rev<p.revision)
) AND j.state IN (SELECT value FROM json_each(?)) AND (? IS NULL OR j.updated<?)
  AND (octet_length(j.prompt)>0 OR octet_length(j.rejection_reason)>0)`;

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

function checkedFile(file) {
  const stat = name => fs.lstatSync(name, { throwIfNoEntry: false, bigint: true });
  const main = stat(file);
  check(main, "not_initialized");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const entry = suffix ? stat(file + suffix) : main;
    if (!entry) continue;
    check(entry.isFile() && entry.nlink === 1n && (process.platform === "win32" ||
      (entry.uid === BigInt(process.getuid()) && !(entry.mode & 0o077n))), "unsafe_database");
    // An immutable SQLite connection skips journals. Never inspect a
    // possibly stale main file after an unclean shutdown.
    if (suffix === "-wal" || suffix === "-journal") check(!entry.size, "pending_journal");
  }
  return [file, main.dev, main.ino, main.size, main.ctimeNs, main.mtimeNs].join("/");
}

// Only metadata and byte counts leave SQLite. Bind confirmation to this
// database, its exact candidate set and the chosen scope, not just totals.
function plan(db, identity, filter) {
  check(db.prepare("PRAGMA user_version").get().user_version === 5, "unsupported_database");
  const team = db.prepare("SELECT id,version,(SELECT max(seq) FROM audit) AS latest FROM team WHERE singleton=1").get();
  check(team, "unsupported_database");
  const hash = createHash("sha256").update(JSON.stringify(["team.cleanup/1", identity, team, filter.bindings]));
  const states = Object.fromEntries(filter.included.map(state => [state, { tasks: 0, textBytes: 0 }]));
  let tasks = 0, textBytes = 0;
  const rows = db.prepare("SELECT j.seq,j.id,j.fingerprint,j.state,j.revision,j.updated," +
    "j.member_rev,j.project_rev,m.revision AS member,p.revision AS project," +
    "octet_length(j.prompt)+coalesce(octet_length(j.rejection_reason),0) AS bytes " +
    "FROM jobs j JOIN members m ON m.id=j.member JOIN projects p ON p.id=j.project" +
    candidates + " ORDER BY j.seq");
  for (const row of rows.iterate(...filter.bindings)) {
    hash.update(JSON.stringify(row));
    tasks++;
    textBytes += row.bytes;
    check(Number.isSafeInteger(textBytes), "unsafe_database");
    states[row.state].tasks++;
    states[row.state].textBytes += row.bytes;
  }
  return { before: filter.before, states, tasks, textBytes, confirmation: tasks ? hash.digest("hex") : null };
}

function cleanupTeam(dir, { before, states, confirm } = {}) {
  const filter = selection(before, states);
  check(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory(), "not_initialized");
  const file = databaseFile(dir);
  const locks = acquireDataDirLock(path.dirname(file));
  try {
    const identity = checkedFile(file);
    const source = pathToFileURL(file);
    source.searchParams.set("immutable", "1");
    const db = new DatabaseSync(source.href, { readOnly: true, allowExtension: false });
    let preview;
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
      preview = plan(db, identity, filter);
    } finally { db.close(); }
    const notice = "Shared messages and existing backups stay intact. SQLite may reuse the space without shrinking the file.";
    if (confirm === undefined) return {
      status: "preview", ...preview,
      notice: "Make a private backup with team backup --out NEW_FILE before clearing any text. " + notice,
    };
    check(!!confirm && preview.confirmation === confirm && checkedFile(file) === identity, "stale_cleanup");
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
