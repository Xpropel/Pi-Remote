"use strict";
/**
 * Account / device / session manifest index.
 *
 * Stores rosters and session indexes only, never message transcripts:
 *   data/accounts/index.jsonl
 *   data/accounts/<accountId>/devices.jsonl
 *   data/accounts/<accountId>/device-tokens.jsonl   device tokens (sha256 only; merged by hash, later row wins;
 *                                                   atomically compacted past threshold keeping active tokens + recent revocations)
 *   data/accounts/<accountId>/viewers.jsonl         viewer roster (encryption foundation phase 0: read/write only,
 *                                                   preserving public key fields like signPub/boxPub verbatim)
 *   data/accounts/<accountId>/sessions/<deviceId>.sqlite
 *
 * The metadata catalog performs transactional upserts and scoped removals.
 * The smaller account and credential rosters are write-through JSONL maps.
 * Stop the relay before any offline repair.
 */
const { Catalogs } = require("./catalogStore");
const { CredentialFiles, checkChanges, checkSize, rosterInfo, preserveFragment, verifiedRows } = require("./credentialFiles");
const { nextPolicy, validate: validatePolicy } = require("./sessionAccess");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const { ensureParent, syncParent, writeText, sameRevision } = require("./metadata");

const DEFAULT_ACCOUNT = "admin";

/** Safe disk key for accountId / deviceId: keep [A-Za-z0-9_-], replace others with _, append short hash */
function safeKey(id) {
  const raw = String(id == null ? "" : id);
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "_";
  const hash = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 8);
  return sanitized + "-" + hash;
}

// Only old session catalogs have row-level recovery. Account, device and
// viewer records carry permissions and are always verified as a whole.
function legacySessions(file) {
  const map = new Map();
  let text = "";
  try {
    rosterInfo(file);
    text = fs.readFileSync(file, "utf8");
  } catch (readError) {
    if (readError && readError.code === "ENOENT") return map;
    throw readError;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record && typeof record.id === "string" && record.id) {
        // Prefer newer updatedAt for the same id: migrations or manual edits can leave newer rows before older ones;
        // ties or missing timestamps still follow append order (later wins).
        const previous = map.get(record.id);
        const recordAt = num(record.updatedAt, null);
        const previousAt = previous ? num(previous.updatedAt, null) : null;
        if (previous && recordAt != null && previousAt != null && recordAt < previousAt) continue;
        map.set(record.id, record);
      }
    } catch {
      /* Skip corrupted lines so one bad line doesn't block subsequent updates */
    }
  }
  return map;
}

