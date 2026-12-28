"use strict";
const { hash } = require("node:crypto");
const { safeId } = require("./util");
const { validate, allows, sourceChanged } = require("./sessionAccess");
const { normalizeSession, tombstone, sameLibrary, observedPath, validCount } = require("./catalogRows");
const {
  openDatabase, transaction, revision, putRows, unpack, liveSession, validState, prepareWriter, fileInfo, unavailable,
} = require("./catalogDatabase");

/**
 * @import { DatabaseSync, StatementSync, SQLInputValue, SQLOutputValue } from "node:sqlite"
 * @import { Observation, CatalogRow, LiveSession, Scope } from "./catalogRows"
 * @import { SqlRow } from "./catalogDatabase"
 * @import { ImportPayload, Summary } from "./catalogImports"
 * @typedef {NonNullable<ImportPayload["policy"]> & {
 *   origin?: string | null, sourceChanges?: true | readonly string[]
 * }} Policy
 * @typedef {Readonly<Pick<Observation, "id"> & Partial<Omit<Observation, "firstMessage">> & {
 *   firstMessage?: Observation["firstMessage"] | Observation["firstMessageEnc"]
 * }>} ManifestSession
 * @typedef {{
 *   sessions: readonly ManifestSession[], removed?: readonly string[], full?: boolean, truncated?: boolean,
 *   updatedAt?: number, stamp?: string | null, replacementProof?: string | null,
 *   beforeRemove?: (ids: string[]) => boolean, canRemove?: (id: string) => boolean,
 *   allowRestore?: (row: ManifestSession) => boolean
 * }} Manifest
 * @typedef {{ok: false, reason: "cleanup_unavailable" | "bad_sessions" | "session_outside_root" |
 *   "upload_required" | "restore_unavailable" | "session_in_use"}} Failure
 * @typedef {Pick<Summary, "ok" | "written" | "tombstoned" | "restored" | "libraryChanged">} Changes
 * @typedef {Omit<Summary, "revision"> & {rows: CatalogRow[], delta: number, stamp: string | null}} Plan
 * @typedef {{id: string, modified: number}} SearchHit
 * @typedef {{end: number, hits: SearchHit[], origin?: SearchHit & {start: number}}} SearchPage
 * @typedef {{id: string, tag: string}} Tag
 * @typedef {{deleted: true, updatedAt: number} | {deleted: false, clearedAt?: number}} SessionState
 * @typedef {Pick<CatalogStore, "revision" | "total" | "read" | "readMany" | "readStates" | "readLive" | "page" | "scan" |
 *   "tags" | "search" | "position" | "visibleTotal"> & {bind?: never, proof?: never}} EmptyCatalog
 */

// One index per computer, with bounded open file handles across profiles.
// A hot device keeps statements and SQLite's page cache, never an
// unbounded JS map of every filename, title and previous revision.
const MAX_OPEN = 16;
const HEAD_ROWS = 200;
const HEAD_BYTES = 384 * 1024;
const TAG_BATCH = 1024;
const ROSTER_BATCH = 256;
const SEARCH_WINDOWS = 16;

// Match SQLite's binary id ordering (ids are restricted to ASCII).
/** @param {LiveSession} a @param {LiveSession} b */
function compare(a, b) {
  return b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** @param {LiveSession} row @param {number} length */
function packed(row, length) {
  if (row.lastModel) Object.freeze(row.lastModel);
  if (row.firstMessageEnc) Object.freeze(row.firstMessageEnc);
  return { row: Object.freeze(row), bytes: length * 2 + 128 };
}
const KEEP_DELETIONS_MS = 7 * 24 * 3600 * 1000;
const CLEANUP_BATCH = 512;

// Retain only a digest of the last verified, exhaustive observation. Never
// mark an absent file as seen just because the rest of the page matched.
// Chunking bounds the transient UTF-8 buffer for large offline imports.
/** @param {readonly ManifestSession[]} rows */
function fingerprint(rows) {
  if (rows.length < 32 || !rows.every(row => row.fileRevision)) return null;
  let parts = "";
  for (let i = 0; i < rows.length; i += 256) {
    parts += hash("sha256", JSON.stringify(rows.slice(i, i + 256)));
  }
  return hash("sha256", parts);
}

/** @type {EmptyCatalog} */
const empty = {
  revision: "empty", total: 0,
  read() { return null; },
  readMany() { return new Map(); },
  readStates() { return new Map(); },
  readLive(ids) {
    if (ids.length) throw unavailable("catalog_invalid");
    return [];
  },
  page() { return []; },
  scan() { return []; },
  tags() { return []; },
  search(start) { return { end: start, hits: [] }; },
  position() { throw unavailable("catalog_invalid"); },
  visibleTotal() { return 0; },
};
/** @param {Failure["reason"]} reason @returns {Failure} */
const missing = reason => ({ ok: false, reason });

/** @param {readonly ManifestSession[]} rows @param {readonly string[]} removed */
function invalid(rows, removed) {
  if (!Array.isArray(rows) || !Array.isArray(removed)) return true;
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} id */
  const check = id => {
    if (!safeId(id) || seen.has(id)) return true;
    seen.add(id);
    return false;
  };
  return rows.some(row => check(row?.id)) || removed.some(check);
}

