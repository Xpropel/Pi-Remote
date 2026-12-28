"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { log, fileErrorCode } = require("./util");

// The existing .relay.lock format is also read by the Docker pre-upgrade check.
/** @typedef {{file: string, dir: string, raw: string}} DirectoryLock */
/** @type {Map<string, DirectoryLock>} */
const owners = new Map();
const BACKUP_MARKER = ".pi-remote-offline-backup";
const RESTORE_MARKER = ".pi-remote-restore-incomplete";
const processStarted = Date.now() - process.uptime() * 1000;

// Signal 0 also succeeds for an unreaped child on Linux. The state and
// start ticks distinguish an actual writer from a zombie or a reused PID.
/** @param {number} pid @param {string} [platform] */
function processIdentity(pid, platform = process.platform) {
  if (platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { stopped: /^[ZX]$/.test(fields[0]), birth: /^\d+$/.test(fields[19]) ? fields[19] : "" };
  } catch { return null; }
}

/** @param {number} pid @param {string} [birth] */
function processActive(pid, birth) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  // Only an absent process confirms that its record is stale. A denied
  // or interrupted status check must not let another writer proceed.
  catch (error) { return fileErrorCode(error) !== "ESRCH"; }
  const info = processIdentity(pid);
  return !info?.stopped && !(birth && info?.birth && birth !== info.birth);
}

/** @param {string} file */
function readOwner(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error("Expected a regular data lock at " + file);
    const raw = fs.readFileSync(file, "utf8");
    let value;
    try { value = JSON.parse(raw.split("\n", 1)[0]); } catch { /* Legacy or incomplete lock. */ }
    const pid = Number(value?.pid ?? value);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      // An older binary may have opened its lock but not yet written the PID.
      if (Date.now() - stat.mtimeMs < 30000) throw new Error("A data lock is incomplete at " + file + ". Retry in 30 seconds.");
      return { raw, live: false };
    }
    // A restarted container can reuse the same PID. A different worker of
    // this process is still a live writer and must not be treated as stale.
    if (pid === process.pid && Number(value?.at) < processStarted) return { raw, live: false };
    return { raw, pid, live: processActive(pid, value?.birth) };
  } catch (error) {
    if (fileErrorCode(error) === "ENOENT") return null;
    throw error;
  }
}

/** @param {string} file @param {string} raw */
function releaseIfOwned(file, raw) {
  try {
    if (fs.readFileSync(file, "utf8") === raw) fs.unlinkSync(file);
  } catch (error) {
    const code = fileErrorCode(error);
    if (code !== "ENOENT") log("Failed to release data lock", file, code);
  }
}

/** @param {string} file @param {string} staged @param {string} raw @param {number} [depth] @param {string} [base] */
function claim(file, staged, raw, depth = 0, base = file) {
  // A hard link publishes a complete exclusive record. An empty lock is
  // never observable, even if this process is killed inside the next call.
  try { fs.linkSync(staged, file); return; }
  catch (error) { if (fileErrorCode(error) !== "EEXIST") throw error; }
  const prior = readOwner(file);
  if (prior?.live) {
    const error = new Error(`Data directory ${path.dirname(file)} is already locked by another relay process (pid ${prior.pid}).`);
    throw Object.assign(error, { code: "LOCK_BUSY" });
  }
  if (depth >= 6) throw new Error("Too many interrupted lock recoveries in " + path.dirname(file));
  // Serialise stale-owner replacement. Re-read under the recovery lock,
  // since the first owner we observed may already have been replaced.
  // Interrupted recovery locks use the same protocol as regular locks.
  const guard = file + ".recover";
  claim(guard, staged, raw, depth + 1, base);
  try {
    const current = readOwner(file);
    if (current && (current.live || current.raw !== prior?.raw)) {
      throw new Error("Data directory ownership changed while recovering the lock. Retry startup.");
    }
    if (current) {
      fs.unlinkSync(file);
      // A crash between publishing a link and discarding the staging
      // name can leave both. Only remove an exact copy of our old record.
      let id;
      try { id = JSON.parse(current.raw)?.id; } catch {}
      if (typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)) {
        releaseIfOwned(base + "." + id + ".tmp", current.raw);
      }
    }
    // A fresh start may win the gap after unlink. Never replace its record.
    fs.linkSync(staged, file);
  } finally { releaseIfOwned(guard, raw); }
}

