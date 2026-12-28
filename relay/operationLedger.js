"use strict";
const fs = require("node:fs");
const { ensureParent, syncParent } = require("./metadata");
const { transaction, fileInfo, inspectClosedDatabase } = require("./catalogDatabase");

const APPLICATION = 1346982479;
const VERSION = 1;
const MAX_RECEIPTS = 50000;

// The durable part is deliberately small. No plaintext key, credentials,
// device, paths or setting values reach the operation table. A commit
// without a final receipt is never retried implicitly after a restart.
/** @param {string} file */
function openLedger(file) {
  ensureParent(file);
  const prior = fileInfo(file);
  if (!prior) fs.closeSync(fs.openSync(file, "wx", 0o600));
  else if (process.platform !== "win32" && (prior.mode & 0o077)) fs.chmodSync(file, 0o600);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      transaction(db, () => db.exec(`
        CREATE TABLE operations(
          ref TEXT PRIMARY KEY, intent TEXT NOT NULL, deadline INTEGER NOT NULL, outcome TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX expiry ON operations(deadline);
        PRAGMA application_id=${APPLICATION};
        PRAGMA user_version=${VERSION};
      `));
      syncParent(file);
    } else if (version !== VERSION || db.prepare("PRAGMA application_id").get()?.application_id !== APPLICATION) {
      throw new Error("Unrecognized operation ledger");
    }
    return {
      db,
      expire: db.prepare(`DELETE FROM operations WHERE ref IN
        (SELECT ref FROM operations INDEXED BY expiry WHERE deadline<=?
         AND ref NOT IN (SELECT value FROM json_each(?)) ORDER BY deadline LIMIT 512)`),
      read: db.prepare("SELECT intent, outcome FROM operations WHERE ref=?"),
      counters: db.prepare(`SELECT total_changes() AS writes, data_version AS external,
        EXISTS(SELECT 1 FROM operations INDEXED BY expiry WHERE deadline<=?) AS due FROM pragma_data_version`),
      size: db.prepare("SELECT count(*) AS n FROM operations"),
      reserve: db.prepare("INSERT INTO operations VALUES(?,?,?,'pending')"),
      release: db.prepare("DELETE FROM operations WHERE ref=? AND outcome='pending'"),
      finish: db.prepare("UPDATE operations SET outcome=?, deadline=max(deadline,?) WHERE ref=? AND outcome='pending'"),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// The table is optional until the first file or settings edit. A
// pending record is valid and must keep preventing automatic replay.
// Check the columns in insert order and the index used for expiry.
/** @param {string} file */
function inspectOperations(file) {
  inspectClosedDatabase(file, APPLICATION, VERSION, db => {
    const table = db.prepare("PRAGMA table_list(operations)").get();
    const columns = db.prepare("PRAGMA table_info(operations)").all();
    const order = ["ref", "intent", "deadline", "outcome"];
    const expiry = db.prepare("PRAGMA index_info(expiry)").all();
    if (!table?.strict || !table.wr || columns.length !== order.length ||
        columns.some((col, i) => col.name !== order[i] || col.notnull !== 1 ||
          col.type !== (i === 2 ? "INTEGER" : "TEXT") || col.pk !== (i === 0 ? 1 : 0)) ||
        expiry.length !== 1 || expiry[0].name !== "deadline") throw new Error("Invalid operation table");

    // Return a flag only. Do not materialize identifiers or settings in
    // the maintenance process, even for an incomplete record.
    if (db.prepare("SELECT 1 FROM operations INDEXED BY expiry LIMIT 1 OFFSET ?").get(MAX_RECEIPTS)) {
      throw new Error("Operation table exceeds capacity");
    }
    const invalid = db.prepare(`SELECT 1 FROM operations WHERE
      deadline NOT BETWEEN 1 AND 9007199254740991 OR
      length(ref)<>64 OR octet_length(ref)<>64 OR ref GLOB '*[^0-9a-f]*' OR
      length(intent)<>64 OR octet_length(intent)<>64 OR intent GLOB '*[^0-9a-f]*' OR
      length(outcome) NOT BETWEEN 1 AND 80 OR length(outcome)<>octet_length(outcome) OR
      outcome NOT GLOB '[a-z]*' OR outcome GLOB '*[^a-z0-9_]*' LIMIT 1`).get();
    if (invalid) throw new Error("Invalid operation receipts");
  });
}

module.exports = { MAX_RECEIPTS, openLedger, inspectOperations };