/** @param {unknown} value */
function amount(value) {
  if (!validCount(value)) throw unavailable("catalog_invalid");
  return value;
}

/** @param {unknown} value */
function sessionId(value) {
  if (typeof value !== "string" || !safeId(value)) throw unavailable("catalog_invalid");
  return value;
}

/** @param {SqlRow | undefined} row @returns {SearchHit} */
function searchHit(row) {
  return { id: sessionId(row?.id), modified: amount(row?.modified) };
}

/** @param {SqlRow | SQLOutputValue[]} row @returns {Tag} */
function identity(row) {
  const id = Array.isArray(row) ? row[0] : row.id;
  const tag = Array.isArray(row) ? row[1] : row.tag;
  if (typeof tag !== "string") throw unavailable("catalog_invalid");
  return { id: sessionId(id), tag };
}

// A missing or damaged preview must not hide other names or tombstones
// from the same device. SQLite read failures still abort the whole query.
/** @param {Map<string, CatalogRow>} rows @param {SqlRow | undefined} record */
function addPreview(rows, record) {
  try {
    const row = unpack(record);
    if (row) rows.set(row.id, row);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "catalog_invalid")) throw error;
  }
}

const visibleEntry = "SELECT id, modified, gone, body FROM entries WHERE id=? AND visible=1";

class CatalogStore {
  /** @type {ReturnType<typeof packed>[]} */
  head = [];
  headBytes = 0;
  /** @type {Map<number, {scan: number, maxBytes: number, size: number}>} */
  #bounds = new Map();
  needsReload = false;
  total = 0;
  revision = "";
  /** @type {string | null} */
  access = null;
  /** @type {string | null} */
  proof = null;
  /** @type {string | null} */
  exhaustive = null;
  /** @type {Policy | null} */
  policy = null;

  /** @param {string} file @param {DatabaseSync} db */
  constructor(file, db) {
    this.file = file;
    const identity = fileInfo(file);
    if (!identity) throw unavailable("catalog_changed");
    this.identity = identity;
    this.db = db;
    /** @type {Map<string, StatementSync>} */
    this.statements = new Map();
    this.writer = prepareWriter(this.db);
    this.reload();
  }

  check() {
    const stat = fileInfo(this.file);
    if (stat?.ino !== this.identity.ino || stat?.dev !== this.identity.dev) throw unavailable("catalog_changed");
    if (this.needsReload) this.reload();
    return this;
  }

  close() {
    this.head = [];
    this.headBytes = 0;
    this.statements.clear();
    this.#bounds.clear();
    this.db.close();
  }