/** @param {string} file @param {Record<string, unknown>} [details] */
function publishLock(file, details = {}) {
  const id = randomUUID();
  const record = { ...details, pid: process.pid, at: Date.now(), birth: processIdentity(process.pid)?.birth, v: 1, id };
  const raw = JSON.stringify(record) + "\n";
  const staged = file + "." + id + ".tmp";
  try {
    fs.writeFileSync(staged, raw, { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (fileErrorCode(error) !== "EEXIST") {
      try { fs.unlinkSync(staged); } catch {}
    }
    throw error;
  }
  try {
    claim(file, staged, raw);
    return { raw, record };
  } finally { try { fs.unlinkSync(staged); } catch {} }
}

/** @param {string} file @param {Record<string, unknown>} [details] */
function acquireProcessLock(file, details = {}) {
  const { raw, record } = publishLock(file, details);
  return { ...record, release() { releaseIfOwned(file, raw); } };
}

/** Synchronous installer operations use a separate file and never own
 * the relay's data lock. Abandoned operations share the stale-PID rules.
 * @template T
 * @param {string} file @param {() => T} operation
 */
function withProcessLock(file, operation) {
  const { raw } = publishLock(file);
  try { return operation(); }
  finally { releaseIfOwned(file, raw); }
}

/** @param {readonly DirectoryLock[] | null | undefined} locks */
function releaseDataDirLock(locks) {
  if (!locks) return;
  for (const lock of locks) {
    if (owners.get(lock.dir) !== lock) continue;
    releaseIfOwned(lock.file, lock.raw);
    owners.delete(lock.dir);
  }
}

// Offline snapshots and partially restored pairs must stay read-only.
// Check before creating a missing folder and again after resolving any
// alias, before publishing a lock or initializing an empty database.
/** @param {string} directory */
function requireLiveDirectory(directory) {
  const parent = path.dirname(directory);
  if (fs.lstatSync(path.join(parent, RESTORE_MARKER), { throwIfNoEntry: false })) {
    throw Object.assign(new Error("Incomplete restore. Restore the original backup into a new directory."), {
      code: "RESTORE_INCOMPLETE",
    });
  }
  if (fs.lstatSync(path.join(parent, BACKUP_MARKER), { throwIfNoEntry: false })) {
    throw Object.assign(new Error("Offline backup. Use --restore-backup to prepare a separate data directory."), {
      code: "BACKUP_DIRECTORY",
    });
  }
}

/** @param {...string} directories */
function acquireDataDirLock(...directories) {
  /** @type {DirectoryLock[]} */
  const locks = [];
  try {
    for (const target of directories) {
      if (typeof target !== "string" || !target.trim()) throw new Error("Expected a non-empty data directory");
      const requested = path.resolve(target);
      requireLiveDirectory(requested);
      fs.mkdirSync(target, { recursive: true });
      const dir = fs.realpathSync.native(target);
      if (dir !== requested) requireLiveDirectory(dir);
      if (locks.some(lock => lock.dir === dir)) continue;
      if (owners.has(dir)) {
        throw Object.assign(new Error("Data directory " + dir + " is already in use by another relay instance in this process."), {
          code: "LOCK_BUSY",
        });
      }
      const file = path.join(dir, ".relay.lock");
      const lock = { file, dir, raw: publishLock(file).raw };
      locks.push(lock);
      owners.set(dir, lock);
    }
    return locks;
  } catch (error) {
    releaseDataDirLock(locks);
    throw error;
  }
}

module.exports = { RESTORE_MARKER, BACKUP_MARKER, acquireDataDirLock, releaseDataDirLock, withProcessLock, acquireProcessLock, processActive, processIdentity };
