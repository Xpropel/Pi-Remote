"use strict";
const fs = require("node:fs");
const { randomBytes, createHash } = require("node:crypto");
const { ensureParent, syncParent, sameRevision } = require("./metadata");
const { normalizeSession, tombstone, count } = require("./catalogRows");
const { safeId } = require("./util");

const APPLICATION = 0x50495253; // PIRS
const SCHEMA = 1;
const revision = () => randomBytes(12).toString("base64url");

// Keep each computer's catalog separate. Deleting a row must scrub its
// title, path and search text in the same commit, including on free pages.
// A short rollback journal avoids retaining earlier previews in a WAL.
const schema = `
  CREATE TABLE catalog (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    account TEXT NOT NULL, device TEXT NOT NULL,
    revision TEXT NOT NULL, total INTEGER NOT NULL CHECK(total>=0),
    access TEXT, imported TEXT, proof TEXT CHECK(proof IS NULL OR length(proof)=64)
  ) STRICT;
  CREATE TABLE entries (
    id TEXT PRIMARY KEY, modified INTEGER NOT NULL CHECK(modified>=0),
    gone INTEGER NOT NULL CHECK(gone IN (0,1)),
    visible INTEGER NOT NULL DEFAULT 1 CHECK(visible IN (0,1)),
    tag TEXT NOT NULL, body TEXT, weight INTEGER NOT NULL CHECK(weight>=0),
    CHECK((gone=0 AND body IS NOT NULL) OR (gone=1 AND body IS NULL AND weight=0))
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX recent ON entries(modified DESC, id, tag, weight) WHERE gone=0 AND visible=1;
  -- Keep literal search data tightly packed in the same order as a page.
  -- A search does not walk the much larger, unordered JSON records.
  CREATE TABLE terms (
    modified INTEGER NOT NULL, id TEXT NOT NULL, words TEXT NOT NULL,
    PRIMARY KEY(modified DESC,id)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER forget_terms AFTER UPDATE ON entries
    WHEN old.gone=0 AND old.visible=1 AND (new.gone=1 OR new.visible=0 OR old.modified<>new.modified)
    BEGIN DELETE FROM terms WHERE modified=old.modified AND id=old.id; END;
  CREATE INDEX retired ON entries(modified) WHERE gone=1;
  PRAGMA application_id=${APPLICATION};
  PRAGMA user_version=${SCHEMA};
`;

function unavailable(code) {
  return Object.assign(new Error("The session catalog could not be opened safely"), { code });
}

function fileInfo(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw unavailable("catalog_file");
  return stat;
}

function transaction(db, write) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

// 128 * 6 parameters is below even SQLite's older 999-parameter
// ceiling. Both statements share the caller's transaction and revision.
// Single edits never parse the large SQL or allocate a parameter array.
const BLOCK = 128;
function prepareWriter(db, n = 1) {
  return {
    db, group: null,
    row: db.prepare(`INSERT INTO entries(id, modified, gone, tag, body, weight)
      VALUES ${Array(n).fill("(?,?,?,?,?,?)").join(",")} ON CONFLICT(id) DO UPDATE SET
      modified=excluded.modified, gone=excluded.gone,
      visible=CASE WHEN excluded.gone=1 THEN entries.visible ELSE 1 END, tag=excluded.tag,
      body=excluded.body, weight=excluded.weight`),
    search: db.prepare(`INSERT OR REPLACE INTO terms(modified, id, words)
      VALUES ${Array(n).fill("(?,?,?)").join(",")}`),
  };
}

// NUL separators cannot introduce a visible cross-field match. The
// literal index never contains ciphertext or a concealed first message.
function searchable(row) {
  return (row.name + "\0" + row.cwd + "\0" + (row.firstMessageEnc ? "" : row.firstMessage)).toLowerCase();
}

function put(writer, tag, row) {
  if (row.deleted) {
    writer.row.run(row.id, row.updatedAt, 1, tag, null, 0);
    return;
  }
  const terms = searchable(row);
  writer.row.run(row.id, row.updatedAt, 0, tag, JSON.stringify(row), Buffer.byteLength(terms));
  writer.search.run(row.updatedAt, row.id, terms);
}

