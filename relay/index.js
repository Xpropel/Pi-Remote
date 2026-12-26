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
 *   data/accounts/<accountId>/sessions/<deviceId>.jsonl
 *
 * Writes append; reads merge by id (newer updatedAt wins when both exist; ties/missing fall back to later row).
 * Merged maps are cached per file. Cold session maps are reloaded on demand. Writes are write-through
 * (append to disk first, then update cache). Migration merges must use the same write-through path so later compaction
 * never rewrites from a stale cache. Stop the relay before manual edits. Cached rows are shared; treat as read-only.
 * full reconciliation: upsert present rows, clear active on missing rows, tombstone removed rows. Truncated frames skip clearing missing rows.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const { ensureParent, syncParent } = require("./metadata");

const DEFAULT_ACCOUNT = "admin";

/** Safe disk key for accountId / deviceId: keep [A-Za-z0-9_-], replace others with _, append short hash */
function safeKey(id) {
  const raw = String(id == null ? "" : id);
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "_";
  const hash = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 8);
  return sanitized + "-" + hash;
}

function readMapWithMeta(file) {
  const map = new Map();
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (readError) {
    if (readError && readError.code === "ENOENT") return { map, needsCompact: false };
    throw readError;
  }
  const seen = new Set();
  let needsCompact = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record && typeof record.id === "string" && record.id) {
        if (seen.has(record.id)) needsCompact = true;
        seen.add(record.id);
        if (record.deleted && !isMinimalTombstone(record)) needsCompact = true;
        // Prefer newer updatedAt for the same id: migrations or manual edits can leave newer rows before older ones;
        // ties or missing timestamps still follow append order (later wins).
        const previous = map.get(record.id);
        const recordAt = num(record.updatedAt, null);
        const previousAt = previous ? num(previous.updatedAt, null) : null;
        if (previous && recordAt != null && previousAt != null && recordAt < previousAt) continue;
        map.set(record.id, record);
      }
    } catch {
      needsCompact = true;
      /* Skip corrupted lines so one bad line doesn't block subsequent updates */
    }
  }
  return { map, needsCompact };
}

function readMap(file) {
  return readMapWithMeta(file).map;
}

// Open with "r+" (creating via "wx+" when absent) so reads, positional writes,
// fstat checks, ftruncate rollbacks, and fsync all operate on one descriptor
// across both POSIX and Windows (avoiding O_APPEND ftruncate failures and
// mixed path-level appendFileSync/statSync calls).
function openForAppendRw(file) {
  for (;;) {
    try {
      return fs.openSync(file, "r+", 0o600);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      try {
        return fs.openSync(file, "wx+", 0o600);
      } catch (createError) {
        if (createError.code !== "EEXIST") throw createError;
      }
    }
  }
}

