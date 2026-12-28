"use strict";
const fs = require("node:fs");
const { randomBytes, createHash } = require("node:crypto");
const { ensureParent, syncParent, sameRevision } = require("./metadata");
const { normalizeSession, tombstone, count, isLiveSession, validCount } = require("./catalogRows");
const { safeId } = require("./util");

/**
 * @import { DatabaseSync, StatementSync, SQLInputValue, SQLOutputValue } from "node:sqlite"
 * @import { CatalogRow, LiveSession, SessionInput } from "./catalogRows"
 * @typedef {Readonly<Record<string, SQLOutputValue>>} SqlRow
 * @typedef {{db: DatabaseSync, group: Writer | null, row: StatementSync, search: StatementSync}} Writer
 * @typedef {{stat: import("node:fs").Stats, bytes: Buffer, hash: string}} Snapshot
 * @typedef {SessionInput & {kind: "session", deleted?: unknown, clearedAt?: unknown}} LegacySession
 * @typedef {Readonly<{revision: string, total: number, access: string | null, proof: string | null}>} CatalogState
 * @typedef {SqlRow & CatalogState & {account: string, device: string}} CatalogHeader
 */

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

/** @param {string} code */
function unavailable(code) {
  return Object.assign(new Error("The session catalog could not be opened safely"), { code });
}

/** @param {string} file */
function fileInfo(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw unavailable("catalog_file");
  return stat;
}

/**
 * COMMIT follows the callback immediately. All writes must be synchronous.
 * @template T
 * @param {DatabaseSync} db @param {() => T & (T extends PromiseLike<unknown> ? never : unknown)} write
 * @returns {T}
 */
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
/** @param {DatabaseSync} db @param {number} [n] @returns {Writer} */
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
/** @param {LiveSession} row */
function searchable(row) {
  return (row.name + "\0" + row.cwd + "\0" + (row.firstMessageEnc ? "" : row.firstMessage)).toLowerCase();
}

/** @param {Writer} writer @param {string} tag @param {CatalogRow} row */
function put(writer, tag, row) {
  if (row.deleted) {
    writer.row.run(row.id, row.updatedAt, 1, tag, null, 0);
    return;
  }
  const terms = searchable(row);
  writer.row.run(row.id, row.updatedAt, 0, tag, JSON.stringify(row), Buffer.byteLength(terms));
  writer.search.run(row.updatedAt, row.id, terms);
}

/** @param {Writer} writer @param {string} tag @param {readonly CatalogRow[]} rows */
function putRows(writer, tag, rows) {
  let offset = 0;
  if (rows.length >= BLOCK) {
    const group = writer.group ??= prepareWriter(writer.db, BLOCK);
    /** @type {SQLInputValue[]} */
    const entries = [];
    /** @type {SQLInputValue[]} */
    const search = [];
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

// The primary key and ordering timestamp are authoritative. A valid
// JSON value alone cannot prove this is the requested live session.
/** @param {SqlRow} record @returns {LiveSession} */
function liveSession(record) {
  if (typeof record.body !== "string") throw unavailable("catalog_invalid");
  /** @type {unknown} */
  let row;
  try { row = JSON.parse(record.body); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw unavailable("catalog_invalid");
  }
  if (!isLiveSession(row) || row.id !== record.id || row.updatedAt !== record.modified) {
    throw unavailable("catalog_invalid");
  }
  return row;
}

/** @param {SqlRow | null | undefined} record @returns {CatalogRow | null} */
function unpack(record) {
  if (!record) return null;
  if (record.gone === 0) return liveSession(record);
  const { id, modified } = record;
  if (record.gone !== 1 || record.body !== null || typeof id !== "string" || !safeId(id) ||
      !validCount(modified) || !modified) throw unavailable("catalog_invalid");
  return { kind: "session", id, deleted: true, updatedAt: modified };
}

/** @param {SqlRow | undefined} row @returns {row is SqlRow & CatalogState} */
function validState(row) {
  return !!row && validCount(row.total) && typeof row.revision === "string" && /^[A-Za-z0-9_-]{16}$/.test(row.revision) &&
    (row.access === null || (typeof row.access === "string" && /^[a-f0-9]{32}$/.test(row.access))) &&
    (row.proof === null || (typeof row.proof === "string" && /^[a-f0-9]{64}$/.test(row.proof)));
}

/** @param {SqlRow | undefined} row @returns {row is CatalogHeader} */
function validHeader(row) {
  return validState(row) && typeof row.account === "string" && !!row.account &&
    typeof row.device === "string" && !!row.device;
}

/** @param {string} file @returns {Snapshot | null} */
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
/** @param {Snapshot} source @returns {CatalogRow[]} */
function importRows(source) {
  /** @type {Map<string, LegacySession>} */
  const latest = new Map();
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      /** @type {unknown} */
      const row = JSON.parse(line);
      if (!isLegacySession(row)) throw new Error();
      const old = latest.get(row.id);
      if (!old || row.updatedAt == null || old.updatedAt == null ||
          Number(row.updatedAt) >= Number(old.updatedAt)) latest.set(row.id, row);
    }
  } catch {
    throw unavailable("catalog_source_invalid");
  }
  // Release each raw record as its normalized replacement is built.
  const records = [];
  for (const [id, row] of latest) {
    latest.delete(id);
    const at = count(row.updatedAt);
    records.push(row.deleted ? tombstone(id, at) :
      normalizeSession(row, { clearedAt: row.clearedAt }, Number.MAX_SAFE_INTEGER, at));
  }
  return records;
}

