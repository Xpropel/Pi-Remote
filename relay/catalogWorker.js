"use strict";
// Only the import coordinator can create this worker. Hold one SQLite
// write transaction while the relay continues to read the old catalog.
// A pending transaction rolls back on an explicit veto or worker exit.
const { parentPort } = require("node:worker_threads");
const { CatalogStore } = require("./catalogStore");
const { openDatabase, revision } = require("./catalogDatabase");
const { catalogPage, DATA_LIMITS } = require("./api/contract.mjs");
const { withinScope, validObservation } = require("./catalogRows");
const { canonicalCwd } = require("./devicePaths");

let current;
function finish(ok, reason) {
  const job = current;
  current = null;
  try {
    if (job.transaction) job.db.exec(ok ? "COMMIT" : "ROLLBACK");
  } catch {
    ok = false;
    reason = "write_failed";
    try { job.db.exec("ROLLBACK"); } catch {}
  } finally { job.db?.close(); }
  parentPort.postMessage({ id: job.id, type: "done", ok, reason });
}

function prepare(message) {
  const { id, file, version, accountId, header, scope, projects, protectedIds, parts, stamp } = message;
  const job = current = { id, transaction: false };
  const sessions = [];
  let lastId = message.inventoryAfter;
  const workspaces = new Map();
  for (const chunk of parts) {
    const rows = JSON.parse(Buffer.from(chunk).toString("utf8"));
    if (!catalogPage.is({ ...header, sessions: rows })) return finish(false, "bad_args");
    for (const row of rows) {
      if (!validObservation(row)) return finish(false, "bad_args");
      if (header.inventory) {
        if (typeof lastId !== "string" || row.id <= lastId) return finish(false, "batch_mismatch");
        lastId = row.id;
      }
      let cwd = workspaces.get(row.cwd);
      if (cwd === undefined) workspaces.set(row.cwd, cwd = canonicalCwd(row.cwd, scope.platform));
      row.cwd = cwd;
      sessions.push(row);
    }
  }
  if (sessions.length !== header.batch.total) return finish(false, "batch_mismatch");
  job.db = openDatabase(file, accountId, header.deviceId, false);
  if (!job.db) return finish(false, "stale_revision");
  // No cache spill: dirty pages do not need an exclusive lock before
  // COMMIT. A competing local cleanup is never allowed to lose its write.
  job.db.exec("PRAGMA cache_spill=OFF; PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
  job.transaction = true;
  const store = new CatalogStore(file, job.db);
  if (store.revision !== version || store.access !== (message.policy?.revision ?? null)) return finish(false, "stale_revision");
  store.bind(message.policy);
  const blocked = new Set(protectedIds);
  const now = Date.now();
  const result = store.plan({
    ...header, sessions, stamp,
    canRemove: sessionId => !blocked.has(sessionId),
    allowRestore: row => withinScope(scope, projects, row),
  }, now, scope);
  if (!result.ok) return finish(false, result.reason);
  const { rows, delta, ...summary } = result;
  const token = rows.length ? revision() : version;
  // Large observations often change just one file. Return only the
  // affected IDs up to the existing patch limit, never session bodies.
  if (rows.length && rows.length <= DATA_LIMITS.catalogReplacements) {
    summary.changedIds = rows.map(row => row.id);
  }
  // Bind the proof to the same commit as the observed rows. Files left
  // behind by partial coverage or a live room disqualify this snapshot.
  if (header.inventory) summary.lastId = lastId;
  const proof = stamp && store.total + delta === (header.inventory?.total ?? sessions.length) ? stamp : null;
  if (rows.length) store.stage(rows, delta, now, token, proof);
  else if (proof && proof !== store.proof) {
    const saved = store.sql("UPDATE catalog SET proof=? WHERE revision=?").run(proof, version);
    if (saved.changes !== 1) return finish(false, "stale_revision");
  }
  parentPort.postMessage({ type: "prepared", id, summary, token });
}

if (parentPort) parentPort.on("message", message => {
  if (message.type === "decide") {
    if (current?.id === message.id) finish(message.ok, message.reason);
    return;
  }
  if (current) throw new Error("Overlapping imports");
  try { prepare(message); }
  catch { finish(false, "write_failed"); }
});