// The directory lease gives the relay exclusive write ownership. Read one
// final byte so an unterminated (including a torn UTF-8) row cannot consume
// the next valid record. A failed batch must not become visible on restart.
function appendRows(file, rows, invalidate, companion) {
  if (!rows.length) return;
  ensureParent(file);
  const fd = openForAppendRw(file);
  try {
    const { size, dev, ino } = fs.fstatSync(fd);
    let separator = "";
    if (size) {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Could not verify the end of the index");
      if (last[0] !== 10) separator = "\n";
    }
    const batch = Buffer.from(separator + rows.map(row => JSON.stringify(row)).join("\n") + "\n");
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

/** fsync critical small files (token issuance/revocation must survive power loss so revocations don't revert). Warns on failure. */
function fsyncFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
    return true;
  } catch (fsyncError) {
    console.warn("[index] fsync failed (data may reside only in page cache):", file, fsyncError.message);
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

const dirFsyncWarned = new Set();

/** fsync directory: rename directory entries don't flush with file fsync, so power loss could resurrect
 *  deleted session rows. Platforms without directory fsync warn once and degrade to best-effort. */
function fsyncDir(directoryPath, strict = false) {
  let fd;
  try {
    fd = fs.openSync(directoryPath, "r");
    fs.fsyncSync(fd);
    return true;
  } catch (dirFsyncError) {
    const unsupported = ["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(dirFsyncError.code) ||
      (process.platform === "win32" && ["EPERM", "EACCES"].includes(dirFsyncError.code));
    if (strict && !unsupported) throw dirFsyncError;
    if (!dirFsyncWarned.has(directoryPath)) {
      dirFsyncWarned.add(directoryPath);
      console.warn("[index] directory fsync failed (directory durability degraded to best-effort):", directoryPath, dirFsyncError.message);
    }
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * Rewrite the merged map once appends accumulate, avoiding unbounded growth and slow full scans.
 * Old tombstones are dropped during compaction after the retention window (readers merge by id).
 */
const COMPACT_MIN_BYTES = 256 * 1024;
const COMPACT_TOMBSTONE_KEEP_MS = 7 * 24 * 3600 * 1000;
const COMPACT_MIN_INTERVAL_MS = 60 * 1000;
const HOT_SESSION_FILES = 64;

// Queued one-shot full-file rewrites (deduped by file). Write paths only enqueue; stringify/write/rename/fsync
// run after the current message turn so a 256KB+ rewrite never blocks synchronous token/roster writes.
const pendingCompacts = new Set();

/** Schedule a full-file rewrite on the next event-loop turn. Coalesced per file while pending;
 *  `run` re-reads the latest cache at execution time so new rows/tombstones aren't overwritten. */
function scheduleRewrite(file, run, failText = "[index] index compaction failed (original file kept; write succeeded):") {
  if (pendingCompacts.has(file)) return false;
  pendingCompacts.add(file);
  setImmediate(() => {
    pendingCompacts.delete(file);
    try {
      // File was moved/deleted while queued (e.g., dir rename/merge): never recreate an empty file.
      if (!fs.existsSync(file)) return;
      run();
    } catch (rewriteError) {
      console.warn(failText, file, rewriteError.message);
    }
  });
  return true;
}

// device-tokens.jsonl is append-only (each pair/revoke appends a row). Past threshold, atomically rewrite
// keeping active tokens plus recent revocations; dropping expired revocations never revives old tokens
// (their absence just maps to auth_failed instead of device_revoked).
const TOKEN_COMPACT_MIN_BYTES = 256 * 1024;
const TOKEN_COMPACT_MIN_INTERVAL_MS = 60 * 1000;
const TOKEN_REVOKED_KEEP_MS = 30 * 24 * 3600 * 1000;

/** Atomically rewrite a file from a map (tmp + fsync + rename + parent dir fsync), ignoring size thresholds.
 *  Shared by _compactIfLarge, token compaction, and forgetSession (P9 B). Cleans up temp file on failure. */
function rewriteFromMap(file, map, strict = false) {
  const rows = [...map.values()];
  const body = rows.length ? rows.map((row) => JSON.stringify(row)).join("\n") + "\n" : "";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporaryFile = file + ".tmp";
  try {
    fs.writeFileSync(temporaryFile, body, { mode: 0o600 });
    try { fs.chmodSync(temporaryFile, 0o600); } catch {}
    // Flush temp file contents before rename so power loss never leaves an empty/truncated target (L-3).
    if (!fsyncFile(temporaryFile)) throw new Error("temp file fsync failed");
    fs.renameSync(temporaryFile, file);
  } catch (writeError) {
    try { fs.unlinkSync(temporaryFile); } catch {}
    throw writeError;
  }
  // fsync the parent dir after rename so power loss can't resurrect the pre-forgetSession file.
  fsyncDir(path.dirname(file), strict);
  return rows.length;
}

/** Minimal tombstone shape (P2-3): exactly {kind, id, deleted, updatedAt}, with no session name/path fields. */
function isMinimalTombstone(row) {
  if (!row || row.deleted !== true || row.kind !== "session") return false;
  const keys = Object.keys(row);
  if (keys.length !== 4) return false;
  return keys.every((key) => key === "kind" || key === "id" || key === "deleted" || key === "updatedAt");
}

/** Check whether candidatePath is under root (for P9 B deviceScope reconciliation), normalized by device platform.
 *  Lazy-requires devices.js to break the circular dependency (devices imports index). */
function pathUnderRoot(root, candidatePath, platform, coverage) {
  if (typeof root !== "string" || typeof candidatePath !== "string" || !root || !candidatePath) return false;
  let normPath;
  try {
    ({ normPath } = require("./devices"));
  } catch {
    return false;
  }
  const normalizedRoot = normPath(root, platform);
  const normalizedCandidate = normPath(candidatePath, platform);
  if (!normalizedRoot || !normalizedCandidate) return false;
  if (normalizedCandidate === normalizedRoot) return coverage === undefined;
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
  if (!normalizedCandidate.startsWith(prefix)) return false;
  if (coverage === undefined) return true; // original single-root protocol
  const pieces = normalizedCandidate.slice(prefix.length).split("/");
  if (!normalizedCandidate.endsWith(".jsonl") || pieces.some(piece => !piece || piece === "." || piece === "..")) return false;
  return (pieces.length === 1 && (coverage === "flat" || coverage === "both")) ||
    (pieces.length === 2 && (coverage === "tree" || coverage === "both"));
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

/**
 * Crypto Phase 3: validate a manifest row's sealed preview envelope
 * (firstMessageEnc, an ACK-level { enc:1, ct } for an <=80-char preview).
 * Returns a normalized { enc:1, ct } copy, or null when the value is absent
 * or malformed -- malformed values are dropped, never stored, so a buggy or
 * hostile frame cannot park an arbitrary blob in an index row. The ct bound
 * is generous for a sealed short preview but far below the archive cap.
 */
const FIRST_MESSAGE_ENC_CT_MAX = 8192;
function cleanFirstMessageEnc(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.enc !== 1 || typeof value.ct !== "string" || !value.ct) return null;
  if (value.ct.length > FIRST_MESSAGE_ENC_CT_MAX) return null;
  return { enc: 1, ct: value.ct };
}

class AccountIndex {
  /**
   * @param {string} accountsDir index root directory (contains index.jsonl and <accountId>/)
   */
  constructor(accountsDir) {
    this.dir = accountsDir;
    /** @type {Map<string, number>} latest accepted manifest updatedAt per device */
    this.lastManifestAt = new Map();
    /** @type {Map<string, Map<string, object>>} accountId -> (token hash -> row); memory-resident, write-through */
    this.tokenCache = new Map();
    /** @type {Map<string, Map<string, object>>} file path -> (id -> merged row) */
    this.fileCache = new Map();
    this.hotSessions = new Set();
    // Only live session maps own a sorted view. A replacement, eviction
    // or failed append also invalidates the order and its page cursors.
    this.sessionViews = new WeakMap();
    this.needsCompact = new Set();
    this.lastCompactAt = new Map();
    this.lastTokenCompactAt = new Map();
    fs.mkdirSync(this.dir, { recursive: true });
    this._migrateLegacyNames();
  }

  // The owner calls this after the last queued rewrite and before
  // handing off the directory. Retain no rosters in closed instances.
  release() {
    this.fileCache.clear();
    this.hotSessions.clear();
    this.needsCompact.clear();
    this.tokenCache.clear();
    this.lastManifestAt.clear();
    this.lastCompactAt.clear();
    this.lastTokenCompactAt.clear();
    const prefix = this.dir + path.sep;
    for (const dir of dirFsyncWarned) if (dir === this.dir || dir.startsWith(prefix)) dirFsyncWarned.delete(dir);
  }

  /** Cached merged map for a file. Non-ENOENT read errors propagate without caching. */
  _map(file) {
    let map = this.fileCache.get(file);
    if (!map) {
      const loaded = readMapWithMeta(file);
      map = loaded.map;
      this.fileCache.set(file, map);
      if (loaded.needsCompact) this.needsCompact.add(file);
      else this.needsCompact.delete(file);
    }
    // Only evict session indexes. Live credentials and the per-device
    // ordering fence have separate lifetimes. A cache miss is bounded
    // just like a hit, including probes for devices without a manifest.
    if (path.basename(path.dirname(file)) === "sessions") {
      this.hotSessions.delete(file);
      this.hotSessions.add(file);
      if (this.hotSessions.size > HOT_SESSION_FILES) {
        const oldest = this.hotSessions.values().next().value;
        this.hotSessions.delete(oldest);
        this.fileCache.delete(oldest);
      }
    }
    return map;
  }

  /** Append rows: write to disk first, then update cache; check compaction threshold even when no rows are added. */
  _append(file, rows) {
    const map = this._map(file);
    if (rows.length) {
      appendRows(file, rows, () => {
        this.fileCache.delete(file);
        this.hotSessions.delete(file);
        this.needsCompact.delete(file);
      });
      this.sessionViews.delete(map);
      for (const row of rows) map.set(row.id, row);
      this.needsCompact.add(file);
    }
    this._compactIfLarge(file);
  }

  /** Roster credential changes are infrequent. Commit a private, fsynced
   * snapshot before publishing it to the in-memory roster. Ordinary device
   * activity still uses the append path. */
  _commitRoster(file, row) {
    const map = this._map(file);
    const next = new Map(map);
    next.set(row.id, row);
    rewriteFromMap(file, next);
    this.needsCompact.delete(file);
    map.set(row.id, row);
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
    scheduleRewrite(file, () => {
      const map = this._map(file);
      const now = Date.now();
      const keep = new Map();
      for (const [id, r] of map) {
        if (r && r.deleted && now - num(r.updatedAt, now) > COMPACT_TOMBSTONE_KEEP_MS) continue;
        keep.set(id, r);
      }
      rewriteFromMap(file, keep);
      this.needsCompact.delete(file);
    });
  }

  /** Drop cached maps under a directory (including empty maps cached from ENOENT) after a rename/migration. */
  _forgetDir(directoryPath) {
    const prefix = directoryPath + path.sep;
    for (const file of this.fileCache.keys()) {
      if (file.startsWith(prefix)) {
        this.fileCache.delete(file);
        this.hotSessions.delete(file);
      }
    }
  }

  /**
   * Migration merge: append rows missing from `to` or with newer updatedAt.
   * Must go through _append / _map so fileCache stays consistent with later compactions.
   * Renames the source file as a backup instead of deleting it.
   */
  _mergeJsonlInto(from, to, stamp) {
    const sourceRows = readMap(from);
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
      accounts = [...readMap(path.join(this.dir, "index.jsonl")).values()].filter(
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
      devices = [...readMap(path.join(accountDir, "devices.jsonl")).values()];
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
      devices = [...readMap(fromDevices).values()];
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

  _key(accountId, deviceId) {
    return safeKey(this._accountId(accountId)) + "\0" + safeKey(deviceId);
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
    return path.join(this._accountDir(accountId), "sessions", safeKey(deviceId) + ".jsonl");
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
    };
    this._append(file, [row]);
    return row;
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
      pairedAt: num(device.pairedAt, num(prev.pairedAt, 0)),
      firstSeenAt,
      updatedAt,
    };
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
      if (device.keys != null || device.pairRef !== undefined || (row.pairedAt && !prev.pairedAt)) this._commitRoster(file, row);
      else this._append(file, [row]);
    }
    return { ok: true, stale: false, row };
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
    const row = {
      ...prev,
      ...viewer,
      kind: "viewer",
      id,
      viewerId: id,
      createdAt: num(prev.createdAt, 0) > 0 ? num(prev.createdAt, 0) : now,
      updatedAt,
    };
    if (!sameJson(prev, row)) this._commitRoster(file, row);
    return { ok: true, stale: false, row };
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
    let map = this.tokenCache.get(id);
    if (map) return map;
    map = new Map();
    let text = "";
    try {
      text = fs.readFileSync(this._tokensFile(id), "utf8");
    } catch (readError) {
      if (!readError || readError.code !== "ENOENT") throw readError;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed);
        if (record && record.kind === "token" && typeof record.hash === "string" && typeof record.deviceId === "string") map.set(record.hash, record);
      } catch {
        /* Skip corrupted line */
      }
    }
    this.tokenCache.set(id, map);
    return map;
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
    appendRows(file, rows, () => this.tokenCache.delete(this._accountId(accountId)), commitRoster);
    for (const row of rows) map.set(row.hash, row);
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
    return scheduleRewrite(file, () => {
      const map = this._tokens(accountId);
      const now = Date.now();
      const rows = [];
      for (const row of map.values()) {
        if (!row || typeof row.hash !== "string" || typeof row.deviceId !== "string") continue;
        if (row.revokedAt && now - num(row.revokedAt, now) > TOKEN_REVOKED_KEEP_MS) continue;
        rows.push(row);
      }
      const body = rows.length ? rows.map((row) => JSON.stringify(row)).join("\n") + "\n" : "";
      const temporaryFile = file + ".tmp";
      try {
        fs.writeFileSync(temporaryFile, body, { encoding: "utf8", mode: 0o600 });
        if (!fsyncFile(temporaryFile)) throw new Error("temp file fsync failed");
        fs.renameSync(temporaryFile, file);
        // fsync parent dir after rename so power loss cannot restore the old larger token file.
        fsyncDir(path.dirname(file));
      } catch (compactError) {
        console.warn("[index] token file compaction failed (original file kept):", compactError.message);
        try { fs.unlinkSync(temporaryFile); } catch {}
        return false;
      }
      // Drop discarded old revocations from cache so memory matches disk
      const kept = new Set(rows.map((row) => row.hash));
      for (const hash of [...map.keys()]) if (!kept.has(hash)) map.delete(hash);
      return true;
    });
  }

  /** All token rows for an account (including revoked): {kind, deviceId, hash, createdAt, revokedAt?} */
  deviceTokens(accountId) {
    return [...this._tokens(accountId).values()];
  }

  hasDeviceToken(accountId, deviceId) {
    for (const row of this._tokens(accountId).values()) if (row.deviceId === deviceId && !row.revokedAt) return true;
    return false;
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

  _sessionFrom(previousRow, sourceRow, { deleted, updatedAt }) {
    const previous = previousRow || {};
    const active = deleted ? false : (sourceRow.active == null ? !!previous.active : !!sourceRow.active);
    // Crypto Phase 3: the preview has two mutually exclusive forms -- a
    // plaintext firstMessage string, or a sealed firstMessageEnc envelope
    // ({ enc:1, ct }, firstMessage nulled by the producer). They are kept
    // in sync as a pair: a valid envelope supersedes and CLEARS any stored
    // plaintext (a sealed session must not keep serving its old plaintext
    // preview), a fresh plaintext string clears a stale envelope, and a
    // frame carrying neither keeps the stored pair. An explicit
    // firstMessageEnc:null retracts the envelope on its own.
    // The envelope is accepted in the dedicated field, or (defensively)
    // inside firstMessage itself, the form the web parsers read.
    const srcEnc = cleanFirstMessageEnc(sourceRow.firstMessageEnc) || cleanFirstMessageEnc(sourceRow.firstMessage);
    let firstMessage;
    let firstMessageEnc = null;
    if (srcEnc) {
      firstMessageEnc = srcEnc;
      firstMessage = "";
    } else if (typeof sourceRow.firstMessage === "string") {
      firstMessage = sourceRow.firstMessage;
    } else {
      firstMessage = previous.firstMessage || "";
      firstMessageEnc = sourceRow.firstMessageEnc === null ? null : (previous.firstMessageEnc || null);
    }
    const cleanLastModel = (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const modelId = typeof raw.modelId === "string" ? raw.modelId.trim().slice(0, 200) : typeof raw.id === "string" ? raw.id.trim().slice(0, 200) : "";
      if (!modelId) return null;
      const provider = typeof raw.provider === "string" ? raw.provider.trim().slice(0, 100) : "";
      const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 200) : "";
      return { ...(provider ? { provider } : {}), modelId, ...(name ? { name } : {}) };
    };
    const cleanThinking = (raw) => (typeof raw === "string" ? raw.trim().slice(0, 32) : "");
    const lastModel = sourceRow.lastModel === undefined
      ? cleanLastModel(previous.lastModel)
      : cleanLastModel(sourceRow.lastModel);
    const lastThinkingLevel = sourceRow.lastThinkingLevel === undefined
      ? cleanThinking(previous.lastThinkingLevel)
      : cleanThinking(sourceRow.lastThinkingLevel);
    const row = {
      kind: "session",
      id: String(sourceRow.id),
      path: sourceRow.path != null ? String(sourceRow.path) : (previous.path || ""),
      // null or "" clears the session name; undefined inherits the previous name.
      name: sourceRow.name === null || sourceRow.name === "" ? "" : (sourceRow.name != null ? String(sourceRow.name) : (previous.name || "")),
      cwd: sourceRow.cwd != null ? String(sourceRow.cwd) : (previous.cwd || ""),
      firstMessage,
      // fork lineage (R3-3 item 3): same rule as name (round 3 review C-4) --
      // string sets new value (empty -> null), explicit null clears it, undefined inherits previous row.
      parentSession: sourceRow.parentSession === undefined
        ? (previous.parentSession != null ? previous.parentSession : null)
        : (sourceRow.parentSession ? String(sourceRow.parentSession) : null),
      messageCount: sourceRow.messageCount == null ? num(previous.messageCount, 0) : num(sourceRow.messageCount, 0),
      sizeBytes: sourceRow.sizeBytes == null ? num(previous.sizeBytes, 0) : num(sourceRow.sizeBytes, 0),
      createdAt: sourceRow.createdAt == null ? num(previous.createdAt, 0) : num(sourceRow.createdAt, 0),
      updatedAt,
      active,
      deleted: !!deleted,
    };
    // The same Pi id can return from Trash. Only the relay owns this
    // generation marker. Never take it from device or viewer metadata.
    const clearedAt = previous.deleted ? Math.trunc(previous.updatedAt) : previous.clearedAt;
    if (Number.isSafeInteger(clearedAt) && clearedAt > 0) row.clearedAt = clearedAt;
    if (lastModel) row.lastModel = lastModel;
    if (lastThinkingLevel) row.lastThinkingLevel = lastThinkingLevel;
    // Plaintext rows keep their exact legacy shape: the envelope field is
    // only materialized while a sealed preview is actually stored.
    if (firstMessageEnc) row.firstMessageEnc = firstMessageEnc;
    return row;
  }

  /**
   * @param {string} accountId
   * @param {string} deviceId
   * @param {{full?:boolean, updatedAt?:number, sessions?:object[], removed?:string[], truncated?:boolean}} manifest
   * @param {number} [nowAt]
   * @param {{root:string, platform?:string}|null} [deviceScope] supplied only on full frames from attach (P9 B)
   * @returns {{ok:boolean, reason?:string, stale?:boolean, written?:number, skipped?:number, tombstoned?:string[]}}
   */
  applyManifest(accountId, deviceId, manifest, nowAt = Date.now(), deviceScope = null) {
    const account = typeof accountId === "string" ? accountId.trim() : "";
    const device = typeof deviceId === "string" ? deviceId.trim() : "";
    if (!account || !device) return { ok: false, reason: "missing_id" };
    if (!manifest || !Array.isArray(manifest.sessions)) return { ok: false, reason: "bad_sessions" };

    // Clamp untrusted client updatedAt to server now so future dates can't stall subsequent manifests as manifest_stale.
    const frameAt = Math.min(num(manifest.updatedAt, 0), nowAt);
    const memKey = this._key(account, device);
    const prevFrameAt = Math.min(this.lastManifestAt.get(memKey) || 0, nowAt);
    if (frameAt < prevFrameAt) return { ok: false, stale: true, reason: "manifest_stale" };

    const file = this._sessionsFile(account, device);
    // Reconcile on a copy so cache stays untouched until disk append succeeds
    const map = new Map(this._map(file));
    const full = manifest.full === true;
    // A malformed or duplicate row is not evidence of absence. Keep
    // valid upserts but disable all implicit removals for this scan.
    const reported = new Set();
    const truncated = manifest.truncated === true || (full && manifest.sessions.some(row => {
      if (!row || typeof row.id !== "string" || !row.id.trim() || reported.has(row.id)) return true;
      reported.add(row.id);
      return false;
    }));
    const removed = Array.isArray(manifest.removed) ? manifest.removed : [];
    // deviceScope (P9 B): sent only on full non-truncated attach manifests. Rows under root missing from this frame
    // are tombstoned (mirroring deletions/moves on the device); rows outside root are left untouched.
    const scope = deviceScope || (manifest.deviceScope && typeof manifest.deviceScope === "object" ? manifest.deviceScope : null);
    const scopeRoot = full && !truncated && scope && typeof scope.root === "string" ? scope.root : "";
    const scopePlatform = scope && typeof scope.platform === "string" ? scope.platform : "";
    const lines = [];
    let libraryChanged = false;
    const restoredIds = [];
    const tombstoned = [];
    let skipped = 0;
    const seen = reported;

    const take = (id, row, prev) => {
      const prevAt = num(prev && prev.updatedAt, 0);
      if (prev && row.updatedAt < prevAt) {
        skipped += 1;
        return;
      }
      if (!sameJson(prev || {}, row)) {
        lines.push(row);
        // Refresh file actions and titles on peers without reloading the
        // library for every size, timestamp or streaming count update.
        if (!row.deleted && (!prev || prev.deleted || prev.path !== row.path || prev.name !== row.name ||
            prev.cwd !== row.cwd || prev.parentSession !== row.parentSession ||
            prev.firstMessage !== row.firstMessage || !!prev.firstMessageEnc !== !!row.firstMessageEnc ||
            prev.lastThinkingLevel !== row.lastThinkingLevel || !sameJson(prev.lastModel, row.lastModel))) libraryChanged = true;
      }
      map.set(id, row);
    };

    for (const reportedSession of manifest.sessions) {
      if (!reportedSession || typeof reportedSession.id !== "string" || !reportedSession.id.trim()) {
        skipped += 1;
        continue;
      }
      const id = reportedSession.id;
      seen.add(id);
      const prev = map.get(id);
      const rowAt = Math.min(num(reportedSession.updatedAt, frameAt || nowAt), nowAt);
      const row = this._sessionFrom(prev, reportedSession, { deleted: false, updatedAt: rowAt });
      if (prev?.deleted) {
        // A late partial manifest can have a newer clock than a confirmed
        // deletion. Require the device to report an actual file discovery
        // under its session root or an active room to reclaim its own row.
        const restored = !!(scopeRoot && pathUnderRoot(scopeRoot, row.path, scopePlatform));
        if (manifest.allowRestore && !manifest.allowRestore(row, restored)) {
          skipped += 1;
          continue;
        }
        if (restored || manifest.allowRestore) row.updatedAt = Math.max(row.updatedAt, num(prev.updatedAt, 0) + 1);
      }
      take(id, row, prev);
      if (prev?.deleted && map.get(id) === row) restoredIds.push(id);
    }

    for (const raw of removed) {
      if (typeof raw !== "string" || !raw) continue;
      const id = raw;
      seen.add(id);
      const prev = map.get(id);
      if (prev && prev.deleted) continue;
      if (manifest.canRemove && !manifest.canRemove(id)) continue;
      // Use frame timestamp for tombstones; drop if existing row is newer
      if (prev && frameAt < num(prev.updatedAt, 0)) {
        skipped += 1;
        continue;
      }
      // P2-3: write a minimal tombstone without carrying over name/firstMessage/path/cwd.
      const row = { kind: "session", id, deleted: true, updatedAt: frameAt || nowAt };
      take(id, row, prev);
      tombstoned.push(id);
    }

    if (full && !truncated) {
      // P9 B: deviceScope reconciliation runs first -- tombstone missing non-deleted rows under root.
      // Leave rows outside root or without a path untouched.
      if (scopeRoot) {
        for (const [id, prev] of map) {
          if (seen.has(id) || !prev || prev.deleted) continue;
          if (manifest.canRemove && !manifest.canRemove(id)) continue;
          if (!pathUnderRoot(scopeRoot, prev.path, scopePlatform, scope?.coverage)) continue;
          if (frameAt < num(prev.updatedAt, 0)) {
            skipped += 1;
            continue;
          }
          const row = { kind: "session", id, deleted: true, updatedAt: frameAt || nowAt };
          if (sameJson(prev, row)) continue;
          lines.push(row);
          map.set(id, row);
          tombstoned.push(id);
        }
      }
      for (const [id, prev] of map) {
        if (seen.has(id) || !prev || prev.deleted || !prev.active) continue;
        if (frameAt < num(prev.updatedAt, 0)) {
          skipped += 1;
          continue;
        }
        // Clear active only while preserving the session's own updatedAt so the next full frame can reactivate it.
        const row = this._sessionFrom(prev, prev, { deleted: false, updatedAt: num(prev.updatedAt, 0) });
        row.active = false;
        if (!sameJson(prev, row)) {
          lines.push(row);
          map.set(id, row);
        }
      }
    }

    try {
      // Host removals must be recoverable before even the first index
      // append. Otherwise a crash here leaves a tombstone that suppresses
      // the next discovery, and the older body is never collected.
      if (tombstoned.length && manifest.beforeRemove?.(tombstoned) === false) {
        return { ok: false, reason: "cleanup_unavailable" };
      }
      this._append(file, lines);
    } catch (appendError) {
      return { ok: false, reason: "write_failed", error: appendError.message };
    }
    if (frameAt >= prevFrameAt) this.lastManifestAt.set(memKey, frameAt);
    const restored = restoredIds.filter(id => !map.get(id)?.deleted);
    return { ok: true, stale: false, written: lines.length, skipped, tombstoned, ...(libraryChanged ? { libraryChanged } : {}), ...(restored.length ? { restored } : {}) };
  }

  /**
   * Remove old rows for a session, leaving only a minimal tombstone {kind,id,deleted,updatedAt} (P9 B)
   * with no name, preview, path, or cwd. Atomically rewrites + fsyncs the file. Idempotent.
   */
  forgetSession(accountId, deviceId, sessionId, at = Date.now()) {
    return this.forgetSessions(accountId, deviceId, [sessionId], at);
  }

  /** Compact the device index once per removal batch, including same-millisecond
   * tombstones appended by applyManifest: older rows may still contain previews. */
  forgetSessions(accountId, deviceId, sessionIds, at = Date.now()) {
    const account = typeof accountId === "string" ? accountId.trim() : "";
    const device = typeof deviceId === "string" ? deviceId.trim() : "";
    if (!account || !device || !Array.isArray(sessionIds) || !sessionIds.length) return false;
    const file = this._sessionsFile(account, device);
    const current = this._map(file);
    const timestamp = num(at, Date.now());
    const needsCompact = this.needsCompact.has(file);
    let map;
    for (const raw of sessionIds) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id) return false;
      const prev = current.get(id);
      const prevAt = num(prev && prev.updatedAt, 0);
      if (isMinimalTombstone(prev) && (prevAt > timestamp || (prevAt === timestamp && !needsCompact))) continue;
      if (!map) map = new Map(current);
      map.set(id, { kind: "session", id, deleted: true, updatedAt: Math.max(timestamp, prevAt) });
    }
    if (!map) return true;
    try {
      rewriteFromMap(file, map, true);
    } catch (tombstoneError) {
      console.warn("[index] failed to persist session tombstones:", tombstoneError.message);
      return false;
    }
    this.needsCompact.delete(file);
    this.fileCache.set(file, map);
    return true;
  }

  getSession(accountId, deviceId, sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    return this._map(this._sessionsFile(accountId, deviceId)).get(sessionId) || null;
  }

  /**
   * Tombstones are excluded. truncated = total non-deleted rows exceeds limit.
   * @returns {{sessions: object[], truncated: boolean, total: number}}
   */
  listSessions(accountId, deviceId, { limit = 200 } = {}) {
    const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 200;
    const all = this.orderedSessions(accountId, deviceId);
    return { sessions: all.slice(0, cap), truncated: all.length > cap, total: all.length };
  }

  _sessionView(map) {
    let view = this.sessionViews.get(map);
    if (!view) {
      view = { revision: Symbol() };
      this.sessionViews.set(map, view);
    }
    return view;
  }

  /** An incomplete scan must never replace a newer manifest from a
   * different socket, even if their timestamps share a millisecond. */
  sessionRevision(accountId, deviceId) {
    return this._sessionView(this._map(this._sessionsFile(accountId, deviceId))).revision;
  }

  /** Shared immutable ordering. Rows are replaced, never edited in place. */
  orderedSessions(accountId, deviceId) {
    const map = this._map(this._sessionsFile(accountId, deviceId));
    const view = this._sessionView(map);
    if (!view.rows) {
      const all = [...map.values()].filter(row => row?.kind === "session" && !row.deleted);
      all.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        a.id.localeCompare(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      view.rows = Object.freeze(all);
    }
    return view.rows;
  }
}

module.exports = { AccountIndex, safeKey, DEFAULT_ACCOUNT };