// Open with "r+" (creating via "wx+" when absent) so reads, positional writes,
// fstat checks, ftruncate rollbacks, and fsync all operate on one descriptor
// across both POSIX and Windows (avoiding O_APPEND ftruncate failures and
// mixed path-level appendFileSync/statSync calls).
function openForAppendRw(file, expected) {
  const before = rosterInfo(file);
  if (expected !== undefined && !sameRevision(before, expected)) throw new Error("Roster changed before append");
  const fd = fs.openSync(file, before ? "r+" : "wx+", 0o600);
  try {
    const opened = fs.fstatSync(fd);
    if ((before && !sameRevision(before, opened)) || !sameRevision(opened, rosterInfo(file))) {
      throw new Error("Roster changed while opening");
    }
    if (process.platform !== "win32" && (opened.mode & 0o077)) fs.fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// The directory lease gives the relay exclusive write ownership. Read one
// final byte so an unterminated (including a torn UTF-8) row cannot consume
// the next valid record. A failed batch must not become visible on restart.
function appendRows(file, rows, invalidate, companion, expected) {
  if (!rows.length) return;
  const text = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  if (expected !== undefined) checkSize((expected?.size || 0) + Buffer.byteLength(text));
  ensureParent(file);
  const fd = openForAppendRw(file, expected);
  try {
    const { size, dev, ino } = fs.fstatSync(fd);
    let separator = "";
    if (size) {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Could not verify the end of the index");
      if (last[0] !== 10) separator = "\n";
    }
    const batch = Buffer.from(separator + text);
    if (expected !== undefined) checkSize(size + batch.length);
    try {
      let written = 0;
      while (written < batch.length) {
        const count = fs.writeSync(fd, batch, written, batch.length - written, size + written);
        if (!(count > 0)) throw new Error("Incomplete index append");
        written += count;
      }
      const end = fs.fstatSync(fd);
      if (end.size !== size + batch.length || end.dev !== dev || end.ino !== ino) throw new Error("Incomplete index append");
      fs.fsyncSync(fd);
      if (!size) syncParent(file);
      if (companion) companion();
      return end;
    } catch (error) {
      // A partial batch may have one or more complete lines. Before
      // rolling it back, prove that the extra bytes belong to this write.
      try {
        const added = fs.fstatSync(fd).size - size;
        if (added < 0 || added > batch.length) throw new Error("Index length changed");
        if (added) {
          const suffix = Buffer.allocUnsafe(added);
          if (fs.readSync(fd, suffix, 0, added, size) !== added || !suffix.equals(batch.subarray(0, added))) {
            throw new Error("Index suffix changed");
          }
          fs.ftruncateSync(fd, size);
          fs.fsyncSync(fd);
        }
      } catch (rollbackError) {
        invalidate();
        throw new Error("Index append and rollback sync failed", { cause: error });
      }
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Rewrite the merged map once appends accumulate, avoiding unbounded growth and slow full scans.
 * Old tombstones are dropped during compaction after the retention window (readers merge by id).
 */
const COMPACT_MIN_BYTES = 256 * 1024;
const COMPACT_TOMBSTONE_KEEP_MS = 7 * 24 * 3600 * 1000;
const COMPACT_MIN_INTERVAL_MS = 60 * 1000;

// Queued one-shot full-file rewrites (deduped by file). Write paths only enqueue; stringify/write/rename/fsync
// run after the current message turn so a 256KB+ rewrite never blocks synchronous token/roster writes.

/** Schedule a full-file rewrite on the next event-loop turn. Coalesced per file while pending;
 *  `run` re-reads the latest cache at execution time so new rows/tombstones aren't overwritten. */
function scheduleRewrite(pending, file, run, failText = "[index] index compaction failed (original file kept; write succeeded):") {
  if (pending.has(file)) return false;
  const task = setImmediate(() => {
    pending.delete(file);
    try {
      // File was moved/deleted while queued (e.g., dir rename/merge): never recreate an empty file.
      if (!fs.existsSync(file)) return;
      run();
    } catch (rewriteError) {
      console.warn(failText, file, rewriteError.message);
    }
  });
  pending.set(file, task);
  return true;
}

// device-tokens.jsonl is append-only (each pair/revoke appends a row). Past threshold, atomically rewrite
// keeping active tokens plus recent revocations; dropping expired revocations never revives old tokens
// (their absence just maps to auth_failed instead of device_revoked).
const TOKEN_COMPACT_MIN_BYTES = 256 * 1024;
const TOKEN_COMPACT_MIN_INTERVAL_MS = 60 * 1000;
const TOKEN_REVOKED_KEEP_MS = 30 * 24 * 3600 * 1000;

// Roster snapshots and credential maintenance share the same private,
// exclusive temp file, exact length check and metadata durability rules.
function rewriteFromMap(file, map, progress = {}, expected, reserve = 0) {
  const rows = [...map.values()];
  const body = rows.length ? rows.map(row => JSON.stringify(row)).join("\n") + "\n" : "";
  if (expected !== undefined) checkSize(Buffer.byteLength(body) + reserve);
  const prior = rosterInfo(file);
  if (expected !== undefined && !sameRevision(prior, expected)) throw new Error("Roster changed before replacement");
  progress.verifyCurrent = () => {
    if (!sameRevision(prior, rosterInfo(file))) throw new Error("Roster changed before replacement");
  };
  writeText(file, body, progress);
}

/** Legacy disk key (before safeKey added the hash suffix): sanitize and truncate to 64 chars. Used for migration. */
function legacyKey(id) {
  const raw = String(id == null ? "" : id);
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return sanitized || "_";
}

function num(value, fallback) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

class AccountIndex {
  /**
   * @param {string} accountsDir index root directory (contains index.jsonl and <accountId>/)
   */
  constructor(accountsDir) {
    this.dir = path.resolve(accountsDir);
    this.catalogs = new Catalogs();
    /** @type {Map<string, Map<string, object>>} accountId -> (token hash -> row); memory-resident, write-through */
    this.tokenCache = new Map();
    this.credentials = new CredentialFiles();
    /** @type {Map<string, Map<string, object>>} file path -> (id -> merged row) */
    this.fileCache = new Map();
    this.rewrites = new Map();
    this.lastCompactAt = new Map();
    this.lastTokenCompactAt = new Map();
    fs.mkdirSync(this.dir, { recursive: true });
    this._migrateLegacyNames();
  }

  // Appends are already durable. Cancel optional rewrites before the
  // data lease passes to a backup, a restarted service or another owner.
  release() {
    for (const task of this.rewrites.values()) clearImmediate(task);
    this.rewrites.clear();
    this.fileCache.clear();
    this.catalogs.close();
    this.tokenCache.clear();
    this.credentials.clear();
    this.lastCompactAt.clear();
    this.lastTokenCompactAt.clear();
  }

  /** Cached merged map for a file. Non-ENOENT read errors propagate without caching. */
  _map(file) {
    if (file === path.join(this.dir, "index.jsonl")) return this.credentials.load(file, "account", this.fileCache, file);
    if (path.dirname(path.dirname(file)) === this.dir) {
      if (path.basename(file) === "viewers.jsonl") return this.credentials.load(file, "viewer", this.fileCache, file);
      if (path.basename(file) === "devices.jsonl") return this.credentials.load(file, "device", this.fileCache, file);
    }
    let map = this.fileCache.get(file);
    if (!map) {
      map = legacySessions(file);
      this.fileCache.set(file, map);
    }
    return map;
  }

  /** Append rows: write to disk first, then update cache; check compaction threshold even when no rows are added. */
  _append(file, rows) {
    const map = this._map(file);
    if (rows.length) {
      const tracked = this.credentials.versions.has(map);
      if (tracked) checkChanges(map, file === path.join(this.dir, "index.jsonl") ? "account" : "device", rows);
      if (preserveFragment(file, map)) {
        this._replace(file, map, rows);
        return;
      }
      let end;
      try {
        end = appendRows(file, rows, () => {
          if (!tracked) this.fileCache.delete(file);
        }, undefined, this.credentials.versions.get(map));
      } catch (error) {
        if (!tracked || error.code !== "ROSTER_CAPACITY") throw error;
        // A burst of duplicate observations can fill the log before its
        // scheduled rewrite. Commit the new compact snapshot directly.
        return this._replace(file, map, rows);
      }
      for (const row of rows) map.set(row.id, row);
      if (this.credentials.versions.has(map)) this.credentials.committed(map, end);
    }
    this._compactIfLarge(file);
  }

  /** Roster credential changes are infrequent. Commit a private, fsynced
   * snapshot before publishing it to the in-memory roster. Ordinary device
   * activity still uses the append path. */
  _commitRoster(file, row) {
    const map = this._map(file);
    const kind = path.basename(file) === "viewers.jsonl" ? "viewer" :
      path.basename(file) === "devices.jsonl" ? "device" : "account";
    checkChanges(map, kind, [row]);
    preserveFragment(file, map);
    this._replace(file, map, [row]);
  }

  _replace(file, map, changes) {
    const next = new Map(map);
    for (const row of changes) next.set(row.id, row);
    const progress = {};
    try { rewriteFromMap(file, next, progress, this.credentials.versions.get(map)); }
    finally {
      // If the directory sync fails after rename, the new file is
      // already visible. Never reuse a cache of the pre-rename grants.
      if (progress.installed) {
        for (const row of changes) map.set(row.id, row);
        this.credentials.committed(map);
      }
    }
  }

  /** Compaction is post-append housekeeping; failures must never report the write as failed (audit relay mid-14).
   *  Scheduled via scheduleRewrite so execution re-reads the latest cache (avoiding wiping a concurrent forgetSession). */
  _compactIfLarge(file) {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < COMPACT_MIN_BYTES) return;
    const last = this.lastCompactAt.get(file) || 0;
    if (Date.now() - last < COMPACT_MIN_INTERVAL_MS) return;
    this.lastCompactAt.set(file, Date.now());
    scheduleRewrite(this.rewrites, file, () => {
      const map = this._map(file);
      const now = Date.now();
      const keep = new Map();
      for (const [id, r] of map) {
        if (r && r.deleted && now - num(r.updatedAt, now) > COMPACT_TOMBSTONE_KEEP_MS) continue;
        keep.set(id, r);
      }
      const progress = {};
      const tracked = this.credentials.versions.has(map);
      try { rewriteFromMap(file, keep, progress, this.credentials.versions.get(map)); }
      finally {
        if (tracked && progress.installed) {
          this.fileCache.set(file, keep);
          this.credentials.committed(keep);
        }
      }
    });
  }

  /** Drop cached maps under a directory (including empty maps cached from ENOENT) after a rename/migration. */
  _forgetDir(directoryPath) {
    const prefix = directoryPath + path.sep;
    for (const file of this.fileCache.keys()) {
      if (file.startsWith(prefix)) {
        clearImmediate(this.rewrites.get(file));
        this.rewrites.delete(file);
        this.fileCache.delete(file);
      }
    }
  }

  /**
   * Migration merge: append rows missing from `to` or with newer updatedAt.
   * Must go through _append / _map so fileCache stays consistent with later compactions.
   * Renames the source file as a backup instead of deleting it.
   */
  _mergeJsonlInto(from, to, stamp) {
    const sourceRows = path.dirname(path.dirname(to)) === this.dir && path.basename(to) === "devices.jsonl"
      ? verifiedRows(from, "device") : legacySessions(from);
    const targetRows = this._map(to);
    const rows = [];
    for (const [id, row] of sourceRows) {
      const current = targetRows.get(id);
      if (!current || num(row && row.updatedAt, 0) > num(current && current.updatedAt, 0)) rows.push(row);
    }
    this._append(to, rows);
    fs.renameSync(from, from + ".migrated-" + stamp);
    return rows.length;
  }

  /** Rename legacy pre-hash account dirs/session files using original ids so history isn't orphaned after upgrade. */
  _migrateLegacyNames() {
    let accounts = [];
    try {
      accounts = [...verifiedRows(path.join(this.dir, "index.jsonl"), "account").values()].filter(
        (row) => row && row.kind === "account" && typeof row.id === "string" && row.id,
      );
    } catch {
      return;
    }
    const stamp = Date.now();
    for (const account of accounts) this._migrateAccountDir(account.id, stamp);
  }

  /** Migrate one legacy account directory: rename sessions/ files first, then rename/merge the account dir
   *  so a crash at any step is resumable on restart. */
  _migrateAccountDir(accountId, stamp) {
    const id = this._accountId(accountId);
    const from = path.join(this.dir, legacyKey(id));
    const to = path.join(this.dir, safeKey(id));
    if (from === to) return;
    const hasLegacyDir = fs.existsSync(from);
    const hasCurrentDir = fs.existsSync(to);
    if (!hasLegacyDir) return;
    // Before renaming the whole directory, evict any empty ENOENT entries cached under the target path.
    if (!hasCurrentDir) this._forgetDir(to);
    try {
      if (hasCurrentDir) this._mergeLegacyDir(from, to, stamp);
      else fs.renameSync(from, to);
    } catch (migrationError) {
      console.error("[index] failed to migrate account directory:", id, migrationError.message);
      return;
    }
    const accountDir = to;
    let devices = [];
    try {
      devices = [...verifiedRows(path.join(accountDir, "devices.jsonl"), "device").values()];
    } catch {
      return;
    }
    for (const deviceRow of devices) {
      if (!deviceRow || typeof deviceRow.id !== "string" || !deviceRow.id) continue;
      const legacySessionFile = path.join(accountDir, "sessions", legacyKey(deviceRow.id) + ".jsonl");
      const currentSessionFile = path.join(accountDir, "sessions", safeKey(deviceRow.id) + ".jsonl");
      try {
        if (legacySessionFile !== currentSessionFile && fs.existsSync(legacySessionFile) && !fs.existsSync(currentSessionFile)) fs.renameSync(legacySessionFile, currentSessionFile);
        else if (legacySessionFile !== currentSessionFile && fs.existsSync(legacySessionFile) && fs.existsSync(currentSessionFile)) this._mergeJsonlInto(legacySessionFile, currentSessionFile, stamp);
      } catch (sessionMigrationError) {
        console.error("[index] failed to migrate session file:", deviceRow.id, sessionMigrationError.message);
      }
    }
  }

  /**
   * When both legacy and current account directories exist (upgrade -> rollback -> upgrade),
   * merge device roster and session manifest by updatedAt and archive the legacy directory.
   */
  _mergeLegacyDir(from, to, stamp) {
    const fromDevices = path.join(from, "devices.jsonl");
    let devices = [];
    try {
      devices = [...verifiedRows(fromDevices, "device").values()];
    } catch {
      devices = [];
    }
    if (fs.existsSync(fromDevices)) this._mergeJsonlInto(fromDevices, path.join(to, "devices.jsonl"), stamp);
    const fromSessions = path.join(from, "sessions");
    const byLegacy = new Map();
    for (const deviceRow of devices) {
      if (deviceRow && typeof deviceRow.id === "string" && deviceRow.id) byLegacy.set(legacyKey(deviceRow.id) + ".jsonl", safeKey(deviceRow.id) + ".jsonl");
    }
    let names = [];
    try {
      names = fs.readdirSync(fromSessions).filter((name) => name.endsWith(".jsonl"));
    } catch {
      names = [];
    }
    for (const name of names) {
      const target = path.join(to, "sessions", byLegacy.get(name) || name);
      const source = path.join(fromSessions, name);
      if (fs.existsSync(target)) this._mergeJsonlInto(source, target, stamp);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(source, target);
      }
    }
    fs.renameSync(from, from + ".migrated-" + stamp);
  }

  /** Look up which account owns a given deviceId (used by device_register / session_manifest binding). */
  accountIds() {
    return [...this._map(path.join(this.dir, "index.jsonl")).values()]
      .filter(row => row?.kind === "account" && row.id).map(row => row.id);
  }

  findDevice(deviceId, { strict = false } = {}) {
    if (typeof deviceId !== "string" || !deviceId.trim()) return null;
    const id = deviceId.trim();
    let accounts = [];
    try {
      accounts = this.accountIds();
    } catch (error) {
      if (strict) throw error;
      return null;
    }
    for (const accountId of accounts) {
      // Skip unreadable account rosters instead of failing the entire reverse lookup.
      let row = null;
      try {
        row = this.getDeviceRow(accountId, id);
      } catch (rosterError) {
        if (strict) throw rosterError;
        console.error("[index] findDevice failed to read account roster:", accountId, rosterError.message);
      }
      if (row) return { accountId, row };
    }
    return null;
  }

  _accountId(accountId) {
    const id = typeof accountId === "string" && accountId.trim() ? accountId.trim() : DEFAULT_ACCOUNT;
    return id;
  }

  _accountDir(accountId) {
    const id = this._accountId(accountId);
    const to = path.join(this.dir, safeKey(id));
    // Lazy migration: constructor scans only index.jsonl account rows, while upsertDevice / applyManifest
    // create dirs without writing index.jsonl rows; catch those dirs on first access.
    try {
      const from = path.join(this.dir, legacyKey(id));
      if (from !== to && !fs.existsSync(to) && fs.existsSync(from)) this._migrateAccountDir(id, Date.now());
    } catch (lazyMigrationError) {
      console.error("[index] lazy account directory migration failed:", id, lazyMigrationError.message);
    }
    return to;
  }

  _devicesFile(accountId) {
    return path.join(this._accountDir(accountId), "devices.jsonl");
  }

  _sessionsFile(accountId, deviceId) {
    return path.join(this._accountDir(accountId), "sessions", safeKey(deviceId) + ".sqlite");
  }

  touchAccount(accountId, now = Date.now()) {
    const id = this._accountId(accountId);
    const file = path.join(this.dir, "index.jsonl");
    const prev = this._map(file).get(id);
    const row = {
      kind: "account",
      id,
      firstSeenAt: prev && Number.isFinite(Number(prev.firstSeenAt)) ? Number(prev.firstSeenAt) : now,
      lastSeenAt: now,
      ...(prev?.contentKeyEstablished === true && { contentKeyEstablished: true }),
    };
    this._append(file, [row]);
    return row;
  }

  // Persist only the existence of an account key. The key and its
  // fingerprint are not directory metadata. An offline holder or a
  // restart must never cause a newly paired computer to mint a second key.
  hasContentKey(accountId) {
    return this._map(path.join(this.dir, "index.jsonl")).get(this._accountId(accountId))?.contentKeyEstablished === true;
  }

  noteContentKey(accountId) {
    const id = this._accountId(accountId);
    const file = path.join(this.dir, "index.jsonl");
    const prev = this._map(file).get(id);
    if (prev?.contentKeyEstablished) return;
    const now = Date.now();
    this._commitRoster(file, {
      kind: "account", id, firstSeenAt: prev?.firstSeenAt || now,
      lastSeenAt: now, contentKeyEstablished: true,
    });
  }

  /**
   * @param {string} accountId
   * @param {{id:string, name?:string, platform?:string, projects?:string[], lastAttachAt?:number, pairedAt?:number, updatedAt?:number}} device
   *   firstSeenAt is never accepted from clients; written server-side on first registration.
   */
  upsertDevice(accountId, device, now = Date.now()) {
    if (!device || typeof device.id !== "string" || !device.id.trim()) {
      return { ok: false, reason: "missing_id" };
    }
    const id = device.id.trim();
    const file = this._devicesFile(accountId);
    const prev = this._map(file).get(id) || {};
    // Clamp untrusted client timestamps to server now so future dates can't pin rows or evade stale checks.
    // Explicit reports keep their stale-write guard. Server-issued changes
    // (notably revocation) remain authoritative across wall-clock rollback.
    const updatedAt = device.updatedAt == null
      ? Math.max(now, num(prev.updatedAt, 0))
      : Math.min(num(device.updatedAt, now), now);
    if (Number.isFinite(Number(prev.updatedAt)) && updatedAt < Number(prev.updatedAt)) {
      return { ok: true, stale: true, row: prev };
    }
    // First-seen timestamp: written once and preserved on subsequent attaches so ordering stays stable.
    // Legacy rows fall back to pairedAt -> lastAttachAt (0 treated as missing), else now.
    const prevFirstSeen = num(prev.firstSeenAt, 0);
    const prevPairedAt = num(prev.pairedAt, 0);
    const prevLastAttach = num(prev.lastAttachAt, 0);
    const firstSeenAt = prevFirstSeen > 0
      ? prevFirstSeen
      : prevPairedAt > 0
        ? prevPairedAt
        : prevLastAttach > 0
          ? prevLastAttach
          : now;
    const row = {
      kind: "device",
      id,
      name: device.name != null ? String(device.name) : (prev.name || ""),
      platform: device.platform != null ? String(device.platform) : (prev.platform || ""),
      projects: Array.isArray(device.projects) ? device.projects.map((project) => String(project)) : (Array.isArray(prev.projects) ? prev.projects : []),
      // Clamp untrusted client timestamps so future dates cannot pin the device at the top
      lastAttachAt: Math.min(num(device.lastAttachAt, num(prev.lastAttachAt, now)), now),
      // Irreversible pairing marker: revoking tokens must not let legacy auth spoof this device again
      pairedAt: Number.isSafeInteger(device.pairedAt) && device.pairedAt > 0 ? device.pairedAt : prevPairedAt,
      firstSeenAt,
      updatedAt,
    };
    // Only device registration (or co-located personal setup) sets
    // sessionAccess. Key operations and live rooms preserve this grant.
    if (device.sessionAccess !== undefined) row.sessionPolicy = nextPolicy(prev.sessionPolicy, device);
    else if (prev.sessionPolicy) row.sessionPolicy = validatePolicy(prev.sessionPolicy);
    // Crypto foundation (phase 0): preserve device public key roster fields keys{sign{alg,pub,addedAt,revokedAt?}, box{alg,pub}}
    // and prevKeyFps[] verbatim. Explicit input wins, otherwise inherit previous row so ordinary upserts never wipe keys.
    // Omit both fields when neither side has them to keep legacy rows byte-identical.
    if (device.keys != null) row.keys = device.keys;
    else if (prev.keys != null) row.keys = prev.keys;
    if (Array.isArray(device.prevKeyFps)) row.prevKeyFps = device.prevKeyFps;
    else if (Array.isArray(prev.prevKeyFps)) row.prevKeyFps = prev.prevKeyFps;
    const pairRef = device.pairRef === undefined ? prev.pairRef : device.pairRef;
    if (typeof pairRef === "string" && pairRef) row.pairRef = pairRef;
    if (!sameJson(prev, row)) {
      if (device.keys != null || device.pairRef !== undefined || (row.pairedAt && !prev.pairedAt) ||
          row.sessionPolicy !== prev.sessionPolicy) this._commitRoster(file, row);
      else this._append(file, [row]);
    }
    return { ok: true, stale: false, row };
  }

  /**
   * Access membership without exposing mutable rows or sorting a roster.
   * @param {string} accountId
   * @returns {Pick<ReadonlySet<string>, "size" | "has">}
   */
  deviceMembership(accountId) {
    const rows = this._map(this._devicesFile(accountId));
    return { size: rows.size, has: id => rows.has(id) };
  }

  listDevices(accountId) {
    const rows = [...this._map(this._devicesFile(accountId)).values()];
    rows.sort((left, right) => (Number(right.lastAttachAt) || 0) - (Number(left.lastAttachAt) || 0) || String(left.id).localeCompare(String(right.id)));
    return rows;
  }

  getDeviceRow(accountId, deviceId) {
    if (typeof deviceId !== "string" || !deviceId.trim()) return null;
    return this._map(this._devicesFile(accountId)).get(deviceId.trim()) || null;
  }

  _viewersFile(accountId) {
    return path.join(this._accountDir(accountId), "viewers.jsonl");
  }

  /**
   * Viewer roster (crypto foundation phase 0): row shape {kind:"viewer", id, viewerId, name?, signPub, boxPub,
   * admin, createdAt, revokedAt?} with id === viewerId. Preserves fields verbatim (new fields override, omitted
   * fields inherit from previous row). updatedAt is clamped to server now like upsertDevice.
   */
  upsertViewer(accountId, viewer, now = Date.now()) {
    if (!viewer || typeof viewer.viewerId !== "string" || !viewer.viewerId.trim()) {
      return { ok: false, reason: "missing_id" };
    }
    const id = viewer.viewerId.trim();
    const file = this._viewersFile(accountId);
    const prev = this._map(file).get(id) || {};
    // Explicit reports keep their stale-write guard. Server-issued changes
    // (notably revocation) remain authoritative across wall-clock rollback.
    const updatedAt = viewer.updatedAt == null
      ? Math.max(now, num(prev.updatedAt, 0))
      : Math.min(num(viewer.updatedAt, now), now);
    if (Number.isFinite(Number(prev.updatedAt)) && updatedAt < Number(prev.updatedAt)) {
      return { ok: true, stale: true, row: prev };
    }
    // Reusing a revoked label with a fresh identity must not silently
    // inherit the previous owner's privileges, profile or creation date.
    const base = prev.revokedAt && viewer.revokedAt === null ? { admin: false } : prev;
    const row = {
      ...base,
      ...viewer,
      kind: "viewer",
      id,
      viewerId: id,
      createdAt: num(base.createdAt, 0) > 0 ? num(base.createdAt, 0) : now,
      updatedAt,
    };
    if (!sameJson(prev, row)) this._commitRoster(file, row);
    return { ok: true, stale: false, row };
  }

  // The version belongs to one verified registry file. A replacement
  // invalidates page cursors, while unchanged rows keep their identities.
  viewerRecords(accountId) {
    const records = this._map(this._viewersFile(accountId));
    return { version: this.credentials.versions.get(records) || records, rows: records.values() };
  }

  listViewers(accountId) {
    const rows = [...this._map(this._viewersFile(accountId)).values()].filter((row) => row && row.kind === "viewer");
    rows.sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0) || String(left.id).localeCompare(String(right.id)));
    return rows;
  }

  getViewerRow(accountId, viewerId) {
    if (typeof viewerId !== "string" || !viewerId.trim()) return null;
    const row = this._map(this._viewersFile(accountId)).get(viewerId.trim()) || null;
    return row && row.kind === "viewer" ? row : null;
  }

  _tokensFile(accountId) {
    return path.join(this._accountDir(accountId), "device-tokens.jsonl");
  }

  _tokens(accountId) {
    const id = this._accountId(accountId);
    return this.credentials.load(this._tokensFile(id), "token", this.tokenCache, id);
  }

  checkCredentials(accountId) {
    // Mark each affected source independently. Unrelated devices and
    // operator-authorized recovery must remain available.
    try { this.accountIds(); } catch {}
    try { this._map(this._devicesFile(accountId)); } catch {}
    try { this._tokens(accountId); } catch {}
    try { this._map(this._viewersFile(accountId)); } catch {}
  }

  /** Pairing and revocation must not acknowledge an unsynced record. The
   * data-directory lock gives this process exclusive access. On a short
   * write, sync error, or failed companion roster write, restore the exact
   * previous length before another operation can append to a partial row. */
  _writeTokens(accountId, rows, commitRoster) {
    if (!rows.length) {
      if (commitRoster) commitRoster();
      return;
    }
    const file = this._tokensFile(accountId);
    const map = this._tokens(accountId);
    checkChanges(map, "token", rows);
    let invoked = false;
    const companion = commitRoster && (() => { invoked = true; commitRoster(); });
    const append = () => appendRows(file, rows, () => this.tokenCache.delete(this._accountId(accountId)),
      companion, this.credentials.versions.get(map));
    let end;
    try { end = append(); }
    catch (error) {
      if (invoked || error.code !== "ROSTER_CAPACITY") throw error;
      // Preserve the normal append rollback boundary for the companion
      // device write. First reclaim only redundant historical rows.
      const before = this.credentials.versions.get(map);
      if (!before) throw error;
      const progress = {};
      const need = rows.reduce((bytes, row) => bytes + Buffer.byteLength(JSON.stringify(row)) + 1, 0);
      try { rewriteFromMap(file, map, progress, before, need); }
      finally { if (progress.installed) this.credentials.committed(map); }
      this._tokens(accountId); // Verify the compacted source before another append.
      end = append();
    }
    for (const row of rows) map.set(row.hash, row);
    this.credentials.committed(map, end);
    this._compactTokensIfLarge(accountId);
  }

  /**
   * Compact device-tokens.jsonl on the write path only: append+fsync already made new rows durable,
   * so atomically rewriting past threshold is scheduled on the next tick (keeps active tokens plus
   * 30 days of revocations; older revoked tokens remain rejected as auth_failed).
   */
  _compactTokensIfLarge(accountId) {
    const file = this._tokensFile(accountId);
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return false; }
    if (size < TOKEN_COMPACT_MIN_BYTES) return false;
    const last = this.lastTokenCompactAt.get(file) || 0;
    if (Date.now() - last < TOKEN_COMPACT_MIN_INTERVAL_MS) return false;
    this.lastTokenCompactAt.set(file, Date.now());
    return scheduleRewrite(this.rewrites, file, () => {
      const map = this._tokens(accountId);
      const now = Date.now();
      const rows = [];
      for (const row of map.values()) {
        if (!row || typeof row.hash !== "string" || typeof row.deviceId !== "string") continue;
        if (row.revokedAt && now - num(row.revokedAt, now) > TOKEN_REVOKED_KEEP_MS) continue;
        rows.push(row);
      }
      const progress = {};
      try { rewriteFromMap(file, rows, progress, this.credentials.versions.get(map)); }
      finally {
        if (progress.installed) {
          const kept = new Set(rows.map((row) => row.hash));
          for (const hash of [...map.keys()]) if (!kept.has(hash)) map.delete(hash);
          this.credentials.committed(map);
        }
      }
      return true;
    }, "[index] token file compaction failed (original file kept):");
  }

  /** All token rows for an account (including revoked): {kind, deviceId, hash, createdAt, revokedAt?} */
  deviceTokens(accountId) {
    return [...this._tokens(accountId).values()];
  }

  deviceToken(accountId, hash) {
    return this._tokens(accountId).get(hash) || null;
  }

  pairedDevices(accountId) {
    return this.credentials.pairedDevices(this._tokens(accountId));
  }

  hasDeviceToken(accountId, deviceId) {
    return this.pairedDevices(accountId).has(deviceId);
  }

  /** Revoke all active tokens for a device; returns number revoked */
  revokeDeviceTokens(accountId, deviceId, now = Date.now(), commitRoster) {
    const rows = [];
    for (const row of this._tokens(accountId).values()) {
      if (row.deviceId === deviceId && !row.revokedAt) rows.push({ ...row, revokedAt: now });
    }
    this._writeTokens(accountId, rows, commitRoster);
    return rows.length;
  }

  /** Issue a new device token (hash = sha256 hex) and revoke any prior tokens for the same device */
  issueDeviceToken(accountId, deviceId, hash, now = Date.now(), commitRoster) {
    const rows = [];
    for (const row of this._tokens(accountId).values()) {
      if (row.deviceId === deviceId && !row.revokedAt) rows.push({ ...row, revokedAt: now });
    }
    rows.push({ kind: "token", deviceId, hash, createdAt: now });
    this._writeTokens(accountId, rows, commitRoster);
    return { revoked: rows.length - 1 };
  }

  hasProjectRestrictions(accountId) {
    for (const row of this._map(this._devicesFile(accountId)).values()) {
      if (row.sessionPolicy && validatePolicy(row.sessionPolicy).fenced) return true;
    }
    return false;
  }

  sessionPolicy(accountId, deviceId) {
    if (typeof deviceId !== "string" || !deviceId.trim()) return null;
    const file = this._devicesFile(accountId);
    if (!this.fileCache.has(file) && !rosterInfo(file)) return null;
    const policy = this._map(file).get(deviceId.trim())?.sessionPolicy;
    return policy == null ? null : validatePolicy(policy);
  }

  /**
   * @overload
   * @param {string} accountId @param {string} deviceId @param {true} create
   * @returns {import("./catalogStore").CatalogStore}
   */
  /**
   * @overload
   * @param {string} accountId @param {string} deviceId @param {boolean} [create]
   * @returns {import("./catalogStore").CatalogStore | import("./catalogStore").EmptyCatalog}
   */
  /** @param {string} accountId @param {string} deviceId @param {boolean} [create] */
  sessionCatalog(accountId, deviceId, create = false) {
    const account = this._accountId(accountId);
    const policy = this.sessionPolicy(account, deviceId);
    const store = this.catalogs.open(this._sessionsFile(account, deviceId), account, deviceId, create);
    return store.bind ? store.bind(policy) : store;
  }

  applyManifest(accountId, deviceId, manifest, now = Date.now(), scope = null) {
    const account = typeof accountId === "string" ? accountId.trim() : "";
    const device = typeof deviceId === "string" ? deviceId.trim() : "";
    if (!account || !device) return { ok: false, reason: "missing_id" };
    if (!Array.isArray(manifest?.sessions)) return { ok: false, reason: "bad_sessions" };
    try {
      return this.sessionCatalog(account, device, true).observe(manifest, now, scope);
    } catch (error) {
      return { ok: false, reason: "write_failed", cause: error.code || "io" };
    }
  }

  forgetSession(accountId, deviceId, id, at = Date.now()) {
    return this.forgetSessions(accountId, deviceId, [id], at);
  }

  forgetSessions(accountId, deviceId, ids, at = Date.now()) {
    if (!accountId || !deviceId || !Array.isArray(ids) || !ids.length) return false;
    try { return this.sessionCatalog(accountId, deviceId, true).forget(ids, at); }
    catch { return false; }
  }

  getSession(accountId, deviceId, id) {
    if (typeof id !== "string" || !id) return null;
    return this.sessionCatalog(accountId, deviceId).read(id);
  }

  listSessions(accountId, deviceId, { limit = 200 } = {}) {
    const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
    const store = this.sessionCatalog(accountId, deviceId);
    return { sessions: store.page(0, cap), truncated: store.total > cap, total: store.total };
  }

  sessionRevision(accountId, deviceId) {
    return this.sessionCatalog(accountId, deviceId).revision;
  }

  orderedSessions(accountId, deviceId) {
    const store = this.sessionCatalog(accountId, deviceId);
    return store.page(0, store.total);
  }
}

module.exports = { AccountIndex, safeKey, DEFAULT_ACCOUNT };
