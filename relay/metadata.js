"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { log } = require("./util");

/**
 * null = no file. undefined = a file we could not safely load.
 * Never substitute an empty record for a failed read: an atomic rename can
 * still replace an unreadable file if its parent directory is writable.
 * Do not log parser exceptions, which can contain the user's JSON.
 */
function readMetadata(file, valid, retry = false) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw) &&
        (raw.v === undefined || raw.v === 1) && valid(raw)) return raw;
    if (!retry) log("invalid metadata file; leaving it untouched:", file);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (!retry) log("metadata unavailable; leaving it untouched:", file, error?.code || "invalid JSON");
  }
  return undefined;
}

function sameRevision(a, b) {
  return a === b || (a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink);
}

function syncParent(file) {
  syncDirectory(path.dirname(file));
}

function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const unsupported = ["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(error.code) ||
      (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code));
    if (!unsupported) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Persist the directory chain on first use as well as the file entry.
 * mkdir returns the outermost newly created directory on supported Node. */
function ensureParent(file) {
  let dir = path.resolve(path.dirname(file));
  const first = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!first) return;
  const top = path.resolve(first);
  for (;;) {
    syncParent(dir);
    const parent = path.dirname(dir);
    if (dir === top || parent === dir) break;
    dir = parent;
  }
}

// Publish only a complete, flushed record. The caller can distinguish
// failure before replacement from uncertainty after the directory entry
// has changed. Errors contain no serialized data.
function writeMetadata(file, value, progress) {
  return writeText(file, JSON.stringify(value) + "\n", progress);
}

function writeText(file, body, progress) {
  const tmp = file + "." + randomUUID() + ".tmp";
  ensureParent(file);
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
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
    if (progress) progress.installed = true;
    syncParent(file);
  } catch (error) {
    if (error.code !== "EEXIST") {
      try { fs.unlinkSync(tmp); } catch {}
    }
    throw error;
  }
}

// These tables are stored as a unit. Applying only the verifiable rows
// would erase the others on the next save. Wait for the original index.
function removedEntries(entries, isDeleted) {
  const removed = new Set();
  if (!isDeleted || !entries) return removed;
  for (const entry of entries) {
    const status = isDeleted(entry);
    if (status === undefined) return null;
    if (status) removed.add(entry);
  }
  return removed;
}

module.exports = { readMetadata, writeMetadata, writeText, sameRevision, syncParent, syncDirectory, ensureParent, removedEntries };