/** @param {unknown} row @returns {row is LegacySession} */
function isLegacySession(row) {
  return !!row && typeof row === "object" && "kind" in row && row.kind === "session" &&
    "id" in row && typeof row.id === "string" && safeId(row.id);
}

/**
 * @param {DatabaseSync} db @param {string} account @param {string} device
 * @param {Snapshot | null} source @param {readonly CatalogRow[]} records
 */
function initialize(db, account, device, source, records) {
  const tag = revision();
  transaction(db, () => {
    db.exec(schema);
    const insert = prepareWriter(db);
    putRows(insert, tag, records);
    let total = 0;
    for (const row of records) if (!row.deleted) total++;
    db.prepare("INSERT INTO catalog(singleton, account, device, revision, total, imported) VALUES(1, ?, ?, ?, ?, ?)").run(account, device, tag, total, source?.hash || null);
  });
}

/**
 * @param {DatabaseSync} db @param {CatalogHeader} state @param {string} file
 * @param {Snapshot | null} source @param {readonly CatalogRow[]} rows
 */
function finishImport(db, state, file, source, rows) {
  if (source) {
    if (state.imported !== source.hash) throw unavailable("catalog_conflict");
    // Check the on-disk database and each projected record before
    // retiring the old index. A crash after COMMIT simply resumes here.
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
        db.prepare("SELECT count(*) AS n FROM entries").get()?.n !== rows.length) throw unavailable("catalog_import");
    const read = db.prepare("SELECT * FROM entries WHERE id=?");
    for (const row of rows) {
      const current = read.get(row.id);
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
/**
 * @overload
 * @param {string} file @param {string} account @param {string} device @param {true} create
 * @returns {DatabaseSync}
 */
/**
 * @overload
 * @param {string} file @param {string} account @param {string} device @param {boolean} [create]
 * @returns {DatabaseSync | null}
 */
/** @param {string} file @param {string} account @param {string} device @param {boolean} [create] */
function openDatabase(file, account, device, create) {
  const old = file.slice(0, -".sqlite".length) + ".jsonl";
  const source = snapshot(old);
  const info = fileInfo(file);
  if (!source && !info && !create) return null;
  const rows = source ? importRows(source) : [];
  ensureParent(file);
  if (!info) fs.closeSync(fs.openSync(file, "wx", 0o600));
  else if (process.platform !== "win32" && (info.mode & 0o077)) fs.chmodSync(file, 0o600);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON;");
    const app = db.prepare("PRAGMA application_id").get()?.application_id;
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    const fresh = app === 0 && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (!fresh && (app !== APPLICATION || version !== SCHEMA)) throw unavailable("catalog_version");
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-1024;");
    if (fresh) {
      initialize(db, account, device, source, rows);
      syncParent(file);
    }
    const state = db.prepare("SELECT * FROM catalog WHERE singleton=1").get();
    if (!state || state.account !== account || state.device !== device) throw unavailable("catalog_owner");
    if (!validHeader(state)) throw unavailable("catalog_invalid");
    finishImport(db, state, old, source, rows);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// quick_check only verifies SQLite's storage. The directory and search
// pages can still disagree after an interrupted manual repair. Compare
// each projection to the same encoder used for publication. Read words as
// a blob because the text deliberately contains NUL field separators.
/** @param {DatabaseSync} db @param {number} total */
function verifyEntries(db, total) {
  const records = db.prepare(`SELECT e.*, CAST(t.words AS BLOB) AS words FROM entries e
    LEFT JOIN terms t ON t.id=e.id AND t.modified=e.modified`);
  let visible = 0;
  for (const record of records.iterate()) {
    if (typeof record.tag !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(record.tag) ||
        (record.visible !== 0 && record.visible !== 1)) throw unavailable("catalog_invalid");
    const row = unpack(record);
    if (!row) throw unavailable("catalog_invalid");
    if (row.deleted) {
      if (record.words !== null || record.weight !== 0) throw unavailable("catalog_invalid");
      continue;
    }
    const projected = normalizeSession(row, row, Number.MAX_SAFE_INTEGER, row.updatedAt);
    if (JSON.stringify(projected) !== record.body) throw unavailable("catalog_invalid");
    const words = Buffer.from(searchable(row));
    if (record.weight !== words.length || (record.visible ?
        !(record.words instanceof Uint8Array) || !words.equals(record.words) : record.words !== null)) throw unavailable("catalog_invalid");
    if (record.visible) visible++;
  }
  if (visible !== total || db.prepare("SELECT count(*) AS n FROM terms").get()?.n !== total) {
    throw unavailable("catalog_invalid");
  }
}

// Inspect only closed copies. A live opener may create an empty file,
// import old rows, upgrade a schema or attempt journal recovery.
/**
 * @template T
 * @param {string} file @param {number} application @param {number} version
 * @param {(db: DatabaseSync) => T} inspect @returns {T}
 */
function inspectClosedDatabase(file, application, version, inspect) {
  const before = fileInfo(file);
  if (!before || before.size < 100 || ["-journal", "-wal", "-shm"].some(suffix => fileInfo(file + suffix))) {
    throw unavailable("catalog_offline");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const header = Buffer.alloc(20);
    if (!sameRevision(before, fs.fstatSync(fd)) || fs.readSync(fd, header, 0, 20, 0) !== 20 ||
        header.toString("latin1", 0, 16) !== "SQLite format 3\u0000" || header[18] !== 1 || header[19] !== 1) {
      throw unavailable("catalog_offline");
    }
  } finally { fs.closeSync(fd); }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;");
    if (db.prepare("PRAGMA application_id").get()?.application_id !== application ||
        db.prepare("PRAGMA user_version").get()?.user_version !== version ||
        db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") throw unavailable("catalog_invalid");
    const result = inspect(db);
    if (!sameRevision(before, fileInfo(file))) throw unavailable("catalog_changed");
    return result;
  } finally { db.close(); }
}

/** @param {string} file */
function inspectCatalog(file) {
  return inspectClosedDatabase(file, APPLICATION, SCHEMA, db => {
    const row = db.prepare("SELECT * FROM catalog WHERE singleton=1").get();
    if (!validHeader(row)) throw unavailable("catalog_invalid");
    const old = file.slice(0, -".sqlite".length) + ".jsonl";
    const source = snapshot(old);
    if (source && source.hash !== row.imported) throw unavailable("catalog_conflict");
    verifyEntries(db, row.total);
    return row;
  });
}

/** @param {string} file */
function inspectLegacyCatalog(file) {
  const source = snapshot(file);
  if (!source) throw unavailable("catalog_source_invalid");
  importRows(source);
}

module.exports = {
  inspectLegacyCatalog, openDatabase, transaction, revision, putRows, unpack, liveSession, validState,
  prepareWriter, fileInfo, unavailable, inspectCatalog, inspectClosedDatabase,
};