  /** @param {string} text */
  sql(text) {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db.prepare(text));
    return statement;
  }

  // Scope and file lifetime are independent. A withheld observation is
  // retained on disk but invisible to queries, counts, search and edits.
  // Widening a scope can never revive a hidden session without a new
  // authenticated observation. If an intermediate policy was not applied
  // (e.g. a crash), refuse to infer the intersection across that gap.
  /** @param {Policy | null} [policy] */
  bind(policy) {
    if (!policy) {
      if (this.access) throw unavailable("catalog_scope_missing");
      return this;
    }
    validate(policy);
    if (policy.revision !== this.access) {
      const tag = revision();
      transaction(this.db, () => {
        if (this.access !== policy.previous || policy.sourceChanges === true || policy.sources?.root === null) {
          this.sql("UPDATE entries SET visible=0 WHERE visible=1").run();
        } else {
          if (this.access) this.sql("UPDATE entries SET visible=0 WHERE visible=1 AND gone=1").run();
          if (policy.mode === "projects" || policy.sourceChanges?.length || policy.sources?.overrides.length) {
            const blocked = [];
            for (const row of this.sql(`SELECT id, json_extract(body,'$.cwd') AS cwd,
              json_extract(body,'$.fileRevision') AS source FROM entries WHERE visible=1 AND gone=0`).iterate()) {
              if (!row.source || !allows(policy, row.cwd) || sourceChanged(policy, row.cwd)) blocked.push(sessionId(row.id));
            }
            if (blocked.length) {
              this.sql("UPDATE entries SET visible=0 WHERE id IN (SELECT value FROM json_each(?))")
                .run(JSON.stringify(blocked));
            }
            this.sql("UPDATE entries SET visible=0 WHERE visible=1 AND gone=1").run();
          }
        }
        const updated = this.sql(`UPDATE catalog SET access=?, proof=NULL, revision=?,
          total=(SELECT count(*) FROM entries WHERE visible=1 AND gone=0) WHERE revision=?`)
          .run(policy.revision, tag, this.revision);
        if (updated.changes !== 1) throw unavailable("catalog_changed");
      });
      this.reload();
    }
    this.policy = policy;
    return this;
  }

  /** @param {string} id */
  read(id) {
    return unpack(this.sql(visibleEntry).get(id));
  }

  // Bind the device once for this roster. A short list of primary keys
  // avoids a library scan and bounds the temporary SQLite input. Keep
  // visible deletion records so older file previews cannot reappear.
  /** @param {readonly string[]} ids @returns {ReadonlyMap<string, CatalogRow>} */
  readMany(ids) {
    /** @type {Map<string, CatalogRow>} */
    const rows = new Map();
    this.#visibleRows(ids, record => addPreview(rows, record));
    return rows;
  }

  // A search hit or a change tag promises a live record at this
  // revision. Unlike optional previews, a missing entry is a failed
  // read. Order only the small key list before probing the primary key,
  // so a byte-limited consumer can stop before reading the next body.
  /** @param {readonly string[]} ids @returns {Iterable<LiveSession>} */
  *readLive(ids) {
    if (!ids.length) return;
    if (ids.length === 1) {
      const row = this.read(ids[0]);
      if (!row || row.deleted) throw unavailable("catalog_invalid");
      yield row;
      return;
    }
    const query = this.sql(`SELECT e.id, e.modified, e.body
      FROM (SELECT key, value FROM json_each(?) ORDER BY key LIMIT -1) AS wanted
      LEFT JOIN entries AS e ON e.id=wanted.value AND e.visible=1 AND e.gone=0
      ORDER BY wanted.key`);
    for (const record of query.iterate(JSON.stringify(ids))) yield liveSession(record);
  }

  // Session checks must validate each record, including any live body.
  // Only retain the generation, and propagate a bad read to the caller.
  /** @param {readonly string[]} ids @returns {ReadonlyMap<string, SessionState>} */
  readStates(ids) {
    /** @type {Map<string, SessionState>} */
    const states = new Map();
    this.#visibleRows(ids, record => {
      const row = unpack(record);
      if (row) states.set(row.id, row.deleted ? { deleted: true, updatedAt: row.updatedAt }
        : { deleted: false, clearedAt: row.clearedAt });
    });
    return states;
  }

  /** @param {readonly string[]} ids @param {(record: SqlRow) => void} visit */
  #visibleRows(ids, visit) {
    if (!ids.length) return;
    if (ids.length === 1) {
      const row = this.sql(visibleEntry).get(ids[0]);
      if (row) visit(row);
      return;
    }
    const query = this.sql(`SELECT id, modified, gone, body FROM entries
      WHERE id IN (SELECT value FROM json_each(?)) AND visible=1`);
    for (let start = 0; start < ids.length; start += ROSTER_BATCH) {
      const keys = JSON.stringify(ids.slice(start, start + ROSTER_BATCH));
      for (const record of query.iterate(keys)) visit(record);
    }
  }

  // Used only to preserve deletion generations across a re-observation
  // and to reconcile relay-owned state. Never expose this through an API.
  /** @param {string} id */
  stored(id) {
    return this.sql("SELECT id, modified, visible, gone, body FROM entries WHERE id=?").get(id);
  }

  // Read contiguous spans directly from the ordering index. A pending
  // cleanup is hidden in every view, including search and change sets.
  /** @param {string} columns @param {string | null} [hidden] */
  _ordered(columns, hidden) {
    const exclude = hidden ? " AND id NOT IN (SELECT value FROM json_each(?))" : "";
    return this.sql(`SELECT ${columns} FROM entries WHERE visible=1 AND gone=0${exclude}
      ORDER BY modified DESC,id LIMIT ? OFFSET ?`);
  }

  /**
   * @param {string} columns @param {number} start @param {number} limit
   * @param {string | null} [hidden] @returns {Iterable<SqlRow>}
   */
  _span(columns, start, limit, hidden) {
    const query = this._ordered(columns, hidden);
    return hidden ? query.iterate(hidden, limit, start) : query.iterate(limit, start);
  }

  /** @param {number} start @param {number} limit @param {string | null} [hidden] @returns {LiveSession[]} */
  page(start, limit, hidden) {
    return [...this.scan(start, limit, hidden)];
  }

  /** @param {number} start @param {number} limit @param {string | null} [hidden] @returns {Iterable<LiveSession>} */
  *scan(start, limit, hidden) {
    // A device retains at most the beginning of its library. A cleanup
    // filter changes positions, so filtered reads always use the database.
    const end = Math.min(start + limit, this.total);
    if (!hidden) {
      while (start < end && start < this.head.length) yield this.head[start++].row;
    }
    if (start >= end) return;
    // Reading body directly makes SQLite probe the primary table even
    // for skipped rows. Keep OFFSET on the covering recent index and
    // fetch the JSON only for the rows that reach this page.
    const body = "id, modified, (SELECT data.body FROM entries data WHERE data.id=entries.id) AS body";
    for (const record of this._span(body, start, end - start, hidden)) {
      const row = liveSession(record);
      if (!hidden && start === this.head.length && start < HEAD_ROWS && typeof record.body === "string") {
        const item = packed(row, record.body.length);
        if (this.headBytes + item.bytes <= HEAD_BYTES) {
          this.head.push(item);
          this.headBytes += item.bytes;
        }
      }
      start++;
      yield row;
    }
  }

  /** @param {readonly CatalogRow[]} changed */
  refreshHead(changed) {
    const prior = this.head;
    const last = prior.at(-1)?.row;
    if (!last) return;
    this.head = [];
    this.headBytes = 0;
    if (changed.length > 16) return;
    // Keep only the known prefix. A row moving behind the old boundary
    // might now follow an unseen file. SQLite fills any resulting gap.
    const ids = new Set(changed.map(row => row.id));
    const candidates = prior.filter(item => !ids.has(item.row.id));
    for (const row of changed) {
      if (row.deleted || compare(row, last) > 0) continue;
      candidates.push(packed(row, JSON.stringify(row).length));
    }
    candidates.sort((a, b) => compare(a.row, b.row));
    for (const item of candidates) {
      if (this.head.length >= HEAD_ROWS || this.headBytes + item.bytes > HEAD_BYTES) break;
      this.headBytes += item.bytes;
      this.head.push(item);
    }
  }

  /** @param {number} start @param {number} limit @param {string | null} [hidden] @returns {Iterable<Tag>} */
  *tags(start, limit, hidden) {
    const query = this._ordered("id, tag", hidden);
    // Filter a pending cleanup once. Older SQLite bindings may only
    // expose object rows, in which case the iterator stays bounded too.
    if (hidden || !query.setReturnArrays) {
      const rows = hidden ? query.iterate(hidden, limit, start) : query.iterate(limit, start);
      for (const row of rows) yield identity(row);
      return;
    }
    // A wide change can abandon the comparison after one small page.
    // For sparse edits, amortize native calls without buffering the
    // entire window or any session body.
    query.setReturnArrays(true);
    let count = Math.min(limit, HEAD_ROWS);
    while (count > 0) {
      const batch = query.all(count, start);
      for (const row of batch) yield identity(row);
      if (batch.length < count) return;
      start += count;
      limit -= count;
      count = Math.min(limit, TAG_BATCH);
    }
  }

  // Find the largest affordable window on the compact ordering index.
  // In the common case SQLite returns one aggregate and only the actual
  // matches. No JS callback or object allocation per unmatched session.
  /**
   * @param {number} start @param {number} scan @param {string | null} hidden
   * @param {string} needle @param {number} maxBytes @param {number} limit @returns {SearchPage}
   */
  search(start, scan, hidden, needle, maxBytes, limit) {
    const exclude = hidden ? " AND id NOT IN (SELECT value FROM json_each(?))" : "";
    const range = `${exclude} ORDER BY modified DESC,id LIMIT ? OFFSET ?`;
    const extra = hidden ? [hidden] : [];
    // A new keyword needs new matches but can use the same byte
    // boundary. Keep only numbers and never share filtered positions.
    const reusable = !hidden && !this.db.isTransaction;
    const known = reusable ? this.#bounds.get(start) : undefined;
    let size;
    if (known && known.scan === scan && known.maxBytes === maxBytes) {
      size = known.size;
    } else {
      const bounds = this.sql(`SELECT sum(weight) AS bytes, count(*) AS n FROM
        (SELECT weight FROM entries WHERE visible=1 AND gone=0 ${range})`).get(...extra, scan, start);
      size = amount(bounds?.n);
      if (size && amount(bounds?.bytes) > maxBytes) {
        let bytes = 0;
        size = 0;
        for (const { weight } of this._span("weight", start, scan, hidden)) {
          bytes += amount(weight);
          if (size && bytes > maxBytes) break;
          size++;
        }
      }
      if (reusable) {
        if (this.#bounds.size >= SEARCH_WINDOWS) this.#bounds.clear();
        this.#bounds.set(start, { scan, maxBytes, size });
      }
    }
    // The first few windows are cheaper without an extra lookup. Farther
    // in, locate the first key on the compact index and avoid walking
    // every earlier excerpt. Two seeks keep IDs ascending within each
    // timestamp while moving from newer timestamps to older ones.
    if (size && start >= 3 * scan) {
      const first = searchHit(this._ordered("modified, id", hidden).get(...extra, 1, start));
      const hits = this.sql(`SELECT id, modified FROM (
        SELECT id, modified, words FROM terms WHERE modified=? AND id>=? ${exclude}
        UNION ALL
        SELECT id, modified, words FROM terms WHERE modified<? ${exclude}
        ORDER BY modified DESC,id LIMIT ?
      ) WHERE instr(words, ?) LIMIT ?`)
        .all(first.modified, first.id, ...extra, first.modified, ...extra, size, needle, limit + 1);
      return { end: start + size, hits: hits.map(searchHit), origin: { start, ...first } };
    }
    const hits = this.sql(`SELECT id, modified FROM
      (SELECT id, modified, words FROM terms WHERE 1 ${range})
      WHERE instr(words, ?) LIMIT ?`).all(...extra, size, start, needle, limit + 1);
    return { end: start + size, hits: hits.map(searchHit) };
  }

  /** @param {SearchHit} hit @param {string | null} [hidden] @param {SearchPage["origin"]} [origin] */
  position({ modified, id }, hidden, origin) {
    const exclude = hidden ? " AND id NOT IN (SELECT value FROM json_each(?))" : "";
    const extra = hidden ? [hidden] : [];
    /** @param {string} range @param {...SQLInputValue} args */
    const count = (range, ...args) => amount(this.sql(`SELECT count(*) AS n FROM entries
      WHERE visible=1 AND gone=0 AND ${range} ${exclude}`).get(...args, ...extra)?.n);
    // Only count unread positions from the known start to this hit.
    if (origin && origin.modified === modified) {
      return origin.start + count("modified=? AND id>=? AND id<?", modified, origin.id, id);
    }
    const newer = origin
      ? origin.start + count("modified=? AND id>=?", origin.modified, origin.id) +
        count("modified>? AND modified<?", modified, origin.modified)
      : count("modified>?", modified);
    return newer + count("modified=? AND id<?", modified, id);
  }

  /** @param {string | null} [hidden] */
  visibleTotal(hidden) {
    if (!hidden) return this.total;
    return this.total - amount(this.sql(`SELECT count(*) AS n FROM entries
      WHERE visible=1 AND gone=0 AND id IN (SELECT value FROM json_each(?))`).get(hidden)?.n);
  }

  /** @param {readonly CatalogRow[]} rows @param {number} delta @param {number} now @param {string | null} [proof] */
  commit(rows, delta, now, proof = null) {
    if (!rows.length) {
      if (proof && proof !== this.proof) {
        const saved = this.sql("UPDATE catalog SET proof=? WHERE revision=?").run(proof, this.revision);
        if (saved.changes !== 1) throw unavailable("catalog_changed");
        this.proof = proof;
      }
      return;
    }
    const tag = revision();
    transaction(this.db, () => this.stage(rows, delta, now, tag, proof));
    this.exhaustive = null;
    this.proof = proof;
    this.total += delta;
    this.revision = tag;
    this.#bounds.clear();
    this.refreshHead(rows);
  }

  // The background writer can stage a large batch while the main
  // connection serves the previous committed snapshot. The server must
  // still authorize cleanup and the same device before COMMIT.
  /**
   * @param {readonly CatalogRow[]} rows @param {number} delta @param {number} now
   * @param {string} tag @param {string | null} [proof]
   */
  stage(rows, delta, now, tag, proof = null) {
    const written = this.sql("UPDATE catalog SET total=total+?, revision=?, proof=? WHERE revision=?")
      .run(delta, tag, proof, this.revision);
    if (written.changes !== 1) throw unavailable("catalog_changed");
    putRows(this.writer, tag, rows);
    // Bound housekeeping even when a computer reconnects after many
    // months. Retired identities contain no user-facing metadata.
    this.sql(`DELETE FROM entries WHERE id IN
      (SELECT id FROM entries WHERE gone=1 AND modified<? ORDER BY modified LIMIT 256)`)
      .run(now - KEEP_DELETIONS_MS);
  }

  reload() {
    // A failed read after a durable change must fence the old head and
    // proof on every subsequent open until the metadata can be read.
    this.needsReload = true;
    const state = this.sql("SELECT revision, total, proof, access FROM catalog").get();
    if (!validState(state)) throw unavailable("catalog_invalid");
    this.proof = state.proof;
    this.access = state.access;
    if (state.revision !== this.revision) {
      this.total = state.total;
      this.revision = state.revision;
      this.#bounds.clear();
      this.exhaustive = null;
      this.head = [];
      this.headBytes = 0;
    }
    this.needsReload = false;
  }

  /** @param {readonly string[]} ids @param {number} at */
  forget(ids, at) {
    const unique = [...new Set(ids)];
    if (!unique.every(safeId)) return false;
    // A full manifest normally committed all these tombstones already.
    // Verify them in bounded groups and read only the generation needed
    // to scrub a remaining observation after interrupted cleanup.
    const pending = this.sql(`SELECT wanted.value AS id, e.visible,
      json_extract(e.body,'$.clearedAt') AS clearedAt
      FROM json_each(?) wanted LEFT JOIN entries e ON e.id=wanted.value
      WHERE e.gone IS NOT 1`);
    const rows = [];
    let delta = 0;
    for (let i = 0; i < unique.length; i += CLEANUP_BATCH) {
      const batch = JSON.stringify(unique.slice(i, i + CLEANUP_BATCH));
      for (const record of pending.iterate(batch)) {
        // NULL is missing. Zero is a withheld row from an earlier
        // grant whose metadata still needs scrubbing without a recount.
        if (record.visible === null && this.policy?.fenced) continue;
        if (record.visible) delta--;
        rows.push(tombstone(sessionId(record.id), at, { clearedAt: record.clearedAt }));
      }
    }
    this.commit(rows, delta, at);
    return true;
  }

  /**
   * @param {Manifest} manifest @param {number} now @param {Scope | null} [scope]
   * @returns {Failure | (Changes & {changed: LiveSession[]})}
   */
  observe(manifest, now, scope) {
    const plan = this.plan(manifest, now, scope);
    if (!plan.ok) return plan;
    const { rows, delta, stamp, ...result } = plan;
    if (result.tombstoned.length && manifest.beforeRemove?.(result.tombstoned) === false) return missing("cleanup_unavailable");
    this.commit(rows, delta, now, manifest.replacementProof);
    if (stamp && this.total === manifest.sessions.length) this.exhaustive = stamp;
    return { ...result, changed: rows.filter(row => !row.deleted) };
  }

  /** @param {Manifest} manifest @param {number} now @param {Scope | null} [scope] @returns {Failure | Plan} */
  plan(manifest, now, scope) {
    const { sessions, removed = [] } = manifest;
    if (invalid(sessions, removed)) return missing("bad_sessions");
    if (this.policy?.mode === "projects" && scope?.coverage !== "listed") return missing("session_outside_root");
    const full = manifest.full === true && manifest.truncated !== true;
    const stamp = full && !removed.length ? manifest.stamp ?? fingerprint(sessions) : null;
    if (stamp && stamp === this.exhaustive && this.total === sessions.length) {
      return { ok: true, written: 0, tombstoned: [], restored: [], libraryChanged: false, rows: [], delta: 0, stamp };
    }
    const fresh = this.total === 0 && !this.sql("SELECT 1 FROM entries LIMIT 1").get();
    /** @type {CatalogRow[]} */
    const changed = [];
    /** @type {string[]} */
    const restored = [];
    /** @type {string[]} */
    const deleted = [];
    /** @type {Set<string>} */
    const seen = new Set();
    let delta = 0;
    let libraryChanged = false;
    // Stage only changed rows. The durable cleanup intent is written
    // before the SQLite transaction, so a crash cannot lose a deletion.
    /** @param {string} id @param {CatalogRow | null} previous */
    const retire = (id, previous) => {
      if (previous?.deleted) return;
      if (previous) delta--;
      seen.add(id);
      deleted.push(id);
      changed.push(tombstone(id, now, previous));
      libraryChanged = true;
    };

    for (const item of sessions) {
      seen.add(item.id);
      if (this.policy && !allows(this.policy, item.cwd)) return missing("session_outside_root");
      const record = fresh ? null : this.stored(item.id);
      const previous = unpack(record);
      const withheld = record?.visible === 0;
      if (manifest.replacementProof && (withheld || !previous || previous.deleted)) return missing("upload_required");
      const row = normalizeSession(item, previous, now, manifest.updatedAt);
      if (previous?.deleted) {
        if (manifest.allowRestore && !manifest.allowRestore(item)) return missing("restore_unavailable");
        restored.push(row.id);
      }
      if (withheld || !previous || previous.deleted) delta++;
      if (!withheld && record?.body && record.body === JSON.stringify(row)) continue;
      if (!libraryChanged) libraryChanged = withheld || !sameLibrary(previous, row);
      changed.push(row);
    }

    for (const id of removed) {
      if (manifest.canRemove && !manifest.canRemove(id)) return missing("session_in_use");
      const previous = this.read(id);
      if (!previous && this.policy?.fenced) return missing("session_outside_root");
      retire(id, previous);
    }

    if (full && sessions.length - delta < this.total) {
      // A full scan can prove absence at exactly the declared levels.
      // No transfer page, partial scan or arbitrary ancestor can do so.
      for (const current of this.sql("SELECT id, modified, body FROM entries WHERE visible=1 AND gone=0").iterate()) {
        const id = sessionId(current.id);
        if (seen.has(id)) continue;
        const previous = liveSession(current);
        if (observedPath(scope, previous.path) && (!manifest.canRemove || manifest.canRemove(id))) {
          retire(id, previous);
        } else if (previous.active && (!manifest.canRemove || manifest.canRemove(id))) {
          changed.push({ ...previous, active: false });
          libraryChanged = true;
        }
      }
    }

    return {
      ok: true, written: changed.length, tombstoned: deleted, restored, libraryChanged, rows: changed, delta, stamp,
    };
  }
}

