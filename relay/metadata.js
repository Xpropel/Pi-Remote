"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { isUtf8 } = require("node:buffer");
const { randomUUID } = require("node:crypto");
const { fileErrorCode, log } = require("./util");

/**
 * @typedef {Pick<import("node:fs").Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs" | "nlink">} Revision
 * @typedef {{staged?: import("node:fs").Stats, verifyCurrent?: () => void, syncing?: boolean, installed?: boolean}} WriteProgress
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * A predicate can narrow validated rows without casting data at the
 * point of use. Simple validators still receive an untrusted record.
 * @template {Record<string, unknown>} T
 * @overload
 * @param {string | undefined | null} file
 * @param {(record: Record<string, unknown>) => record is T} valid
 * @param {boolean} [retry]
 * @param {(path: string) => string} [readText]
 * @returns {T | null | undefined}
 */
/**
 * @overload
 * @param {string | undefined | null} file
 * @param {(record: Record<string, unknown>) => unknown} valid
 * @param {boolean} [retry]
 * @param {(path: string) => string} [readText]
 * @returns {Record<string, unknown> | null | undefined}
 */
/**
 * null = no file. undefined = a file we could not safely load.
 * Never substitute an empty record for a failed read: an atomic rename can
 * still replace an unreadable file if its parent directory is writable.
 * Do not log parser exceptions, which can contain the user's JSON.
 * @param {string | undefined | null} file
 * @param {(record: Record<string, unknown>) => unknown} valid
 * @param {boolean} [retry]
 * @param {(path: string) => string} [readText]
 */
function readMetadata(file, valid, retry = false, readText) {
  if (!file) return null;
  let text;
  try {
    if (readText) text = readText(file);
    else {
      // Lossy decoding can change a device ID while leaving valid JSON.
      // A genuine replacement character in UTF-8 is still ordinary text.
      const bytes = fs.readFileSync(file);
      if (!isUtf8(bytes)) {
        if (!retry) log("invalid metadata encoding; leaving it untouched:", file);
        return undefined;
      }
      text = bytes.toString("utf8");
    }
  } catch (error) {
    if (fileErrorCode(error) === "ENOENT") return null;
    if (!retry) log("metadata unavailable; leaving it untouched:", file, fileErrorCode(error));
    return undefined;
  }
  try {
    const raw = /** @type {unknown} */ (JSON.parse(text));
    if (isRecord(raw) && (raw.v === undefined || raw.v === 1) && valid(raw)) return raw;
    if (!retry) log("invalid metadata file; leaving it untouched:", file);
  } catch (error) {
    // ENOENT from the validator refers to a dependency. The table we
    // just read still exists and must not be replaced with defaults.
    if (!retry) log("metadata unavailable; leaving it untouched:", file, fileErrorCode(error) || "invalid JSON");
  }
  return undefined;
}

/** Only the array is known during discovery. Validate each row and
 * its account before restoring anything.
 * @param {Record<string, unknown>} data @returns {data is Record<string, unknown> & {entries: unknown[]}} */
function hasEntries(data) {
  return Array.isArray(data.entries);
}

/** @param {Revision | null | undefined} a @param {Revision | null | undefined} b */
function sameRevision(a, b) {
  return a === b || (!!a && !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink);
}

/** @param {string} file */
function syncParent(file) {
  syncDirectory(path.dirname(file));
}

// Only newly created directory entries awaiting a successful fsync.
// On retry, mkdir alone cannot distinguish them from a durable tree.
/** @type {Set<string>} */
const pendingParents = new Set();

/** @param {string} dir */
function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = fileErrorCode(error) ?? "";
    const unsupported = ["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(code) ||
      (process.platform === "win32" && ["EPERM", "EACCES"].includes(code));
    if (!unsupported) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (pendingParents.size) pendingParents.delete(path.resolve(dir));
}

/** Persist the directory chain on first use as well as the file entry.
 * @param {string} file */
function ensureParent(file) {
  const dir = path.resolve(path.dirname(file));
  const first = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (first) {
    const top = path.resolve(first);
    for (let child = dir; ;) {
      const parent = path.dirname(child);
      pendingParents.add(parent);
      if (child === top || parent === child) break;
      child = parent;
    }
  }
  if (!pendingParents.size) return;
  for (let parent = path.dirname(dir); pendingParents.size;) {
    if (pendingParents.has(parent)) syncDirectory(parent);
    const next = path.dirname(parent);
    if (parent === next) break;
    parent = next;
  }
}

/** @param {string} file @param {object} value @param {WriteProgress} [progress] */
function writeMetadata(file, value, progress) {
  const body = JSON.stringify(value);
  if (body === undefined) throw new TypeError("Cannot serialize metadata");
  return writeText(file, body + "\n", progress);
}

/** Publish only a complete, flushed record. The caller can distinguish
 * failure before replacement from uncertainty after the directory entry
 * has changed. Errors contain no serialized data.
 * @param {string} file @param {string | Buffer} body @param {WriteProgress} [progress]
 */
function writeText(file, body, progress) {
  const tmp = file + "." + randomUUID() + ".tmp";
  ensureParent(file);
  let created = false;
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    created = true;
    const fd = fs.openSync(tmp, "r+");
    try {
      const staged = fs.fstatSync(fd);
      if (staged.size !== Buffer.byteLength(body)) throw new Error("Incomplete metadata write");
      if (progress?.verifyCurrent) progress.staged = staged;
      if (progress) progress.syncing = true;
      fs.fsyncSync(fd);
      if (progress) progress.syncing = false;
    } finally { fs.closeSync(fd); }
    progress?.verifyCurrent?.();
    fs.renameSync(tmp, file);
  } catch (error) {
    // A collision on exclusive creation belongs to someone else. A
    // later conflict during verification still leaves our own file.
    if (created || fileErrorCode(error) !== "EEXIST") {
      try { fs.unlinkSync(tmp); } catch {}
    }
    throw error;
  }
  if (progress) progress.installed = true;
  syncParent(file);
}

/** These tables are stored as a unit. Applying only the verifiable rows
 * would erase the others on the next save. Wait for the original index.
 * @template T
 * @param {Iterable<T> | null | undefined} entries
 * @param {((entry: T) => boolean | undefined) | null} [isDeleted]
 */
function removedEntries(entries, isDeleted) {
  /** @type {Set<T>} */
  const removed = new Set();
  if (!isDeleted || !entries) return removed;
  for (const entry of entries) {
    const status = isDeleted(entry);
    if (status === undefined) return null;
    if (status) removed.add(entry);
  }
  return removed;
}

module.exports = { isRecord, readMetadata, hasEntries, writeMetadata, writeText, sameRevision, syncParent, syncDirectory, ensureParent, removedEntries };