function putRows(writer, tag, rows) {
  let offset = 0;
  if (rows.length >= BLOCK) {
    const group = writer.group ??= prepareWriter(writer.db, BLOCK);
    const entries = [], search = [];
    for (; offset + BLOCK <= rows.length; offset += BLOCK) {
      entries.length = search.length = 0;
      for (let i = offset; i < offset + BLOCK; i++) {
        const row = rows[i];
        if (row.deleted) {
          entries.push(row.id, row.updatedAt, 1, tag, null, 0);
          continue;
        }
        const words = searchable(row);
        entries.push(row.id, row.updatedAt, 0, tag, JSON.stringify(row), Buffer.byteLength(words));
        search.push(row.updatedAt, row.id, words);
      }
      group.row.run(...entries);
      // Only mixed blocks need individual term writes. Fully retired
      // blocks are scrubbed by the same trigger as a single deletion.
      if (search.length === BLOCK * 3) group.search.run(...search);
      else for (let i = 0; i < search.length; i += 3) writer.search.run(search[i], search[i + 1], search[i + 2]);
    }
  }
  for (; offset < rows.length; offset++) put(writer, tag, rows[offset]);
}

function unpack(record) {
  if (!record) return null;
  if (record.gone) return { kind: "session", id: record.id, deleted: true, updatedAt: record.modified };
  return JSON.parse(record.body);
}

function snapshot(file) {
  const stat = fileInfo(file);
  if (!stat) return null;
  const bytes = fs.readFileSync(file);
  if (!sameRevision(stat, fileInfo(file))) throw unavailable("catalog_changed");
  return { stat, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

// The previous append-only index merged records by timestamp. Perform
// that operation exactly once. All new writes have explicit transactions.
// Do not silently drop a corrupted line while replacing the only copy.
function importRows(source) {
  const latest = new Map();
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row?.kind !== "session" || !safeId(row.id)) throw new Error();
      const old = latest.get(row.id);
      if (!old || row.updatedAt == null || old.updatedAt == null ||
          Number(row.updatedAt) >= Number(old.updatedAt)) latest.set(row.id, row);
    }
  } catch {
    throw unavailable("catalog_source_invalid");
  }
  for (const [id, row] of latest) {
    const at = count(row.updatedAt);
    latest.set(id, row.deleted ? tombstone(id, at) :
      normalizeSession(row, { clearedAt: row.clearedAt }, Number.MAX_SAFE_INTEGER, at));
  }
  return latest;
}

function initialize(db, account, device, source, rows) {
  const tag = revision();
  transaction(db, () => {
    db.exec(schema);
    const insert = prepareWriter(db);
    const records = [...rows.values()];
    putRows(insert, tag, records);
    let total = 0;
    for (const row of records) if (!row.deleted) total++;
    db.prepare("INSERT INTO catalog(singleton, account, device, revision, total, imported) VALUES(1, ?, ?, ?, ?, ?)").run(account, device, tag, total, source?.hash || null);
  });
}

function finishImport(db, state, file, source, rows) {
  if (source) {
    if (state.imported !== source.hash) throw unavailable("catalog_conflict");
    // Check the on-disk database and each projected record before
    // retiring the old index. A crash after COMMIT simply resumes here.
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok" ||
        db.prepare("SELECT count(*) AS n FROM entries").get().n !== rows.size) throw unavailable("catalog_import");
    const read = db.prepare("SELECT * FROM entries WHERE id=?");
    for (const [id, row] of rows) {
      const current = read.get(id);
      if (!current || current.modified !== row.updatedAt || current.gone !== Number(row.deleted) ||
          current.body !== (row.deleted ? null : JSON.stringify(row))) throw unavailable("catalog_import");
    }
    if (!sameRevision(source.stat, fileInfo(file)) || snapshot(file)?.hash !== source.hash) throw unavailable("catalog_changed");
    fs.unlinkSync(file);
    syncParent(file);
  }
  if (state.imported) db.exec("UPDATE catalog SET imported=NULL WHERE singleton=1");
}

// Open by an already normalized account/device path. The relay owns the
// accounts directory lease. A missing library on a read creates no file.
function openDatabase(file, account, device, create) {
  const old = file.slice(0, -".sqlite".length) + ".jsonl";
  const source = snapshot(old);
  const info = fileInfo(file);
  if (!source && !info && !create) return null;
  const rows = source ? importRows(source) : new Map();
  ensureParent(file);
  if (!info) fs.closeSync(fs.openSync(file, "wx", 0o600));
  else if (process.platform !== "win32" && (info.mode & 0o077)) fs.chmodSync(file, 0o600);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON;");
    const app = db.prepare("PRAGMA application_id").get().application_id;
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const fresh = !app && !version && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (!fresh && (app !== APPLICATION || version !== SCHEMA)) throw unavailable("catalog_version");
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-1024;");
    if (fresh) {
      initialize(db, account, device, source, rows);
      syncParent(file);
    }
    const state = db.prepare("SELECT * FROM catalog WHERE singleton=1").get();
    if (state?.account !== account || state?.device !== device) throw unavailable("catalog_owner");
    finishImport(db, state, old, source, rows);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openDatabase, transaction, revision, putRows, unpack, prepareWriter, fileInfo, unavailable };