class Catalogs {
  /** @type {Map<string, CatalogStore>} */
  live = new Map();

  /** @param {string} file */
  invalidate(file) {
    const store = this.live.get(file);
    if (store) store.needsReload = true;
  }

  /**
   * @overload
   * @param {string} file @param {string} account @param {string} device @param {true} create
   * @returns {CatalogStore}
   */
  /**
   * @overload
   * @param {string} file @param {string} account @param {string} device @param {boolean} [create]
   * @returns {CatalogStore | EmptyCatalog}
   */
  /** @param {string} file @param {string} account @param {string} device @param {boolean} [create] */
  open(file, account, device, create = false) {
    let store = this.live.get(file);
    if (store) {
      store.check();
      this.live.delete(file);
    } else {
      const db = openDatabase(file, account, device, create);
      if (!db) return empty;
      try { store = new CatalogStore(file, db); }
      catch (error) { db.close(); throw error; }
    }
    this.live.set(file, store);
    if (this.live.size > MAX_OPEN) {
      const first = this.live.entries().next();
      if (!first.done) {
        first.value[1].close();
        this.live.delete(first.value[0]);
      }
    }
    return store;
  }

  close() {
    for (const store of this.live.values()) store.close();
    this.live.clear();
  }
}

module.exports = { Catalogs, CatalogStore, MAX_OPEN };
